// tells whether each dcs server is up, and how many players are on it,
// runs inside the windows mission agent and answers the gate's dashboard
// see docs/Why.md#why-does-the-agent-answer-the-status-from-a-short-cache-and-not-a-timer

const { matchInstanceProcesses, listDcsServerProcesses } = require("./restart");
const { controlRequest } = require("./controlPort");

// section: constants

// the simulator modes the webgui page knows, 4 and 5 mean a mission runs
const MODE_NO_MISSION = [0, 1];
const MODE_LOADING = [2, 3];
const MODE_RUNNING = [4, 5];
// how long an answer is reused, so many open dashboards cost one round
const CACHE_MS = 5000;
// the process list is shared by every server, it may be a little fresher
const LIST_CACHE_MS = 2000;
// the maximum player count rarely changes
const SETTINGS_CACHE_MS = 60000;
// a server that loads a big mod can be silent for minutes
const NOT_RESPONDING_MS = 10 * 60 * 1000;
// how long after a restart the page may still say "restarting"
const RESTART_GRACE_MS = 10 * 60 * 1000;
const MAX_NAMES = 100;

// section: turning answers into a result

// one result as the gate gets it, the colour is a name the page styles
function result(state, color, text, extra = {}) {
  return { state, color, text, players: null, maxPlayers: null, startedAt: null, ...extra };
}

// the players on a server, not counting the server itself
// it is in the control port's list as a player of its own
function countPlayers(body) {
  const all = body && body.players && body.players.all;
  if (!all || typeof all !== "object") return null;
  const online = Object.values(all).filter(Boolean).length;
  return Math.max(0, online - 1);
}

// the player limit out of a getServerSettings answer, or null
// a real server sends it as a string such as "30"
function readMaxPlayers(body) {
  const raw = body && body.settings && body.settings.maxPlayers;
  const value = typeof raw === "string" && /^\d{1,5}$/.test(raw.trim()) ? Number(raw) : raw;
  return Number.isInteger(value) && value > 0 ? value : null;
}

// section: the manager

// one manager for the whole agent, every dependency is injected so
// tests run with fakes and no clock
function createStatusManager({
  listProcesses = listDcsServerProcesses,
  request = controlRequest,
  readPort,
  restartStatus = () => ({ state: "idle" }),
  now = Date.now,
} = {}) {
  // finished results by instance name, with the time they were made
  const cache = new Map();
  // refreshes under way by instance name, so a second asker waits for the first
  const inflight = new Map();
  // since when an instance with a process has not answered, by name
  const silent = new Map();
  // the player limit by name
  const settings = new Map();
  let listCache = null;

  // one process list shared by every refresh that starts close together
  function getProcesses() {
    if (listCache && (listCache.pending || now() - listCache.at < LIST_CACHE_MS)) return listCache.promise;
    const entry = { at: now(), pending: true, promise: null };
    entry.promise = Promise.resolve()
      .then(() => listProcesses())
      .finally(() => {
        entry.pending = false;
        entry.at = now();
      });
    listCache = entry;
    // a failed list must not stay cached
    entry.promise.catch(() => {
      if (listCache === entry) listCache = null;
    });
    return entry.promise;
  }

  // the player limit, from the cache while it is fresh
  async function getMaxPlayers(instanceName, port) {
    const cached = settings.get(instanceName);
    if (cached && now() - cached.at < SETTINGS_CACHE_MS) return cached.value;
    try {
      const value = readMaxPlayers(await request({ port, uri: "getServerSettings" }));
      settings.set(instanceName, { at: now(), value });
      return value;
    } catch {
      // case: no answer, show the count without a limit and ask again next round
      return cached ? cached.value : null;
    }
  }

  // asks a running server for its pause state and its players
  async function describeRunning(instanceName, port) {
    let paused = false;
    try {
      paused = (await request({ port, uri: "getPauseState" })) === true;
    } catch {
      // case: an unanswered pause state counts as not paused
    }
    let players = null;
    try {
      players = countPlayers(await request({ port, uri: "getPlayers" }));
    } catch {
      // case: no list, the page shows a dash for the count
    }
    const maxPlayers = await getMaxPlayers(instanceName, port);
    return result("running", "green", paused ? "Paused" : "Running", { players, maxPlayers, paused });
  }

  // works out one instance from scratch, never throws
  // the start of its process is added to every answer that has a process
  async function compute(instanceName) {
    let list;
    let pids;
    try {
      list = await getProcesses();
      pids = matchInstanceProcesses(list, instanceName);
    } catch (err) {
      return result("unknown", "grey", `Unknown, ${err.message}`);
    }
    const answer = await computeWithProcess(instanceName, pids);
    // case: exactly one process, its start time tells a page when a change came after it
    const proc = pids.length === 1 ? list.find((p) => p.pid === pids[0]) : null;
    return proc ? { ...answer, startedAt: proc.startedAt ?? null } : answer;
  }

  // the answer for an instance whose matching process ids are known
  async function computeWithProcess(instanceName, pids) {
    // case: no process, the restart overlay may still turn this into "restarting"
    if (pids.length === 0) {
      silent.delete(instanceName);
      return result("not-running", "red", "Not running");
    }
    // case: two servers claim the name, none can be told apart
    if (pids.length > 1) return result("unknown", "grey", "Unknown, two running servers match this name");

    let port = null;
    try {
      port = await readPort(instanceName);
    } catch (err) {
      return result("unknown", "grey", `Unknown, the webgui_port could not be read: ${err.message}`);
    }
    // case: no control port to ask
    if (port === null) return result("unknown", "grey", "Unknown, no webgui_port is set");

    let mode = null;
    try {
      mode = await request({ port, uri: "getSimulatorMode" });
    } catch {
      mode = null;
    }
    // case: the control port gave no usable answer
    if (typeof mode !== "number") {
      const known = silent.get(instanceName);
      // a new process starts the wait again
      const since = known && known.pid === pids[0] ? known.since : now();
      silent.set(instanceName, { pid: pids[0], since });
      if (now() - since > NOT_RESPONDING_MS) return result("not-responding", "orange", "Not responding");
      return result("starting", "yellow", "Starting");
    }
    silent.delete(instanceName);
    // case: a mission is loading
    if (MODE_LOADING.includes(mode)) return result("starting", "yellow", "Starting");
    // case: the server is up with no mission
    if (MODE_NO_MISSION.includes(mode)) return result("no-mission", "yellow", "No mission loaded");
    // case: a mission runs
    if (MODE_RUNNING.includes(mode)) return describeRunning(instanceName, port);
    return result("unknown", "grey", `Unknown, the simulator mode ${mode} is not known`);
  }

  // a fresh result, a refresh already under way, or a new refresh
  function refresh(instanceName) {
    const cached = cache.get(instanceName);
    if (cached && now() - cached.at < CACHE_MS) return Promise.resolve(cached.value);
    if (inflight.has(instanceName)) return inflight.get(instanceName);
    const promise = compute(instanceName)
      .then((value) => {
        cache.set(instanceName, { at: now(), value });
        return value;
      })
      .finally(() => inflight.delete(instanceName));
    inflight.set(instanceName, promise);
    return promise;
  }

  // the restart manager knows about a stop the process list cannot show yet
  function applyRestart(instanceName, value) {
    const job = restartStatus(instanceName);
    // case: the countdown reached zero and the server is going down
    if (job.state === "restarting") return result("restarting", "yellow", "Restarting");
    // case: stopped a moment ago and not back yet
    if (job.state === "restarted" && value.state === "not-running" && now() - job.endsAt < RESTART_GRACE_MS) {
      return result("restarting", "yellow", "Restarting");
    }
    return value;
  }

  // the status of each named instance, as a plain object by name
  async function statuses(instanceNames) {
    const names = [...new Set(instanceNames)].slice(0, MAX_NAMES);
    const values = await Promise.all(names.map((name) => refresh(name)));
    const out = {};
    names.forEach((name, i) => {
      out[name] = applyRestart(name, values[i]);
    });
    return out;
  }

  return { statuses };
}

module.exports = {
  CACHE_MS,
  NOT_RESPONDING_MS,
  RESTART_GRACE_MS,
  MAX_NAMES,
  countPlayers,
  readMaxPlayers,
  createStatusManager,
};
