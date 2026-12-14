// node's filesystem and path modules
const fs = require("node:fs");
const path = require("node:path");

const BRAND_NAME = process.env.BRAND_NAME || "DCS Auth Gate";
// the deliberate exception to "views.js never touches the db": both
// sidebar icons below need a cheap synchronous read on every page
// see docs/Why.md#why-does-viewsjs-read-the-db-for-the-update-icon
const updateCheck = require("./updateCheck");
const settings = require("./settings");
const diagnostics = require("./diagnostics");
// db.js is already required (and its sqlite connection already open)
// by the three modules above, so requiring auth.js here adds no new
// side effect to this already-booted server process
const { MIN_PASSWORD_LENGTH, MAX_PASSWORD_BYTES } = require("./auth");

// shown next to every new-password field instead of a maxlength
// attribute, which can't express this byte-based limit accurately, see
// docs/Why.md#why-does-validatenewpassword-reject-passwords-over-72-bytes
const PASSWORD_LENGTH_HINT = `${MIN_PASSWORD_LENGTH}–${MAX_PASSWORD_BYTES} characters (fewer if you use non-ASCII characters)`;

// escape a value for safe interpolation into html
function escapeHtml(str) {
  return String(str).replace(/[&<>"']/g, (c) => ({
    "&": "&amp;",
    "<": "&lt;",
    ">": "&gt;",
    '"': "&quot;",
    "'": "&#39;",
  }[c]));
}

const PUBLIC_DIR = path.join(__dirname, "..", "public");

// a short hash of the stylesheet, added to its link so a browser that
// cached the old file for a day fetches the new one after an update
// see docs/Why.md#why-does-the-stylesheet-link-carry-a-content-hash
const STYLE_VERSION = (() => {
  try {
    return require("node:crypto").createHash("sha256").update(fs.readFileSync(path.join(PUBLIC_DIR, "style.css"))).digest("hex").slice(0, 10);
  } catch {
    // case: no stylesheet to hash, the link goes without a version
    return "";
  }
})();
const ICONS_DIR = path.join(PUBLIC_DIR, "icons");
const iconCache = new Map();

// read and cache one svg icon's markup, inlined rather than <img src>
// see docs/Why.md#why-are-icons-inlined-instead-of-referenced-via-img-src
function inlineIcon(filename, dir = ICONS_DIR) {
  const key = `${dir}/${filename}`;
  if (!iconCache.has(key)) {
    const raw = fs.readFileSync(path.join(dir, filename), "utf8").trim();
    // decorative, the accessible label travels separately
    iconCache.set(key, raw.replace("<svg ", '<svg aria-hidden="true" focusable="false" '));
  }
  return iconCache.get(key);
}

// render the real dcs webgui's own left-sidebar, icon-only nav
// the active item gets a blue left border
function sidebarNav(admin, active) {
  // the sr-only span carries the accessible name explicitly, title=
  // alone is inconsistently exposed to screen readers across browsers
  const navItem = (key, href, icon, label) =>
    `<li><a href="${href}" class="${key === active ? "active" : ""}" title="${escapeHtml(label)}">
      ${inlineIcon(icon)}<span class="sr-only">${escapeHtml(label)}</span>
    </a></li>`;

  const items = [navItem("dashboard", "/", "icon-dashboard.svg", "Dashboard")];
  // every admin gets a link here, either the full accounts page or
  // the read-only my-account page, see accountsPage() below
  items.push(
    admin.can_manage_accounts
      ? navItem("accounts", "/admin/accounts", "icon-manage-accounts.svg", "Manage accounts")
      : navItem("accounts", "/admin/accounts", "icon-user.svg", "My account")
  );
  if (admin.can_manage_mod_library) items.push(navItem("mods", "/admin/mods", "icon-mods.svg", "Mod library"));
  if (admin.can_manage_accounts) {
    items.push(navItem("servers", "/admin/servers", "icon-server.svg", "Manage servers"));
    items.push(navItem("logs", "/admin/logs#latest", "icon-logs.svg", "View logs"));
    items.push(navItem("settings", "/admin/settings", "icon-settings.svg", "Settings"));
    const updateState = updateCheck.getUpdateState();
    const pinUpdateNav = settings.getSetting("pin_update_nav") === "1";
    if (updateState.available_version || pinUpdateNav) {
      const label = updateState.available_version ? `Update available: ${updateState.available_version}` : "Software update";
      items.push(navItem("update", "/admin/update", "icon-update.svg", label));
    }
    const pinDiagNav = settings.getSetting("pin_diag_nav") === "1";
    const activeIssueCount = diagnostics.getActiveIssues({
      updateState,
      updateCheckIntervalMs: updateCheck.CHECK_INTERVAL_MS,
      staleMultiplier: diagnostics.getStaleMultiplier(),
    }).length;
    if (activeIssueCount > 0 || pinDiagNav) {
      const label = activeIssueCount > 0 ? `Diagnostics: ${activeIssueCount} active issue(s)` : "Diagnostics";
      items.push(navItem("diag", "/admin/diag", "icon-diag.svg", label));
    }
  }

  return `<nav class="left-sidebar">
    <ul class="menu-items">${items.join("")}</ul>
  </nav>`;
}

// wrap a page body in the shared navbar, sidebar, and html shell
function layout(title, body, { admin, active, pageTitle } = {}) {
  const navbar = `<div class="navbar">
    <div class="navbar-brand">
      ${inlineIcon("logo.svg", PUBLIC_DIR)}
      <span class="brand-name">${escapeHtml(BRAND_NAME)}<span class="brand-tagline">Control Panel</span></span>
    </div>
    ${admin ? `<div class="navbar-right">
      <span>Signed in as ${escapeHtml(admin.username)}</span>
      <form method="post" action="/logout" class="logout-form">
        <button type="submit" class="destructive">Sign out</button>
      </form>
    </div>` : ""}
  </div>`;

  const main = admin
    ? `<div class="shell">
        ${sidebarNav(admin, active)}
        <main class="content">
          ${pageTitle ? `<div class="content-header"><h1>${escapeHtml(pageTitle)}</h1></div>` : ""}
          ${body}
        </main>
      </div>`
    : `<div class="login-shell"><div>${body}</div></div>`;

  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${escapeHtml(title)}</title>
<link rel="icon" href="/assets/logo.png">
<link rel="stylesheet" href="/assets/style.css${STYLE_VERSION ? `?v=${STYLE_VERSION}` : ""}">
</head>
<body>
${navbar}
${main}
</body>
</html>`;
}

// the sign-in page
function loginPage({ error } = {}) {
  return layout(
    "Sign in — DCS Control Panel",
    `<h1>Sign in</h1>
${error ? `<p class="error">${escapeHtml(error)}</p>` : ""}
<form method="post" action="/login">
  <label>Username <input type="text" name="username" required autofocus></label>
  <label>Password <input type="password" name="password" required></label>
  <button type="submit">Sign in</button>
</form>`
  );
}

// the one-time first-admin setup page
function setupPage({ error } = {}) {
  return layout(
    "First-time setup — DCS Control Panel",
    `<h1>Create the first admin account</h1>
<p>This page only works once. As soon as one admin account exists, it stops working.</p>
${error ? `<p class="error">${escapeHtml(error)}</p>` : ""}
<form method="post" action="/setup">
  <label>Username <input type="text" name="username" required autofocus></label>
  <label>Password <input type="password" name="password" required minlength="${MIN_PASSWORD_LENGTH}"></label>
  <p class="hint">${PASSWORD_LENGTH_HINT}</p>
  <button type="submit">Create account</button>
</form>`
  );
}

// the logged-in admin's own list of accessible servers
function dashboardPage({ admin, servers }) {
  const list = servers.length
    ? `<ul class="server-list">${servers
        .map((s) => {
          const slug = encodeURIComponent(s.slug);
          const hasMissions = s.can_upload_missions || s.can_view_missions || s.can_download_missions || s.can_delete_missions;
          return `<li class="server-row" data-slug="${escapeHtml(s.slug)}">
        <span class="status-dot status-grey" data-status-dot title="Checking"></span>
        <span class="sr-only" data-status-text>Checking</span>
        <strong>${escapeHtml(s.name)}</strong>
        <a href="/s/${slug}/">Open control panel</a>
        ${hasMissions ? `<a class="server-link-gap" href="/s/${slug}/missions">Missions</a>` : ""}
        ${s.can_manage_mods ? `<a href="/s/${slug}/mods">Mods</a>` : ""}
        ${s.can_restart ? `<a href="/s/${slug}/restart">Restart</a>` : ""}
        <span class="server-spacer"></span>
        <span class="player-count" data-status-players title="Players, without the server itself">—</span>
      </li>`;
        })
        .join("")}</ul>${statusScript()}`
    : `<p>You don't have access to any servers yet. Ask a site admin to grant access.</p>`;
  return layout("Dashboard — DCS Control Panel", list, { admin, active: "dashboard", pageTitle: "Your servers" });
}

// the script that colours each server's dot and fills its player count
// it asks /status.json every 10 seconds while the tab is visible
function statusScript() {
  return `<script>
(function () {
  var COLORS = ["green", "yellow", "orange", "red", "grey"];
  var INTERVAL_MS = 10000;
  var timer = null;
  var busy = false;

  // puts one status on one row, text only, never markup
  function show(row, status) {
    var color = COLORS.indexOf(status.color) === -1 ? "grey" : status.color;
    var dot = row.querySelector("[data-status-dot]");
    dot.className = "status-dot status-" + color;
    dot.title = String(status.text);
    row.querySelector("[data-status-text]").textContent = String(status.text);
    var count = row.querySelector("[data-status-players]");
    if (typeof status.players === "number") {
      count.textContent = typeof status.maxPlayers === "number" ? status.players + " / " + status.maxPlayers : String(status.players);
    } else {
      count.textContent = "\u2014";
    }
  }

  // every row at once, used when the gate itself cannot be asked
  function showAll(text) {
    document.querySelectorAll(".server-row").forEach(function (row) {
      show(row, { color: "grey", text: text, players: null, maxPlayers: null });
    });
  }

  // asks once, then plans the next ask
  function poll() {
    if (busy) return;
    busy = true;
    fetch("/status.json", { credentials: "same-origin", cache: "no-store" })
      .then(function (res) { return res.ok ? res.json() : Promise.reject(new Error("status " + res.status)); })
      .then(function (body) {
        document.querySelectorAll(".server-row").forEach(function (row) {
          var status = body.statuses && body.statuses[row.getAttribute("data-slug")];
          if (status) show(row, status);
        });
      })
      .catch(function () { showAll("Unknown, the gate did not answer"); })
      .then(function () {
        busy = false;
        schedule();
      });
  }

  // one timer at a time, none while the tab is hidden
  function schedule() {
    clearTimeout(timer);
    if (!document.hidden) timer = setTimeout(poll, INTERVAL_MS);
  }

  document.addEventListener("visibilitychange", function () {
    if (document.hidden) clearTimeout(timer);
    else poll();
  });
  poll();
})();
</script>`;
}

// section: the shared permissions matrix popup
// one per admin/invite row, opened at the click point
// see docs/Why.md#why-does-the-permissions-matrix-use-a-shared-popup

const PERMISSION_CATEGORIES = [
  { key: "access", label: "Access" },
  { key: "upload", label: "Upload" },
  { key: "view", label: "View" },
  { key: "download", label: "Download" },
  { key: "delete", label: "Delete" },
  { key: "mods", label: "Mods (runs code)" },
  { key: "restart", label: "Restart" },
];

// turn a row's raw access grants into the popup's own flat shape
function permRowData(servers, access) {
  return servers.map((s) => {
    const grant = access.find((x) => x.server_id === s.id);
    return {
      server_id: s.id,
      access: Boolean(grant),
      upload: Boolean(grant && grant.can_upload_missions),
      view: Boolean(grant && grant.can_view_missions),
      download: Boolean(grant && grant.can_download_missions),
      delete: Boolean(grant && grant.can_delete_missions),
      mods: Boolean(grant && grant.can_manage_mods),
      restart: Boolean(grant && grant.can_restart),
    };
  });
}

// render the button that opens the popup for one account or invite row
// kind is "account" or "invite", picking which endpoint a toggle posts to
function permButton(kind, id, servers, access) {
  const data = permRowData(servers, access);
  return `<button type="button" class="perm-btn" data-kind="${kind}" data-id="${id}" data-access="${escapeHtml(JSON.stringify(data))}">Permissions</button>`;
}

// render the one shared popup element plus the client script driving it
// filled in, each time, by whichever row's button was last clicked
function permPopupMarkup(servers) {
  const serversJson = JSON.stringify(servers.map((s) => ({ id: s.id, name: s.name }))).replace(/</g, "\\u003c");
  const categoriesJson = JSON.stringify(PERMISSION_CATEGORIES).replace(/</g, "\\u003c");
  return `<div id="perm-popup" class="perm-popup" hidden></div>
<script>
(function () {
  var SERVERS = ${serversJson};
  var CATEGORIES = ${categoriesJson};
  var popup = document.getElementById("perm-popup");

  // one row's grants, kept live across close/reopen; seeded from
  // data-access only the first time a given button is ever opened
  // see docs/Why.md#why-does-the-permissions-popup-keep-its-own-live-state
  var state = {};
  function stateKey(kind, id) { return kind + ":" + id; }

  // escape a value before it goes into popup.innerHTML, mirrors
  // escapeHtml's own map, not reachable from this client-side script
  function esc(str) {
    return String(str).replace(/[&<>"']/g, function (c) {
      return { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c];
    });
  }

  // render one permission-grid cell
  function cellHtml(serverId, perm, granted) {
    return '<td class="perm-cell ' + (granted ? "granted" : "denied") + '" data-server-id="' + serverId + '" data-permission="' + perm + '">' +
      (granted ? "\\u2713" : "\\u2715") + "</td>";
  }

  // rebuild the whole popup table for one account or invite row
  function render(kind, id, rows) {
    var head = "<tr><th>Server</th>";
    CATEGORIES.forEach(function (c, i) {
      if (i === 1 || i === 5) head += '<th class="perm-group-gap"></th>';
      head += "<th>" + c.label + "</th>";
    });
    head += "</tr>";

    var body = SERVERS.map(function (server) {
      var row = rows.filter(function (r) { return r.server_id === server.id; })[0];
      var tds = "<td>" + esc(server.name) + "</td>";
      CATEGORIES.forEach(function (c, i) {
        if (i === 1 || i === 5) tds += '<td class="perm-group-gap"></td>';
        tds += cellHtml(server.id, c.key, row ? row[c.key] : false);
      });
      return "<tr>" + tds + "</tr>";
    }).join("");

    // the mods column runs code on the host, say so where it is granted
    popup.innerHTML = "<table><thead>" + head + "</thead><tbody>" + body + "</tbody></table>" +
      '<p class="hint">Mods lets this account install programs that run on the DCS host. All servers run as one Windows user, so it reaches every server, not only the one in the row.</p>' +
      '<button type="button" class="perm-close">Close</button>';
    popup.querySelector(".perm-close").addEventListener("click", hide);
    Array.prototype.forEach.call(popup.querySelectorAll(".perm-cell"), function (cell) {
      cell.addEventListener("click", function () { toggle(kind, id, cell); });
    });
  }

  // update one cell's granted/denied visual state in place
  function setCell(cell, granted) {
    cell.classList.toggle("granted", granted);
    cell.classList.toggle("denied", !granted);
    cell.textContent = granted ? "\\u2713" : "\\u2715";
  }

  // flip one cell, update the kept-live row state, post the change,
  // and restore the whole row from a snapshot if the request fails
  function toggle(kind, id, cell) {
    var key = stateKey(kind, id);
    var serverId = Number(cell.getAttribute("data-server-id"));
    var permission = cell.getAttribute("data-permission");
    var granted = !cell.classList.contains("granted");
    var row = state[key].filter(function (r) { return r.server_id === serverId; })[0];
    var before = Object.assign({}, row);

    setCell(cell, granted);
    // case: access itself, clears every other permission in the row
    if (permission === "access") {
      row.access = granted;
      if (!granted) {
        ["upload", "view", "download", "delete", "mods", "restart"].forEach(function (p) { row[p] = false; });
        Array.prototype.forEach.call(popup.querySelectorAll('.perm-cell[data-server-id="' + serverId + '"]'), function (c) { setCell(c, false); });
      }
    } else {
      // case: a sub-permission, mirrors servers.js's own setPermission:
      // granting it implicitly creates the access row server-side too
      row[permission] = granted;
      if (granted && !row.access) {
        row.access = true;
        setCell(popup.querySelector('.perm-cell[data-server-id="' + serverId + '"][data-permission="access"]'), true);
      }
    }

    var url = (kind === "invite" ? "/admin/accounts/invites/" : "/admin/accounts/") + id + "/permissions";
    fetch(url, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ server_id: serverId, permission: permission, granted: granted }),
    }).then(function (res) {
      if (!res.ok) throw new Error("request failed");
    }).catch(function () {
      Object.assign(row, before);
      render(kind, id, state[key]);
    });
  }

  // hide the popup
  function hide() { popup.hidden = true; }

  Array.prototype.forEach.call(document.querySelectorAll(".perm-btn"), function (btn) {
    btn.addEventListener("click", function (e) {
      var kind = btn.getAttribute("data-kind");
      var id = btn.getAttribute("data-id");
      var key = stateKey(kind, id);
      if (!(key in state)) state[key] = JSON.parse(btn.getAttribute("data-access"));
      render(kind, id, state[key]);
      popup.hidden = false;
      var rect = popup.getBoundingClientRect();
      var x = Math.min(Math.max(12, e.clientX), window.innerWidth - rect.width - 12);
      var y = Math.min(Math.max(12, e.clientY), window.innerHeight - rect.height - 12);
      popup.style.left = x + "px";
      popup.style.top = y + "px";
      e.stopPropagation();
    });
  });
  document.addEventListener("click", function (e) {
    if (!popup.hidden && !popup.contains(e.target) && !e.target.classList.contains("perm-btn")) hide();
  });
  document.addEventListener("keydown", function (e) {
    if (e.key === "Escape") hide();
  });
})();
</script>`;
}

// the change-password form, shared by the site-admin and my-account pages
function changePasswordSection() {
  return `<h2>Change password</h2>
<form method="post" action="/admin/accounts/change-password">
  <label>Current password <input type="password" name="current_password" required></label>
  <label>New password <input type="password" name="new_password" required minlength="${MIN_PASSWORD_LENGTH}"></label>
  <p class="hint">${PASSWORD_LENGTH_HINT}</p>
  <label>Confirm new password <input type="password" name="confirm_password" required minlength="${MIN_PASSWORD_LENGTH}"></label>
  <button type="submit" class="destructive">Change password</button>
</form>`;
}

// the just-created invite link, with a copy button
function inviteLinkNotice(inviteUrl) {
  if (!inviteUrl) return "";
  const safeUrl = escapeHtml(inviteUrl);
  return `<p class="invite-notice">
  Invite link: <a href="${safeUrl}" class="invite-link" data-copy="${safeUrl}">${safeUrl}</a>
  <button type="button" class="invite-copy" data-copy="${safeUrl}">Copy</button>
</p>
<script>
(function () {
  document.querySelectorAll("[data-copy]").forEach(function (el) {
    el.addEventListener("click", function (e) {
      e.preventDefault();
      navigator.clipboard.writeText(el.getAttribute("data-copy"));
    });
  });
})();
</script>`;
}

// the full account roster plus creation, for admins who can manage accounts
// everyone else gets myAccountPage() below instead, see accountsPage()
function siteAdminAccountsPage({ admin, accounts, servers, invites, error, notice, inviteUrl }) {
  // each row gets its own out-of-band form instead of wrapping the
  // row, see docs/Why.md#why-does-each-table-row-get-its-own-out-of-band-form
  const acctForms = accounts
    .map((a) => `<form id="acct-${a.id}" class="row-form" method="post" action="/admin/accounts/${a.id}"></form>`)
    .join("");
  const inviteForms = invites
    .map((inv) => `<form id="inv-${inv.id}" class="row-form" method="post" action="/admin/accounts/invites/${inv.id}"></form>`)
    .join("");

  const acctRows = accounts
    .map((a) => {
      const formId = `acct-${a.id}`;
      return `<tr>
        <td>${escapeHtml(a.username)}</td>
        <td><input type="checkbox" form="${formId}" name="can_manage_accounts" ${a.can_manage_accounts ? "checked" : ""}></td>
        <td><input type="checkbox" form="${formId}" name="can_manage_mod_library" ${a.can_manage_mod_library ? "checked" : ""}></td>
        <td>${permButton("account", a.id, servers, a.access)}</td>
        <td>
          <button type="submit" form="${formId}">Save</button>
          ${accounts.length > 1 ? `<button form="${formId}" formaction="/admin/accounts/${a.id}/delete" class="destructive">Delete</button>` : ""}
        </td>
      </tr>`;
    })
    .join("");

  const inviteRows = invites
    .map((inv) => {
      const formId = `inv-${inv.id}`;
      // expires_at is sqlite's own "yyyy-mm-dd hh:mm:ss" in utc, just
      // the time is enough context for a 30 minute lived row
      const expiresLabel = inv.expires_at.slice(11, 16);
      return `<tr class="pending-invite">
        <td><em>${escapeHtml(inv.token_prefix)}&hellip; <span class="pending-label">(pending, expires ${escapeHtml(expiresLabel)} UTC)</span></em></td>
        <td><input type="checkbox" form="${formId}" name="can_manage_accounts" ${inv.can_manage_accounts ? "checked" : ""}></td>
        <td><input type="checkbox" form="${formId}" name="can_manage_mod_library" ${inv.can_manage_mod_library ? "checked" : ""}></td>
        <td>${permButton("invite", inv.id, servers, inv.access)}</td>
        <td>
          <button type="submit" form="${formId}">Save</button>
          <button form="${formId}" formaction="/admin/accounts/invites/${inv.id}/revoke" class="destructive">Revoke</button>
        </td>
      </tr>`;
    })
    .join("");

  return layout(
    "Manage accounts — DCS Control Panel",
    `${error ? `<p class="error">${escapeHtml(error)}</p>` : ""}
${notice ? `<p>${escapeHtml(notice)}</p>` : ""}
${inviteLinkNotice(inviteUrl)}
${acctForms}${inviteForms}
<table>
  <thead><tr><th>Username</th><th>Site admin</th><th>Mod library</th><th>Permissions</th><th></th></tr></thead>
  <tbody>${acctRows}${inviteRows}</tbody>
</table>
<h2>Add account</h2>
<p>A new account starts with no server access. Grant it from its own Permissions button in the table above, right after creating it.</p>
<div class="account-create">
  <input type="checkbox" id="mode-invite" class="mode-toggle-input">
  <label for="mode-invite" class="mode-switch-row">
    <span class="mode-switch-text-fixed">Fixed</span>
    <span class="mode-switch-track"><span class="mode-switch-thumb"></span></span>
    <span class="mode-switch-text-invite">Invite link</span>
  </label>
  <form method="post" action="/admin/accounts" class="create-form create-form-fixed">
    <label>Username <input type="text" name="username" required></label>
    <label>Password <input type="password" name="password" required minlength="${MIN_PASSWORD_LENGTH}"></label>
    <p class="hint">${PASSWORD_LENGTH_HINT}</p>
    <label><input type="checkbox" name="can_manage_accounts"> Site admin (can manage accounts)</label>
    <label><input type="checkbox" name="can_manage_mod_library"> Mod library (install, assign and delete mods for every server; a mod runs code on the DCS host)</label>
    <button type="submit">Create account</button>
  </form>
  <form method="post" action="/admin/accounts/invite" class="create-form create-form-invite">
    <label><input type="checkbox" name="can_manage_accounts"> Site admin (can manage accounts)</label>
    <label><input type="checkbox" name="can_manage_mod_library"> Mod library (install, assign and delete mods for every server; a mod runs code on the DCS host)</label>
    <button type="submit">Generate invite link</button>
  </form>
</div>
${changePasswordSection()}
${permPopupMarkup(servers)}`,
    { admin, active: "accounts", pageTitle: "Admin accounts" }
  );
}

// a non-site-admin's own row only, read-only, plus their own password change
function myAccountPage({ admin, own, servers, error, notice }) {
  const cells = servers
    .map((s) => {
      const grant = own.access.find((x) => x.server_id === s.id);
      return `<td>
          <label><input type="checkbox" disabled ${grant ? "checked" : ""}> access</label><br>
          <label><input type="checkbox" disabled ${grant && grant.can_upload_missions ? "checked" : ""}> upload</label><br>
          <label><input type="checkbox" disabled ${grant && grant.can_view_missions ? "checked" : ""}> view</label><br>
          <label><input type="checkbox" disabled ${grant && grant.can_download_missions ? "checked" : ""}> download</label><br>
          <label><input type="checkbox" disabled ${grant && grant.can_delete_missions ? "checked" : ""}> delete</label><br>
          <label><input type="checkbox" disabled ${grant && grant.can_manage_mods ? "checked" : ""}> mods</label><br>
          <label><input type="checkbox" disabled ${grant && grant.can_restart ? "checked" : ""}> restart</label>
        </td>`;
    })
    .join("");
  const header = servers.map((s) => `<th>${escapeHtml(s.name)}</th>`).join("");

  return layout(
    "My account — DCS Control Panel",
    `${error ? `<p class="error">${escapeHtml(error)}</p>` : ""}
${notice ? `<p>${escapeHtml(notice)}</p>` : ""}
<table>
  <thead><tr><th>Username</th>${header}</tr></thead>
  <tbody><tr><td>${escapeHtml(own.username)}</td>${cells}</tr></tbody>
</table>
${changePasswordSection()}`,
    { admin, active: "accounts", pageTitle: "My account" }
  );
}

// pick the right accounts page for this admin's own role
function accountsPage(data) {
  return data.admin.can_manage_accounts ? siteAdminAccountsPage(data) : myAccountPage(data);
}

// the invite-link landing page, where a new account is actually created
function invitePage({ error } = {}) {
  return layout(
    "Accept invite — DCS Control Panel",
    `<h1>Create your account</h1>
${error ? `<p class="error">${escapeHtml(error)}</p>` : ""}
<form method="post">
  <label>Username <input type="text" name="username" required autofocus></label>
  <label>Password <input type="password" name="password" required minlength="${MIN_PASSWORD_LENGTH}"></label>
  <p class="hint">${PASSWORD_LENGTH_HINT}</p>
  <label>Confirm password <input type="password" name="confirm_password" required minlength="${MIN_PASSWORD_LENGTH}"></label>
  <button type="submit">Create account</button>
</form>`
  );
}

// shown when an invite link is unknown or past its 30 minute window
function inviteExpiredPage() {
  return layout(
    "Invite expired — DCS Control Panel",
    `<h1>This invite link is invalid or has expired</h1>
<p>Ask a site admin for a new one.</p>`
  );
}

// the site-admin server roster, editable, plus server creation
function serversPage({ admin, servers, error, notice }) {
  // each row gets its own out-of-band form, same fix as accountsPage
  // see docs/Why.md#why-does-each-table-row-get-its-own-out-of-band-form
  const forms = servers.map((s) => `<form id="srv-${s.id}" class="row-form" method="post" action="/admin/servers/${s.id}"></form>`).join("");
  const rows = servers
    .map((s) => {
      const formId = `srv-${s.id}`;
      return `<tr>
        <td>${escapeHtml(s.slug)}</td>
        <td><input type="text" form="${formId}" name="name" value="${escapeHtml(s.name)}" required></td>
        <td><input type="text" form="${formId}" name="instance_name" value="${escapeHtml(s.instance_name)}" required></td>
        <td><input type="text" form="${formId}" name="dcs_install_path" value="${escapeHtml(s.dcs_install_path || "")}" placeholder="e.g. C:\\Program Files\\Eagle Dynamics\\DCS World Server"></td>
        <td>
          <button type="submit" form="${formId}">Save</button>
          <button form="${formId}" formaction="/admin/servers/${s.id}/delete">Delete</button>
        </td>
      </tr>`;
    })
    .join("");

  return layout(
    "Manage servers — DCS Control Panel",
    `${error ? `<p class="error">${escapeHtml(error)}</p>` : ""}
${notice ? `<p>${escapeHtml(notice)}</p>` : ""}
${forms}
<table>
  <thead><tr><th>Slug</th><th>Name</th><th>DCS instance name</th><th>DCS install path</th><th></th></tr></thead>
  <tbody>${rows}</tbody>
</table>
<p>Nobody has access to a server until you grant it from <a href="/admin/accounts">Manage accounts</a>. The DCS instance name must match the real instance folder name under <code>Saved Games</code> on the physical host, or the webgui and mission uploads won't find it. <a href="/admin/servers/webgui-ports">Review/assign webgui control ports</a> once servers are added.</p>
<p>DCS install path is optional — it's the root folder of a DCS World Server install on this server's host (not the <code>WebGUI</code> folder itself), and only matters if you want this server offered as a source on the <a href="/admin/servers/webgui-sync">webgui sync</a> page.</p>
<h2>Add server</h2>
<form method="post" action="/admin/servers">
  <label>Slug (used in the URL, e.g. /s/training/) <input type="text" name="slug" pattern="[a-z0-9-]+" required></label>
  <label>Name <input type="text" name="name" required></label>
  <label>DCS instance name <input type="text" name="instance_name" pattern="(?!\.+$)[A-Za-z0-9_.-]+" value="DCS.dcs_serverrelease" required></label>
  <label>DCS install path (optional) <input type="text" name="dcs_install_path" placeholder="e.g. C:\\Program Files\\Eagle Dynamics\\DCS World Server"></label>
  <button type="submit">Create server</button>
</form>`,
    { admin, active: "servers", pageTitle: "DCS servers" }
  );
}

// confirm-before-write page for assigning missing webgui control ports
function webguiPortsPage({ admin, proposals, error }) {
  const rows = proposals
    .map((p) => `<tr><td>${escapeHtml(p.server.name)}</td><td>${escapeHtml(p.server.instance_name)}</td><td>${p.proposedPort}</td></tr>`)
    .join("");

  // one hidden instance_name/port pair per reviewed row, so confirm
  // can refuse instead of silently recomputing a changed proposal
  // see docs/Why.md#why-does-webgui-ports-confirm-use-hidden-fields-instead-of-a-signed-token
  const hiddenFields = proposals
    .map((p) => `<input type="hidden" name="instance_name" value="${escapeHtml(p.server.instance_name)}"><input type="hidden" name="port" value="${p.proposedPort}">`)
    .join("");

  const body = `${error ? `<p class="error">${escapeHtml(error)}</p>` : ""}
${
  proposals.length === 0
    ? `<p>Every configured server already has a webgui control port. Nothing to do.</p>`
    : `<p>These servers have no <code>webgui_port</code> in their <code>Config\\autoexec.cfg</code> yet. Confirming will create or append that line on the physical host via the mission-agent — existing config content is preserved either way.</p>
<table>
  <thead><tr><th>Server</th><th>Instance</th><th>Proposed port</th></tr></thead>
  <tbody>${rows}</tbody>
</table>
<form method="post" action="/admin/servers/webgui-ports/confirm">
  ${hiddenFields}
  <button type="submit">Confirm and assign these ports</button>
</form>`
}`;

  return layout(`Webgui ports — DCS Control Panel`, body, { admin, active: "servers", pageTitle: "Assign webgui control ports" });
}

// confirm-before-write page for replacing webgui-static/ from a real install
function webguiSyncPage({ admin, servers, error, notice }) {
  const withPath = servers.filter((s) => s.dcs_install_path);
  const options = withPath
    .map((s) => `<option value="${s.id}">${escapeHtml(s.name)} (${escapeHtml(s.dcs_install_path)})</option>`)
    .join("");

  const body = `${error ? `<p class="error">${escapeHtml(error)}</p>` : ""}
${notice ? `<p>${escapeHtml(notice)}</p>` : ""}
<p>Pulls the real webgui SPA straight out of a DCS World Server install already on the host (<code>&lt;install path&gt;\\WebGUI</code>) and replaces <code>webgui-static/</code> with it — no manual copying needed. This fully replaces the currently-served bundle for every server; it's used to serve <code>/s/&lt;slug&gt;/</code> for all of them, not just the one picked below.</p>
${
  withPath.length === 0
    ? `<p>No server has a DCS install path set yet. Add one from <a href="/admin/servers">Manage servers</a> first.</p>`
    : `<form method="post" action="/admin/servers/webgui-sync/confirm">
  <label>Sync from
    <select name="server_id" required>${options}</select>
  </label>
  <button type="submit">Sync webgui-static/ now</button>
</form>`
}`;

  return layout("Sync webgui — DCS Control Panel", body, { admin, active: "servers", pageTitle: "Sync webgui bundle" });
}

// human-readable file size
function formatBytes(bytes) {
  if (bytes < 1024) return `${bytes} B`;
  const units = ["KB", "MB", "GB"];
  let value = bytes;
  let unit = -1;
  do {
    value /= 1024;
    unit++;
  } while (value >= 1024 && unit < units.length - 1);
  return `${value.toFixed(1)} ${units[unit]}`;
}

// the mission table, selection checkboxes shared by download and delete
function missionListSection(server, access, missions) {
  const slug = encodeURIComponent(server.slug);
  const canSelect = access.canDownload || access.canDelete;
  const colCount = 3 + (canSelect ? 1 : 0);

  // download is the shared form's default action, delete overrides
  // it via formaction on that one button, same trick as the accounts table
  const rows = missions.length
    ? missions
        .map(
          (m) => `<tr>
        ${canSelect ? `<td class="mission-select"><input type="checkbox" form="mission-form" name="mission" value="${escapeHtml(m.name)}"></td>` : ""}
        <td>${escapeHtml(m.name)}</td>
        <td class="mission-size">${formatBytes(m.size)}</td>
        <td class="mission-date">${escapeHtml(m.modifiedAt.slice(0, 16).replace("T", " "))}</td>
      </tr>`
        )
        .join("")
    : `<tr><td colspan="${colCount}">No missions on this server yet.</td></tr>`;

  const actions = [
    access.canDownload ? `<button type="submit" form="mission-form">Download selected</button>` : "",
    access.canDelete ? `<button type="submit" form="mission-form" formaction="/s/${slug}/missions/trash" class="destructive">Delete selected</button>` : "",
  ]
    .filter(Boolean)
    .join("");

  return `<h2>Missions</h2>
${canSelect ? `<form id="mission-form" class="row-form" method="post" action="/s/${slug}/missions/${access.canDownload ? "download" : "trash"}"></form>` : ""}
<table>
  <thead><tr>
    ${canSelect ? "<th></th>" : ""}
    <th>Name</th><th>Size</th><th>Modified</th>
  </tr></thead>
  <tbody>${rows}</tbody>
</table>
${actions ? `<div class="mission-actions">${actions}</div>` : ""}`;
}

// the trash table: restore-only, gated by the same permission as trash itself
function missionTrashSection(server, trash) {
  const slug = encodeURIComponent(server.slug);

  const rows = trash.length
    ? trash
        .map(
          (t) => `<tr>
        <td class="mission-select"><input type="checkbox" form="trash-form" name="trash" value="${escapeHtml(t.trashName)}"></td>
        <td>${escapeHtml(t.name)}</td>
        <td class="mission-size">${formatBytes(t.size)}</td>
        <td class="mission-date">${escapeHtml(t.trashedAt.slice(0, 16).replace("T", " "))}</td>
      </tr>`
        )
        .join("")
    : `<tr><td colspan="4">Trash is empty.</td></tr>`;

  return `<h2>Trash</h2>
<form id="trash-form" class="row-form" method="post" action="/s/${slug}/missions/trash/restore"></form>
<table>
  <thead><tr><th></th><th>Name</th><th>Size</th><th>Trashed</th></tr></thead>
  <tbody>${rows}</tbody>
</table>
<div class="mission-actions"><button type="submit" form="trash-form">Restore selected</button></div>`;
}

// a server's mission list plus its own upload form, per-permission
function missionsPage({ admin, server, access = {}, missions = [], trash = [], error, notice }) {
  const uploadForm = access.canUpload
    ? `<h2>Upload mission</h2>
<form method="post" action="/s/${encodeURIComponent(server.slug)}/missions/upload" enctype="multipart/form-data">
  <label>Mission file (.miz) <input type="file" name="mission" accept=".miz" required></label>
  <button type="submit">Upload</button>
</form>`
    : "";

  return layout(
    `Missions — ${server.name}`,
    `${error ? `<p class="error">${escapeHtml(error)}</p>` : ""}
${notice ? `<p>${escapeHtml(notice)}</p>` : ""}
${access.canView || access.canDownload || access.canDelete ? missionListSection(server, access, missions) : ""}
${uploadForm}
${access.canDelete ? missionTrashSection(server, trash) : ""}`,
    { admin, active: "dashboard", pageTitle: `Missions — ${server.name}` }
  );
}

// the channel selector on the update page, automatic names what it
// currently resolves to
// see docs/Why.md#why-do-update-channels-use-a-signed-record-instead-of-the-version-suffix
function channelForm(channelState) {
  const label = (channel) => channel.charAt(0).toUpperCase() + channel.slice(1);
  const options = [
    { value: "", text: `Automatic (currently ${channelState.channel})` },
    { value: "alpha", text: "Alpha" },
    { value: "beta", text: "Beta" },
    { value: "stable", text: "Stable" },
  ]
    .map((o) => `<option value="${o.value}"${o.value === channelState.setting ? " selected" : ""}>${escapeHtml(o.text)}</option>`)
    .join("");
  // case: no channel record was published, every gate follows the newest release
  const hint = channelState.available.length
    ? `Alpha takes every release, beta takes beta and stable, stable takes only stable. Switching never installs an older version, the gate stays where it is until something newer is offered. Automatic follows the most mature channel that has a release, so it leaves alpha once a beta exists. Now: ${escapeHtml(label(channelState.channel))}.`
    : `No channel record has been published yet, so every install follows the newest release whatever its channel.`;
  return `<form method="post" action="/admin/update/channel">
  <label>Update channel <select name="channel">${options}</select></label>
  <button type="submit">Save</button>
  <p class="hint">${hint}</p>
</form>`;
}

// section: restart page

// the one line telling what a server's restart is doing right now
function restartStatusSection(status) {
  // case: the agent could not be asked, or is too old to know restarts
  if (status.unsupported) return `<p class="error">The mission agent on the DCS host is too old for restarts. Update it first.</p>`;
  if (status.unreachable) return `<p class="error">Could not reach the mission agent: ${escapeHtml(status.unreachable)}</p>`;
  // case: a countdown is running
  if (status.state === "counting") {
    const minutes = Math.floor(status.secondsLeft / 60);
    const seconds = status.secondsLeft % 60;
    return `<p><strong>Restart in progress:</strong> <span id="restart-left">${minutes}m ${String(seconds).padStart(2, "0")}s</span> left, asked by ${escapeHtml(status.requestedBy)}.</p>`;
  }
  // case: the last line went out, the server is being stopped
  if (status.state === "restarting") return `<p><strong>Stopping the server now.</strong></p>`;
  // case: the last countdown ended, show how
  if (status.state === "restarted") return `<p>Last restart: ${escapeHtml(status.result)}</p>`;
  if (status.state === "cancelled") return `<p>Last restart: ${escapeHtml(status.result)}</p>`;
  if (status.state === "failed") return `<p class="error">Last restart failed: ${escapeHtml(status.result)}</p>`;
  return "";
}

// the state dot, its text and the player count of one server, from the status route's shape
function serverStateLine(state) {
  if (!state) return "";
  const color = ["green", "yellow", "orange", "red", "grey"].includes(state.color) ? state.color : "grey";
  const players =
    typeof state.players === "number"
      ? ` <span class="player-count">${state.players}${typeof state.maxPlayers === "number" ? ` / ${state.maxPlayers}` : ""} players</span>`
      : "";
  return `<p class="state-line"><span class="status-dot status-${color}" aria-hidden="true"></span> <strong>${escapeHtml(state.text)}</strong>${players}</p>`;
}

// a server's restart page: status, the red button with its confirm dialog, cancel
function restartPage({ admin, server, status = { state: "idle" }, serverState = null, others = [], texts, error, notice }) {
  const slug = encodeURIComponent(server.slug);
  const busy = status.state === "counting" || status.state === "restarting";
  const canStart = !status.unsupported && !status.unreachable && !busy;

  const otherBoxes = others.length
    ? `<fieldset class="restart-others"><legend>Restart these servers too</legend>${others
        .map((o) => `<label><input type="checkbox" name="also" value="${escapeHtml(o.slug)}"> ${escapeHtml(o.name)}</label>`)
        .join("")}</fieldset>`
    : "";

  const dialog = canStart
    ? `<button type="button" class="destructive" id="restart-open">Restart server…</button>
<dialog id="restart-dialog">
  <form method="post" action="/s/${slug}/restart">
    <h2>Restart ${escapeHtml(server.name)}?</h2>
    <p>This stops the server for everyone on it. The scheduled task starts it again.</p>
    <label>Minutes until the restart (0 to 240)
      <input type="number" name="delay" min="0" max="240" step="1" value="10" required>
    </label>
    <label>Warning, {time} becomes the time left
      <input type="text" name="warn" maxlength="200" required value="${escapeHtml(texts.warn)}">
    </label>
    <label>Last line before the stop
      <input type="text" name="now" maxlength="200" required value="${escapeHtml(texts.now)}">
    </label>
    <label>Line when the restart is cancelled
      <input type="text" name="cancelled" maxlength="200" required value="${escapeHtml(texts.cancelled)}">
    </label>
    <p class="hint">Edited lines become the new defaults.</p>
    ${otherBoxes}
    <div class="dialog-actions">
      <button type="submit" class="destructive">Restart</button>
      <button type="button" id="restart-close">Back</button>
    </div>
  </form>
</dialog>
<script>
(function () {
  var dialog = document.getElementById("restart-dialog");
  document.getElementById("restart-open").addEventListener("click", function () { dialog.showModal(); });
  document.getElementById("restart-close").addEventListener("click", function () { dialog.close(); });
})();
</script>`
    : "";

  const cancel =
    status.state === "counting"
      ? `<form method="post" action="/s/${slug}/restart/cancel"><button type="submit">Cancel the restart</button></form>
<script>setTimeout(function () { location.reload(); }, 5000);</script>`
      : status.state === "restarting"
        ? `<script>setTimeout(function () { location.reload(); }, 3000);</script>`
        : "";

  return layout(
    `Restart — ${server.name}`,
    `${error ? `<p class="error">${escapeHtml(error)}</p>` : ""}
${notice ? `<p>${escapeHtml(notice)}</p>` : ""}
${serverStateLine(serverState)}
${restartStatusSection(status)}
${cancel}
${dialog}`,
    { admin, active: "dashboard", pageTitle: `Restart — ${server.name}` }
  );
}

// the software-update tab: current version, last check, update button
function updatePage({ admin, currentVersion, updateState, channelState, error, notice }) {
  const hasUpdate = Boolean(updateState.available_version);
  const checkedLabel = updateState.last_checked_at ? `${updateState.last_checked_at.slice(0, 16).replace("T", " ")} UTC` : "never";

  const body = `${error ? `<p class="error">${escapeHtml(error)}</p>` : ""}
${notice ? `<p>${escapeHtml(notice)}</p>` : ""}
<p>Running version <strong>${escapeHtml(currentVersion)}</strong>. Last checked: ${escapeHtml(checkedLabel)}.</p>
${channelForm(channelState)}
<form method="post" action="/admin/update/check">
  <button type="submit">Check now</button>
</form>
${
  hasUpdate
    ? `<p>A new version is available: <strong>${escapeHtml(updateState.available_version)}</strong>. <a href="${escapeHtml(updateState.changelog_url || "")}" target="_blank" rel="noopener">Changelog</a></p>
${updateState.needs_service_update ? `<p class="error">This release needs a manual service-config change (systemd unit / NSSM install.ps1) before or after updating — check the changelog for specifics. The A/B swap alone can't apply it.</p>` : ""}
<form method="post" action="/admin/update">
  <p>Updates both this auth-gate and the mission-agent, staged into the idle slot, then restarts into it. Rolls back automatically on crash.</p>
  <button type="submit">Update now</button>
</form>`
    : `<p>You're running the latest version of the ${escapeHtml(channelState.channel)} channel. Checked automatically once an hour.</p>`
}`;

  return layout("Update — DCS Control Panel", body, { admin, active: "update", pageTitle: "Software update" });
}

// where each issue's link points, this repo's own docs/ at a fixed
// branch, since the app never serves docs/ itself
const DOCS_BASE_URL = "https://github.com/SpurGetreide54/dcs-webgui-auth-gate/blob/master/docs/";

// one issue row: severity color, a muted border once already seen
function diagIssueRow(issue) {
  return `<div class="diag-issue diag-${issue.severity} ${issue.seen ? "diag-seen" : ""}">
    <p>${escapeHtml(issue.message)}</p>
    <p><a href="${DOCS_BASE_URL}${issue.link}" target="_blank" rel="noopener">More info</a></p>
  </div>`;
}

// the diagnostics tab: every currently-active issue, or "all clear"
function diagPage({ admin, issues, error, notice }) {
  const rollbackActive = issues.some((i) => i.key === "rollback");

  const body = `${error ? `<p class="error">${escapeHtml(error)}</p>` : ""}
${notice ? `<p>${escapeHtml(notice)}</p>` : ""}
${
  issues.length === 0
    ? `<p class="diag-all-clear">All clear.</p>`
    : `${issues.map(diagIssueRow).join("")}
${
  rollbackActive
    ? `<form method="post" action="/admin/diag/dismiss-rollback">
  <button type="submit">Dismiss the rollback notice</button>
</form>`
    : ""
}`
}`;

  return layout("Diagnostics — DCS Control Panel", body, { admin, active: "diag", pageTitle: "Diagnostics" });
}

// the site-wide settings toggles
function settingsPage({ admin, pinUpdateNav, pinDiagNav, staleMultiplier, error, notice }) {
  const body = `${error ? `<p class="error">${escapeHtml(error)}</p>` : ""}
${notice ? `<p>${escapeHtml(notice)}</p>` : ""}
<form method="post" action="/admin/settings">
  <label><input type="checkbox" name="pin_update_nav" value="1" ${pinUpdateNav ? "checked" : ""}> Always show Update in the sidebar</label>
  <label><input type="checkbox" name="pin_diag_nav" value="1" ${pinDiagNav ? "checked" : ""}> Always show Diagnostics in the sidebar</label>
  <label>Flag the update check as failing after this many missed hourly
    checks in a row
    <input type="number" name="update_check_stale_multiplier" min="1" step="1" value="${escapeHtml(String(staleMultiplier))}">
  </label>
  <button type="submit">Save</button>
</form>`;

  return layout("Settings — DCS Control Panel", body, { admin, active: "settings", pageTitle: "Settings" });
}

const LOG_WINDOW_LABELS = { "15m": "Last 15 minutes", "1h": "Last hour", "6h": "Last 6 hours", "24h": "Last 24 hours", all: "All" };

// the merged auth-gate/agent log timeline, oldest at top like a chat
// see docs/Why.md#why-does-the-logs-page-merge-both-sources-into-one-timeline
function logsPage({ admin, entries, agentError, filters }) {
  const { sources, since, verbose } = filters;

  const filterForm = `<form method="get" action="/admin/logs#latest" class="log-filters">
  <div class="log-filter-group">
    <label><input type="checkbox" name="source" value="app" ${sources.has("app") ? "checked" : ""}> Auth-gate</label>
    <label><input type="checkbox" name="source" value="agent" ${sources.has("agent") ? "checked" : ""}> Agent</label>
  </div>
  <div class="log-filter-group">
    <label>Since
      <select name="since">
        ${Object.entries(LOG_WINDOW_LABELS)
          .map(([key, label]) => `<option value="${key}" ${since === key ? "selected" : ""}>${escapeHtml(label)}</option>`)
          .join("")}
      </select>
    </label>
  </div>
  <div class="log-filter-group">
    <label title="Step-by-step detail, e.g. each stage of a self-update — hidden by default, since it's only useful when something's actually stuck.">
      <input type="checkbox" name="verbose" value="1" ${verbose ? "checked" : ""}> Verbose
    </label>
  </div>
  <button type="submit">Apply filters</button>
</form>`;

  const rows = entries.length
    ? entries
        .map((e) => {
          const time = e.t ? escapeHtml(e.t.replace("T", " ").slice(0, 19)) : "";
          const sourceLabel = e.source === "agent" ? "agent" : "auth-gate";
          return `<div class="log-row level-${escapeHtml(e.level)}">
    <span class="log-time">${time}</span>
    <span class="log-badge source-${escapeHtml(e.source)}">${escapeHtml(sourceLabel)}</span>
    <span class="log-msg">${escapeHtml(e.msg)}</span>
  </div>`;
        })
        .join("")
    : `<p>No log entries match the current filters.</p>`;

  const body = `${agentError ? `<p class="error">${escapeHtml(agentError)}</p>` : ""}
${filterForm}
<div class="log-entries">
  ${rows}
  <a id="latest"></a>
</div>
<p><a href="/admin/logs#latest">Refresh</a></p>`;

  return layout("Logs — DCS Control Panel", body, { admin, active: "logs", pageTitle: "Logs" });
}

// expose every page-render function and the shared escaper to callers
module.exports = {
  escapeHtml,
  layout,
  serverStateLine,
  loginPage,
  setupPage,
  dashboardPage,
  accountsPage,
  invitePage,
  inviteExpiredPage,
  serversPage,
  webguiPortsPage,
  webguiSyncPage,
  missionsPage,
  restartPage,
  updatePage,
  diagPage,
  settingsPage,
  logsPage,
};
