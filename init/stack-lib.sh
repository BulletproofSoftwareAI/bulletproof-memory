# shellcheck shell=bash
# What init/backup.sh, init/restore.sh and install.sh have in common. To be sourced; ROOT is the checkout.

compose() { "${DOCKER:-docker}" compose -f "$ROOT/docker-compose.yml" "$@"; }

# A setting as compose sees it: the shell's, else the one in .env.
setting() {
    if [ -n "${!1+set}" ]; then printf '%s\n' "${!1}"; return; fi
    [ -f "$ROOT/.env" ] || return 0
    sed -n -E "s/^[[:space:]]*(export[[:space:]]+)?$1[[:space:]]*=[[:space:]]*//p" "$ROOT/.env" | tail -n 1 |
        sed -E -e "s/^\"([^\"]*)\".*/\1/" -e "s/^'([^']*)'.*/\1/" -e 's/(^|[[:space:]])#.*$//'
}

# Is this a server for shared memories only (docs/PRIVATE-MEMORY.md)? Any value but "off" counts as on, as in the server.
shared_only() {
    case "$(setting BPM_SHARED_ONLY | tr -d '[:space:]' | tr '[:upper:]' '[:lower:]')" in ""|off) return 1 ;; esac
}

same_address() { printf '%s\n' "${1%/}" | sed -E 's#^http://(localhost|0\.0\.0\.0|\[::1?\]):#http://127.0.0.1:#'; }

# Set QDRANT_URL to the Qdrant of this stack, whatever port it is published on. An address that is already set, for
# example for another program, and names another one is refused: Postgres would come from here, Qdrant from there.
# On failure WHY says what is wrong.
stack_qdrant() {
    local published
    published="$(compose port qdrant 6333 </dev/null)" && [ -n "$published" ] || { WHY="the stack's Qdrant is not running"; return 1; }
    published="$(same_address "http://$published")"
    if [ -n "${QDRANT_URL:-}" ] && [ "$(same_address "$QDRANT_URL")" != "$published" ]; then
        # shellcheck disable=SC2034 # read by the script that sources this
        WHY="QDRANT_URL is set to another Qdrant than the one of this stack ($published). Unset it"
        return 1
    fi
    export QDRANT_URL="$published"
}
