// the nextcloud login flow for a link that needs a login: the user logs in
// in a new tab, the agent gets an app password for one download and revokes it
// see docs/Why.md#why-does-the-agent-use-a-nextcloud-login-flow-and-keep-the-app-password-in-memory

const { request, readBody, propfind, cleanFileName } = require("./modLink");
const { hasArchiveExtension } = require("./sevenZip");

// the path of a dav address with every segment encoded, for a name that holds spaces
function encodePath(p) {
  return p.split("/").map(encodeURIComponent).join("/");
}

// reads a json answer, or null when it is not json
function parseJson(text) {
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
}

// section: the login

// asks the server to open a login, answers the page the user must visit and what to poll
async function startLogin({ origin, base, options }) {
  const result = await request({ url: `${origin}${base}/index.php/login/v2`, method: "POST", options });
  const text = await readBody(result.res);
  const body = parseJson(text);
  // case: the server does not know the login flow, or is not a nextcloud
  if (result.status !== 200 || !body || !body.poll || !body.login) return { ok: false, error: "This server does not offer the Nextcloud login. Is the link a Nextcloud link?" };
  const poll = new URL(body.poll.endpoint);
  const login = new URL(body.login);
  // the answer may only point back to the same server, so the agent is never sent elsewhere
  if (poll.origin !== origin || login.origin !== origin) return { ok: false, error: "The server named another address for the login, it is refused." };
  return { ok: true, loginUrl: login.href, pollEndpoint: poll.href, pollToken: String(body.poll.token) };
}

// asks once whether the user has logged in, answers pending, or the account and app password
async function pollLogin({ pollEndpoint, pollToken, options }) {
  const result = await request({
    url: pollEndpoint,
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: `token=${encodeURIComponent(pollToken)}`,
    options,
  });
  const text = await readBody(result.res);
  // case: not logged in yet
  if (result.status === 404) return { status: "pending" };
  const body = parseJson(text);
  if (result.status !== 200 || !body || !body.loginName || !body.appPassword) return { status: "failed", error: `The login answered ${result.status}.` };
  return { status: "ok", user: String(body.loginName), appPassword: String(body.appPassword) };
}

// ends the app password, so it works no more
async function revoke({ origin, base, user, appPassword, options }) {
  try {
    const result = await request({
      url: `${origin}${base}/ocs/v2.php/core/apppassword`,
      method: "DELETE",
      headers: { "OCS-APIRequest": "true" },
      auth: { user, password: appPassword },
      options,
    });
    result.res.resume();
    return result.status === 200;
  } catch {
    return false;
  }
}

// section: finding the file

// finds the path of a file or folder from its id, with a search on the user's own files
// answers { path, isDir } where path is the plain, decoded path below the user's folder
async function resolveFileId({ origin, base, user, appPassword, fileId, options }) {
  const body =
    '<?xml version="1.0" encoding="UTF-8"?><d:searchrequest xmlns:d="DAV:" xmlns:oc="http://owncloud.org/ns"><d:basicsearch>' +
    "<d:select><d:prop><oc:fileid/><d:resourcetype/><d:getcontentlength/></d:prop></d:select>" +
    `<d:from><d:scope><d:href>/files/${encodeURIComponent(user)}</d:href><d:depth>infinity</d:depth></d:scope></d:from>` +
    `<d:where><d:eq><d:prop><oc:fileid/></d:prop><d:literal>${String(fileId).replace(/\D/g, "")}</d:literal></d:eq></d:where>` +
    "</d:basicsearch></d:searchrequest>";
  const result = await request({
    url: `${origin}${base}/remote.php/dav/`,
    method: "SEARCH",
    headers: { "Content-Type": "text/xml" },
    body,
    auth: { user, password: appPassword },
    options,
  });
  const text = await readBody(result.res);
  if (result.status === 401) return { ok: false, error: "The login was refused." };
  if (result.status !== 207) return { ok: false, error: `The server answered ${result.status} to the file search.` };
  const hrefs = [...text.matchAll(/<d:href>([^<]*)<\/d:href>/g)].map((m) => decodeURIComponent(m[1]));
  const prefix = `${base}/remote.php/dav/files/${user}/`;
  const found = hrefs.find((h) => h.startsWith(prefix));
  // case: the id is not in this account, a file that was not shared with it
  if (!found) return { ok: false, error: "That file was not found in this account. Does the account have access to it?" };
  const isDir = /<d:resourcetype>\s*<d:collection\s*\/>\s*<\/d:resourcetype>/.test(text);
  return { ok: true, path: found.slice(prefix.length).replace(/\/$/, ""), isDir };
}

// the archives in a folder of the account, as names with sizes
async function listArchives({ origin, base, user, appPassword, folder, options }) {
  const url = new URL(`${origin}${base}/remote.php/dav/files/${encodeURIComponent(user)}/${encodePath(folder)}/`);
  const listing = await propfind({ url, auth: { user, password: appPassword }, depth: 1, options });
  if (listing.status !== 207) return { ok: false, error: `The server answered ${listing.status} to the folder listing.` };
  const names = listing.entries
    .filter((entry) => !entry.isDir && hasArchiveExtension(entry.href))
    .map((entry) => cleanFileName(entry.href.split("/").filter(Boolean).pop()))
    .filter(Boolean);
  return { ok: true, names };
}

// the address of a file in the account, for the download
function fileUrl({ origin, base, user, filePath }) {
  return new URL(`${origin}${base}/remote.php/dav/files/${encodeURIComponent(user)}/${encodePath(filePath)}`);
}

module.exports = { encodePath, startLogin, pollLogin, revoke, resolveFileId, listArchives, fileUrl };
