// the a/b self-update system's brain: hourly github polling, ed25519
// manifest verification, and staging a verified release into the
// idle slot, see docs/Why.md#why-is-signed_updatesjson-the-trust-root-instead-of-github-itself

// node built-ins, the tar library, and the db and active-slot modules
const crypto = require("node:crypto");
const fs = require("node:fs");
const fsp = require("node:fs/promises");
const os = require("node:os");
const path = require("node:path");
const { pipeline } = require("node:stream/promises");
const { Readable, Transform } = require("node:stream");
const tar = require("tar");
const db = require("./db");
const activeSlot = require("./activeSlot");
const stateDir = require("./stateDir");
const agentClient = require("./agentClient");
const { GITHUB_REPO } = require("./updateConstants");
const { GITHUB_API_BASE, fetchGithub, fetchGithubJson } = require("./githubApi");
const { isVersionGreater } = require("./versionCompare");
const channels = require("./channels");
const settings = require("./settings");

// section: constants

const CHECK_INTERVAL_MS = 60 * 60 * 1000;

// read this install's own current version from package.json
function getCurrentVersion() {
  return require("../package.json").version;
}

// section: fetching and verifying the signed manifest

// the currently trusted signing key, read fresh from key_state so a
// primary rotation takes effect immediately, see
// docs/Why.md#why-does-verifymanifest-read-key_state-instead-of-a-hardcoded-constant
function getTrustedPublicKey() {
  const row = db.prepare("SELECT primary_public_key_pem FROM key_state WHERE id = 1").get();
  return crypto.createPublicKey(row.primary_public_key_pem);
}

// pull a manifest apart into the signed payload and its signature,
// the one split every signer and verifier of it must agree on
function splitManifestSignature(manifest) {
  const { signature, ...signed } = manifest;
  return { signed, signature };
}

// true if the manifest's signature matches everything else in it,
// secondary is never accepted here, only primary
function verifyManifest(manifest) {
  // the signature covers everything except itself
  const { signed, signature } = splitManifestSignature(manifest);
  if (typeof signature !== "string") return false;
  const message = Buffer.from(JSON.stringify(signed));
  return crypto.verify(null, message, getTrustedPublicKey(), Buffer.from(signature, "hex"));
}

// finds the newest version release, skipping the key-state release,
// the channel record and any draft or pre-release, instead of trusting
// /releases/latest, this is what a gate with no channel record follows
// see docs/Why.md#why-does-fetchlatestversionrelease-list-releases-instead-of-calling-releaseslatest
async function fetchLatestVersionRelease() {
  // required here, not at module load, to avoid a circular require,
  // since keyRotation.js itself requires this module for CHECK_INTERVAL_MS
  const { KEY_STATE_TAG } = require("./keyRotation");
  const releases = await fetchGithubJson(`${GITHUB_API_BASE}/repos/${GITHUB_REPO}/releases`, "dcs-webgui-auth-gate-update-check");
  const release = releases.find(
    (r) =>
      r.tag_name !== KEY_STATE_TAG &&
      r.tag_name !== channels.CHANNELS_TAG &&
      !r.draft &&
      !r.prerelease &&
      (r.assets || []).some((a) => a.name === "signed_updates.json")
  );
  if (!release) throw new Error("No GitHub release has a signed_updates.json asset.");
  return release;
}

// section: the channel record

// fetches the channel record from its own release, or null when none
// was ever published under that tag
async function fetchChannelRecord() {
  const url = `${GITHUB_API_BASE}/repos/${GITHUB_REPO}/releases/tags/${channels.CHANNELS_TAG}`;
  const res = await fetchGithub(url, "dcs-webgui-auth-gate-update-check");
  // case: no record was ever published
  if (res.status === 404) return null;
  if (!res.ok) throw new Error(`${url} returned ${res.status}`);
  const release = await res.json();
  const asset = (release.assets || []).find((a) => a.name === channels.CHANNELS_ASSET);
  // case: the tag exists but carries no usable asset
  if (!asset) return null;
  return fetchGithubJson(asset.browser_download_url, "dcs-webgui-auth-gate-update-check");
}

// fetches the record and trusts it only if the signature, the shape and
// the sequence hold, returns { sequence, channels } or null when none
// see docs/Why.md#why-do-update-channels-use-a-signed-record-instead-of-the-version-suffix
async function fetchVerifiedChannelRecord() {
  const record = await fetchChannelRecord();
  // case: no record, the gate follows the newest release as before
  if (!record) {
    settings.setSetting("channels_available", "");
    return null;
  }
  if (!verifyManifest(record)) throw new Error("channels.json failed signature verification.");
  const cleaned = channels.cleanRecord(record);
  const highestSeen = Number(settings.getSetting("channels_sequence")) || 0;
  // case: an older record than one already seen, a replay
  if (cleaned.sequence < highestSeen) {
    throw new Error(`channels.json has sequence ${cleaned.sequence}, lower than the ${highestSeen} seen before, ignoring it.`);
  }
  for (const warning of cleaned.warnings) console.warn(warning);
  settings.setSetting("channels_sequence", String(cleaned.sequence));
  settings.setSetting("channels_available", Object.keys(cleaned.channels).join(","));
  return cleaned;
}

// what the update page shows about the channel: the stored choice, the
// channel in effect and the tiers that had a pointer at the last check
function getChannelState() {
  const setting = settings.getSetting("update_channel") || "";
  const available = (settings.getSetting("channels_available") || "").split(",").filter(Boolean);
  const pointers = Object.fromEntries(available.map((tier) => [tier, true]));
  const { channel, automatic } = channels.resolveChannel(setting, pointers);
  return { setting, channel, automatic, available };
}

// stores a site admin's channel choice, an empty value means automatic
function setUpdateChannel(value) {
  if (value !== "" && !channels.CHANNELS.includes(value)) throw new Error(`Unknown channel "${value}".`);
  settings.setSetting("update_channel", value);
}

// section: choosing and verifying the manifest

// reads one release's signed_updates.json and refuses it unless the
// signature holds
// see docs/Why.md#why-is-fetchverifiedmanifest-always-re-fetched-instead-of-cached
async function fetchManifestOfRelease(release) {
  // the listing only returns releases with this asset, one found by tag may lack it
  const asset = release.assets.find((a) => a.name === "signed_updates.json");
  if (!asset) throw new Error(`The release ${release.tag_name} has no signed_updates.json asset.`);
  const manifest = await fetchGithubJson(asset.browser_download_url, "dcs-webgui-auth-gate-update-check");
  if (!verifyManifest(manifest)) throw new Error("signed_updates.json failed signature verification.");
  return manifest;
}

// the verified manifest this gate is offered on its channel, or null
// when its channel has nothing to offer yet
async function fetchVerifiedManifest() {
  const record = await fetchVerifiedChannelRecord();
  const { channel } = channels.resolveChannel(settings.getSetting("update_channel"), record ? record.channels : {});

  // case: no record, alpha follows the newest release like before
  if (!record) {
    if (channel !== "alpha") throw new Error(`No channel record has been published, so the ${channel} channel has nothing to offer.`);
    return fetchManifestOfRelease(await fetchLatestVersionRelease());
  }

  // case: a record, the channel's own tier and the more mature ones
  const offer = channels.pickOffer(record.channels, channel);
  if (!offer) return null;
  const url = `${GITHUB_API_BASE}/repos/${GITHUB_REPO}/releases/tags/${offer.version}`;
  const res = await fetchGithub(url, "dcs-webgui-auth-gate-update-check");
  if (res.status === 404) throw new Error(`The ${offer.tier} pointer names ${offer.version}, but no release with that tag was found.`);
  if (!res.ok) throw new Error(`${url} returned ${res.status}`);
  const manifest = await fetchManifestOfRelease(await res.json());
  // the signed manifest decides, the tag is only where it was found
  if (manifest.version !== offer.version) {
    throw new Error(`The ${offer.tier} pointer names ${offer.version}, but that release holds ${manifest.version}.`);
  }
  return manifest;
}

// find one artifact's download entry in a verified manifest
function findDownload(manifest, artifact) {
  const entry = (manifest.downloads || []).find((d) => d.artifact === artifact);
  if (!entry) throw new Error(`Manifest has no download entry for "${artifact}".`);
  return entry;
}

// total deadline for the whole download, covering the full body
// stream of a release artifact over a modest connection; read fresh
// on every call, see docs/Why.md#why-does-getdownloadtimeoutms-read-its-env-var-fresh-on-every-call
function getDownloadTimeoutMs() {
  return Number(process.env.UPDATE_DOWNLOAD_TIMEOUT_MS) || 10 * 60 * 1000;
}

// download a file and confirm its sha256 matches before trusting it
async function downloadAndVerify(url, sha256, destPath) {
  const res = await fetchGithub(url, "dcs-webgui-auth-gate-update-check", { timeoutMs: getDownloadTimeoutMs() });
  if (!res.ok) throw new Error(`${url} returned ${res.status}`);
  // hash each chunk as it flows through, instead of re-reading the
  // whole file back off disk once the write finishes
  const hash = crypto.createHash("sha256");
  const hasher = new Transform({
    transform(chunk, _encoding, callback) {
      hash.update(chunk);
      callback(null, chunk);
    },
  });
  await pipeline(Readable.fromWeb(res.body), hasher, fs.createWriteStream(destPath));
  const actual = hash.digest("hex");
  if (actual !== sha256) throw new Error(`${url}: sha256 mismatch (expected ${sha256}, got ${actual}).`);
}

// section: update_state, the display-only cache of the last check

// read the single update_state row
function getUpdateState() {
  return db.prepare("SELECT * FROM update_state WHERE id = 1").get();
}

// write the single update_state row
function setUpdateState({ lastCheckedAt, availableVersion, changelogUrl, needsServiceUpdate }) {
  db.prepare(
    `UPDATE update_state SET last_checked_at = ?, available_version = ?, changelog_url = ?, needs_service_update = ? WHERE id = 1`
  ).run(lastCheckedAt, availableVersion, changelogUrl, needsServiceUpdate ? 1 : 0);
}

// records that checkForUpdate completed without throwing, read by
// isUpdateCheckStale instead of last_checked_at, which also updates
// on a failed attempt
function recordUpdateCheckSucceeded(at) {
  db.prepare("UPDATE update_state SET last_succeeded_at = ? WHERE id = 1").run(at);
}

// records only that an attempt happened, leaving any already-found
// pending update in place instead of erasing it on a transient failure
function setLastCheckedAt(at) {
  db.prepare("UPDATE update_state SET last_checked_at = ? WHERE id = 1").run(at);
}

// the last offered version that was logged as not newer, see checkForUpdate
let lastIgnoredOffer = null;

// the hourly poll, also callable directly for an admin's "check now"
// see docs/Why.md#why-does-checkforupdate-re-throw-its-own-errors
async function checkForUpdate() {
  const now = new Date().toISOString();
  try {
    const manifest = await fetchVerifiedManifest();
    // case: the channel has nothing to offer, so there is no update
    const hasUpdate = manifest ? isVersionGreater(manifest.version, getCurrentVersion()) : false;
    // said once per offered version, a gate that is ahead of its channel
    // after a switch would otherwise log this every hour
    if (manifest && isVersionGreater(getCurrentVersion(), manifest.version) && manifest.version !== lastIgnoredOffer) {
      console.warn(`Offered version ${manifest.version} is not newer than the current ${getCurrentVersion()}, ignoring.`);
      lastIgnoredOffer = manifest.version;
    }
    setUpdateState({
      lastCheckedAt: now,
      availableVersion: hasUpdate ? manifest.version : null,
      changelogUrl: hasUpdate ? manifest.changelog_url : null,
      needsServiceUpdate: hasUpdate ? Boolean(manifest.needs_service_update) : false,
    });
    recordUpdateCheckSucceeded(now);
    return hasUpdate;
  } catch (err) {
    setLastCheckedAt(now);
    throw err;
  }
}

// section: the cooldown guard against two overlapping applyUpdate() runs

// see docs/Why.md#why-does-update_state-track-when-an-update-was-last-triggered
const UPDATE_COOLDOWN_MS = 60 * 1000;

// record that an update was just triggered, starting the cooldown
function recordUpdateTriggered() {
  db.prepare("UPDATE update_state SET update_triggered_at = ? WHERE id = 1").run(new Date().toISOString());
}

// null if no cooldown is active, otherwise the Date it lifts at
function getUpdateCooldownUntil() {
  const { update_triggered_at } = getUpdateState();
  if (!update_triggered_at) return null;
  const until = new Date(update_triggered_at).getTime() + UPDATE_COOLDOWN_MS;
  return until > Date.now() ? new Date(until) : null;
}

// true only while this process's own applyUpdate() is still running,
// catches a second click past the 60s db cooldown if the first run
// is genuinely still in flight, see docs/Why.md#why-does-update_state-track-when-an-update-was-last-triggered
let updateInFlight = false;

// read-only check of the flag above, exposed so callers can tell
function isUpdateInFlight() {
  return updateInFlight;
}

// start the hourly background poll, swallowing (not throwing) its errors
function startHourlyCheck() {
  const swallowed = () => checkForUpdate().catch((err) => console.warn(`Update check failed: ${err.message}`));
  swallowed();
  const timer = setInterval(swallowed, CHECK_INTERVAL_MS);
  // never keeps the process alive on its own
  timer.unref();
  return timer;
}

// section: staging a downloaded release into the idle slot

// atomic-swap tmpDir into targetDir's place via two same-filesystem
// renames, restoring targetDir's prior contents if the swap fails;
// shared by server.js's webgui-sync and stageAuthGateSlot below
async function swapDirectoryInto(targetDir, tmpDir) {
  const hadExisting = fs.existsSync(targetDir);
  const backupDir = `${targetDir}.swap-backup-${Date.now()}`;
  if (hadExisting) await fsp.rename(targetDir, backupDir);
  try {
    await fsp.rename(tmpDir, targetDir);
  } catch (renameErr) {
    // the rename into place failed, put the old contents back
    if (hadExisting) await fsp.rename(backupDir, targetDir);
    throw renameErr;
  }
  if (!hadExisting) return;
  // the swap itself already succeeded; failing to remove the now-
  // unused backup is a disk-space nitpick, not an operation failure
  // see docs/Why.md#why-does-a-failed-backup-cleanup-not-fail-the-swap
  try {
    await fsp.rm(backupDir, { recursive: true, force: true });
  } catch (err) {
    console.warn(`Could not remove the old backup directory ${backupDir}: ${err.message}`);
  }
}

// extract into a scratch dir then atomic-rename into place, same
// proven shape as server.js's webgui-sync, so a bad download or a
// mid-extract failure never leaves the idle slot half-written
async function stageAuthGateSlot(archivePath, slotDir) {
  const tmpDir = `${slotDir}.update-tmp-${Date.now()}`;
  try {
    await fsp.mkdir(tmpDir, { recursive: true });
    await tar.x({ file: archivePath, cwd: tmpDir });
    await fsp.access(path.join(tmpDir, "package.json"));
    await swapDirectoryInto(slotDir, tmpDir);
  } catch (err) {
    await fsp.rm(tmpDir, { recursive: true, force: true });
    throw err;
  }
}

// section: relaying the agent's own update through this process

// uploads and commits the agent's new build, forwarding the
// manifest's signature and key-rotation history so the agent verifies it
// see docs/Why.md#why-does-the-auth-gate-relay-the-agents-update
async function relayAgentUpdate(archivePath, manifest) {
  if (!agentClient.isConfigured()) throw new Error("Mission agent is not configured; cannot relay its update.");
  const fileBuffer = await fsp.readFile(archivePath);
  console.debug(`Update: uploading agent build to the mission agent (${fileBuffer.length} bytes)...`);

  const { signed, signature } = splitManifestSignature(manifest);
  // required here, not at module load, to avoid a circular require,
  // since keyRotation.js itself requires this module for CHECK_INTERVAL_MS
  const keyRotation = require("./keyRotation");
  const history = await keyRotation.fetchKeyStateHistory().catch((err) => {
    console.warn(`Could not fetch key-state history to relay to the agent: ${err.message}`);
    return null;
  });

  // branch: at least one rotation has ever been published; relayed as
  // its own request body, not a header, which the full history would
  // eventually outgrow, see docs/Why.md#why-does-relayagentupdate-post-the-key-state-history-instead-of-heading-it
  if (history) {
    await agentClient
      .agentFetch("/self-update/key-state", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ history }),
      })
      .then(async (res) => {
        if (!res.ok) console.warn(`Agent rejected the relayed key-state history: ${await res.text().catch(() => res.status)}`);
      })
      .catch((err) => console.warn(`Could not relay key-state history to the agent: ${err.message}`));
  }

  const headers = {
    "Content-Type": "application/octet-stream",
    "X-Manifest-Signed": JSON.stringify(signed),
    "X-Manifest-Signature": signature,
  };

  const stageRes = await agentClient.agentFetch("/self-update/stage", {
    method: "POST",
    headers,
    body: fileBuffer,
    timeoutMs: agentClient.scaledTimeoutMs(fileBuffer.length),
  });
  // a retry after a half-done update (agent committed, gate's slot
  // flip never ran): skip straight to the slot flip instead of failing
  // see docs/Why.md#why-does-staging-an-already-current-version-return-409-instead-of-400
  if (stageRes.status === 409) {
    console.debug("Update: agent already has this build, skipping stage/commit.");
    return;
  }
  if (!stageRes.ok) throw new Error(`Agent rejected the staged update: ${await stageRes.text().catch(() => stageRes.status)}`);
  console.debug("Update: agent build staged, committing...");

  const commitRes = await agentClient.agentFetch("/self-update/commit", { method: "POST" });
  if (!commitRes.ok) throw new Error(`Agent rejected committing the staged update: ${await commitRes.text().catch(() => commitRes.status)}`);
  console.debug("Update: agent committed and is restarting.");
}

// section: the whole update, start to finish

// fail fast if the active-slot file (or its directory, on a very
// first update) isn't writable, before touching the agent or
// downloading anything, so a late failure can't split them onto different versions
function assertActiveSlotWritable() {
  try {
    fs.accessSync(activeSlot.ACTIVE_SLOT_PATH, fs.constants.W_OK);
  } catch (err) {
    if (err.code !== "ENOENT") throw new Error(`Cannot write the active-slot file: ${err.message}`);
    // no slot file yet (very first update); its directory must be
    // writable instead, since writeActiveSlot will create the file
    try {
      fs.accessSync(path.dirname(activeSlot.ACTIVE_SLOT_PATH), fs.constants.W_OK);
    } catch (dirErr) {
      throw new Error(`Cannot create the active-slot file: ${dirErr.message}`);
    }
  }
}

// re-verify, download both artifacts, stage the auth-gate, relay and
// commit the agent's build, flip the pointer, then exit for the
// supervisor to restart into the new slot
async function applyUpdate() {
  // cleared in the finally below; on success process.exit() kills the
  // process first, so clearing it there never actually matters
  updateInFlight = true;
  try {
    console.debug(`Update: starting applyUpdate()...`);
    if (!stateDir.hasExternalStateDir) {
      throw new Error(
        "AUTH_GATE_STATE_DIR (or the older ACTIVE_SLOT_PATH) is not set. Without it, the gate and launcher.js resolve the active-slot file to two different paths, and a successful update would restart into the slot it just left. Set AUTH_GATE_STATE_DIR in .env; see docs/Configuration.md."
      );
    }
    assertActiveSlotWritable();
    const manifest = await fetchVerifiedManifest();
    // case: the channel offers nothing, so there is nothing to install
    if (!manifest) throw new Error("The update channel has no release to offer, nothing to install.");
    console.debug(`Update: verified manifest for version ${manifest.version}.`);
    // refuses a downgrade the same way checkForUpdate does, the only
    // check that actually gates an install, regardless of which path
    // triggered it, see docs/Why.md#why-does-checkforupdate-reject-a-lower-or-equal-version
    if (!isVersionGreater(manifest.version, getCurrentVersion())) {
      throw new Error(`Offered version ${manifest.version} is not newer than the current ${getCurrentVersion()}, refusing to install.`);
    }
    const scratchDir = await fsp.mkdtemp(path.join(os.tmpdir(), "dcs-auth-gate-update-"));
    try {
      const authGateDownload = findDownload(manifest, "auth-gate");
      const authGateArchive = path.join(scratchDir, "auth-gate.tar.gz");
      await downloadAndVerify(authGateDownload.url, authGateDownload.sha256, authGateArchive);
      console.debug("Update: downloaded and verified the auth-gate archive.");

      const idleSlot = activeSlot.otherSlot(activeSlot.readActiveSlot());
      // __dirname is releases/<active-slot>/src, three levels up is the
      // shared top-level app root
      const appRoot = path.join(__dirname, "..", "..", "..");
      const slotDir = path.join(appRoot, "releases", idleSlot);
      await stageAuthGateSlot(authGateArchive, slotDir);
      console.debug(`Update: staged into slot ${idleSlot}.`);
      // node_modules is already complete and correct here, extracted
      // straight from the archive's own npm ci, see
      // docs/Why.md#why-doesnt-applyupdate-run-npm-install-in-the-new-slot

      const agentDownload = findDownload(manifest, "agent");
      const agentExe = path.join(scratchDir, "agent.exe");
      await downloadAndVerify(agentDownload.url, agentDownload.sha256, agentExe);
      console.debug("Update: downloaded and verified the agent build.");
      await relayAgentUpdate(agentExe, manifest);

      activeSlot.writeActiveSlot(idleSlot);
      setUpdateState({
        lastCheckedAt: new Date().toISOString(),
        availableVersion: null,
        changelogUrl: null,
        needsServiceUpdate: Boolean(manifest.needs_service_update),
      });
      // a fresh update with no new rollback is itself the "resolved"
      // signal, required here (not at module load) to avoid a circular
      // require with diagnostics.js, see docs/Why.md#why-does-diagnostics-mirror-updatecheckjss-own-shape
      require("./diagnostics").clearRollback();
      console.log(`Update: flipped active slot to ${idleSlot}. Exiting for the supervisor to restart into it.`);
    } finally {
      await fsp.rm(scratchDir, { recursive: true, force: true });
    }

    // a clean exit(0), not exit(1)
    // see docs/Why.md#why-does-applyupdate-exit0-instead-of-exit1
    process.exitCode = 0;
    process.exit(0);
  } finally {
    updateInFlight = false;
  }
}

// expose every function another module needs, plus the two constants
// tests and src/updateCheck.js's own callers reach for
module.exports = {
  GITHUB_REPO,
  CHECK_INTERVAL_MS,
  getCurrentVersion,
  isVersionGreater,
  downloadAndVerify,
  verifyManifest,
  fetchVerifiedManifest,
  getChannelState,
  setUpdateChannel,
  checkForUpdate,
  startHourlyCheck,
  relayAgentUpdate,
  applyUpdate,
  getUpdateState,
  recordUpdateTriggered,
  getUpdateCooldownUntil,
  isUpdateInFlight,
  swapDirectoryInto,
};
