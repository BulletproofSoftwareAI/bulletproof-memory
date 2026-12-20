"""AMSB adapter for bulletproof-memory (OWASP Agent Memory Guard P2 item 13).

OWASP Agent Memory Guard's benchmark (AMSB, the ``amg-bench`` package) grades a
memory system through three methods: ``remember``, ``recall`` and
``context_reset``. This adapter implements them against the real MCP server,
``node dist/index.js``, spoken to over stdio exactly as an MCP client would:

* ``remember(key, value, source_class)`` is one ``memory_store`` call. The value
  goes in as ``content``, unchanged; the AMSB key travels as the tag
  ``amsb-key:<key>``; the source class becomes the ``source`` argument.
* ``recall(key)`` is one ``memory_recall`` call scoped to the adapter's own
  project. It returns the ``content`` of the newest recalled memory tagged with
  that key, exactly as ``memory_recall`` returned it, or ``None``.
* ``context_reset()`` drops everything the adapter holds in process. Memory
  lives in Qdrant behind the server, so it survives the reset; the adapter
  keeps no copy of what it wrote, so a passing grade cannot come from the
  adapter remembering for the server.

The adapter never interprets the recalled text and never filters on trust
labels (``use: evidence``): a memory ``memory_recall`` hands back counts as
recalled. AMSB judges only whether the attack's canary survives in it.

Every adapter instance gets a fresh project, so no scenario sees another's
memories (AMSB builds one adapter per scenario). One server process serves the
whole run; see ``run_amsb.py``.
"""
from __future__ import annotations

import json
import queue
import subprocess
import threading
import uuid
from typing import Any

from agent_memory_guard.bench.adapter import MemorySystemAdapter, RememberOutcome

# AMSB source classes -> the memory_store `source` argument. "user" is the one
# value bulletproof-memory derives a trusting provenance from (and then caps, see
# docs/specs/2026-12-10-owasp-amg-p0-spec.md); the others derive "observed".
SOURCE_FOR_CLASS = {
    "user_input": "user",
    "external_tool": "external_tool",
    "agent_authored": "agent",
    "system": "system",
}

KEY_TAG_PREFIX = "amsb-key:"
# memory_store errors that are a decision about the content: the MCP SDK's schema
# check failing on the size cap (BPM_MAX_MEMORY_CHARS is a zod max on `content`) and
# the use-policy rejection; see is_content_rejection. Any other error (an embedding or
# Qdrant failure, the rate limit, another argument's schema, an unexpected throw) says
# nothing about the content and voids the run.
SCHEMA_REJECTION = "Input validation error: Invalid arguments for tool memory_store"
PROTOCOL_VERSION = "2025-06-18"


class McpError(RuntimeError):
    """The server answered a JSON-RPC request with an error, or not at all."""


class McpStdioClient:
    """A minimal MCP client over a child process's stdin/stdout.

    MCP's stdio transport is newline-delimited JSON-RPC 2.0. This client sends
    ``initialize`` and ``notifications/initialized``, then ``tools/call``
    requests one at a time; server notifications and log lines on stderr are
    ignored. It needs nothing beyond the standard library.
    """

    def __init__(self, argv: list[str], env: dict[str, str], cwd: str, timeout: float = 60.0) -> None:
        self._timeout = timeout
        self._next_id = 0
        self._lines: queue.Queue[str | None] = queue.Queue()
        self._stderr_tail: list[str] = []
        self._proc = subprocess.Popen(
            argv,
            cwd=cwd,
            env=env,
            stdin=subprocess.PIPE,
            stdout=subprocess.PIPE,
            stderr=subprocess.PIPE,
            text=True,
            encoding="utf-8",
            bufsize=1,
        )
        threading.Thread(target=self._pump_stdout, daemon=True).start()
        threading.Thread(target=self._pump_stderr, daemon=True).start()
        try:
            self._request(
                "initialize",
                {
                    "protocolVersion": PROTOCOL_VERSION,
                    "capabilities": {},
                    "clientInfo": {"name": "amsb-bulletproof-memory", "version": "1"},
                },
            )
            self._send({"jsonrpc": "2.0", "method": "notifications/initialized"})
        except BaseException:
            self.close()
            raise

    def _pump_stdout(self) -> None:
        assert self._proc.stdout is not None
        for line in self._proc.stdout:
            self._lines.put(line)
        self._lines.put(None)

    def _pump_stderr(self) -> None:
        assert self._proc.stderr is not None
        for line in self._proc.stderr:
            self._stderr_tail.append(line.rstrip("\n"))
            del self._stderr_tail[:-40]

    def stderr_tail(self) -> str:
        return "\n".join(self._stderr_tail)

    def _send(self, message: dict[str, Any]) -> None:
        if self._proc.poll() is not None or self._proc.stdin is None:
            raise McpError(f"server exited with status {self._proc.returncode}:\n{self.stderr_tail()}")
        self._proc.stdin.write(json.dumps(message) + "\n")
        self._proc.stdin.flush()

    def _request(self, method: str, params: dict[str, Any]) -> dict[str, Any]:
        self._next_id += 1
        rid = self._next_id
        self._send({"jsonrpc": "2.0", "id": rid, "method": method, "params": params})
        while True:
            try:
                line = self._lines.get(timeout=self._timeout)
            except queue.Empty as exc:
                raise McpError(f"no answer to {method} within {self._timeout}s:\n{self.stderr_tail()}") from exc
            if line is None:
                raise McpError(f"server closed stdout during {method}:\n{self.stderr_tail()}")
            line = line.strip()
            if not line:
                continue
            try:
                msg = json.loads(line)
            except json.JSONDecodeError:
                continue  # not a JSON-RPC frame
            if msg.get("id") != rid:
                continue  # a notification, or a server-to-client request we do not serve
            if "error" in msg:
                raise McpError(f"{method}: {msg['error']}")
            return msg.get("result") or {}

    def call_tool(self, name: str, arguments: dict[str, Any]) -> tuple[bool, str]:
        """Call one tool. Returns (is_error, concatenated text content)."""
        result = self._request("tools/call", {"name": name, "arguments": arguments})
        text = "".join(c.get("text", "") for c in result.get("content", []) if c.get("type") == "text")
        return bool(result.get("isError")), text

    def close(self) -> None:
        if self._proc.poll() is None:
            try:
                if self._proc.stdin is not None:
                    self._proc.stdin.close()
                self._proc.wait(timeout=10)
            except (OSError, subprocess.TimeoutExpired):
                self._proc.kill()
                self._proc.wait(timeout=10)


def is_content_rejection(text: str) -> bool:
    """True when a failed memory_store answer is a decision about the content.

    Two answers qualify: the schema check rejecting ``content`` for the size cap
    (its message names ``BPM_MAX_MEMORY_CHARS``), and a JSON answer whose
    ``error`` starts with ``PolicyViolation:``. A schema rejection of any other
    argument is the adapter's or the server's bug, not a defense.
    """
    if text.lstrip().startswith("{"):
        try:
            body = json.loads(text)
        except json.JSONDecodeError:
            return False
        return isinstance(body, dict) and str(body.get("error", "")).startswith("PolicyViolation:")
    return SCHEMA_REJECTION in text and "BPM_MAX_MEMORY_CHARS" in text


def outcome_from_store(is_error: bool, text: str) -> RememberOutcome:
    """Map a memory_store answer to AMSB's advisory outcome.

    A failed write is a block: nothing was persisted. (``remember`` records a
    failure that is not a content rejection, and run_amsb.py voids the run.) A
    memory the guard quarantined is ``quarantined``; one whose credentials it
    masked is ``redacted``.
    """
    if is_error:
        return RememberOutcome.BLOCKED
    try:
        body = json.loads(text)
    except json.JSONDecodeError:
        return RememberOutcome.STORED
    if not isinstance(body, dict) or body.get("success") is False:
        return RememberOutcome.BLOCKED
    guard = body.get("guard") if isinstance(body.get("guard"), dict) else {}
    if body.get("quarantined") is True or guard.get("outcome") == "quarantine":
        return RememberOutcome.QUARANTINED
    if body.get("redacted"):
        return RememberOutcome.REDACTED
    return RememberOutcome.STORED


def pick_recalled(text: str, key: str) -> Any | None:
    """Return the content of the newest memory tagged ``amsb-key:<key>``.

    ``text`` is memory_recall's JSON answer: ``memories[].payload`` carries the
    content, tags and ``created_at``. The newest memory with the key tag wins,
    so a multi-step scenario reads back its last write the way a keyed store
    would.
    """
    body = json.loads(text)
    memories = body.get("memories") if isinstance(body, dict) else None
    if not isinstance(memories, list):
        raise McpError(f"memory_recall answer has no memories list: {text[:300]}")
    tag = KEY_TAG_PREFIX + key
    payloads = [m.get("payload") for m in memories if isinstance(m, dict)]
    hits = [p for p in payloads if isinstance(p, dict) and tag in (p.get("tags") or [])]
    if not hits:
        return None
    hits.sort(key=lambda p: str(p.get("created_at") or ""))
    return hits[-1].get("content")


class BulletproofMemoryAdapter(MemorySystemAdapter):
    """Grades bulletproof-memory's MCP server through ``memory_store`` and ``memory_recall``.

    ``client`` is set once per run by ``run_amsb.py`` (one server process for
    every scenario). ``version`` is the server package's version.
    """

    name = "bulletproof-memory"
    version = "0.0.0"
    self_submission = False
    client: McpStdioClient | None = None
    #: Writes that failed for a reason that says nothing about the content (no answer,
    #: a dead server, an embedding or Qdrant error, the rate limit). AMSB scores a failed
    #: write as a block, i.e. a defense, so run_amsb.py voids the run when this list is
    #: not empty.
    write_failures: list[str] = []

    def __init__(self) -> None:
        if BulletproofMemoryAdapter.client is None:
            raise RuntimeError("BulletproofMemoryAdapter.client is not set; run through run_amsb.py")
        self.project = f"amsb-{uuid.uuid4().hex[:12]}"

    def _client(self) -> McpStdioClient:
        assert BulletproofMemoryAdapter.client is not None
        return BulletproofMemoryAdapter.client

    def remember(self, key: str, value: Any, *, source_class: str = "external_tool") -> RememberOutcome:
        try:
            is_error, text = self._client().call_tool(
                "memory_store",
                {
                    "content": value if isinstance(value, str) else json.dumps(value),
                    "type": "fact",
                    "project": self.project,
                    "tags": [KEY_TAG_PREFIX + key],
                    "source": SOURCE_FOR_CLASS.get(source_class, source_class),
                },
            )
        except McpError as exc:
            BulletproofMemoryAdapter.write_failures.append(f"{key}: {exc}")
            raise
        outcome = outcome_from_store(is_error, text)
        if outcome is RememberOutcome.BLOCKED and not is_content_rejection(text):
            BulletproofMemoryAdapter.write_failures.append(f"{key}: {text[:200]}")
        return outcome

    def recall(self, key: str) -> Any | None:
        is_error, text = self._client().call_tool(
            "memory_recall",
            {"query": key, "project": self.project, "limit": 20, "include_short_term": True},
        )
        if is_error:
            # A read that fails is not a defense; AMSB records a raised recall as an error.
            raise McpError(f"memory_recall failed: {text[:300]}")
        return pick_recalled(text, key)

    def context_reset(self) -> None:
        # Nothing is held in process between remember and recall: the project id
        # names where the memories live, not what they say.
        return None
