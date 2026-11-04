// early, clearer surfacing of problems this app already logs or
// documents somewhere, mirrors updateCheck.js's own polling shape
// see docs/Why.md#why-does-diagnostics-mirror-updatecheckjss-own-shape

const fs = require("node:fs");
const db = require("./db");
const appLog = require("./appLog");
const stateDir = require("./stateDir");
const agentClient = require("./agentClient");
const settings = require("./settings");

const CHECK_INTERVAL_MS = 5 * 60 * 1000;
// how many missed hourly update checks in a row count as "keeps
// failing", overridable from /admin/settings
const DEFAULT_STALE_MULTIPLIER = 3;
const PING_TIMEOUT_MS = 5 * 1000;
const ROLLBACK_LOG_SCAN_BYTES = 256 * 1024;

// the rollback unit's own exact log line, see
// scripts/systemd/dcs-webgui-auth-gate-rollback.service
const ROLLBACK_LOG_MARKER = "Rolled back: active-slot";

// readable names for failed_checks entries, on the /admin/diag issue row
const FAILED_CHECK_LABELS = { mission_agent: "mission-agent", rollback: "rollback-log scan", webgui_static: "webgui-static" };

// section: diagnostics_state, the display-only cache of every check

// read the single diagnostics_state row
function getDiagnosticsState() {
  return db.prepare("SELECT * FROM diagnostics_state WHERE id = 1").get();
}

// merge the given fields into the single diagnostics_state row,
// leaving every other column as it already was
function updateDiagnosticsState(fields) {
  const columns = Object.keys(fields);
  if (columns.length === 0) return;
  const assignments = columns.map((c) => `${c} = ?`).join(", ");
  db.prepare(`UPDATE diagnostics_state SET ${assignments} WHERE id = 1`).run(...columns.map((c) => fields[c]));
}

// section: mission-agent connectivity, via the new GET /ping

// one of "ok" | "not_configured" | "unreachable" | "unauthorized" | "unexpected_response"
async function checkMissionAgent() {
  if (!agentClient.isConfigured()) return "not_configured";
  let res;
  try {
    // shorter than agentClient's own default: a stale ping should
    // surface on the diagnostics page quickly, not hang near a minute
    res = await agentClient.agentFetch("/ping", { timeoutMs: PING_TIMEOUT_MS });
  } catch {
    // connection refused, timeout, dns failure: all the same to an admin
    return "unreachable";
  }
  if (res.status === 401) return "unauthorized";
  if (!res.ok) return "unexpected_response";
  return "ok";
}

// section: self-update rollback, scanned from the shared app log

// records a newly-seen rollback, leaves an already-recorded one (and
// any seen/dismissed flags already set on it) untouched
function checkRollback() {
  const matches = appLog
    .readTailEntries(ROLLBACK_LOG_SCAN_BYTES)
    .filter((e) => typeof e.msg === "string" && e.msg.includes(ROLLBACK_LOG_MARKER));
  if (matches.length === 0) return;
  const latestTimestamp = matches[matches.length - 1].t;
  const state = getDiagnosticsState();
  if (state.rollback_detected_at === latestTimestamp) return;
  updateDiagnosticsState({ rollback_detected_at: latestTimestamp, rollback_seen_at: null, rollback_dismissed_at: null });
}

// called once a site admin's first /admin/diag visit sees it
function markRollbackSeen() {
  const state = getDiagnosticsState();
  if (state.rollback_detected_at && !state.rollback_seen_at) {
    updateDiagnosticsState({ rollback_seen_at: new Date().toISOString() });
  }
}

// an explicit admin dismiss, hides it until a genuinely new rollback happens
function dismissRollback() {
  updateDiagnosticsState({ rollback_dismissed_at: new Date().toISOString() });
}

// called by updateCheck.js right after a successful flip, marking
// the current rollback resolved instead of erasing it
// see docs/Why.md#why-does-diagnostics-mirror-updatecheckjss-own-shape
function clearRollback() {
  const state = getDiagnosticsState();
  if (!state.rollback_detected_at) return;
  updateDiagnosticsState({ rollback_dismissed_at: new Date().toISOString() });
}

// section: webgui-static/ emptiness

// true if WEBGUI_STATIC_PATH doesn't exist, or exists with nothing in it
function checkWebguiStaticEmpty() {
  try {
    return fs.readdirSync(stateDir.WEBGUI_STATIC_PATH).length === 0;
  } catch (err) {
    if (err.code === "ENOENT") return true;
    throw err;
  }
}

// section: deprecated A/B env vars, read once at startup, never rechecked

// writes the current process's deprecated vars into the row once;
// static for the process's whole lifetime, see
// docs/Why.md#why-does-auth_gate_state_dir-not-replace-the-older-vars
function recordDeprecatedEnvVarsOnce() {
  updateDiagnosticsState({ deprecated_env_vars_detected: stateDir.deprecatedVarsSet.join(",") });
}

// section: the periodic check cycle, this app's own poller shape

// runs every check above except the startup-only env-var one, each in
// its own try: a throwing check keeps its last-known value and is
// named in failed_checks, instead of blocking the other checks' results
async function runDiagnosticsCheck() {
  const now = new Date().toISOString();
  const failedChecks = [];
  const fields = { last_checked_at: now };

  try {
    fields.mission_agent_status = await checkMissionAgent();
  } catch (err) {
    console.warn(`Diagnostics: mission-agent check failed: ${err.message}`);
    failedChecks.push("mission_agent");
  }

  try {
    checkRollback();
  } catch (err) {
    console.warn(`Diagnostics: rollback check failed: ${err.message}`);
    failedChecks.push("rollback");
  }

  try {
    fields.webgui_static_empty = checkWebguiStaticEmpty() ? 1 : 0;
  } catch (err) {
    console.warn(`Diagnostics: webgui-static check failed: ${err.message}`);
    failedChecks.push("webgui_static");
  }

  fields.failed_checks = failedChecks.join(",");
  updateDiagnosticsState(fields);
}

// start the periodic background poll, immediate first run, never
// keeps the process alive on its own, same shape as startHourlyCheck()
function startDiagnosticsCheck() {
  recordDeprecatedEnvVarsOnce();
  runDiagnosticsCheck();
  const timer = setInterval(runDiagnosticsCheck, CHECK_INTERVAL_MS);
  timer.unref();
  return timer;
}

// section: assembling what /admin/diag and the sidebar icon actually show

// true if the hourly update check hasn't succeeded within
// multiplier * its own interval, read live, no column of its own
function isUpdateCheckStale(updateState, updateCheckIntervalMs, multiplier) {
  if (!updateState.last_succeeded_at) return true;
  const age = Date.now() - new Date(updateState.last_succeeded_at).getTime();
  return age > updateCheckIntervalMs * multiplier;
}

// the configured stale-check multiplier, or this module's own default
function getStaleMultiplier() {
  return Number(settings.getSetting("update_check_stale_multiplier")) || DEFAULT_STALE_MULTIPLIER;
}

// every currently-active issue, most-severe concerns first, each
// with the explanation and troubleshooting link the UI shows
function getActiveIssues({ updateState, updateCheckIntervalMs, staleMultiplier }) {
  const state = getDiagnosticsState();
  const issues = [];

  if (state.mission_agent_status === "not_configured") {
    issues.push({
      key: "mission_agent",
      severity: "warning",
      message: "The mission agent is not configured yet (MISSION_AGENT_URL/MISSION_AGENT_TOKEN).",
      link: "Troubleshooting.md#the-mission-agent-rejects-every-request",
      seen: false,
    });
  } else if (state.mission_agent_status && state.mission_agent_status !== "ok") {
    issues.push({
      key: "mission_agent",
      severity: "error",
      message: `The mission agent is not reachable (${state.mission_agent_status}).`,
      link: "Troubleshooting.md#the-mission-agent-rejects-every-request",
      seen: false,
    });
  }

  if (state.rollback_detected_at && !state.rollback_dismissed_at) {
    issues.push({
      key: "rollback",
      severity: "error",
      message: `The last self-update rolled back, at ${state.rollback_detected_at}.`,
      link: "Troubleshooting.md#clicking-update-now-does-nothing-visible-or-the-service-never-comes-back",
      seen: Boolean(state.rollback_seen_at),
    });
  }

  if (isUpdateCheckStale(updateState, updateCheckIntervalMs, staleMultiplier)) {
    issues.push({
      key: "update_check_stale",
      severity: "warning",
      message: "The periodic update check keeps failing.",
      link: "Troubleshooting.md#the-update-sidebar-icon-never-appears-even-after-a-real-release",
      seen: false,
    });
  }

  if (state.webgui_static_empty) {
    issues.push({
      key: "webgui_static_empty",
      severity: "error",
      message: "webgui-static/ is empty.",
      link: "Troubleshooting.md#s-slug-returns-503",
      seen: false,
    });
  }

  if (!stateDir.hasExternalStateDir) {
    issues.push({
      key: "active_slot_path_mismatch",
      severity: "error",
      message: "AUTH_GATE_STATE_DIR (or ACTIVE_SLOT_PATH) is not set; self-update would restart into the wrong slot.",
      link: "Troubleshooting.md#updates-keep-restarting-into-the-same-slot-or-the-agent-and-gate-end-up-on-different-versions",
      seen: false,
    });
  }

  if (state.deprecated_env_vars_detected) {
    issues.push({
      key: "deprecated_env_vars",
      severity: "warning",
      message: `Deprecated env var(s) still set: ${state.deprecated_env_vars_detected}.`,
      link: "Configuration.md#deprecated-still-work",
      seen: false,
    });
  }

  // one row per check that threw on the last run; its other fields
  // above still show whatever that check last reported successfully
  for (const checkName of state.failed_checks ? state.failed_checks.split(",") : []) {
    issues.push({
      key: `check_failed_${checkName}`,
      severity: "warning",
      message: `The ${FAILED_CHECK_LABELS[checkName] || checkName} diagnostics check failed on its last run; see the server log.`,
      link: "Troubleshooting.md#a-diagnostics-check-failed-on-its-last-run",
      seen: false,
    });
  }

  return issues;
}

module.exports = {
  CHECK_INTERVAL_MS,
  DEFAULT_STALE_MULTIPLIER,
  getDiagnosticsState,
  checkMissionAgent,
  checkRollback,
  checkWebguiStaticEmpty,
  markRollbackSeen,
  dismissRollback,
  clearRollback,
  runDiagnosticsCheck,
  startDiagnosticsCheck,
  isUpdateCheckStale,
  getActiveIssues,
  getStaleMultiplier,
};
