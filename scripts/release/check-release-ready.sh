#!/bin/sh
# refuses a release build that is not ready: wrong branch, dirty tree,
# unsynced commit, or todos still open for this version
#
# Usage: sh scripts/release/check-release-ready.sh <version> [<repo-root>]

set -eu

VERSION=${1:?usage: check-release-ready.sh <version> [<repo-root>]}
SCRIPT_DIR=$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)
ROOT_DIR=${2:-$(CDPATH= cd -- "$SCRIPT_DIR/../.." && pwd)}
TODO_DIR="$ROOT_DIR/local-only/todo"
# todo folders carry no suffix, so only the number is compared
NUMBER=${VERSION%%-*}
FAILED=0

# report one problem and carry on, so every problem shows at once
fail() {
  echo "==> Not ready: $*" >&2
  FAILED=1
}

# fail once for every todo file directly inside a folder
fail_each_todo() {
  for file in "$1"/*.md; do
    [ -e "$file" ] || continue
    fail "open todo: ${file#"$ROOT_DIR"/}"
  done
}

# section: git state

BRANCH=$(git -C "$ROOT_DIR" branch --show-current)
[ "$BRANCH" = "master" ] || fail "on '${BRANCH:-a detached head}', releases are built on master"
[ -z "$(git -C "$ROOT_DIR" status --porcelain)" ] || fail "uncommitted or untracked files"
# the last fetched ref, so the release tag can land on the built commit
SYNCED=$(git -C "$ROOT_DIR" rev-parse --verify -q refs/remotes/origin/master || true)
[ "$(git -C "$ROOT_DIR" rev-parse HEAD)" = "$SYNCED" ] || fail "HEAD differs from origin/master, sync first"

# section: open todos

fail_each_todo "$TODO_DIR"
for dir in "$TODO_DIR"/*/; do
  [ -d "$dir" ] || continue
  name=$(basename "$dir")
  case "$name" in
    # parked case: never blocks a release
    archive | later) continue ;;
  esac
  # misnamed case: no release would ever pick this folder up
  if ! printf '%s' "$name" | grep -Eq '^[0-9]+\.[0-9]+\.[0-9]+$'; then
    fail "unknown todo folder: $name"
    continue
  fi
  # future case: due after this release
  [ "$(printf '%s\n%s\n' "$name" "$NUMBER" | sort -V | head -n 1)" = "$name" ] || continue
  fail_each_todo "${dir%/}"
done

exit "$FAILED"
