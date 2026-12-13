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
const adopt = (instance, rel, modId, requestedBy) => call("POST", `/admin/mods/server/${enc(instance)}/adopt`, { rel, modId: modId || undefined, requestedBy });
const deleteFromLibrary = (modId, version) => call("DELETE", `/admin/mods/library/${enc(modId)}${version ? `/${enc(version)}` : ""}`);

module.exports = { listLibrary, serverState, enable, disable, adopt, deleteFromLibrary };
