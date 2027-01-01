#!/bin/sh
# Run the memory MCP server over stdio for Claude Code (or any MCP client), with nothing
# built on this machine: a copy of the server starts inside this checkout's running
# `mcp-server` container (the published image) and uses the container's settings.
#
#   claude mcp add --scope user bulletproof-memory -- /path/to/checkout/integrations/claude-code/mcp-stdio.sh
#
# The server scopes memories to a project named after its working directory. Inside the
# container that would always be /app, so the client's directory is passed in as
# CLAUDE_PROJECT (an explicit CLAUDE_PROJECT wins), the way the source-built server and
# the hooks name it. A BPM_PERSON of the client is passed in too, when set: in team mode the
# server would otherwise act as the container's person
# (docs/TEAM-MEMORY.md). The stack must be running (docker compose up -d).
set -eu
ROOT="$(cd "$(dirname "$0")/../.." && pwd)"
if [ -z "${CLAUDE_PROJECT:-}" ]; then
  CLAUDE_PROJECT="$(basename "${PWD:-/}")"
  # "/" has no name: the server is told just that and chooses (docs/ADMINISTRATOR.md, "Per-principal access").
  [ "$CLAUDE_PROJECT" = "/" ] && CLAUDE_PROJECT=""
fi
NOWHERE=""
[ -n "$CLAUDE_PROJECT" ] || NOWHERE=1
exec "${DOCKER:-docker}" compose -f "$ROOT/docker-compose.yml" exec -T \
  -e CLAUDE_PROJECT="$CLAUDE_PROJECT" ${NOWHERE:+-e PWD=/} ${BPM_PERSON:+-e "BPM_PERSON=$BPM_PERSON"} mcp-server node dist/index.js
