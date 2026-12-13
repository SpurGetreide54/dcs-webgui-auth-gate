// the pages of the mod library and of each server's mods
// see docs/Why.md#why-does-the-agent-keep-mods-in-one-library-and-link-them-into-servers

const { layout, escapeHtml, serverStateLine } = require("./views");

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

// the library, one card per mod: versions, where each is on, and the servers it is assigned to
// servers are rows with id, name and instance_name, assignments maps a mod id to a set of server ids
function modLibraryPage({ admin, library, problem, servers, assignments, error, notice }) {
  const nameOfInstance = new Map(servers.map((s) => [s.instance_name, s.name]));

  const cards = (library ? library.mods : [])
    .map((mod) => {
      const modUrl = encodeURIComponent(mod.id);
      const assigned = assignments.get(mod.id) || new Set();
      const versionRows = mod.versions
        .map((v) => {
          const on = v.enabledOn.map((i) => escapeHtml(nameOfInstance.get(i) || i)).join(", ");
          return `<tr>
          <td>${escapeHtml(v.id)}</td>
          <td>${on || "nowhere"}</td>
          <td><form method="post" action="/admin/mods/${modUrl}/versions/${encodeURIComponent(v.id)}/delete">
            <button type="submit" class="destructive" ${v.enabledOn.length ? 'disabled title="Switch it off on every server first"' : ""}>Delete version</button>
          </form></td>
        </tr>`;
        })
        .join("");
      const boxes = servers
        .map((s) => `<label><input type="checkbox" name="server" value="${s.id}" ${assigned.has(s.id) ? "checked" : ""}> ${escapeHtml(s.name)}</label>`)
        .join("");
      const anyOn = mod.versions.some((v) => v.enabledOn.length);
      return `<section class="mod-card">
  <h2>${escapeHtml(mod.name)} <span class="hint">${escapeHtml(mod.id)}</span></h2>
  <table>
    <thead><tr><th>Version</th><th>On for</th><th></th></tr></thead>
    <tbody>${versionRows || '<tr><td colspan="3">No version.</td></tr>'}</tbody>
  </table>
  <form method="post" action="/admin/mods/${modUrl}/assign">
    <fieldset><legend>Servers that may use this mod</legend>${boxes || "<p>There is no server yet.</p>"}</fieldset>
    <p class="hint">Taking a server off the list switches the mod off there.</p>
    <button type="submit">Save servers</button>
  </form>
  <form method="post" action="/admin/mods/${modUrl}/delete">
    <button type="submit" class="destructive" ${anyOn ? 'disabled title="Switch it off on every server first"' : ""}>Delete mod and all versions</button>
  </form>
</section>`;
    })
    .join("");

  const body = problem
    ? problemBox(problem)
    : cards || "<p>The library is empty. On a server's Mods page, a mod installed by hand can be moved into the library.</p>";

  return layout(
    "Mod library — DCS Control Panel",
    `${flashLines({ error, notice })}
<p class="hint">${escapeHtml(CODE_WARNING)}</p>
${body}`,
    { admin, active: "mods", pageTitle: "Mod library" }
  );
}

// section: the page of one server

// the mods of one server: assigned ones with their switch, and folders put there by hand
// mods are the assigned library mods with .on set to the running version or null
function serverModsPage({ admin, server, mods, missing, handInstalled, canRestart = false, serverState = null, problem, error, notice }) {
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
      return `<tr>
        <td>${escapeHtml(mod.name)}</td>
        <td>${status}</td>
        <td class="mod-actions">${picker}${off}
          <form method="post" action="/s/${slug}/mods/remove" class="inline-form" onsubmit="return confirm(${escapeHtml(JSON.stringify(`Remove ${mod.name} from this server? It is switched off here and stays in the library. Only a library admin can assign it to this server again.`))})">
            <input type="hidden" name="mod_id" value="${escapeHtml(mod.id)}">
            <button type="submit" class="destructive">Remove from this server</button>
          </form>
        </td>
      </tr>`;
    })
    .join("");

  const missingRows = missing
    .map((id) => `<tr><td>${escapeHtml(id)}</td><td colspan="2">Assigned, but no longer in the library.</td></tr>`)
    .join("");

  const handRows = handInstalled
    .map(
      (h) => `<tr>
        <td>${escapeHtml(h.rel)}</td>
        <td><form method="post" action="/s/${slug}/mods/adopt" class="inline-form">
          <input type="hidden" name="rel" value="${escapeHtml(h.rel)}">
          <input type="text" name="mod_id" value="${escapeHtml(h.suggestedId)}" maxlength="64" aria-label="Library name for ${escapeHtml(h.rel)}">
          <button type="submit">Move into the library</button>
        </form></td>
      </tr>`
    )
    .join("");

  const body = problem
    ? problemBox(problem)
    : `<table>
  <thead><tr><th>Mod</th><th>State</th><th></th></tr></thead>
  <tbody>${rows}${missingRows || ""}${rows || missingRows ? "" : '<tr><td colspan="3">No mod is assigned to this server. A library admin assigns mods.${libraryLink}</td></tr>'}</tbody>
</table>
${
  handInstalled.length
    ? `<h2>Installed by hand</h2>
<p class="hint">These folders were put on the server directly. Moving one into the library keeps it working and lets you switch it off and on.</p>
<table><thead><tr><th>Folder</th><th></th></tr></thead><tbody>${handRows}</tbody></table>`
    : ""
}`;

  return layout(
    `Mods — ${server.name}`,
    `${flashLines({ error, notice })}
<p class="hint">${escapeHtml(CODE_WARNING)} A change applies to the files at once and reaches the running server after its next restart.</p>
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

module.exports = { modLibraryPage, serverModsPage };
