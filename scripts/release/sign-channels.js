#!/usr/bin/env node
// builds and signs channels.json, the record that says which version
// each update channel offers, run by hand after a release was built
// or when a version is promoted
//
// Usage:
//   node scripts/release/sign-channels.js --key local-only/keys/key-rotation-primary.pem \
//     --set alpha=1.6.1-alpha
//   node scripts/release/sign-channels.js --key ... --promote 1.6.1-alpha --to beta
//     [--out <path>] [--root <dir>] [--allow-legacy-key]
//
// the new record starts from the last one written to --out, keeps the
// tiers it does not change and raises sequence by one
// see docs/Why.md#why-do-update-channels-use-a-signed-record-instead-of-the-version-suffix

const crypto = require("node:crypto");
const fs = require("node:fs");
const path = require("node:path");
const { CHANNELS } = require("../../src/channels");
const { isValidVersion } = require("../../src/versionCompare");
const { resolveTrustRootPem } = require("./trustRoot");

const DEFAULT_ROOT = path.join(__dirname, "..", "..");

// section: reading the command line

// turns the cli's --flags into a plain args object, with required-field checks
function parseArgs(argv) {
  const args = { sets: [], allowLegacyKey: false };
  for (let i = 0; i < argv.length; i++) {
    const flag = argv[i];
    switch (flag) {
      // case: set one tier to one version
      case "--set": {
        const [tier, version] = String(argv[++i] || "").split("=");
        args.sets.push({ tier, version });
        break;
      }
      // case: promote a version, needs --to
      case "--promote":
        args.promote = argv[++i];
        break;
      case "--to":
        args.to = argv[++i];
        break;
      case "--key":
        args.keyPath = argv[++i];
        break;
      case "--out":
        args.outPath = argv[++i];
        break;
      case "--root":
        args.root = argv[++i];
        break;
      case "--allow-legacy-key":
        args.allowLegacyKey = true;
        break;
      default:
        throw new Error(`Unknown argument: ${flag}`);
    }
  }
  if (!args.keyPath) throw new Error("--key is required.");
  // case: a promote is a set of one tier
  if (args.promote || args.to) {
    if (!args.promote || !args.to) throw new Error("--promote and --to go together.");
    args.sets.push({ tier: args.to, version: args.promote });
  }
  if (args.sets.length === 0) throw new Error("Give at least one --set <tier>=<version> or --promote <version> --to <tier>.");
  for (const { tier, version } of args.sets) {
    if (!CHANNELS.includes(tier)) throw new Error(`Unknown tier "${tier}", the tiers are ${CHANNELS.join(", ")}.`);
    if (!version || !isValidVersion(version)) throw new Error(`"${version}" is not a version.`);
  }
  return args;
}

// section: building the record

// true if a signed manifest for this version exists on this machine,
// either in the current release folder or in the archive
function hasBuiltRelease(root, version) {
  const current = path.join(root, "local-only", "release", "signed_updates.json");
  if (fs.existsSync(current) && JSON.parse(fs.readFileSync(current, "utf8")).version === version) return true;
  return fs.existsSync(path.join(root, "local-only", "release-archive", version, "signed_updates.json"));
}

// the next record: the previous tiers with the changes applied, and the
// sequence one higher, before signing
function nextRecord(previous, sets, now) {
  const channels = { ...(previous ? previous.channels : {}) };
  for (const { tier, version } of sets) channels[tier] = version;
  // fixed key order matters, the signature covers the exact json text
  const ordered = {};
  for (const tier of CHANNELS) if (channels[tier]) ordered[tier] = channels[tier];
  return { sequence: (previous ? previous.sequence : 0) + 1, signed_at: now.toISOString(), channels: ordered };
}

// signs a record with the private key, the same way the manifest is signed
function signRecord(record, privateKey) {
  const signature = crypto.sign(null, Buffer.from(JSON.stringify(record)), privateKey).toString("hex");
  return { ...record, signature };
}

// section: running it

// parses args, refuses a stale key or an unbuilt version, writes the record
function main(argv) {
  const args = parseArgs(argv);
  const root = args.root || DEFAULT_ROOT;
  const outPath = args.outPath || path.join(root, "local-only", "channels", "channels.json");

  const privateKey = crypto.createPrivateKey(fs.readFileSync(args.keyPath, "utf8"));
  // case: refuse a key no install trusts, same guard as sign-updates.js
  if (!args.allowLegacyKey) {
    const keyPublicPem = crypto.createPublicKey(privateKey).export({ type: "spki", format: "pem" }).toString();
    if (keyPublicPem !== resolveTrustRootPem()) {
      throw new Error(`${args.keyPath}'s public half does not match the current trust root.`);
    }
  }
  for (const { tier, version } of args.sets) {
    if (!hasBuiltRelease(root, version)) {
      throw new Error(`No signed manifest for ${version} was found in local-only/release or release-archive, so no ${tier} pointer is written.`);
    }
  }

  const previous = fs.existsSync(outPath) ? JSON.parse(fs.readFileSync(outPath, "utf8")) : null;
  const record = signRecord(nextRecord(previous, args.sets, new Date()), privateKey);
  fs.mkdirSync(path.dirname(outPath), { recursive: true });
  fs.writeFileSync(outPath, JSON.stringify(record, null, 2));

  console.log(`Wrote ${outPath} (sequence ${record.sequence}): ${JSON.stringify(record.channels)}`);
  console.log('Upload it as the asset channels.json of the GitHub Release tagged "channels".');
  console.log("Create that release the first time, replace the asset afterwards. Never mark a version release as pre-release.");
}

// only run when started from the command line, so a test can require it
if (require.main === module) main(process.argv.slice(2));

module.exports = { parseArgs, hasBuiltRelease, nextRecord, signRecord, main };
