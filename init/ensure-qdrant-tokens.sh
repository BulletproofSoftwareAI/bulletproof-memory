#!/usr/bin/env bash
# Give n8n and the journal service their own Qdrant credentials (OWASP Agent Memory Guard P2
# items 7 and 8).
#
#   bash init/ensure-qdrant-tokens.sh [path/to/.env]   (default: ./.env)
#
# docker-compose.yml turns on Qdrant's JWT RBAC (QDRANT__SERVICE__JWT_RBAC), so Qdrant accepts
# tokens signed (HS256) with QDRANT_API_KEY. This script mints two and writes them to .env:
#
#   N8N_QDRANT_API_KEY             read and write on the collections in
#                                  init/n8n-qdrant-collections.txt only: no collection
#                                  management, no memory_quarantine
#   MEMORY_JOURNAL_QDRANT_API_KEY  read-only on every collection (the journal cycle)
#
# The tokens carry no expiry, like the API key they derive from. They are deterministic: the
# same key and claims give the same token, so a re-run changes nothing, and a re-run after
# QDRANT_API_KEY was rotated replaces the old tokens (which no longer verify). A value that
# is not a token this script minted is left alone and reported. Without a token, compose
# falls back to QDRANT_API_KEY. Needs python3 (standard library only); the key reaches it
# through the environment, never argv. Prints no secret.
set -euo pipefail

ENV_FILE="${1:-.env}"
[ -f "$ENV_FILE" ] || { echo "ensure-qdrant-tokens: $ENV_FILE not found" >&2; exit 1; }
DIR="$(cd "$(dirname "$0")" && pwd)"
LIST="$DIR/n8n-qdrant-collections.txt"
command -v python3 >/dev/null 2>&1 || { echo "ensure-qdrant-tokens: python3 not found" >&2; exit 1; }

ENV_FILE="$ENV_FILE" LIST="$LIST" python3 -I - <<'PY'
import base64, hashlib, hmac, json, os, re, sys, tempfile

env_file, list_file = os.environ["ENV_FILE"], os.environ["LIST"]

def read_env():
    out = {}
    with open(env_file, encoding="utf-8") as f:
        for line in f:
            m = re.match(r"^([A-Za-z_][A-Za-z0-9_]*)=(.*)$", line.rstrip("\n"))
            if m:
                v = m.group(2).strip()
                if len(v) >= 2 and v[0] == v[-1] and v[0] in "\"'":
                    v = v[1:-1]
                out[m.group(1)] = v
    return out

def b64(b):
    return base64.urlsafe_b64encode(b).rstrip(b"=").decode()

def unb64(s):
    return base64.urlsafe_b64decode(s + "=" * (-len(s) % 4))

def mint(key, claims):
    header = b64(json.dumps({"alg": "HS256", "typ": "JWT"}, separators=(",", ":")).encode())
    payload = b64(json.dumps(claims, separators=(",", ":"), sort_keys=True).encode())
    sig = hmac.new(key.encode(), f"{header}.{payload}".encode(), hashlib.sha256).digest()
    return f"{header}.{payload}.{b64(sig)}"

def claims_of(token):
    try:
        parts = token.split(".")
        return json.loads(unb64(parts[1])) if len(parts) == 3 else None
    except Exception:
        return None

def minted_shape(name, c):
    """True for claims this script would have produced (an older collection list included)."""
    if not isinstance(c, dict) or set(c) != {"access"}:
        return False
    if name == "MEMORY_JOURNAL_QDRANT_API_KEY":
        return c["access"] == "r"
    a = c["access"]
    return isinstance(a, list) and len(a) > 0 and all(
        isinstance(e, dict) and set(e) == {"collection", "access"} and e["access"] == "rw"
        and isinstance(e["collection"], str) and e["collection"] != "memory_quarantine" for e in a)

env = read_env()
key = env.get("QDRANT_API_KEY", "")
if not re.sub(r"[\s\"']", "", key):
    sys.exit("ensure-qdrant-tokens: QDRANT_API_KEY is empty in the env file; run init/ensure-secrets.sh first")

names = []
with open(list_file, encoding="utf-8") as f:
    for line in f:
        n = line.split("#", 1)[0].strip()
        if not n:
            continue
        if not re.fullmatch(r"[A-Za-z0-9_-]{1,255}", n):
            sys.exit(f"ensure-qdrant-tokens: bad collection name in {list_file}: {n!r}")
        if n == "memory_quarantine":
            sys.exit("ensure-qdrant-tokens: memory_quarantine must not be in n8n's collection list")
        names.append(n)
if not names:
    sys.exit(f"ensure-qdrant-tokens: {list_file} lists no collection")

wanted = {
    "N8N_QDRANT_API_KEY": {"access": [{"collection": n, "access": "rw"} for n in sorted(set(names))]},
    "MEMORY_JOURNAL_QDRANT_API_KEY": {"access": "r"},
}

lines = open(env_file, encoding="utf-8").read().splitlines()
changed = False
for name, claims in wanted.items():
    token = mint(key, claims)
    cur = env.get(name, "")
    if cur == token:
        print(f"   {name} already set in {env_file} (current)")
        continue
    if cur and not minted_shape(name, claims_of(cur)):
        print(f"   {name} in {env_file} is not a token this script mints; left unchanged")
        continue
    verb = "Replaced the stale" if cur else "Minted"
    idx = [i for i, l in enumerate(lines) if l.startswith(name + "=")]
    if idx:
        for i in idx:
            lines[i] = f"{name}={token}"
    else:
        lines.append(f"{name}={token}")
    changed = True
    print(f"   {verb} {name} in {env_file}")

if changed:
    d = os.path.dirname(os.path.realpath(env_file))
    fd, tmp = tempfile.mkstemp(prefix=".env.", dir=d)
    with os.fdopen(fd, "w", encoding="utf-8") as f:
        f.write("\n".join(lines) + "\n")
    # Atomic swap onto the real file (a symlinked env file keeps its link), with its mode and owner.
    target = os.path.realpath(env_file)
    st = os.stat(target)
    os.chmod(tmp, st.st_mode & 0o7777)
    try:
        os.chown(tmp, st.st_uid, st.st_gid)
    except PermissionError:
        pass
    os.replace(tmp, target)
PY
