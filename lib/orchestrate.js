#!/usr/bin/env node
// orchestrate.js — single-call huddle session driver.
//
// Pipeline: questions.json → template → editor → parse → classify → (loop if pending) → bundle.
//
// Args:
//   --questions <path>           required. Path to questions.json
//   --id <string>                optional. Session ID (default: huddle-<timestamp>)
//   --seq <int>                  optional. Sequence number (default: 1)
//   --out <path>                 optional. Where to write final bundle JSON
//   --max-iterations <int>       optional. Override config.subagent.max_iterations
//   --no-loop                    optional. Single iteration only, never reopen
//   --ui browser|editor          optional. Override config.ui.mode (default: editor)
//   --no-open                    optional. Browser mode: print the URL, open nothing
//
// Browser mode serves the form on 127.0.0.1 and opens it in a chromeless
// Chrome/Edge/Brave app window (fallback: default browser). Unanswered
// questions are flagged in-page instead of reopening a window, so the loop
// below is editor-only. Browser answers also carry `value` (structured form).
//
// Stdout: JSON bundle:
//   { id, iterations, summary, answers: [...], pending: [...], stop, file }
//   summary ∈ all_answered | user_stop | max_iterations | single_pass |
//             stalled (a re-asked round produced no new answer) |
//             incomplete | parse_error (bundle.error set, raw form kept on disk)
//   browser mode adds: window_closed (closed without sending) | idle_timeout
//
// Exit codes:
//   0  success (any summary)
//   1  config missing / editor not configured
//   2  invalid args / questions file
//   3  editor launch error

import { existsSync, readFileSync, writeFileSync, realpathSync } from "node:fs";
import { tmpdir, constants as osConstants } from "node:os";
import { join, dirname } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { buildInitial, buildIteration } from "./template.js";
import { parse } from "./parser.js";
import { classify } from "./validator.js";
import { loadConfig, launchEditor } from "./setup.js";
import { registerSession, completeSession, updateSession } from "./state.js";
import { startSession } from "./web/session.js";

function markStoppedSafe(id, reason, noState) {
  if (noState) return;
  try {
    updateSession(id, { status: "stopped", stopped_at: new Date().toISOString(), stop_reason: reason });
  } catch {
    // State entry may not exist (early failure) — fine.
  }
}

const __filename = fileURLToPath(import.meta.url);
const __dirname = dirname(__filename);

function parseArgs(argv) {
  const opts = {
    questions: null,
    id: null,
    seq: 1,
    out: null,
    maxIterations: null,
    noLoop: false,
    title: null,
    noState: false,
    ui: null,
    noOpen: false,
  };
  for (let i = 2; i < argv.length; i++) {
    const a = argv[i];
    switch (a) {
      case "--questions": opts.questions = argv[++i]; break;
      case "--id":        opts.id = argv[++i]; break;
      case "--seq":       opts.seq = parseInt(argv[++i], 10); break;
      case "--title":     opts.title = argv[++i]; break;
      case "--out":       opts.out = argv[++i]; break;
      case "--max-iterations": opts.maxIterations = parseInt(argv[++i], 10); break;
      case "--no-loop":   opts.noLoop = true; break;
      case "--no-state":  opts.noState = true; break;
      case "--ui":        opts.ui = argv[++i]; break;
      case "--no-open":   opts.noOpen = true; break;
      default:
        console.error(`unknown arg: ${a}`);
        process.exit(2);
    }
  }
  return opts;
}

function fail(code, msg) {
  console.error(msg);
  process.exit(code);
}

export async function orchestrate(opts) {
  const loaded = loadConfig();
  const uiMode = opts.ui ?? loaded?.ui?.mode ?? "editor";
  if (uiMode !== "editor" && uiMode !== "browser") fail(2, `--ui must be browser or editor, got: ${uiMode}`);
  // Browser mode needs no editor, so it runs on defaults when setup never ran.
  const cfg = loaded ?? (uiMode === "browser" ? {} : null);
  if (!cfg) fail(1, "huddle not configured. Run /huddle-setup first.");
  if (uiMode === "editor" && !cfg.editor?.cmd) fail(1, "huddle config has no editor. Run /huddle-setup.");

  if (!opts.questions || !existsSync(opts.questions)) {
    fail(2, `questions file not found: ${opts.questions}`);
  }

  let questions;
  try {
    questions = JSON.parse(readFileSync(opts.questions, "utf8"));
  } catch (e) {
    fail(2, `failed to parse questions JSON: ${e.message}`);
  }
  if (!Array.isArray(questions) || questions.length === 0) {
    fail(2, "questions JSON must be non-empty array");
  }
  for (const q of questions) {
    if (!q.qid || !q.question) fail(2, `question missing qid/question: ${JSON.stringify(q)}`);
  }

  const id = opts.id || `huddle-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`;
  const seq = opts.seq;
  const maxIter = opts.maxIterations ?? cfg.subagent?.max_iterations ?? 5;
  const file = join(tmpdir(), `${id}.md`);

  if (uiMode === "browser") return orchestrateBrowser({ opts, cfg, questions, id, seq });

  // Initial template
  let pending = [...questions];
  let answeredAccum = []; // [{qid, question, answer}]
  let stop = false;
  let stalled = false;
  let iter = 0;
  let parseError = null;
  // Question text exactly as it is on screen this round. Re-asked rounds add a
  // banner; parsing against the original text would read the banner's wrapped
  // lines as the user's answer.
  let shown = questions;
  const parseForm = (t) => {
    const byQid = new Map(shown.map((q) => [q.qid, q]));
    return parse(t, questions.map((q) => byQid.get(q.qid) ?? q));
  };

  // A killed session used to lose every answer: answeredAccum lived only in
  // memory and the bundle was written after the loop. Flush on signal, parsing
  // whatever is on disk first so the in-progress iteration survives too.
  const flushPartial = (reason) => {
    try {
      const t = readFileSync(file, "utf8");
      const p = parseForm(t);
      const c = classify(p, pending);
      for (const a of c.answered) answeredAccum.push(a);
      pending = c.pending;
    } catch {
      /* unparseable — fall back to what we already had */
    }
    if (!opts.out) return;
    try {
      writeFileSync(
        opts.out,
        JSON.stringify(
          {
            id, seq, iterations: iter, summary: reason, stop, partial: true,
            answers: answeredAccum,
            pending: pending.map((q) => ({ qid: q.qid, question: q.question })),
            file,
          },
          null,
          2,
        ),
      );
    } catch {
      /* best effort */
    }
  };
  const sigHandlers = [];
  for (const sig of ["SIGTERM", "SIGINT", "SIGHUP"]) {
    const h = () => {
      flushPartial(`interrupted_${sig.toLowerCase()}`);
      markStoppedSafe(id, "signal", opts.noState);
      process.exit(128 + (osConstants.signals[sig] ?? 15));
    };
    process.on(sig, h);
    sigHandlers.push([sig, h]);
  }
  const removeSigHandlers = () => {
    for (const [sig, h] of sigHandlers) process.off(sig, h);
  };

  // Template render options sourced from config (cfg.template) with safe defaults.
  const renderOpts = {
    title: opts.title ?? undefined,
    wrapWidth: cfg.template?.wrap_width,
    indentWidth: cfg.template?.indent_width,
  };

  // Register session in state index (unless --no-state).
  if (!opts.noState) {
    try {
      registerSession({
        id,
        seq,
        title: opts.title ?? cfg.template?.default_title ?? "Clarifications needed",
        spawned_at: new Date().toISOString(),
        pid: process.pid,
        file,
        question_count: questions.length,
      });
    } catch (e) {
      console.error(`state register warning: ${e.message}`);
    }
  }

  // Initial render uses buildInitial; subsequent iterations use buildIteration.
  let content = buildInitial(id, seq, pending, renderOpts);
  writeFileSync(file, content);

  while (true) {
    iter++;
    const launchResult = await launchEditor(cfg.editor.cmd, file, {
      editorKind: cfg.editor.kind ?? "gui",
      ttyCheck: cfg.editor.tty_check !== false,
      idleWarnMs: cfg.editor.idle_warn_ms,
      idleKillMs: cfg.editor.idle_kill_ms,
      spawnInTerminal: cfg.editor.spawn_in_terminal === true,
    });
    // Distinguish reliability failures from successful editor close.
    if (launchResult.exitReason === "no_tty") {
      markStoppedSafe(id, "no_tty", opts.noState);
      fail(3, launchResult.error);
    }
    if (launchResult.exitReason === "spawn_error") {
      markStoppedSafe(id, "spawn_error", opts.noState);
      fail(3, `editor spawn failed: ${launchResult.error}`);
    }
    if (launchResult.exitReason === "idle_timeout") {
      // Treat as an aborted session — partial answers may still be present.
      stop = true;
      // Try to parse whatever is there before breaking.
    }

    const text = readFileSync(file, "utf8");

    // Parse/classify failures must not lose the user's typed answers: keep
    // whatever was accumulated in prior iterations, surface the error, and
    // leave the raw markdown on disk for manual recovery.
    let parsed, classification;
    try {
      parsed = parseForm(text);
      // Classify against the *current pending set* so already-answered carry over.
      classification = classify(parsed, pending);
    } catch (e) {
      parseError = `failed to parse form (iteration ${iter}): ${e.message} — raw form kept at ${file}`;
      console.error(`[huddle] ${parseError}`);
      break;
    }

    // Move newly-answered into accumulator.
    for (const a of classification.answered) {
      answeredAccum.push(a);
    }
    pending = classification.pending.map((p) => {
      const orig = questions.find((q) => q.qid === p.qid);
      return orig ?? p;
    });
    stop = parsed.stop || classification.stop;

    // No new answer this round means reopening the same questions will not help
    // (the user is answering in a form the parser cannot read, or has given up).
    // Without this the form reopens up to max_iterations and reads as a loop.
    const noProgress = classification.answered.length === 0 && iter >= 2;
    const done =
      pending.length === 0 || stop || opts.noLoop || iter >= maxIter || noProgress;
    if (done) {
      if (noProgress) stalled = true;
      break;
    }

    // Re-render with only pending Qs.
    // Tell the user why these came back — a silently re-rendered question looks
    // like the form ignoring them. Render-only: the bundle keeps the originals.
    const reasked = pending.map((q) => ({
      ...q,
      question:
        `[NOT DETECTED last round — answer IN PLACE: change [ ] to [x], ( ) to (x), ` +
        `or type at the start of a line with no leading spaces]\n\n${q.question}`,
    }));
    shown = reasked;
    content = buildIteration(
      id,
      seq,
      iter + 1,
      reasked,
      answeredAccum.map((a) => a.qid),
      renderOpts,
    );
    writeFileSync(file, content);
  }

  removeSigHandlers();

  const summary = parseError
    ? "parse_error"
    : pending.length === 0
      ? "all_answered"
      : stop
        ? "user_stop"
        : iter >= maxIter
          ? "max_iterations"
          : opts.noLoop
            ? "single_pass"
            : stalled
              ? "stalled"
              : "incomplete";

  const bundle = {
    id,
    seq,
    iterations: iter,
    summary,
    stop,
    ...(parseError ? { error: parseError } : {}),
    answers: answeredAccum,
    pending: pending.map((q) => ({ qid: q.qid, question: q.question })),
    file,
  };

  if (opts.out) {
    writeFileSync(opts.out, JSON.stringify(bundle, null, 2));
  }

  // Mark session done in state index (unless --no-state).
  if (!opts.noState) {
    try {
      completeSession(id, bundle);
    } catch (e) {
      console.error(`state complete warning: ${e.message}`);
    }
  }

  return bundle;
}

function finishBundle(bundle, opts) {
  if (opts.out) writeFileSync(opts.out, JSON.stringify(bundle, null, 2));
  if (!opts.noState) {
    try {
      completeSession(bundle.id, bundle);
    } catch (e) {
      console.error(`state complete warning: ${e.message}`);
    }
  }
  return bundle;
}

/** Turn page answers ({qid: {text, value, skipped}}) into bundle answers + pending. */
function browserAnswers(raw, questions, stop) {
  const text = Object.fromEntries(Object.entries(raw ?? {}).map(([k, v]) => [k, v?.text ?? ""]));
  const c = classify({ answers: text, stop }, questions);
  const answers = c.answered.map((a) => {
    const r = raw[a.qid] ?? {};
    return {
      ...a,
      ...(r.value != null ? { value: r.value } : {}),
      ...(r.skipped ? { skipped: true } : {}),
      ...(r.kept ? { kept_assumption: true } : {}),
    };
  });
  return { answers, pending: c.pending.map((q) => ({ qid: q.qid, question: q.question })) };
}

async function orchestrateBrowser({ opts, cfg, questions, id, seq }) {
  const title = opts.title ?? cfg.template?.default_title ?? "Clarifications needed";
  const draftFile = join(tmpdir(), `${id}.draft.json`);
  const uploadDir = join(tmpdir(), `huddle-uploads-${id}`);

  if (!opts.noState) {
    try {
      registerSession({
        id,
        seq,
        title,
        spawned_at: new Date().toISOString(),
        pid: process.pid,
        file: draftFile,
        question_count: questions.length,
      });
    } catch (e) {
      console.error(`state register warning: ${e.message}`);
    }
  }

  let session;
  try {
    session = await startSession({
      id,
      title,
      questions,
      draftFile,
      uploadDir,
      open: !opts.noOpen,
      windowMode: cfg.ui?.window ?? "app",
      browserCmd: cfg.ui?.browser_cmd,
      idleKillMs: cfg.ui?.idle_kill_ms ?? cfg.editor?.idle_kill_ms ?? 30 * 60 * 1000,
      log: (m) => console.error(m),
    });
  } catch (e) {
    markStoppedSafe(id, "server_error", opts.noState);
    fail(3, `could not start the form server: ${e.message}`);
  }
  if (opts.noOpen) console.error(`[huddle] form ready (not opened): ${session.url}`);
  if (!opts.noState) {
    try {
      updateSession(id, { url: session.url });
    } catch {
      /* index entry missing — fine */
    }
  }

  const base = { id, seq, ui: "browser", url: session.url, file: draftFile };
  const handlers = [];
  for (const sig of ["SIGTERM", "SIGINT", "SIGHUP"]) {
    const h = () => {
      const { answers, pending } = browserAnswers(session.draft, questions, true);
      if (opts.out) {
        try {
          writeFileSync(
            opts.out,
            JSON.stringify({ ...base, iterations: 0, summary: `interrupted_${sig.toLowerCase()}`, stop: true, partial: true, answers, pending }, null, 2),
          );
        } catch {
          /* best effort */
        }
      }
      markStoppedSafe(id, "signal", opts.noState);
      session.abort("signal");
      process.exit(128 + (osConstants.signals[sig] ?? 15));
    };
    process.on(sig, h);
    handlers.push([sig, h]);
  }

  const res = await session.result;
  for (const [sig, h] of handlers) process.off(sig, h);

  const { answers, pending } = browserAnswers(res.answers, questions, res.stop);
  const summary =
    pending.length === 0
      ? "all_answered"
      : res.reason === "stopped"
        ? "user_stop"
        : res.reason === "window_closed" || res.reason === "idle_timeout"
          ? res.reason
          : "incomplete";
  return finishBundle(
    { ...base, iterations: res.submits, summary, exit_reason: res.reason, stop: res.stop, answers, pending },
    opts,
  );
}

async function cli() {
  const opts = parseArgs(process.argv);
  if (!opts.questions) {
    console.error(
      "usage: orchestrate.js --questions <path> [--id X] [--seq N] [--out <path>] [--max-iterations N] [--no-loop]",
    );
    process.exit(2);
  }
  const bundle = await orchestrate(opts);
  console.log(JSON.stringify(bundle, null, 2));
}

if (process.argv[1] && import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href) {
  cli().catch((e) => {
    console.error(e);
    process.exit(1);
  });
}
