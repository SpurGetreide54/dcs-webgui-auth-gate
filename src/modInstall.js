// the install job of a mod: archives arrive, are unpacked into a staging
// folder, reviewed, and moved into the library as one version, runs inside
// the windows mission agent, one job at a time
// see docs/Why.md#why-does-the-agent-stage-an-install-and-keep-one-job-at-a-time

const fs = require("node:fs/promises");
const path = require("node:path");
const crypto = require("node:crypto");
const defaultSevenZip = require("./sevenZip");
const modPackage = require("./modPackage");
const { ID_RE, LIBRARY_DIR_NAME } = require("./modEngine");

// section: constants

const STAGING_DIR_NAME = "_staging";
const GIB = 1024 * 1024 * 1024;
// free space that stays after an install, so the host never runs full
const DEFAULT_RESERVE_BYTES = 10 * GIB;
// a mod of more parts than this is not a mod
const MAX_PARTS = 8;

// section: the disk rule

// answers whether the drive can take a package, twice its size and the reserve on top
// bytes is the size to take in, free is what the drive has
function diskCheck({ bytes, free, reserve = DEFAULT_RESERVE_BYTES, factor = 2 }) {
  const needed = bytes * factor + reserve;
  if (free >= needed) return { ok: true, needed, free };
  return {
    ok: false,
    needed,
    free,
    error: `Not enough disk space: ${formatBytes(needed)} are needed (twice the package and ${formatBytes(reserve)} kept free), ${formatBytes(free)} are free.`,
  };
}

// a size as text for a message
function formatBytes(bytes) {
  if (bytes >= GIB) return `${(bytes / GIB).toFixed(1)} GB`;
  if (bytes >= 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
  return `${Math.ceil(bytes / 1024)} KB`;
}

// section: the manager

// one manager for the whole agent, the program, the disk and the clock are injected for tests
function createInstallManager({
  savedGamesRoot,
  sevenZip = defaultSevenZip,
  freeBytes = async (dir) => {
    const stat = await fs.statfs(dir);
    return Number(stat.bavail) * Number(stat.bsize);
  },
  reserveBytes = DEFAULT_RESERVE_BYTES,
  now = Date.now,
}) {
  const libraryRoot = path.join(path.resolve(savedGamesRoot), LIBRARY_DIR_NAME);
  const stagingRoot = path.join(libraryRoot, STAGING_DIR_NAME);
  // the one job, or null
  let job = null;
  // the background work of the job, so tests and cancel can wait for it
  let working = Promise.resolve();

  // a job that no longer blocks a new one
  const finished = (j) => !j || ["done", "failed", "cancelled"].includes(j.state);

  // what the gate may see of the job, without paths on the host
  function describe() {
    if (!job) return { state: "idle" };
    return {
      id: job.id,
      state: job.state,
      requestedBy: job.requestedBy,
      lastError: job.lastError,
      result: job.result,
      parts: job.parts.map((part) => ({
        n: part.n,
        name: part.name,
        wrappers: part.analysis.wrappers,
        items: part.items.map((item, index) => ({ index, kind: item.kind, source: item.source, destination: item.destination, guessed: item.guessed, drop: item.drop, contains: item.contains || [], reason: item.reason || "" })),
        loose: part.loose.map((l, index) => ({ index, source: l.source, destination: l.destination || "", drop: l.drop !== false })),
        forbidden: part.analysis.forbidden,
      })),
    };
  }

  // the folder of the job
  const jobDir = () => path.join(stagingRoot, job.id);

  // starts a job, refused while another one runs
  async function start({ requestedBy }) {
    // case: an earlier job is still open
    if (!finished(job)) return { ok: false, code: "busy", error: "Another mod install is open. Finish or cancel it first." };
    await fs.mkdir(stagingRoot, { recursive: true });
    const id = crypto.randomBytes(6).toString("hex");
    job = { id, state: "waiting", requestedBy: String(requestedBy || "unknown").slice(0, 64), parts: [], nextPart: 1, lastError: "", result: "", startedAt: now() };
    await fs.mkdir(path.join(stagingRoot, id, "incoming"), { recursive: true });
    return { ok: true, status: describe() };
  }

  // the folder an arriving archive is written into, for the download and the upload
  function incomingPath(fileName) {
    // only a plain file name is kept, never a path from the request
    return path.join(jobDir(), "incoming", path.basename(String(fileName)));
  }

  // a check of the free space before a package is taken in, answers the rule's result
  async function checkSpace(bytes) {
    await fs.mkdir(libraryRoot, { recursive: true });
    return diskCheck({ bytes, free: await freeBytes(libraryRoot), reserve: reserveBytes });
  }

  // works on one arrived archive in the background: list, space, unpack, analyse
  async function processPart(archivePath, fileName) {
    const fail = (message) => {
      job.lastError = message;
      job.state = job.parts.length ? "review" : "waiting";
    };
    try {
      // case: not a type of archive the agent takes
      if (!sevenZip.hasArchiveExtension(fileName)) return fail("Only zip, 7z and rar archives are accepted.");
      const listed = await sevenZip.listArchive(archivePath);
      if (!listed.ok) return fail(listed.error);
      // the archive stays, the unpacked copy comes on top of it
      const space = diskCheck({ bytes: listed.totalSize, free: await freeBytes(libraryRoot), reserve: reserveBytes, factor: 1 });
      if (!space.ok) return fail(space.error);

      const n = job.nextPart;
      const partDir = path.join(jobDir(), "parts", String(n));
      await fs.mkdir(partDir, { recursive: true });
      const extracted = await sevenZip.extractArchive(archivePath, partDir);
      await fs.rm(archivePath, { force: true });
      if (!extracted.ok) {
        await fs.rm(partDir, { recursive: true, force: true });
        return fail(extracted.error);
      }
      const baseName = path.basename(fileName).replace(/\.[^.]+$/, "");
      const analysis = await modPackage.analysePart(partDir, { fallbackName: baseName.replace(/[^A-Za-z0-9_.-]/g, "_") || "Mod" });
      if (!analysis.ok) {
        await fs.rm(partDir, { recursive: true, force: true });
        return fail(analysis.error);
      }
      job.nextPart += 1;
      job.parts.push({
        n,
        name: path.basename(fileName),
        dir: partDir,
        analysis,
        items: analysis.items.map((item) => ({ ...item, drop: false })),
        loose: analysis.loose.map((l) => ({ ...l, destination: "", drop: true })),
      });
      job.lastError = "";
      job.state = "review";
    } catch (err) {
      fail(`The archive could not be processed: ${err.message}`);
    }
  }

  // takes an archive that lies in the job's incoming folder, work goes on in the background
  function addPart(fileName) {
    if (!job || finished(job)) return { ok: false, code: "no-job", error: "There is no open install." };
    if (job.state === "unpacking" || job.state === "committing") return { ok: false, code: "busy", error: "The install is busy, wait a moment." };
    if (job.parts.length >= MAX_PARTS) return { ok: false, code: "too-many", error: `A mod can have at most ${MAX_PARTS} archives.` };
    job.state = "unpacking";
    job.lastError = "";
    working = processPart(incomingPath(fileName), fileName);
    return { ok: true, status: describe() };
  }

  // waits for the background work, used by tests and by cancel
  const idle = () => working;

  // applies the user's choices from the review page: a new destination, or dropping an item
  function update({ placements }) {
    if (!job || job.state !== "review") return { ok: false, code: "bad-state", error: "There is nothing to review." };
    for (const choice of Array.isArray(placements) ? placements : []) {
      const part = job.parts.find((p) => p.n === choice.part);
      const list = choice.loose ? part && part.loose : part && part.items;
      const target = list && list[choice.index];
      if (!target) return { ok: false, code: "bad-choice", error: "That item is not in the install." };
      if (typeof choice.destination === "string") {
        const typed = choice.destination.trim();
        // an edited destination is no longer a guess
        if (typed !== target.destination) target.guessed = false;
        target.destination = typed;
      }
      if (typeof choice.drop === "boolean") target.drop = choice.drop;
    }
    return { ok: true, status: describe() };
  }

  // takes one part out again, its unpacked files go
  async function removePart(n) {
    if (!job || job.state !== "review") return { ok: false, code: "bad-state", error: "There is nothing to review." };
    const at = job.parts.findIndex((p) => p.n === n);
    if (at === -1) return { ok: false, code: "bad-choice", error: "That archive is not in the install." };
    await fs.rm(job.parts[at].dir, { recursive: true, force: true });
    job.parts.splice(at, 1);
    if (job.parts.length === 0) job.state = "waiting";
    return { ok: true, status: describe() };
  }

  // moves the reviewed parts into the library as one version
  async function commit({ modId, name, version, remember = false }) {
    if (!job || job.state !== "review") return { ok: false, code: "bad-state", error: "There is nothing to install." };
    if (typeof modId !== "string" || !ID_RE.test(modId)) return { ok: false, code: "bad-id", error: "The mod id is not valid." };
    if (typeof version !== "string" || !ID_RE.test(version)) return { ok: false, code: "bad-id", error: "The version is not valid." };
    const displayName = typeof name === "string" && name.trim() ? name.trim().slice(0, 100) : modId;

    const versionDir = path.join(libraryRoot, modId, "versions", version);
    // case: that version is in the library already, a version is never overwritten
    if (await fs.lstat(versionDir).catch(() => null)) return { ok: false, code: "exists", error: `The library has ${modId} version ${version} already.` };

    const parts = job.parts.map((part) => ({
      dir: part.dir,
      rootRel: part.analysis.rootRel,
      items: [
        ...part.items.filter((i) => !i.drop).map((i) => ({ source: i.source, destination: i.destination })),
        // a loose file or folder is installed only when the user gave it a place
        ...part.loose.filter((l) => !l.drop && l.destination).map((l) => ({ source: l.source, destination: l.destination })),
      ],
    }));
    // case: nothing is left to install
    if (parts.every((p) => p.items.length === 0)) return { ok: false, code: "empty", error: "Nothing is chosen to be installed." };
    const plan = await modPackage.planCommit(parts);
    if (!plan.ok) return { ok: false, code: "bad-plan", error: plan.error };

    job.state = "committing";
    const isNew = !(await fs.lstat(path.join(libraryRoot, modId)).catch(() => null));
    const done = await modPackage.commitParts(plan, versionDir);
    if (!done.ok) {
      if (isNew) await fs.rm(path.join(libraryRoot, modId), { recursive: true, force: true });
      job.state = "review";
      return { ok: false, code: "failed", error: done.error };
    }
    // a new mod gets its name, an existing one keeps the name it has
    const metaFile = path.join(libraryRoot, modId, "mod.json");
    if (!(await fs.lstat(metaFile).catch(() => null))) await fs.writeFile(metaFile, JSON.stringify({ name: displayName, created: now() }, null, 2));
    // case: the user asked to keep the chosen destinations for this mod
    if (remember === true) await rememberDestinations(modId, job.parts);
    job.state = "done";
    job.result = `${displayName} version ${version} is in the library.`;
    await fs.rm(jobDir(), { recursive: true, force: true });
    return { ok: true, modId, version, status: describe() };
  }

  // the key of an item in the remembered map, an archive's own files have no source name
  const destinationKey = (source) => source || ".";

  // stores the destinations of the installed items next to the mod, a later install of the mod starts with them
  async function rememberDestinations(modId, parts) {
    const file = path.join(libraryRoot, modId, "destinations.json");
    const map = {};
    for (const part of parts) {
      for (const item of part.items) if (!item.drop) map[destinationKey(item.source)] = item.destination;
      for (const l of part.loose) if (!l.drop && l.destination) map[destinationKey(l.source)] = l.destination;
    }
    await fs.writeFile(file, JSON.stringify({ destinations: map }, null, 2));
  }

  // the destinations remembered for a mod, an empty map when there are none
  async function destinationsOf(modId) {
    if (typeof modId !== "string" || !ID_RE.test(modId)) return { ok: false, code: "bad-id", error: "The mod id is not valid." };
    try {
      const data = JSON.parse(await fs.readFile(path.join(libraryRoot, modId, "destinations.json"), "utf8"));
      const map = data && typeof data.destinations === "object" && data.destinations ? data.destinations : {};
      // only plain text values are handed on
      return { ok: true, destinations: Object.fromEntries(Object.entries(map).filter(([, v]) => typeof v === "string")) };
    } catch {
      return { ok: true, destinations: {} };
    }
  }

  // stops the job and removes everything it staged
  async function cancel() {
    if (!job || finished(job)) return { ok: false, code: "no-job", error: "There is no open install." };
    await working.catch(() => {});
    job.state = "cancelled";
    await fs.rm(jobDir(), { recursive: true, force: true });
    return { ok: true, status: describe() };
  }

  // removes staging left over from before a crash, run once when the agent starts
  async function recover() {
    await fs.rm(stagingRoot, { recursive: true, force: true });
  }

  return { start, incomingPath, checkSpace, addPart, update, removePart, commit, destinationsOf, cancel, recover, status: describe, idle };
}

module.exports = { STAGING_DIR_NAME, DEFAULT_RESERVE_BYTES, MAX_PARTS, diskCheck, formatBytes, createInstallManager };
