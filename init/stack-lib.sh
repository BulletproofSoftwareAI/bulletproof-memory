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

# What the assistant's stdio session may do, in words, as the server decides it (docs/ADMINISTRATOR.md, "Per-principal access").
access_note() {
    if [ -n "$(setting BPM_ACCESS_POLICY_FILE)" ]; then echo "as the access policy file says (BPM_ACCESS_POLICY_FILE)"; return; fi
    case "$(setting BPM_ACCESS_DEFAULT | tr -d '[:space:]' | tr '[:upper:]' '[:lower:]')" in
        agent) echo "read and write (BPM_ACCESS_DEFAULT=agent); admin gives it every grant" ;;
        admin) echo "every grant, erasure and bulk edits included (BPM_ACCESS_DEFAULT=admin); agent gives it read and write only" ;;
        "") echo "read and write, the default since 4.0.0 (BPM_ACCESS_DEFAULT is not set); admin gives it every grant, as before" ;;
        *) echo "nothing: BPM_ACCESS_DEFAULT must be agent or admin" ;;
    esac
}

same_address() { printf '%s\n' "${1%/}" | sed -E 's#^http://(localhost|0\.0\.0\.0|\[::1?\]):#http://127.0.0.1:#'; }

# One variable of the containers of a service, running or not, as "setting=<value>"; "none" without a container.
# Only this variable is printed, never the rest of the environment: it has the secrets.
container_setting() { # service variable
    local ids said
    ids="$(compose ps --all --quiet "$1" </dev/null)" || return 1
    [ -n "$ids" ] || { echo none; return 0; }
    # shellcheck disable=SC2086 # ids of containers
    said="$("${DOCKER:-docker}" container inspect --format "setting={{range .Config.Env}}{{if eq (index (split . \"=\") 0) \"$2\"}}{{.}}{{end}}{{end}}" $ids </dev/null 2>/dev/null)" || return 1
    printf '%s\n' "${said//setting=$2=/setting=}"
}

# Is this a stack for shared memories only? Sets MODE to shared-only or normal. The memory server may have the setting
# although it is no longer in .env, also while it is stopped or restarts; one that does not say is not taken for one without it.
stack_mode() {
    local said
    MODE=shared-only
    if shared_only; then return 0; fi
    said="$(container_setting mcp-server BPM_SHARED_ONLY)" || { WHY="the container of the memory server does not say whether it takes shared memories only"; return 1; }
    if tr -d ' \t\r' <<<"$said" | tr '[:upper:]' '[:lower:]' | grep -vxE 'none|setting=(off)?' >/dev/null; then return 0; fi
    # shellcheck disable=SC2034 # read by the script that sources this
    MODE=normal
}

# The published address of Qdrant is one of the machine that docker works on, and curl asks it from here.
# A socket of this machine that forwards to another one is not recognised.
local_docker() {
    local at
    # What docker itself uses: DOCKER_HOST, DOCKER_CONTEXT or the current context.
    at="$("${DOCKER:-docker}" context inspect --format '{{.Endpoints.docker.Host}}' </dev/null 2>/dev/null)" || at=""
    case "$at" in unix://*|npipe://*) ;; *) WHY="docker works on another machine, or does not say where (${at:-no answer}). Run this on the machine of the stack"; return 1 ;; esac
}

# ── The manifest of a backup: its mode, then name and SHA-256 of every file, postgres.sql.gz last ──
MANIFEST_IS="bulletproof-memory backup 1"
sha256() { if command -v sha256sum >/dev/null; then sha256sum <"$1"; else shasum -a 256 <"$1"; fi | cut -d' ' -f1; }
write_manifest() { # folder mode
    (
        cd "$1" || exit 1
        printf '%s\nmode %s\n' "$MANIFEST_IS" "$2" || exit 1
        for f in qdrant/*.snapshot postgres.sql.gz; do
            hash="$(sha256 "$f")" && [ "${#hash}" -eq 64 ] || exit 1
            printf '%s  %s\n' "$hash" "$f" || exit 1
        done
    ) >"$1/manifest"
}
# Are the files of this folder the ones in its manifest, all of them and no other snapshot? Sets BACKUP_MODE.
# shellcheck disable=SC2034 # BACKUP_MODE and WHY are read by the script that sources this
check_manifest() { # folder
    local line f="" n=0 listed="" entry='^([0-9a-f]{64})  (postgres\.sql\.gz|qdrant/[A-Za-z0-9_-]+\.snapshot)$'
    WHY="$1/manifest is missing, so it is not known what this backup holds"
    [ -f "$1/manifest" ] || return 1
    while IFS= read -r line; do
        n=$((n + 1))
        WHY="$1/manifest is damaged"
        case "$n" in
            1) [ "$line" = "$MANIFEST_IS" ] || return 1 ;;
            2) case "$line" in "mode shared-only"|"mode normal") BACKUP_MODE="${line#mode }" ;; *) return 1 ;; esac ;;
            *)
                [[ "$line" =~ $entry ]] || return 1
                f="${BASH_REMATCH[2]}"
                listed="$listed$f"$'\n'
                WHY="$f is in the manifest and not in the backup"
                [ -f "$1/$f" ] || return 1
                WHY="$f is not the file that was backed up"
                [ "$(sha256 "$1/$f")" = "${line%% *}" ] || return 1
                ;;
        esac
    done <"$1/manifest"
    WHY="$1/manifest is cut off"
    [ "$f" = postgres.sql.gz ] || return 1
    for f in "$1"/qdrant/*; do
        WHY="qdrant/${f##*/} is not in the manifest"
        grep -qxF "qdrant/${f##*/}" <<<"$listed" || return 1
    done
}

# Set QDRANT_URL to the Qdrant of this stack, whatever port it is published on. An address that is already set, for
# example for another program, and names another one is refused: Postgres would come from here, Qdrant from there.
# On failure WHY says what is wrong.
stack_qdrant() {
    local published
    local_docker || return 1
    published="$(compose port qdrant 6333 </dev/null)" && [ -n "$published" ] || { WHY="the stack's Qdrant is not running"; return 1; }
    published="$(same_address "http://$published")"
    if [ -n "${QDRANT_URL:-}" ] && [ "$(same_address "$QDRANT_URL")" != "$published" ]; then
        # shellcheck disable=SC2034 # read by the script that sources this
        WHY="QDRANT_URL is set to another Qdrant than the one of this stack ($published). Unset it"
        return 1
    fi
    export QDRANT_URL="$published"
}
