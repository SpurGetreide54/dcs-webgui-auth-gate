const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { spawnSync } = require("node:child_process");
const sevenZip = require("../src/sevenZip");

// true when a 7z program can run here, the program tests are skipped without one
const available = spawnSync(sevenZip.resolveSevenZip(), ["i"], { stdio: "ignore" }).status === 0;
const needsProgram = available ? {} : { skip: "7z is not available here" };

const LISTING = `Path = a
Folder = +
Size = 0
Attributes = D drwxr-xr-x
Encrypted = -

Path = a/b/f.txt
Folder = -
Size = 3
Attributes =  -rw-r--r--
Encrypted = -

Path = a/link
Folder = -
Size = 4
Attributes =  lrwxrwxrwx
Encrypted = -
`;

test("a listing turns into entries with folders, sizes and links", () => {
  const entries = sevenZip.parseListing(LISTING);
  assert.deepEqual(entries.map((e) => [e.path, e.isDir, e.size, e.isLink, e.encrypted]), [
    ["a", true, 0, false, false],
    ["a/b/f.txt", false, 3, false, false],
    ["a/link", false, 4, true, false],
  ]);
  assert.deepEqual(sevenZip.parseListing("").length, 0);
});

test("a 7z listing has no Folder field, the attributes tell a folder", () => {
  const entries = sevenZip.parseListing("Path = a\nSize = 0\nAttributes = D drwxr-xr-x\n\nPath = a/f.lua\nSize = 6\nAttributes = A -rw-r--r--\n");
  assert.deepEqual(entries.map((e) => [e.path, e.isDir]), [["a", true], ["a/f.lua", false]]);
});

test("windows separators in a listing become slashes, a link field marks a link", () => {
  const [entry] = sevenZip.parseListing("Path = a\\b\\c.lua\nFolder = -\nSize = 1\nAttributes = A\nSymbolic Link = x\nEncrypted = -\n");
  assert.equal(entry.path, "a/b/c.lua");
  assert.equal(entry.isLink, true);
});

test("a listing is checked for links, encryption, paths that escape and emptiness", () => {
  const ok = { path: "a/b.lua", isDir: false, size: 1, encrypted: false, isLink: false };
  assert.equal(sevenZip.checkEntries([ok]), null);
  assert.match(sevenZip.checkEntries([]), /empty/);
  assert.match(sevenZip.checkEntries([{ ...ok, isLink: true }]), /holds a link/);
  assert.match(sevenZip.checkEntries([{ ...ok, encrypted: true }]), /encrypted/);
  for (const bad of ["../x.lua", "a/../../x.lua", "/etc/x", "C:/x.lua", "C:x.lua"]) {
    assert.match(sevenZip.checkEntries([{ ...ok, path: bad }]), /leaves its folder/, bad);
  }
});

test("only zip, 7z and rar names are archives", () => {
  for (const good of ["a.zip", "A.ZIP", "b.7z", "c.RAR"]) assert.equal(sevenZip.hasArchiveExtension(good), true, good);
  for (const bad of ["a.exe", "a.zip.exe", "a", "a.tar.gz", ""]) assert.equal(sevenZip.hasArchiveExtension(bad), false, bad);
});

test("a missing program is reported with the way to fix it", async () => {
  const previous = process.env.SEVEN_ZIP_PATH;
  process.env.SEVEN_ZIP_PATH = path.join(os.tmpdir(), "no-such-7z-program");
  try {
    const listed = await sevenZip.listArchive("x.zip");
    assert.equal(listed.ok, false);
    assert.match(listed.error, /not installed next to the agent/);
    assert.match((await sevenZip.extractArchive("x.zip", os.tmpdir())).error, /not installed/);
  } finally {
    if (previous === undefined) delete process.env.SEVEN_ZIP_PATH;
    else process.env.SEVEN_ZIP_PATH = previous;
  }
});

// makes an archive with the 7z program itself, files given as relative path to content
function makeArchive(name, files, extraArgs = []) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "seven-zip-"));
  const src = path.join(dir, "src");
  for (const [rel, content] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(src, rel)), { recursive: true });
    fs.writeFileSync(path.join(src, rel), content);
  }
  return { dir, src, archive: path.join(dir, name), build: () => spawnSync(sevenZip.resolveSevenZip(), ["a", ...extraArgs, path.join(dir, name), "."], { cwd: src }) };
}

test("a real archive is listed with its size and unpacked", needsProgram, async () => {
  for (const name of ["t.zip", "t.7z"]) {
    const made = makeArchive(name, { "wrap/Mod/entry.lua": "hello", "wrap/Mod/a/b.lua": "12345" });
    made.build();
    const listed = await sevenZip.listArchive(made.archive);
    assert.equal(listed.ok, true, name);
    assert.equal(listed.fileCount, 2);
    assert.equal(listed.totalSize, 10);
    const out = path.join(made.dir, "out");
    fs.mkdirSync(out);
    assert.equal((await sevenZip.extractArchive(made.archive, out)).ok, true);
    assert.equal(fs.readFileSync(path.join(out, "wrap", "Mod", "a", "b.lua"), "utf8"), "12345");
  }
});

test("an archive holding a link is refused before it is unpacked", needsProgram, async () => {
  const made = makeArchive("l.zip", { "Mod/entry.lua": "e" });
  fs.symlinkSync("/etc", path.join(made.src, "Mod", "evil"));
  made.build.call(null);
  spawnSync(sevenZip.resolveSevenZip(), ["a", "-snl", made.archive, "."], { cwd: made.src });
  const listed = await sevenZip.listArchive(made.archive);
  assert.equal(listed.ok, false);
  assert.match(listed.error, /holds a link/);
});

test("an encrypted archive is refused, a broken file is not read", needsProgram, async () => {
  const made = makeArchive("e.7z", { "Mod/entry.lua": "e" });
  spawnSync(sevenZip.resolveSevenZip(), ["a", "-pSecret", "-mhe=on", made.archive, "."], { cwd: made.src });
  const listed = await sevenZip.listArchive(made.archive);
  assert.equal(listed.ok, false);
  const broken = path.join(made.dir, "broken.zip");
  fs.writeFileSync(broken, "this is not an archive");
  assert.equal((await sevenZip.listArchive(broken)).ok, false);
  assert.match((await sevenZip.listArchive(broken)).error, /could not be read/);
});
