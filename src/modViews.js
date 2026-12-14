// the pages of the mod library and of each server's mods
// see docs/Why.md#why-does-the-agent-keep-mods-in-one-library-and-link-them-into-servers

const { layout, escapeHtml, serverStateLine } = require("./views");
const { typeOfPath, kindLabel } = require("./modType");

// section: shared pieces

// the notice both pages carry, a mod is code that runs on the dcs host
const CODE_WARNING =
  "A mod can run code on the DCS host, and all servers on it run as one Windows user. " +
  "Permissions here do not keep one server's mods away from another's.";

// a problem with the agent, shown in place of the page body
function problemBox(problem) {
  return `<p class="error">${escapeHtml(problem)}</p>`;
}

// the error and notice lines every page starts with
function flashLines({ error, notice }) {
  return `${error ? `<p class="error">${escapeHtml(error)}</p>` : ""}${notice ? `<p>${escapeHtml(notice)}</p>` : ""}`;
}

// section: the library page

// the rows under a version that let a folder move to another place, none when the version has no folder
function folderRows(modUrl, v) {
  if (!v.folders || v.folders.length === 0) return "";
  const off = v.enabledOn.length === 0;
  const items = v.folders
    .map(
      (folder) => `<div class="folder-row"><form method="post" action="/admin/mods/${modUrl}/versions/${encodeURIComponent(v.id)}/folder" class="inline-form">
        <input type="hidden" name="from" value="${escapeHtml(folder)}">
        <input type="text" name="to" value="${escapeHtml(folder)}" maxlength="200" aria-label="New place of ${escapeHtml(folder)}">
        <button type="submit" ${off ? "" : 'disabled title="Switch it off on every server first"'}>Move folder</button>
      </form></div>`
    )
    .join("");
  return `<tr><td colspan="3"><div class="hint">Where version ${escapeHtml(v.id)} puts its folders on a server:</div>${items}</td></tr>`;
}

// the form that folds a version of this mod into a version of another, empty when there is no other mod
function mergeForm(mod, allMods) {
  const targets = allMods
    .filter((other) => other.id !== mod.id)
    .flatMap((other) => other.versions.map((v) => `<option value="${escapeHtml(other.id)}|${escapeHtml(v.id)}">${escapeHtml(other.name)} (${escapeHtml(other.id)}) version ${escapeHtml(v.id)}</option>`));
  if (targets.length === 0 || mod.versions.length === 0) return "";
  const versions = mod.versions.map((v) => `<option value="${escapeHtml(v.id)}">${escapeHtml(v.id)}</option>`).join("");
  const sure = `Merge this mod into the chosen one? Both versions must be off on every server and the server stopped. The files move, and this mod is gone when no other version is left.`;
  return `<form method="post" action="/admin/mods/${encodeURIComponent(mod.id)}/merge" class="inline-form" onsubmit="return confirm(${escapeHtml(JSON.stringify(sure))})">
    <label>Merge version <select name="version">${versions}</select> into <select name="target">${targets.join("")}</select></label>
    <button type="submit">Merge</button>
  </form>`;
}

// the library, one card per mod: a read view, and the form view for the one mod being edited
// servers are rows with id, name and instance_name, assignments maps a mod id to a set of server ids
// editId names the mod in edit mode, none or an unknown id shows every card as a read view
function modLibraryPage({ admin, library, downloads = false, problem, servers, assignments, editId = null, error, notice }) {
  const nameOfInstance = new Map(servers.map((s) => [s.instance_name, s.name]));

  // the name and the id with one button at the right, Edit in the read view and Done in the edit view
  const cardHead = (mod, button) => `<div class="mod-card-head">
    <h2>${escapeHtml(mod.name)} <span class="hint">${escapeHtml(mod.id)}</span></h2>
    ${button}
  </div>`;

  // the card of a mod that is not being edited, nothing on it changes anything but delete version
  const readCard = (mod) => {
    const modUrl = encodeURIComponent(mod.id);
    const assigned = assignments.get(mod.id) || new Set();
    const rows = mod.versions
      .map((v) => {
        const on = v.enabledOn.map((i) => escapeHtml(nameOfInstance.get(i) || i)).join(", ");
        const download = downloads ? `<form method="get" action="/admin/mods/${modUrl}/versions/${encodeURIComponent(v.id)}/download" class="inline-form"><button type="submit">Download</button></form>` : "";
        return `<tr>
          <td>${escapeHtml(v.id)}</td>
          <td>${on || "nowhere"}</td>
          <td class="mod-spacer"></td>
          <td class="mod-actions">${download}</td>
          <td class="mod-actions"><form method="post" action="/admin/mods/${modUrl}/versions/${encodeURIComponent(v.id)}/delete" class="inline-form">
            <button type="submit" class="destructive" ${v.enabledOn.length ? 'disabled title="Switch it off on every server first"' : ""}>Delete version</button>
          </form></td>
        </tr>`;
      })
      .join("");
    const serverNames = servers.filter((s) => assigned.has(s.id)).map((s) => escapeHtml(s.name)).join(", ");
    // the folders of the newest version, the one a switch-on picks first
    const newest = mod.versions.at(-1);
    // an agent from before the folder list sends none
    const paths = newest && (newest.folders || []).length ? newest.folders.map(escapeHtml).join(", ") : "no folder";
    const edit = `<form method="get" action="/admin/mods" class="inline-form"><input type="hidden" name="edit" value="${escapeHtml(mod.id)}"><button type="submit" class="neutral">Edit</button></form>`;
    return `<section class="mod-card">
  ${cardHead(mod, edit)}
  <table>
    <thead><tr><th>Version</th><th>On for</th><th class="mod-spacer"></th><th></th><th></th></tr></thead>
    <tbody>${rows || '<tr><td colspan="5">No version.</td></tr>'}</tbody>
  </table>
  <p class="hint mod-line">Servers: ${serverNames || "no server"}</p>
  <p class="hint mod-line">Installs to: ${paths}</p>
</section>`;
  };

  // the card of the one mod in edit mode, every form that changes the mod is here
  const editCard = (mod) => {
    const modUrl = encodeURIComponent(mod.id);
    const assigned = assignments.get(mod.id) || new Set();
    const versionRows = mod.versions
      .map((v) => {
        const on = v.enabledOn.map((i) => escapeHtml(nameOfInstance.get(i) || i)).join(", ");
        return `<tr>
          <td>${escapeHtml(v.id)}</td>
          <td>${on || "nowhere"}</td>
          <td class="mod-actions">${downloads ? `<form method="get" action="/admin/mods/${modUrl}/versions/${encodeURIComponent(v.id)}/download" class="inline-form"><button type="submit">Download</button></form>` : ""}<form method="post" action="/admin/mods/${modUrl}/versions/${encodeURIComponent(v.id)}/delete" class="inline-form">
            <input type="hidden" name="edit" value="1">
            <button type="submit" class="destructive" ${v.enabledOn.length ? 'disabled title="Switch it off on every server first"' : ""}>Delete version</button>
          </form></td>
        </tr>${folderRows(modUrl, v)}`;
      })
      .join("");
    const boxes = servers
      .map((s) => `<label><input type="checkbox" name="server" value="${s.id}" ${assigned.has(s.id) ? "checked" : ""}> ${escapeHtml(s.name)}</label>`)
      .join("");
    const anyOn = mod.versions.some((v) => v.enabledOn.length);
    const done = '<form method="get" action="/admin/mods" class="inline-form"><button type="submit" class="neutral">Done</button></form>';
    return `<section class="mod-card">
  ${cardHead(mod, done)}
  <form method="post" action="/admin/mods/${modUrl}/rename" class="inline-form">
    <input type="text" name="name" value="${escapeHtml(mod.name)}" maxlength="100" aria-label="Name of ${escapeHtml(mod.id)}">
    <button type="submit">Rename</button>
  </form>
  <table>
    <thead><tr><th>Version</th><th>On for</th><th></th></tr></thead>
    <tbody>${versionRows || '<tr><td colspan="3">No version.</td></tr>'}</tbody>
  </table>
  <form method="post" action="/admin/mods/${modUrl}/assign">
    <fieldset><legend>Servers that may use this mod</legend>${boxes || "<p>There is no server yet.</p>"}</fieldset>
    <p class="hint">Taking a server off the list switches the mod off there.</p>
    <button type="submit">Save servers</button>
  </form>
  ${mergeForm(mod, library.mods)}
  <form method="post" action="/admin/mods/${modUrl}/delete">
    <button type="submit" class="destructive" ${anyOn ? 'disabled title="Switch it off on every server first"' : ""}>Delete mod and all versions</button>
  </form>
</section>`;
  };

  const cards = (library ? library.mods : []).map((mod) => (mod.id === editId ? editCard(mod) : readCard(mod))).join("");

  const body = problem
    ? problemBox(problem)
    : cards || "<p>The library is empty. On a server's Mods page, a mod installed by hand can be moved into the library.</p>";

  return layout(
    "Mod library — DCS Control Panel",
    `${flashLines({ error, notice })}
<div class="mods-header">
  <p class="hint">${escapeHtml(CODE_WARNING)}</p>
  <form method="get" action="/admin/mods/install" class="inline-form"><button type="submit">Install a mod</button></form>
</div>
${body}`,
    { admin, active: "mods", pageTitle: "Mod library" }
  );
}

// section: the page of one server

// the mods of one server: assigned ones with their switch, and folders put there by hand
// mods are the assigned library mods with .on set to the running version or null
function serverModsPage({ admin, server, mods, missing, handInstalled, pending = [], downloads = false, canRestart = false, restartNeeded = false, serverState = null, problem, error, notice }) {
  const libraryLink = admin.can_manage_mod_library ? ' <a href="/admin/mods">Open the mod library</a> to assign mods to servers.' : "";
  const slug = encodeURIComponent(server.slug);

  const rows = mods
    .map((mod) => {
      const options = mod.versions
        .map((v) => `<option value="${escapeHtml(v.id)}" ${v.id === (mod.on || mod.versions.at(-1)?.id) ? "selected" : ""}>${escapeHtml(v.id)}</option>`)
        .join("");
      const status = mod.on ? `On, version ${escapeHtml(mod.on)}` : "Off";
      const switchLabel = mod.on ? "Switch version" : "Switch on";
      const picker = mod.versions.length
        ? `<form method="post" action="/s/${slug}/mods/enable" class="inline-form">
            <input type="hidden" name="mod_id" value="${escapeHtml(mod.id)}">
            <select name="version" aria-label="Version of ${escapeHtml(mod.name)}">${options}</select>
            <button type="submit">${switchLabel}</button>
          </form>`
        : "<em>No version in the library</em>";
      const off = mod.on
        ? `<form method="post" action="/s/${slug}/mods/disable" class="inline-form">
            <input type="hidden" name="mod_id" value="${escapeHtml(mod.id)}">
            <button type="submit">Switch off</button>
          </form>`
        : "";
      // a download form with its own version picker, shown only when the agent allows downloads
      const download = downloads && mod.versions.length
        ? `<form method="get" action="/s/${slug}/mods/${encodeURIComponent(mod.id)}/download" class="inline-form">
            <select name="version" aria-label="Version of ${escapeHtml(mod.name)} to download">${options}</select>
            <button type="submit">Download</button>
          </form>`
        : "";
      return `<tr>
        <td>${escapeHtml(mod.name)}</td>
        <td>${status}</td>
        <td class="mod-actions">${picker}${off}</td>
        ${downloads ? `<td class="mod-actions">${download}</td>` : ""}
        <td class="mod-actions mod-remove">
          <form method="post" action="/s/${slug}/mods/remove" class="inline-form" onsubmit="return confirm(${escapeHtml(JSON.stringify(`Remove ${mod.name} from this server? It is switched off here and stays in the library. Only a library admin can assign it to this server again.`))})">
            <input type="hidden" name="mod_id" value="${escapeHtml(mod.id)}">
            <button type="submit" class="destructive">Remove from this server</button>
          </form>
        </td>
      </tr>`;
    })
    .join("");

  // the download column exists only when the agent allows downloads
  const columns = downloads ? 5 : 4;
  const missingRows = missing
    .map((id) => `<tr><td>${escapeHtml(id)}</td><td colspan="${columns - 1}">Assigned, but no longer in the library.</td></tr>`)
    .join("");

  const handRows = handInstalled
    .map(
      (h) => `<tr>
        <td>${handInstalled.length > 1 ? `<input type="checkbox" name="rel" value="${escapeHtml(h.rel)}" form="adopt-several" aria-label="Tick ${escapeHtml(h.rel)} for one move"> ` : ""}${escapeHtml(h.rel)}</td>
        <td><form method="post" action="/s/${slug}/mods/adopt" class="inline-form">
          <input type="hidden" name="rel" value="${escapeHtml(h.rel)}">
          <input type="text" name="mod_id" value="${escapeHtml(h.suggestedId)}" maxlength="64" aria-label="Library name for ${escapeHtml(h.rel)}">
          <button type="submit">Move into the library</button>
        </form></td>
      </tr>`
    )
    .join("");

  // the folders that wait for a restart, each with its own cancel
  const pendingRows = pending
    .map(
      (p) => `<tr>
        <td>${p.rels.map(escapeHtml).join("<br>")}</td>
        <td>${escapeHtml(p.modId)}</td>
        <td>${p.lastError ? `Waiting. Last try: ${escapeHtml(p.lastError)}` : "Waiting for the next restart"}</td>
        <td><form method="post" action="/s/${slug}/mods/pending/cancel" class="inline-form">
          <input type="hidden" name="rel" value="${escapeHtml(p.rels[0])}">
          <button type="submit">Cancel</button>
        </form></td>
      </tr>`
    )
    .join("");

  const body = problem
    ? problemBox(problem)
    : `<table>
  <thead><tr><th>Mod</th><th>State</th><th></th>${downloads ? "<th></th>" : ""}<th></th></tr></thead>
  <tbody>${rows}${missingRows || ""}${rows || missingRows ? "" : `<tr><td colspan="${columns}">No mod is assigned to this server. A library admin assigns mods.${libraryLink}</td></tr>`}</tbody>
</table>
${
  handInstalled.length
    ? `<h2>Installed by hand</h2>
<p class="hint">These folders were put on the server directly. Moving one into the library keeps it working and lets you switch it off and on. A folder that the running server has open cannot move at once, it waits for the next restart.</p>
<table><thead><tr><th>Folder</th><th></th></tr></thead><tbody>${handRows}</tbody></table>${
        handInstalled.length > 1
          ? `<form id="adopt-several" method="post" action="/s/${slug}/mods/adopt" class="inline-form below-table">
  <span class="hint">One mod can sit in several folders, such as one under Mods and one under CoreMods. Tick them above and move them as one mod.</span>
  <input type="text" name="mod_id" maxlength="64" placeholder="Library name, optional" aria-label="Library name for the ticked folders">
  <button type="submit">Move the ticked folders into the library as one mod</button>
</form>`
          : ""
      }`
    : ""
}${
  pending.length
    ? `<h2>Waiting for the next restart</h2>
<p class="hint">The running server has these folders open, so Windows will not move them now. They move into the library under the name shown once the server has stopped, a restart from this site does that.${canRestart ? ` <a href="/s/${slug}/restart">Open the restart page.</a>` : ""} If you stopped the server by hand, press Try now.</p>
<table><thead><tr><th>Folder</th><th>Library name</th><th>State</th><th></th></tr></thead><tbody>${pendingRows}</tbody></table>
<form method="post" action="/s/${slug}/mods/pending/apply" class="inline-form below-table"><button type="submit">Try now</button></form>`
    : ""
}`;

  return layout(
    `Mods — ${server.name}`,
    `${flashLines({ error, notice })}
<p class="hint">${escapeHtml(CODE_WARNING)} A change applies to the files at once and reaches the running server after its next restart.</p>
${restartNeeded ? '<p class="notice restart-needed"><strong>A mod change is waiting for a restart.</strong> The server started before the last change, so it still runs the old mods.</p>' : ""}
<div class="mods-header">
  ${serverStateLine(serverState)}
  ${
    canRestart
      ? `<form method="get" action="/s/${slug}/restart" class="restart-hint"><span class="hint">A mod change reaches the running server after a restart.</span><button type="submit" class="destructive">Restart server…</button></form>`
      : ""
  }
</div>
${admin.can_manage_mod_library && !problem ? '<p class="hint">A mod that is not listed here is not assigned to this server. <a href="/admin/mods">Assign it in the mod library.</a></p>' : ""}
${body}`,
    { admin, active: "dashboard", pageTitle: `Mods — ${server.name}` }
  );
}

// section: the install page

// the states of the install job in which work goes on and the page reloads itself
const BUSY_INSTALL_STATES = ["unpacking", "committing"];
const BUSY_LINK_STATES = ["downloading", "working", "needs-login"];

// the script that sends a chosen archive in pieces, the gate keeps nothing and relays each piece
// a piece the agent did not expect is sent again from where the agent says its file ends
function uploadScript() {
  return `<script>
(function () {
  var PIECE = 8 * 1024 * 1024;
  var form = document.getElementById("upload-form");
  if (!form) return;
  var input = document.getElementById("archive-file");
  var button = document.getElementById("upload-button");
  var bar = document.getElementById("upload-progress");
  var note = document.getElementById("upload-note");

  // shows one line of text, never markup
  function say(text) {
    note.textContent = text;
  }

  // sends one piece and answers the agent's reply, with a few tries on a wrong offset
  async function sendPiece(file, offset) {
    var end = Math.min(offset + PIECE, file.size);
    var url = "/admin/mods/install/upload?name=" + encodeURIComponent(file.name) + "&offset=" + offset + "&total=" + file.size;
    var res = await fetch(url, { method: "PUT", headers: { "Content-Type": "application/octet-stream" }, body: file.slice(offset, end), credentials: "same-origin" });
    var data = {};
    try { data = await res.json(); } catch (e) { data = {}; }
    return { status: res.status, data: data };
  }

  // sends the whole file, then tells the install job to take it
  async function upload(file) {
    var offset = 0;
    var retries = 0;
    bar.max = file.size;
    bar.hidden = false;
    while (offset < file.size) {
      var answer = await sendPiece(file, offset);
      // case: the agent has a different length, go on from there
      if (answer.status === 409 && answer.data.code === "bad-offset" && typeof answer.data.size === "number" && retries < 3) {
        retries += 1;
        offset = answer.data.size;
        continue;
      }
      if (answer.status < 200 || answer.status >= 300) throw new Error(answer.data.error || "The upload failed.");
      // case: the agent took nothing, stop instead of sending the same piece again
      if (typeof answer.data.size !== "number" || answer.data.size <= offset) throw new Error("The upload made no progress. Try again.");
      retries = 0;
      offset = answer.data.size;
      bar.value = offset;
      say(Math.round((offset / file.size) * 100) + " %");
    }
    var body = "fileName=" + encodeURIComponent(file.name);
    await fetch("/admin/mods/install/part", { method: "POST", headers: { "Content-Type": "application/x-www-form-urlencoded" }, body: body, credentials: "same-origin" });
    location.href = "/admin/mods/install";
  }

  form.addEventListener("submit", function (event) {
    event.preventDefault();
    var file = input.files[0];
    if (!file) return say("Choose an archive first.");
    button.disabled = true;
    input.disabled = true;
    say("Starting…");
    upload(file).catch(function (err) {
      say(String(err.message || err));
      button.disabled = false;
      input.disabled = false;
    });
  });
})();
</script>`;
}

// the forms that bring an archive into the install, by upload or by link
function addArchiveForms(link) {
  return `<div class="install-add">
  <form id="upload-form" class="install-form">
    <h3>Upload from this computer</h3>
    <label>File <input type="file" id="archive-file" accept=".zip,.7z,.rar" aria-label="Mod archive"></label>
    <progress id="upload-progress" value="0" max="1" hidden></progress>
    <p class="hint" id="upload-note"></p>
    <button type="submit" id="upload-button">Upload</button>
  </form>
  ${linkForm(link)}
</div>
${uploadScript()}`;
}

// the form for a link and whatever the link asked for last
function linkForm(link) {
  const state = link && link.state;
  // case: the link is being fetched, the page shows the progress and reloads
  if (state === "downloading") {
    const percent = link.total ? Math.round((link.received / link.total) * 100) : 0;
    return `<div class="install-form"><h3>Download from a link</h3>
    <progress value="${Number(link.received) || 0}" max="${Number(link.total) || 1}"></progress> ${percent} %
    <form method="post" action="/admin/mods/install/link/cancel"><button type="submit">Cancel the download</button></form></div>`;
  }
  // case: the user has to log in at Nextcloud in a new tab
  if (state === "needs-login") {
    return `<div class="install-form"><h3>Download from a link</h3>
    <p>This link needs a login. <a href="${escapeHtml(link.loginUrl)}" target="_blank" rel="noopener noreferrer">Log in at Nextcloud</a> in the new tab and confirm the connection, then come back. This page goes on by itself.</p>
    <form method="post" action="/admin/mods/install/link/cancel"><button type="submit">Cancel</button></form></div>`;
  }
  if (state === "working") {
    return `<div class="install-form"><h3>Download from a link</h3><p>Working…</p>
    <form method="post" action="/admin/mods/install/link/cancel"><button type="submit">Cancel</button></form></div>`;
  }
  // case: the link asked for a password or a choice, so the page asks it again with the link kept
  const keep = link && link.link ? link.link : "";
  const wantsPassword = state === "needs" && link.needs === "password";
  const choices = state === "needs" && link.needs === "choice" ? link.choices || [] : null;
  const failure = state === "failed" ? `<p class="error">${escapeHtml(link.error || "The link could not be fetched.")}</p>` : "";
  const choiceBox = choices
    ? `<fieldset><legend>The link holds several archives, choose one</legend>${choices
        .map((c, i) => `<label><input type="radio" name="file" value="${escapeHtml(c)}" ${i === 0 ? "checked" : ""}> ${escapeHtml(c)}</label>`)
        .join("")}</fieldset>`
    : "";
  // a Nextcloud share has no user name, only a plain link with basic auth asks for one
  const userBox = wantsPassword && link.linkKind === "share" ? "" : '<label>User name <input type="text" name="user" autocomplete="off"></label>';
  const passwordBox = wantsPassword
    ? `<p>The link needs a password.</p>${userBox}
       <label>Password <input type="password" name="password" autocomplete="off"></label>`
    : "";
  return `<form method="post" action="/admin/mods/install/link" class="install-form">
    <h3>Download from a link</h3>
    ${failure}
    <label>Link <input type="text" inputmode="url" name="link" value="${escapeHtml(keep)}" placeholder="https://…" required maxlength="2000"></label>
    ${passwordBox}${choiceBox}
    <p class="hint">A Nextcloud link, with or without a password or login, or a direct https link to a zip, 7z or rar file.</p>
    <button type="submit">${choices ? "Download the chosen archive" : "Download"}</button>
  </form>`;
}

// the mod and livery folders found inside a structure folder, shown under its row
// each line says where the folder ends up in the server folder, the script keeps it in step with the destination field
function containsList(contains, source, destination, inputName) {
  if (!contains || contains.length === 0) return "";
  const shown = contains
    .slice(0, 8)
    .map((c) => {
      const rest = c.path.slice(source.length);
      const ends = `${destination.replace(/\/+$/, "")}${rest}`;
      return `<li>${escapeHtml(c.kind)} <strong>${escapeHtml(c.name)}</strong> <span class="hint">in the archive ${escapeHtml(c.path)}, ends up at <span class="ends-at" data-rest="${escapeHtml(rest)}">${escapeHtml(ends)}</span></span></li>`;
    })
    .join("");
  const more = contains.length > 8 ? `<li class="hint">and ${contains.length - 8} more</li>` : "";
  return `<ul class="contains" data-for="${escapeHtml(inputName)}">${shown}${more}</ul>`;
}

// keeps the "ends up at" lines of the review in step with the destination fields
function reviewScript() {
  return `<script>
  document.querySelectorAll("ul.contains").forEach(function (list) {
    var input = document.querySelector('input[name="' + list.getAttribute("data-for") + '"]');
    if (!input) return;
    // rewrites each line from the field's value
    function update() {
      list.querySelectorAll(".ends-at").forEach(function (span) {
        span.textContent = input.value.replace(/\\/+$/, "") + span.getAttribute("data-rest");
      });
    }
    input.addEventListener("input", update);
  });
  ${typeOfPath.toString()}
  // shows the type of each row from its destination, a structure row from the mods inside it
  document.querySelectorAll(".kind-cell").forEach(function (cell) {
    var name = cell.getAttribute("data-for");
    var input = document.querySelector('input[name="' + name + '"]');
    var list = document.querySelector('ul.contains[data-for="' + name + '"]');
    if (!input) return;
    // rewrites the cell from the field and the lines under the row
    function update() {
      if (cell.getAttribute("data-structure") === "1") {
        var seen = [];
        Array.prototype.forEach.call(list ? list.querySelectorAll(".ends-at") : [], function (span) {
          var type = typeOfPath(span.textContent);
          if (seen.indexOf(type) === -1) seen.push(type);
        });
        cell.textContent = seen.length ? seen.join(", ") : "files";
        return;
      }
      var type = typeOfPath(input.value);
      cell.textContent = type === "mod" ? cell.getAttribute("data-kind") : type;
    }
    input.addEventListener("input", update);
  });
</script>`;
}

// the review of what the archives hold, with the places to change and the mod's name and version
function reviewForm(install, library, suggested, remembered = {}) {
  const parts = install.parts
    .map((part) => {
      const items = part.items
        .map((item) => {
          // a guess that was not edited gives way to the destination kept for this mod
          const kept = item.guessed ? remembered[item.source || "."] : undefined;
          const destination = kept || item.destination;
          return `<tr>
        <td><input type="checkbox" name="keep-${part.n}-${item.index}" ${item.drop ? "" : "checked"} aria-label="Install ${escapeHtml(item.source || part.name)}"></td>
        <td>${escapeHtml(item.source || "(the files of the archive)")}${containsList(item.contains, item.source, destination, `dest-${part.n}-${item.index}`)}</td>
        <td><span class="kind-cell" data-for="dest-${part.n}-${item.index}" data-structure="${item.kind === "structure" ? 1 : 0}" data-kind="${escapeHtml(item.kind)}">${escapeHtml(kindLabel(item, destination))}</span></td>
        <td><input type="text" name="dest-${part.n}-${item.index}" value="${escapeHtml(destination)}" maxlength="300" aria-label="Destination of ${escapeHtml(item.source || part.name)}">${kept ? ' <span class="hint">remembered</span>' : item.guessed ? ` <span class="hint">guessed${item.reason ? `, ${escapeHtml(item.reason)}` : ""}</span>` : ""}</td>
      </tr>`;
        })
        .join("");
      const loose = part.loose
        .map(
          (l) => `<tr>
        <td>${escapeHtml(l.source)}</td>
        <td><input type="text" name="loose-${part.n}-${l.index}" value="${escapeHtml(l.destination || remembered[l.source] || "")}" maxlength="300" placeholder="leave empty to skip" aria-label="Destination of ${escapeHtml(l.source)}"></td>
      </tr>`
        )
        .join("");
      return `<section class="mod-card">
  <h3>${escapeHtml(part.name)}</h3>
  ${part.wrappers.length ? `<p class="hint">Folders around the content, taken away: ${escapeHtml(part.wrappers.join(" / "))}</p>` : ""}
  ${items ? `<table><thead><tr><th></th><th>In the archive</th><th>Kind</th><th>Goes to (in the server folder)</th></tr></thead><tbody>${items}</tbody></table>` : "<p>Nothing in this archive could be placed by itself.</p>"}
  ${loose ? `<h4>Not placed</h4><p class="hint">Files and folders without a known place. Give one a destination to install it, or leave it empty.</p><table><thead><tr><th>In the archive</th><th>Goes to</th></tr></thead><tbody>${loose}</tbody></table>` : ""}
  ${part.forbidden.length ? `<p class="error">Never installed, these folders are not allowed in a mod: ${escapeHtml(part.forbidden.join(", "))}</p>` : ""}
</section>`;
    })
    .join("");
  const ids = (library ? library.mods : []).map((m) => `<option value="${escapeHtml(m.id)}">${escapeHtml(m.name)}</option>`).join("");
  return `<form method="post" action="/admin/mods/install/review" class="install-form" id="review-form">
  ${parts}
  <h3>Put it into the library</h3>
  <label>Mod id <input type="text" name="mod_id" value="${escapeHtml(suggested)}" list="existing-mods" maxlength="64" required pattern="[A-Za-z0-9][A-Za-z0-9_.\\-]{0,63}"></label>
  <datalist id="existing-mods">${ids}</datalist>
  <label>Name shown <input type="text" name="name" maxlength="100" placeholder="same as the id"></label>
  <label>Version <input type="text" name="version" value="1" maxlength="64" required pattern="[A-Za-z0-9][A-Za-z0-9_.\\-]{0,63}"></label>
  <p class="hint">An id that is in the library already adds a new version to that mod, and its name stays. A version is never overwritten.</p>
  <label class="check"><input type="checkbox" name="remember" value="1" checked> Remember these destinations for this mod</label>
  <div class="form-actions">
    <button type="submit" name="action" value="install">Install</button>
  </div>
</form>
${reviewScript()}`;
}

// the install page: start, add archives, review, finish
// install is the agent's job status, link is the agent's link status, library may be null
function installPage({ admin, install, link, library, suggested, remembered = {}, problem, error, notice }) {
  const state = install ? install.state : "idle";
  const busy = BUSY_INSTALL_STATES.includes(state) || (link && BUSY_LINK_STATES.includes(link.state));
  const open = ["waiting", "review", "unpacking", "committing"].includes(state);
  let body;
  // case: the agent cannot be asked
  if (problem) body = problemBox(problem);
  // case: no install is open
  else if (!open) {
    body = `${install && install.result ? `<p>${escapeHtml(install.result)}</p>` : ""}${install && install.lastError ? `<p class="error">${escapeHtml(install.lastError)}</p>` : ""}
<form method="post" action="/admin/mods/install/start">
  <p>An install takes one or more archives, shows what they hold, and puts them into the library as one version of one mod. Only one install can be open at a time.</p>
  <button type="submit">Start an install</button>
</form>`;
  } else {
    const errorLine = install.lastError ? `<p class="error">${escapeHtml(install.lastError)}</p>` : "";
    const unpacking = state === "unpacking" ? "<p>Unpacking the archive…</p>" : state === "committing" ? "<p>Putting the mod into the library…</p>" : "";
    const parts = install.parts.length
      ? `<h3>Archives in this install</h3><ul>${install.parts
          .map(
            (p) => `<li>${escapeHtml(p.name)} <form method="post" action="/admin/mods/install/remove-part" class="inline-form"><input type="hidden" name="n" value="${p.n}"><button type="submit">Remove</button></form></li>`
          )
          .join("")}</ul>`
      : "";
    body = `${errorLine}${unpacking}
${state === "review" ? reviewForm(install, library, suggested, remembered) : ""}
${parts}
${state === "waiting" || state === "review" ? `<h3>${state === "review" ? "Add another archive to this mod" : "Add an archive"}</h3>${addArchiveForms(link)}` : ""}
<form method="post" action="/admin/mods/install/cancel" class="plain-form"><button type="submit" class="destructive">Cancel the install</button></form>`;
  }

  return layout(
    "Install a mod — DCS Control Panel",
    `${busy ? "<script>setTimeout(function () { location.reload(); }, 2000);</script>" : ""}
${flashLines({ error, notice })}
<p class="hint">${escapeHtml(CODE_WARNING)}</p>
<p><a href="/admin/mods">Back to the mod library</a></p>
<div class="install-page">${body}</div>`,
    { admin, active: "mods", pageTitle: "Install a mod" }
  );
}

module.exports = { modLibraryPage, serverModsPage, installPage };
