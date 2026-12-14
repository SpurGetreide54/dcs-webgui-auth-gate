const test = require("node:test");
const assert = require("node:assert/strict");
const { createStatusManager, countPlayers, readMaxPlayers, NOT_RESPONDING_MS, CACHE_MS, RESTART_GRACE_MS } = require("../src/instanceStatus");

// a server process the way the process list reports it
const proc = (pid, name, startedAt = null) => ({ pid, commandLine: `"C:\\DCS\\bin\\DCS_server.exe" --server --norender -w ${name}`, startedAt });

// a manager with a fake clock and a fake control port, answers by uri
function makeManager({ processes = [], answers = {}, port = 8088, restartStatus } = {}) {
  const state = { clock: 1000000, processes, answers, calls: [], listCalls: 0 };
  const manager = createStatusManager({
    listProcesses: async () => {
      state.listCalls += 1;
      return state.processes;
    },
    request: async ({ uri }) => {
      state.calls.push(uri);
      const answer = state.answers[uri];
      if (answer instanceof Error) throw answer;
      return answer === undefined ? null : answer;
    },
    readPort: async () => state.port === undefined ? port : state.port,
    restartStatus: restartStatus || (() => ({ state: "idle" })),
    now: () => state.clock,
  });
  state.port = port;
  state.manager = manager;
  return state;
}

const players = (n) => ({ players: { all: Object.fromEntries(Array.from({ length: n }, (_, i) => [i + 1, { id: i + 1 }])) } });

// the answers a real dcs server gave in the check on 2026-12-13
test("the real answer shapes give the right count and limit", () => {
  const players = { players: { banned: {}, all: { 1: { ping: 0, id: 1, name: "Server", started: true } } }, server_id: 1 };
  assert.equal(countPlayers(players), 0);
  assert.equal(readMaxPlayers({ settings: { maxPlayers: "30", port: 10309 }, ip: "168.119.4.188" }), 30);
});

test("countPlayers leaves out the server itself and never goes below zero", () => {
  assert.equal(countPlayers(players(4)), 3);
  assert.equal(countPlayers(players(1)), 0);
  assert.equal(countPlayers(players(0)), 0);
  assert.equal(countPlayers({ players: { all: { 1: { id: 1 }, 2: null, 3: { id: 3 } } } }), 1);
  assert.equal(countPlayers(null), null);
  assert.equal(countPlayers({ players: {} }), null);
});

test("readMaxPlayers needs a positive whole number", () => {
  assert.equal(readMaxPlayers({ settings: { maxPlayers: 16 } }), 16);
  // a real server sends the limit as a string
  assert.equal(readMaxPlayers({ settings: { maxPlayers: "30" } }), 30);
  assert.equal(readMaxPlayers({ settings: { maxPlayers: " 8 " } }), 8);
  assert.equal(readMaxPlayers({ settings: { maxPlayers: "many" } }), null);
  assert.equal(readMaxPlayers({ settings: { maxPlayers: "0" } }), null);
  assert.equal(readMaxPlayers({ settings: { maxPlayers: 0 } }), null);
  assert.equal(readMaxPlayers(null), null);
});

test("no process is red, Not running", async () => {
  const s = makeManager();
  const out = await s.manager.statuses(["A"]);
  assert.equal(out.A.color, "red");
  assert.equal(out.A.state, "not-running");
  assert.equal(s.calls.length, 0);
});

test("a running mission is green with the players and the limit", async () => {
  const s = makeManager({
    processes: [proc(10, "A")],
    answers: { getSimulatorMode: 4, getPauseState: false, getPlayers: players(4), getServerSettings: { settings: { maxPlayers: 16 } } },
  });
  const out = await s.manager.statuses(["A"]);
  assert.deepEqual(out.A, { state: "running", color: "green", text: "Running", players: 3, maxPlayers: 16, startedAt: null, paused: false });
});

test("a server with one process carries the start of that process, one without carries null", async () => {
  const s = makeManager({ processes: [proc(10, "A", 1700000000000), proc(11, "B", 1700000005000), proc(12, "B", 1700000009000)], answers: { getSimulatorMode: 0 } });
  const out = await s.manager.statuses(["A", "B", "C"]);
  // case: one process, its start time
  assert.equal(out.A.startedAt, 1700000000000);
  // case: two processes claim the name, none can be told apart
  assert.equal(out.B.startedAt, null);
  // case: no process
  assert.equal(out.C.startedAt, null);
});

test("mode 5 is running too, and a paused mission says Paused", async () => {
  const s = makeManager({
    processes: [proc(10, "A")],
    answers: { getSimulatorMode: 5, getPauseState: true, getPlayers: players(1), getServerSettings: { settings: { maxPlayers: 8 } } },
  });
  const out = await s.manager.statuses(["A"]);
  assert.equal(out.A.text, "Paused");
  assert.equal(out.A.color, "green");
  assert.equal(out.A.players, 0);
});

test("modes 2 and 3 are yellow Starting, modes 0 and 1 are yellow No mission loaded", async () => {
  for (const [mode, text] of [[2, "Starting"], [3, "Starting"], [0, "No mission loaded"], [1, "No mission loaded"]]) {
    const s = makeManager({ processes: [proc(10, "A")], answers: { getSimulatorMode: mode } });
    const out = await s.manager.statuses(["A"]);
    assert.equal(out.A.color, "yellow", `mode ${mode}`);
    assert.equal(out.A.text, text, `mode ${mode}`);
    assert.equal(out.A.players, null);
    assert.equal(s.calls.includes("getPlayers"), false);
  }
});

test("an unknown mode is grey", async () => {
  const s = makeManager({ processes: [proc(10, "A")], answers: { getSimulatorMode: 9 } });
  assert.equal((await s.manager.statuses(["A"])).A.color, "grey");
});

test("a process that does not answer is yellow Starting, orange after ten minutes", async () => {
  const s = makeManager({ processes: [proc(10, "A")], answers: { getSimulatorMode: new Error("refused") } });
  assert.equal((await s.manager.statuses(["A"])).A.text, "Starting");
  s.clock += NOT_RESPONDING_MS - 1;
  assert.equal((await s.manager.statuses(["A"])).A.text, "Starting");
  s.clock += CACHE_MS + 2;
  const out = await s.manager.statuses(["A"]);
  assert.equal(out.A.color, "orange");
  assert.equal(out.A.text, "Not responding");
});

test("an empty reply counts as no answer", async () => {
  const s = makeManager({ processes: [proc(10, "A")], answers: { getSimulatorMode: null } });
  assert.equal((await s.manager.statuses(["A"])).A.text, "Starting");
});

test("a new process starts the silence again, an answer ends it", async () => {
  const s = makeManager({ processes: [proc(10, "A")], answers: { getSimulatorMode: new Error("x") } });
  await s.manager.statuses(["A"]);
  s.clock += NOT_RESPONDING_MS + 1;
  assert.equal((await s.manager.statuses(["A"])).A.color, "orange");
  // the server was restarted: a new pid
  s.processes = [proc(11, "A")];
  s.clock += CACHE_MS + 1;
  assert.equal((await s.manager.statuses(["A"])).A.text, "Starting");
  // it answers, then goes quiet: the wait starts fresh
  s.answers.getSimulatorMode = 1;
  s.clock += CACHE_MS + 1;
  await s.manager.statuses(["A"]);
  s.answers.getSimulatorMode = new Error("x");
  s.clock += NOT_RESPONDING_MS + CACHE_MS + 1;
  assert.equal((await s.manager.statuses(["A"])).A.text, "Starting");
});

test("two matching processes, no port and an unreadable process list are grey", async () => {
  const two = makeManager({ processes: [proc(10, "A"), proc(11, "A")] });
  const a = (await two.manager.statuses(["A"])).A;
  assert.equal(a.color, "grey");
  assert.match(a.text, /two running servers/);

  const noPort = makeManager({ processes: [proc(10, "A")], port: null });
  assert.match((await noPort.manager.statuses(["A"])).A.text, /no webgui_port/);

  const broken = createStatusManager({ listProcesses: async () => { throw new Error("powershell is missing"); }, readPort: async () => 1 });
  const b = (await broken.statuses(["A"])).A;
  assert.equal(b.color, "grey");
  assert.match(b.text, /powershell is missing/);
});

test("one process list serves every instance, and answers are cached for a few seconds", async () => {
  const s = makeManager({
    processes: [proc(10, "A"), proc(11, "B")],
    answers: { getSimulatorMode: 1 },
  });
  await s.manager.statuses(["A", "B"]);
  assert.equal(s.listCalls, 1);
  assert.equal(s.calls.length, 2);
  await s.manager.statuses(["A", "B"]);
  assert.equal(s.calls.length, 2, "second round reads the cache");
  s.clock += CACHE_MS + 1;
  await s.manager.statuses(["A"]);
  assert.equal(s.calls.length, 3);
});

test("two askers at once share one refresh", async () => {
  const s = makeManager({ processes: [proc(10, "A")], answers: { getSimulatorMode: 1 } });
  const [x, y] = await Promise.all([s.manager.statuses(["A"]), s.manager.statuses(["A"])]);
  assert.deepEqual(x, y);
  assert.equal(s.calls.length, 1);
  assert.equal(s.listCalls, 1);
});

test("the player limit is asked once a minute, not every round", async () => {
  const s = makeManager({
    processes: [proc(10, "A")],
    answers: { getSimulatorMode: 4, getPauseState: false, getPlayers: players(2), getServerSettings: { settings: { maxPlayers: 12 } } },
  });
  await s.manager.statuses(["A"]);
  s.clock += CACHE_MS + 1;
  await s.manager.statuses(["A"]);
  assert.equal(s.calls.filter((u) => u === "getServerSettings").length, 1);
  s.clock += 60000;
  const out = await s.manager.statuses(["A"]);
  assert.equal(s.calls.filter((u) => u === "getServerSettings").length, 2);
  assert.equal(out.A.maxPlayers, 12);
});

test("a failed players or settings request keeps the server green", async () => {
  const s = makeManager({
    processes: [proc(10, "A")],
    answers: { getSimulatorMode: 4, getPauseState: new Error("x"), getPlayers: new Error("x"), getServerSettings: new Error("x") },
  });
  const a = (await s.manager.statuses(["A"])).A;
  assert.equal(a.color, "green");
  assert.equal(a.players, null);
  assert.equal(a.maxPlayers, null);
});

test("a restart under way shows Restarting, also while no process is there yet", async () => {
  let job = { state: "restarting" };
  const s = makeManager({ processes: [proc(10, "A")], answers: { getSimulatorMode: 4 }, restartStatus: () => job });
  assert.equal((await s.manager.statuses(["A"])).A.text, "Restarting");

  s.processes = [];
  s.clock += CACHE_MS + 1;
  job = { state: "restarted", endsAt: s.clock - 1000 };
  const out = await s.manager.statuses(["A"]);
  assert.equal(out.A.color, "yellow");
  assert.equal(out.A.text, "Restarting");

  // case: the restart is long ago, a missing process is a real stop
  s.clock += RESTART_GRACE_MS + CACHE_MS;
  assert.equal((await s.manager.statuses(["A"])).A.text, "Not running");
});

test("names are listed once and capped", async () => {
  const s = makeManager();
  const names = Array.from({ length: 150 }, (_, i) => `S${i % 120}`);
  const out = await s.manager.statuses(names);
  assert.equal(Object.keys(out).length, 100);
});
