// panels/rank.js — put options in order (editor fallback for the browser panel).
//
// Question schema:
//   { qid, question, panel: "rank", options: ["A", "B", "C"] }
//
// Render:
//   `# Qn: <question>`
//   `  1. A`
//   `  2. B`
//   `  3. C`
//   `  (rank — type the order at the start of a line, e.g. 3,1,2 — or "ok")`
//
// Parse: a column-0 line of numbers (`3,1,2` / `3 1 2` / `3>1>2`) is mapped
// back to labels and returned as a numbered list; "ok" keeps the shown order;
// any other text is returned as written.

import { proseMatcher, optionLabel } from "./prose.js";

const OPTION_LINE = /^\s+\d+\.\s+/;
const HINT_LINE = /^\s*\(rank\b/;
const HR_LINE = /^\s*---+\s*$/;

export function render(question, opts = {}) {
  const indent = " ".repeat(opts.indentWidth ?? 2);
  const labels = (question.options ?? []).map(optionLabel);
  const out = [`# ${question.qid}: ${String(question.question ?? "").replace(/\s*\n\s*/g, " ")}`, ""];
  labels.forEach((l, i) => out.push(`${indent}${i + 1}. ${l}`));
  out.push(`${indent}(rank — type the order at the start of a line, e.g. ${labels.map((_, i) => i + 1).reverse().join(",")} — or "ok")`);
  out.push("");
  return out.join("\n") + "\n";
}

export function parse(blockText, opts = {}) {
  const labels = (opts.options ?? []).map(optionLabel);
  const isProse = proseMatcher(opts.question ?? null, opts.header ?? "");
  const written = [];
  for (const raw of blockText.split(/\r?\n/)) {
    if (!raw.trim() || HR_LINE.test(raw) || HINT_LINE.test(raw) || OPTION_LINE.test(raw) || isProse(raw)) continue;
    written.push(raw.trim());
  }
  if (!written.length) return null;
  const first = written[0];
  if (/^ok$/i.test(first) && labels.length) return labels.map((l, i) => `${i + 1}. ${l}`).join("\n");
  if (/^[\d\s,>]+$/.test(first) && labels.length) {
    const order = first.split(/[\s,>]+/).filter(Boolean).map(Number);
    if (order.every((n) => n >= 1 && n <= labels.length)) {
      return order.map((n, i) => `${i + 1}. ${labels[n - 1]}`).join("\n");
    }
  }
  return written.join("\n");
}
