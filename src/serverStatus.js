// asks the mission agent for the state of every server an admin may see,
// the dashboard page polls this through GET /status.json
// see docs/Why.md#why-does-the-agent-answer-the-status-from-a-short-cache-and-not-a-timer

const agentClient = require("./agentClient");

// how long the gate waits for the agent, the dashboard asks again soon
const STATUS_TIMEOUT_MS = 15000;

// a status that tells the page nothing is known, with the reason as its text
function unknown(text) {
  return { state: "unknown", color: "grey", text: `Unknown, ${text}`, players: null, maxPlayers: null, startedAt: null };
}

// one status per server slug, never throws
// servers are rows with slug and instance_name
async function fetchServerStatuses(servers) {
  const bySlug = (make) => Object.fromEntries(servers.map((server) => [server.slug, make(server)]));
  // case: nothing to ask about
  if (servers.length === 0) return {};
  // case: no agent is set up on this gate
  if (!agentClient.isConfigured()) return bySlug(() => unknown("the mission agent is not configured"));
  try {
    const res = await agentClient.agentFetch("/admin/status", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ instances: servers.map((server) => server.instance_name) }),
      timeoutMs: STATUS_TIMEOUT_MS,
    });
    // case: an agent from before this feature has no such route
    if (res.status === 404) return bySlug(() => unknown("update the agent to see the state"));
    if (!res.ok) return bySlug(() => unknown(`the agent answered ${res.status}`));
    const body = await res.json();
    const statuses = (body && body.statuses) || {};
    // case: the agent left one server out, the page shows it as unknown
    return bySlug((server) => statuses[server.instance_name] || unknown("the agent gave no answer for this server"));
  } catch (err) {
    // case: the agent cannot be reached
    return bySlug(() => unknown(`the agent cannot be reached (${err.message})`));
  }
}

module.exports = { fetchServerStatuses };
