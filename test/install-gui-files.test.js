const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");

const windowsDir = path.join(__dirname, "..", "scripts", "windows");
const read = (name) => fs.readFileSync(path.join(windowsDir, name), "utf8");

test("the manual zip build ships the installer window and its launcher", () => {
  const build = fs.readFileSync(path.join(__dirname, "..", "scripts", "build-agent-manual-zip.sh"), "utf8");
  assert.match(build, /scripts\/windows\/install-gui\.ps1/);
  assert.match(build, /scripts\/windows\/Install\.cmd/);
  assert.ok(fs.existsSync(path.join(windowsDir, "install-gui.ps1")));
  assert.ok(fs.existsSync(path.join(windowsDir, "Install.cmd")));
});

test("the launcher starts the window script next to it with the policy set", () => {
  const cmd = read("Install.cmd");
  assert.match(cmd, /-ExecutionPolicy Bypass/);
  assert.match(cmd, /-File "%~dp0install-gui\.ps1"/);
  // cmd reads a batch file with CRLF line ends reliably
  assert.ok(!/[^\r]\n/.test(cmd), "every line ends with CRLF");
});

test("the window script stays plain ascii, Windows PowerShell 5.1 reads a file without a BOM as ANSI", () => {
  for (const name of ["install-gui.ps1", "install.ps1", "uninstall.ps1"]) {
    const text = read(name);
    const bad = [...text].find((ch) => ch.charCodeAt(0) > 127);
    assert.equal(bad, undefined, `${name} holds a non-ascii character`);
  }
});

test("the window runs the scripts of the zip and takes no install logic of its own", () => {
  const gui = read("install-gui.ps1");
  assert.match(gui, /install\.ps1/);
  assert.match(gui, /uninstall\.ps1/);
  // the installer's own helpers are loaded, not copied
  assert.match(gui, /FunctionDefinitionAst/);
  assert.ok(!/function Read-InstalledEnv|function ConvertFrom-EnvLines|function Get-BindAddressProblems/.test(gui));
  // the scripts the window starts keep the hard requirement
  assert.match(read("install.ps1"), /#Requires -RunAsAdministrator/);
  assert.match(read("uninstall.ps1"), /#Requires -RunAsAdministrator/);
});
