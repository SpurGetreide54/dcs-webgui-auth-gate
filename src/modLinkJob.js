// the one download of a mod archive from a link that runs next to the install
// job, with the nextcloud login steps, runs inside the windows mission agent
// see docs/Why.md#why-does-the-agent-use-a-nextcloud-login-flow-and-keep-the-app-password-in-memory

const path = require("node:path");
const modLink = require("./modLink");
const ncLogin = require("./ncLogin");

// section: constants

// how often the agent asks whether the user has logged in
const DEFAULT_POLL_MS = 2000;
// how long the user has to log in, and to pick a file after it
const LOGIN_WAIT_MS = 10 * 60 * 1000;
const CHOICE_WAIT_MS = 15 * 60 * 1000;

// section: the manager

// one job manager for the whole agent, the install manager and the timers are injected for tests
function createLinkJob({ installManager, maxBytes, options = {}, pollMs = DEFAULT_POLL_MS, loginWaitMs = LOGIN_WAIT_MS, choiceWaitMs = CHOICE_WAIT_MS }) {
  // what the gate may see
  let state = { state: "idle" };
  // the login session of a nextcloud account, kept in memory and never written
  let session = null;
  // the background work, so tests can wait for it
  let working = Promise.resolve();
  // stops a login wait or a choice wait
  let cancelled = false;
  let choiceTimer = null;
  // ends the requests of the job that runs, a new one is made after a cancel
  let abort = new AbortController();
  // the request options with the abort signal of the running job
  const opts = () => ({ ...options, signal: abort.signal });

  // sets the visible state
  const set = (next) => {
    state = next;
  };

  // ends the app password of a session and forgets it
  async function endSession() {
    clearTimeout(choiceTimer);
    choiceTimer = null;
    const old = session;
    session = null;
    if (old) await ncLogin.revoke({ origin: old.origin, base: old.base, user: old.user, appPassword: old.appPassword, options });
  }

  // downloads one file from a url into the incoming folder of the install and hands it to the install job
  async function download({ url, auth, fallbackName }) {
    const incomingDir = path.dirname(installManager.incomingPath("x"));
    set({ state: "downloading", received: 0, total: 0 });
    const done = await modLink.downloadFile({
      url,
      auth,
      destDir: incomingDir,
      fallbackName,
      maxBytes,
      checkSpace: (bytes) => installManager.checkSpace(bytes),
      onProgress: (received, total) => set({ state: "downloading", received, total }),
      shouldStop: () => cancelled,
      options: opts(),
    });
    // case: the download failed
    if (!done.ok) return set({ state: "failed", error: done.error, needs: done.needs });
    const added = installManager.addPart(done.fileName);
    // case: the install job took the file
    if (added.ok) return set({ state: "done", fileName: done.fileName, size: done.size });
    set({ state: "failed", error: added.error });
  }

  // a typed link that is not a login link
  async function runPlain(args) {
    const answer = await modLink.fetchFromLink({
      link: args.parsed,
      user: args.user,
      password: args.password,
      file: args.file,
      destDir: path.dirname(installManager.incomingPath("x")),
      maxBytes,
      checkSpace: (bytes) => installManager.checkSpace(bytes),
      onProgress: (received, total) => set({ state: "downloading", received, total }),
      shouldStop: () => cancelled,
      options: opts(),
    });
    // case: the link needs a password or a choice, the page asks and sends the link again
    if (!answer.ok && answer.needs) return set({ state: "needs", needs: answer.needs, choices: answer.choices || [], linkKind: args.parsed.kind });
    if (!answer.ok) return set({ state: "failed", error: answer.error });
    const added = installManager.addPart(answer.fileName);
    if (added.ok) return set({ state: "done", fileName: answer.fileName, size: answer.size });
    set({ state: "failed", error: added.error });
  }

  // waits for the user to log in at nextcloud, answers the session or null
  async function waitForLogin(login) {
    const until = Date.now() + loginWaitMs;
    while (!cancelled && Date.now() < until) {
      await new Promise((resolve) => setTimeout(resolve, pollMs));
      if (cancelled) return null;
      let polled;
      try {
        polled = await ncLogin.pollLogin({ pollEndpoint: login.pollEndpoint, pollToken: login.pollToken, options: opts() });
      } catch (err) {
        set({ state: "failed", error: `The login could not be checked: ${err.message}` });
        return null;
      }
      if (polled.status === "ok") return polled;
      if (polled.status === "failed") {
        set({ state: "failed", error: polled.error });
        return null;
      }
    }
    if (!cancelled) set({ state: "failed", error: "The login took too long. Start again." });
    return null;
  }

  // finds what the logged in account holds under the id and downloads it or asks which file
  async function afterLogin(parsed, file) {
    const found = await ncLogin.resolveFileId({ ...session, fileId: parsed.fileId, options: opts() });
    if (!found.ok) return set({ state: "failed", error: found.error });
    let filePath = found.path;
    // case: the id is a folder, list its archives
    if (found.isDir) {
      const listed = await ncLogin.listArchives({ ...session, folder: found.path, options: opts() });
      if (!listed.ok) return set({ state: "failed", error: listed.error });
      if (listed.names.length === 0) return set({ state: "failed", error: "The folder holds no zip, 7z or rar archive." });
      const picked = file ? listed.names.find((n) => n === file) : listed.names.length === 1 ? listed.names[0] : null;
      // case: several archives and none chosen, the session waits for the choice
      if (!picked) {
        session.folder = found.path;
        set({ state: "needs", needs: "choice", choices: listed.names });
        choiceTimer = setTimeout(() => endSession().then(() => set({ state: "failed", error: "The choice took too long. Start again." })), choiceWaitMs);
        if (choiceTimer.unref) choiceTimer.unref();
        return;
      }
      filePath = `${found.path}/${picked}`;
    }
    await download({ url: ncLogin.fileUrl({ ...session, filePath }), auth: { user: session.user, password: session.appPassword }, fallbackName: path.basename(filePath) });
  }

  // starts the login of a nextcloud link, the page shows the login address to the user
  async function runLogin(parsed) {
    const login = await ncLogin.startLogin({ origin: parsed.origin, base: parsed.base, options: opts() });
    if (!login.ok) return set({ state: "failed", error: login.error });
    set({ state: "needs-login", loginUrl: login.loginUrl });
    const got = await waitForLogin(login);
    if (!got) return;
    session = { origin: parsed.origin, base: parsed.base, user: got.user, appPassword: got.appPassword };
    set({ state: "working" });
    try {
      await afterLogin(parsed, undefined);
    } catch (err) {
      set({ state: "failed", error: `The file could not be fetched: ${err.message}` });
    }
    // the app password is kept only while the user still has to choose
    if (state.state !== "needs") await endSession();
  }

  // continues a login link after the user picked a file from the folder
  async function continueChoice(parsed, file) {
    clearTimeout(choiceTimer);
    set({ state: "working" });
    try {
      await afterLogin(parsed, file);
    } catch (err) {
      set({ state: "failed", error: `The file could not be fetched: ${err.message}` });
    }
    if (state.state !== "needs") await endSession();
  }

  // starts a download from a typed link, or the next step of one that asked for something
  function start({ link, user, password, file }) {
    const open = installManager.status().state;
    if (open !== "waiting" && open !== "review") return { ok: false, code: "no-job", error: "There is no install open to take an archive." };
    // case: a download or a login is under way
    if (["downloading", "working", "needs-login"].includes(state.state)) return { ok: false, code: "busy", error: "Another link is being fetched. Wait for it, or cancel it." };
    const parsed = modLink.parseLink(link);
    if (parsed.error) return { ok: false, code: "bad-link", error: parsed.error };
    cancelled = false;
    // case: a login link, the choice step reuses the kept session
    if (parsed.kind === "login") {
      if (session && state.state === "needs" && file) {
        working = continueChoice(parsed, file);
        return { ok: true, status: status() };
      }
      endSession();
      set({ state: "working" });
      working = runLogin(parsed);
      return { ok: true, status: status() };
    }
    endSession();
    set({ state: "working" });
    working = runPlain({ parsed, user, password, file }).catch((err) => set({ state: "failed", error: `The link could not be fetched: ${err.message}` }));
    return { ok: true, status: status() };
  }

  // stops what is under way and forgets the login
  async function cancel() {
    cancelled = true;
    abort.abort();
    await working.catch(() => {});
    abort = new AbortController();
    await endSession();
    cancelled = false;
    set({ state: "idle" });
    return { ok: true, status: status() };
  }

  // what the gate may see, the app password is never part of it
  function status() {
    return { ...state };
  }

  // waits for the background work, used by tests
  const idle = () => working;

  return { start, cancel, status, idle };
}

module.exports = { createLinkJob };
