// panels/prose.js — shared helper: is this line part of the rendered question,
// or is it the user's answer?
//
// The renderer word-wraps question text and indents continuation lines, so
// "indented" alone cannot mean "question prose" — editors with autoindent make
// users type indented answers, and treating those as prose silently discards
// them (which makes a question look unanswered and reopens the form).
//
// Matching is by whole tokens, in order. The renderer only ever breaks lines at
// whitespace, so every rendered prose line is a contiguous run of question
// tokens. A raw substring test is too loose: an indented answer "no" is a
// substring of "not" and was silently dropped.

const tokens = (s) => s.split(/\s+/).filter(Boolean);

/** Index of `needle` as a contiguous run inside `hay`, searching from `from`. */
function indexOfRun(hay, needle, from) {
  outer: for (let i = from; i + needle.length <= hay.length; i++) {
    for (let j = 0; j < needle.length; j++) {
      if (hay[i + j] !== needle[j]) continue outer;
    }
    return i;
  }
  return -1;
}

/**
 * Build a per-block matcher. Call it on each body line in order; it returns
 * true for lines that belong to the rendered question.
 *
 * @param {string|null} questionText  The question as it was rendered.
 * @param {string} [headerText]       Text after `# Qn: ` (already consumed).
 */
export function proseMatcher(questionText, headerText = "") {
  const q = questionText ? tokens(questionText) : null;
  let pos = 0;
  if (q && headerText) {
    const h = tokens(headerText);
    if (indexOfRun(q, h, 0) === 0) pos = h.length;
  }
  return (raw) => {
    if (!/^\s/.test(raw)) return false; // column 0 is never question prose
    const t = tokens(raw);
    if (t.length === 0) return false;
    if (!q) return true; // no question text → legacy: indented = prose
    if (pos >= q.length) return false; // whole question already seen → answer
    const at = indexOfRun(q, t, pos);
    if (at < 0) return false;
    pos = at + t.length;
    return true;
  };
}

/** Stateless one-shot form, kept for callers that test a single line. */
export function isQuestionProse(raw, questionText) {
  return proseMatcher(questionText)(raw);
}

/** Option entries may be strings or {label, description, preview} objects. */
export const optionLabel = (o) =>
  typeof o === "string" ? o : String(o?.label ?? o?.value ?? "");
