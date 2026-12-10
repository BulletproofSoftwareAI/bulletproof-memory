"""Where a credential may be sent (the dashboard's half).

The rule of packages/mcp-server/src/credential-hosts.ts, with the same table entries for
the names the dashboard sends (tests/fixtures/credential-hosts.json):

* ``<NAME>_ALLOWED_HOSTS`` set to anything but blanks: the credential, from either source,
  goes only to the hosts it lists (comma- or whitespace-separated, case-insensitive,
  ``[::1]`` equals ``::1``; a Unix-socket directory compared as written).
* Unset or blank: a credential read from ``<NAME>_FILE`` goes only to ``defaults``
  (loopback plus the stack's service name); one from the old plain ``<NAME>`` is not
  checked, as before.
* A URL destination must be http:// or https://, with no user name or password.

Checked in secret_files.load() before any secret file is read, and again by main.py once
config.yaml is loaded (it can move the Qdrant URL). Requests carrying a credential never
follow redirects.
"""
from __future__ import annotations

import re
from dataclasses import dataclass
from typing import Mapping
from urllib.parse import urlsplit

LOOPBACK_HOSTS = ("localhost", "127.0.0.1", "::1")


@dataclass(frozen=True)
class CredentialHostRule:
    destination: str
    kind: str  # "url" | "host"
    defaults: tuple[str, ...]
    fallback: str  # what this process uses when the destination variable is unset


CREDENTIAL_HOST_RULES: dict[str, CredentialHostRule] = {
    "QDRANT_API_KEY": CredentialHostRule("QDRANT_URL", "url", LOOPBACK_HOSTS + ("qdrant",), "http://qdrant:6333"),
    "MEMPG_PASSWORD": CredentialHostRule("MEMPG_HOST", "host", LOOPBACK_HOSTS + ("postgres",), "postgres"),
    "DECISIONS_PG_PASSWORD": CredentialHostRule("DECISIONS_PG_HOST", "host", LOOPBACK_HOSTS + ("postgres",), "localhost"),
    # The MCP server's governance bridge: the memory edit route re-screens content through it.
    "GOVERNANCE_API_KEY": CredentialHostRule("GOVERNANCE_URL", "url", LOOPBACK_HOSTS + ("mcp-server",), "http://mcp-server:5681"),
}


def normalise_host(h: str) -> str:
    t = h.strip()
    if t.startswith("/"):
        return t
    if t.startswith("[") and t.endswith("]"):
        t = t[1:-1]
    return t.lower()


def _field(rule, key):
    return rule[key] if isinstance(rule, dict) else getattr(rule, key)


def allowed_hosts(rule, source: str, allowed_raw: str | None) -> list[str] | None:
    if allowed_raw is not None and allowed_raw.strip():
        return [normalise_host(h) for h in re.split(r"[\s,]+", allowed_raw) if h]
    return list(_field(rule, "defaults")) if source == "file" else None


def destination_host(rule, destination: str) -> str | None:
    if _field(rule, "kind") == "host":
        return normalise_host(destination) if destination.strip() else None
    try:
        split = urlsplit(destination)
        host = split.hostname
        split.port  # noqa: B018 - raises on a malformed port
    except ValueError:
        return None
    if split.scheme not in ("http", "https") or not host:
        return None
    if "@" in split.netloc or split.username is not None or split.password is not None:
        return None
    return normalise_host(host)


def destination_verdict(rule, source: str, allowed_raw: str | None, destination: str) -> str:
    hosts = allowed_hosts(rule, source, allowed_raw)
    if hosts is None:
        return "unchecked"
    host = destination_host(rule, destination)
    return "allow" if host is not None and host in hosts else "refuse"


def destination_refusal(env: Mapping[str, str], destinations: Mapping[str, str] | None = None) -> str | None:
    """The first refusal, naming variables only (never a value or the destination), or None.

    ``destinations`` overrides the destination of a credential (main.py passes the Qdrant
    URL it really uses, config.yaml included). Reads no file.
    """
    for name, rule in CREDENTIAL_HOST_RULES.items():
        from_file = bool(env.get(name + "_FILE", ""))
        from_env = bool(env.get(name, ""))
        if not from_file and not from_env:
            continue
        allowed_var = name + "_ALLOWED_HOSTS"
        destination = (destinations or {}).get(name) or env.get(rule.destination) or rule.fallback
        if destination_verdict(rule, "file" if from_file else "env", env.get(allowed_var), destination) != "refuse":
            continue
        label = name + "_FILE" if from_file else name
        defaults = ""
        if from_file and not env.get(allowed_var, "").strip():
            defaults = f" (default for a credential read from a file: {', '.join(rule.defaults)})"
        shape = f", or {rule.destination} is not an http(s) URL without a user name or password" if rule.kind == "url" else ""
        return (f"{label} is bound for a host not allowed: the host of {rule.destination} is not in "
                f"{allowed_var}{defaults}{shape}; nothing was read or sent")
    return None
