#!/bin/sh
# builds auth-gate-<version>.tar.gz and .zip, same contents in both;
# node_modules is rebuilt fresh in each, never copied
# see docs/Why.md#why-is-node_modules-rebuilt-fresh-instead-of-copied
#
# Usage: sh scripts/build-auth-gate-archive.sh [--audit-level <level>]
#   --audit-level: npm audit severity that fails the build. Default
#     "low" (fail on anything reported at all). Only raise this (e.g. to
#     "moderate") after diagnosing every flagged advisory by hand and
#     confirming with a human that it's safe to ship anyway. Never as
#     a default, never just to get a build unstuck.

set -eu

AUDIT_LEVEL="low"
while [ $# -gt 0 ]; do
  case "$1" in
    --audit-level)
      AUDIT_LEVEL="$2"
      shift 2
      ;;
    *)
      echo "Unknown argument: $1" >&2
      exit 1
      ;;
  esac
done

SCRIPT_DIR=$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)
ROOT_DIR=$(CDPATH= cd -- "$SCRIPT_DIR/.." && pwd)
BUILD_DIR="$ROOT_DIR/local-only/build/auth-gate-archive"

VERSION=$(node -e "console.log(require('$ROOT_DIR/package.json').version)")
VERSION_FILE=$(cat "$ROOT_DIR/VERSION")
if [ "$VERSION" != "$VERSION_FILE" ]; then
  echo "==> package.json version ($VERSION) and VERSION file ($VERSION_FILE) disagree. Bump both." >&2
  exit 1
fi

# master writes a release, any other branch a labelled test build
. "$SCRIPT_DIR/release/build-target.sh"
resolve_build_target "$ROOT_DIR" "$VERSION" auth-gate

# the archive's contents, named explicitly, an include list not a
# glob with excludes, so anything not named here never ships;
# scripts/release and scripts/windows are maintainer/other-os only
INCLUDE_LIST="src public launcher.js package.json package-lock.json LICENSE DISCLAIMER README.md .env.example docs scripts/linux scripts/systemd"

echo "==> Building auth-gate archive for $BUILD_VERSION"
rm -rf "$BUILD_DIR"
mkdir -p "$BUILD_DIR" "$OUT_DIR"

for entry in $INCLUDE_LIST; do
  mkdir -p "$(dirname "$BUILD_DIR/$entry")"
  cp -R "$ROOT_DIR/$entry" "$BUILD_DIR/$entry"
done

echo "==> npm ci --omit=dev (production node_modules/)"
cp "$ROOT_DIR/package.json" "$ROOT_DIR/package-lock.json" "$BUILD_DIR/"
( cd "$BUILD_DIR" && npm ci --omit=dev )

echo "==> npm audit --omit=dev --audit-level=$AUDIT_LEVEL"
( cd "$BUILD_DIR" && npm audit --omit=dev --audit-level="$AUDIT_LEVEL" )

# test build case: stamp the staged copy so an install shows what it runs
if [ "$BUILD_VERSION" != "$VERSION" ]; then
  printf '%s\n' "$BUILD_VERSION" > "$BUILD_DIR/VERSION"
  ( cd "$BUILD_DIR" && node -e "const fs=require('fs');const p=JSON.parse(fs.readFileSync('package.json'));p.version='$BUILD_VERSION';fs.writeFileSync('package.json',JSON.stringify(p,null,2)+'\n')" )
fi

TAR_PATH="$OUT_DIR/auth-gate-$VERSION$NAME_SUFFIX.tar.gz"
ZIP_PATH="$OUT_DIR/auth-gate-$VERSION$NAME_SUFFIX.zip"

echo "==> Writing $TAR_PATH"
tar -czf "$TAR_PATH" -C "$BUILD_DIR" .

echo "==> Writing $ZIP_PATH"
rm -f "$ZIP_PATH"
( cd "$BUILD_DIR" && zip -rq "$ZIP_PATH" . )

echo "==> Built $TAR_PATH"
echo "==> Built $ZIP_PATH"
