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
//
// Stdout: JSON bundle:
//   { id, iterations, summary, answers: [...], pending: [...], stop, file }
//   summary ∈ all_answered | user_stop | max_iterations | single_pass |
//             incomplete | parse_error (bundle.error set, raw form kept on disk)
//
// Exit codes:
//   0  success (any summary)
//   1  config missing / editor not configured
//   2  invalid args / questions file
//   3  editor launch error

import { existsSync, readFileSync, writeFileSync, realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { buildInitial, buildIteration } from "./template.js";
import { parse } from "./parser.js";
import { classify } from "./validator.js";
import { loadConfig, launchEditor } from "./setup.js";
import { registerSession, completeSession, updateSession } from "./state.js";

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
  const cfg = loadConfig();
  if (!cfg) fail(1, "huddle not configured. Run /huddle-setup first.");
  if (!cfg.editor?.cmd) fail(1, "huddle config has no editor. Run /huddle-setup.");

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

  // Initial template
  let pending = [...questions];
  let answeredAccum = []; // [{qid, question, answer}]
  let stop = false;
  let iter = 0;
  let parseError = null;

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
      parsed = parse(text, questions);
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

    const done = pending.length === 0 || stop || opts.noLoop || iter >= maxIter;
    if (done) break;

    // Re-render with only pending Qs.
    content = buildIteration(
      id,
      seq,
      iter + 1,
      pending,
      answeredAccum.map((a) => a.qid),
      renderOpts,
    );
    writeFileSync(file, content);
  }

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
