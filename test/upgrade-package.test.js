const test = require("node:test");
const assert = require("node:assert/strict");
const os = require("node:os");
const path = require("node:path");
const fs = require("node:fs");
const { execFileSync } = require("node:child_process");
const tar = require("tar");

const ROOT_DIR = path.join(__dirname, "..");
const BUILD_PATH = path.join(ROOT_DIR, "scripts", "build-upgrade-package.sh");

test("the upgrade package holds what install.sh reads, and no application code", async (t) => {
  const outDir = fs.mkdtempSync(path.join(os.tmpdir(), "upgrade-package-test-"));
  t.after(() => fs.rmSync(outDir, { recursive: true, force: true }));
  // the script calls plain "node", so the running one goes first on the path
  const env = { ...process.env, PATH: `${path.dirname(process.execPath)}${path.delimiter}${process.env.PATH}`, BUILD_BRANCH_OVERRIDE: "master", UPGRADE_PACKAGE_OUT_DIR: outDir };

  execFileSync("sh", [BUILD_PATH], { env });

  const { version } = require("../package.json");
  const names = [];
  await tar.t({ file: path.join(outDir, `auth-gate-upgrade-${version}.tar.gz`), onReadEntry: (entry) => names.push(entry.path.replace(/^\.\//, "")) });

  const needed = ["launcher.js", "scripts/linux/install.sh", ...fs.readdirSync(path.join(ROOT_DIR, "scripts", "systemd")).map((name) => `scripts/systemd/${name}`)];
  for (const file of needed) assert.ok(names.includes(file), `missing from the package: ${file}`);
  assert.ok(!names.some((name) => name.startsWith("src/") || name.startsWith("node_modules/")), "application code must not be in the upgrade package");
});
