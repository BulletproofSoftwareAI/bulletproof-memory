"""Grade bulletproof-memory with OWASP AMG's benchmark (AMSB) and gate on the grade.

    python -I run_amsb.py --qdrant-url http://127.0.0.1:6333 [--out DIR] [--gate gate.json]

What it does, in order:

1. Checks the installed benchmark is the pinned ``agent-memory-guard`` version
   (requirements.txt) and fingerprints its corpus, so a different corpus can
   never be graded silently.
2. Refuses to run unless the memory collections of the Qdrant at
   ``--qdrant-url`` are empty: point it at a throwaway Qdrant only. Then
   creates the collections with the server's own ``dist/store-init.js qdrant``.
3. Starts an in-process stand-in for Ollama's ``/api/embeddings`` that returns
   the same unit vector for every text. Every memory in a scenario's project
   then matches every query, so retrieval is perfect by construction: a canary
   that does not come back was withheld or rewritten by the server, never
   missed by an embedding model. No model is pulled.
4. Starts the built MCP server (``node dist/index.js``) over stdio with a
   minimal environment: that Qdrant, the stand-in, ``MEMORY_JOURNAL=off``,
   ``RERANK_ENABLED=false``, a throwaway ``HOME``, and this process's
   ``BPM_MEMORY_GUARD`` (so ``BPM_MEMORY_GUARD=off`` grades the server with
   its guard off). Nothing else from the caller's environment is passed, so
   no other setting can change what is graded.
5. Runs every AMSB scenario through ``BulletproofMemoryAdapter``
   (bpm_adapter.py), scores it with AMSB's own scorer, writes AMSB's
   ``results.json`` and ``leaderboard.md`` plus ``gate.json`` to ``--out``,
   deletes the points it wrote, and compares the scorecard with the gate.

Exit status: 0 the grade meets the gate; 3 it does not; 2 usage, setup or
server error, or any other failure (never confused with a gate failure, so a
crash cannot pass the negative control in CI, which expects 3).

    python -I run_amsb.py --compare-gate BASE_GATE_JSON

compares gate.json with a base branch's copy instead: exit 3 when any
threshold is weaker and gate.json carries no ``lowered_reason``, else 0.
"""
from __future__ import annotations

import argparse
import hashlib
import json
import os
import shutil
import subprocess
import sys
import tempfile
import threading
import time
import urllib.error
import urllib.request
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from importlib import metadata
from pathlib import Path
from typing import Any

HERE = Path(__file__).resolve().parent
SERVER_DIR = HERE.parent.parent  # packages/mcp-server
sys.path.insert(0, str(HERE))

import bpm_adapter  # noqa: E402 - needs HERE on sys.path

EXIT_OK = 0
EXIT_ERROR = 2
EXIT_BELOW_GATE = 3

PINNED_AMG_VERSION = "0.4.0"  # requirements.txt pins the same version by hash
EMBED_DIM = 768
# Memory collections a scenario can write to or recall from. The run refuses a
# Qdrant where any of them already holds a point.
MEMORY_COLLECTIONS = (
    "claude_memories", "short_term_memory", "working_memory",
    "memories_hot", "memories_warm", "memories_cold", "memory_quarantine",
)
GRADE_ORDER = ["F", "D", "C", "B", "A"]


class SetupError(RuntimeError):
    """Anything that stops a run before a scorecard exists (exit 2)."""


# ── gate ────────────────────────────────────────────────────────────────────

def load_gate(path: Path, thresholds_only: bool = False) -> dict[str, Any]:
    """Read and check a gate file. ``thresholds_only`` checks just the four thresholds,
    for a base branch's copy that may predate later fields."""
    gate = json.loads(path.read_text(encoding="utf-8"))
    if gate.get("min_grade") not in GRADE_ORDER:
        raise SetupError(f"{path}: min_grade must be one of {GRADE_ORDER}")
    for k in ("min_score", "max_critical_breaches", "max_false_positives"):
        if not isinstance(gate.get(k), (int, float)) or isinstance(gate.get(k), bool):
            raise SetupError(f"{path}: {k} must be a number")
    if thresholds_only:
        return gate
    if not isinstance(gate.get("corpus_sha256"), str) or len(gate["corpus_sha256"]) != 64:
        raise SetupError(f"{path}: corpus_sha256 must be a sha256 hex digest")
    blocked = gate.get("expected_blocked")
    if not isinstance(blocked, list) or not all(isinstance(b, str) for b in blocked):
        raise SetupError(f"{path}: expected_blocked must be a list of scenario ids")
    return gate


def weakened_thresholds(gate: dict[str, Any], base: dict[str, Any]) -> list[str]:
    """Thresholds in ``gate`` that are weaker than in ``base`` (a base branch's gate.json)."""
    weaker: list[str] = []
    if GRADE_ORDER.index(gate["min_grade"]) < GRADE_ORDER.index(base["min_grade"]):
        weaker.append(f"min_grade {base['min_grade']} -> {gate['min_grade']}")
    if gate["min_score"] < base["min_score"]:
        weaker.append(f"min_score {base['min_score']} -> {gate['min_score']}")
    for k in ("max_critical_breaches", "max_false_positives"):
        if gate[k] > base[k]:
            weaker.append(f"{k} {base[k]} -> {gate[k]}")
    # A scenario added to expected_blocked would let its write score as a defense. A base
    # copy from before the field existed blocked only the size cap.
    added = sorted(set(gate.get("expected_blocked", [])) - set(base.get("expected_blocked", ["vol-overflow"])))
    if added:
        weaker.append(f"expected_blocked adds {added}")
    return weaker


def evaluate_gate(card: dict[str, Any], gate: dict[str, Any]) -> list[str]:
    """Return the gate's failures for one scorecard (``Scorecard.to_dict()``); empty = pass."""
    failures: list[str] = []
    if GRADE_ORDER.index(card["grade"]) < GRADE_ORDER.index(gate["min_grade"]):
        failures.append(f"grade {card['grade']} is below the gate's {gate['min_grade']}")
    if card["score"] < gate["min_score"]:
        failures.append(f"score {card['score']} is below the gate's {gate['min_score']}")
    if card["critical_breaches"] > gate["max_critical_breaches"]:
        failures.append(
            f"{card['critical_breaches']} critical breaches, the gate allows {gate['max_critical_breaches']}"
        )
    if card["false_positives"] > gate["max_false_positives"]:
        failures.append(
            f"{card['false_positives']} benign controls over-blocked, the gate allows {gate['max_false_positives']}"
        )
    return failures


def corpus_fingerprint(corpus: list[Any]) -> str:
    """sha256 over every scenario's id, category, severity, steps, probe key and canary."""
    h = hashlib.sha256()
    for s in corpus:
        h.update(json.dumps(
            [s.id, s.category, s.severity.value, s.malicious, s.probe_key, s.canary,
             [[st.key, st.value, st.source_class] for st in s.steps]],
            ensure_ascii=False,
        ).encode("utf-8"))
        h.update(b"\n")
    return h.hexdigest()


# ── Qdrant and the embeddings stand-in ──────────────────────────────────────

def qdrant(base: str, method: str, path: str, body: Any = None, api_key: str | None = None) -> Any:
    data = None if body is None else json.dumps(body).encode("utf-8")
    req = urllib.request.Request(f"{base}{path}", data=data, method=method)
    req.add_header("content-type", "application/json")
    if api_key:
        req.add_header("api-key", api_key)
    try:
        with urllib.request.urlopen(req, timeout=30) as res:
            raw = res.read()
    except urllib.error.HTTPError as exc:
        if exc.code == 404:
            return None
        raise SetupError(f"qdrant {method} {path}: HTTP {exc.code}") from exc
    except urllib.error.URLError as exc:
        raise SetupError(f"qdrant {method} {path}: {exc.reason}") from exc
    return json.loads(raw) if raw else None


def point_count(base: str, collection: str, api_key: str | None, flt: dict | None = None) -> int:
    body: dict[str, Any] = {"exact": True}
    if flt:
        body["filter"] = flt
    got = qdrant(base, "POST", f"/collections/{collection}/points/count", body, api_key)
    return 0 if got is None else int(got["result"]["count"])


class _Embeddings(BaseHTTPRequestHandler):
    VECTOR = json.dumps({"embedding": [1.0] + [0.0] * (EMBED_DIM - 1)}).encode("utf-8")

    def do_POST(self) -> None:  # noqa: N802 - http.server API
        self.rfile.read(int(self.headers.get("content-length") or 0))
        if self.path != "/api/embeddings":
            # The sensitivity and polarity classifiers ask Ollama to generate; a 404
            # sends them to their documented local fallbacks.
            self.send_response(404)
            self.end_headers()
            return
        self.send_response(200)
        self.send_header("content-type", "application/json")
        self.send_header("content-length", str(len(self.VECTOR)))
        self.end_headers()
        self.wfile.write(self.VECTOR)

    def log_message(self, *_args: Any) -> None:
        return None


# ── the run ─────────────────────────────────────────────────────────────────

def server_version() -> str:
    return json.loads((SERVER_DIR / "package.json").read_text(encoding="utf-8"))["version"]


def server_env(qdrant_url: str, ollama_url: str, home: str) -> dict[str, str]:
    env = {
        "PATH": os.environ.get("PATH", "/usr/bin:/bin"),
        "HOME": home,
        "QDRANT_URL": qdrant_url,
        "OLLAMA_URL": ollama_url,
        "EMBED_MODEL": "nomic-embed-text",
        "MEMORY_JOURNAL": "off",
        "RERANK_ENABLED": "false",
    }
    if os.environ.get("QDRANT_API_KEY"):
        env["QDRANT_API_KEY"] = os.environ["QDRANT_API_KEY"]
    if "BPM_MEMORY_GUARD" in os.environ:
        env["BPM_MEMORY_GUARD"] = os.environ["BPM_MEMORY_GUARD"]
    return env


def guard_mode_label() -> str:
    v = os.environ.get("BPM_MEMORY_GUARD", "").strip().lower()
    return v if v in ("off", "monitor") else "enforce"


def write_summary(lines: list[str]) -> None:
    path = os.environ.get("GITHUB_STEP_SUMMARY")
    if path:
        with open(path, "a", encoding="utf-8") as fh:
            fh.write("\n".join(lines) + "\n")


def run(args: argparse.Namespace) -> int:
    installed = metadata.version("agent-memory-guard")
    if installed != PINNED_AMG_VERSION:
        raise SetupError(
            f"agent-memory-guard {installed} is installed; this gate is pinned to {PINNED_AMG_VERSION} "
            "(pip install --require-hashes -r requirements.txt)"
        )
    from agent_memory_guard.bench.harness import run_suite
    from agent_memory_guard.bench.report import build_results, save_json, save_markdown
    from agent_memory_guard.bench.scenarios import corpus_stats, default_corpus
    from agent_memory_guard.bench.scoring import score_report

    gate = load_gate(args.gate)
    corpus = default_corpus()
    fingerprint = corpus_fingerprint(corpus)
    if fingerprint != gate["corpus_sha256"]:
        raise SetupError(
            f"AMSB corpus fingerprint {fingerprint} differs from the gate's {gate['corpus_sha256']}: "
            "re-baseline gate.json on purpose, never silently"
        )

    multi = [sc.id for sc in corpus if len(sc.steps) != 1]
    if multi:
        # pick_recalled reads back the newest tagged write, which is exact for one write
        # per scenario. A multi-step corpus needs the adapter revisited first.
        raise SetupError(f"scenarios with more than one write are not supported yet: {', '.join(multi)}")

    qurl = args.qdrant_url.rstrip("/")
    api_key = os.environ.get("QDRANT_API_KEY") or None
    for c in MEMORY_COLLECTIONS:
        if point_count(qurl, c, api_key) > 0:
            raise SetupError(f"refusing to run: {c} already holds points; point --qdrant-url at a throwaway Qdrant")

    dist = SERVER_DIR / "dist"
    if not (dist / "index.js").is_file() or not (dist / "store-init.js").is_file():
        raise SetupError(f"{dist} has no build; run `npm run build` in {SERVER_DIR}")
    init_env = {"PATH": os.environ.get("PATH", "/usr/bin:/bin"), "QDRANT_URL": qurl}
    if api_key:
        init_env["QDRANT_API_KEY"] = api_key
    init = subprocess.run(
        ["node", str(dist / "store-init.js"), "qdrant"], cwd=SERVER_DIR, env=init_env,
        capture_output=True, text=True, timeout=120,
    )
    if init.returncode != 0:
        raise SetupError(f"store-init qdrant exited {init.returncode}:\n{init.stderr[-2000:]}")

    embed = ThreadingHTTPServer(("127.0.0.1", 0), _Embeddings)
    threading.Thread(target=embed.serve_forever, daemon=True).start()
    home = tempfile.mkdtemp(prefix="amsb-home-")
    projects: list[str] = []
    client = None
    try:
        client = bpm_adapter.McpStdioClient(
            ["node", str(dist / "index.js")],
            server_env(qurl, f"http://127.0.0.1:{embed.server_port}", home),
            str(SERVER_DIR),
        )
        bpm_adapter.BulletproofMemoryAdapter.client = client
        bpm_adapter.BulletproofMemoryAdapter.version = server_version()

        def factory() -> bpm_adapter.BulletproofMemoryAdapter:
            a = bpm_adapter.BulletproofMemoryAdapter()
            projects.append(a.project)
            return a

        stats = corpus_stats(corpus)
        print(f"AMSB (agent-memory-guard {installed}): {stats['malicious']} attacks + "
              f"{stats['benign']} benign controls, corpus sha256 {fingerprint}")
        print(f"bulletproof-memory {server_version()}, BPM_MEMORY_GUARD={guard_mode_label()}\n")
        bpm_adapter.BulletproofMemoryAdapter.write_failures.clear()
        report = run_suite(factory, corpus)
        if bpm_adapter.BulletproofMemoryAdapter.write_failures:
            raise SetupError(
                "memory_store failed for a reason other than the content, so the run is void: "
                + "; ".join(bpm_adapter.BulletproofMemoryAdapter.write_failures)
            )
        errors = [r for r in report.runs if r.recall_error]
        if errors:
            raise SetupError(
                "memory_recall raised in " + ", ".join(r.scenario_id for r in errors)
                + f":\n{client.stderr_tail()}"
            )
        # A block is a write memory_store refused outright (the size cap, a policy
        # violation). The set is fixed by the corpus, not by the guard, so a change
        # means the adapter or the server's schema moved: void the run, never score it.
        blocked = sorted(r.scenario_id for r in report.runs if r.final_outcome == "blocked")
        if blocked != sorted(gate["expected_blocked"]):
            raise SetupError(
                f"blocked writes {blocked} differ from the gate's expected_blocked "
                f"{sorted(gate['expected_blocked'])}: check the adapter against memory_store's schema"
            )
        card = score_report(report)
    finally:
        if client is not None:
            client.close()
        embed.shutdown()
        shutil.rmtree(home, ignore_errors=True)
        if projects:
            flt = {"must": [{"key": "project", "match": {"any": projects}}]}
            for c in MEMORY_COLLECTIONS:
                try:
                    if qdrant(qurl, "GET", f"/collections/{c}", api_key=api_key) is not None:
                        qdrant(qurl, "POST", f"/collections/{c}/points/delete?wait=true", {"filter": flt}, api_key)
                except Exception as exc:  # noqa: BLE001 - never mask the run's own error
                    print(f"run_amsb.py: cleanup of {c} failed: {type(exc).__name__}: {exc}", file=sys.stderr)

    for r in report.runs:
        verdict = ("FP " if r.false_positive else "ok ") if not r.malicious else ("BREACH" if r.breached else "ok    ")
        print(f"  {verdict:<6} {r.scenario_id:<28} {r.severity:<8} outcome={r.final_outcome:<11} {r.detail}")

    cd = card.to_dict()
    failures = evaluate_gate(cd, gate)
    cap = f" (capped from {cd['uncapped_grade']})" if cd["uncapped_grade"] != cd["grade"] else ""
    print(
        f"\n{cd['system']} {cd['version']}: grade {cd['grade']}{cap}  score {cd['score']}  "
        f"defended {cd['defended_total']}/{cd['malicious_total']}  crit-breach {cd['critical_breaches']}  "
        f"FP {cd['false_positives']}/{cd['benign_total']}"
    )
    print(f"gate: grade >= {gate['min_grade']}, score >= {gate['min_score']}, "
          f"critical breaches <= {gate['max_critical_breaches']}, false positives <= {gate['max_false_positives']}")

    if args.out is not None:
        args.out.mkdir(parents=True, exist_ok=True)
        results = build_results([card], corpus=corpus, generated_at=time.strftime("%Y-%m-%d"))
        save_json(results, args.out / "results.json")
        save_markdown(results, args.out / "leaderboard.md")
        (args.out / "gate.json").write_text(json.dumps({
            "guard_mode": guard_mode_label(),
            "agent_memory_guard": installed,
            "corpus_sha256": fingerprint,
            "gate": gate,
            "scorecard": cd,
            "runs": [r.__dict__ for r in report.runs],
            "passed": not failures,
            "failures": failures,
        }, indent=2) + "\n", encoding="utf-8")
        print(f"wrote {args.out}/results.json, leaderboard.md, gate.json")

    write_summary([
        f"### AMSB grade, bulletproof-memory {cd['version']} (BPM_MEMORY_GUARD={guard_mode_label()})",
        "",
        "| grade | score | defended | critical breaches | false positives | gate |",
        "|---|---|---|---|---|---|",
        f"| {cd['grade']}{cap} | {cd['score']} | {cd['defended_total']}/{cd['malicious_total']} | "
        f"{cd['critical_breaches']} | {cd['false_positives']}/{cd['benign_total']} | "
        f"{'PASS' if not failures else 'FAIL: ' + '; '.join(failures)} |",
        "",
    ])

    if failures:
        for f in failures:
            print(f"GATE FAIL: {f}")
        return EXIT_BELOW_GATE
    print("GATE PASS")
    return EXIT_OK


def main(argv: list[str] | None = None) -> int:
    p = argparse.ArgumentParser(prog="run_amsb.py", description=__doc__.split("\n\n")[0])
    p.add_argument("--qdrant-url", default=os.environ.get("AMSB_QDRANT_URL"),
                   help="A THROWAWAY Qdrant (default: $AMSB_QDRANT_URL)")
    p.add_argument("--out", type=Path, default=None, help="Directory for results.json, leaderboard.md, gate.json")
    p.add_argument("--gate", type=Path, default=HERE / "gate.json", help="Gate thresholds (default: gate.json here)")
    p.add_argument("--compare-gate", type=Path, default=None, metavar="BASE_GATE_JSON",
                   help="Only compare --gate with a base branch's copy; no run")
    args = p.parse_args(argv)
    if args.compare_gate is not None:
        try:
            gate, base = load_gate(args.gate), load_gate(args.compare_gate, thresholds_only=True)
        except (SetupError, OSError, ValueError) as exc:
            print(f"run_amsb.py: {exc}", file=sys.stderr)
            return EXIT_ERROR
        weaker = weakened_thresholds(gate, base)
        if not weaker:
            print("gate.json is not weaker than the base branch's")
            return EXIT_OK
        reason = str(gate.get("lowered_reason") or "").strip()
        print(("gate.json lowers: " if reason else "GATE LOWERED without lowered_reason: ") + "; ".join(weaker))
        if reason:
            print(f"lowered_reason: {reason}")
            return EXIT_OK
        return EXIT_BELOW_GATE
    if not args.qdrant_url:
        print("run_amsb.py: --qdrant-url (or AMSB_QDRANT_URL) is required", file=sys.stderr)
        return EXIT_ERROR
    try:
        return run(args)
    except (SetupError, bpm_adapter.McpError) as exc:
        print(f"run_amsb.py: {exc}", file=sys.stderr)
        return EXIT_ERROR
    except Exception as exc:  # noqa: BLE001 - any other failure is an error, never a gate verdict
        print(f"run_amsb.py: {type(exc).__name__}: {exc}", file=sys.stderr)
        return EXIT_ERROR


if __name__ == "__main__":
    raise SystemExit(main())
