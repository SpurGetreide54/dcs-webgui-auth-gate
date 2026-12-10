const test = require("node:test");
const assert = require("node:assert/strict");
const os = require("node:os");
const path = require("node:path");
const fs = require("node:fs");
const { execFileSync, spawnSync } = require("node:child_process");

const CHECK_PATH = path.join(__dirname, "..", "scripts", "release", "check-release-ready.sh");
const TARGET_PATH = path.join(__dirname, "..", "scripts", "release", "build-target.sh");

// git's own variables are dropped, so a run from inside a commit hook
// can never reach the real repository
const GIT_ENV = Object.fromEntries(Object.entries(process.env).filter(([name]) => !name.startsWith("GIT_")));

// a throwaway repo on master, committed and "synced", with local-only ignored
function makeRepo(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "release-guard-test-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const git = (...args) => execFileSync("git", ["-C", root, "-c", "user.name=t", "-c", "user.email=t@example.invalid", ...args], { env: GIT_ENV });
  git("init", "-q", "-b", "master");
  fs.writeFileSync(path.join(root, ".gitignore"), "local-only/\n");
  git("add", ".gitignore");
  git("commit", "-q", "-m", "init");
  git("update-ref", "refs/remotes/origin/master", "HEAD");
  return { root, git };
}

// drop one todo file into the repo's todo tree
function addTodo(root, relativePath) {
  const file = path.join(root, "local-only", "todo", relativePath);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, "# a todo\n");
}

// run the readiness check for one version
function check(root, version = "1.6.0-alpha") {
  return spawnSync("sh", [CHECK_PATH, version, root], { env: GIT_ENV, encoding: "utf8" });
}

test("a clean, synced master with only parked and future todos is ready", (t) => {
  const { root } = makeRepo(t);
  for (const file of ["later/idea.md", "archive/chore/done.md", "1.7.0/next.md", "1.10.0/far.md"]) addTodo(root, file);

  const result = check(root);

  assert.equal(result.status, 0, result.stderr);
});

test("a todo in the current folder or a due version folder blocks the release", (t) => {
  const { root } = makeRepo(t);
  addTodo(root, "current.md");
  addTodo(root, "1.6.0/due.md");
  addTodo(root, "1.5.1/overdue.md");

  const result = check(root);

  assert.equal(result.status, 1);
  for (const name of ["current.md", "due.md", "overdue.md"]) assert.match(result.stderr, new RegExp(name));
});

test("a todo folder no release would pick up blocks the release", (t) => {
  const { root } = makeRepo(t);
  addTodo(root, "next-minor/lost.md");

  const result = check(root);

  assert.equal(result.status, 1);
  assert.match(result.stderr, /unknown todo folder: next-minor/);
});

test("another branch, a dirty tree and an unsynced commit are each reported", (t) => {
  const { root, git } = makeRepo(t);
  git("switch", "-q", "-c", "feature/x");
  git("commit", "-q", "--allow-empty", "-m", "ahead");
  fs.writeFileSync(path.join(root, "stray.txt"), "x");

  const result = check(root);

  assert.equal(result.status, 1);
  assert.match(result.stderr, /releases are built on master/);
  assert.match(result.stderr, /uncommitted or untracked/);
  assert.match(result.stderr, /differs from origin\/master/);
});

// source the helper and read back the three values it sets
function resolveTarget(branch, version) {
  const script = `. "$1"; resolve_build_target /repo "$2" agent; printf '%s|%s|%s' "$BUILD_VERSION" "$NAME_SUFFIX" "$OUT_DIR"`;
  return execFileSync("sh", ["-c", script, "sh", TARGET_PATH, version], { env: { ...GIT_ENV, BUILD_BRANCH_OVERRIDE: branch }, encoding: "utf8" }).split("|");
}

test("master builds a release, any other branch a labelled and parseable test build", () => {
  assert.deepEqual(resolveTarget("master", "1.6.0-alpha"), ["1.6.0-alpha", "", "/repo/local-only/release/agent"]);
  assert.deepEqual(resolveTarget("feature/x", "1.6.0-alpha"), ["1.6.0-alpha.dev", "-feature-x-dev", "/repo/local-only/release-archive/dev/1.6.0-alpha"]);
  assert.deepEqual(resolveTarget("", "1.7.0").slice(0, 2), ["1.7.0-dev", "-detached-dev"]);
});
