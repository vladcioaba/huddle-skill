// review.test.js — code review before integration: lib/review.js, the review
// answer in graph.js, and the commit gate hook. Uses throwaway git repos.
import { test, describe, before } from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, appendFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";

const tmp = mkdtempSync(join(tmpdir(), "huddle-review-test-"));
process.env.HUDDLE_STATE_DIR = join(tmp, "state");
process.env.HUDDLE_SKILL_DIR = join(tmp, "skill");
process.env.HUDDLE_CLAUDE_SETTINGS = join(tmp, "settings.json");
mkdirSync(process.env.HUDDLE_SKILL_DIR, { recursive: true });

const { build, check, fingerprint, findSymbol, recordApproval, setGate, gateStatus } = await import("../lib/review.js");
const { normalize, reviewAnswer } = await import("../lib/web/ui/graph.js");
const HOOK = join(dirname(fileURLToPath(import.meta.url)), "..", "hooks", "review-gate.js");

const sh = (cwd, ...args) => execFileSync("git", args, { cwd, encoding: "utf8" });
function repo(name) {
  const dir = join(tmp, name);
  mkdirSync(join(dir, "src"), { recursive: true });
  sh(dir, "init", "-q");
  sh(dir, "config", "user.email", "t@example.invalid");
  sh(dir, "config", "user.name", "t");
  writeFileSync(join(dir, "src/auth.ts"), "export class A {}\n\nexport async function verify(u) {\n  const user = await find(u);\n  return user;\n}\n\nexport function other() {\n  return 1;\n}\n");
  writeFileSync(join(dir, "src/routes.ts"), 'router.post("/login", async (req, res) => {\n  res.json(await verify(req.body));\n});\n');
  sh(dir, "add", "-A");
  sh(dir, "commit", "-qm", "init");
  // "Claude's" change
  writeFileSync(join(dir, "src/auth.ts"), "export class A {}\nexport class Locked {}\n\nexport async function verify(u) {\n  const user = await find(u);\n  if (user.locked) throw new Locked();\n  return user;\n}\n\nexport function other() {\n  return 2;\n}\n");
  writeFileSync(join(dir, "src/new.ts"), "export const x = 1;\n");
  return dir;
}

const SPEC = {
  flow: {
    nodes: [
      { id: "route", label: "POST /login", file: "src/routes.ts", symbol: "post" },
      { id: "verify", label: "verify()", file: "src/auth.ts", symbol: "verify", about: "adds the lock check" },
      { id: "db", label: "DB", kind: "db" },
    ],
    edges: [
      { from: "route", to: "verify", step: 1 },
      { from: "verify", to: "db" },
      { from: "verify", to: "ghost" },
    ],
  },
};

describe("review.js", () => {
  let dir;
  before(() => {
    dir = repo("r1");
  });

  test("boxes hold the real code and its diff; uncovered changes are listed", () => {
    const [q] = build(SPEC, { cwd: dir });
    assert.equal(q.panel, "flow");
    assert.equal(q.mode, "review");
    const by = Object.fromEntries(q.flow.nodes.map((n) => [n.id, n]));
    assert.deepEqual([by.verify.review.start, by.verify.review.end], [4, 8]);
    assert.match(by.verify.code, /if \(user\.locked\) throw new Locked\(\);/);
    assert.equal(by.verify.review.change, "modified");
    assert.ok(by.verify.review.rows.some((r) => r[0] === "+" && r[1].includes("user.locked")));
    assert.equal(by.route.review.change, "unchanged");
    assert.match(by.verify.link, /src\/auth\.ts:4$/);
    assert.equal(by.db.review, undefined);
    assert.equal(q.flow.edges.length, 2, "edge to a missing box dropped");
    const out = q.review.outside.map((o) => `${o.file}:${o.start}`);
    assert.deepEqual(out.sort(), ["src/auth.ts:11", "src/auth.ts:2", "src/new.ts:1"]);
    assert.match(q.context, /3 changes are outside the diagram/);
  });

  test("findSymbol: braces, Python blocks, call sites, arrow consts", () => {
    const js = ["const a = 1;", "export const handler = async (e) => {", "  if (e) {", "    go();", "  }", "};", "x();"];
    assert.deepEqual(findSymbol(js, "handler"), [2, 6]);
    const py = ["import os", "def run(x):", "    if x:", "        return 1", "", "    return 2", "def other():", "    pass"];
    assert.deepEqual(findSymbol(py, "run"), [2, 6]);
    const route = ['app.get("/a", (req, res) => {', "  res.send(1);", "});"];
    assert.deepEqual(findSymbol(route, "get"), [1, 3]);
    assert.equal(findSymbol(js, "missing"), null);
  });

  test("a missing symbol or a file outside the repo is an error", () => {
    assert.throws(() => build({ flow: { nodes: [{ id: "a", label: "a", file: "src/auth.ts", symbol: "nope" }] } }, { cwd: dir }), /not found/);
    assert.throws(() => build({ flow: { nodes: [{ id: "a", label: "a", file: "../../etc/hosts" }] } }, { cwd: dir }), /outside the repository/);
  });

  test("approval covers this exact code: staging keeps it, any edit voids it", () => {
    const d = repo("r2");
    assert.equal(check({ cwd: d }).reason, "not_reviewed");
    const fp = fingerprint(d);
    recordApproval(fp.files.length && build(SPEC, { cwd: d })[0].review.root, { hash: fp.hash, base: fp.base });
    assert.equal(check({ cwd: d }).ok, true);
    sh(d, "add", "-A");
    assert.equal(check({ cwd: d }).ok, true, "git add must not change the fingerprint");
    appendFileSync(join(d, "src/new.ts"), "// later\n");
    const c = check({ cwd: d });
    assert.equal(c.ok, false);
    assert.equal(c.reason, "changed_since_approval");
  });

  test("a clean tree passes the check", () => {
    const d = repo("r3");
    sh(d, "add", "-A");
    sh(d, "commit", "-qm", "c");
    assert.deepEqual([check({ cwd: d }).ok, check({ cwd: d }).reason], [true, "clean"]);
  });
});

describe("review answer", () => {
  const original = normalize({
    nodes: [
      { id: "a", label: "route", code: "x()", review: { file: "r.ts", start: 1, end: 3, change: "modified", rows: [] } },
      { id: "b", label: "verify", code: "y()", review: { file: "a.ts", start: 4, end: 8, change: "modified", rows: [] } },
    ],
    edges: [{ from: "a", to: "b", step: 1 }],
  });
  const edit = (f) => {
    const g = structuredClone(original);
    f(g);
    return g;
  };

  test("nothing done → no answer", () => {
    assert.equal(reviewAnswer(original, structuredClone(original)), null);
  });
  test("every changed box marked ok → approved", () => {
    const g = edit((g) => g.nodes.forEach((n) => (n.verdict = "ok")));
    assert.equal(reviewAnswer(original, g).verdict, "approved");
  });
  test("approve button → approved, with non-blocking comments kept", () => {
    const g = edit((g) => (g.nodes[0].note = "nit: rename"));
    const a = reviewAnswer(original, g, { approved: true });
    assert.equal(a.verdict, "approved");
    assert.match(a.text, /"route" \(r\.ts:1-3\): comment\. nit: rename/);
  });
  test("needs change, a suggestion, or a rewired flow → changes requested", () => {
    assert.equal(reviewAnswer(original, edit((g) => (g.nodes[1].verdict = "change")), { approved: true }).verdict, "changes_requested");
    const s = reviewAnswer(original, edit((g) => (g.nodes[1].suggestion = "z()")));
    assert.equal(s.verdict, "changes_requested");
    assert.match(s.text, /Suggested code:\n```\nz\(\)\n```/);
    assert.equal(reviewAnswer(original, edit((g) => (g.edges = []))).verdict, "changes_requested");
  });
  test("comments without a verdict → commented; outside comments are reported", () => {
    const a = reviewAnswer(original, structuredClone(original), { outside: [{ file: "x.ts", start: 2, end: 3, comment: "why?", seen: true }, { file: "y.ts", seen: false }] });
    assert.equal(a.verdict, "commented");
    assert.match(a.text, /Changes outside the diagram: 2 \(reviewer opened 1\)\.\n- x\.ts:2-3: why\?/);
  });
});

describe("commit gate", () => {
  const hook = (payload) => spawnSync(process.execPath, [HOOK], { input: JSON.stringify(payload), encoding: "utf8", env: process.env });
  const commit = (cwd, command = "git add -A && git commit -m wip") => ({ tool_name: "Bash", cwd, tool_input: { command } });

  test("off by default: commits pass", () => {
    const d = repo("g0");
    assert.equal(hook(commit(d)).status, 0);
  });

  test("on: unreviewed commit blocked (exit 2) with instructions; other commands pass", () => {
    const d = repo("g1");
    setGate(true, { installHook: false });
    try {
      const r = hook(commit(d));
      assert.equal(r.status, 2);
      assert.match(r.stderr, /commit blocked/);
      assert.match(r.stderr, /review\.js run --spec/);
      assert.equal(hook(commit(d, "git status && git log -1")).status, 0);
      assert.equal(hook({ tool_name: "Read", tool_input: {} }).status, 0);
      // -C and cd are honoured: a clean repo elsewhere passes
      const clean = repo("g1-clean");
      sh(clean, "add", "-A");
      sh(clean, "commit", "-qm", "c");
      assert.equal(hook(commit(d, `git -C ${clean} commit --allow-empty -m x`)).status, 0);
      assert.equal(hook(commit(d, `cd ${clean} && git commit --allow-empty -m x`)).status, 0);
      // approved → passes
      const fp = fingerprint(d);
      recordApproval(build(SPEC, { cwd: d })[0].review.root, { hash: fp.hash, base: fp.base });
      assert.equal(hook(commit(d)).status, 0);
    } finally {
      setGate(false);
    }
  });

  test("gate on installs the hook once into settings.json", () => {
    writeFileSync(process.env.HUDDLE_CLAUDE_SETTINGS, JSON.stringify({ model: "x" }));
    assert.equal(setGate(true).hook, "installed");
    assert.equal(setGate(true).hook, "present");
    const s = JSON.parse(readFileSync(process.env.HUDDLE_CLAUDE_SETTINGS, "utf8"));
    assert.equal(s.model, "x");
    assert.equal(s.hooks.PreToolUse.length, 1);
    assert.match(s.hooks.PreToolUse[0].hooks[0].command, /review-gate\.js/);
    assert.deepEqual(gateStatus(), { auto: true, gate: true, hook: "present" });
    setGate(false);
    assert.equal(gateStatus().gate, false);
  });
});
