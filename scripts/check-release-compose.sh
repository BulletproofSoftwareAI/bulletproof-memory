#!/usr/bin/env bash
# Checks that a compose file starts the release it claims: the release workflow (job
# "compose" in .github/workflows/release.yml) runs it on the rendered
# bulletproof-memory-docker-compose.yml before attaching it, and it runs the same way
# against the repo's docker-compose.yml.
#
#   1. Resolves the images with `docker compose config` (placeholder secrets; the image lines
#      take no variables) and requires the mcp-server and dashboard references to be
#      <image>:<version>@<digest> with the digests the release's image-digest.txt files record.
#   2. Starts the mcp-server image exactly as compose resolved it, over stdio, next to a
#      throwaway Qdrant (the image compose resolves for the qdrant service), sends an MCP
#      `initialize`, and requires serverInfo.version to equal <version>.
#
# Usage:
#   check-release-compose.sh --compose <file> --version <X.Y.Z> \
#     --mcp-server-digest-file <file> --dashboard-digest-file <file> [--name-prefix <prefix>]
#
# Needs docker (with the compose plugin), jq and python3. Creates one network and two
# containers named <prefix>-net, <prefix>-qdrant and <prefix>-mcp (default prefix
# bp-release-check-<timestamp>), publishes no port, and removes all three on exit.
set -euo pipefail

fail() {
  echo "check-release-compose: FAIL: $1" >&2
  exit 1
}

compose="" version="" mcp_digest_file="" dashboard_digest_file=""
prefix="bp-release-check-$(date +%Y%m%d%H%M%S)"
while [ $# -gt 0 ]; do
  [ $# -ge 2 ] || fail "option $1 needs a value"
  case "$1" in
    --compose) compose="$2" ;;
    --version) version="$2" ;;
    --mcp-server-digest-file) mcp_digest_file="$2" ;;
    --dashboard-digest-file) dashboard_digest_file="$2" ;;
    --name-prefix) prefix="$2" ;;
    *) fail "unknown option '$1'" ;;
  esac
  shift 2
done
for pair in "--compose:$compose" "--version:$version" \
  "--mcp-server-digest-file:$mcp_digest_file" "--dashboard-digest-file:$dashboard_digest_file"; do
  [ -n "${pair#*:}" ] || fail "${pair%%:*} is required"
done
[ -f "$compose" ] || fail "compose file '$compose' does not exist"
[[ "$version" =~ ^[0-9]+\.[0-9]+\.[0-9]+[0-9A-Za-z.-]*$ ]] || fail "version '$version' is not X.Y.Z (pass the tag without its leading v)"
[[ "$prefix" =~ ^[a-zA-Z0-9][a-zA-Z0-9_.-]*$ ]] || fail "name prefix '$prefix' is not a container name"

# read_digest <file> <image>: the sha256 digest the release records for the image.
read_digest() {
  local file="$1" image="$2" content re
  [ -f "$file" ] || fail "digest file '$file' does not exist"
  content=$(cat -- "$file")
  re="^ghcr\.io/[a-z0-9-]+/${image}@(sha256:[0-9a-f]{64})$"
  [[ "$content" =~ $re ]] || fail "digest file '$file' is not one line 'ghcr.io/<owner>/${image}@sha256:<64 hex>'"
  printf '%s' "${BASH_REMATCH[1]}"
}
mcp_digest=$(read_digest "$mcp_digest_file" bulletproof-memory-mcp-server)
dashboard_digest=$(read_digest "$dashboard_digest_file" bulletproof-memory-dashboard)

# 1. The images as compose resolves them. Every secret the file requires gets a placeholder;
# none of them reaches an image reference.
for k in QDRANT_API_KEY MEMPG_PASSWORD N8N_ENCRYPTION_KEY WEBHOOK_API_KEY GOVERNANCE_API_KEY SESSION_SECRET; do
  export "$k=placeholder-for-config"
done
echo "docker compose config --images:"
docker compose -f "$compose" config --images | sed 's/^/  /'
resolved=$(docker compose -f "$compose" config --format json)
mcp_ref=$(jq -er '.services["mcp-server"].image' <<< "$resolved") || fail "compose resolves no mcp-server image"
dashboard_ref=$(jq -er '.services.dashboard.image' <<< "$resolved") || fail "compose resolves no dashboard image"
qdrant_ref=$(jq -er '.services.qdrant.image' <<< "$resolved") || fail "compose resolves no qdrant image"

[[ "$mcp_ref" == ghcr.io/*/bulletproof-memory-mcp-server:"$version"@"$mcp_digest" ]] \
  || fail "mcp-server resolves to '$mcp_ref', expected ghcr.io/<owner>/bulletproof-memory-mcp-server:${version}@${mcp_digest}"
[[ "$dashboard_ref" == ghcr.io/*/bulletproof-memory-dashboard:"$version"@"$dashboard_digest" ]] \
  || fail "dashboard resolves to '$dashboard_ref', expected ghcr.io/<owner>/bulletproof-memory-dashboard:${version}@${dashboard_digest}"
echo "mcp-server resolves to $mcp_ref"
echo "dashboard resolves to $dashboard_ref"

# 2. The MCP handshake against the resolved mcp-server image.
net="${prefix}-net" qdrant="${prefix}-qdrant" mcp="${prefix}-mcp"
cleanup() {
  docker rm -f -v "$mcp" "$qdrant" > /dev/null 2>&1 || true
  docker network rm "$net" > /dev/null 2>&1 || true
}
trap cleanup EXIT

docker pull -q "$qdrant_ref" > /dev/null
docker pull -q "$mcp_ref" > /dev/null
docker network create "$net" > /dev/null
docker run -d --name "$qdrant" --network "$net" --network-alias qdrant "$qdrant_ref" > /dev/null
for _ in $(seq 1 30); do
  if docker exec "$qdrant" bash -c 'exec 3<>/dev/tcp/127.0.0.1/6333' > /dev/null 2>&1; then break; fi
  sleep 2
done
docker exec "$qdrant" bash -c 'exec 3<>/dev/tcp/127.0.0.1/6333' > /dev/null 2>&1 || fail "qdrant did not open 6333 within 60s"

# Sends initialize, reads stdout until the response with id 1 (or 90 s pass), prints
# serverInfo.version. The server's stderr is shown when it does not answer.
reported=$(python3 -I - "$mcp" "$net" "$mcp_ref" <<'PY'
import json, os, select, subprocess, sys, tempfile, time

name, net, ref = sys.argv[1:4]
errlog = tempfile.TemporaryFile()  # a file, not a pipe: a chatty server cannot stall on it
proc = subprocess.Popen(
    ["docker", "run", "--rm", "-i", "--init", "--pull", "never", "--name", name,
     "--network", net, "-e", "QDRANT_URL=http://qdrant:6333", ref],
    stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=errlog)
init = {"jsonrpc": "2.0", "id": 1, "method": "initialize",
        "params": {"protocolVersion": "2025-06-18", "capabilities": {},
                   "clientInfo": {"name": "release-compose-check", "version": "1"}}}
proc.stdin.write((json.dumps(init) + "\n").encode())
proc.stdin.flush()
deadline, buf, answer = time.monotonic() + 90, b"", None
while answer is None and time.monotonic() < deadline:
    ready, _, _ = select.select([proc.stdout], [], [], 1)
    if not ready:
        if proc.poll() is not None:
            break
        continue
    chunk = os.read(proc.stdout.fileno(), 65536)
    if not chunk:
        break
    buf += chunk
    while b"\n" in buf:
        line, buf = buf.split(b"\n", 1)
        line = line.strip()
        if not line.startswith(b"{"):
            continue
        try:
            msg = json.loads(line)
        except ValueError:
            continue
        if msg.get("id") == 1:
            answer = msg
            break
proc.stdin.close()
try:
    proc.wait(timeout=10)
except subprocess.TimeoutExpired:
    proc.kill()
if answer is None:
    errlog.seek(0)
    err = errlog.read().decode(errors="replace").splitlines()[-20:]
    sys.stderr.write("no initialize response; server stderr:\n" + "\n".join("  " + l for l in err) + "\n")
    sys.exit(1)
info = (answer.get("result") or {}).get("serverInfo") or {}
sys.stderr.write("initialize -> serverInfo %s\n" % json.dumps(info))
version = info.get("version")
if not isinstance(version, str):
    sys.stderr.write("initialize answered without serverInfo.version: %s\n" % json.dumps(answer))
    sys.exit(1)
print(version)
PY
) || fail "the MCP handshake with $mcp_ref did not complete"

[ "$reported" = "$version" ] || fail "$mcp_ref reports serverInfo.version '$reported', expected '$version'"
echo "OK: $mcp_ref reports serverInfo.version $reported"
