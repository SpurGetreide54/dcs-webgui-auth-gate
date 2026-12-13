const test = require("node:test");
const assert = require("node:assert/strict");
const { EventEmitter } = require("node:events");
const http = require("node:http");
const { listenWithRetry, LISTEN_RETRY_MS, LOG_EVERY_ATTEMPTS } = require("../src/listenRetry");

// a stand-in for a server: listen answers with the next planned outcome
// outcomes are "listening" or an error code, the last one repeats
function fakeServer(outcomes) {
  const server = new EventEmitter();
  server.calls = [];
  server.listen = (port, address) => {
    server.calls.push({ port, address });
    const outcome = outcomes[Math.min(server.calls.length - 1, outcomes.length - 1)];
    process.nextTick(() => {
      if (outcome === "listening") server.emit("listening");
      else server.emit("error", Object.assign(new Error(`listen ${outcome}`), { code: outcome }));
    });
  };
  return server;
}

// a timer that runs by hand, remembering the delays it was given
function manualTimer() {
  const pending = [];
  const delays = [];
  return {
    delays,
    setTimer: (fn, ms) => {
      delays.push(ms);
      pending.push(fn);
    },
    // runs the one pending callback, after the loop had time to schedule it
    async fire() {
      await new Promise((resolve) => setImmediate(resolve));
      pending.shift()();
    },
  };
}

test("it listens at once when the address is there", async () => {
  const server = fakeServer(["listening"]);
  const lines = [];
  const attempts = await listenWithRetry({ server, port: 4000, address: "10.0.0.5", log: (l) => lines.push(l) });
  assert.equal(attempts, 1);
  assert.deepEqual(server.calls, [{ port: 4000, address: "10.0.0.5" }]);
  assert.deepEqual(lines, []);
});

test("it waits while the address is missing and listens once it is up", async () => {
  const server = fakeServer(["EADDRNOTAVAIL", "EADDRNOTAVAIL", "listening"]);
  const timer = manualTimer();
  const lines = [];
  const done = listenWithRetry({ server, port: 4000, address: "10.0.0.5", log: (l) => lines.push(l), setTimer: timer.setTimer });
  await timer.fire();
  await timer.fire();
  assert.equal(await done, 3);
  assert.equal(server.calls.length, 3);
  assert.deepEqual(timer.delays, [LISTEN_RETRY_MS, LISTEN_RETRY_MS]);
  assert.equal(lines.length, 2);
  assert.match(lines[0], /Waiting for 10\.0\.0\.5.*attempt 1/);
  assert.match(lines[1], /10\.0\.0\.5 is up, listening after 3 attempts/);
});

test("it logs the first failure, then once every 12 attempts", async () => {
  const server = fakeServer(["EADDRNOTAVAIL"]);
  const timer = manualTimer();
  const lines = [];
  listenWithRetry({ server, port: 4000, address: "10.0.0.5", log: (l) => lines.push(l), setTimer: timer.setTimer });
  for (let i = 0; i < 2 * LOG_EVERY_ATTEMPTS; i++) await timer.fire();
  await new Promise((resolve) => setImmediate(resolve));
  const attemptsLogged = lines.map((l) => Number(l.match(/attempt (\d+)/)[1]));
  assert.deepEqual(attemptsLogged, [1, LOG_EVERY_ATTEMPTS, 2 * LOG_EVERY_ATTEMPTS]);
});

test("it uses the retry delay it was given", async () => {
  const server = fakeServer(["EADDRNOTAVAIL", "listening"]);
  const timer = manualTimer();
  const done = listenWithRetry({ server, port: 4000, address: "10.0.0.5", retryMs: 250, log: () => {}, setTimer: timer.setTimer });
  await timer.fire();
  await done;
  assert.deepEqual(timer.delays, [250]);
});

test("another listen error goes to onFatal and is not retried", async () => {
  const server = fakeServer(["EADDRINUSE"]);
  const timer = manualTimer();
  const fatal = [];
  listenWithRetry({ server, port: 4000, address: "10.0.0.5", log: () => {}, onFatal: (err) => fatal.push(err.code), setTimer: timer.setTimer });
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(fatal, ["EADDRINUSE"]);
  assert.equal(timer.delays.length, 0);
  assert.equal(server.calls.length, 1);
});

test("without onFatal another listen error is thrown, like an uncaught exception", async () => {
  // a server that never answers on its own, the error is emitted by hand
  const server = new EventEmitter();
  server.listen = () => {};
  assert.throws(() => {
    listenWithRetry({ server, port: 4000, address: undefined, log: () => {} });
    server.emit("error", Object.assign(new Error("listen EACCES"), { code: "EACCES" }));
  }, /EACCES/);
});

test("with no address it names the bind address in its message", async () => {
  const server = fakeServer(["EADDRNOTAVAIL", "listening"]);
  const timer = manualTimer();
  const lines = [];
  const done = listenWithRetry({ server, port: 4000, address: undefined, log: (l) => lines.push(l), setTimer: timer.setTimer });
  await timer.fire();
  await done;
  assert.match(lines[0], /Waiting for the bind address/);
});

test("it works with a real server on a free local port", async () => {
  const server = http.createServer();
  const attempts = await listenWithRetry({ server, port: 0, address: "127.0.0.1", log: () => {} });
  assert.equal(attempts, 1);
  assert.ok(server.address().port > 0);
  await new Promise((resolve) => server.close(resolve));
});
