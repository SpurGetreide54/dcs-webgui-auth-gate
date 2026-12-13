const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const net = require("node:net");
const os = require("node:os");
const path = require("node:path");
const { spawn } = require("node:child_process");

// an address from the documentation range, no host has it assigned
const MISSING_ADDRESS = "203.0.113.1";

// true if this machine can bind the address after all, then the test cannot run
function canBind(address) {
  return new Promise((resolve) => {
    const probe = net.createServer();
    probe.once("error", () => resolve(false));
    probe.listen(0, address, () => probe.close(() => resolve(true)));
  });
}

test("the real agent waits for a bind address that is not on the host instead of exiting", async (t) => {
  if (await canBind(MISSING_ADDRESS)) return t.skip(`${MISSING_ADDRESS} can be bound on this machine`);

  const scratch = fs.mkdtempSync(path.join(os.tmpdir(), "agent-bind-wait-"));
  const child = spawn(process.execPath, [path.join(__dirname, "..", "src", "agent.js")], {
    env: {
      ...process.env,
      AGENT_PORT: "0",
      AGENT_BIND_ADDRESS: MISSING_ADDRESS,
      MISSION_AGENT_TOKEN: "agent-bind-wait-test-token",
      DCS_SAVED_GAMES_ROOT: scratch,
      AGENT_KEY_STATE_FILE: path.join(scratch, "agent-key-state.json"),
      AGENT_LOG_FILE: path.join(scratch, "agent.log"),
    },
  });
  let output = "";
  let exited = false;
  child.stdout.on("data", (chunk) => (output += chunk));
  child.stderr.on("data", (chunk) => (output += chunk));
  child.on("exit", () => (exited = true));

  try {
    // waits for the first "waiting" line, up to 10 seconds
    for (let i = 0; i < 100 && !/Waiting for 203\.0\.113\.1/.test(output); i++) await new Promise((resolve) => setTimeout(resolve, 100));
    assert.match(output, /Waiting for 203\.0\.113\.1.*EADDRNOTAVAIL/, output);
    // a second to prove it keeps running, the old code had exited by now
    await new Promise((resolve) => setTimeout(resolve, 1000));
    assert.equal(exited, false, "the agent must still be running while it waits");
    assert.doesNotMatch(output, /mission-agent listening/);
  } finally {
    child.kill();
    await new Promise((resolve) => (exited ? resolve() : child.once("exit", resolve)));
    fs.rmSync(scratch, { recursive: true, force: true });
  }
});
