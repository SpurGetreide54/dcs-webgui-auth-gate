#!/bin/sh
# cuts a full release: archives the old one, builds and signs both
# artifacts, builds the manual-deployment assets, prints what's still
# left to do by hand, creating the GitHub Release, no gh cli here
#
# Usage:
#   sh scripts/release/build-release.sh \
#     --version 1.5.1-alpha \
#     --changelog-url https://github.com/SpurGetreide54/dcs-webgui-auth-gate/releases/tag/1.5.1-alpha \
#     --key local-only/keys/key-rotation-primary.pem \
#     [--needs-service-update] \
#     [--tag 1.5.1-alpha] \
#     [--audit-level <level>] \
#     [--allow-legacy-key]
#
# Bump package.json's and VERSION's version by hand first, see
# local-only/versioning.md. This script only reads them, never writes
# them.

set -eu

NEEDS_SERVICE_UPDATE=""
TAG=""
AUDIT_LEVEL=""
VERSION_FLAG=""
CHANGELOG_URL=""
KEY_PATH=""
ALLOW_LEGACY_KEY=""

while [ $# -gt 0 ]; do
  case "$1" in
    --version)
      VERSION_FLAG="$2"
      shift 2
      ;;
    --changelog-url)
      CHANGELOG_URL="$2"
      shift 2
      ;;
    --needs-service-update)
      NEEDS_SERVICE_UPDATE="--needs-service-update"
      shift
      ;;
    --tag)
      TAG="$2"
      shift 2
      ;;
    --audit-level)
      AUDIT_LEVEL="$2"
      shift 2
      ;;
    --key)
      KEY_PATH="$2"
      shift 2
      ;;
    --allow-legacy-key)
      ALLOW_LEGACY_KEY="--allow-legacy-key"
      shift
      ;;
    *)
      echo "Unknown argument: $1" >&2
      exit 1
      ;;
  esac
done

if [ -z "$VERSION_FLAG" ] || [ -z "$CHANGELOG_URL" ] || [ -z "$KEY_PATH" ]; then
  echo "Usage: sh scripts/release/build-release.sh --version <v> --changelog-url <url> --key <path> [--needs-service-update] [--tag <tag>] [--audit-level <level>] [--allow-legacy-key]" >&2
  exit 1
fi

SCRIPT_DIR=$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)
ROOT_DIR=$(CDPATH= cd -- "$SCRIPT_DIR/../.." && pwd)

PKG_VERSION=$(node -e "console.log(require('$ROOT_DIR/package.json').version)")
if [ "$VERSION_FLAG" != "$PKG_VERSION" ]; then
  echo "==> --version ($VERSION_FLAG) doesn't match package.json ($PKG_VERSION). Bump package.json/VERSION first, or fix the flag." >&2
  exit 1
fi

# nothing is moved or built until the branch, tree and todos are in order
sh "$ROOT_DIR/scripts/release/check-release-ready.sh" "$PKG_VERSION"

# the new code must take over from the newest older release
node "$ROOT_DIR/scripts/release/check-upgrade.js" code --below "$PKG_VERSION"

echo "###### Step 1/5: archive the previous release ######"
sh "$ROOT_DIR/scripts/release/archive-old-release.sh"

echo "###### Step 2/5: build the auth-gate archive ######"
if [ -n "$AUDIT_LEVEL" ]; then
  sh "$ROOT_DIR/scripts/build-auth-gate-archive.sh" --audit-level "$AUDIT_LEVEL"
else
  sh "$ROOT_DIR/scripts/build-auth-gate-archive.sh"
fi

echo "###### Step 3/5: build the agent.exe ######"
sh "$ROOT_DIR/scripts/build-agent-exe.sh"

echo "###### Step 4/5: build the agent manual-deployment zip ######"
sh "$ROOT_DIR/scripts/build-agent-manual-zip.sh"

# a release that changes service files also ships them on their own
UPGRADE_ASSET=""
if [ -n "$NEEDS_SERVICE_UPDATE" ]; then
  sh "$ROOT_DIR/scripts/build-upgrade-package.sh"
  UPGRADE_ASSET="   - auth-gate/auth-gate-upgrade-$PKG_VERSION.tar.gz"
fi

echo "###### Step 5/5: sign the update manifest ######"
AUTH_GATE_TARBALL="$ROOT_DIR/local-only/release/auth-gate/auth-gate-$PKG_VERSION.tar.gz"
AGENT_EXE="$ROOT_DIR/local-only/release/agent/agent-$PKG_VERSION.exe"
set -- --version "$PKG_VERSION" --changelog-url "$CHANGELOG_URL" --auth-gate "$AUTH_GATE_TARBALL" --agent "$AGENT_EXE" --key "$KEY_PATH"
if [ -n "$TAG" ]; then
  set -- "$@" --tag "$TAG"
fi
if [ -n "$NEEDS_SERVICE_UPDATE" ]; then
  set -- "$@" --needs-service-update
fi
if [ -n "$ALLOW_LEGACY_KEY" ]; then
  set -- "$@" --allow-legacy-key
fi
node "$ROOT_DIR/scripts/release/sign-updates.js" "$@"

# installs on the previous release must accept what was just signed
node "$ROOT_DIR/scripts/release/check-upgrade.js" manifest \
  --manifest "$ROOT_DIR/local-only/release/signed_updates.json" \
  --below "$PKG_VERSION"

RELEASE_TAG="${TAG:-$PKG_VERSION}"
cat <<EOF

###### Still manual: create the GitHub Release ######
1. Tag: $RELEASE_TAG
2. Upload these assets from local-only/release/:
   - auth-gate/auth-gate-$PKG_VERSION.tar.gz
   - auth-gate/auth-gate-$PKG_VERSION.zip
   - agent/agent-$PKG_VERSION.exe
   - agent/agent-$PKG_VERSION.zip
   - agent/install-$PKG_VERSION.ps1
   - signed_updates.json
$UPGRADE_ASSET
3. Never tick "pre-release" on it: installs from before channels skip those.

###### Still manual: point the alpha channel at it ######
A new version always starts on alpha. The tag must equal the version, since a
gate fetches the release under that tag. Once the release is published:
   node scripts/release/sign-channels.js --key $KEY_PATH --set alpha=$PKG_VERSION
Then upload local-only/channels/channels.json as the asset of the GitHub Release
tagged "channels" (create it the first time, replace the asset afterwards).
A later move to beta or stable is one more run of the same script, no rebuild:
   node scripts/release/sign-channels.js --key $KEY_PATH --promote <version> --to beta
EOF
