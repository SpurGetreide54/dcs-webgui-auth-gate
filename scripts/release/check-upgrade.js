// tests the upgrade from the previous release, whose files are the baseline
//
// Usage:
//   node scripts/release/check-upgrade.js code [--baseline <dir> | --below <version>]
//   node scripts/release/check-upgrade.js manifest --manifest <file> [--baseline <dir> | --below <version>]
//
// without a flag the baseline is local-only/release
// code: old data survives the new code, old gate works with new agent
// manifest: the old release accepts the new signed_updates.json

const fs = require("node:fs");
const os = require("node:os");
const net = require("node:net");
const path = require("node:path");
const assert = require("node:assert/strict");
const { spawn, spawnSync, execFileSync } = require("node:child_process");
const { isVersionGreater } = require("../../src/versionCompare");

const ROOT_DIR = path.join(__dirname, "..", "..");
const PASSWORD = "upgrade-test-password";
const AGENT_TOKEN = "upgrade-test-token";
// nothing listens here, so neither version can reach the real github
const NO_GITHUB = "http://127.0.0.1:1";

// section: baseline

// the newest build older than a version, in the release folder or its archive
// see docs/Why.md#why-does-the-upgrade-test-also-search-the-release-archive
function findBaseline(rootDir, below) {
  const releaseDir = path.join(rootDir, "local-only", "release");
  const archiveDir = path.join(rootDir, "local-only", "release-archive");
  const archived = fs.existsSync(archiveDir) ? fs.readdirSync(archiveDir).map((name) => path.join(archiveDir, name)) : [];
  let best = { dir: releaseDir, version: null };
  for (const dir of [releaseDir, ...archived]) {
    const manifestPath = path.join(dir, "signed_updates.json");
    if (!fs.existsSync(manifestPath)) continue;
    const { version } = JSON.parse(fs.readFileSync(manifestPath, "utf8"));
    // early releases were numbered X.Y, too old to be a baseline
    if (!/^\d+\.\d+\.\d+/.test(version)) continue;
    if (isVersionGreater(below, version) && (!best.version || isVersionGreater(version, best.version))) best = { dir, version };
  }
  return best.dir;
}

// unpack the previous release's auth-gate archive into a fresh folder
function unpackBaseline(baselineDir, workDir) {
  const manifestPath = path.join(baselineDir, "signed_updates.json");
  if (!fs.existsSync(manifestPath)) throw new Error(`No baseline release: ${manifestPath} is missing.`);
  const { version } = JSON.parse(fs.readFileSync(manifestPath, "utf8"));
  const archive = path.join(baselineDir, "auth-gate", `auth-gate-${version}.tar.gz`);
  if (!fs.existsSync(archive)) throw new Error(`No baseline release: ${archive} is missing.`);
  const oldDir = path.join(workDir, "old");
  fs.mkdirSync(oldDir);
  execFileSync("tar", ["-xzf", archive, "-C", oldDir]);
  return { version, oldDir };
}

// section: processes

// ask the os for a port nothing else is using
function freePort() {
  return new Promise((resolve) => {
    const server = net.createServer();
    server.listen(0, "127.0.0.1", () => {
      const { port } = server.address();
      server.close(() => resolve(port));
    });
  });
}

// start one process with a clean environment and wait until it answers
async function startProcess(script, cwd, env, url) {
  const child = spawn(process.execPath, [script], { cwd, env: { PATH: process.env.PATH, HOME: process.env.HOME, ...env } });
  let output = "";
  child.stdout.on("data", (chunk) => (output += chunk));
  child.stderr.on("data", (chunk) => (output += chunk));
  const deadline = Date.now() + 15000;
  while (Date.now() < deadline && child.exitCode === null) {
    try {
      await fetch(url, { redirect: "manual" });
      return child;
    } catch {
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
  }
  child.kill("SIGKILL");
  throw new Error(`${script} in ${cwd} did not start:\n${output}`);
}

// stop a process and wait for it to be gone
function stopProcess(child) {
  if (child.exitCode !== null) return Promise.resolve();
  return new Promise((resolve) => {
    child.once("exit", resolve);
    child.kill("SIGTERM");
  });
}

// section: requests

// send one form or json post, without following the redirect
function post(url, body, cookie) {
  const isForm = body instanceof URLSearchParams || body instanceof FormData;
  const headers = { ...(cookie && { Cookie: cookie }), ...(!isForm && { "Content-Type": "application/json" }) };
  return fetch(url, { method: "POST", headers, body: isForm ? body : JSON.stringify(body), redirect: "manual" });
}

// log in and hand back the session cookie
async function login(base, username) {
  const res = await post(`${base}/login`, new URLSearchParams({ username, password: PASSWORD }));
  const cookie = res.headers.get("set-cookie");
  assert.ok(cookie && res.headers.get("location") === "/", `${username} could not log in`);
  return cookie.split(";")[0];
}

// fetch a page as a logged-in admin and require a 200
async function page(url, cookie) {
  const res = await fetch(url, { headers: { Cookie: cookie }, redirect: "manual" });
  assert.equal(res.status, 200, `${url} answered ${res.status}`);
  return res.text();
}

// section: the code checks

// create two admins, one server and their grants through the old release
async function seed(base) {
  const setup = await post(`${base}/setup`, new URLSearchParams({ username: "siteadmin", password: PASSWORD }));
  const cookie = setup.headers.get("set-cookie").split(";")[0];
  await post(`${base}/admin/servers`, new URLSearchParams({ slug: "upgrade", name: "Upgrade Server", instance_name: "Upgrade" }), cookie);
  await post(`${base}/admin/accounts`, new URLSearchParams({ username: "second", password: PASSWORD }), cookie);
  const grants = [[1, "access"], [1, "view"], [1, "upload"], [1, "download"], [1, "delete"], [2, "access"], [2, "view"]];
  for (const [adminId, permission] of grants) {
    const res = await post(`${base}/admin/accounts/${adminId}/permissions`, { server_id: 1, permission, granted: true }, cookie);
    assert.equal(res.status, 200, `granting ${permission} to admin ${adminId} failed`);
  }
  return cookie;
}

// upload, list, download and trash one mission through the gate
async function useMissions(base, cookie) {
  const missions = `${base}/s/upgrade/missions`;
  const form = new FormData();
  form.append("mission", new Blob(["upgrade mission bytes"]), "upgrade.miz");
  await post(`${missions}/upload`, form, cookie);
  assert.match(await page(missions, cookie), /upgrade\.miz/, "the uploaded mission is not listed");
  const download = await post(`${missions}/download`, new URLSearchParams({ mission: "upgrade.miz" }), cookie);
  assert.equal(await download.text(), "upgrade mission bytes", "the download does not match the upload");
  const trash = await post(`${missions}/trash`, new URLSearchParams({ mission: "upgrade.miz" }), cookie);
  assert.match(await trash.text(), /to trash/, "the mission could not be trashed");
}

// run both code checks in a scratch folder
async function checkCode(baselineDir, workDir) {
  const { version, oldDir } = unpackBaseline(baselineDir, workDir);
  const stateDir = path.join(workDir, "state");
  const savedGames = path.join(workDir, "saved-games");
  fs.mkdirSync(path.join(stateDir, "webgui-static"), { recursive: true });
  fs.mkdirSync(path.join(savedGames, "Upgrade", "Missions"), { recursive: true });

  const [port, controlPort, agentPort] = [await freePort(), await freePort(), await freePort()];
  const base = `http://127.0.0.1:${port}`;
  const gateEnv = {
    PORT: String(port),
    WEBGUI_CONTROL_PORT: String(controlPort),
    COOKIE_SECURE: "false",
    GITHUB_API_BASE_OVERRIDE: NO_GITHUB,
    MISSION_AGENT_URL: `http://127.0.0.1:${agentPort}`,
    MISSION_AGENT_TOKEN: AGENT_TOKEN,
    SQLITE_PATH: path.join(stateDir, "auth-gate.sqlite"),
    WEBGUI_STATIC_PATH: path.join(stateDir, "webgui-static"),
    ACTIVE_SLOT_PATH: path.join(stateDir, "active-slot"),
    AUTH_GATE_LOG_PATH: path.join(stateDir, "auth-gate.log"),
  };
  const agentEnv = {
    AGENT_PORT: String(agentPort),
    MISSION_AGENT_TOKEN: AGENT_TOKEN,
    DCS_SAVED_GAMES_ROOT: savedGames,
    AGENT_LOG_FILE: path.join(stateDir, "agent.log"),
    AGENT_KEY_STATE_FILE: path.join(stateDir, "agent-key-state.json"),
  };

  const running = [];
  try {
    // the agent updates first, so the old gate meets the new agent
    running.push(await startProcess("src/agent.js", ROOT_DIR, agentEnv, `http://127.0.0.1:${agentPort}`));
    const oldGate = await startProcess("src/server.js", oldDir, gateEnv, `${base}/login`);
    running.push(oldGate);
    const cookie = await seed(base);
    await useMissions(base, cookie);
    console.log(`ok  ${version} gate works with the new agent (missions)`);
    await stopProcess(oldGate);

    // the new gate takes over the old gate's database
    running.push(await startProcess("src/server.js", ROOT_DIR, gateEnv, `${base}/login`));
    const siteCookie = await login(base, "siteadmin");
    const accounts = await page(`${base}/admin/accounts`, siteCookie);
    assert.match(accounts, />second</, "the second account is gone");
    assert.match(await page(`${base}/admin/servers`, siteCookie), /Upgrade Server/, "the server is gone");
    const secondCookie = await login(base, "second");
    await page(`${base}/s/upgrade/missions`, secondCookie);
    await useMissions(base, siteCookie);
    console.log(`ok  accounts, server and grants from ${version} survive the new code`);
  } finally {
    for (const child of running) await stopProcess(child);
  }
}

// section: the manifest check

// ask the old release's own verifyManifest about the new manifest
function checkManifest(baselineDir, manifestPath, workDir) {
  const { version, oldDir } = unpackBaseline(baselineDir, workDir);
  const script = `
    const fs = require("node:fs");
    const { verifyManifest } = require("./src/updateCheck.js");
    process.exit(verifyManifest(JSON.parse(fs.readFileSync(process.argv[1], "utf8"))) ? 0 : 3);
  `;
  const result = spawnSync(process.execPath, ["-e", script, path.resolve(manifestPath)], {
    cwd: oldDir,
    env: { PATH: process.env.PATH, SQLITE_PATH: path.join(workDir, "manifest.sqlite"), AUTH_GATE_LOG_PATH: path.join(workDir, "manifest.log") },
    encoding: "utf8",
  });
  // rejected case: an install on the old release would never update
  if (result.status === 3) throw new Error(`${version} rejects this manifest's signature. Wrong signing key?`);
  if (result.status !== 0) throw new Error(`Could not run ${version}'s verifyManifest:\n${result.stderr}`);
  console.log(`ok  ${version} accepts the new signed manifest`);
}

// section: command line

// read the flags, run one mode, and clean the scratch folder up
async function main([mode, ...rest]) {
  const flags = {};
  for (let i = 0; i < rest.length; i += 2) flags[rest[i]] = rest[i + 1];
  const releaseDir = path.join(ROOT_DIR, "local-only", "release");
  const baselineDir = flags["--baseline"] || (flags["--below"] ? findBaseline(ROOT_DIR, flags["--below"]) : releaseDir);
  const workDir = fs.mkdtempSync(path.join(os.tmpdir(), "upgrade-test-"));
  try {
    if (mode === "code") await checkCode(baselineDir, workDir);
    else if (mode === "manifest" && flags["--manifest"]) checkManifest(baselineDir, flags["--manifest"], workDir);
    else throw new Error("Usage: check-upgrade.js code | manifest --manifest <file>  [--baseline <dir>]");
  } finally {
    fs.rmSync(workDir, { recursive: true, force: true });
  }
}

// run from the command line, skipped when required by a test
if (require.main === module) {
  main(process.argv.slice(2)).catch((err) => {
    console.error(`==> Upgrade test failed: ${err.message}`);
    process.exit(1);
  });
}

module.exports = { findBaseline };
