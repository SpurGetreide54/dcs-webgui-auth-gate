#!/bin/sh
# builds auth-gate-upgrade-<version>.tar.gz, what install.sh reads on an
# existing install and nothing else
# see docs/Why.md#why-is-there-a-separate-upgrade-package
#
# Usage: sh scripts/build-upgrade-package.sh

set -eu

SCRIPT_DIR=$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)
ROOT_DIR=$(CDPATH= cd -- "$SCRIPT_DIR/.." && pwd)
VERSION=$(node -e "console.log(require('$ROOT_DIR/package.json').version)")

# master writes a release, any other branch a labelled test build
. "$SCRIPT_DIR/release/build-target.sh"
resolve_build_target "$ROOT_DIR" "$VERSION" auth-gate
# lets a test build somewhere else than the real release folder
OUT_DIR="${UPGRADE_PACKAGE_OUT_DIR:-$OUT_DIR}"

# named explicitly, like the full archive's contents
INCLUDE_LIST="launcher.js scripts/linux scripts/systemd LICENSE DISCLAIMER"

# staged and packed aside, removed however the script ends
STAGE=$(mktemp -d)
trap 'rm -rf "$STAGE"' EXIT
mkdir "$STAGE/package"
for entry in $INCLUDE_LIST; do
  mkdir -p "$(dirname "$STAGE/package/$entry")"
  cp -R "$ROOT_DIR/$entry" "$STAGE/package/$entry"
done

# moved into place only once complete, so a failure leaves no partial file
OUT_PATH="$OUT_DIR/auth-gate-upgrade-$VERSION$NAME_SUFFIX.tar.gz"
mkdir -p "$OUT_DIR"
tar -czf "$STAGE/upgrade.tar.gz" -C "$STAGE/package" .
mv "$STAGE/upgrade.tar.gz" "$OUT_PATH"

echo "==> Built $OUT_PATH"
