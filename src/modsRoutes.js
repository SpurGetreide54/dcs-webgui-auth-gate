// the gate's routes for the mod library and for the mods of each server
// the agent holds the files, the gate decides who may switch which mod
// see docs/Why.md#why-does-the-agent-keep-mods-in-one-library-and-link-them-into-servers

const express = require("express");
const { Readable } = require("node:stream");
const { pipeline } = require("node:stream/promises");
const auth = require("./auth");
const flash = require("./flash");
const serversDb = require("./servers");
const modsDb = require("./modsDb");
const modsClient = require("./modsClient");
const modViews = require("./modViews");
const serverStatus = require("./serverStatus");
const { ID_RE, idFromFolderName } = require("./modEngine");
const { asyncHandler } = require("./common");

const form = express.urlencoded({ extended: false });

// true for an id that could be a library mod or version
function isId(value) {
  return typeof value === "string" && ID_RE.test(value);
}

// how many folders a list of staged moves holds
function folderCount(moves) {
  return moves.reduce((total, move) => total + move.rels.length, 0);
}

// the form value `server` as a list of numbers, whether one or many were sent
function serverIdsFrom(body) {
  const raw = body && body.server !== undefined ? [].concat(body.server) : [];
  return raw.map((v) => Number(v)).filter((n) => Number.isInteger(n));
}

// registers every mod route on the app, after login is required
// requireServerAccess is the gate's own per-server permission check
function register(app, { requireServerAccess }) {
  // section: downloading a version, shared by the library page and a server page

  // streams one version from the agent to the browser, or sends the user back with a flash line
  // see docs/Why.md#why-can-the-agent-turn-mod-downloads-off
  async function relayDownload(req, res, { modId, version, backUrl }) {
    if (!isId(modId) || !isId(version)) return res.status(400).send("Invalid id.");
    const opened = await modsClient.openDownload(modId, version, req.admin.username);
    // case: the agent refused or could not be reached, nothing was sent yet
    if (!opened.ok) {
      flash.setFlash(res, { error: opened.error });
      return res.redirect(backUrl);
    }
    console.log(`mods: ${req.admin.username} started a download of ${modId} version ${version}`);
    const disposition = opened.res.headers.get("content-disposition");
    res.set("Content-Type", opened.res.headers.get("content-type") || "application/zip");
    if (disposition) res.set("Content-Disposition", disposition);
    // a failure after the first byte resets the connection, the browser never sees a clean but cut zip
    await pipeline(Readable.fromWeb(opened.res.body), res).catch((err) => res.destroy(err));
  }

  // section: the library, for accounts with the library permission

  const libraryGuard = auth.requireModLibraryManager;

  app.get("/admin/mods/:modId/versions/:version/download", libraryGuard, asyncHandler(async (req, res) => {
    await relayDownload(req, res, { modId: req.params.modId, version: req.params.version, backUrl: "/admin/mods" });
  }));

  // the library page with one mod in edit mode, kept in the address so only one can be open
  const editUrl = (modId) => `/admin/mods?edit=${encodeURIComponent(modId)}`;

  app.get("/admin/mods", libraryGuard, asyncHandler(async (req, res) => {
    const result = await modsClient.listLibrary();
    // case: the edit value is a mod in the library, anything else shows the read view
    const wanted = typeof req.query.edit === "string" && isId(req.query.edit) ? req.query.edit : null;
    const editId = wanted && result.ok && result.data.mods.some((m) => m.id === wanted) ? wanted : null;
    res.send(
      modViews.modLibraryPage({
        admin: req.admin,
        library: result.ok ? result.data : null,
        editId,
        downloads: result.ok && result.data.downloadsEnabled === true,
        problem: result.ok ? null : result.error,
        servers: serversDb.getAllServers(),
        assignments: modsDb.getAssignmentsByMod(),
        ...flash.readFlash(req, res),
      })
    );
  }));

  // section: installing a mod from archives, for accounts with the library permission
  // see docs/Why.md#why-does-the-gate-relay-an-upload-in-pieces-and-keep-nothing

  const INSTALL_URL = "/admin/mods/install";
  // the largest piece the gate takes in one request, the proxy in front limits a request
  const PIECE_LIMIT = "16mb";

  // sends the user back to the install page, with a flash line for a failed agent call
  function backToInstall(res, result, notice) {
    if (!result.ok) flash.setFlash(res, { error: result.error });
    else if (notice) flash.setFlash(res, { notice });
    res.redirect(INSTALL_URL);
  }

  app.get(INSTALL_URL, libraryGuard, asyncHandler(async (req, res) => {
    const [install, link, library] = await Promise.all([modsClient.installStatus(), modsClient.linkStatus(), modsClient.listLibrary()]);
    const typed = typeof req.query.link === "string" ? req.query.link.slice(0, 2000) : "";
    const first = install.ok && install.data.parts && install.data.parts[0];
    // one mod folder in all the archives names the mod, else the first folder or the archive name
    const found = install.ok && install.data.parts ? install.data.parts.flatMap((p) => p.items.flatMap((i) => i.contains || [])).filter((c) => c.kind === "mod") : [];
    const base = found.length === 1 ? found[0].name : first ? (first.items[0] && first.items[0].kind !== "structure" && first.items[0].source) || first.name.replace(/\.[^.]+$/, "") : "";
    const suggested = idFromFolderName(base);
    // destinations kept from an earlier install of the mod with this id
    const remembered = suggested && isId(suggested) ? await modsClient.rememberedDestinations(suggested) : null;
    res.send(
      modViews.installPage({
        admin: req.admin,
        install: install.ok ? install.data : null,
        remembered: remembered && remembered.ok ? remembered.data.destinations : {},
        link: link.ok ? { ...link.data, link: typed } : { state: "idle", link: typed },
        library: library.ok ? library.data : null,
        suggested,
        problem: install.ok ? null : install.error,
        ...flash.readFlash(req, res),
      })
    );
  }));

  app.post(`${INSTALL_URL}/start`, libraryGuard, asyncHandler(async (req, res) => {
    backToInstall(res, await modsClient.installStart(req.admin.username));
  }));

  // relays one piece of an upload to the agent, nothing is kept on the gate
  // a browser sends a sliced file with no content type, so the body is read whatever the type
  app.put(`${INSTALL_URL}/upload`, libraryGuard, express.raw({ type: () => true, limit: PIECE_LIMIT }), asyncHandler(async (req, res) => {
    const name = req.query.name;
    const offset = Number(req.query.offset);
    const total = Number(req.query.total);
    if (typeof name !== "string" || !Number.isInteger(offset) || offset < 0 || !Number.isInteger(total) || total <= 0) {
      return res.status(400).json({ error: "The upload request is not valid.", code: "bad-range" });
    }
    const bytes = Buffer.isBuffer(req.body) ? req.body : Buffer.alloc(0);
    // case: an empty piece would read as "the agent still has 0 bytes" and be sent again for ever
    if (bytes.length === 0) return res.status(400).json({ error: "The upload piece was empty.", code: "empty-piece" });
    const answer = await modsClient.uploadPiece({ name, offset, total, bytes });
    res.status(answer.status).json(answer.body);
  }));

  // takes an uploaded archive into the install job
  app.post(`${INSTALL_URL}/part`, libraryGuard, form, asyncHandler(async (req, res) => {
    const fileName = req.body && req.body.fileName;
    // case: no name, nothing to take in
    if (typeof fileName !== "string") return backToInstall(res, { ok: false, error: "No archive was named." });
    backToInstall(res, await modsClient.installAddPart(fileName));
  }));

  // starts a download from a link, the link stays in the address so a password question can show it again
  app.post(`${INSTALL_URL}/link`, libraryGuard, form, asyncHandler(async (req, res) => {
    const { link, user, password, file } = req.body || {};
    const result = await modsClient.linkStart({ link, user: user || undefined, password: password || undefined, file: file || undefined });
    if (!result.ok) flash.setFlash(res, { error: result.error });
    res.redirect(`${INSTALL_URL}${typeof link === "string" ? `?link=${encodeURIComponent(link.slice(0, 2000))}` : ""}`);
  }));

  app.post(`${INSTALL_URL}/link/cancel`, libraryGuard, asyncHandler(async (req, res) => {
    backToInstall(res, await modsClient.linkCancel());
  }));

  app.post(`${INSTALL_URL}/remove-part`, libraryGuard, form, asyncHandler(async (req, res) => {
    backToInstall(res, await modsClient.installRemovePart(Number(req.body && req.body.n)));
  }));

  app.post(`${INSTALL_URL}/cancel`, libraryGuard, asyncHandler(async (req, res) => {
    await modsClient.linkCancel();
    backToInstall(res, await modsClient.installCancel(), "The install was cancelled.");
  }));

  // saves the review choices, and with the install button also puts the mod into the library
  app.post(`${INSTALL_URL}/review`, libraryGuard, form, asyncHandler(async (req, res) => {
    const body = req.body || {};
    const status = await modsClient.installStatus();
    if (!status.ok) return backToInstall(res, status);
    const placements = [];
    for (const part of status.data.parts || []) {
      for (const item of part.items) placements.push({ part: part.n, index: item.index, destination: String(body[`dest-${part.n}-${item.index}`] ?? item.destination), drop: !body[`keep-${part.n}-${item.index}`] });
      for (const loose of part.loose) {
        const destination = String(body[`loose-${part.n}-${loose.index}`] ?? "").trim();
        placements.push({ part: part.n, index: loose.index, loose: true, destination, drop: destination === "" });
      }
    }
    const saved = await modsClient.installUpdate(placements);
    if (!saved.ok || body.action !== "install") return backToInstall(res, saved, "The choices are saved.");
    const modId = typeof body.mod_id === "string" ? body.mod_id.trim() : "";
    const version = typeof body.version === "string" ? body.version.trim() : "";
    // case: an id or a version the library does not take
    if (!isId(modId) || !isId(version)) return backToInstall(res, { ok: false, error: "The mod id and the version may hold letters, digits, dot, dash and underscore, and start with a letter or digit." });
    const done = await modsClient.installCommit({ modId, name: typeof body.name === "string" ? body.name : "", version, remember: body.remember === "1", requestedBy: req.admin.username });
    if (!done.ok) return backToInstall(res, done);
    console.log(`mods: ${req.admin.username} installed ${modId} version ${version}`);
    flash.setFlash(res, { notice: `${modId} version ${version} is in the library. Assign it to servers below.` });
    res.redirect("/admin/mods");
  }));

  // sets the display name of a mod, the id stays
  app.post("/admin/mods/:modId/rename", libraryGuard, form, asyncHandler(async (req, res) => {
    const modId = req.params.modId;
    if (!isId(modId)) return res.status(400).send("Invalid mod id.");
    const result = await modsClient.renameMod(modId, (req.body || {}).name, req.admin.username);
    if (result.ok) {
      console.log(`mods: ${req.admin.username} renamed ${modId}`);
      flash.setFlash(res, { notice: `${modId} is now called ${result.data.name}.` });
    } else {
      flash.setFlash(res, { error: result.error });
    }
    res.redirect(editUrl(modId));
  }));

  // moves a mod's own folder to another place inside one version
  app.post("/admin/mods/:modId/versions/:version/folder", libraryGuard, form, asyncHandler(async (req, res) => {
    const { modId, version } = req.params;
    if (!isId(modId) || !isId(version)) return res.status(400).send("Invalid id.");
    const { from, to } = req.body || {};
    if (typeof from !== "string" || typeof to !== "string") {
      flash.setFlash(res, { error: "The folder and its new place are needed." });
      return res.redirect(editUrl(modId));
    }
    const result = await modsClient.moveFolder(modId, version, from, to.trim(), req.admin.username);
    if (result.ok) {
      console.log(`mods: ${req.admin.username} moved ${modId} version ${version} folder ${from} to ${to.trim()}`);
      flash.setFlash(res, { notice: `${from} is at ${to.trim()} now in ${modId} version ${version}.` });
    } else {
      flash.setFlash(res, { error: result.error });
    }
    res.redirect(editUrl(modId));
  }));

  // folds one version of a mod into a version of another, the server assignments follow
  // see docs/Why.md#why-does-a-merge-need-the-server-stopped
  app.post("/admin/mods/:modId/merge", libraryGuard, form, asyncHandler(async (req, res) => {
    const sourceId = req.params.modId;
    if (!isId(sourceId)) return res.status(400).send("Invalid mod id.");
    const { version, target } = req.body || {};
    // the target arrives as "<mod id>|<version>"
    const [targetId, targetVersion] = typeof target === "string" ? target.split("|") : [];
    if (!isId(version) || !isId(targetId) || !isId(targetVersion)) {
      flash.setFlash(res, { error: "Pick a version and the mod to merge it into." });
      return res.redirect(editUrl(sourceId));
    }
    const result = await modsClient.mergeMods(sourceId, version, targetId, targetVersion, req.admin.username);
    if (result.ok) {
      // case: the source mod is gone, the servers that could use it use the target now
      if (result.data.sourceRemoved) modsDb.moveAssignments(sourceId, targetId);
      console.log(`mods: ${req.admin.username} merged ${sourceId} version ${version} into ${targetId} version ${targetVersion}`);
      flash.setFlash(res, { notice: `${sourceId} version ${version} is part of ${targetId} version ${targetVersion} now.${result.data.sourceRemoved ? ` ${sourceId} is gone from the library.` : ""}` });
      // case: a merge ends the edit, the source may be gone
      return res.redirect("/admin/mods");
    }
    // case: a refused merge stays in edit mode, the form is still there to change
    flash.setFlash(res, { error: result.error });
    res.redirect(editUrl(sourceId));
  }));

  // saves which servers may use a mod, switching it off where it loses access
  app.post("/admin/mods/:modId/assign", libraryGuard, form, asyncHandler(async (req, res) => {
    const modId = req.params.modId;
    if (!isId(modId)) return res.status(400).send("Invalid mod id.");
    const library = await modsClient.listLibrary();
    if (!library.ok) {
      flash.setFlash(res, { error: library.error });
      return res.redirect("/admin/mods");
    }
    const mod = library.data.mods.find((m) => m.id === modId);
    // case: no such mod in the library
    if (!mod) {
      flash.setFlash(res, { error: "That mod is not in the library." });
      return res.redirect("/admin/mods");
    }
    const servers = serversDb.getAllServers();
    const wanted = new Set(serverIdsFrom(req.body).filter((id) => servers.some((s) => s.id === id)));
    const current = modsDb.getAssignmentsByMod().get(modId) || new Set();
    const problems = [];
    for (const server of servers) {
      const isOn = mod.versions.some((v) => v.enabledOn.includes(server.instance_name));
      // case: the server loses the mod, it goes off first
      if (!wanted.has(server.id) && (current.has(server.id) || isOn)) {
        if (isOn) {
          const off = await modsClient.disable(server.instance_name, modId, req.admin.username);
          if (!off.ok) {
            problems.push(`${server.name}: ${off.error}`);
            continue;
          }
        }
        modsDb.setAssigned(server.id, modId, false);
      // case: the server gains the mod, or keeps it
      } else if (wanted.has(server.id)) {
        modsDb.setAssigned(server.id, modId, true);
      }
    }
    console.log(`mods: ${req.admin.username} saved the servers of ${modId}`);
    if (problems.length) flash.setFlash(res, { error: `Some servers were left as they were. ${problems.join(" ")}` });
    else flash.setFlash(res, { notice: "Servers saved." });
    res.redirect(editUrl(modId));
  }));

  // deletes one version, or with no version the whole mod
  async function deleteFromLibrary(req, res, version) {
    const modId = req.params.modId;
    if (!isId(modId) || (version !== undefined && !isId(version))) return res.status(400).send("Invalid id.");
    // a version deleted from the edit view stays in the edit view while the mod exists
    const fromEdit = version !== undefined && (req.body || {}).edit === "1";
    const result = await modsClient.deleteFromLibrary(modId, version);
    if (!result.ok) {
      flash.setFlash(res, { error: result.error });
      return res.redirect(fromEdit ? editUrl(modId) : "/admin/mods");
    }
    // case: the mod is gone from the library, its assignments go too
    const after = await modsClient.listLibrary();
    const gone = after.ok && !after.data.mods.some((m) => m.id === modId);
    if (gone) modsDb.removeMod(modId);
    console.log(`mods: ${req.admin.username} deleted ${modId}${version ? ` version ${version}` : ""}`);
    flash.setFlash(res, { notice: version ? `Version ${version} deleted.` : "Mod deleted." });
    res.redirect(fromEdit && !gone ? editUrl(modId) : "/admin/mods");
  }

  app.post("/admin/mods/:modId/versions/:version/delete", libraryGuard, form, asyncHandler(async (req, res) => {
    await deleteFromLibrary(req, res, req.params.version);
  }));

  app.post("/admin/mods/:modId/delete", libraryGuard, asyncHandler(async (req, res) => {
    await deleteFromLibrary(req, res, undefined);
  }));

  // section: one server's mods, for accounts with the mods permission on it

  const serverGuard = requireServerAccess({ permission: "mods" });
  const modsUrl = (req) => `/s/${encodeURIComponent(req.params.slug)}/mods`;

  app.get("/s/:slug/mods", serverGuard, asyncHandler(async (req, res) => {
    const instance = req.dcsServer.instance_name;
    const [library, state] = await Promise.all([modsClient.listLibrary(), modsClient.serverState(instance)]);
    const problem = !library.ok ? library.error : !state.ok ? state.error : null;
    let mods = [];
    let missing = [];
    let handInstalled = [];
    let pending = [];
    if (!problem) {
      const assigned = modsDb.getAssignedModIds(req.dcsServer.id);
      const onVersion = new Map(state.data.enabled.map((e) => [e.modId, e.version]));
      pending = state.data.pending || [];
      // a folder that waits for a restart is assigned but not in the library yet
      const waitingIds = new Set(pending.map((p) => p.modId));
      const shown = new Set([...assigned, ...onVersion.keys()]);
      for (const modId of [...shown].sort()) {
        if (waitingIds.has(modId)) continue;
        const mod = library.data.mods.find((m) => m.id === modId);
        if (!mod) missing.push(modId);
        else mods.push({ id: mod.id, name: mod.name, versions: mod.versions, on: onVersion.get(modId) || null });
      }
      handInstalled = state.data.handInstalled.map((h) => ({ ...h, suggestedId: idFromFolderName(h.name) }));
    }
    const canRestart = serversDb.hasPermission(req.admin.id, req.dcsServer.id, "restart");
    // the state also tells whether a change came after the server started
    const serverState = (await serverStatus.fetchServerStatuses([req.dcsServer]))[req.dcsServer.slug];
    // case: a mod change newer than the running process, the change is not loaded yet
    const restartNeeded = !problem && typeof serverState.startedAt === "number" && typeof state.data.changedAt === "number" && state.data.changedAt > serverState.startedAt;
    res.send(
      modViews.serverModsPage({
        admin: req.admin,
        server: req.dcsServer,
        mods,
        missing,
        handInstalled,
        pending,
        downloads: !problem && library.data.downloadsEnabled === true,
        canRestart,
        restartNeeded,
        serverState: canRestart ? serverState : null,
        problem,
        ...flash.readFlash(req, res),
      })
    );
  }));

  // true when the library admins assigned this mod to the server
  const isAssigned = (req, modId) => modsDb.getAssignedModIds(req.dcsServer.id).includes(modId);

  // a server page may download only what is assigned to that server
  app.get("/s/:slug/mods/:modId/download", serverGuard, asyncHandler(async (req, res) => {
    const modId = req.params.modId;
    if (!isId(modId)) return res.status(400).send("Invalid id.");
    // case: the mod is not assigned here
    if (!isAssigned(req, modId)) {
      flash.setFlash(res, { error: "That mod is not assigned to this server." });
      return res.redirect(modsUrl(req));
    }
    await relayDownload(req, res, { modId, version: typeof req.query.version === "string" ? req.query.version : "", backUrl: modsUrl(req) });
  }));

  app.post("/s/:slug/mods/enable", serverGuard, form, asyncHandler(async (req, res) => {
    const { mod_id: modId, version } = req.body || {};
    // case: a bad id, or a mod this server does not have
    if (!isId(modId) || !isId(version) || !isAssigned(req, modId)) {
      flash.setFlash(res, { error: "That mod is not assigned to this server." });
      return res.redirect(modsUrl(req));
    }
    const result = await modsClient.enable(req.dcsServer.instance_name, modId, version, req.admin.username);
    if (result.ok) flash.setFlash(res, { notice: `${modId} is on, version ${version}. It reaches the running server after a restart.` });
    else flash.setFlash(res, { error: result.error });
    res.redirect(modsUrl(req));
  }));

  app.post("/s/:slug/mods/disable", serverGuard, form, asyncHandler(async (req, res) => {
    const { mod_id: modId } = req.body || {};
    if (!isId(modId)) {
      flash.setFlash(res, { error: "That is not a valid mod." });
      return res.redirect(modsUrl(req));
    }
    const result = await modsClient.disable(req.dcsServer.instance_name, modId, req.admin.username);
    if (result.ok) flash.setFlash(res, { notice: `${modId} is off. It leaves the running server after a restart.` });
    else flash.setFlash(res, { error: result.error });
    res.redirect(modsUrl(req));
  }));

  // switches the mod off when it is on, then takes it off this server's list
  app.post("/s/:slug/mods/remove", serverGuard, form, asyncHandler(async (req, res) => {
    const { mod_id: modId } = req.body || {};
    if (!isId(modId)) {
      flash.setFlash(res, { error: "That is not a valid mod." });
      return res.redirect(modsUrl(req));
    }
    const result = await modsClient.disable(req.dcsServer.instance_name, modId, req.admin.username);
    // case: it was not on, which is fine here, any other failure keeps the mod assigned
    if (!result.ok && result.code !== "not-on") {
      flash.setFlash(res, { error: result.error });
      return res.redirect(modsUrl(req));
    }
    modsDb.setAssigned(req.dcsServer.id, modId, false);
    flash.setFlash(res, { notice: `${modId} was switched off and removed from this server. It is still in the library, a library admin can assign it again.` });
    res.redirect(modsUrl(req));
  }));

  // moves one or several hand-installed folders into the library as one mod and assigns it to this server
  app.post("/s/:slug/mods/adopt", serverGuard, form, asyncHandler(async (req, res) => {
    const { rel, mod_id: modId } = req.body || {};
    // one folder arrives as text, several ticked ones as a list
    const rels = rel === undefined ? [] : [].concat(rel);
    if (rels.length === 0 || !rels.every((r) => typeof r === "string") || (modId !== undefined && modId !== "" && !isId(modId))) {
      flash.setFlash(res, { error: "The folder or the name is not valid." });
      return res.redirect(modsUrl(req));
    }
    const named = rels.join(", ");
    const result = await modsClient.adopt(req.dcsServer.instance_name, rels, modId, req.admin.username);
    // case: the server holds the folder, it moves at the next restart
    if (result.ok && result.data.staged) {
      modsDb.setAssigned(req.dcsServer.id, result.data.modId, true);
      flash.setFlash(res, { notice: `${named} is in use by the running server. It moves into the library as ${result.data.modId} at the next restart, or press Try now when the server is stopped.` });
    // case: the folder moved
    } else if (result.ok) {
      modsDb.setAssigned(req.dcsServer.id, result.data.modId, true);
      flash.setFlash(res, { notice: `${named} is in the library as ${result.data.modId} and still on for this server.` });
    } else {
      flash.setFlash(res, { error: result.error });
    }
    res.redirect(modsUrl(req));
  }));

  // runs the moves that wait for a restart, for a server that was stopped by hand
  app.post("/s/:slug/mods/pending/apply", serverGuard, asyncHandler(async (req, res) => {
    const result = await modsClient.applyPending(req.dcsServer.instance_name, req.admin.username);
    // case: the agent could not run them
    if (!result.ok) flash.setFlash(res, { error: result.error });
    // case: some moved, some may still wait
    else if (result.data.done.length) {
      const left = folderCount(result.data.waiting);
      flash.setFlash(res, { notice: `${folderCount(result.data.done)} folder(s) moved into the library.${left ? ` ${left} still wait.` : ""}` });
    // case: nothing moved, the server still holds the folders
    } else if (result.data.waiting.length) {
      flash.setFlash(res, { error: "Nothing moved. The server still holds the folders, stop it first." });
    // case: nothing was waiting
    } else {
      flash.setFlash(res, { notice: "Nothing was waiting." });
    }
    res.redirect(modsUrl(req));
  }));

  // takes one waiting move off the list, the folder stays where it is
  app.post("/s/:slug/mods/pending/cancel", serverGuard, form, asyncHandler(async (req, res) => {
    const { rel } = req.body || {};
    if (typeof rel !== "string") {
      flash.setFlash(res, { error: "The folder is not valid." });
      return res.redirect(modsUrl(req));
    }
    const result = await modsClient.cancelPending(req.dcsServer.instance_name, rel, req.admin.username);
    if (result.ok) {
      // the assignment made at staging goes, unless a library mod of that name exists by now
      const library = await modsClient.listLibrary();
      if (library.ok && !library.data.mods.some((m) => m.id === result.data.modId)) modsDb.setAssigned(req.dcsServer.id, result.data.modId, false);
      flash.setFlash(res, { notice: `${rel} no longer waits for a restart. The folder stays as it is.` });
    } else {
      flash.setFlash(res, { error: result.error });
    }
    res.redirect(modsUrl(req));
  }));
}

module.exports = { register };
