// panels/scale.js — rating on a numeric scale (editor fallback for the browser
// panel of the same name).
//
// Question schema:
//   { qid, question, panel: "scale", min?: 1, max?: 5, step?: 1,
//     labels?: { "1": "Never", "5": "Always" } }
//
// In the editor it is a radio list of the scale points; the browser shows a
// segmented control.

import * as radio from "./radio.js";

function points(q) {
  const min = Number(q.min ?? 1);
  const max = Number(q.max ?? 5);
  const step = Number(q.step ?? 1) || 1;
  const labels = q.labels ?? {};
  const out = [];
  for (let v = min; v <= max; v += step) out.push(labels[v] ? `${v} (${labels[v]})` : String(v));
  return out;
}

export function render(question, opts = {}) {
  return radio.render({ ...question, options: points(question) }, opts);
}

export function parse(blockText, opts = {}) {
  return radio.parse(blockText, opts);
}
