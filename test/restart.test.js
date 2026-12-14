const test = require("node:test");
const assert = require("node:assert/strict");
const http = require("node:http");
const crypto = require("node:crypto");
const restart = require("../src/restart");

// section: finding the process

test("parseCommandLine splits on spaces and keeps a quoted name in one piece", () => {
  assert.deepEqual(restart.parseCommandLine('"C:\\DCS\\bin\\DCS_server.exe" -w DCS_Two'), ["C:\\DCS\\bin\\DCS_server.exe", "-w", "DCS_Two"]);
  assert.deepEqual(restart.parseCommandLine('a  "b c"   d'), ["a", "b c", "d"]);
  assert.deepEqual(restart.parseCommandLine('x ""'), ["x", ""]);
  assert.deepEqual(restart.parseCommandLine(""), []);
  assert.deepEqual(restart.parseCommandLine(null), []);
});

test("matchInstanceProcesses matches the -w value exactly and ignores case", () => {
  const procs = [
    { pid: 1, commandLine: '"C:\\DCS\\bin\\DCS_server.exe" -w DCS_DE_Community_2' },
    { pid: 2, commandLine: '"C:\\DCS\\bin\\DCS_server.exe" -w DCS_DE_Community_22' },
    { pid: 3, commandLine: '"C:\\DCS\\bin\\DCS_server.exe"' },
    { pid: 4, commandLine: '"C:\\DCS\\bin\\DCS_server.exe" -w' },
    { pid: 5, commandLine: '"C:\\DCS\\bin\\DCS_server.exe" -w "My Server" --other' },
    { pid: 6, commandLine: "" },
  ];
  assert.deepEqual(restart.matchInstanceProcesses(procs, "DCS_DE_Community_2"), [1]);
  assert.deepEqual(restart.matchInstanceProcesses(procs, "dcs_de_community_2"), [1], "windows folder names ignore case");
  assert.deepEqual(restart.matchInstanceProcesses(procs, "DCS_DE_Community"), [], "a prefix of a name must not match");
  assert.deepEqual(restart.matchInstanceProcesses(procs, "My Server"), [5], "a quoted name with a space matches");
  assert.deepEqual(restart.matchInstanceProcesses(procs, "missing"), []);
});

test("a server started without -w is never matched", () => {
  const procs = [{ pid: 3, commandLine: '"C:\\DCS\\bin\\DCS_server.exe" --norender' }];
  assert.deepEqual(restart.matchInstanceProcesses(procs, "anything"), []);
});

test("parseProcessList reads nothing, one object and a list, and a missing command line", () => {
  assert.deepEqual(restart.parseProcessList(""), []);
  assert.deepEqual(restart.parseProcessList("  \r\n"), []);
  assert.deepEqual(restart.parseProcessList('{"ProcessId":7,"CommandLine":"x -w a"}'), [{ pid: 7, commandLine: "x -w a", startedAt: null }]);
  assert.equal(restart.parseProcessList('{"ProcessId":7,"CommandLine":"x","Started":1700000000000}')[0].startedAt, 1700000000000);
  assert.deepEqual(
    restart.parseProcessList('[{"ProcessId":7,"CommandLine":null},{"ProcessId":8,"CommandLine":"y"}]'),
    [{ pid: 7, commandLine: "", startedAt: null }, { pid: 8, commandLine: "y", startedAt: null }]
  );
  assert.throws(() => restart.parseProcessList("not json"));
});

// section: the warning texts and schedule

test("formatDuration uses plain words with the right plural", () => {
  assert.equal(restart.formatDuration(1), "1 second");
  assert.equal(restart.formatDuration(30), "30 seconds");
  assert.equal(restart.formatDuration(60), "1 minute");
  assert.equal(restart.formatDuration(900), "15 minutes");
  assert.equal(restart.formatDuration(3600), "1 hour");
  assert.equal(restart.formatDuration(5400), "1 hour 30 minutes");
  assert.equal(restart.formatDuration(14400), "4 hours");
});

test("buildSchedule warns at the start and at every mark shorter than the delay", () => {
  assert.deepEqual(restart.buildSchedule(0), [], "no delay, no warning, only the last line");
  // 15 minutes: the start line says 15 minutes, the 900 mark is not repeated
  const fifteen = restart.buildSchedule(900);
  assert.deepEqual(fifteen[0], { atSecond: 0, remaining: 900 });
  assert.deepEqual(fifteen.slice(1).map((s) => s.remaining), [600, 300, 240, 180, 120, 60, 30, 15, 10, 5, 4, 3, 2, 1]);
  // a one minute delay: start, then 30 seconds and below
  assert.deepEqual(restart.buildSchedule(60).map((s) => s.remaining), [60, 30, 15, 10, 5, 4, 3, 2, 1]);
  // the longest delay: start line plus every mark
  assert.equal(restart.buildSchedule(240 * 60).length, 1 + restart.WARNING_MARKS_SECONDS.length);
  // a line fires the right number of seconds after the start
  assert.deepEqual(restart.buildSchedule(120).find((s) => s.remaining === 30), { atSecond: 90, remaining: 30 });
});

// section: the chat request

test("sendChat sends an encrypted sendChat request the webgui key can decrypt", async () => {
  let received;
  const server = http.createServer((req, res) => {
    let raw = "";
    req.on("data", (c) => (raw += c));
    req.on("end", () => {
      const body = JSON.parse(raw);
      const key = crypto.createHash("sha256").update("DigitalCombatSimulator.com").digest();
      const decipher = crypto.createDecipheriv("aes-256-cbc", key, Buffer.from(body.iv, "base64"));
      const plain = Buffer.concat([decipher.update(Buffer.from(body.ct, "base64")), decipher.final()]).toString("utf8");
      received = { url: req.url, method: req.method, iv: Buffer.from(body.iv, "base64"), plain: JSON.parse(plain) };
      res.end("{}");
    });
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  try {
    await restart.sendChat({ port: server.address().port, text: "Server restart in 5 minutes." });
    assert.equal(received.url, "/encryptedRequest");
    assert.equal(received.method, "POST");
    assert.equal(received.iv.length, 16);
    assert.deepEqual(received.plain, { uri: "sendChat", msg: "Server restart in 5 minutes.", all: true });
  } finally {
    server.close();
  }
});

test("sendChat throws when the control port answers an error or nothing listens", async () => {
  const server = http.createServer((req, res) => {
    res.statusCode = 500;
    res.end();
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const port = server.address().port;
  await assert.rejects(restart.sendChat({ port, text: "x" }), /answered 500/);
  await new Promise((resolve) => server.close(resolve));
  await assert.rejects(restart.sendChat({ port, text: "x", timeoutMs: 500 }));
});

// section: the countdown

const TEXTS = { warn: "in {time}", now: "now", cancelled: "cancelled" };

// a manager wired to fakes, one millisecond stands for one second
function fakeManager({ processes, afterKill, afterStop, chatFails = false } = {}) {
  const calls = { chat: [], kill: [] };
  let current = processes;
  const manager = restart.createRestartManager({
    secondMs: 1,
    killGraceMs: 1,
    stopWaitMs: 40,
    stopPollMs: 2,
    ...(afterStop ? { afterStop } : {}),
    listProcesses: async () => (typeof current === "function" ? current() : current),
    kill: (pid) => calls.kill.push(pid),
    chat: async ({ port, text }) => {
      calls.chat.push({ port, text });
      if (chatFails) throw new Error("control port down");
    },
  });
  return { manager, calls, setProcesses: (next) => (current = next) };
}

const ONE = [{ pid: 41, commandLine: "DCS_server.exe -w inst" }];
const request = (extra = {}) => ({ instanceName: "inst", port: 8088, delayMinutes: 1, texts: TEXTS, requestedBy: "tester", ...extra });
const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

test("a countdown warns on schedule, says restarting, then stops the process once", async () => {
  const { manager, calls } = fakeManager({ processes: ONE });
  const started = await manager.start(request());
  assert.equal(started.ok, true);
  assert.equal(started.status.state, "counting");
  await wait(400);
  assert.deepEqual(
    calls.chat.map((c) => c.text),
    ["in 1 minute", "in 30 seconds", "in 15 seconds", "in 10 seconds", "in 5 seconds", "in 4 seconds", "in 3 seconds", "in 2 seconds", "in 1 second", "now"]
  );
  assert.ok(calls.chat.every((c) => c.port === 8088));
  assert.deepEqual(calls.kill, [41]);
  assert.equal(manager.status("inst").state, "restarted");
});

test("a delay of zero says restarting and stops the process, with no other warning", async () => {
  const { manager, calls } = fakeManager({ processes: ONE });
  await manager.start(request({ delayMinutes: 0 }));
  await wait(100);
  assert.deepEqual(calls.chat.map((c) => c.text), ["now"]);
  assert.deepEqual(calls.kill, [41]);
});

test("cancel stops the countdown, tells the players and stops nothing", async () => {
  const { manager, calls } = fakeManager({ processes: ONE });
  // five minutes leaves plenty of room before the first timer
  await manager.start(request({ delayMinutes: 5 }));
  await wait(10);
  const cancelled = await manager.cancel("inst", "tester");
  assert.equal(cancelled.ok, true);
  assert.equal(manager.status("inst").state, "cancelled");
  const sentBefore = calls.chat.length;
  await wait(200);
  assert.equal(calls.chat.length, sentBefore, "no line may follow a cancel");
  assert.equal(calls.chat[calls.chat.length - 1].text, "cancelled");
  assert.deepEqual(calls.kill, []);
});

test("cancel with nothing counting, or after the last line, is refused", async () => {
  const { manager } = fakeManager({ processes: ONE });
  assert.equal((await manager.cancel("inst", "tester")).code, "idle");
  await manager.start(request({ delayMinutes: 0 }));
  await wait(100);
  assert.equal((await manager.cancel("inst", "tester")).ok, false);
});

test("a second countdown for the same server is refused, another server is not", async () => {
  const { manager, calls } = fakeManager({
    processes: [...ONE, { pid: 42, commandLine: "DCS_server.exe -w other" }],
  });
  assert.equal((await manager.start(request())).ok, true);
  const second = await manager.start(request());
  assert.equal(second.ok, false);
  assert.equal(second.code, "busy");
  assert.equal((await manager.start(request({ instanceName: "other" }))).ok, true);
  await wait(400);
  assert.deepEqual(calls.kill.sort(), [41, 42]);
});

test("a finished countdown can be followed by a new one", async () => {
  const { manager } = fakeManager({ processes: ONE });
  await manager.start(request({ delayMinutes: 0 }));
  await wait(100);
  assert.equal((await manager.start(request({ delayMinutes: 0 }))).ok, true);
});

test("a server with no matching process, or two, is refused at the start", async () => {
  const none = fakeManager({ processes: [{ pid: 1, commandLine: "DCS_server.exe" }] });
  const refusedNone = await none.manager.start(request());
  assert.equal(refusedNone.code, "no-process");
  assert.match(refusedNone.error, /-w inst/);
  assert.equal(none.manager.status("inst").state, "idle");

  const two = fakeManager({ processes: [...ONE, { pid: 99, commandLine: "DCS_server.exe -w inst" }] });
  assert.equal((await two.manager.start(request())).code, "ambiguous");
  assert.equal(two.calls.chat.length, 0, "a refused request must warn nobody");
});

test("a process list that cannot be read is reported, not thrown", async () => {
  const { manager } = fakeManager({
    processes: () => {
      throw new Error("powershell missing");
    },
  });
  const result = await manager.start(request());
  assert.equal(result.ok, false);
  assert.equal(result.code, "lookup-failed");
  assert.match(result.error, /powershell missing/);
});

test("the process is looked up again at zero: gone, or doubled, stops nothing", async () => {
  const gone = fakeManager({ processes: ONE });
  await gone.manager.start(request({ delayMinutes: 0 }));
  gone.setProcesses([]);
  await wait(100);
  assert.deepEqual(gone.calls.kill, []);
  assert.equal(gone.manager.status("inst").state, "failed");

  const doubled = fakeManager({ processes: ONE });
  await doubled.manager.start(request({ delayMinutes: 0 }));
  doubled.setProcesses([...ONE, { pid: 99, commandLine: "DCS_server.exe -w inst" }]);
  await wait(100);
  assert.deepEqual(doubled.calls.kill, []);
  assert.equal(doubled.manager.status("inst").state, "failed");
});

test("the server is stopped even when every chat line fails", async () => {
  const { manager, calls } = fakeManager({ processes: ONE, chatFails: true });
  await manager.start(request({ delayMinutes: 0 }));
  await wait(100);
  assert.deepEqual(calls.kill, [41]);
  assert.equal(manager.status("inst").state, "restarted");
});

test("a new manager, as after an agent restart, stops nothing", async () => {
  const first = fakeManager({ processes: ONE });
  await first.manager.start(request({ delayMinutes: 5 }));
  const second = fakeManager({ processes: ONE });
  await wait(50);
  assert.equal(second.manager.status("inst").state, "idle");
  assert.deepEqual(second.calls.kill, []);
  await first.manager.cancel("inst", "cleanup");
});

test("the work that waited for the stop runs after the kill and is told in the result", async () => {
  const order = [];
  const { manager, calls } = fakeManager({
    processes: ONE,
    afterStop: async (name) => {
      order.push(`after:${name}:kills=${calls.kill.length}`);
      return { done: 2, waiting: 0 };
    },
  });
  await manager.start(request({ delayMinutes: 0 }));
  await wait(100);
  assert.deepEqual(order, ["after:inst:kills=1"], "it ran once, after the kill, for this server");
  const status = manager.status("inst");
  assert.equal(status.state, "restarted");
  assert.match(status.result, /Moved 2 staged folder\(s\) into the library/);
  assert.doesNotMatch(status.result, /still wait/);
});

test("the work after the stop is tried again while a folder is still held, then given up", async () => {
  let calls = 0;
  const { manager } = fakeManager({ processes: ONE, afterStop: async () => (++calls < 3 ? { done: 0, waiting: 1 } : { done: 1, waiting: 0 }) });
  await manager.start(request({ delayMinutes: 0 }));
  await wait(150);
  assert.equal(calls, 3);
  assert.match(manager.status("inst").result, /Moved 1 staged folder/);

  let tries = 0;
  const stuck = fakeManager({ processes: ONE, afterStop: async () => (tries++, { done: 0, waiting: 1 }) });
  await stuck.manager.start(request({ delayMinutes: 0 }));
  await wait(200);
  assert.ok(tries > 1 && tries < 40, `it stops trying when the time is up, tried ${tries} times`);
  const status = stuck.manager.status("inst");
  assert.equal(status.state, "restarted");
  assert.match(status.result, /1 staged folder\(s\) still wait/);
});

test("a failing after-stop work never hides that the server was stopped", async () => {
  const { manager, calls } = fakeManager({
    processes: ONE,
    afterStop: async () => {
      throw new Error("disk gone");
    },
  });
  await manager.start(request({ delayMinutes: 0 }));
  await wait(100);
  assert.deepEqual(calls.kill, [41]);
  const status = manager.status("inst");
  assert.equal(status.state, "restarted");
  assert.doesNotMatch(status.result, /Moved|still wait/);
});

test("a restart that stops nothing runs no after-stop work", async () => {
  let ran = false;
  const { manager } = fakeManager({ processes: ONE, afterStop: async () => ((ran = true), { done: 0, waiting: 0 }) });
  await manager.start(request({ delayMinutes: 0 }));
  await wait(0);
  assert.equal(ran, false, "not before the countdown ends");
  await wait(100);
  assert.equal(ran, true);
  // a restart with no process left at zero stops nothing and moves nothing
  let late = false;
  const gone = fakeManager({ processes: ONE, afterStop: async () => ((late = true), { done: 0, waiting: 0 }) });
  await gone.manager.start(request({ delayMinutes: 0 }));
  gone.setProcesses([]);
  await wait(100);
  assert.equal(gone.manager.status("inst").state, "failed");
  assert.equal(late, false);
});
