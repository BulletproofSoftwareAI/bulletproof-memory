#!/usr/bin/env bash
# Renders the docker-compose.yml a release attaches as bulletproof-memory-docker-compose.yml.
#
# The repo copy can only pin a release's images after they are built, so the copy inside each
# tag pins the previous release. The release workflow (.github/workflows/release.yml, job
# "compose") runs this after both images are pushed and signed, and rewrites the two image
# lines to that release's images:
#
#   image: ghcr.io/<owner, lower case>/bulletproof-memory-mcp-server:<version>@<digest>
#   image: ghcr.io/<owner, lower case>/bulletproof-memory-dashboard:<version>@<digest>
#
# Every other line is copied unchanged. The digests come from the release's
# <image>.image-digest.txt assets (one line: ghcr.io/<owner>/<image>@sha256:<64 hex>).
#
# Usage:
#   render-release-compose.sh --in docker-compose.yml --out <file> --owner <owner> \
#     --version <X.Y.Z> --mcp-server-digest-file <file> --dashboard-digest-file <file>
#
# Fails, writing nothing, when an argument is missing or malformed, a digest file is not
# exactly one well-formed line for its image, or either image line is not found exactly once.
# On success prints mcp_server_ref=<ref> and dashboard_ref=<ref>, one per line.
# Bash 3.2 compatible (macOS /bin/bash), so the tests can run it anywhere.
set -euo pipefail

fail() {
  echo "render-release-compose: $1" >&2
  exit 1
}

in_file="" out_file="" owner="" version="" mcp_digest_file="" dashboard_digest_file=""
while [ $# -gt 0 ]; do
  [ $# -ge 2 ] || fail "option $1 needs a value"
  case "$1" in
    --in) in_file="$2" ;;
    --out) out_file="$2" ;;
    --owner) owner="$2" ;;
    --version) version="$2" ;;
    --mcp-server-digest-file) mcp_digest_file="$2" ;;
    --dashboard-digest-file) dashboard_digest_file="$2" ;;
    *) fail "unknown option '$1'" ;;
  esac
  shift 2
done
for pair in "--in:$in_file" "--out:$out_file" "--owner:$owner" "--version:$version" \
  "--mcp-server-digest-file:$mcp_digest_file" "--dashboard-digest-file:$dashboard_digest_file"; do
  [ -n "${pair#*:}" ] || fail "${pair%%:*} is required"
done

[ -f "$in_file" ] || fail "input compose file '$in_file' does not exist"
out_dir=$(dirname -- "$out_file")
[ -d "$out_dir" ] || fail "output directory '$out_dir' does not exist"

owner=$(printf '%s' "$owner" | tr '[:upper:]' '[:lower:]')
[[ "$owner" =~ ^[a-z0-9]([a-z0-9-]*[a-z0-9])?$ ]] || fail "owner '$owner' is not a GitHub owner name"

# The shared tool-release workflow's TAG_PATTERN, without the leading v: the versions it can
# publish an image under.
version_re='^[0-9]+\.[0-9]+\.[0-9]+(-[0-9A-Za-z-]+(\.[0-9A-Za-z-]+)*|((a|b|rc)[0-9]+)?(\.dev[0-9]+)?)$'
[[ "$version" =~ $version_re ]] || fail "version '$version' is not X.Y.Z or a pre-release of it (pass the tag without its leading v)"

# read_digest <file> <image>: the sha256 digest the file records for ghcr.io/<owner>/<image>.
read_digest() {
  local file="$1" image="$2" content re
  [ -f "$file" ] || fail "digest file '$file' does not exist"
  content=$(cat -- "$file")
  re="^ghcr\.io/${owner}/${image}@(sha256:[0-9a-f]{64})$"
  [[ "$content" =~ $re ]] \
    || fail "digest file '$file' is malformed: expected one line 'ghcr.io/${owner}/${image}@sha256:<64 lowercase hex>'"
  printf '%s' "${BASH_REMATCH[1]}"
}
mcp_digest=$(read_digest "$mcp_digest_file" bulletproof-memory-mcp-server)
dashboard_digest=$(read_digest "$dashboard_digest_file" bulletproof-memory-dashboard)
mcp_ref="ghcr.io/${owner}/bulletproof-memory-mcp-server:${version}@${mcp_digest}"
dashboard_ref="ghcr.io/${owner}/bulletproof-memory-dashboard:${version}@${dashboard_digest}"

# An image line: indentation, "image:", the image under any ghcr.io owner, an optional tag
# and/or digest, nothing after it. Any other uncommented "image:" line that names the image
# (quoted, a list item, a different form) is counted too, so it fails rather than being left
# unrendered.
strict_re() { printf '%s' "^([[:space:]]+image:[[:space:]]+)ghcr\.io/[a-z0-9._-]+/$1([:@][^[:space:]]*)?[[:space:]]*$"; }
loose_re() { printf '%s' "^[^#]*image:.*/$1([^a-z0-9._-]|$)"; }
mcp_strict=$(strict_re bulletproof-memory-mcp-server)
mcp_loose=$(loose_re bulletproof-memory-mcp-server)
dashboard_strict=$(strict_re bulletproof-memory-dashboard)
dashboard_loose=$(loose_re bulletproof-memory-dashboard)

tmp=$(mktemp "${out_file}.XXXXXX")
trap 'rm -f -- "$tmp"' EXIT
mcp_n=0 mcp_loose_n=0 dashboard_n=0 dashboard_loose_n=0
while IFS= read -r line || [ -n "$line" ]; do
  if [[ "$line" =~ $mcp_loose ]]; then mcp_loose_n=$((mcp_loose_n + 1)); fi
  if [[ "$line" =~ $dashboard_loose ]]; then dashboard_loose_n=$((dashboard_loose_n + 1)); fi
  if [[ "$line" =~ $mcp_strict ]]; then
    mcp_n=$((mcp_n + 1))
    line="${BASH_REMATCH[1]}${mcp_ref}"
  elif [[ "$line" =~ $dashboard_strict ]]; then
    dashboard_n=$((dashboard_n + 1))
    line="${BASH_REMATCH[1]}${dashboard_ref}"
  fi
  printf '%s\n' "$line" >> "$tmp"
done < "$in_file"

for c in mcp-server:$mcp_n:$mcp_loose_n dashboard:$dashboard_n:$dashboard_loose_n; do
  IFS=: read -r name strict loose <<< "$c"
  [ "$strict" -eq 1 ] \
    || fail "expected exactly one 'image: ghcr.io/<owner>/bulletproof-memory-${name}[:tag][@digest]' line in '$in_file', found ${strict}"
  [ "$loose" -eq 1 ] \
    || fail "'$in_file' names bulletproof-memory-${name} on ${loose} uncommented image lines; only the one plain image line may"
done

# The rendered file must carry each reference exactly once, on its image line.
for ref in "$mcp_ref" "$dashboard_ref"; do
  n=$(REF="$ref" awk '$1 == "image:" && $2 == ENVIRON["REF"] && NF == 2 { n++ } END { print n + 0 }' "$tmp")
  [ "$n" -eq 1 ] || fail "the rendered file has ${n} image lines for ${ref}, expected 1"
done

mv -f -- "$tmp" "$out_file"
trap - EXIT
printf 'mcp_server_ref=%s\ndashboard_ref=%s\n' "$mcp_ref" "$dashboard_ref"
