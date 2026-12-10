#!/bin/sh
# builds src/agent.js into a standalone windows agent.exe, using node's
# own single executable application (sea) support, safe to run from any os
# see docs/Why.md#why-is-the-nodeexe-zips-sha256-checked-into-the-script-instead-of-fetched-fresh
#
# Usage: sh scripts/build-agent-exe.sh
# Output: local-only/release/agent/agent-<version>.exe on master,
#   a test build under local-only/release-archive/dev/ elsewhere

set -eu

SCRIPT_DIR=$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)
ROOT_DIR=$(CDPATH= cd -- "$SCRIPT_DIR/.." && pwd)
BUILD_DIR="$ROOT_DIR/local-only/build"

NODE_VERSION="v24.19.0"
NODE_ZIP="node-$NODE_VERSION-win-x64.zip"
NODE_ZIP_URL="https://nodejs.org/dist/$NODE_VERSION/$NODE_ZIP"
# pinned against nodejs.org's own shasums256.txt for this release
NODE_ZIP_SHA256="57f71ab3652e797d84acddc79c81cc9ff1c6ddb2a1974cdb83f00fee9bff4c73"

# this build's own version, read the same way every release script does
VERSION=$(node -e "console.log(require('$ROOT_DIR/package.json').version)")

# master writes a release, any other branch a labelled test build
. "$SCRIPT_DIR/release/build-target.sh"
resolve_build_target "$ROOT_DIR" "$VERSION" agent

mkdir -p "$BUILD_DIR" "$OUT_DIR"
cd "$BUILD_DIR"

echo "==> Bundling src/agent.js"
npx esbuild "$ROOT_DIR/src/agent.js" --bundle --platform=node --target=node24 --outfile=agent-bundle.js \
  --define:__AGENT_VERSION__='"'$BUILD_VERSION'"'

echo "==> Generating SEA blob"
cat > sea-config.json <<'EOF'
{
  "main": "agent-bundle.js",
  "output": "agent.blob",
  "disableExperimentalSEAWarning": true
}
EOF
node --experimental-sea-config sea-config.json

echo "==> Fetching Windows node.exe ($NODE_VERSION), verifying checksum"
# only re-download when the cached zip is missing or fails the checksum
if [ ! -f "$NODE_ZIP" ] || ! echo "$NODE_ZIP_SHA256  $NODE_ZIP" | sha256sum -c - >/dev/null 2>&1; then
  curl -sL -o "$NODE_ZIP" "$NODE_ZIP_URL"
fi
echo "$NODE_ZIP_SHA256  $NODE_ZIP" | sha256sum -c -

unzip -o -j "$NODE_ZIP" "node-$NODE_VERSION-win-x64/node.exe" -d .

OUT_EXE="$OUT_DIR/agent-$VERSION$NAME_SUFFIX.exe"
cp node.exe "$OUT_EXE"

echo "==> Injecting SEA blob"
npx postject "$OUT_EXE" NODE_SEA_BLOB agent.blob \
  --sentinel-fuse NODE_SEA_FUSE_fce680ab2cc467b6e072b8b5df1996b2 \
  --overwrite

echo "==> Built $OUT_EXE"
echo "    Note: injecting into node.exe invalidates its original Microsoft"
echo "    Authenticode signature (postject warns about this) — Windows"
echo "    SmartScreen/Defender may flag the result as unsigned. Expected;"
echo "    not a build failure. Sign it yourself or allowlist it locally."
