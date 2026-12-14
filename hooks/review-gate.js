#!/usr/bin/env node
// review-gate.js — Claude Code PreToolUse hook (matcher: Bash).
//
// Blocks Claude's `git commit` while the working tree holds changes that no
// human approved in a huddle code review (lib/review.js). Off unless
// `review.gate: true` in huddle's config.json — `review.js gate on` sets that
// and registers this hook in ~/.claude/settings.json.
//
// Only Claude's tool calls pass through hooks: the user can always commit
// themselves. Exit 2 blocks the call and shows stderr to Claude; anything else
// lets it through.

import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { check, gateEnabled } from "../lib/review.js";

let input;
try {
  input = JSON.parse(readFileSync(0, "utf8"));
} catch {
  process.exit(0);
}
if (input?.tool_name !== "Bash" || !gateEnabled()) process.exit(0);

const cmd = String(input.tool_input?.command ?? "");
// `git commit`, also with -C dir / -c k=v before the subcommand, anywhere in a chain.
const m = cmd.match(/(?:^|[;&|(\s])git((?:\s+-[Cc]\s+(?:"[^"]*"|'[^']*'|\S+))*)\s+commit\b/);
if (!m) process.exit(0);

const unquote = (s) => s.replace(/^["']|["']$/g, "");
let cwd = input.cwd || process.cwd();
const before = cmd.slice(0, m.index);
for (const c of before.matchAll(/(?:^|&&|;|\|\|)\s*cd\s+("[^"]+"|'[^']+'|[^\s;&|]+)/g)) cwd = resolve(cwd, unquote(c[1]));
const dashC = m[1].match(/-C\s+("[^"]*"|'[^']*'|\S+)/);
if (dashC) cwd = resolve(cwd, unquote(dashC[1]));

let res;
try {
  res = check({ cwd });
} catch (e) {
  // Not a repo, git missing, …: let git itself report it.
  process.stderr.write(`huddle review gate skipped: ${e.message}\n`);
  process.exit(0);
}
if (res.ok) process.exit(0);

const why =
  res.reason === "changed_since_approval"
    ? "The code changed after the last approved review, so the approval no longer covers it."
    : "No human has approved these changes in a huddle code review yet.";
process.stderr.write(
  `huddle review gate: commit blocked. ${why}\n` +
    `Changed: ${res.files.slice(0, 8).join(", ")}${res.files.length > 8 ? ", …" : ""}\n` +
    `Write a review spec for what you changed and run:\n` +
    `  node ${resolve(import.meta.dirname, "..", "lib", "review.js")} run --spec <spec.json>\n` +
    `(see "Review before integrating" in huddle's SKILL.md). Commit after the reviewer approves. ` +
    `Do not try to get around this gate; if the user wants to skip the review, they can commit themselves.\n`,
);
process.exit(2);
