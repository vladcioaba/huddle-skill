// panels/flow.js — architecture / execution-flow panel, markdown-editor fallback.
//
// Question schema (shared with the browser panel, see lib/web/ui/graph.js):
//   { qid, question, panel: "flow",
//     flow: {
//       direction?: "TB" | "LR",
//       nodes: [{ id, label, kind?, code?, lang?, note?, link? }],
//       edges: [{ from, to, label?, step? }]
//     }
//   }
//
// The browser shows an editable React Flow canvas. In the editor the same graph
// is a Mermaid fence the user can rewrite, followed by each box's code for
// reference. Parse returns the edited Mermaid as a fenced block, or null when the
// fence is untouched.

import { normalize, toMermaid } from "../web/ui/graph.js";
import * as diagram from "./diagram.js";

function starterOf(question) {
  return toMermaid(normalize(question.flow ?? {}));
}

export function render(question, opts = {}) {
  const indent = " ".repeat(opts.indentWidth ?? 2);
  const g = normalize(question.flow ?? {});
  let out = diagram.render({ ...question, diagram: toMermaid(g), lang: "mermaid" }, opts);
  const coded = g.nodes.filter((n) => n.code || n.note || n.link);
  if (coded.length) {
    const ref = [`${indent}Box details (for reference; edit the diagram above, or leave a note):`];
    for (const n of coded) {
      ref.push("");
      ref.push(`${indent}${n.id}: ${n.label}${n.link ? `  (${n.link})` : ""}${n.note ? `  — ${n.note}` : ""}`);
      if (n.code) {
        ref.push(`${indent}\`\`\`${n.lang}`);
        for (const line of n.code.split("\n")) ref.push(`${indent}${line}`);
        ref.push(`${indent}\`\`\``);
      }
    }
    out = `${out.replace(/\n+$/, "")}\n\n${ref.join("\n")}\n\n`;
  }
  return out;
}

export function parse(blockText, opts = {}) {
  const starter = opts.flow ? starterOf({ flow: opts.flow }) : opts.starter;
  const edited = diagram.parse(blockText, { ...opts, starter });
  return edited ? `Edited design:\n\`\`\`mermaid\n${edited}\n\`\`\`` : null;
}
