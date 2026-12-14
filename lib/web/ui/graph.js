// graph.js — the `flow` panel's data model. Pure ES module, no DOM, no Node
// APIs: the browser imports it from the page and Node imports it for the
// editor fallback and tests.
//
// Graph shape (what Claude writes in questions.json under `flow`):
//   {
//     direction?: "LR" | "TB",          // default: TB if any box has code, else LR
//     nodes: [{ id, label, kind?, code?, lang?, note?, link?, position?: {x, y} }],
//     edges: [{ from, to, label?, step? }]   // step: execution order, shown as "1."
//   }
// kind: "service" | "db" | "queue" | "client" | "external" | "code" | anything.
// A node with `code` is drawn as a code box; arrows then read as execution flow.
//
// Review mode (lib/review.js builds these from the real files):
//   node.about       Claude's one-line explanation, read-only
//   node.review      { file, start, end, change: "new"|"modified"|"unchanged"|"deleted",
//                      rows: [[" "|"+"|"-", text, lineNo|null], …] }   the diff
//   node.verdict     reviewer: "ok" | "change" | ""
//   node.suggestion  reviewer's replacement code, "" if none

const str = (v) => (v == null ? "" : String(v));

export function normalize(flow = {}) {
  const nodes = (flow.nodes ?? []).map((n, i) => ({
    id: str(n.id ?? `n${i + 1}`),
    label: str(n.label ?? n.id ?? `Box ${i + 1}`),
    kind: str(n.kind ?? (n.code ? "code" : "")),
    code: str(n.code),
    lang: str(n.lang),
    note: str(n.note),
    link: str(n.link),
    about: str(n.about),
    verdict: n.verdict === "ok" || n.verdict === "change" ? n.verdict : "",
    suggestion: str(n.suggestion),
    ...(n.review && typeof n.review === "object" ? { review: n.review } : {}),
    ...(n.position && Number.isFinite(n.position.x) && Number.isFinite(n.position.y)
      ? { position: { x: n.position.x, y: n.position.y } }
      : {}),
  }));
  const ids = new Set(nodes.map((n) => n.id));
  const edges = (flow.edges ?? [])
    .map((e) => ({
      from: str(e.from ?? e.source),
      to: str(e.to ?? e.target),
      label: str(e.label),
      ...(e.step != null && e.step !== "" ? { step: Number(e.step) } : {}),
    }))
    .filter((e) => ids.has(e.from) && ids.has(e.to));
  const direction = flow.direction === "TB" || flow.direction === "LR"
    ? flow.direction
    : nodes.some((n) => n.code) ? "TB" : "LR";
  return { direction, nodes, edges };
}

/** Rough rendered size, used only for spacing the auto layout. */
export function sizeOf(n) {
  const rows = n.review?.rows ? n.review.rows.map((r) => r[1] ?? "") : n.code ? n.code.split("\n") : [];
  const lines = Math.min(rows.length, 14);
  const longest = rows.reduce((m, r) => Math.max(m, r.length + (n.review ? 6 : 0)), 0);
  const boxed = rows.length > 0;
  return {
    w: boxed ? Math.min(560, Math.max(260, Math.round(longest * 7.3) + 24)) : 190,
    h: (boxed ? 50 + lines * 18 : 52) + (n.note ? 22 : 0) + (n.about ? 22 : 0),
  };
}

/**
 * Longest-path layering (back edges ignored), one barycenter pass to cut
 * crossings. Fills `position` for nodes that lack one; `all` re-lays every node.
 */
export function layout(graph, { all = false } = {}) {
  const { nodes, edges, direction } = graph;
  const preds = new Map(nodes.map((n) => [n.id, []]));
  for (const e of edges) if (e.from !== e.to) preds.get(e.to)?.push(e.from);
  const rank = new Map();
  const onStack = new Set();
  const visit = (id) => {
    if (rank.has(id)) return rank.get(id);
    onStack.add(id);
    let r = 0;
    for (const p of preds.get(id) ?? []) if (!onStack.has(p)) r = Math.max(r, visit(p) + 1);
    onStack.delete(id);
    rank.set(id, r);
    return r;
  };
  for (const n of nodes) visit(n.id);

  const layers = [];
  nodes.forEach((n, i) => (layers[rank.get(n.id)] ??= []).push({ n, i }));
  const slot = new Map();
  layers.forEach((layer, r) => {
    if (r > 0) {
      const bary = ({ n, i }) => {
        const ps = (preds.get(n.id) ?? []).filter((p) => slot.has(p));
        return ps.length ? ps.reduce((s, p) => s + slot.get(p), 0) / ps.length : i;
      };
      layer.sort((a, b) => bary(a) - bary(b) || a.i - b.i);
    }
    layer.forEach(({ n }, k) => slot.set(n.id, k));
  });

  const TB = direction === "TB";
  const gapMain = TB ? 70 : 90; // between layers
  const gapCross = TB ? 40 : 30; // within a layer
  let offset = 0;
  const pos = new Map();
  for (const layer of layers) {
    if (!layer) continue;
    const sizes = layer.map(({ n }) => sizeOf(n));
    const depth = Math.max(...sizes.map((s) => (TB ? s.h : s.w)));
    const spans = sizes.map((s) => (TB ? s.w : s.h));
    const total = spans.reduce((a, b) => a + b, 0) + gapCross * (layer.length - 1);
    let cross = -total / 2;
    layer.forEach(({ n }, k) => {
      pos.set(n.id, TB ? { x: cross, y: offset } : { x: offset, y: cross });
      cross += spans[k] + gapCross;
    });
    offset += depth + gapMain;
  }
  return {
    ...graph,
    nodes: nodes.map((n) => (all || !n.position ? { ...n, position: pos.get(n.id) } : n)),
  };
}

const edgeKey = (e) => `${e.from}->${e.to}`;
const keyed = (edges) => {
  const seen = new Map();
  return edges.map((e) => {
    const k = edgeKey(e);
    const c = seen.get(k) ?? 0;
    seen.set(k, c + 1);
    return [c ? `${k}#${c}` : k, e];
  });
};

/** Semantic changes from `a` (proposal) to `b` (user's version). Moves are not changes. */
export function diff(a, b) {
  const A = new Map(a.nodes.map((n) => [n.id, n]));
  const B = new Map(b.nodes.map((n) => [n.id, n]));
  const out = [];
  for (const n of b.nodes) if (!A.has(n.id)) out.push({ type: "node_added", id: n.id, label: n.label, kind: n.kind, code: n.code, lang: n.lang, note: n.note });
  for (const n of a.nodes) if (!B.has(n.id)) out.push({ type: "node_removed", id: n.id, label: n.label });
  for (const n of b.nodes) {
    const o = A.get(n.id);
    if (!o) continue;
    if (o.label !== n.label) out.push({ type: "renamed", id: n.id, from: o.label, to: n.label });
    if (o.kind !== n.kind) out.push({ type: "kind_changed", id: n.id, label: n.label, from: o.kind, to: n.kind });
    if (o.code.trim() !== n.code.trim()) out.push({ type: "code_changed", id: n.id, label: n.label, code: n.code, lang: n.lang || o.lang });
    if (o.note.trim() !== n.note.trim() && n.note.trim()) out.push({ type: "note", id: n.id, label: n.label, note: n.note.trim() });
  }
  const EA = new Map(keyed(a.edges));
  const EB = new Map(keyed(b.edges));
  for (const [k, e] of EB) {
    const o = EA.get(k);
    if (!o) {
      out.push({ type: "edge_added", from: e.from, to: e.to, label: e.label, ...(e.step != null ? { step: e.step } : {}) });
      continue;
    }
    if (o.label !== e.label) out.push({ type: "edge_relabeled", from: e.from, to: e.to, was: o.label, label: e.label });
    // Renumbering arrows is how the user reorders the execution flow.
    if ((o.step ?? null) !== (e.step ?? null)) out.push({ type: "step_changed", from: e.from, to: e.to, was: o.step ?? null, step: e.step ?? null });
  }
  for (const [k, e] of EA) if (!EB.has(k)) out.push({ type: "edge_removed", from: e.from, to: e.to, label: e.label });
  return out;
}

const quote = (s) => `"${str(s).replace(/"/g, "'")}"`;

/** Human-readable change list, one line (or code block) per change. */
export function describe(changes, a, b) {
  const name = (id) => {
    const n = b.nodes.find((x) => x.id === id) ?? a.nodes.find((x) => x.id === id);
    return quote(n?.label ?? id);
  };
  const fence = (code, lang) => `\n\`\`\`${lang || ""}\n${code.replace(/\s+$/, "")}\n\`\`\``;
  return changes.map((c) => {
    switch (c.type) {
      case "node_added":
        return `- Added ${c.code ? "code step" : "box"} ${quote(c.label)}${c.kind && c.kind !== "code" ? ` (${c.kind})` : ""}${c.note ? `: ${c.note}` : ""}${c.code ? fence(c.code, c.lang) : ""}`;
      case "node_removed":
        return `- Removed ${quote(c.label)}`;
      case "renamed":
        return `- Renamed ${quote(c.from)} to ${quote(c.to)}`;
      case "kind_changed":
        return `- Changed ${quote(c.label)} from ${c.from || "box"} to ${c.to || "box"}`;
      case "code_changed":
        return `- Changed the code in ${quote(c.label)}:${fence(c.code, c.lang)}`;
      case "note":
        return `- Note on ${quote(c.label)}: ${c.note}`;
      case "edge_added":
        return `- Added arrow ${c.step != null ? `${c.step}. ` : ""}${name(c.from)} → ${name(c.to)}${c.label ? ` (${c.label})` : ""}`;
      case "step_changed":
        return c.step == null
          ? `- Arrow ${name(c.from)} → ${name(c.to)} is no longer step ${c.was}`
          : `- Arrow ${name(c.from)} → ${name(c.to)} is now step ${c.step}${c.was != null ? ` (was ${c.was})` : ""}`;
      case "edge_removed":
        return `- Removed arrow ${name(c.from)} → ${name(c.to)}${c.label ? ` (${c.label})` : ""}`;
      case "edge_relabeled":
        return `- Relabeled arrow ${name(c.from)} → ${name(c.to)}: ${quote(c.was)} to ${quote(c.label)}`;
      default:
        return `- ${JSON.stringify(c)}`;
    }
  });
}

/** Mermaid flowchart of the graph (code bodies left out; they travel in `changes`). */
export function toMermaid(graph) {
  const safe = new Map();
  graph.nodes.forEach((n, i) => {
    const ok = /^[A-Za-z][\w]*$/.test(n.id) && !/^(end|graph|subgraph|flowchart|style|class|click)$/i.test(n.id);
    safe.set(n.id, ok ? n.id : `n${i + 1}`);
  });
  const label = (s) => `"${str(s).replace(/"/g, "#quot;")}"`;
  const shape = (n) => {
    const l = label(n.label);
    if (n.kind === "db") return `[(${l})]`;
    if (n.kind === "queue") return `[[${l}]]`;
    if (n.kind === "client") return `([${l}])`;
    if (n.kind === "external") return `{{${l}}}`;
    return `[${l}]`;
  };
  const lines = [`flowchart ${graph.direction === "TB" ? "TD" : "LR"}`];
  for (const n of graph.nodes) lines.push(`  ${safe.get(n.id)}${shape(n)}`);
  for (const e of graph.edges) {
    const text = [e.step != null ? `${e.step}.` : "", e.label].filter(Boolean).join(" ");
    const arrow = text ? `-->|${label(text).replace(/\|/g, "#124;")}|` : "-->";
    lines.push(`  ${safe.get(e.from)} ${arrow} ${safe.get(e.to)}`);
  }
  return lines.join("\n");
}

/** What Claude reads: change list + resulting Mermaid, or null when nothing changed. */
export function answerFor(original, current) {
  const changes = diff(original, current);
  if (!changes.length) return null;
  const text =
    `Changes to the proposed design:\n${describe(changes, original, current).join("\n")}\n\n` +
    `Resulting design:\n\`\`\`mermaid\n${toMermaid(current)}\n\`\`\``;
  return { text, changes };
}

// ---------- review mode ----------

const where = (n) => (n.review?.file ? ` (${n.review.file}${n.review.start ? `:${n.review.start}-${n.review.end}` : ""})` : "");

/**
 * Answer for a code review. `extra`: { approved, outside: [{file, start, end, comment, seen}] }.
 * verdict: "approved" | "changes_requested" | "commented"; null when the reviewer did nothing.
 */
export function reviewAnswer(original, current, { approved = false, outside = [] } = {}) {
  const O = new Map(original.nodes.map((n) => [n.id, n]));
  const reviewed = current.nodes.filter((n) => O.has(n.id));
  const structure = diff(original, current).filter((c) => c.type !== "note");
  const isSuggestion = (n) => n.suggestion.trim() && n.suggestion.trim() !== n.code.trim();
  const change = reviewed.filter((n) => n.verdict === "change" || isSuggestion(n));
  const commented = reviewed.filter((n) => n.note.trim());
  const outsideNotes = outside.filter((o) => o.comment && o.comment.trim());
  const codeBoxes = reviewed.filter((n) => n.review && n.review.change !== "unchanged");
  const allOk = codeBoxes.length > 0 && codeBoxes.every((n) => n.verdict === "ok");

  let verdict;
  if (change.length || structure.length) verdict = "changes_requested";
  else if (approved || (allOk && !outsideNotes.length)) verdict = "approved";
  else if (commented.length || outsideNotes.length || reviewed.some((n) => n.verdict)) verdict = "commented";
  else return null;

  const lines = [
    verdict === "approved"
      ? "Code review: approved."
      : verdict === "changes_requested"
        ? "Code review: changes requested."
        : "Code review: comments, not approved yet.",
  ];
  const boxLines = [];
  for (const n of reviewed) {
    const sug = isSuggestion(n);
    if (!n.verdict && !n.note.trim() && !sug) continue;
    const state = n.verdict === "ok" ? "looks good" : n.verdict === "change" || sug ? "needs change" : "comment";
    let l = `- ${quote(n.label)}${where(n)}: ${state}${n.note.trim() ? `. ${n.note.trim()}` : ""}`;
    if (sug) l += `\n  Suggested code:\n\`\`\`${n.lang || ""}\n${n.suggestion.replace(/\s+$/, "")}\n\`\`\``;
    boxLines.push(l);
  }
  if (boxLines.length) lines.push("", "Boxes:", ...boxLines);
  const untouched = codeBoxes.filter((n) => !n.verdict && !n.note.trim() && !isSuggestion(n));
  if (untouched.length && verdict !== "approved") lines.push("", `Not marked yet: ${untouched.map((n) => quote(n.label)).join(", ")}`);
  if (structure.length) lines.push("", "Changes to the flow:", ...describe(structure, original, current));
  if (outside.length) {
    const seen = outside.filter((o) => o.seen).length;
    lines.push("", `Changes outside the diagram: ${outside.length} (reviewer opened ${seen}).`);
    for (const o of outsideNotes) lines.push(`- ${o.file}${o.start ? `:${o.start}-${o.end}` : ""}: ${o.comment.trim()}`);
  }
  return { verdict, text: lines.join("\n"), changes: structure };
}
