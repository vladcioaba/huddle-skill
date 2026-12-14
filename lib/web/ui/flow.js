// flow.js — editable architecture / execution-flow canvas (React Flow).
//
// Loaded on demand by app.js for `panel: "flow"` questions. React and
// @xyflow/react come from esm.sh pinned to one React copy (?deps=), so no build
// step and nothing vendored. If this module fails to load, app.js falls back to
// a clickable Mermaid drawing of the same graph.
//
// mountFlow(container, q, { onChange, onExpand }) → { graph(), set(graph) }
//
// q.mode === "review": boxes hold code Claude already wrote (lib/review.js reads
// it from disk with its diff). The reviewer marks each box "Looks good" or
// "Needs change", comments, or suggests replacement code.

import React from "https://esm.sh/react@18.3.1";
import { createRoot } from "https://esm.sh/react-dom@18.3.1/client";
import {
  ReactFlow,
  ReactFlowProvider,
  Background,
  Controls,
  Panel,
  Handle,
  Position,
  MarkerType,
  applyNodeChanges,
  applyEdgeChanges,
  useReactFlow,
} from "https://esm.sh/@xyflow/react@12?deps=react@18.3.1,react-dom@18.3.1";
import { normalize, layout } from "./graph.js";

const h = React.createElement;
const { useState, useEffect, useCallback, useMemo, useRef } = React;
const CSS_URL = "https://cdn.jsdelivr.net/npm/@xyflow/react@12/dist/style.css";
const KINDS = ["service", "db", "queue", "client", "external", "code"];
const MOD = /Mac|iPhone|iPad/.test(navigator.platform) ? "⌘" : "Ctrl";

const edgeText = (d) => [d?.step != null && d.step !== "" ? `${d.step}.` : "", d?.label ?? ""].filter(Boolean).join(" ");
const vscodeHref = (loc) =>
  `vscode://file${String(loc).startsWith("/") ? "" : "/"}${encodeURI(String(loc).replace(/\\/g, "/"))}`;

function toRF(graph) {
  return {
    nodes: graph.nodes.map(({ id, position, ...data }) => ({
      id,
      type: "box",
      position: position ?? { x: 0, y: 0 },
      dragHandle: ".fl-head",
      data,
    })),
    edges: graph.edges.map((e, i) => ({
      id: `e${i}-${e.from}-${e.to}`,
      source: e.from,
      target: e.to,
      data: { label: e.label, ...(e.step != null ? { step: e.step } : {}) },
    })),
  };
}

function fromRF(nodes, edges, direction) {
  return {
    direction,
    nodes: nodes.map((n) => ({
      id: n.id,
      ...n.data,
      label: n.data.label ?? "",
      kind: n.data.kind ?? "",
      code: n.data.code ?? "",
      lang: n.data.lang ?? "",
      note: n.data.note ?? "",
      link: n.data.link ?? "",
      position: { x: Math.round(n.position.x), y: Math.round(n.position.y) },
    })),
    edges: edges.map((e) => ({
      from: e.source,
      to: e.target,
      label: e.data?.label ?? "",
      ...(e.data?.step != null && e.data.step !== "" ? { step: Number(e.data.step) } : {}),
    })),
  };
}

// ---------- node ----------

const FLAGS = { new: "new", changed: "edited", ok: "looks good", change: "needs change" };
const CHANGE_TAG = { new: "new file", modified: "changed", unchanged: "unchanged", deleted: "deleted" };

function DiffView({ rows }) {
  return h(
    "pre",
    { className: "fl-pre fl-diff nowheel" },
    rows.map(([t, text, n], i) =>
      h(
        "div",
        { key: i, className: `fl-dl${t === "+" ? " is-add" : t === "-" ? " is-del" : ""}` },
        h("span", { className: "fl-ln" }, n ?? ""),
        h("span", { className: "fl-sign" }, t === " " ? "" : t),
        h("code", null, text || " "),
      ),
    ),
  );
}

function BoxNode({ data, selected }) {
  const TB = data.dir === "TB";
  const rv = data.review;
  const tag = data.kind && data.kind !== "code" ? data.kind : data.lang || null;
  const boxed = data.code || rv?.rows?.length;
  return h(
    "div",
    {
      className: `fl-node${boxed ? " fl-code-node" : ""}${selected ? " is-selected" : ""}${data.status ? ` is-${data.status}` : ""}`,
      "data-kind": data.kind || "box",
    },
    h(Handle, { type: "target", position: TB ? Position.Top : Position.Left }),
    h(
      "div",
      { className: "fl-head" },
      h("span", { className: "fl-label" }, data.label || "Untitled"),
      tag ? h("span", { className: "fl-kind" }, tag) : null,
      rv?.change && rv.change !== "modified" ? h("span", { className: "fl-kind" }, CHANGE_TAG[rv.change]) : null,
      data.status ? h("span", { className: "fl-flag" }, FLAGS[data.status]) : null,
    ),
    rv?.file ? h("div", { className: "fl-file" }, `${rv.file}${rv.start ? `:${rv.start}–${rv.end}` : ""}`) : null,
    rv?.rows?.length ? h(DiffView, { rows: rv.rows }) : data.code ? h("pre", { className: "fl-pre nowheel" }, h("code", null, data.code)) : null,
    data.about ? h("div", { className: "fl-about" }, data.about) : null,
    data.note ? h("div", { className: "fl-note" }, data.note) : null,
    h(Handle, { type: "source", position: TB ? Position.Bottom : Position.Right }),
  );
}
const nodeTypes = { box: BoxNode };

// ---------- inspector ----------

function Field({ label, children }) {
  return h("label", { className: "fl-field" }, h("span", null, label), children);
}

function ReviewInspector({ node, patchNode }) {
  const d = node.data;
  const rv = d.review ?? {};
  const [suggesting, setSuggesting] = useState(!!d.suggestion);
  const verdictBtn = (v, text) =>
    h(
      "button",
      {
        type: "button",
        className: `btn btn-sm fl-verdict${d.verdict === v ? " is-on" : ""}`,
        "aria-pressed": d.verdict === v,
        onClick: () => patchNode({ verdict: d.verdict === v ? "" : v }),
      },
      text,
    );
  return h(
    "div",
    { className: "fl-inspector" },
    h("div", { className: "fl-title" }, d.label),
    rv.file ? h("div", { className: "fl-file" }, `${rv.file}${rv.start ? `:${rv.start}–${rv.end}` : ""}`) : null,
    d.link ? h("a", { href: vscodeHref(d.link) }, "Open in VS Code") : null,
    d.about ? h("p", { className: "fl-about-text" }, d.about) : null,
    h("div", { className: "fl-row fl-verdicts" }, verdictBtn("ok", "Looks good"), verdictBtn("change", "Needs change")),
    h(
      Field,
      { label: "Comment for Claude" },
      h("textarea", { className: "field small", rows: 3, value: d.note, placeholder: "What should change, or a question", onChange: (e) => patchNode({ note: e.target.value }) }),
    ),
    suggesting
      ? h(
          Field,
          { label: "Suggested code (replaces this box's code)" },
          h("textarea", {
            className: "field mono small",
            rows: 9,
            spellCheck: false,
            value: d.suggestion || d.code,
            onChange: (e) => patchNode({ suggestion: e.target.value }),
          }),
        )
      : d.code
        ? h("button", { type: "button", className: "link", onClick: () => setSuggesting(true) }, "Suggest an edit")
        : null,
  );
}

function Inspector({ node, edge, patchNode, patchEdge, remove, review, isOriginal }) {
  if (node && review && isOriginal(node.id)) return h(ReviewInspector, { key: node.id, node, patchNode });
  if (node) {
    const d = node.data;
    const hasCode = d.code !== "" || d.kind === "code";
    return h(
      "div",
      { className: "fl-inspector" },
      h(Field, { label: "Name" }, h("input", { className: "field small", value: d.label, onChange: (e) => patchNode({ label: e.target.value }) })),
      h(
        Field,
        { label: "Kind" },
        h(
          "select",
          { className: "field small", value: d.kind || "", onChange: (e) => patchNode({ kind: e.target.value }) },
          h("option", { value: "" }, "box"),
          ...[...new Set([...KINDS, d.kind].filter(Boolean))].map((k) => h("option", { key: k, value: k }, k)),
        ),
      ),
      hasCode
        ? h(
            React.Fragment,
            null,
            h(Field, { label: "Code" }, h("textarea", { className: "field mono small", rows: 7, spellCheck: false, value: d.code, onChange: (e) => patchNode({ code: e.target.value }) })),
            h(Field, { label: "Language" }, h("input", { className: "field small", value: d.lang, placeholder: "ts, py, go…", onChange: (e) => patchNode({ lang: e.target.value }) })),
          )
        : h("button", { type: "button", className: "link", onClick: () => patchNode({ code: "// ", kind: d.kind || "code" }) }, "Add code to this box"),
      h(
        Field,
        { label: "Comment for Claude" },
        h("textarea", { className: "field small", rows: 2, value: d.note, placeholder: "What should change here, or why", onChange: (e) => patchNode({ note: e.target.value }) }),
      ),
      h(Field, { label: "Source file" }, h("input", { className: "field small", value: d.link, placeholder: "/abs/path/file.ts:42", onChange: (e) => patchNode({ link: e.target.value }) })),
      h(
        "div",
        { className: "fl-row" },
        d.link ? h("a", { href: vscodeHref(d.link) }, "Open in VS Code") : h("span"),
        h("button", { type: "button", className: "btn btn-sm", onClick: remove }, "Delete box"),
      ),
    );
  }
  if (edge) {
    return h(
      "div",
      { className: "fl-inspector" },
      h(Field, { label: "Arrow label" }, h("input", { className: "field small", value: edge.data?.label ?? "", placeholder: "calls, returns, emits…", onChange: (e) => patchEdge({ label: e.target.value }) })),
      h(
        Field,
        { label: "Step" },
        h("input", { className: "field small", type: "number", min: 1, value: edge.data?.step ?? "", placeholder: "order in the flow", onChange: (e) => patchEdge({ step: e.target.value === "" ? null : Number(e.target.value) }) }),
      ),
      h("div", { className: "fl-row" }, h("span"), h("button", { type: "button", className: "btn btn-sm", onClick: remove }, "Delete arrow")),
    );
  }
  if (review)
    return h(
      "div",
      { className: "fl-inspector fl-help" },
      h("p", null, "Click a box to see its code change, then mark it Looks good or Needs change, comment, or suggest an edit."),
      h("p", null, "Arrows show the order the code runs in. Drag from a dot to another box to draw a missing call; select an arrow to relabel or renumber it."),
      h("p", null, `Drag the background to pan. Pinch or ${MOD}-scroll to zoom.`),
    );
  return h(
    "div",
    { className: "fl-inspector fl-help" },
    h("p", null, "Drag a box by its title to move it."),
    h("p", null, "Drag from a dot on one box to another box to draw an arrow."),
    h("p", null, "Click a box or arrow to edit it here. Delete or Backspace removes it."),
    h("p", null, `Drag the background to pan. Pinch or ${MOD}-scroll to zoom.`),
  );
}

// ---------- editor ----------

function Editor({ start, original, onGraph, onExpand, container, review }) {
  const rf = useReactFlow();
  const dir = start.direction;
  const [nodes, setNodes] = useState(() => toRF(start).nodes);
  const [edges, setEdges] = useState(() => toRF(start).edges);
  const counter = useRef(1);
  const orig = useMemo(() => new Map(original.nodes.map((n) => [n.id, n])), [original]);

  useEffect(() => {
    onGraph(fromRF(nodes, edges, dir));
  }, [nodes, edges]);

  const onNodesChange = useCallback((ch) => setNodes((ns) => applyNodeChanges(ch, ns)), []);
  const onEdgesChange = useCallback((ch) => setEdges((es) => applyEdgeChanges(ch, es)), []);
  const onConnect = useCallback((c) => {
    if (c.source === c.target) return;
    setEdges((es) => es.concat({ id: `u${Date.now().toString(36)}${counter.current++}`, source: c.source, target: c.target, data: { label: "" } }));
  }, []);

  const selNode = nodes.find((n) => n.selected);
  const selEdge = selNode ? null : edges.find((e) => e.selected);

  const patchNode = (patch) => setNodes((ns) => ns.map((n) => (n.id === selNode.id ? { ...n, data: { ...n.data, ...patch } } : n)));
  const patchEdge = (patch) => setEdges((es) => es.map((e) => (e.id === selEdge.id ? { ...e, data: { ...e.data, ...patch } } : e)));
  const remove = () => {
    if (selNode) {
      setNodes((ns) => ns.filter((n) => n.id !== selNode.id));
      setEdges((es) => es.filter((e) => e.source !== selNode.id && e.target !== selNode.id));
    } else if (selEdge) setEdges((es) => es.filter((e) => e.id !== selEdge.id));
  };

  const add = (withCode) => {
    const ids = new Set(nodes.map((n) => n.id));
    let k = nodes.length + 1;
    while (ids.has(`n${k}`)) k++;
    const id = `n${k}`;
    // Centre of the visible canvas, nudged so repeated adds don't stack exactly.
    const r = container.querySelector(".react-flow").getBoundingClientRect();
    const c = rf.screenToFlowPosition({ x: r.x + r.width / 2, y: r.y + r.height / 2 });
    const nudge = (nodes.length % 4) * 24;
    const position = { x: c.x - 95 + nudge, y: c.y - 26 + nudge };
    setNodes((ns) =>
      ns
        .map((n) => ({ ...n, selected: false }))
        .concat({
          id,
          type: "box",
          position,
          dragHandle: ".fl-head",
          selected: true,
          data: { label: withCode ? "New step" : "New box", kind: withCode ? "code" : "service", code: withCode ? "// " : "", lang: "", note: "", link: "" },
        }),
    );
  };
  const tidy = () => {
    const g = layout(fromRF(nodes, edges, dir), { all: true });
    const at = new Map(g.nodes.map((n) => [n.id, n.position]));
    setNodes((ns) => ns.map((n) => ({ ...n, position: at.get(n.id) })));
    setTimeout(() => rf.fitView({ padding: 0.15, duration: 250 }), 30);
  };
  const reset = () => {
    const g = toRF(layout(original, { all: true }));
    setNodes(g.nodes);
    setEdges(g.edges);
    setTimeout(() => rf.fitView({ padding: 0.15, duration: 250 }), 30);
  };

  const statusOf = (n) => {
    const o = orig.get(n.id);
    if (!o) return "new";
    const d = n.data;
    if (review) return d.verdict === "change" || (d.suggestion && d.suggestion.trim() !== d.code.trim()) ? "change" : d.verdict === "ok" ? "ok" : null;
    return o.label !== d.label || o.kind !== d.kind || o.code.trim() !== d.code.trim() || o.note.trim() !== d.note.trim() ? "changed" : null;
  };
  const shownNodes = nodes.map((n) => ({ ...n, data: { ...n.data, dir, status: statusOf(n) } }));
  const shownEdges = edges.map((e) => ({
    ...e,
    type: "smoothstep",
    label: edgeText(e.data) || undefined,
    animated: !!e.selected,
    markerEnd: { type: MarkerType.ArrowClosed, width: 18, height: 18 },
  }));

  return h(
    "div",
    { className: "fl-shell" },
    h(
    ReactFlow,
    {
      nodes: shownNodes,
      edges: shownEdges,
      nodeTypes,
      onNodesChange,
      onEdgesChange,
      onConnect,
      fitView: true,
      fitViewOptions: { padding: 0.15, maxZoom: 1 },
      minZoom: 0.2,
      maxZoom: 2,
      colorMode: "system",
      deleteKeyCode: ["Backspace", "Delete"],
      // Embedded in a scrolling form: the wheel scrolls the page. Pinch, or
      // ⌘/Ctrl + wheel, zooms; dragging the background pans.
      zoomOnScroll: false,
      panOnScroll: false,
      preventScrolling: false,
      zoomOnPinch: true,
      zoomActivationKeyCode: ["Meta", "Control"],
    },
    h(Background, { gap: 18, size: 1 }),
    h(Controls, { showInteractive: false }),
    h(
      Panel,
      { position: "top-left", className: "fl-toolbar" },
      h("button", { type: "button", className: "btn btn-sm", onClick: () => add(false) }, "Add box"),
      h("button", { type: "button", className: "btn btn-sm", onClick: () => add(true) }, "Add code step"),
      h("button", { type: "button", className: "btn btn-sm", onClick: tidy }, "Tidy layout"),
      h("button", { type: "button", className: "btn btn-sm", onClick: reset }, "Reset"),
      h("button", { type: "button", className: "btn btn-sm", onClick: () => onExpand(() => setTimeout(() => rf.fitView({ padding: 0.15 }), 60)) },
        h("span", { className: "fl-when-small" }, "Expand"),
        h("span", { className: "fl-when-big" }, "Exit full view"),
      ),
    ),
    ),
    // Beside the canvas, not over it: an open inspector never hides a box.
    h("aside", { className: "fl-side" }, h(Inspector, { node: selNode, edge: selEdge, patchNode, patchEdge, remove, review, isOriginal: (id) => orig.has(id) })),
  );
}

let cssLoaded = false;
function loadCss() {
  if (cssLoaded) return;
  cssLoaded = true;
  // Before app.css so the page's own rules win on equal specificity.
  const link = document.createElement("link");
  link.rel = "stylesheet";
  link.href = CSS_URL;
  document.head.prepend(link);
}

export function mountFlow(container, q, { onChange, onExpand }) {
  loadCss();
  const original = normalize(q.flow ?? {});
  let current = layout(original);
  const root = createRoot(container);
  let key = 0;
  const render = (graph) =>
    root.render(
      h(
        ReactFlowProvider,
        { key: ++key },
        h(Editor, {
          start: graph,
          original,
          container,
          review: q.mode === "review",
          onExpand,
          onGraph: (g) => {
            current = g;
            onChange();
          },
        }),
      ),
    );
  render(current);
  // Diff rows are large and come from the question, so drafts and answers carry
  // the graph without them; put them back on restore.
  const withRows = (g) => ({
    ...g,
    nodes: g.nodes.map((n) => {
      const o = original.nodes.find((x) => x.id === n.id);
      return o?.review ? { ...n, review: o.review } : n;
    }),
  });
  return {
    graph: () => current,
    set: (g) => {
      current = layout(withRows(normalize(g)));
      render(current);
    },
  };
}
