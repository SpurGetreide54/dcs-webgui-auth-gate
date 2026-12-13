// the gate's routes for the mod library and for the mods of each server
// the agent holds the files, the gate decides who may switch which mod
// see docs/Why.md#why-does-the-agent-keep-mods-in-one-library-and-link-them-into-servers

const express = require("express");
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

// the form value `server` as a list of numbers, whether one or many were sent
function serverIdsFrom(body) {
  const raw = body && body.server !== undefined ? [].concat(body.server) : [];
  return raw.map((v) => Number(v)).filter((n) => Number.isInteger(n));
}

// registers every mod route on the app, after login is required
// requireServerAccess is the gate's own per-server permission check
function register(app, { requireServerAccess }) {
  // section: the library, for accounts with the library permission

  const libraryGuard = auth.requireModLibraryManager;

  app.get("/admin/mods", libraryGuard, asyncHandler(async (req, res) => {
    const result = await modsClient.listLibrary();
    res.send(
      modViews.modLibraryPage({
        admin: req.admin,
        library: result.ok ? result.data : null,
        problem: result.ok ? null : result.error,
        servers: serversDb.getAllServers(),
        assignments: modsDb.getAssignmentsByMod(),
        ...flash.readFlash(req, res),
      })
    );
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
    res.redirect("/admin/mods");
  }));

  // deletes one version, or with no version the whole mod
  async function deleteFromLibrary(req, res, version) {
    const modId = req.params.modId;
    if (!isId(modId) || (version !== undefined && !isId(version))) return res.status(400).send("Invalid id.");
    const result = await modsClient.deleteFromLibrary(modId, version);
    if (!result.ok) {
      flash.setFlash(res, { error: result.error });
      return res.redirect("/admin/mods");
    }
    // case: the mod is gone from the library, its assignments go too
    const after = await modsClient.listLibrary();
    if (after.ok && !after.data.mods.some((m) => m.id === modId)) modsDb.removeMod(modId);
    console.log(`mods: ${req.admin.username} deleted ${modId}${version ? ` version ${version}` : ""}`);
    flash.setFlash(res, { notice: version ? `Version ${version} deleted.` : "Mod deleted." });
    res.redirect("/admin/mods");
  }

  app.post("/admin/mods/:modId/versions/:version/delete", libraryGuard, asyncHandler(async (req, res) => {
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
    if (!problem) {
      const assigned = modsDb.getAssignedModIds(req.dcsServer.id);
      const onVersion = new Map(state.data.enabled.map((e) => [e.modId, e.version]));
      const shown = new Set([...assigned, ...onVersion.keys()]);
      for (const modId of [...shown].sort()) {
        const mod = library.data.mods.find((m) => m.id === modId);
        if (!mod) missing.push(modId);
        else mods.push({ id: mod.id, name: mod.name, versions: mod.versions, on: onVersion.get(modId) || null });
      }
      handInstalled = state.data.handInstalled.map((h) => ({ ...h, suggestedId: idFromFolderName(h.name) }));
    }
    const canRestart = serversDb.hasPermission(req.admin.id, req.dcsServer.id, "restart");
    // the state line is only worth an agent call for someone who may restart
    const serverState = canRestart ? (await serverStatus.fetchServerStatuses([req.dcsServer]))[req.dcsServer.slug] : null;
    res.send(
      modViews.serverModsPage({
        admin: req.admin,
        server: req.dcsServer,
        mods,
        missing,
        handInstalled,
        canRestart,
        serverState,
        problem,
        ...flash.readFlash(req, res),
      })
    );
  }));

  // true when the library admins assigned this mod to the server
  const isAssigned = (req, modId) => modsDb.getAssignedModIds(req.dcsServer.id).includes(modId);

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

  // moves a hand-installed folder into the library and assigns it to this server
  app.post("/s/:slug/mods/adopt", serverGuard, form, asyncHandler(async (req, res) => {
    const { rel, mod_id: modId } = req.body || {};
    if (typeof rel !== "string" || (modId !== undefined && modId !== "" && !isId(modId))) {
      flash.setFlash(res, { error: "The folder or the name is not valid." });
      return res.redirect(modsUrl(req));
    }
    const result = await modsClient.adopt(req.dcsServer.instance_name, rel, modId, req.admin.username);
    if (result.ok) {
      modsDb.setAssigned(req.dcsServer.id, result.data.modId, true);
      flash.setFlash(res, { notice: `${rel} is in the library as ${result.data.modId} and still on for this server.` });
    } else {
      flash.setFlash(res, { error: result.error });
    }
    res.redirect(modsUrl(req));
  }));
}

module.exports = { register };
