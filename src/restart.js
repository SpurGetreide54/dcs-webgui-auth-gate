// restarts one dcs server instance after a countdown, warning the
// players in chat on the way, runs inside the windows mission agent
// see docs/Why.md#why-does-the-agent-run-the-restart-countdown-itself

const { execFile } = require("node:child_process");
const { controlRequest, LOCAL_WEB_KEY } = require("./controlPort");

// section: constants

// the seconds before the restart at which a warning goes out, those
// that are not shorter than the delay are skipped
const WARNING_MARKS_SECONDS = [900, 600, 300, 240, 180, 120, 60, 30, 15, 10, 5, 4, 3, 2, 1];
const MAX_DELAY_MINUTES = 240;
const MAX_TEXT_LENGTH = 200;
const DCS_SERVER_EXE = "DCS_server.exe";
// the chat lines used when a request leaves one out
const DEFAULT_TEXTS = {
  warn: "Server restart in {time}.",
  now: "Server is restarting now.",
  cancelled: "Server restart cancelled.",
};

// section: checking a request

// checks the three chat lines of a restart request, returns the
// cleaned lines or a message saying what is wrong
function cleanTexts(input) {
  const texts = { ...DEFAULT_TEXTS };
  if (input === undefined || input === null) return { texts };
  if (typeof input !== "object" || Array.isArray(input)) return { error: "texts must be an object." };
  for (const name of Object.keys(DEFAULT_TEXTS)) {
    if (input[name] === undefined) continue;
    const value = input[name];
    if (typeof value !== "string" || !value.trim() || value.length > MAX_TEXT_LENGTH) {
      return { error: `texts.${name} must be 1 to ${MAX_TEXT_LENGTH} characters.` };
    }
    // a control character has no place in a chat line
    if (/[\u0000-\u001f\u007f]/.test(value)) return { error: `texts.${name} must not hold control characters.` };
    texts[name] = value.trim();
  }
  return { texts };
}

// section: finding the server process

// splits a windows command line into its arguments, double quotes group
function parseCommandLine(text) {
  const args = [];
  let current = "";
  let inQuotes = false;
  let started = false;
  for (const char of String(text || "")) {
    // case: a quote starts or ends a quoted part, and is not kept
    if (char === '"') {
      inQuotes = !inQuotes;
      started = true;
      continue;
    }
    // case: a space outside quotes ends the argument
    if (char === " " && !inQuotes) {
      if (started) args.push(current);
      current = "";
      started = false;
      continue;
    }
    current += char;
    started = true;
  }
  if (started) args.push(current);
  return args;
}

// the process ids of the dcs servers started with -w <instanceName>
// a server started without -w never matches, it cannot be told apart
function matchInstanceProcesses(processes, instanceName) {
  const wanted = String(instanceName).toLowerCase();
  const pids = [];
  for (const proc of processes) {
    const args = parseCommandLine(proc.commandLine);
    const at = args.findIndex((arg) => arg.toLowerCase() === "-w");
    if (at === -1 || at + 1 >= args.length) continue;
    if (args[at + 1].toLowerCase() === wanted) pids.push(proc.pid);
  }
  return pids;
}

// turns the json that powershell printed into [{ pid, commandLine, startedAt }]
// startedAt is the start of the process in milliseconds, or null when unknown
// powershell prints nothing for no match and a bare object for one match
function parseProcessList(stdout) {
  const text = String(stdout || "").trim();
  if (!text) return [];
  const parsed = JSON.parse(text);
  const rows = Array.isArray(parsed) ? parsed : [parsed];
  return rows
    .filter((row) => row && Number.isInteger(row.ProcessId))
    .map((row) => ({ pid: row.ProcessId, commandLine: row.CommandLine || "", startedAt: Number.isFinite(row.Started) ? row.Started : null }));
}

// lists every running dcs server process with its command line
function listDcsServerProcesses() {
  // the script goes in as an encoded command, so no quoting can break it
  const script =
    `Get-CimInstance -ClassName Win32_Process -Filter "Name='${DCS_SERVER_EXE}'" | ` +
    "Select-Object ProcessId, CommandLine, @{Name='Started';Expression={([DateTimeOffset]$_.CreationDate).ToUnixTimeMilliseconds()}} | ConvertTo-Json -Compress";
  const encoded = Buffer.from(script, "utf16le").toString("base64");
  return new Promise((resolve, reject) => {
    execFile(
      "powershell.exe",
      ["-NoProfile", "-NonInteractive", "-EncodedCommand", encoded],
      { windowsHide: true, timeout: 20000, maxBuffer: 4 * 1024 * 1024 },
      (err, stdout) => {
        // case: powershell is missing or failed, the caller reports it
        if (err) return reject(new Error(`could not list the dcs server processes: ${err.message}`));
        try {
          resolve(parseProcessList(stdout));
        } catch (parseErr) {
          reject(new Error(`could not read the process list: ${parseErr.message}`));
        }
      }
    );
  });
}

// stops one process at once, on windows this ends it without a warning
function killProcess(pid) {
  process.kill(pid, "SIGKILL");
}

// section: chat to the players

// the plain words for a number of seconds, for the {time} in a text
function formatDuration(totalSeconds) {
  const hours = Math.floor(totalSeconds / 3600);
  const minutes = Math.floor((totalSeconds % 3600) / 60);
  const seconds = totalSeconds % 60;
  const part = (n, unit) => `${n} ${unit}${n === 1 ? "" : "s"}`;
  const parts = [];
  if (hours) parts.push(part(hours, "hour"));
  if (minutes) parts.push(part(minutes, "minute"));
  if (seconds) parts.push(part(seconds, "second"));
  return parts.join(" ") || "0 seconds";
}

// sends one chat line to everyone on a server through its webgui
// control port, the same request the webgui's own chat box makes
async function sendChat({ port, text, webKey = LOCAL_WEB_KEY, timeoutMs = 5000 }) {
  await controlRequest({ port, uri: "sendChat", body: { msg: text, all: true }, webKey, timeoutMs });
}

// the warnings of a countdown: seconds after the start, and seconds left
// one at the start, then every mark shorter than the delay
function buildSchedule(delaySeconds) {
  const schedule = [];
  if (delaySeconds > 0) schedule.push({ atSecond: 0, remaining: delaySeconds });
  for (const mark of WARNING_MARKS_SECONDS) {
    if (mark < delaySeconds) schedule.push({ atSecond: delaySeconds - mark, remaining: mark });
  }
  return schedule;
}

// section: the countdown

// one place holding every running or finished countdown, per instance
// secondMs, killGraceMs, stopWaitMs and stopPollMs are overridden by tests, deps are injected
// afterStop(instanceName) runs the work that waited for the server to stop, it answers { done, waiting }
function createRestartManager({
  listProcesses = listDcsServerProcesses,
  kill = killProcess,
  chat = sendChat,
  afterStop = async () => ({ done: 0, waiting: 0 }),
  secondMs = 1000,
  killGraceMs = 3000,
  stopWaitMs = 20000,
  stopPollMs = 1000,
} = {}) {
  const jobs = new Map();

  // what the gate may see of a job, without the timers
  function describe(job) {
    if (!job) return { state: "idle" };
    const secondsLeft = job.state === "counting" ? Math.max(0, Math.ceil((job.endsAt - Date.now()) / secondMs)) : 0;
    return {
      state: job.state,
      delaySeconds: job.delaySeconds,
      startedAt: job.startedAt,
      endsAt: job.endsAt,
      secondsLeft,
      requestedBy: job.requestedBy,
      result: job.result,
    };
  }

  // sends one line, a failed line is logged and never stops the countdown
  async function say(job, template, remaining) {
    const text = template.replace(/\{time\}/g, formatDuration(remaining));
    try {
      await chat({ port: job.port, text });
    } catch (err) {
      console.warn(`restart ${job.instanceName}: chat line failed: ${err.message}`);
    }
  }

  // runs the work that waited for the stop, again and again while a file is still held
  // answers the totals, or null when it failed, a failure never hides that the server was stopped
  async function runAfterStop(job) {
    const until = Date.now() + stopWaitMs;
    let done = 0;
    for (;;) {
      let outcome;
      try {
        outcome = await afterStop(job.instanceName);
      } catch (err) {
        console.warn(`restart ${job.instanceName}: work after the stop failed: ${err.message}`);
        return null;
      }
      done += (outcome && outcome.done) || 0;
      const waiting = (outcome && outcome.waiting) || 0;
      // case: nothing waits any more, or the time is up
      if (waiting === 0 || Date.now() >= until) return { done, waiting };
      await new Promise((resolve) => setTimeout(resolve, stopPollMs));
    }
  }

  // runs at zero: last line, a short pause, a fresh lookup, then the kill
  async function finish(job) {
    job.state = "restarting";
    await say(job, job.texts.now, 0);
    await new Promise((resolve) => setTimeout(resolve, killGraceMs));
    try {
      const pids = matchInstanceProcesses(await listProcesses(), job.instanceName);
      // case: the server is gone or started without -w by now
      if (pids.length === 0) {
        job.state = "failed";
        job.result = "No running server was found at the end of the countdown, nothing was stopped.";
      // case: more than one match, never stop a process that may be another server
      } else if (pids.length > 1) {
        job.state = "failed";
        job.result = `${pids.length} processes match this server, nothing was stopped.`;
      // case: exactly one match, stop it, the scheduled task starts it again
      } else {
        kill(pids[0]);
        job.result = `Stopped process ${pids[0]}. The scheduled task starts the server again.`;
        const after = await runAfterStop(job);
        if (after && after.done > 0) job.result += ` Moved ${after.done} staged folder(s) into the library.`;
        if (after && after.waiting > 0) job.result += ` ${after.waiting} staged folder(s) still wait.`;
        job.state = "restarted";
      }
    } catch (err) {
      job.state = "failed";
      job.result = `The server was not stopped: ${err.message}`;
    }
    console.log(`restart ${job.instanceName}: ${job.state}, ${job.result}`);
  }

  // checks the request, looks the process up and starts the countdown
  async function start({ instanceName, port, delayMinutes, texts, requestedBy }) {
    // case: a countdown for this server is already running
    const existing = jobs.get(instanceName);
    if (existing && (existing.state === "counting" || existing.state === "restarting")) {
      return { ok: false, code: "busy", error: "A restart is already in progress for this server." };
    }
    let pids;
    try {
      pids = matchInstanceProcesses(await listProcesses(), instanceName);
    } catch (err) {
      // case: the process list could not be read at all
      return { ok: false, code: "lookup-failed", error: err.message };
    }
    // case: nothing to stop, most likely a server started without -w
    if (pids.length === 0) {
      return {
        ok: false,
        code: "no-process",
        error: `No running ${DCS_SERVER_EXE} was found that was started with -w ${instanceName}.`,
      };
    }
    // case: ambiguous, two servers claim the same name
    if (pids.length > 1) {
      return { ok: false, code: "ambiguous", error: `${pids.length} running servers were started with -w ${instanceName}.` };
    }

    const delaySeconds = delayMinutes * 60;
    const now = Date.now();
    const job = {
      instanceName,
      port,
      texts,
      requestedBy,
      delaySeconds,
      startedAt: now,
      endsAt: now + delaySeconds * secondMs,
      state: "counting",
      result: "",
      timers: [],
    };
    jobs.set(instanceName, job);
    console.log(`restart ${instanceName}: requested by ${requestedBy}, in ${delayMinutes} minute(s)`);

    for (const step of buildSchedule(delaySeconds)) {
      job.timers.push(setTimeout(() => say(job, texts.warn, step.remaining), step.atSecond * secondMs));
    }
    job.timers.push(setTimeout(() => finish(job), delaySeconds * secondMs));
    return { ok: true, status: describe(job) };
  }

  // stops a countdown that has not reached zero yet
  async function cancel(instanceName, requestedBy) {
    const job = jobs.get(instanceName);
    // case: nothing is counting down
    if (!job || job.state !== "counting") {
      return { ok: false, code: job && job.state === "restarting" ? "too-late" : "idle", error: "There is no countdown to cancel." };
    }
    for (const timer of job.timers) clearTimeout(timer);
    job.timers = [];
    job.state = "cancelled";
    job.result = `Cancelled by ${requestedBy}.`;
    console.log(`restart ${instanceName}: cancelled by ${requestedBy}`);
    // players were only warned when there was a delay
    if (job.delaySeconds > 0) await say(job, job.texts.cancelled, 0);
    return { ok: true, status: describe(job) };
  }

  return { start, cancel, status: (instanceName) => describe(jobs.get(instanceName)) };
}

module.exports = {
  WARNING_MARKS_SECONDS,
  MAX_DELAY_MINUTES,
  MAX_TEXT_LENGTH,
  DEFAULT_TEXTS,
  cleanTexts,
  parseCommandLine,
  matchInstanceProcesses,
  parseProcessList,
  listDcsServerProcesses,
  formatDuration,
  sendChat,
  buildSchedule,
  createRestartManager,
};
