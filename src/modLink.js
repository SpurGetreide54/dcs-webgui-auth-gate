// downloads a mod archive from a link: a Nextcloud share (with or without a
// password) or a plain https link, runs inside the windows mission agent
// see docs/Why.md#why-does-the-agent-refuse-private-addresses-and-links-without-a-size

const http = require("node:http");
const https = require("node:https");
const dns = require("node:dns");
const net = require("node:net");
const fsSync = require("node:fs");
const path = require("node:path");
const { hasArchiveExtension } = require("./sevenZip");

// section: constants

const MAX_REDIRECTS = 5;
const REQUEST_TIMEOUT_MS = 30000;
// a download that stalls this long is stopped
const STALL_TIMEOUT_MS = 60000;
// the share token, as Nextcloud makes it
const SHARE_PATH_RE = /^(.*?)(?:\/index\.php)?\/s\/([A-Za-z0-9]{6,64})(?:\/.*)?$/;
// a link into the files app, which needs a login
const FILE_PATH_RE = /^(.*?)(?:\/index\.php)?\/f\/(\d{1,12})\/?$/;

// section: reading a link

// sorts a link the user typed: a Nextcloud share, a login link, or a plain https link
function parseLink(text) {
  let url;
  try {
    url = new URL(String(text).trim());
  } catch {
    return { error: "That is not a valid link." };
  }
  if (url.protocol !== "https:" && url.protocol !== "http:") return { error: "Only https links are accepted." };
  if (url.username || url.password) return { error: "Put the user name and password in their own fields, not in the link." };
  const share = SHARE_PATH_RE.exec(url.pathname);
  if (share) return { kind: "share", origin: url.origin, base: share[1], token: share[2], url };
  const file = FILE_PATH_RE.exec(url.pathname);
  if (file) return { kind: "login", origin: url.origin, base: file[1], fileId: file[2], url };
  return { kind: "plain", origin: url.origin, url };
}

// section: addresses that are refused

// true for an address that is on a private, loopback or link-local network
function isPrivateAddress(address) {
  const kind = net.isIP(address);
  if (kind === 4) {
    const [a, b] = address.split(".").map(Number);
    return a === 0 || a === 10 || a === 127 || (a === 169 && b === 254) || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168) || (a === 100 && b >= 64 && b <= 127);
  }
  if (kind === 6) {
    const lower = address.toLowerCase();
    // an ipv4 address inside an ipv6 one is judged as the ipv4 address
    const mapped = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/.exec(lower);
    if (mapped) return isPrivateAddress(mapped[1]);
    return lower === "::1" || lower === "::" || /^f[cd]/.test(lower) || /^fe[89ab]/.test(lower);
  }
  return true;
}

// a dns lookup that fails for a private address, so a link cannot reach the host's own network
function safeLookup(hostname, options, callback) {
  dns.lookup(hostname, options, (err, address, family) => {
    if (err) return callback(err);
    const list = Array.isArray(address) ? address : [{ address, family }];
    if (list.some((entry) => isPrivateAddress(entry.address))) return callback(new Error("The link points to a private address."));
    callback(null, address, family);
  });
}

// section: one request

// sends one request and answers { status, headers, res } with the body unread
// options.allowPrivate and options.allowHttp exist for tests and for a nextcloud on the lan
function request({ url, method = "GET", headers = {}, body, auth, options = {} }) {
  return new Promise((resolve, reject) => {
    const target = url instanceof URL ? url : new URL(url);
    const isHttps = target.protocol === "https:";
    if (!isHttps && !options.allowHttp) return reject(new Error("Only https links are accepted."));
    if (net.isIP(target.hostname.replace(/^\[|\]$/g, "")) && !options.allowPrivate && isPrivateAddress(target.hostname.replace(/^\[|\]$/g, ""))) {
      return reject(new Error("The link points to a private address."));
    }
    const finalHeaders = { "User-Agent": "dcs-webgui-auth-gate-agent", ...headers };
    if (auth) finalHeaders.Authorization = `Basic ${Buffer.from(`${auth.user}:${auth.password}`).toString("base64")}`;
    const client = isHttps ? https : http;
    const req = client.request(
      target,
      { method, headers: finalHeaders, timeout: REQUEST_TIMEOUT_MS, signal: options.signal, lookup: options.allowPrivate ? undefined : safeLookup },
      (res) => resolve({ status: res.statusCode, headers: res.headers, res })
    );
    req.on("timeout", () => req.destroy(new Error("The server did not answer in time.")));
    req.on("error", reject);
    if (body) req.write(body);
    req.end();
  });
}

// reads a small body fully, with a cap
async function readBody(res, limit = 4 * 1024 * 1024) {
  const chunks = [];
  let size = 0;
  for await (const chunk of res) {
    size += chunk.length;
    if (size > limit) {
      res.destroy();
      throw new Error("The answer was too long.");
    }
    chunks.push(chunk);
  }
  return Buffer.concat(chunks).toString("utf8");
}

// a request that follows redirects, the login is only sent to the host it was meant for
async function requestFollowing(args, redirects = 0) {
  const result = await request(args);
  if ([301, 302, 303, 307, 308].includes(result.status) && result.headers.location) {
    result.res.resume();
    if (redirects >= MAX_REDIRECTS) throw new Error("The link redirects too often.");
    const next = new URL(result.headers.location, args.url);
    // case: another host never gets the user name and password
    const auth = next.host === new URL(args.url).host ? args.auth : undefined;
    return requestFollowing({ ...args, url: next, auth }, redirects + 1);
  }
  return result;
}

// section: names

// the file name from a content-disposition header, or null
function nameFromDisposition(header) {
  if (!header) return null;
  const star = /filename\*=UTF-8''([^;]+)/i.exec(header);
  if (star) {
    try {
      return decodeURIComponent(star[1]);
    } catch {
      return null;
    }
  }
  const plain = /filename="?([^";]+)"?/i.exec(header);
  return plain ? plain[1] : null;
}

// a name the agent accepts as a file in its incoming folder, or null
function cleanFileName(name) {
  const base = path.basename(String(name || "").replace(/\\/g, "/"));
  if (!base || base === "." || base === ".." || /[:*?"<>|\0]/.test(base) || base.length > 150) return null;
  return base;
}

// section: the nextcloud share

// the entries of a dav answer, name and size and whether it is a folder
function parsePropfind(xml) {
  const entries = [];
  for (const block of xml.split(/<d:response>/).slice(1)) {
    const href = /<d:href>([^<]*)<\/d:href>/.exec(block);
    const length = /<d:getcontentlength>(\d+)<\/d:getcontentlength>/.exec(block);
    entries.push({
      href: href ? decodeURIComponent(href[1]) : "",
      size: length ? Number(length[1]) : null,
      isDir: /<d:resourcetype><d:collection\s*\/><\/d:resourcetype>/.test(block),
    });
  }
  return entries;
}

// asks a dav address for its entries, depth 0 for itself and 1 for a folder's content
async function propfind({ url, auth, depth, options }) {
  const body = '<?xml version="1.0"?><d:propfind xmlns:d="DAV:"><d:prop><d:getcontentlength/><d:resourcetype/></d:prop></d:propfind>';
  const result = await request({ url, method: "PROPFIND", headers: { Depth: String(depth), "Content-Type": "application/xml" }, body, auth, options });
  const text = await readBody(result.res);
  return { status: result.status, entries: result.status === 207 ? parsePropfind(text) : [] };
}

// finds the one archive of a share: the shared file itself, or a file in the shared folder
// answers { url, name, size } or { needs: "choice", choices } or { error }
async function resolveShare(link, { password, file, options }) {
  const root = new URL(`${link.origin}${link.base}/public.php/dav/files/${link.token}/`);
  const auth = { user: link.token, password: password || "" };
  const self = await propfind({ url: root, auth, depth: 0, options });
  // case: the share wants a password, or the one given is wrong
  if (self.status === 401) return password ? { error: "The password is wrong." } : { needs: "password" };
  if (self.status === 404) return { error: "The share was not found. It may have expired." };
  if (self.status !== 207 || self.entries.length === 0) return { error: `The server answered ${self.status}.` };
  const top = self.entries[0];
  // case: a single shared file
  if (!top.isDir) {
    const url = new URL(`${link.origin}${link.base}/public.php/dav/files/${link.token}`);
    return { url, auth, name: null, size: top.size };
  }
  // case: a shared folder, list the archives in it
  const listing = await propfind({ url: root, auth, depth: 1, options });
  const archives = listing.entries
    .filter((entry) => !entry.isDir && hasArchiveExtension(entry.href))
    .map((entry) => ({ name: cleanFileName(entry.href.split("/").filter(Boolean).pop()), size: entry.size }))
    .filter((entry) => entry.name);
  if (archives.length === 0) return { error: "The shared folder holds no zip, 7z or rar archive." };
  const picked = file ? archives.find((a) => a.name === file) : archives.length === 1 ? archives[0] : null;
  // case: several archives and none chosen yet
  if (!picked) return { needs: "choice", choices: archives.map((a) => a.name) };
  return { url: new URL(`${link.origin}${link.base}/public.php/dav/files/${link.token}/${encodeURIComponent(picked.name)}`), auth, name: picked.name, size: picked.size };
}

// section: the download

// downloads one url into a file, the size must be announced and is never exceeded
// checkSpace(bytes) answers the disk rule, onProgress(received, total) reports
// shouldStop() true ends the download and removes the file
async function downloadFile({ url, auth, destDir, fallbackName, maxBytes, checkSpace, onProgress, shouldStop, options }) {
  const result = await requestFollowing({ url, auth, options });
  if (result.status === 401) {
    result.res.resume();
    return { ok: false, needs: "password", error: "The link needs a password, or the password is wrong." };
  }
  if (result.status !== 200) {
    result.res.resume();
    return { ok: false, error: `The server answered ${result.status}.` };
  }
  const total = Number(result.headers["content-length"]);
  // case: no size, the disk rule cannot be applied
  if (!Number.isInteger(total) || total <= 0) {
    result.res.resume();
    return { ok: false, error: "The link does not tell the size of the file, so it is refused." };
  }
  if (total > maxBytes) {
    result.res.resume();
    return { ok: false, error: `The file is bigger than the limit of ${maxBytes} bytes.` };
  }
  const name = cleanFileName(nameFromDisposition(result.headers["content-disposition"]) || fallbackName || path.basename(new URL(url).pathname));
  // case: not a name of an archive
  if (!name || !hasArchiveExtension(name)) {
    result.res.resume();
    return { ok: false, error: "The link does not give a zip, 7z or rar file." };
  }
  const space = await checkSpace(total);
  if (!space.ok) {
    result.res.resume();
    return { ok: false, error: space.error };
  }
  const target = path.join(destDir, name);
  const out = fsSync.createWriteStream(target);
  let received = 0;
  try {
    await new Promise((resolve, reject) => {
      result.res.setTimeout(STALL_TIMEOUT_MS, () => result.res.destroy(new Error("The download stalled.")));
      result.res.on("data", (chunk) => {
        received += chunk.length;
        // case: the server sends more than it announced
        if (received > total) {
          result.res.destroy(new Error("The server sent more than it announced."));
          return;
        }
        // case: the user cancelled the download
        if (shouldStop && shouldStop()) {
          result.res.destroy(new Error("The download was cancelled."));
          return;
        }
        if (onProgress) onProgress(received, total);
      });
      result.res.on("error", reject);
      out.on("error", reject);
      out.on("finish", resolve);
      result.res.pipe(out);
      result.res.on("close", () => {
        if (!result.res.complete) reject(new Error("The download was cut off."));
      });
    });
  } catch (err) {
    out.destroy();
    fsSync.rmSync(target, { force: true });
    return { ok: false, error: err.message };
  }
  // case: fewer bytes than announced
  if (received !== total) {
    fsSync.rmSync(target, { force: true });
    return { ok: false, error: "The download ended early." };
  }
  return { ok: true, fileName: name, size: total };
}

// downloads from a typed link: share or plain, answers ok with the file name, or what is still needed
async function fetchFromLink({ link, user, password, file, destDir, maxBytes, checkSpace, onProgress, shouldStop, options = {} }) {
  const parsed = typeof link === "string" ? parseLink(link) : link;
  if (parsed.error) return { ok: false, error: parsed.error };
  try {
    // case: a nextcloud share
    if (parsed.kind === "share") {
      const found = await resolveShare(parsed, { password, file, options });
      if (found.error) return { ok: false, error: found.error };
      if (found.needs) return { ok: false, needs: found.needs, choices: found.choices };
      return await downloadFile({ url: found.url, auth: found.auth, destDir, fallbackName: found.name, maxBytes, checkSpace, onProgress, shouldStop, options });
    }
    // case: a link that needs a nextcloud login, the caller starts the login flow
    if (parsed.kind === "login") return { ok: false, needs: "login" };
    // case: any other https link, with an optional user and password
    const auth = user ? { user, password: password || "" } : undefined;
    return await downloadFile({ url: parsed.url, auth, destDir, maxBytes, checkSpace, onProgress, shouldStop, options });
  } catch (err) {
    return { ok: false, error: `The link could not be fetched: ${err.message}` };
  }
}

module.exports = {
  parseLink,
  isPrivateAddress,
  parsePropfind,
  nameFromDisposition,
  cleanFileName,
  request,
  requestFollowing,
  readBody,
  propfind,
  downloadFile,
  fetchFromLink,
};
