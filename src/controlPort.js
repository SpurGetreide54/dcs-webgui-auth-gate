// talks to a dcs server's webgui control port, runs inside the windows
// mission agent, the same encrypted request the webgui's own pages make
// see docs/Why.md#why-does-the-agent-run-the-restart-countdown-itself

const crypto = require("node:crypto");

// the web key a dcs server accepts from a local client
const LOCAL_WEB_KEY = "DigitalCombatSimulator.com";

// the aes key is the sha-256 of the web key
function deriveKey(webKey) {
  return crypto.createHash("sha256").update(webKey, "utf8").digest();
}

// sends one named request and returns its decrypted answer
// returns null when the reply holds no encrypted answer, throws on a bad status
async function controlRequest({ port, uri, body = {}, webKey = LOCAL_WEB_KEY, timeoutMs = 5000 }) {
  const key = deriveKey(webKey);
  const iv = crypto.randomBytes(16);
  const cipher = crypto.createCipheriv("aes-256-cbc", key, iv);
  const plain = JSON.stringify({ uri, ...body });
  const encrypted = Buffer.concat([cipher.update(plain, "utf8"), cipher.final()]);
  const res = await fetch(`http://127.0.0.1:${port}/encryptedRequest`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ ct: encrypted.toString("base64"), iv: iv.toString("base64") }),
    signal: AbortSignal.timeout(timeoutMs),
  });
  if (!res.ok) throw new Error(`the control port answered ${res.status}`);

  const text = await res.text();
  // case: an empty reply has no answer to read
  if (!text.trim()) return null;
  let reply;
  try {
    reply = JSON.parse(text);
  } catch {
    // case: the reply is not json at all
    return null;
  }
  // case: json that is not the encrypted shape
  if (!reply || typeof reply.ct !== "string" || typeof reply.iv !== "string") return null;
  const decipher = crypto.createDecipheriv("aes-256-cbc", key, Buffer.from(reply.iv, "base64"));
  const answer = Buffer.concat([decipher.update(Buffer.from(reply.ct, "base64")), decipher.final()]).toString("utf8");
  return JSON.parse(answer);
}

module.exports = { LOCAL_WEB_KEY, controlRequest };
