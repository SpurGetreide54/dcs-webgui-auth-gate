// express and its middleware, node built-ins, and every src/ module
// this app wires together
const express = require("express");
const cookieParser = require("cookie-parser");
const multer = require("multer");
const path = require("node:path");
const fs = require("node:fs/promises");
const fsSync = require("node:fs");
const { pipeline } = require("node:stream/promises");
const { Readable } = require("node:stream");
const tar = require("tar");
const db = require("./db");
const auth = require("./auth");
const serversDb = require("./servers");
const invitesDb = require("./invites");
const views = require("./views");
const controlTokens = require("./controlTokens");
const serverProxy = require("./serverProxy");
const agentClient = require("./agentClient");
const updateCheck = require("./updateCheck");
const diagnostics = require("./diagnostics");
const keyRotation = require("./keyRotation");
const settings = require("./settings");
const appLog = require("./appLog");
const flash = require("./flash");
const restart = require("./restart");
const serverStatus = require("./serverStatus");
const modsRoutes = require("./modsRoutes");
const stateDir = require("./stateDir");
const { INSTANCE_NAME_RE, RESERVED_INSTANCE_NAME, isReservedInstanceName, asyncHandler, errorHandler, logFatalAndExit } = require("./common");
const { COOKIE_SECURE } = flash;

appLog.installConsoleCapture();

// each old per-path var still works, but AUTH_GATE_STATE_DIR replaces
// all four, see docs/Why.md#why-does-auth_gate_state_dir-not-replace-the-older-vars
if (stateDir.deprecatedVarsSet.length > 0) {
  console.warn(
    `Deprecated env var(s) still set: ${stateDir.deprecatedVarsSet.join(", ")}. ` +
      "They still work, but will be removed in a future version. Use AUTH_GATE_STATE_DIR instead."
  );
}

const PORT = Number(process.env.PORT || 3000);
const MAX_MISSION_BYTES = Number(process.env.MAX_MISSION_BYTES || 200 * 1024 * 1024);

const app = express();
// drop the x-powered-by header, no need to advertise the framework
app.disable("x-powered-by");
// trust exactly one hop (nginx), not the whole chain
// see docs/Why.md#why-does-the-app-trust-exactly-one-proxy-hop
app.set("trust proxy", 1);
app.use(cookieParser());
// a short cache lifetime kills the icon placeholder flash on reload
// see docs/Why.md#why-do-static-assets-get-a-1-day-cache-lifetime
app.use("/assets", express.static(path.join(__dirname, "..", "public"), { maxAge: "1d" }));
// answers the browser's own /favicon.ico fallback request, so a page
// with no <link rel="icon"> of its own (the real dcs webgui) doesn't 404
app.get("/favicon.ico", (req, res) => res.sendFile(path.join(__dirname, "..", "public", "logo.png")));

// how many admin accounts exist, used to gate /setup
function adminCount() {
  return db.prepare("SELECT COUNT(*) AS n FROM admins").get().n;
}

// set the session cookie with this app's own fixed options
function setSessionCookie(res, token) {
  res.cookie(auth.SESSION_COOKIE, token, {
    httpOnly: true,
    secure: COOKIE_SECURE,
    sameSite: "lax",
    maxAge: auth.SESSION_TTL_SECONDS * 1000,
  });
}

// true only if every named body field is a plain string, not an
// array or missing, since a repeated form field key parses to an
// array under express.urlencoded, which would throw downstream
function allStrings(body, names) {
  return names.every((name) => typeof body[name] === "string");
}

// section: /setup, only reachable while no admin accounts exist yet

app.get("/setup", (req, res) => {
  if (adminCount() > 0) return res.status(404).send("Not found.");
  res.send(views.setupPage(flash.readFlash(req, res)));
});

app.post("/setup", express.urlencoded({ extended: false }), (req, res) => {
  if (adminCount() > 0) return res.status(404).send("Not found.");
  const { username, password } = req.body;
  if (!allStrings(req.body, ["username", "password"]) || !username) {
    flash.setFlash(res, { error: "Username is required." });
    return res.redirect("/setup");
  }
  const passwordError = auth.validateNewPassword(password);
  if (passwordError) {
    flash.setFlash(res, { error: passwordError });
    return res.redirect("/setup");
  }
  const info = db
    .prepare("INSERT INTO admins (username, password_hash, can_manage_accounts) VALUES (?, ?, 1)")
    .run(username, auth.hashPassword(password));
  serversDb.grantAllServers(info.lastInsertRowid, {
    canUploadMissions: true,
    canViewMissions: true,
    canDownloadMissions: true,
    canDeleteMissions: true,
  });
  const token = auth.createSession(info.lastInsertRowid);
  setSessionCookie(res, token);
  res.redirect("/");
});

// section: /login, /logout

app.get("/login", (req, res) => {
  if (adminCount() === 0) return res.redirect("/setup");
  res.send(views.loginPage(flash.readFlash(req, res)));
});

app.post("/login", express.urlencoded({ extended: false }), asyncHandler(async (req, res) => {
  const { username, password } = req.body || {};
  if (!allStrings(req.body || {}, ["username", "password"]) || !username || !password) {
    flash.setFlash(res, { error: "Username and password required." });
    return res.redirect("/login");
  }
  if (auth.isRateLimited(req, username) || auth.isIpRateLimited(req)) {
    flash.setFlash(res, { error: "Too many attempts. Try again later." });
    return res.redirect("/login");
  }
  auth.pruneOldLoginAttempts();
  auth.pruneExpiredSessions();
  auth.recordLoginAttempt(req, username);
  auth.recordIpLoginAttempt(req);

  const admin = db.prepare("SELECT * FROM admins WHERE username = ?").get(username);
  // always run one real bcrypt compare, known username or not
  // see docs/Why.md#why-is-verifypassword-async-but-hashpassword-isnt
  const passwordOk = await auth.verifyPassword(password, admin ? admin.password_hash : auth.DUMMY_PASSWORD_HASH);
  if (!admin || !passwordOk) {
    flash.setFlash(res, { error: "Invalid username or password." });
    return res.redirect("/login");
  }
  auth.clearLoginAttempts(req, username);
  const token = auth.createSession(admin.id);
  setSessionCookie(res, token);
  res.redirect("/");
}));

app.post("/logout", express.urlencoded({ extended: false }), (req, res) => {
  auth.destroySession(req.cookies[auth.SESSION_COOKIE]);
  res.clearCookie(auth.SESSION_COOKIE);
  res.redirect("/login");
});

// section: /invite/:token, redeeming an account-creation invite
// unauthenticated, same tier as /setup and /login, the account being
// created doesn't exist yet

app.get("/invite/:token", (req, res) => {
  const invite = invitesDb.getValidInviteByToken(req.params.token);
  if (!invite) return res.status(404).send(views.inviteExpiredPage());
  res.send(views.invitePage(flash.readFlash(req, res)));
});

app.post("/invite/:token", express.urlencoded({ extended: false }), (req, res) => {
  const invite = invitesDb.getValidInviteByToken(req.params.token);
  if (!invite) return res.status(404).send(views.inviteExpiredPage());

  const { username, password, confirm_password } = req.body;
  if (!allStrings(req.body, ["username", "password", "confirm_password"]) || !username || !password || !confirm_password) {
    flash.setFlash(res, { error: "All fields are required." });
    return res.redirect(`/invite/${req.params.token}`);
  }
  const passwordError = auth.validateNewPassword(password);
  if (passwordError) {
    flash.setFlash(res, { error: passwordError });
    return res.redirect(`/invite/${req.params.token}`);
  }
  if (password !== confirm_password) {
    flash.setFlash(res, { error: "Password and confirmation do not match." });
    return res.redirect(`/invite/${req.params.token}`);
  }

  // the insert, the grant copy, and the invite deletion all succeed or
  // all roll back together, so a failure partway through never leaves
  // a half-created account behind
  let info;
  try {
    info = db.transaction(() => {
      const inserted = db
        .prepare("INSERT INTO admins (username, password_hash, can_manage_accounts, can_manage_mod_library) VALUES (?, ?, ?, ?)")
        .run(username, auth.hashPassword(password), invite.can_manage_accounts, invite.can_manage_mod_library);
      for (const grant of invitesDb.getInviteAccess(invite.id)) {
        serversDb.setAccess(inserted.lastInsertRowid, grant.server_id, {
          canUploadMissions: grant.can_upload_missions,
          canViewMissions: grant.can_view_missions,
          canDownloadMissions: grant.can_download_missions,
          canDeleteMissions: grant.can_delete_missions,
          canManageMods: grant.can_manage_mods,
          canRestart: grant.can_restart,
        });
      }
      invitesDb.deleteInvite(invite.id);
      return inserted;
    })();
  } catch (err) {
    if (err.code === "SQLITE_CONSTRAINT_UNIQUE") {
      flash.setFlash(res, { error: "That username is already taken." });
    } else {
      console.error(err);
      flash.setFlash(res, { error: "Could not create the account. Try again." });
    }
    return res.redirect(`/invite/${req.params.token}`);
  }

  const token = auth.createSession(info.lastInsertRowid);
  setSessionCookie(res, token);
  res.redirect("/");
});

// everything below here requires a session
app.use(auth.requireAuth(setSessionCookie));

app.get("/", (req, res) => {
  const servers = serversDb.getAccessibleServers(req.admin.id);
  res.send(views.dashboardPage({ admin: req.admin, servers }));
});

// the state and player count of each server this admin may see, the
// dashboard page asks for it every few seconds while the tab is open
app.get("/status.json", asyncHandler(async (req, res) => {
  const servers = serversDb.getAccessibleServers(req.admin.id);
  res.set("Cache-Control", "no-store");
  res.json({ statuses: await serverStatus.fetchServerStatuses(servers) });
}));

// section: account management
// the full page for site admins, read-only "my account" plus
// self-service password change for everyone else

const accountsRouter = express.Router();
// no blanket requireAccountManager gate here, GET / and change-password
// are for every admin, every mutation that touches another account
// gets its own requireAccountManager below instead

// load this request's own view of the accounts page (site admin or not)
function loadAccountsPageData(req, { error, notice, inviteUrl } = {}) {
  if (!req.admin.can_manage_accounts) {
    // the own-account page only ever renders this admin's own grants,
    // so the server list itself must match, not every server system-wide
    // see docs/Why.md#why-does-my-account-filter-to-accessible-servers-instead-of-getallservers
    const access = serversDb.getAccessibleServers(req.admin.id);
    const own = { username: req.admin.username, access };
    return views.accountsPage({ admin: req.admin, own, servers: access, error, notice });
  }
  const servers = serversDb.getAllServers();
  invitesDb.pruneExpired();
  const admins = db.prepare("SELECT id, username, can_manage_accounts, can_manage_mod_library FROM admins ORDER BY id").all();
  const accessByAdmin = serversDb.getAccessibleServersBatch(admins.map((a) => a.id));
  const accounts = admins.map((a) => ({ ...a, access: accessByAdmin.get(a.id) }));
  const invites = invitesDb.listValidInvites();
  return views.accountsPage({ admin: req.admin, accounts, servers, invites, error, notice, inviteUrl });
}

accountsRouter.get("/", (req, res) => {
  res.send(loadAccountsPageData(req, flash.readFlash(req, res)));
});

// self-service password change, available to every admin
// see docs/Why.md#why-does-changing-your-password-sign-out-every-other-session
accountsRouter.post("/change-password", express.urlencoded({ extended: false }), asyncHandler(async (req, res) => {
  const { current_password, new_password, confirm_password } = req.body;
  if (!allStrings(req.body, ["current_password", "new_password", "confirm_password"]) || !current_password || !new_password || !confirm_password) {
    flash.setFlash(res, { error: "All password fields are required." });
    return res.redirect("/admin/accounts");
  }
  if (auth.isRateLimited(req, req.admin.username, "change-password")) {
    flash.setFlash(res, { error: "Too many attempts. Try again later." });
    return res.redirect("/admin/accounts");
  }
  auth.pruneOldLoginAttempts();
  auth.recordLoginAttempt(req, req.admin.username, "change-password");
  if (!(await auth.verifyPassword(current_password, req.admin.password_hash))) {
    flash.setFlash(res, { error: "Current password is incorrect." });
    return res.redirect("/admin/accounts");
  }
  auth.clearLoginAttempts(req, req.admin.username, "change-password");
  const passwordError = auth.validateNewPassword(new_password);
  if (passwordError) {
    flash.setFlash(res, { error: passwordError });
    return res.redirect("/admin/accounts");
  }
  if (new_password !== confirm_password) {
    flash.setFlash(res, { error: "New password and confirmation do not match." });
    return res.redirect("/admin/accounts");
  }
  db.prepare("UPDATE admins SET password_hash = ? WHERE id = ?").run(auth.hashPassword(new_password), req.admin.id);
  const currentToken = req.cookies[auth.SESSION_COOKIE];
  db.prepare("DELETE FROM sessions WHERE admin_id = ? AND token_hash != ?").run(req.admin.id, auth.hashToken(currentToken));
  flash.setFlash(res, { notice: "Password changed. You're still signed in here; any other sessions were signed out." });
  res.redirect("/admin/accounts");
}));

// everything below here is site-admin only

// permission names the matrix popup may toggle, checked here too,
// belt and suspenders on top of servers.js/invites.js's own checks,
// since this value flows in from a request body
const TOGGLEABLE_PERMISSIONS = new Set(["access", "upload", "view", "download", "delete", "mods", "restart"]);

// the matrix popup's per-cell toggle for a real account, fetch driven
accountsRouter.post("/:id/permissions", auth.requireAccountManager, express.json(), (req, res) => {
  const targetId = Number(req.params.id);
  const serverId = Number(req.body?.server_id);
  const permission = req.body?.permission;
  const granted = Boolean(req.body?.granted);
  if (!TOGGLEABLE_PERMISSIONS.has(permission)) return res.status(400).json({ error: "Unknown permission." });
  if (!db.prepare("SELECT 1 FROM admins WHERE id = ?").get(targetId)) return res.status(404).json({ error: "No such account." });
  if (!serversDb.getServerById(serverId)) return res.status(404).json({ error: "No such server." });
  serversDb.setPermission(targetId, serverId, permission, granted);
  res.json({ ok: true });
});

// the same per-cell toggle, for a pending invite instead of a real account
accountsRouter.post("/invites/:id/permissions", auth.requireAccountManager, express.json(), (req, res) => {
  const inviteId = Number(req.params.id);
  const serverId = Number(req.body?.server_id);
  const permission = req.body?.permission;
  const granted = Boolean(req.body?.granted);
  if (!TOGGLEABLE_PERMISSIONS.has(permission)) return res.status(400).json({ error: "Unknown permission." });
  if (!invitesDb.getValidInviteById(inviteId)) return res.status(404).json({ error: "That invite has expired or no longer exists." });
  if (!serversDb.getServerById(serverId)) return res.status(404).json({ error: "No such server." });
  invitesDb.setInvitePermission(inviteId, serverId, permission, granted);
  res.json({ ok: true });
});

accountsRouter.post("/invite", auth.requireAccountManager, express.urlencoded({ extended: false }), (req, res) => {
  invitesDb.pruneExpired();
  const { token } = invitesDb.createInvite({
    canManageAccounts: Boolean(req.body.can_manage_accounts),
    canManageModLibrary: Boolean(req.body.can_manage_mod_library),
  });
  // starts with no server permissions, granted afterward from the
  // pending invite's own permissions button
  const inviteUrl = `${req.protocol}://${req.get("host")}/invite/${token}`;
  flash.setFlash(res, { inviteUrl });
  res.redirect("/admin/accounts");
});

accountsRouter.post("/invites/:id", auth.requireAccountManager, express.urlencoded({ extended: false }), (req, res) => {
  const inviteId = Number(req.params.id);
  if (!invitesDb.getValidInviteById(inviteId)) {
    flash.setFlash(res, { error: "That invite has expired or no longer exists." });
    return res.redirect("/admin/accounts");
  }
  invitesDb.setCanManageAccounts(inviteId, Boolean(req.body.can_manage_accounts));
  invitesDb.setCanManageModLibrary(inviteId, Boolean(req.body.can_manage_mod_library));
  res.redirect("/admin/accounts");
});

accountsRouter.post("/invites/:id/revoke", auth.requireAccountManager, (req, res) => {
  invitesDb.deleteInvite(Number(req.params.id));
  res.redirect("/admin/accounts");
});

accountsRouter.post("/", auth.requireAccountManager, express.urlencoded({ extended: false }), (req, res) => {
  const { username, password, can_manage_accounts } = req.body;
  if (!allStrings(req.body, ["username", "password"]) || !username) {
    flash.setFlash(res, { error: "Username is required." });
    return res.redirect("/admin/accounts");
  }
  const passwordError = auth.validateNewPassword(password);
  if (passwordError) {
    flash.setFlash(res, { error: passwordError });
    return res.redirect("/admin/accounts");
  }
  try {
    db.prepare("INSERT INTO admins (username, password_hash, can_manage_accounts, can_manage_mod_library) VALUES (?, ?, ?, ?)")
      .run(username, auth.hashPassword(password), can_manage_accounts ? 1 : 0, req.body.can_manage_mod_library ? 1 : 0);
  } catch (err) {
    if (err.code === "SQLITE_CONSTRAINT_UNIQUE") {
      flash.setFlash(res, { error: "That username is already taken." });
    } else {
      console.error(err);
      flash.setFlash(res, { error: "Could not create the account. Try again." });
    }
    return res.redirect("/admin/accounts");
  }
  // starts with no server permissions, granted afterward from the
  // new account's own permissions button
  res.redirect("/admin/accounts");
});

// true if targetId is currently the only can_manage_accounts admin,
// shared by the demote and delete handlers below
function wouldRemoveLastManager(targetId) {
  const remainingManagers = db
    .prepare("SELECT COUNT(*) AS n FROM admins WHERE can_manage_accounts = 1 AND id != ?")
    .get(targetId).n;
  return remainingManagers === 0;
}

accountsRouter.post("/:id", auth.requireAccountManager, express.urlencoded({ extended: false }), (req, res) => {
  const targetId = Number(req.params.id);
  const canManage = Boolean(req.body.can_manage_accounts);
  const target = db.prepare("SELECT can_manage_accounts FROM admins WHERE id = ?").get(targetId);

  if (!canManage && target?.can_manage_accounts && wouldRemoveLastManager(targetId)) {
    flash.setFlash(res, { error: "Can't remove the last site admin's account-management access." });
    return res.redirect("/admin/accounts");
  }
  db.prepare("UPDATE admins SET can_manage_accounts = ?, can_manage_mod_library = ? WHERE id = ?").run(
    canManage ? 1 : 0,
    req.body.can_manage_mod_library ? 1 : 0,
    targetId
  );
  res.redirect("/admin/accounts");
});

accountsRouter.post("/:id/delete", auth.requireAccountManager, (req, res) => {
  const targetId = Number(req.params.id);
  const target = db.prepare("SELECT * FROM admins WHERE id = ?").get(targetId);
  if (!target) {
    flash.setFlash(res, { error: "No such account." });
    return res.redirect("/admin/accounts");
  }

  if (target.can_manage_accounts && wouldRemoveLastManager(targetId)) {
    flash.setFlash(res, { error: "Can't delete the last site admin's account." });
    return res.redirect("/admin/accounts");
  }
  db.prepare("DELETE FROM admins WHERE id = ?").run(targetId);
  res.redirect("/admin/accounts");
});

app.use("/admin/accounts", accountsRouter);

// section: server management, site admins only

const SLUG_RE = /^[a-z0-9-]+$/;
const DEFAULT_INSTANCE_NAME = "DCS.dcs_serverrelease";
const INSTANCE_NAME_HELP = "DCS instance name must be letters, numbers, underscores, dots, and hyphens only (not dots alone).";

const serversRouter = express.Router();
serversRouter.use(auth.requireAccountManager);

// load this request's own view of the servers page
function loadServersPageData(req, { error, notice } = {}) {
  return views.serversPage({ admin: req.admin, servers: serversDb.getAllServers(), error, notice });
}

serversRouter.get("/", (req, res) => {
  res.send(loadServersPageData(req, flash.readFlash(req, res)));
});

serversRouter.post("/", express.urlencoded({ extended: false }), (req, res) => {
  const { slug, name, instance_name, dcs_install_path } = req.body;
  if (
    !allStrings(req.body, ["slug", "name", "instance_name"]) ||
    !slug ||
    !name ||
    !instance_name ||
    (dcs_install_path !== undefined && typeof dcs_install_path !== "string")
  ) {
    flash.setFlash(res, { error: "All fields are required." });
    return res.redirect("/admin/servers");
  }
  if (!SLUG_RE.test(slug)) {
    flash.setFlash(res, { error: "Slug must be lowercase letters, numbers, and hyphens only (it becomes part of the URL: /s/<slug>/)." });
    return res.redirect("/admin/servers");
  }
  if (!INSTANCE_NAME_RE.test(instance_name)) {
    flash.setFlash(res, { error: INSTANCE_NAME_HELP });
    return res.redirect("/admin/servers");
  }
  // case: the folder name the mod library lives in
  if (isReservedInstanceName(instance_name)) {
    flash.setFlash(res, { error: `The name ${RESERVED_INSTANCE_NAME} is kept for the mod library.` });
    return res.redirect("/admin/servers");
  }
  const installPath = dcs_install_path && dcs_install_path.trim() ? dcs_install_path.trim() : null;

  try {
    db.prepare("INSERT INTO servers (slug, name, instance_name, dcs_install_path) VALUES (?, ?, ?, ?)").run(slug, name, instance_name, installPath);
  } catch (err) {
    if (err.code !== "SQLITE_CONSTRAINT_UNIQUE") throw err;
    const isInstanceNameClash = err.message.includes("servers.instance_name");
    flash.setFlash(res, { error: isInstanceNameClash ? "That instance name is already in use by another server." : "That slug is already in use." });
    return res.redirect("/admin/servers");
  }
  flash.setFlash(res, {
    notice: `Created "${name}". No admin has access to it yet — grant access from Manage accounts. "${instance_name}" must match the real DCS instance folder name under Saved Games on the host, or the webgui and mission uploads won't find it.`,
  });
  res.redirect("/admin/servers");
});

serversRouter.post("/:id", express.urlencoded({ extended: false }), (req, res) => {
  const targetId = Number(req.params.id);
  const { name, instance_name, dcs_install_path } = req.body;
  if (
    !allStrings(req.body, ["name", "instance_name"]) ||
    !name ||
    !instance_name ||
    (dcs_install_path !== undefined && typeof dcs_install_path !== "string")
  ) {
    flash.setFlash(res, { error: "All fields are required." });
    return res.redirect("/admin/servers");
  }
  if (!INSTANCE_NAME_RE.test(instance_name)) {
    flash.setFlash(res, { error: INSTANCE_NAME_HELP });
    return res.redirect("/admin/servers");
  }
  // case: the folder name the mod library lives in
  if (isReservedInstanceName(instance_name)) {
    flash.setFlash(res, { error: `The name ${RESERVED_INSTANCE_NAME} is kept for the mod library.` });
    return res.redirect("/admin/servers");
  }
  const installPath = dcs_install_path && dcs_install_path.trim() ? dcs_install_path.trim() : null;

  try {
    db.prepare("UPDATE servers SET name = ?, instance_name = ?, dcs_install_path = ? WHERE id = ?").run(name, instance_name, installPath, targetId);
  } catch (err) {
    if (err.code !== "SQLITE_CONSTRAINT_UNIQUE") throw err;
    flash.setFlash(res, { error: "That instance name is already in use by another server." });
    return res.redirect("/admin/servers");
  }
  res.redirect("/admin/servers");
});

serversRouter.post("/:id/delete", (req, res) => {
  const targetId = Number(req.params.id);
  // admin_server_access rows for this server cascade-delete via the
  // schema's own ON DELETE CASCADE, no separate cleanup needed
  db.prepare("DELETE FROM servers WHERE id = ?").run(targetId);
  res.redirect("/admin/servers");
});

// section: webgui control-port assignment
// review, then an explicit confirm before ever writing to a server's
// own autoexec.cfg on the physical host

// ask the agent what webgui_port (if any) an instance already has
async function agentStatus(instanceName) {
  const res = await agentClient.agentFetch(`/admin/webgui/${encodeURIComponent(instanceName)}/status`);
  if (!res.ok) throw new Error(`agent returned ${res.status} for ${instanceName}`);
  return res.json();
}

// propose a free port for every server that doesn't already have one
async function buildWebguiPortProposal() {
  const servers = serversDb.getAllServers();
  const statuses = await Promise.all(
    servers.map(async (server) => ({ server, ...(await agentStatus(server.instance_name)) }))
  );

  const usedPorts = new Set(statuses.filter((s) => s.webguiPort !== null).map((s) => s.webguiPort));
  const missing = statuses.filter((s) => s.webguiPort === null);

  let candidate = 8088;
  const proposals = missing.map((s) => {
    while (usedPorts.has(candidate)) candidate++;
    usedPorts.add(candidate);
    return { server: s.server, proposedPort: candidate++ };
  });

  return { alreadyConfigured: statuses.filter((s) => s.webguiPort !== null), proposals };
}

serversRouter.get("/webgui-ports", asyncHandler(async (req, res) => {
  const { error } = flash.readFlash(req, res);
  if (!agentClient.isConfigured()) {
    return res.status(500).send(loadServersPageData(req, { error: "Mission agent is not configured." }));
  }
  try {
    const { proposals } = await buildWebguiPortProposal();
    res.send(views.webguiPortsPage({ admin: req.admin, proposals, error }));
  } catch (err) {
    res.status(502).send(loadServersPageData(req, { error: `Could not reach the mission agent: ${err.message}` }));
  }
}));

serversRouter.post("/webgui-ports/confirm", express.urlencoded({ extended: false }), asyncHandler(async (req, res) => {
  if (!agentClient.isConfigured()) {
    flash.setFlash(res, { error: "Mission agent is not configured." });
    return res.redirect("/admin/servers");
  }
  try {
    const { proposals } = await buildWebguiPortProposal();

    // a single hidden-field pair comes back as a bare string, not a
    // one-element array, under extended:false's querystring parser
    const reviewedNames = [].concat(req.body.instance_name || []);
    const reviewedPorts = [].concat(req.body.port || []).map(Number);
    const matches =
      reviewedNames.length === proposals.length &&
      reviewedNames.every((name, i) => name === proposals[i].server.instance_name && reviewedPorts[i] === proposals[i].proposedPort);
    if (!matches) {
      flash.setFlash(res, { error: "The proposal changed since you reviewed it. Review it again." });
      return res.redirect("/admin/servers/webgui-ports");
    }

    for (const { server, proposedPort } of proposals) {
      const agentRes = await agentClient.agentFetch(`/admin/webgui/${encodeURIComponent(server.instance_name)}/ensure-port`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ port: proposedPort }),
      });
      if (!agentRes.ok) throw new Error(`agent returned ${agentRes.status} for ${server.instance_name}`);
    }
    flash.setFlash(res, {
      notice:
        proposals.length === 0
          ? "No servers needed a webgui port assigned."
          : `Assigned webgui ports for: ${proposals.map((p) => `${p.server.name} (${p.proposedPort})`).join(", ")}.`,
    });
    res.redirect("/admin/servers");
  } catch (err) {
    flash.setFlash(res, { error: `Could not reach the mission agent: ${err.message}` });
    res.redirect("/admin/servers");
  }
}));

// section: webgui bundle sync
// pulls the real dcs webgui spa out of a dcs world server install
// already on the host, see docs/Why.md#why-is-webgui-static-synced-explicitly-rather-than-automatically

// ask the agent for a tarball of one install's own WebGUI folder
async function fetchWebguiBundle(installPath) {
  const agentPath = `/dcs-install/webgui-bundle?${new URLSearchParams({ path: installPath })}`;
  const res = await agentClient.agentFetch(agentPath);
  if (!res.ok) {
    throw new Error(`agent returned ${res.status}: ${await res.text()}`);
  }
  return res;
}

serversRouter.get("/webgui-sync", (req, res) => {
  if (!agentClient.isConfigured()) {
    return res.status(500).send(loadServersPageData(req, { error: "Mission agent is not configured." }));
  }
  res.send(views.webguiSyncPage({ admin: req.admin, servers: serversDb.getAllServers(), ...flash.readFlash(req, res) }));
});

// true only while this process's own webgui-sync is still running,
// so two concurrent confirms can't interleave and strand a backup dir
// see docs/Why.md#why-does-webgui-syncconfirm-guard-against-a-concurrent-sync
let webguiSyncInFlight = false;

// two path segments deliberately, a bare "/webgui-sync" would be
// shadowed by the earlier POST "/:id" route matching "webgui-sync" as an id
serversRouter.post("/webgui-sync/confirm", express.urlencoded({ extended: false }), asyncHandler(async (req, res) => {
  if (!agentClient.isConfigured()) {
    flash.setFlash(res, { error: "Mission agent is not configured." });
    return res.redirect("/admin/servers");
  }
  if (webguiSyncInFlight) {
    flash.setFlash(res, { error: "A sync is already running." });
    return res.redirect("/admin/servers/webgui-sync");
  }
  const server = serversDb.getServerById(Number(req.body.server_id));
  if (!server || !server.dcs_install_path) {
    flash.setFlash(res, { error: "Pick a server that has a DCS install path set." });
    return res.redirect("/admin/servers/webgui-sync");
  }

  webguiSyncInFlight = true;
  try {
    // extract into a scratch dir and validate before touching the live
    // webgui-static/ at all, then swap via two fast same-filesystem renames
    // see docs/Why.md#why-must-the-webgui-sync-scratch-directory-be-a-sibling-of-webguiroot
    const tmpDir = `${webguiRoot}.sync-tmp-${Date.now()}-${Math.random().toString(16).slice(2)}`;

    try {
      const bundleRes = await fetchWebguiBundle(server.dcs_install_path);
      await fs.mkdir(tmpDir, { recursive: true });
      // the bundle comes from another machine, so links are refused
      // see docs/Why.md#why-does-webgui-sync-refuse-a-bundle-that-holds-links
      let firstLink = null;
      // keep files and folders, remember the first link seen
      const refuseLinks = (entryPath, entry) => {
        // plain entry case: extract it
        if (entry.type !== "SymbolicLink" && entry.type !== "Link") return true;
        firstLink = firstLink || entryPath;
        return false;
      };
      await pipeline(Readable.fromWeb(bundleRes.body), tar.x({ cwd: tmpDir, filter: refuseLinks }));
      // link case: fail the whole sync rather than swap in a partial copy
      if (firstLink) throw new Error(`the bundle holds a link, which is not allowed: ${firstLink}`);
      await fs.access(path.join(tmpDir, "index.html"));
      await updateCheck.swapDirectoryInto(webguiRoot, tmpDir);
    } catch (err) {
      await fs.rm(tmpDir, { recursive: true, force: true });
      flash.setFlash(res, { error: `Sync failed: ${err.message}` });
      return res.redirect("/admin/servers/webgui-sync");
    }

    // the swap already succeeded; webgui-static/ on disk is correct
    // regardless of whether this reload itself works
    // see docs/Why.md#why-does-webgui-sync-keep-serving-the-old-template-after-a-failed-reload
    try {
      webguiIndexTemplate = loadWebguiIndexTemplate(webguiRoot);
      flash.setFlash(res, { notice: `Synced webgui-static/ from "${server.name}"'s DCS install (${server.dcs_install_path}).` });
    } catch (err) {
      flash.setFlash(res, { error: `Synced, but could not reload index.html: ${err.message}` });
    }
    res.redirect("/admin/servers/webgui-sync");
  } finally {
    webguiSyncInFlight = false;
  }
}));

app.use("/admin/servers", serversRouter);

// section: a/b self-update, site admins only

const updateRouter = express.Router();
updateRouter.use(auth.requireAccountManager);

updateRouter.get("/", (req, res) => {
  res.send(
    views.updatePage({
      admin: req.admin,
      currentVersion: updateCheck.getCurrentVersion(),
      updateState: updateCheck.getUpdateState(),
      channelState: updateCheck.getChannelState(),
      ...flash.readFlash(req, res),
    })
  );
});

// saves the channel this gate follows, an empty value means automatic
updateRouter.post("/channel", express.urlencoded({ extended: false }), (req, res) => {
  const value = typeof req.body.channel === "string" ? req.body.channel : "";
  try {
    updateCheck.setUpdateChannel(value);
    flash.setFlash(res, { notice: "Update channel saved. It applies from the next check." });
  } catch (err) {
    flash.setFlash(res, { error: err.message });
  }
  res.redirect("/admin/update");
});

updateRouter.post("/check", asyncHandler(async (req, res) => {
  try {
    const hasUpdate = await updateCheck.checkForUpdate();
    const updateState = updateCheck.getUpdateState();
    flash.setFlash(res, {
      notice: hasUpdate ? `Checked now: version ${updateState.available_version} is available.` : "Checked now: you're already running the latest version.",
    });
  } catch (err) {
    flash.setFlash(res, { error: `Check failed: ${err.message}` });
  }
  res.redirect("/admin/update");
}));

updateRouter.post("/", (req, res) => {
  // guards against a double-click firing a second applyUpdate() while
  // one is already in flight, see docs/Why.md#why-does-update_state-track-when-an-update-was-last-triggered
  const cooldownUntil = updateCheck.getUpdateCooldownUntil();
  if (cooldownUntil) {
    flash.setFlash(res, { error: `An update was just started, try again after ${cooldownUntil.toISOString().slice(11, 19)} UTC.` });
    return res.redirect("/admin/update");
  }
  // catches a second click past the 60s cooldown above if the first
  // run is genuinely still going, the cooldown alone isn't enough
  if (updateCheck.isUpdateInFlight()) {
    flash.setFlash(res, { error: "An update is already running, try again once it finishes." });
    return res.redirect("/admin/update");
  }
  updateCheck.recordUpdateTriggered();
  // respond first, only kick off applyUpdate() once the response has
  // actually finished sending, it ends in process.exit() on success,
  // which must never race the admin's own page load
  res.on("finish", () => {
    updateCheck.applyUpdate().catch((err) => console.error(`Update failed: ${err.message}`));
  });
  flash.setFlash(res, { notice: "Update started. Staging the new release and restarting both services — this can take a minute; refresh afterward." });
  res.redirect("/admin/update");
});

app.use("/admin/update", updateRouter);

// section: diagnostics, site admins only

const diagRouter = express.Router();
diagRouter.use(auth.requireAccountManager);

diagRouter.get("/", (req, res) => {
  const issues = diagnostics.getActiveIssues({
    updateState: updateCheck.getUpdateState(),
    updateCheckIntervalMs: updateCheck.CHECK_INTERVAL_MS,
    staleMultiplier: diagnostics.getStaleMultiplier(),
  });
  // the first visit after a rollback appears mutes its highlight from then on
  diagnostics.markRollbackSeen();
  res.send(views.diagPage({ admin: req.admin, issues, ...flash.readFlash(req, res) }));
});

diagRouter.post("/dismiss-rollback", (req, res) => {
  diagnostics.dismissRollback();
  flash.setFlash(res, { notice: "Rollback notice dismissed." });
  res.redirect("/admin/diag");
});

app.use("/admin/diag", diagRouter);

// section: site-wide settings, site admins only

const settingsRouter = express.Router();
settingsRouter.use(auth.requireAccountManager);

settingsRouter.get("/", (req, res) => {
  res.send(
    views.settingsPage({
      admin: req.admin,
      pinUpdateNav: settings.getSetting("pin_update_nav") === "1",
      pinDiagNav: settings.getSetting("pin_diag_nav") === "1",
      staleMultiplier: diagnostics.getStaleMultiplier(),
      ...flash.readFlash(req, res),
    })
  );
});

settingsRouter.post("/", express.urlencoded({ extended: false }), (req, res) => {
  settings.setSetting("pin_update_nav", req.body.pin_update_nav === "1" ? "1" : "0");
  settings.setSetting("pin_diag_nav", req.body.pin_diag_nav === "1" ? "1" : "0");
  // a non-positive-integer input is ignored, the stored default stands
  const multiplier = Number.parseInt(req.body.update_check_stale_multiplier, 10);
  if (Number.isInteger(multiplier) && multiplier >= 1) {
    settings.setSetting("update_check_stale_multiplier", String(multiplier));
  }
  flash.setFlash(res, { notice: "Settings saved." });
  res.redirect("/admin/settings");
});

app.use("/admin/settings", settingsRouter);

// section: logs, the auth-gate's own plus the mission-agent's, merged
// site admins only

const logsRouter = express.Router();
logsRouter.use(auth.requireAccountManager);

const LOG_WINDOWS_MS = { "15m": 15 * 60 * 1000, "1h": 60 * 60 * 1000, "6h": 6 * 60 * 60 * 1000, "24h": 24 * 60 * 60 * 1000 };

// parse a raw ndjson log file's text into entry objects
function parseLogLines(text) {
  return text.split("\n").filter(Boolean).map(appLog.parseLogLine);
}

// fetch and parse the mission-agent's own log entries
async function fetchAgentLogEntries() {
  const res = await agentClient.agentFetch("/logs");
  if (!res.ok) throw new Error(`agent returned ${res.status}`);
  return parseLogLines(await res.text());
}

logsRouter.get("/", asyncHandler(async (req, res) => {
  const requested = Array.isArray(req.query.source) ? req.query.source : req.query.source ? [req.query.source] : ["app", "agent"];
  const sources = new Set(requested.filter((s) => s === "app" || s === "agent"));
  if (sources.size === 0) {
    sources.add("app");
    sources.add("agent");
  }
  // Object.hasOwn, not `in`, so ?since=constructor can't walk the
  // prototype chain to a function and silently turn the cutoff into NaN
  const since = typeof req.query.since === "string" && Object.hasOwn(LOG_WINDOWS_MS, req.query.since) ? req.query.since : "all";
  const verbose = req.query.verbose === "1";

  let entries = [];
  if (sources.has("app")) {
    entries = entries.concat(appLog.readRecentEntries(1000).map((e) => ({ ...e, source: "app" })));
  }
  let agentError = null;
  if (sources.has("agent")) {
    try {
      entries = entries.concat((await fetchAgentLogEntries()).map((e) => ({ ...e, source: "agent" })));
    } catch (err) {
      agentError = `Could not reach the mission agent: ${err.message}`;
    }
  }

  entries.sort((a, b) => (a.t || "").localeCompare(b.t || ""));
  if (!verbose) entries = entries.filter((e) => e.level !== "debug");
  if (since !== "all") {
    const cutoff = Date.now() - LOG_WINDOWS_MS[since];
    entries = entries.filter((e) => e.t && new Date(e.t).getTime() >= cutoff);
  }
  entries = entries.slice(-300);

  res.send(views.logsPage({ admin: req.admin, entries, agentError, filters: { sources, since, verbose } }));
}));

app.use("/admin/logs", logsRouter);

// section: per-server access check, mission upload, then generic proxy

// permission is one of servers.js's PERMISSION_COLUMNS keys, or
// omitted for routes that only need some access to the server at all
function requireServerAccess({ permission } = {}) {
  return (req, res, next) => {
    const server = serversDb.getServerBySlug(req.params.slug);
    if (!server) return res.status(404).send("Unknown server.");
    if (!serversDb.hasPermission(req.admin.id, server.id, permission || "access")) {
      return res.status(403).send("Forbidden: you don't have access to this server.");
    }
    req.dcsServer = server;
    next();
  };
}

// missions arrive in memory, only .miz files accepted
const upload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: MAX_MISSION_BYTES, files: 1 },
  // see docs/Why.md#why-does-multer-need-defparamcharset-utf8
  defParamCharset: "utf8",
  fileFilter(req, file, cb) {
    cb(null, file.originalname.toLowerCase().endsWith(".miz"));
  },
});

// this admin's own mission permissions on this one server
function loadMissionAccess(req) {
  const access = serversDb.getAccess(req.admin.id, req.dcsServer.id) || {};
  return {
    canUpload: Boolean(access.can_upload_missions),
    canView: Boolean(access.can_view_missions),
    canDownload: Boolean(access.can_download_missions),
    canDelete: Boolean(access.can_delete_missions),
  };
}

// ask the agent for one instance's mission list, rejecting any reply
// the view can't safely render instead of letting it throw later
async function fetchMissionsList(instanceName) {
  const res = await agentClient.agentFetch(`/missions/${encodeURIComponent(instanceName)}`);
  if (!res.ok) throw new Error(`agent returned ${res.status}`);
  const { missions } = await res.json();
  if (!Array.isArray(missions) || missions.some((m) => typeof m?.modifiedAt !== "string")) {
    throw new Error("agent returned a malformed missions list");
  }
  return missions;
}

// ask the agent for one instance's trashed-mission list, same shape
// check as fetchMissionsList above
async function fetchTrashList(instanceName) {
  const res = await agentClient.agentFetch(`/missions/${encodeURIComponent(instanceName)}/trash`);
  if (!res.ok) throw new Error(`agent returned ${res.status}`);
  const { trash } = await res.json();
  if (!Array.isArray(trash) || trash.some((t) => typeof t?.trashedAt !== "string")) {
    throw new Error("agent returned a malformed trash list");
  }
  return trash;
}

// render the missions page, loading the list only if this admin can view it
async function renderMissionsPage(req, res, { status = 200, error, notice } = {}) {
  const access = loadMissionAccess(req);
  let missions = [];
  let trash = [];
  let pageError = error;
  // the list is also needed to pick a mission for download/delete,
  // not shown only to admins with the view flag itself
  if (access.canView || access.canDownload || access.canDelete) {
    if (!agentClient.isConfigured()) {
      pageError = pageError || "Mission agent is not configured.";
    } else {
      try {
        // neither list needs the other's result, so both round trips
        // run concurrently instead of paying for them one after the
        // other; trash restore needs the same permission as trash itself
        const [fetchedMissions, fetchedTrash] = await Promise.all([
          fetchMissionsList(req.dcsServer.instance_name),
          access.canDelete ? fetchTrashList(req.dcsServer.instance_name) : Promise.resolve([]),
        ]);
        missions = fetchedMissions;
        trash = fetchedTrash;
      } catch (err) {
        pageError = pageError || `Could not reach the mission agent: ${err.message}`;
      }
    }
  }
  res
    .status(status)
    .send(views.missionsPage({ admin: req.admin, server: req.dcsServer, access, missions, trash, error: pageError, notice }));
}

app.get("/s/:slug/missions", requireServerAccess({ permission: "any-mission" }), asyncHandler(async (req, res) => {
  await renderMissionsPage(req, res, flash.readFlash(req, res));
}));

// redirects after every outcome so reloading the result page never
// resubmits the same file, unlike download/trash below (download
// streams a file directly, a reloaded trash request is just harmless)
app.post(
  "/s/:slug/missions/upload",
  requireServerAccess({ permission: "upload" }),
  (req, res, next) => {
    upload.single("mission")(req, res, (err) => {
      if (err) {
        flash.setFlash(res, { error: err.message });
        return res.redirect(`/s/${encodeURIComponent(req.params.slug)}/missions`);
      }
      next();
    });
  },
  asyncHandler(async (req, res) => {
    const missionsUrl = `/s/${encodeURIComponent(req.params.slug)}/missions`;
    if (!req.file) {
      flash.setFlash(res, { error: "No .miz file provided." });
      return res.redirect(missionsUrl);
    }
    if (!agentClient.isConfigured()) {
      flash.setFlash(res, { error: "Mission agent is not configured." });
      return res.redirect(missionsUrl);
    }
    try {
      const form = new FormData();
      form.append("instance_name", req.dcsServer.instance_name);
      form.append(
        "mission",
        new Blob([req.file.buffer], { type: "application/octet-stream" }),
        req.file.originalname
      );
      const agentRes = await agentClient.agentFetch("/upload", {
        method: "POST",
        body: form,
        timeoutMs: agentClient.scaledTimeoutMs(req.file.buffer.length),
      });
      if (!agentRes.ok) {
        const detail = await agentRes.text().catch(() => "");
        flash.setFlash(res, { error: `Mission agent rejected the upload: ${detail || agentRes.status}` });
        return res.redirect(missionsUrl);
      }
      const agentBody = await agentRes.json();
      const notice =
        agentBody.safeName === req.file.originalname
          ? `Uploaded ${agentBody.safeName}.`
          : `Uploaded as ${agentBody.safeName} (a mission named "${req.file.originalname}" already existed).`;
      flash.setFlash(res, { notice });
    } catch (err) {
      flash.setFlash(res, { error: `Could not reach the mission agent: ${err.message}` });
      return res.redirect(missionsUrl);
    }
    res.redirect(missionsUrl);
  })
);

app.post(
  "/s/:slug/missions/download",
  requireServerAccess({ permission: "download" }),
  express.urlencoded({ extended: false }),
  asyncHandler(async (req, res) => {
    const names = [].concat(req.body?.mission || []);
    if (names.length === 0) return renderMissionsPage(req, res, { status: 400, error: "No missions selected." });
    if (!agentClient.isConfigured()) return renderMissionsPage(req, res, { status: 500, error: "Mission agent is not configured." });
    // bounds only the wait for response headers, see
    // docs/Why.md#why-doesnt-the-mission-download-have-a-body-stream-timeout
    const headersController = new AbortController();
    const headersTimeout = setTimeout(() => headersController.abort(), agentClient.getDefaultTimeoutMs());
    try {
      const agentRes = await agentClient.agentFetch(`/missions/${encodeURIComponent(req.dcsServer.instance_name)}/download`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ missions: names }),
        signal: headersController.signal,
      });
      clearTimeout(headersTimeout);
      if (!agentRes.ok) {
        const detail = await agentRes.text().catch(() => "");
        return renderMissionsPage(req, res, { status: 502, error: `Mission agent rejected the download: ${detail || agentRes.status}` });
      }
      const disposition = agentRes.headers.get("content-disposition");
      res.set("Content-Type", agentRes.headers.get("content-type") || "application/zip");
      if (disposition) res.set("Content-Disposition", disposition);
      // pipeline() destroys res itself on a source error, even before
      // the first byte, so this .catch only resets the connection
      // see docs/Why.md#why-does-the-download-handler-remove-its-own-content-type-header-on-failure
      await pipeline(Readable.fromWeb(agentRes.body), res).catch((err) => res.destroy(err));
    } catch (err) {
      clearTimeout(headersTimeout);
      // only reached by a pre-pipeline failure (agentFetch itself
      // rejecting, or the !agentRes.ok branch above, which already
      // returned); res is still genuinely untouched here
      res.removeHeader("Content-Type");
      res.removeHeader("Content-Disposition");
      return renderMissionsPage(req, res, { status: 502, error: `Could not reach the mission agent: ${err.message}` });
    }
  })
);

app.post(
  "/s/:slug/missions/trash",
  requireServerAccess({ permission: "delete" }),
  express.urlencoded({ extended: false }),
  asyncHandler(async (req, res) => {
    const names = [].concat(req.body?.mission || []);
    if (names.length === 0) return renderMissionsPage(req, res, { status: 400, error: "No missions selected." });
    if (!agentClient.isConfigured()) return renderMissionsPage(req, res, { status: 500, error: "Mission agent is not configured." });
    try {
      const agentRes = await agentClient.agentFetch(`/missions/${encodeURIComponent(req.dcsServer.instance_name)}/trash`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ missions: names }),
      });
      if (!agentRes.ok) {
        const detail = await agentRes.text().catch(() => "");
        return renderMissionsPage(req, res, { status: 502, error: `Mission agent rejected the delete: ${detail || agentRes.status}` });
      }
    } catch (err) {
      return renderMissionsPage(req, res, { status: 502, error: `Could not reach the mission agent: ${err.message}` });
    }
    return renderMissionsPage(req, res, { notice: names.length === 1 ? `Moved "${names[0]}" to trash.` : `Moved ${names.length} missions to trash.` });
  })
);

app.post(
  "/s/:slug/missions/trash/restore",
  requireServerAccess({ permission: "delete" }),
  express.urlencoded({ extended: false }),
  asyncHandler(async (req, res) => {
    const names = [].concat(req.body?.trash || []);
    if (names.length === 0) return renderMissionsPage(req, res, { status: 400, error: "No trash entries selected." });
    if (!agentClient.isConfigured()) return renderMissionsPage(req, res, { status: 500, error: "Mission agent is not configured." });
    let restored = names;
    try {
      const agentRes = await agentClient.agentFetch(`/missions/${encodeURIComponent(req.dcsServer.instance_name)}/trash/restore`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ trash: names }),
      });
      if (!agentRes.ok) {
        const detail = await agentRes.text().catch(() => "");
        return renderMissionsPage(req, res, { status: 502, error: `Mission agent rejected the restore: ${detail || agentRes.status}` });
      }
      // falls back to the raw trash names above if this ever comes back malformed
      const body = await agentRes.json().catch(() => ({}));
      if (Array.isArray(body.restored)) restored = body.restored;
    } catch (err) {
      return renderMissionsPage(req, res, { status: 502, error: `Could not reach the mission agent: ${err.message}` });
    }
    return renderMissionsPage(req, res, {
      notice: restored.length === 1 ? `Restored "${restored[0]}" from trash.` : `Restored ${restored.length} missions from trash.`,
    });
  })
);

// section: restart one server after a countdown
// the agent runs the countdown and the chat warnings, see
// docs/Why.md#why-does-the-agent-run-the-restart-countdown-itself

// the chat lines to offer: the last ones an admin saved, else the defaults
function savedRestartTexts() {
  const texts = { ...restart.DEFAULT_TEXTS };
  for (const name of Object.keys(texts)) {
    const saved = settings.getSetting(`restart_text_${name}`);
    if (saved) texts[name] = saved;
  }
  return texts;
}

// asks the agent what this server's restart is doing, or why it cannot
async function fetchRestartStatus(instanceName) {
  if (!agentClient.isConfigured()) return { unreachable: "Mission agent is not configured." };
  try {
    const res = await agentClient.agentFetch(`/admin/restart/${encodeURIComponent(instanceName)}`, { timeoutMs: 15000 });
    // case: an agent from before restarts answers 404 for the route
    if (res.status === 404) return { unsupported: true };
    if (!res.ok) return { unreachable: `agent returned ${res.status}` };
    return await res.json();
  } catch (err) {
    return { unreachable: err.message };
  }
}

// the servers this admin may restart besides the one on the page
function otherRestartableServers(req) {
  return serversDb.getAccessibleServers(req.admin.id).filter((s) => s.can_restart && s.server_id !== req.dcsServer.id);
}

app.get("/s/:slug/restart", requireServerAccess({ permission: "restart" }), asyncHandler(async (req, res) => {
  const [status, states] = await Promise.all([
    fetchRestartStatus(req.dcsServer.instance_name),
    serverStatus.fetchServerStatuses([req.dcsServer]),
  ]);
  res.send(
    views.restartPage({
      admin: req.admin,
      server: req.dcsServer,
      status,
      serverState: states[req.dcsServer.slug],
      others: otherRestartableServers(req),
      texts: savedRestartTexts(),
      ...flash.readFlash(req, res),
    })
  );
}));

app.post(
  "/s/:slug/restart",
  requireServerAccess({ permission: "restart" }),
  express.urlencoded({ extended: false }),
  asyncHandler(async (req, res) => {
    const restartUrl = `/s/${encodeURIComponent(req.params.slug)}/restart`;
    const body = req.body || {};

    // case: the delay is a whole number of minutes in range
    if (typeof body.delay !== "string" || !/^\d{1,3}$/.test(body.delay) || Number(body.delay) > restart.MAX_DELAY_MINUTES) {
      flash.setFlash(res, { error: `The delay must be a whole number from 0 to ${restart.MAX_DELAY_MINUTES} minutes.` });
      return res.redirect(restartUrl);
    }
    const delayMinutes = Number(body.delay);

    // case: a chat line that is empty, too long or holds control characters
    const cleaned = restart.cleanTexts({ warn: body.warn, now: body.now, cancelled: body.cancelled });
    if (cleaned.error) {
      flash.setFlash(res, { error: cleaned.error });
      return res.redirect(restartUrl);
    }

    // the page's own server plus every extra one, each checked on its own
    const wantedSlugs = [req.params.slug, ...[].concat(body.also || [])];
    const targets = [];
    for (const wanted of new Set(wantedSlugs)) {
      const target = typeof wanted === "string" ? serversDb.getServerBySlug(wanted) : null;
      // case: a server the admin may not restart refuses the whole request
      if (!target || !serversDb.hasPermission(req.admin.id, target.id, "restart")) {
        flash.setFlash(res, { error: "You may not restart one of the chosen servers. Nothing was restarted." });
        return res.redirect(restartUrl);
      }
      targets.push(target);
    }

    // the edited lines become the defaults for the next restart
    for (const [name, value] of Object.entries(cleaned.texts)) settings.setSetting(`restart_text_${name}`, value);
    console.log(
      `restart: ${req.admin.username} asked for ${targets.map((t) => t.slug).join(", ")} in ${delayMinutes} minute(s)`
    );

    const started = [];
    const failed = [];
    for (const target of targets) {
      try {
        const agentRes = await agentClient.agentFetch(`/admin/restart/${encodeURIComponent(target.instance_name)}`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ delayMinutes, texts: cleaned.texts, requestedBy: req.admin.username }),
          timeoutMs: 20000,
        });
        if (agentRes.ok) {
          started.push(target.name);
        } else {
          const detail = await agentRes.json().then((j) => j.error).catch(() => "");
          failed.push(`${target.name}: ${detail || (agentRes.status === 404 ? "the agent is too old for restarts" : `agent returned ${agentRes.status}`)}`);
        }
      } catch (err) {
        failed.push(`${target.name}: could not reach the mission agent (${err.message})`);
      }
    }

    // one outcome line each way, so a partly failed batch says what did start
    const startedText = started.length
      ? `Restart ${delayMinutes === 0 ? "started" : `scheduled in ${delayMinutes} minute(s)`} for ${started.join(", ")}.`
      : "";
    if (failed.length) flash.setFlash(res, { error: `${startedText} Not started: ${failed.join("; ")}`.trim() });
    else flash.setFlash(res, { notice: startedText });
    res.redirect(restartUrl);
  })
);

app.post("/s/:slug/restart/cancel", requireServerAccess({ permission: "restart" }), asyncHandler(async (req, res) => {
  const restartUrl = `/s/${encodeURIComponent(req.params.slug)}/restart`;
  try {
    const agentRes = await agentClient.agentFetch(`/admin/restart/${encodeURIComponent(req.dcsServer.instance_name)}/cancel`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ requestedBy: req.admin.username }),
      timeoutMs: 20000,
    });
    if (agentRes.ok) {
      console.log(`restart: ${req.admin.username} cancelled ${req.dcsServer.slug}`);
      flash.setFlash(res, { notice: "The restart was cancelled." });
    } else {
      const detail = await agentRes.json().then((j) => j.error).catch(() => "");
      flash.setFlash(res, { error: detail || `The agent returned ${agentRes.status}.` });
    }
  } catch (err) {
    flash.setFlash(res, { error: `Could not reach the mission agent: ${err.message}` });
  }
  res.redirect(restartUrl);
}));

// section: the mod library and the mods of each server

modsRoutes.register(app, { requireServerAccess });

// section: the real dcs webgui itself, reverse-proxied and rewritten
// see docs/Why.md#why-does-the-auth-gate-rewrite-fetch-instead-of-a-plain-reverse-proxy

// gitignored, each deployment supplies its own legitimate copy
// see docs/Why.md#why-is-webgui-static-gitignored-instead-of-shipped
const webguiRoot = stateDir.WEBGUI_STATIC_PATH;

// matches the app.js script tag regardless of quoting/whitespace
// see docs/Why.md#why-does-the-bootstrap-injection-match-the-script-tag-with-a-regex
const APP_JS_SCRIPT_RE = /<script\s+src=["']?js\/app\.js["']?\s*>\s*<\/script>/;

// returns null (with a console.warn) only when index.html is simply
// missing; any other read error is thrown, left for each caller
// see docs/Why.md#why-does-loadwebguiindextemplate-throw-on-anything-but-a-missing-file
function loadWebguiIndexTemplate(root) {
  let template;
  try {
    template = fsSync.readFileSync(path.join(root, "index.html"), "utf8");
  } catch (err) {
    if (err.code !== "ENOENT") throw err;
    console.warn(
      `webgui-static/index.html not found — /s/<slug>/ will return 503 until it's populated. ` +
        `The real DCS webgui is shared-source and can't be shipped in this repo; copy your own ` +
        `legitimate copy (index.html, styles.css, js/, fonts/, images/, lang/) into webgui-static/.`
    );
    return null;
  }
  if (!APP_JS_SCRIPT_RE.test(template)) {
    console.warn(
      `webgui-static/index.html doesn't contain the expected <script src="js/app.js"> tag in any ` +
        `recognized form. The fetch-rewrite bootstrap will NOT be injected -- /s/<slug>/ will still ` +
        `serve normally, but the DCS webgui will talk straight to 127.0.0.1 instead of the ` +
        `control-port proxy, and just show "server not responding" with no visible error. This DCS ` +
        `webgui build's markup may not match what this app expects; check webgui-static/index.html by hand.`
    );
  }
  return template;
}

// an unreadable (not just missing) index.html must not crash-loop the
// whole service at startup, see docs/Why.md#why-does-loadwebguiindextemplate-throw-on-anything-but-a-missing-file
let webguiIndexTemplate;
let webguiIndexTemplateStartupError = null;
try {
  webguiIndexTemplate = loadWebguiIndexTemplate(webguiRoot);
} catch (err) {
  webguiIndexTemplateStartupError = err;
  console.warn(`webgui-static/index.html could not be read at startup (${err.message}); /s/<slug>/ will return 503 until this is fixed.`);
}

app.get("/s/:slug/", requireServerAccess(), (req, res) => {
  // a bare /s/<slug> still matches this route, but the browser's
  // address bar needs the trailing slash too or its own relative
  // asset urls resolve wrong, see docs/Why.md#why-does-sslug-redirect-to-add-its-own-trailing-slash
  if (!req.path.endsWith("/")) {
    return res.redirect(302, `${req.path}/${req.url.slice(req.path.length)}`);
  }
  if (!webguiIndexTemplate) {
    return res.status(503).send(
      webguiIndexTemplateStartupError
        ? `The DCS webgui bundle could not be read (${webguiIndexTemplateStartupError.message}).`
        : "The DCS webgui bundle is not installed on this server yet."
    );
  }
  const token = controlTokens.mint(req.admin.id, req.dcsServer.id, auth.hashToken(req.cookies[auth.SESSION_COOKIE]));
  const bootstrap = `<script>
  (function () {
    var TOKEN = ${JSON.stringify(token)};
    var CONTROL_PORT = ${JSON.stringify(String(serverProxy.CONTROL_PORT))};
    var BASE_PATH = ${JSON.stringify(`/s/${req.params.slug}/`)};
    // redirect a webgui call bound for the control port to the proxy, tagging it with the auth token
    function rewriteIfBackendCall(url) {
      var target;
      try {
        // undo one specific escape before parsing
        // see docs/Why.md#why-does-the-backend-url-rewrite-undo-a-literal-backslash
        target = new URL(url.replace(/\\\\+:(\\d+)/, ":$1"), location.href);
      } catch (e) {
        return null;
      }
      // the app's own served files, under base_path, stay untouched
      // everything else is the app trying to reach its live backend
      if (target.hostname === location.hostname && target.pathname.indexOf(BASE_PATH) === 0) return null;
      target.protocol = location.protocol;
      target.hostname = location.hostname;
      target.port = CONTROL_PORT;
      return target.toString();
    }
    // fakes the real webgui's own control-port discovery response
    // see docs/Why.md#why-does-the-bootstrap-fake-the-control-port-discovery-call
    function isControlPortDiscoveryCall(url) {
      return /[?&]ACTION=GetJSONData(?:&|$)/.test(url);
    }
    var nativeFetch = window.fetch;
    window.fetch = function (input, init) {
      // a URL object has no .url string property, only .href
      if (input instanceof URL) input = String(input);
      var url = typeof input === "string" ? input : input.url;
      if (isControlPortDiscoveryCall(url)) {
        var body = JSON.stringify({ address: "127.0.0.1", webPort: Number(CONTROL_PORT), webKey: "DigitalCombatSimulator.com" });
        return Promise.resolve(new Response(body, { status: 200, headers: { "Content-Type": "application/json" } }));
      }
      var rewritten = rewriteIfBackendCall(url);
      if (!rewritten) return nativeFetch.call(this, input, init);
      if (typeof input === "string") {
        init = Object.assign({}, init);
        init.headers = new Headers(init.headers || {});
        init.headers.set("X-Auth-Gate-Token", TOKEN);
        return nativeFetch.call(this, rewritten, init);
      }
      // a Request carries its own method/headers/body; rebuild it at
      // the rewritten url so none of that is lost, see
      // docs/Why.md#why-does-the-fetch-shim-rebuild-a-request-instead-of-just-reading-its-url
      var rebuilt = new Request(rewritten, input);
      rebuilt.headers.set("X-Auth-Gate-Token", TOKEN);
      return nativeFetch.call(this, rebuilt);
    };
  })();

  // adds a link back to this app's own dashboard
  // see docs/Why.md#why-is-the-back-button-anchored-to-the-navbar-brand
  (function () {
    var STYLE_ID = "auth-gate-back-btn-style";
    if (!document.getElementById(STYLE_ID)) {
      var style = document.createElement("style");
      style.id = STYLE_ID;
      style.textContent =
        ".auth-gate-back-btn:hover { opacity: 1; color: #fff; border-left-color: #0d79e5; }";
      document.head.appendChild(style);
    }

    // insert the back-to-dashboard link next to the navbar brand
    function placeButton(brandEl) {
      var navbarEl = brandEl.closest(".navbar") || brandEl.parentElement;
      var btn = document.createElement("a");
      btn.className = "auth-gate-back-btn";
      btn.href = "/";
      btn.textContent = "\\u2190 Control Panel";
      // styled as a nav item, the same idiom the real sidebar's own
      // links use, not a floating pill that reads as a foreign widget
      btn.style.cssText =
        "position:absolute;top:50%;transform:translateY(-50%);" +
        "padding:12px 16px;border-left:3px solid transparent;" +
        "color:#c3c3c3;opacity:.75;" +
        "font:1.1em/13px OpenSansRegular,Arial,sans-serif;text-decoration:none;" +
        "white-space:nowrap;z-index:2147483647;" +
        "transition:opacity .15s ease-in-out,color .15s ease-in-out,border-color .15s ease-in-out;";
      navbarEl.appendChild(btn);

      // keep the back button pinned beside the brand as the navbar resizes
      function reposition() {
        var navRect = navbarEl.getBoundingClientRect();
        var brandRect = brandEl.getBoundingClientRect();
        btn.style.left = brandRect.right - navRect.left + 8 + "px";
      }
      reposition();
      window.addEventListener("resize", reposition);
    }

    var existingBrand = document.querySelector(".navbar-brand");
    if (existingBrand) {
      placeButton(existingBrand);
    } else {
      var observer = new MutationObserver(function () {
        var brand = document.querySelector(".navbar-brand");
        if (brand) {
          observer.disconnect();
          placeButton(brand);
        }
      });
      observer.observe(document.documentElement, { childList: true, subtree: true });
    }
  })();
</script>`;
  res.set("Content-Type", "text/html");
  // a function replacer, not a string one, so $&, $', $$ etc. in the
  // bootstrap are never expanded, see
  // docs/Why.md#why-does-the-index-injection-use-a-function-replacer-instead-of-a-string-one
  res.send(webguiIndexTemplate.replace(APP_JS_SCRIPT_RE, () => `${bootstrap}\n  <script src="js/app.js"></script>`));
});

app.use("/s/:slug", requireServerAccess(), express.static(webguiRoot, { index: false }));

app.use((req, res) => res.status(404).send("Not found."));

// must be registered last, after every route and the 404 above
// see docs/Why.md#why-does-every-async-handler-need-asynchandler
app.use(errorHandler);

// start every listener this app owns, and wire up a graceful shutdown
function start() {
  const httpServer = app.listen(PORT, () => {
    console.log(`dcs-webgui-auth-gate listening on :${PORT}`);
  });
  const controlProxyServer = serverProxy.startControlProxy();
  updateCheck.startHourlyCheck();
  diagnostics.startDiagnosticsCheck();
  keyRotation.startKeyStateCheck();
  // explicit db.close() on shutdown
  // see docs/Why.md#why-does-shutdown-call-dbclose-explicitly
  for (const signal of ["SIGTERM", "SIGINT"]) {
    process.on(signal, () => {
      controlProxyServer.close(() => {
        httpServer.close(() => {
          db.close();
          process.exit(0);
        });
      });
    });
  }
  process.on("unhandledRejection", (reason) => logFatalAndExit("unhandledRejection", reason));
  process.on("uncaughtException", (err) => logFatalAndExit("uncaughtException", err));
}

// only true for `node src/server.js` directly, launcher.js requires
// this file instead of running it, and calls start() explicitly itself
if (require.main === module) {
  start();
}

// expose the express app itself, plus the starter launcher.js calls
// and APP_JS_SCRIPT_RE, reached directly by a test proving the index
// injection's replacer never expands $ patterns in its own content
module.exports = app;
module.exports.start = start;
module.exports.APP_JS_SCRIPT_RE = APP_JS_SCRIPT_RE;
