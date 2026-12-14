// the gate's calls to the mod routes of the mission agent
// every call answers { ok: true, data } or { ok: false, error, code, unsupported, unreachable }

const agentClient = require("./agentClient");

// how long a mod call may take, a switch on copies files
const MOD_TIMEOUT_MS = 120000;

// one call to the agent, never throws
async function call(method, path, body) {
  if (!agentClient.isConfigured()) return { ok: false, unreachable: true, error: "The mission agent is not configured." };
  let res;
  try {
    res = await agentClient.agentFetch(path, {
      method,
      headers: body === undefined ? {} : { "Content-Type": "application/json" },
      body: body === undefined ? undefined : JSON.stringify(body),
      timeoutMs: MOD_TIMEOUT_MS,
    });
  } catch (err) {
    return { ok: false, unreachable: true, error: `The mission agent cannot be reached: ${err.message}` };
  }
  let data = null;
  try {
    data = await res.json();
  } catch {
    data = null;
  }
  if (res.ok) return { ok: true, data };
  // case: an agent from before the mod routes answers 404 with no code
  if (res.status === 404 && !(data && data.code)) return { ok: false, unsupported: true, error: "The mission agent is too old for mods. Update it." };
  return { ok: false, code: data && data.code, error: (data && data.error) || `The mission agent answered ${res.status}.` };
}

const enc = encodeURIComponent;

const listLibrary = () => call("GET", "/admin/mods/library");
const serverState = (instance) => call("GET", `/admin/mods/server/${enc(instance)}`);
const enable = (instance, modId, version, requestedBy) => call("POST", `/admin/mods/server/${enc(instance)}/enable`, { modId, version, requestedBy });
const disable = (instance, modId, requestedBy) => call("POST", `/admin/mods/server/${enc(instance)}/disable`, { modId, requestedBy });
const adopt = (instance, rels, modId, requestedBy) => call("POST", `/admin/mods/server/${enc(instance)}/adopt`, { rels: [].concat(rels), modId: modId || undefined, requestedBy });
const applyPending = (instance, requestedBy) => call("POST", `/admin/mods/server/${enc(instance)}/pending/apply`, { requestedBy });
const cancelPending = (instance, rel, requestedBy) => call("POST", `/admin/mods/server/${enc(instance)}/pending/cancel`, { rel, requestedBy });
const renameMod = (modId, name, requestedBy) => call("POST", `/admin/mods/library/${enc(modId)}/rename`, { name, requestedBy });
const mergeMods = (sourceId, version, targetId, targetVersion, requestedBy) =>
  call("POST", `/admin/mods/library/${enc(sourceId)}/merge`, { version, targetId, targetVersion, requestedBy });
const moveFolder = (modId, version, from, to, requestedBy) =>
  call("POST", `/admin/mods/library/${enc(modId)}/${enc(version)}/folder`, { from, to, requestedBy });
const deleteFromLibrary = (modId, version) => call("DELETE", `/admin/mods/library/${enc(modId)}${version ? `/${enc(version)}` : ""}`);

// section: downloading a version

// asks the agent for one version as a zip, answers { ok: true, res } with the body still unread
// only the wait for the headers has a deadline, a big zip may stream for as long as it needs
// see docs/Why.md#why-doesnt-the-mission-download-have-a-body-stream-timeout
async function openDownload(modId, version, requestedBy) {
  if (!agentClient.isConfigured()) return { ok: false, unreachable: true, error: "The mission agent is not configured." };
  const headersController = new AbortController();
  const headersTimeout = setTimeout(() => headersController.abort(), MOD_TIMEOUT_MS);
  let res;
  try {
    res = await agentClient.agentFetch(`/admin/mods/library/${enc(modId)}/${enc(version)}/download?requestedBy=${enc(requestedBy || "")}`, { signal: headersController.signal });
  } catch (err) {
    return { ok: false, unreachable: true, error: `The mission agent cannot be reached: ${err.message}` };
  } finally {
    clearTimeout(headersTimeout);
  }
  if (res.ok) return { ok: true, res };
  let data = null;
  try {
    data = await res.json();
  } catch {
    data = null;
  }
  // case: an agent from before downloads answers 404 with no code
  if (res.status === 404 && !(data && data.code)) return { ok: false, unsupported: true, error: "The mission agent is too old for mod downloads. Update it." };
  return { ok: false, code: data && data.code, error: (data && data.error) || `The mission agent answered ${res.status}.` };
}

// section: the install job

const installStatus = () => call("GET", "/admin/mods/install");
const installStart = (requestedBy) => call("POST", "/admin/mods/install", { requestedBy });
const installAddPart = (fileName) => call("POST", "/admin/mods/install/part", { fileName });
const installUpdate = (placements) => call("POST", "/admin/mods/install/update", { placements });
const installRemovePart = (n) => call("POST", "/admin/mods/install/remove-part", { n });
const installCommit = ({ modId, name, version, remember, requestedBy }) => call("POST", "/admin/mods/install/commit", { modId, name, version, remember: remember === true, requestedBy });
const rememberedDestinations = (modId) => call("GET", `/admin/mods/library/${enc(modId)}/destinations`);
const installCancel = () => call("POST", "/admin/mods/install/cancel", {});
const linkStatus = () => call("GET", "/admin/mods/install/link");
const linkStart = (fields) => call("POST", "/admin/mods/install/link", fields);
const linkCancel = () => call("POST", "/admin/mods/install/link/cancel", {});

// sends one piece of an upload to the agent, answers { status, body } of the agent or an unreachable error
// the piece is a buffer, the agent answers the new size and whether the file is complete
async function uploadPiece({ name, offset, total, bytes }) {
  if (!agentClient.isConfigured()) return { status: 503, body: { error: "The mission agent is not configured." } };
  try {
    const res = await agentClient.agentFetch(`/admin/mods/install/incoming/${enc(name)}?offset=${offset}&total=${total}`, {
      method: "PUT",
      headers: { "Content-Type": "application/octet-stream" },
      body: bytes,
      timeoutMs: agentClient.scaledTimeoutMs(bytes.length),
    });
    let body = null;
    try {
      body = await res.json();
    } catch {
      body = null;
    }
    return { status: res.status, body: body || { error: `The mission agent answered ${res.status}.` } };
  } catch (err) {
    return { status: 502, body: { error: `The mission agent cannot be reached: ${err.message}` } };
  }
}

module.exports = {
  listLibrary,
  serverState,
  enable,
  disable,
  adopt,
  applyPending,
  cancelPending,
  renameMod,
  mergeMods,
  moveFolder,
  deleteFromLibrary,
  openDownload,
  installStatus,
  installStart,
  installAddPart,
  installUpdate,
  installRemovePart,
  installCommit,
  rememberedDestinations,
  installCancel,
  linkStatus,
  linkStart,
  linkCancel,
  uploadPiece,
};
