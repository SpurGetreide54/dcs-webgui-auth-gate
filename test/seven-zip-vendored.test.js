const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const crypto = require("node:crypto");

const dir = path.join(__dirname, "..", "scripts", "windows", "7zip");
const installScript = fs.readFileSync(path.join(__dirname, "..", "scripts", "windows", "install.ps1"), "utf8");

// the sha-256 of a vendored file, upper case like PowerShell's Get-FileHash
const sha = (file) => crypto.createHash("sha256").update(fs.readFileSync(path.join(dir, file))).digest("hex").toUpperCase();

test("the vendored 7z.exe and 7z.dll match the hashes pinned in install.ps1", () => {
  const exe = /\$SevenZipExeSha256 = "([0-9A-F]{64})"/.exec(installScript);
  const dll = /\$SevenZipDllSha256 = "([0-9A-F]{64})"/.exec(installScript);
  assert.ok(exe && dll, "both pinned hashes are in install.ps1");
  assert.equal(sha("7z.exe"), exe[1]);
  assert.equal(sha("7z.dll"), dll[1]);
});

test("the licence and the provenance note ship next to the programs", () => {
  assert.ok(fs.statSync(path.join(dir, "License.txt")).size > 1000);
  assert.match(fs.readFileSync(path.join(dir, "README.txt"), "utf8"), /github\.com\/ip7z\/7zip\/releases\/download\/26\.06/);
});

test("the manual zip build copies the 7zip folder and the installer sets SEVEN_ZIP_PATH", () => {
  const build = fs.readFileSync(path.join(__dirname, "..", "scripts", "build-agent-manual-zip.sh"), "utf8");
  assert.match(build, /scripts\/windows\/7zip/);
  assert.match(installScript, /SEVEN_ZIP_PATH=\$SevenZipExePath/);
  // an old value of the variable is not carried over a second time
  assert.match(installScript, /\$PinnedEnvNames = @\([^)]*"SEVEN_ZIP_PATH"/);
});
