// the public key a signature must match, shared by the two signing
// scripts, no db and no network so a releaser's machine can require it
// see docs/Why.md#why-does-sign-updatesjs-not-require-updatecheckjs

const fs = require("node:fs");
const path = require("node:path");
const { PRIMARY_PUBLIC_KEY_PEM } = require("../../src/keyRotationConstants");

// the project root the history is read from unless a caller names another
const DEFAULT_ROOT = path.join(__dirname, "..", "..");

// the durable append-only rotation log rotate-key.js writes to, under a
// project root, the same path it uses
function historyPath(rootDir) {
  return path.join(rootDir, "local-only", "keys", "key-rotation-history.json");
}

// the public key this release's signature must match: the newest
// primary rotation ever recorded under the root, or the original
// hardcoded key if primary has never been rotated
function resolveTrustRootPem(rootDir = DEFAULT_ROOT) {
  const file = historyPath(rootDir);
  if (fs.existsSync(file)) {
    const history = JSON.parse(fs.readFileSync(file, "utf8"));
    const newestPrimaryRotation = history.filter((record) => record.rotated_slot === "primary").at(-1);
    if (newestPrimaryRotation) return newestPrimaryRotation.new_public_key_pem;
  }
  return PRIMARY_PUBLIC_KEY_PEM;
}

module.exports = { resolveTrustRootPem };
