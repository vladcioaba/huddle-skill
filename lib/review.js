#!/usr/bin/env node
// review.js — a human reviews code Claude wrote, as a flow diagram, before it is
// integrated (committed, merged, pushed).
//
// Claude writes a small spec: one box per function or step it wrote or changed
// (file + lines or symbol), arrows in the order the code runs. This script fills
// every box with the REAL code from disk and its diff against the base commit,
// so the reviewer never reads a paraphrase. Changed lines no box covers are
// listed under the diagram, so nothing reaches main unseen.
//
//   review.js build --spec spec.json [--base HEAD] [--cwd dir]     → questions JSON on stdout
//   review.js run   --spec spec.json [--title T] [--out bundle.json] [--base HEAD] [--cwd dir] [--no-open]
//                   opens the review window, waits, prints the verdict JSON
//   review.js check [--cwd dir]       exit 0 if the working tree matches an approved review
//   review.js status                  { auto, gate, hook }
//   review.js auto on|off             the "review before integrating" rule in SKILL.md (default on)
//   review.js gate on|off|status      the commit gate (see hooks/review-gate.js)
//
// Spec:
//   { "title"?: "…", "question"?: "…",
//     "flow": { "direction"?: "TB"|"LR",
//       "nodes": [{ "id", "label", "file"?, "lines"?: [start, end] | "12-40", "symbol"?: "verify",
//                   "about"?: "why this exists", "kind"?: "db" | … }],
//       "edges": [{ "from", "to", "label"?, "step"? }] } }
//
// A node with `file` becomes a code box: `lines` wins, else `symbol` (the
// function / class / method with that name; failing that, the first call
// `symbol(` or line containing the text, e.g. "post" for router.post(…)), else
// the changed part of the file.
// Nodes without `file` (a database, an external API) stay plain boxes.
//
// Approvals live in ~/.claude/state/huddle/reviews/<repo>.json, keyed by a
// fingerprint of the base commit plus the content of every changed or untracked
// file. Staging does not change it; any edit to the code does.

import { execFileSync, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync, renameSync, realpathSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { dirname, extname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const HERE = dirname(fileURLToPath(import.meta.url));
const EMPTY_TREE = "4b825dc642cb6eb9a060e54bf8d69288fbee4904";
const MAX_BOX_LINES = 200;
const DEFAULT_SPAN = 80;
const STATE_DIR = process.env.HUDDLE_STATE_DIR || join(homedir(), ".claude", "state", "huddle");
const REVIEW_DIR = join(STATE_DIR, "reviews");

// ---------- git ----------

function git(args, cwd, { allowFail = false } = {}) {
  try {
    return execFileSync("git", args, { cwd, encoding: "utf8", maxBuffer: 256 * 1024 * 1024, stdio: ["ignore", "pipe", "pipe"] });
  } catch (e) {
    if (allowFail) return null;
    throw new Error(`git ${args.join(" ")} failed: ${(e.stderr || e.message).toString().trim()}`);
  }
}

export function repoRoot(cwd = process.cwd()) {
  const out = git(["rev-parse", "--show-toplevel"], cwd, { allowFail: true });
  if (!out) throw new Error(`not a git repository: ${cwd}`);
  return out.trim();
}

function baseSha(root, base = "HEAD") {
  const out = git(["rev-parse", "--verify", "--quiet", `${base}^{commit}`], root, { allowFail: true });
  if (out) return out.trim();
  if (base === "HEAD") return EMPTY_TREE; // no commits yet: everything is new
  throw new Error(`unknown base: ${base}`);
}

/** Changed paths vs base: tracked (A/M/D, renames split) plus untracked. */
export function changedFiles(root, base = "HEAD") {
  const sha = baseSha(root, base);
  const out = [];
  const raw = git(["diff", "--name-status", "--no-renames", "-z", sha], root);
  const parts = raw.split("\0").filter(Boolean);
  for (let i = 0; i + 1 < parts.length; i += 2) out.push({ path: parts[i + 1], status: parts[i][0] });
  for (const p of git(["ls-files", "--others", "--exclude-standard", "-z"], root).split("\0").filter(Boolean)) {
    out.push({ path: p, status: "?" });
  }
  return out.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
}

/** Fingerprint of "what would be integrated": base commit + content of each changed file. */
export function fingerprint(root, base = "HEAD") {
  const sha = baseSha(root, base);
  const files = changedFiles(root, base);
  const h = createHash("sha256");
  h.update(`base ${sha}\n`);
  for (const f of files) {
    const abs = join(root, f.path);
    const content = f.status === "D" || !existsSync(abs) ? "deleted" : createHash("sha1").update(readFileSync(abs)).digest("hex");
    h.update(`${f.path}\0${content}\n`);
  }
  return { hash: h.digest("hex"), base: sha, files };
}

// ---------- per-file diff rows ----------
// A row is [" " | "+" | "-", text, newLineNumber | null]. Deleted rows carry null.

const isBinary = (buf) => buf.subarray(0, 8000).includes(0);

export function fileRows(root, sha, file) {
  const abs = join(root, file.path);
  if (file.status === "D") {
    const old = git(["show", `${sha}:${file.path}`], root, { allowFail: true }) ?? "";
    return old.replace(/\n$/, "").split("\n").map((t) => ["-", t.replace(/\r$/, ""), null]);
  }
  if (!existsSync(abs)) return [];
  const buf = readFileSync(abs);
  if (isBinary(buf)) return null;
  const lines = buf.toString("utf8").replace(/\n$/, "").split("\n").map((t) => t.replace(/\r$/, ""));
  if (file.status === "?" || file.status === "A") return lines.map((t, i) => ["+", t, i + 1]);
  if (!file.status) return lines.map((t, i) => [" ", t, i + 1]); // unchanged file
  const diff = git(["diff", "--no-color", "--no-ext-diff", "-U1000000", sha, "--", file.path], root);
  if (!diff.includes("@@")) return /Binary files/.test(diff) ? null : lines.map((t, i) => [" ", t, i + 1]);
  const rows = [];
  let n = 0;
  let inHunk = false;
  for (const raw of diff.split("\n")) {
    if (raw.startsWith("@@")) {
      inHunk = true;
      const m = raw.match(/\+(\d+)/);
      if (m) n = Number(m[1]) - 1;
      continue;
    }
    if (!inHunk || raw.startsWith("\\")) continue;
    const t = raw[0];
    const text = raw.slice(1).replace(/\r$/, "");
    if (t === " " || t === "+") rows.push([t, text, ++n]);
    else if (t === "-") rows.push(["-", text, null]);
  }
  return rows;
}

/** Where a deleted row sits in new-file numbering: just before the next kept line. */
function anchors(rows) {
  const out = new Array(rows.length);
  let last = 0;
  for (let i = 0; i < rows.length; i++) {
    if (rows[i][2] != null) last = rows[i][2];
    out[i] = rows[i][2] ?? last + 1;
  }
  return out;
}

function sliceRows(rows, start, end) {
  const at = anchors(rows);
  return rows.filter((_, i) => at[i] >= start && at[i] <= end);
}

// ---------- box ranges ----------

function parseLines(v) {
  if (Array.isArray(v) && v.length >= 1) return [Number(v[0]), Number(v[1] ?? v[0])];
  if (typeof v === "number") return [v, v];
  if (typeof v === "string") {
    const m = v.match(/^\s*(\d+)\s*(?:[-–:]\s*(\d+))?\s*$/);
    if (m) return [Number(m[1]), Number(m[2] ?? m[1])];
  }
  return null;
}

const esc = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/** First definition of `symbol`; its end by braces, or by indentation for Python-like code. */
export function findSymbol(lines, symbol) {
  const name = esc(symbol.split(/[.#]/).pop());
  const defs = [
    new RegExp(`\\b(?:function\\*?|def|class|func|fn|interface|type|enum|struct|trait|impl|module)\\s+${name}\\b`),
    new RegExp(`\\b(?:const|let|var)\\s+${name}\\s*[:=]`),
    new RegExp(`^\\s*(?:export\\s+)?(?:default\\s+)?(?:public\\s+|private\\s+|protected\\s+|static\\s+|async\\s+|override\\s+|readonly\\s+)*\\*?${name}\\s*(?:<[^>]*>)?\\s*\\(`),
    new RegExp(`\\b${name}\\s*[:=]\\s*(?:async\\s*)?(?:function\\b|\\([^)]*\\)\\s*=>|[A-Za-z_$][\\w$]*\\s*=>)`),
  ];
  // Last resorts: a call that takes a block (router.post(…) => {…}), then the text itself.
  defs.push(new RegExp(`\\b${name}\\s*\\(`), { test: (l) => l.includes(symbol) });
  let start = -1;
  for (const re of defs) {
    start = lines.findIndex((l) => re.test(l) && !/^\s*(\/\/|#|\*)/.test(l));
    if (start >= 0) break;
  }
  if (start < 0) return null;
  // Brace languages: balance { } from the definition line (strings/comments ignored roughly).
  let depth = 0;
  let opened = false;
  for (let i = start; i < Math.min(lines.length, start + MAX_BOX_LINES); i++) {
    const code = lines[i].replace(/(["'`])(?:\\.|(?!\1).)*\1/g, "").replace(/\/\/.*$/, "");
    for (const ch of code) {
      if (ch === "{") {
        depth++;
        opened = true;
      } else if (ch === "}") depth--;
    }
    if (opened && depth <= 0) return [start + 1, i + 1];
    if (!opened && /:\s*(#.*)?$/.test(code) && /^\s*(?:async\s+)?(?:def|class)\b/.test(lines[start])) {
      // Python: the block ends before the next line indented at or left of the def.
      const indent = lines[start].match(/^\s*/)[0].length;
      let end = i;
      for (let j = i + 1; j < lines.length; j++) {
        if (!lines[j].trim()) continue;
        if (lines[j].match(/^\s*/)[0].length <= indent) break;
        end = j;
      }
      return [start + 1, end + 1];
    }
  }
  return [start + 1, Math.min(lines.length, start + 1)];
}

function changedSpan(rows) {
  const at = anchors(rows);
  let lo = Infinity;
  let hi = -Infinity;
  rows.forEach((r, i) => {
    if (r[0] !== " ") {
      lo = Math.min(lo, at[i]);
      hi = Math.max(hi, r[2] ?? at[i] - 1);
    }
  });
  if (lo === Infinity) return null;
  return [Math.max(1, lo - 2), Math.max(lo, hi) + 2];
}

const LANGS = {
  ".js": "js", ".mjs": "js", ".cjs": "js", ".jsx": "jsx", ".ts": "ts", ".tsx": "tsx", ".py": "py", ".rb": "rb",
  ".go": "go", ".rs": "rust", ".java": "java", ".kt": "kotlin", ".swift": "swift", ".c": "c", ".h": "c",
  ".cc": "cpp", ".cpp": "cpp", ".hpp": "cpp", ".cs": "cs", ".php": "php", ".sh": "sh", ".sql": "sql",
  ".css": "css", ".html": "html", ".json": "json", ".yml": "yaml", ".yaml": "yaml", ".md": "md", ".lua": "lua",
};

// ---------- build ----------

export function build(spec, { cwd = process.cwd(), base = "HEAD" } = {}) {
  const root = repoRoot(cwd);
  const fp = fingerprint(root, base);
  const byPath = new Map(fp.files.map((f) => [f.path, f]));
  const rowsCache = new Map();
  const rowsOf = (rel) => {
    if (!rowsCache.has(rel)) rowsCache.set(rel, fileRows(root, fp.base, byPath.get(rel) ?? { path: rel, status: "" }));
    return rowsCache.get(rel);
  };
  const covered = new Map(); // rel → [[start, end], …]
  const flow = spec.flow ?? spec;

  const nodes = (flow.nodes ?? []).map((n) => {
    const out = { id: n.id, label: n.label ?? n.id, kind: n.kind ?? "", about: n.about ?? n.note ?? "" };
    if (!n.file) return out;
    const abs = isAbsolute(n.file) ? n.file : resolve(root, n.file);
    const rel = relative(root, abs);
    if (rel.startsWith("..") || isAbsolute(rel)) throw new Error(`${n.id}: ${n.file} is outside the repository`);
    const relPosix = rel.split(sep).join("/");
    const file = byPath.get(relPosix);
    const rows = rowsOf(relPosix);
    if (rows == null) return { ...out, kind: out.kind || "code", about: `${out.about}${out.about ? " " : ""}(binary file)`, review: { file: relPosix, change: "modified", rows: [] } };
    if (file?.status === "D") {
      covered.set(relPosix, [[1, Infinity]]);
      return { ...out, kind: out.kind || "code", lang: LANGS[extname(rel)] ?? "", review: { file: relPosix, change: "deleted", rows: rows.slice(0, MAX_BOX_LINES) } };
    }
    const lines = rows.filter((r) => r[2] != null).map((r) => r[1]);
    let range = parseLines(n.lines);
    if (!range && n.symbol) {
      range = findSymbol(lines, n.symbol);
      if (!range) throw new Error(`${n.id}: symbol "${n.symbol}" not found in ${relPosix}`);
    }
    if (!range) range = changedSpan(rows) ?? [1, Math.min(lines.length, 40)];
    let [start, end] = range;
    start = Math.max(1, Math.min(start, lines.length || 1));
    end = Math.max(start, Math.min(end, lines.length || start, start + MAX_BOX_LINES - 1));
    if (end - start + 1 > DEFAULT_SPAN && !n.lines && !n.symbol) end = start + DEFAULT_SPAN - 1;
    const boxRows = sliceRows(rows, start, end);
    if (!covered.has(relPosix)) covered.set(relPosix, []);
    covered.get(relPosix).push([start, end]);
    const status = file?.status;
    const change = status === "A" || status === "?" ? "new" : boxRows.some((r) => r[0] !== " ") ? "modified" : "unchanged";
    return {
      ...out,
      kind: out.kind || "code",
      lang: n.lang ?? LANGS[extname(rel)] ?? "",
      code: lines.slice(start - 1, end).join("\n"),
      link: `${abs}:${start}`,
      review: { file: relPosix, start, end, change, rows: boxRows },
    };
  });

  // Changed rows no box covers, grouped into hunks with a little context.
  const outside = [];
  for (const f of fp.files) {
    const rows = rowsOf(f.path);
    if (rows == null) {
      outside.push({ file: f.path, change: "binary", rows: [] });
      continue;
    }
    const spans = covered.get(f.path) ?? [];
    const at = anchors(rows);
    const inBox = (i) => spans.some(([s, e]) => at[i] >= s && at[i] <= e);
    const loose = rows.map((r, i) => r[0] !== " " && !inBox(i));
    let i = 0;
    while (i < rows.length) {
      if (!loose[i]) {
        i++;
        continue;
      }
      let j = i;
      let last = i;
      while (j < rows.length && (loose[j] || j - last <= 3)) {
        if (loose[j]) last = j;
        j++;
      }
      const from = Math.max(0, i - 2);
      const to = Math.min(rows.length, last + 3);
      const hunk = rows.slice(i, last + 1);
      const nums = hunk.map((r, k) => r[2] ?? at[i + k]);
      outside.push({
        file: f.path,
        change: f.status === "D" ? "deleted" : f.status === "A" || f.status === "?" ? "new" : "modified",
        start: Math.min(...nums),
        end: Math.max(...nums),
        plus: hunk.filter((r, k) => r[0] === "+" && loose[i + k]).length,
        minus: hunk.filter((r, k) => r[0] === "-" && loose[i + k]).length,
        rows: rows.slice(from, to).slice(0, 400),
      });
      i = last + 1;
    }
  }

  const ids = new Set(nodes.map((n) => n.id));
  const edges = (flow.edges ?? []).filter((e) => ids.has(e.from) && ids.has(e.to));
  let plus = 0;
  let minus = 0;
  for (const f of fp.files) for (const r of rowsOf(f.path) ?? []) r[0] === "+" ? plus++ : r[0] === "-" ? minus++ : 0;
  const context =
    `${fp.files.length} file${fp.files.length === 1 ? "" : "s"} changed, +${plus} −${minus} since ${fp.base === EMPTY_TREE ? "an empty repository" : `\`${fp.base.slice(0, 8)}\``}.` +
    (outside.length ? ` ${outside.length} change${outside.length === 1 ? " is" : "s are"} outside the diagram (listed under it).` : " Every changed line is in a box.");

  return [
    {
      qid: "R1",
      panel: "flow",
      mode: "review",
      question:
        spec.question ??
        "Review this code before I integrate it. Click each box to see its change, mark it Looks good or Needs change, comment or suggest an edit, then approve or send it back.",
      context,
      flow: { direction: flow.direction ?? "TB", nodes, edges },
      review: { root, base: fp.base, hash: fp.hash, files: fp.files.length, plus, minus, outside },
    },
  ];
}

// ---------- approvals ----------

const recordFile = (root) => join(REVIEW_DIR, `${createHash("sha1").update(root).digest("hex").slice(0, 16)}.json`);

export function recordApproval(root, entry) {
  mkdirSync(REVIEW_DIR, { recursive: true });
  const file = recordFile(root);
  let prev = { root, approvals: [] };
  if (existsSync(file)) {
    try {
      prev = JSON.parse(readFileSync(file, "utf8"));
    } catch {}
  }
  prev.approvals = [{ ...entry, approved_at: new Date().toISOString() }, ...(prev.approvals ?? [])].slice(0, 20);
  writeFileSync(`${file}.tmp`, JSON.stringify(prev, null, 2));
  renameSync(`${file}.tmp`, file);
  return file;
}

export function check({ cwd = process.cwd(), base = "HEAD" } = {}) {
  const root = repoRoot(cwd);
  const fp = fingerprint(root, base);
  if (!fp.files.length) return { ok: true, reason: "clean", root };
  const file = recordFile(root);
  const rec = existsSync(file) ? JSON.parse(readFileSync(file, "utf8")) : { approvals: [] };
  const hit = (rec.approvals ?? []).find((a) => a.hash === fp.hash);
  if (hit) return { ok: true, reason: "approved", root, approved_at: hit.approved_at, title: hit.title ?? null };
  const last = rec.approvals?.[0];
  return {
    ok: false,
    reason: last ? "changed_since_approval" : "not_reviewed",
    root,
    files: fp.files.map((f) => f.path),
    last_approved_at: last?.approved_at ?? null,
  };
}

// ---------- run ----------

export function run(spec, { cwd = process.cwd(), base = "HEAD", title, out, open = true } = {}) {
  const questions = build(spec, { cwd, base });
  const review = questions[0].review;
  const stamp = `${Date.now()}-${process.pid}`;
  const qFile = join(tmpdir(), `huddle-review-${stamp}.json`);
  const bundleFile = out ?? join(tmpdir(), `huddle-review-bundle-${stamp}.json`);
  writeFileSync(qFile, JSON.stringify(questions, null, 2));
  // Reviewing diffs needs the browser panel; the markdown editor cannot show them.
  const r = spawnSync(
    process.execPath,
    [join(HERE, "orchestrate.js"), "--questions", qFile, "--ui", "browser", "--title", title ?? spec.title ?? "Review before integrating", "--out", bundleFile, ...(open ? [] : ["--no-open"])],
    { stdio: ["ignore", "ignore", "inherit"] },
  );
  if (!existsSync(bundleFile)) throw new Error(`review session produced no bundle (exit ${r.status})`);
  const bundle = JSON.parse(readFileSync(bundleFile, "utf8"));
  const ans = (bundle.answers ?? []).find((a) => a.qid === "R1");
  const verdict = ans?.value?.verdict ?? (ans?.answer ? "commented" : "none");
  // Code edited while the window was open is not what the reviewer saw.
  const now = fingerprint(review.root, base);
  const stale = now.hash !== review.hash;
  let recorded = null;
  if (verdict === "approved" && !stale && ans?.value?.hash === review.hash) {
    recorded = recordApproval(review.root, { hash: review.hash, base: review.base, title: title ?? spec.title ?? null, bundle: bundleFile });
  }
  return {
    verdict,
    stale,
    recorded: !!recorded,
    exit_reason: bundle.exit_reason ?? bundle.summary,
    answer: ans?.answer ?? null,
    value: ans?.value ?? null,
    bundle: bundleFile,
  };
}

// ---------- gate config ----------

// Same locations as setup.js; the env overrides keep tests off the real files.
const CONFIG_FILE = join(process.env.HUDDLE_SKILL_DIR || join(HERE, ".."), "config.json");
const SETTINGS = process.env.HUDDLE_CLAUDE_SETTINGS || join(homedir(), ".claude", "settings.json");
const HOOK_MARKER = "review-gate.js";

function readJson(f, fallback) {
  if (!existsSync(f)) return fallback;
  return JSON.parse(readFileSync(f, "utf8"));
}
function writeJson(f, obj) {
  writeFileSync(`${f}.tmp`, JSON.stringify(obj, null, 2) + "\n");
  renameSync(`${f}.tmp`, f);
}

/** The soft rule in SKILL.md ("review before integrating"); on unless turned off. */
export function autoEnabled() {
  try {
    return readJson(CONFIG_FILE, {})?.review?.auto !== false;
  } catch {
    return true;
  }
}

export function setAuto(on) {
  const cfg = readJson(CONFIG_FILE, { version: 1 });
  cfg.review = { ...(cfg.review ?? {}), auto: !!on };
  writeJson(CONFIG_FILE, cfg);
  return { auto: !!on };
}

export function gateEnabled() {
  try {
    return readJson(CONFIG_FILE, {})?.review?.gate === true;
  } catch {
    return false;
  }
}

function hookInstalled(settings) {
  return (settings.hooks?.PreToolUse ?? []).some((m) => (m.hooks ?? []).some((h) => String(h.command ?? "").includes(HOOK_MARKER)));
}

// Prefer the skill symlink (~/.claude/skills/huddle → this checkout), like the
// statusline does, so the hook survives the checkout moving.
function hookCommand() {
  const direct = join(HERE, "..", "hooks", HOOK_MARKER);
  try {
    if (realpathSync(join(homedir(), ".claude", "skills", "huddle")) === realpathSync(join(HERE, ".."))) {
      return `node "$HOME/.claude/skills/huddle/hooks/${HOOK_MARKER}"`;
    }
  } catch {}
  return `node "${direct}"`;
}

export function setGate(on, { installHook = true } = {}) {
  const cfg = readJson(CONFIG_FILE, { version: 1 });
  cfg.review = { ...(cfg.review ?? {}), gate: !!on };
  writeJson(CONFIG_FILE, cfg);
  const settings = readJson(SETTINGS, {});
  let hook = hookInstalled(settings) ? "present" : "absent";
  if (on && installHook && hook === "absent") {
    if (existsSync(SETTINGS)) writeFileSync(`${SETTINGS}.bak-pre-huddle-gate-${Date.now()}`, readFileSync(SETTINGS));
    settings.hooks ??= {};
    settings.hooks.PreToolUse ??= [];
    settings.hooks.PreToolUse.push({
      matcher: "Bash",
      hooks: [{ type: "command", command: hookCommand(), timeout: 15 }],
    });
    writeJson(SETTINGS, settings);
    hook = "installed";
  }
  return { gate: !!on, hook, config: CONFIG_FILE, settings: SETTINGS };
}

export function gateStatus() {
  const settings = readJson(SETTINGS, {});
  return { auto: autoEnabled(), gate: gateEnabled(), hook: hookInstalled(settings) ? "present" : "absent" };
}

// ---------- CLI ----------

function argOf(args, name) {
  const i = args.indexOf(name);
  return i >= 0 ? args[i + 1] : undefined;
}

function cli() {
  const [cmd, ...args] = process.argv.slice(2);
  const cwd = argOf(args, "--cwd") ?? process.cwd();
  const base = argOf(args, "--base") ?? "HEAD";
  const specOf = () => {
    const f = argOf(args, "--spec");
    if (!f) throw new Error("--spec <file> is required");
    return JSON.parse(readFileSync(f, "utf8"));
  };
  switch (cmd) {
    case "build":
      process.stdout.write(JSON.stringify(build(specOf(), { cwd, base }), null, 2) + "\n");
      return 0;
    case "run": {
      const res = run(specOf(), { cwd, base, title: argOf(args, "--title"), out: argOf(args, "--out"), open: !args.includes("--no-open") });
      process.stdout.write(JSON.stringify(res, null, 2) + "\n");
      return 0;
    }
    case "check": {
      const res = check({ cwd, base });
      process.stdout.write(JSON.stringify(res) + "\n");
      return res.ok ? 0 : 1;
    }
    case "auto": {
      const sub = args[0];
      const res = sub === "on" ? setAuto(true) : sub === "off" ? setAuto(false) : gateStatus();
      process.stdout.write(JSON.stringify(res, null, 2) + "\n");
      return 0;
    }
    case "status":
      process.stdout.write(JSON.stringify(gateStatus(), null, 2) + "\n");
      return 0;
    case "gate": {
      const sub = args[0];
      const res = sub === "on" ? setGate(true, { installHook: !args.includes("--no-hook") }) : sub === "off" ? setGate(false) : gateStatus();
      process.stdout.write(JSON.stringify(res, null, 2) + "\n");
      return 0;
    }
    default:
      process.stderr.write("usage: review.js build|run --spec spec.json | check | status | auto on|off | gate on|off|status\n");
      return 2;
  }
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) {
  try {
    process.exit(cli());
  } catch (e) {
    process.stderr.write(`review: ${e.message}\n`);
    process.exit(2);
  }
}
