// app.js — huddle form client. No framework, no build step.
//
// Each panel factory returns { el, get(), set(value), focus?() }:
//   get() → { text, value } | null   (text = what Claude reads)
//   set(value)                        restore from a saved draft

import * as Graph from "./graph.js";

const boot = JSON.parse(document.getElementById("boot").textContent);
const base = location.pathname.endsWith("/") ? location.pathname : `${location.pathname}/`;
const isMac = /Mac|iPhone|iPad/.test(navigator.platform);
const reduceMotion = matchMedia("(prefers-reduced-motion: reduce)");

// ---------- DOM + net helpers ----------

function h(tag, attrs = {}, ...kids) {
  const el = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs ?? {})) {
    if (v == null || v === false) continue;
    if (k === "class") el.className = v;
    else if (k === "html") el.innerHTML = v;
    else if (k.startsWith("on") && typeof v === "function") el.addEventListener(k.slice(2), v);
    else el.setAttribute(k, v === true ? "" : v);
  }
  for (const kid of kids.flat()) if (kid != null && kid !== false) el.append(kid);
  return el;
}

async function post(route, body) {
  const r = await fetch(base + route, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
  if (!r.ok) throw new Error(`${route}: ${r.status}`);
  return r.json();
}

const debounce = (fn, ms) => {
  let t;
  return (...a) => {
    clearTimeout(t);
    t = setTimeout(() => fn(...a), ms);
  };
};

const fileSrc = (p) => (/^(https?:|data:)/.test(p) ? p : `${base}file?p=${encodeURIComponent(p)}`);

// ---------- markdown (small, escape-first) ----------

const esc = (s) =>
  String(s).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);

function inline(s) {
  return String(s)
    .split(/(`[^`]+`)/)
    .map((part, i) => {
      if (i % 2) return `<code>${esc(part.slice(1, -1))}</code>`;
      return esc(part)
        .replace(/\*\*([^*]+)\*\*/g, "<strong>$1</strong>")
        .replace(/(^|[^*\w])\*([^*\s][^*]*)\*/g, "$1<em>$2</em>")
        .replace(/\[([^\]]+)\]\(((?:https?|vscode):[^)\s]+)\)/g, '<a href="$2" target="_blank" rel="noreferrer">$1</a>');
    })
    .join("");
}

function dedent(lines) {
  const ind = lines.filter((l) => l.trim()).map((l) => l.match(/^\s*/)[0].length);
  const n = ind.length ? Math.min(...ind) : 0;
  return lines.map((l) => l.slice(n));
}

function md(text) {
  const frag = document.createDocumentFragment();
  const lines = String(text ?? "").replace(/\r\n/g, "\n").split("\n");
  let para = [];
  let list = null;
  const flushPara = () => {
    if (para.length) frag.append(h("p", { html: inline(para.join(" ")) }));
    para = [];
  };
  const flushList = () => {
    if (list) frag.append(list);
    list = null;
  };
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    const fence = line.match(/^\s*```\s*([\w-]*)\s*$/);
    if (fence) {
      flushPara();
      flushList();
      const body = [];
      for (i++; i < lines.length && !/^\s*```\s*$/.test(lines[i]); i++) body.push(lines[i]);
      const src = dedent(body).join("\n");
      frag.append(fence[1] === "mermaid" ? diagramView(src) : h("pre", { class: "md-pre" }, h("code", {}, src)));
      continue;
    }
    const li = line.match(/^\s*([-*]|\d+[.)])\s+(.*)$/);
    if (li) {
      flushPara();
      if (!list) list = h(/\d/.test(li[1]) ? "ol" : "ul");
      list.append(h("li", { html: inline(li[2]) }));
      continue;
    }
    if (!line.trim()) {
      flushPara();
      flushList();
      continue;
    }
    flushList();
    para.push(line.trim());
  }
  flushPara();
  flushList();
  return frag;
}

// ---------- mermaid ----------

const MERMAID_URL = "https://cdn.jsdelivr.net/npm/mermaid@11/dist/mermaid.esm.min.mjs";
const darkMQ = matchMedia("(prefers-color-scheme: dark)");
let mermaidP = null;
let mermaidUnavailable = false;
let renderSeq = 0;
const redraws = new Set();

function mermaid() {
  mermaidP ??= import(MERMAID_URL)
    .then((m) => {
      const mm = m.default;
      mm.initialize({
        startOnLoad: false,
        securityLevel: "strict",
        theme: darkMQ.matches ? "dark" : "neutral",
        fontFamily: getComputedStyle(document.body).fontFamily,
      });
      return mm;
    })
    .catch((e) => {
      mermaidUnavailable = true;
      throw e;
    });
  return mermaidP;
}

darkMQ.addEventListener("change", () => {
  if (mermaidUnavailable) return;
  mermaidP = null;
  for (const redraw of redraws) redraw();
});

// Mermaid keeps parser state in module globals, so renders must not overlap.
let renderQueue = Promise.resolve();
function renderMermaid(src, stage) {
  const job = renderQueue.then(async () => {
    const mm = await mermaid();
    await mm.parse(src); // throws on bad syntax without leaving an error SVG in the DOM
    const { svg } = await mm.render(`hd-m${++renderSeq}`, src);
    stage.innerHTML = svg;
    return stage.querySelector("svg");
  });
  renderQueue = job.catch(() => {});
  return job;
}

function showSource(stage, src) {
  stage.replaceChildren(
    h(
      "p",
      { class: "stage-msg" },
      mermaidUnavailable
        ? "Diagrams need a network connection (Mermaid loads from jsDelivr). Here is the source instead."
        : "This diagram has a syntax error. Here is the source.",
    ),
    h("pre", { class: "md-pre" }, src),
  );
}

function diagramView(src) {
  const stage = h("div", { class: "stage" }, h("p", { class: "stage-msg" }, "Drawing diagram…"));
  const draw = () => renderMermaid(src, stage).catch(() => showSource(stage, src));
  draw();
  redraws.add(draw);
  return stage;
}

/** Clickable shapes in a rendered diagram, with the ids used in the source. */
function nodesOf(svg) {
  const out = [];
  for (const g of svg.querySelectorAll("g.node")) {
    const raw = g.getAttribute("data-id") || g.id || "";
    const m = raw.match(/(?:flowchart|classId|state|entity|id)-(.+?)-\d+$/);
    const id = g.getAttribute("data-id") || (m ? m[1] : raw);
    const label = (g.textContent || id).trim().replace(/\s+/g, " ");
    if (id) out.push({ g, id, label });
  }
  return out;
}

const cleanErr = (e) =>
  String(e?.message ?? e)
    .replace(/^Error:\s*/, "")
    .split("\n")
    .slice(0, 4)
    .join("\n");

// ---------- panels ----------

function normOpts(q) {
  return (q.options ?? []).map((o, i) =>
    typeof o === "string" ? { label: o, i } : { ...o, label: String(o.label ?? o.value ?? `Option ${i + 1}`), i },
  );
}

function previewOf(q, o) {
  const p = o.preview ?? (o.image ? { image: o.image } : null);
  if (!p) return null;
  const box = h("div", { class: "opt-preview" });
  if (p.mermaid) box.append(diagramView(p.mermaid));
  else if (p.code) box.append(h("pre", { class: "md-pre" }, h("code", {}, p.code)));
  else if (p.image) box.append(h("img", { src: fileSrc(p.image), alt: p.alt ?? o.label, loading: "lazy" }));
  else if (p.html) {
    box.append(
      h("iframe", {
        src: `${base}frame?q=${encodeURIComponent(q.qid)}&o=${o.i}`,
        sandbox: "allow-scripts",
        title: `Preview of ${o.label}`,
        loading: "lazy",
        style: p.height ? `height:${Number(p.height)}px` : null,
      }),
    );
  }
  return box;
}

function autosize(ta) {
  ta.style.height = "auto";
  ta.style.height = `${ta.scrollHeight + 2}px`;
}

function textPanel(q, changed) {
  const ta = h("textarea", {
    class: "field",
    rows: 3,
    placeholder: q.placeholder ?? "Type your answer",
    "aria-labelledby": `qt-${q.qid}`,
  });
  ta.addEventListener("input", () => {
    autosize(ta);
    changed();
  });
  return {
    el: ta,
    get: () => (ta.value.trim() ? { text: ta.value.trim(), value: ta.value.trim() } : null),
    set: (v) => {
      ta.value = typeof v === "string" ? v : "";
      requestAnimationFrame(() => autosize(ta));
    },
    fill: (v) => {
      ta.value = v;
      autosize(ta);
      changed();
    },
    focus: () => ta.focus(),
  };
}

function choicePanel(q, changed, multi) {
  const opts = normOpts(q);
  const hasPreview = opts.some((o) => o.preview || o.image);
  const wrap = h("div", {
    class: `opts${hasPreview ? " has-preview" : ""}`,
    role: multi ? "group" : "radiogroup",
    "aria-labelledby": `qt-${q.qid}`,
  });
  const inputs = [];
  const assumed = q.assumed != null ? String(q.assumed).trim().toLowerCase() : null;
  for (const o of opts) {
    const input = h("input", { type: multi ? "checkbox" : "radio", name: `hd-${q.qid}`, value: String(o.i) });
    input.addEventListener("change", changed);
    inputs.push(input);
    const isAssumed = assumed && assumed === o.label.toLowerCase();
    const tag = isAssumed ? "Claude's assumption" : o.recommended ? "Claude recommends" : null;
    wrap.append(
      h(
        "label",
        { class: `opt${multi ? " is-multi" : ""}` },
        input,
        h("span", { class: "mark", "aria-hidden": "true" }),
        h("span", {}, h("span", { class: "opt-label" }, o.label), tag ? h("span", { class: "opt-tag" }, tag) : null),
        o.description ? h("span", { class: "opt-desc", html: inline(o.description) }) : null,
        previewOf(q, o),
      ),
    );
  }
  let other = null;
  if (q.allow_other !== false) {
    other = h("input", {
      type: "text",
      class: "field small",
      placeholder: multi ? "Anything else? Add it here" : "None of these? Describe what you want",
      "aria-label": `Other answer for ${q.qid}`,
    });
    other.addEventListener("input", changed);
  }
  const picked = () => inputs.filter((i) => i.checked).map((i) => opts[Number(i.value)].label);
  return {
    el: h("div", { class: "opts-wrap" }, wrap, other ? h("div", { style: "margin-top:10px" }, other) : null),
    get: () => {
      const p = picked();
      const o = other?.value.trim() ?? "";
      if (!p.length && !o) return null;
      const text = [p.join(", "), o && (p.length ? `also: ${o}` : o)].filter(Boolean).join("; ");
      return {
        text,
        value: multi ? { choices: p, other: o || undefined } : { choice: p[0] ?? null, other: o || undefined },
      };
    },
    set: (v) => {
      if (!v || typeof v !== "object") return;
      const want = new Set(multi ? (v.choices ?? []) : [v.choice]);
      inputs.forEach((inp, k) => (inp.checked = want.has(opts[k].label)));
      if (other) other.value = v.other ?? "";
    },
    focus: () => inputs[0]?.focus(),
    hasAssumedOption: opts.some((o) => assumed && assumed === o.label.toLowerCase()),
  };
}

function scalePanel(q, changed) {
  const min = Number(q.min ?? 1);
  const max = Number(q.max ?? 5);
  const step = Number(q.step ?? 1);
  const labels = q.labels ?? {};
  let cur = null;
  const row = h("div", { class: "scale", role: "radiogroup", "aria-labelledby": `qt-${q.qid}` });
  const btns = [];
  const pick = h("p", { class: "scale-pick", "aria-live": "polite" });
  const paint = () => {
    for (const [v, b] of btns) b.setAttribute("aria-pressed", String(v === cur));
    pick.textContent = cur != null && labels[cur] ? labels[cur] : "";
  };
  for (let v = min; v <= max; v += step) {
    const b = h("button", { type: "button", "aria-pressed": "false", title: labels[v] ?? null }, String(v));
    b.addEventListener("click", () => {
      cur = cur === v ? null : v;
      paint();
      changed();
    });
    btns.push([v, b]);
    row.append(b);
  }
  const ends =
    labels[min] || labels[max]
      ? h("div", { class: "scale-ends" }, h("span", {}, labels[min] ?? ""), h("span", {}, labels[max] ?? ""))
      : null;
  return {
    el: h("div", {}, row, ends, pick),
    get: () =>
      cur == null ? null : { text: `${cur} on a ${min}–${max} scale${labels[cur] ? ` (${labels[cur]})` : ""}`, value: cur },
    set: (v) => {
      cur = typeof v === "number" ? v : null;
      paint();
    },
    focus: () => btns[0]?.[1].focus(),
  };
}

function rankPanel(q, changed) {
  let order = normOpts(q).map((o) => o.label);
  let touched = false;
  let dragFrom = null;
  const list = h("ol", { class: "rank", "aria-labelledby": `qt-${q.qid}` });
  const keep = h("button", { type: "button", class: "link" }, "This order is right as is");
  const move = (from, to, refocus) => {
    if (to < 0 || to >= order.length || from === to) return;
    const [x] = order.splice(from, 1);
    order.splice(to, 0, x);
    touched = true;
    draw();
    changed();
    if (refocus) list.children[to]?.querySelector(`[data-dir="${refocus}"]`)?.focus();
  };
  const draw = () => {
    keep.textContent = touched ? "Order set" : "This order is right as is";
    list.replaceChildren(
      ...order.map((label, i) => {
        const li = h(
          "li",
          { draggable: "true" },
          h("span", { class: "grip", "aria-hidden": "true" }, "⋮⋮"),
          h("span", { class: "pos" }, String(i + 1)),
          h("span", {}, label),
          h(
            "span",
            { class: "moves" },
            h("button", { type: "button", "data-dir": "up", "aria-label": `Move ${label} up`, disabled: i === 0, onclick: () => move(i, i - 1, "up") }, "↑"),
            h(
              "button",
              { type: "button", "data-dir": "down", "aria-label": `Move ${label} down`, disabled: i === order.length - 1, onclick: () => move(i, i + 1, "down") },
              "↓",
            ),
          ),
        );
        li.addEventListener("dragstart", (e) => {
          dragFrom = i;
          li.classList.add("is-dragging");
          e.dataTransfer.effectAllowed = "move";
          e.dataTransfer.setData("text/plain", label);
        });
        li.addEventListener("dragend", () => li.classList.remove("is-dragging"));
        li.addEventListener("dragover", (e) => {
          e.preventDefault();
          li.classList.add("is-over");
        });
        li.addEventListener("dragleave", () => li.classList.remove("is-over"));
        li.addEventListener("drop", (e) => {
          e.preventDefault();
          li.classList.remove("is-over");
          if (dragFrom != null) move(dragFrom, i);
          dragFrom = null;
        });
        return li;
      }),
    );
  };
  keep.addEventListener("click", () => {
    touched = true;
    draw();
    changed();
  });
  draw();
  return {
    el: h("div", {}, list, h("div", { class: "q-foot" }, keep)),
    get: () => (touched ? { text: order.map((l, i) => `${i + 1}. ${l}`).join("\n"), value: order } : null),
    set: (v) => {
      if (Array.isArray(v) && v.length === order.length && v.every((x) => order.includes(x))) {
        order = [...v];
        touched = true;
        draw();
      }
    },
  };
}

function imagePanel(q, changed, status) {
  let uploaded = [];
  const thumbs = h("div", { class: "thumbs" });
  const accept = (q.accept ?? []).map((e) => `.${String(e).replace(/^\./, "")}`).join(",") || "image/*";
  const picker = h("input", { type: "file", accept, multiple: true, hidden: true });
  const drop = h(
    "div",
    { class: "drop", tabindex: "0", role: "button", "aria-label": "Add images" },
    h("strong", {}, "Drop images here"),
    h("span", {}, "or paste from the clipboard, or click to choose files"),
  );
  const typed = h("textarea", { class: "field small paths", rows: 1, placeholder: "Or paste file paths, one per line" });
  const isImg = (p) => /\.(png|jpe?g|gif|webp|svg)$/i.test(p);
  const drawThumbs = () =>
    thumbs.replaceChildren(
      ...uploaded.map((p) =>
        h(
          "div",
          { class: "thumb" },
          isImg(p) ? h("img", { src: fileSrc(p), alt: "" }) : null,
          h("span", { title: p }, p.split(/[\\/]/).pop().replace(/^[a-z0-9]+-/, "")),
          h(
            "button",
            {
              type: "button",
              "aria-label": "Remove",
              onclick: () => {
                uploaded = uploaded.filter((x) => x !== p);
                drawThumbs();
                changed();
              },
            },
            "×",
          ),
        ),
      ),
    );
  const upload = async (f) => {
    const name = f.name || `pasted-${Date.now()}.png`;
    const r = await fetch(`${base}upload?name=${encodeURIComponent(name)}`, {
      method: "POST",
      headers: { "Content-Type": "application/octet-stream" },
      body: f,
    });
    if (!r.ok) throw new Error(`${name}: ${await r.text()}`);
    uploaded.push((await r.json()).path);
    drawThumbs();
    changed();
  };
  const take = (files) => {
    for (const f of files) upload(f).catch((e) => status(`Upload failed: ${e.message}`, true));
  };
  drop.addEventListener("click", () => picker.click());
  drop.addEventListener("keydown", (e) => {
    if (e.key === "Enter" || e.key === " ") {
      e.preventDefault();
      picker.click();
    }
  });
  picker.addEventListener("change", () => take(picker.files));
  drop.addEventListener("dragover", (e) => {
    e.preventDefault();
    drop.classList.add("is-over");
  });
  drop.addEventListener("dragleave", () => drop.classList.remove("is-over"));
  drop.addEventListener("drop", (e) => {
    e.preventDefault();
    drop.classList.remove("is-over");
    take(e.dataTransfer.files);
  });
  typed.addEventListener("input", () => {
    autosize(typed);
    changed();
  });
  const el = h("div", {}, drop, picker, thumbs, typed);
  el.addEventListener("paste", (e) => {
    const files = [...(e.clipboardData?.files ?? [])];
    if (files.length) {
      e.preventDefault();
      take(files);
    }
  });
  const all = () => [...uploaded, ...typed.value.split("\n").map((s) => s.trim()).filter(Boolean)];
  return {
    el,
    get: () => (all().length ? { text: all().join("\n"), value: all() } : null),
    set: (v) => {
      if (!Array.isArray(v)) return;
      uploaded = v.filter((p) => /huddle-uploads/.test(p));
      typed.value = v.filter((p) => !/huddle-uploads/.test(p)).join("\n");
      drawThumbs();
    },
    focus: () => drop.focus(),
  };
}

function diagramPanel(q, changed) {
  const original = String(q.diagram ?? q.starter ?? "").trim();
  const mode = q.mode ?? (original ? "annotate" : "edit");
  const links = q.links ?? {};
  let source = original;
  let editing = mode === "edit";
  let nodes = [];
  const notes = new Map(); // id → { label, text }
  const picked = new Set();

  const stage = h("div", { class: `stage${mode === "edit" ? "" : " is-interactive"}` });
  const err = h("div", { class: "stage-err", hidden: true });
  const editor = h("textarea", { class: "field mono", spellcheck: "false", "aria-label": `Diagram source for ${q.qid}` });
  editor.value = source;
  editor.hidden = !editing;
  const split = h("div", { class: `dia-split${editing ? " is-editing" : ""}` }, editor, h("div", {}, stage, err));
  const notesBox = h("div", { class: "notes" });
  const toggle = h("button", { type: "button", class: "btn btn-sm" }, editing ? "Hide source" : "Edit diagram");
  toggle.hidden = q.editable === false;
  const hint =
    mode === "select"
      ? "Click the boxes you mean. Click again to clear."
      : mode === "annotate"
        ? "Click any box to leave a note on it."
        : "Edit the source; the preview follows as you type.";

  const nodeName = (id) => {
    const n = nodes.find((x) => x.id === id);
    const label = n?.label ?? notes.get(id)?.label;
    return label && label !== id ? `${id} (${label})` : id;
  };
  const paint = () => {
    for (const n of nodes) {
      n.g.classList.toggle("is-picked", picked.has(n.id));
      n.g.classList.toggle("is-noted", notes.has(n.id));
      n.g.setAttribute("aria-pressed", String(picked.has(n.id) || notes.has(n.id)));
    }
  };
  const vscodeHref = (loc) => `vscode://file${String(loc).startsWith("/") ? "" : "/"}${encodeURI(String(loc).replace(/\\/g, "/"))}`;
  const drawNotes = (focusId) => {
    let focusEl = null;
    notesBox.replaceChildren(
      ...[...notes].map(([id, n]) => {
        const ta = h("textarea", { class: "field small", rows: 2, placeholder: "What should change here?", "aria-label": `Note on ${nodeName(id)}` });
        ta.value = n.text;
        ta.addEventListener("input", () => {
          n.text = ta.value;
          autosize(ta);
          changed();
        });
        if (id === focusId) focusEl = ta;
        return h(
          "div",
          { class: "note-row" },
          h(
            "div",
            { class: "note-head" },
            h("span", { class: "chip" }, id),
            h("span", { "data-note-label": id }, n.label && n.label !== id ? n.label : ""),
            links[id] ? h("a", { href: vscodeHref(links[id]) }, "Open in VS Code") : null,
          ),
          ta,
          h(
            "button",
            {
              type: "button",
              class: "link",
              onclick: () => {
                notes.delete(id);
                drawNotes();
                paint();
                changed();
              },
            },
            "Remove",
          ),
        );
      }),
    );
    // Focus now, inside the click, so typing that follows lands in the note.
    focusEl?.focus();
  };
  const onNode = (n) => {
    if (mode === "select") {
      picked.has(n.id) ? picked.delete(n.id) : picked.add(n.id);
    } else if (mode === "annotate") {
      if (!notes.has(n.id)) notes.set(n.id, { label: n.label, text: "" });
      drawNotes(n.id);
    }
    paint();
    changed();
  };
  const draw = async () => {
    if (!source.trim()) {
      stage.replaceChildren(h("p", { class: "stage-msg" }, "Nothing to draw yet. Write Mermaid source on the left."));
      err.hidden = true;
      return;
    }
    try {
      const svg = await renderMermaid(source, stage);
      err.hidden = true;
      nodes = nodesOf(svg);
      if (mode !== "edit") {
        for (const n of nodes) {
          n.g.setAttribute("tabindex", "0");
          n.g.setAttribute("role", "button");
          n.g.setAttribute("aria-label", n.label);
          n.g.addEventListener("click", () => onNode(n));
          n.g.addEventListener("keydown", (e) => {
            if (e.key === "Enter" || e.key === " ") {
              e.preventDefault();
              onNode(n);
            }
          });
          if (notes.has(n.id)) notes.get(n.id).label = n.label;
        }
        // Notes restored from a draft were drawn before labels were known.
        for (const span of notesBox.querySelectorAll("[data-note-label]")) {
          const id = span.dataset.noteLabel;
          const label = notes.get(id)?.label;
          span.textContent = label && label !== id ? label : "";
        }
      }
      paint();
    } catch (e) {
      if (mermaidUnavailable) showSource(stage, source);
      else {
        // Keep the last good drawing on screen; show why the new source failed.
        err.hidden = false;
        err.textContent = cleanErr(e);
      }
    }
  };
  const redraw = debounce(() => {
    source = editor.value;
    draw();
    changed();
  }, 350);
  editor.addEventListener("input", redraw);
  toggle.addEventListener("click", () => {
    editing = !editing;
    editor.hidden = !editing;
    split.classList.toggle("is-editing", editing);
    toggle.textContent = editing ? "Hide source" : "Edit diagram";
    if (editing) editor.focus();
  });
  draw();
  redraws.add(draw);

  return {
    el: h("div", {}, h("div", { class: "dia-bar" }, h("span", {}, hint), toggle), split, notesBox),
    get: () => {
      const parts = [];
      const value = {};
      if (picked.size) {
        parts.push(`Selected: ${[...picked].map(nodeName).join(", ")}`);
        value.selected = [...picked];
      }
      const written = [...notes].filter(([, n]) => n.text.trim());
      if (written.length) {
        parts.push(`Notes:\n${written.map(([id, n]) => `- ${nodeName(id)}: ${n.text.trim()}`).join("\n")}`);
        value.notes = Object.fromEntries(written.map(([id, n]) => [id, n.text.trim()]));
      }
      if (source.trim() !== original) {
        parts.push(`Edited diagram:\n\`\`\`mermaid\n${source.trim()}\n\`\`\``);
        value.source = source.trim();
      }
      return parts.length ? { text: parts.join("\n\n"), value } : null;
    },
    set: (v) => {
      if (!v || typeof v !== "object") return;
      for (const id of v.selected ?? []) picked.add(id);
      for (const [id, text] of Object.entries(v.notes ?? {})) notes.set(id, { label: id, text });
      if (v.source) {
        source = v.source;
        editor.value = source;
      }
      drawNotes();
      draw();
    },
    focus: () => (editing ? editor : stage).focus(),
  };
}

// Architecture / execution flow on a React Flow canvas (flow.js, loaded on
// demand). Propose mode: answer = the user's changes plus the resulting graph;
// untouched counts only after "Looks right as is". Review mode (q.mode
// "review", built by lib/review.js): boxes hold code already written; the
// answer is a verdict with per-box notes.
function flowPanel(q, changed) {
  const review = q.mode === "review";
  const original = Graph.normalize(q.flow ?? {});
  let approved = false;
  let api = null;
  let pending = null;
  let fallback = null;
  const canvas = h("div", { class: "flow-canvas" }, h("p", { class: "stage-msg flow-loading" }, "Loading the diagram editor…"));
  const wrap = h("div", { class: "flow" }, canvas);
  const approve = h("button", { type: "button", class: review ? "btn btn-sm flow-approve" : "link" }, review ? "Approve this code" : "Looks right as is");
  const summary = h("p", { class: "flow-summary", "aria-live": "polite" });
  const foot = h("div", { class: "q-foot" }, approve);

  // Changes in the diff that no box covers, so nothing reaches main unseen.
  const outside = (review ? q.review?.outside ?? [] : []).map((o) => ({ ...o, comment: "", seen: false }));
  const outsideEls = outside.map((o) => {
    const plus = o.plus ?? o.rows.filter((r) => r[0] === "+").length;
    const minus = o.minus ?? o.rows.filter((r) => r[0] === "-").length;
    const where = `${o.file}${o.start ? ` · lines ${o.start}–${o.end}` : ""}`;
    const input = h("input", { class: "field small", placeholder: "Comment on this change (optional)" });
    input.addEventListener("input", () => {
      o.comment = input.value;
      refresh();
      changed();
    });
    const pre = h(
      "pre",
      { class: "fl-diff out-diff" },
      o.rows.map(([t, text, n]) =>
        h("div", { class: `fl-dl${t === "+" ? " is-add" : t === "-" ? " is-del" : ""}` }, h("span", { class: "fl-ln" }, n ?? ""), h("span", { class: "fl-sign" }, t === " " ? "" : t), h("code", {}, text || " ")),
      ),
    );
    const det = h(
      "details",
      { class: "out-item" },
      h("summary", {}, h("span", { class: "out-file" }, where), h("span", { class: "out-stat" }, `${o.change === "deleted" ? "deleted · " : ""}+${plus} −${minus}`)),
      pre,
      input,
    );
    det.addEventListener("toggle", () => {
      if (det.open && !o.seen) {
        o.seen = true;
        refresh();
        changed();
      }
    });
    return { det, input };
  });
  const outsideBox = outside.length
    ? h(
        "div",
        { class: "out" },
        h("p", { class: "out-head" }, `${outside.length} change${outside.length > 1 ? "s are" : " is"} not in the diagram. Open each one to check it.`),
        outsideEls.map((x) => x.det),
      )
    : null;
  const el = h("div", {}, wrap, outsideBox, foot, summary);

  const strip = (g) => ({ ...g, nodes: g.nodes.map(({ review: _r, ...n }) => n) });
  const current = () => {
    if (!api) return null;
    if (review) return Graph.reviewAnswer(original, api.graph(), { approved, outside });
    const a = Graph.answerFor(original, api.graph());
    return a && { ...a, verdict: null };
  };
  const refresh = () => {
    const a = current();
    if (review) {
      const blocked = a && a.verdict === "changes_requested";
      // Nothing reaches main unseen: approval waits until every change outside
      // the diagram has been opened.
      const unseen = outside.filter((o) => !o.seen).length;
      approve.hidden = !!blocked;
      approve.disabled = !approved && unseen > 0;
      approve.title = approve.disabled ? `Open the ${unseen} change${unseen > 1 ? "s" : ""} listed above first` : "";
      approve.textContent = approved ? "Approved. Undo" : unseen ? `Approve this code (open ${unseen} change${unseen > 1 ? "s" : ""} above first)` : "Approve this code";
      approve.classList.toggle("is-on", approved);
      summary.textContent = !a
        ? ""
        : a.verdict === "approved"
          ? "Approved. Claude can integrate this exact code; any later edit needs another review."
          : a.verdict === "changes_requested"
            ? "Changes requested. Claude will fix them and ask you to review again."
            : "Comments only. Approve the code, or mark what needs to change.";
      return;
    }
    if (a) {
      const lines = Graph.describe(a.changes, original, api.graph()).map((l) => l.split("\n")[0].replace(/^- /, ""));
      summary.textContent = `${a.changes.length} change${a.changes.length > 1 ? "s" : ""}: ${lines.slice(0, 3).join("; ")}${lines.length > 3 ? "; …" : ""}`;
    } else summary.textContent = approved ? "You approved the design as proposed." : "";
    approve.textContent = approved ? "Approved. Undo" : "Looks right as is";
    approve.hidden = !!a;
  };
  approve.addEventListener("click", () => {
    approved = !approved;
    refresh();
    changed();
  });

  let expanded = false;
  const onKey = (e) => e.key === "Escape" && toggleExpand();
  let afterResize = null;
  function toggleExpand(fit) {
    if (fit) afterResize = fit;
    expanded = !expanded;
    wrap.classList.toggle("is-expanded", expanded);
    document.body.classList.toggle("has-expanded-flow", expanded);
    if (expanded) addEventListener("keydown", onKey);
    else removeEventListener("keydown", onKey);
    afterResize?.();
  }

  import(`${base}flow.js`)
    .then((m) => {
      canvas.replaceChildren();
      api = m.mountFlow(canvas, q, {
        onChange: () => {
          refresh();
          changed();
        },
        onExpand: toggleExpand,
      });
      if (pending) api.set(pending);
      refresh();
    })
    .catch(() => {
      // No network for esm.sh (or a CDN hiccup): same graph as a clickable Mermaid drawing.
      fallback = diagramPanel({ ...q, diagram: Graph.toMermaid(original), mode: "annotate" }, changed);
      wrap.replaceWith(
        h("div", {}, h("p", { class: "stage-msg" }, "The interactive editor could not load, so this is a clickable drawing of the same design."), fallback.el),
      );
      if (!review) foot.hidden = true;
    });

  return {
    el,
    get: () => {
      if (fallback) {
        const f = fallback.get();
        if (!review) return f;
        if (!f && !approved) return null;
        return {
          text: `${approved ? "Code review: approved." : "Code review: comments, not approved yet."}${f ? `\n\n${f.text}` : ""}`,
          value: { verdict: approved ? "approved" : "commented", notes: f?.value ?? null, hash: q.review?.hash ?? null },
        };
      }
      const a = current();
      if (a) {
        const value = { changes: a.changes, graph: strip(api.graph()) };
        if (review) Object.assign(value, { verdict: a.verdict, approved, outside: outside.map(({ rows: _r, ...o }) => o), hash: q.review?.hash ?? null });
        return { text: a.text, value };
      }
      if (approved && !review) return { text: "Approved as proposed.", value: { approved: true } };
      return null;
    },
    set: (v) => {
      if (!v || typeof v !== "object") return;
      if (v.approved) approved = true;
      if (Array.isArray(v.outside))
        v.outside.forEach((o, i) => {
          if (!outside[i] || outside[i].file !== o.file) return;
          outside[i].comment = o.comment ?? "";
          outside[i].seen = !!o.seen;
          outsideEls[i].input.value = outside[i].comment;
        });
      if (v.graph) {
        if (api) api.set(v.graph);
        else pending = v.graph;
      }
      refresh();
    },
    focus: () => wrap.scrollIntoView({ block: "center" }),
  };
}

const PANELS = {
  flow: flowPanel,
  text: textPanel,
  radio: (q, c) => choicePanel(q, c, false),
  checkbox: (q, c) => choicePanel(q, c, true),
  scale: scalePanel,
  rank: rankPanel,
  image_picker: imagePanel,
  diagram: diagramPanel,
};

// ---------- page ----------

const els = {
  title: document.getElementById("title"),
  rail: document.getElementById("rail"),
  questions: document.getElementById("questions"),
  status: document.getElementById("status"),
  send: document.getElementById("send"),
  force: document.getElementById("force"),
  stop: document.getElementById("stop"),
  sent: document.getElementById("sent"),
};
els.title.textContent = boot.title;
document.getElementById("kbd").textContent = isMac ? "⌘↵" : "Ctrl+↵";

let missing = new Map(); // qid → filler text the server rejected (or null)
let flash = null;
const entries = [];

function setStatus(text, warn = false) {
  flash = text;
  els.status.textContent = text;
  els.status.classList.toggle("is-warn", warn);
}

function answerOf(e) {
  const note = e.noteBox?.value.trim() || undefined;
  if (e.skipped) return { text: "SKIP", skipped: true, note };
  const a = e.panel.get();
  if (a) return { ...a, text: note ? `${a.text}\n\nNote: ${note}` : a.text, note, kept: e.kept || undefined };
  if (e.kept) return { text: `Keep Claude's assumption: ${e.q.assumed}`, value: { assumed: e.q.assumed }, kept: true, note };
  if (note) return { text: note, value: null, note };
  return null;
}

const collect = () =>
  Object.fromEntries(
    entries
      .map((e) => [e.q.qid, answerOf(e)])
      .filter(([, a]) => a),
  );

function paint() {
  let answered = 0;
  let skipped = 0;
  for (const e of entries) {
    const a = answerOf(e);
    const state = e.skipped ? "skipped" : a ? "answered" : missing.has(e.q.qid) ? "missing" : "open";
    if (state === "answered") answered++;
    if (state === "skipped") skipped++;
    if (a) missing.delete(e.q.qid);
    e.railItem.dataset.state = state;
    e.sec.classList.toggle("is-missing", state === "missing");
    e.sec.classList.toggle("is-skipped", e.skipped);
    e.flag.hidden = state !== "missing";
    const filler = missing.get(e.q.qid);
    e.flag.textContent = filler ? `“${filler}” doesn’t count as an answer` : "Still open";
  }
  if (flash) return;
  const total = entries.length;
  els.status.classList.remove("is-warn");
  els.status.textContent =
    `${answered} of ${total} answered` + (skipped ? `, ${skipped} skipped` : "") + (answered + skipped === total ? ". Ready to send." : "");
}

const saveDraft = debounce(() => post("draft", { answers: collect() }).catch(() => {}), 500);

function onChange() {
  flash = null;
  els.force.hidden = true;
  paint();
  saveDraft();
}

function buildQuestion(q) {
  const factory = PANELS[q.panel ?? "text"] ?? PANELS.text;
  const e = { q, skipped: false, kept: false };
  e.panel = factory(q, onChange, setStatus);
  e.flag = h("span", { class: "q-flag", hidden: true }, "Still open");
  const sec = h("section", { class: "q", id: `q-${q.qid}`, "aria-labelledby": `qt-${q.qid}` });
  const prose = h("div", { class: "q-prose", id: `qt-${q.qid}` });
  prose.append(md(q.question));
  sec.append(h("p", { class: "q-id" }, h("span", {}, q.qid), e.flag), prose);
  if (q.context) {
    const c = h("div", { class: "q-context" });
    c.append(md(q.context));
    sec.append(c);
  }
  if (q.diagram && q.panel !== "diagram") sec.append(h("div", { style: "margin-top:16px" }, diagramView(q.diagram)));
  for (const img of [q.image, ...(q.images ?? [])].filter(Boolean)) {
    sec.append(h("div", { class: "opt-preview", style: "margin-top:16px" }, h("img", { src: fileSrc(img), alt: "" })));
  }
  if (q.preview?.html) {
    sec.append(
      h(
        "div",
        { class: "opt-preview", style: "margin-top:16px" },
        h("iframe", { src: `${base}frame?q=${encodeURIComponent(q.qid)}&o=ctx`, sandbox: "allow-scripts", title: "Preview", style: `height:${Number(q.preview.height ?? 320)}px` }),
      ),
    );
  }
  sec.append(h("div", { class: "q-body" }, e.panel.el));

  if (q.assumed != null && q.assumed !== "" && !e.panel.hasAssumedOption) {
    const keepBtn = h("button", { type: "button", class: "btn btn-sm", "aria-pressed": "false" }, "Go with that");
    keepBtn.addEventListener("click", () => {
      if (e.panel.fill) return e.panel.fill(String(q.assumed));
      e.kept = !e.kept;
      keepBtn.setAttribute("aria-pressed", String(e.kept));
      keepBtn.textContent = e.kept ? "Going with Claude's assumption" : "Go with that";
      onChange();
    });
    e.keepBtn = keepBtn;
    sec.append(h("div", { class: "q-assume" }, h("span", {}, "Claude is assuming ", h("strong", {}, String(q.assumed)), "."), keepBtn));
  }

  const foot = h("div", { class: "q-foot" });
  if ((q.panel ?? "text") !== "text") {
    const noteBtn = h("button", { type: "button", class: "link" }, "Add a note");
    noteBtn.addEventListener("click", () => {
      if (!e.noteBox) {
        e.noteBox = h("textarea", { class: "field small note", rows: 2, placeholder: "Anything Claude should know about this answer", "aria-label": `Note for ${q.qid}` });
        e.noteBox.addEventListener("input", () => {
          autosize(e.noteBox);
          onChange();
        });
        foot.after(e.noteBox);
      }
      noteBtn.hidden = true;
      e.noteBox.focus();
    });
    e.noteBtn = noteBtn;
    foot.append(noteBtn);
  }
  const skipBtn = h("button", { type: "button", class: "link" }, "Skip this one");
  skipBtn.addEventListener("click", () => {
    e.skipped = !e.skipped;
    skipBtn.textContent = e.skipped ? "Skipped. Undo" : "Skip this one";
    onChange();
  });
  e.skipBtn = skipBtn;
  foot.append(skipBtn);
  sec.append(foot);
  e.sec = sec;

  e.railItem = h(
    "li",
    { "data-state": "open" },
    h(
      "button",
      {
        type: "button",
        onclick: () => {
          sec.scrollIntoView({ behavior: reduceMotion.matches ? "auto" : "smooth", block: "start" });
          e.panel.focus?.();
        },
      },
      h("span", { class: "dot", "aria-hidden": "true" }),
      h("span", {}, q.qid),
    ),
  );
  return e;
}

function restore(e, a) {
  if (!a) return;
  if (a.skipped) {
    e.skipped = true;
    e.skipBtn.textContent = "Skipped. Undo";
  }
  if (a.kept && e.keepBtn && !e.panel.fill) {
    e.kept = true;
    e.keepBtn.setAttribute("aria-pressed", "true");
    e.keepBtn.textContent = "Going with Claude's assumption";
  }
  if (a.value != null && !(a.value && a.value.assumed !== undefined && a.kept)) e.panel.set(a.value);
  if (a.note && e.noteBtn) {
    e.noteBtn.click();
    e.noteBox.value = a.note;
  }
}

if (boot.questions.some((q) => q.panel === "flow")) document.body.classList.add("has-flow");
for (const q of boot.questions) {
  const e = buildQuestion(q);
  entries.push(e);
  els.questions.append(e.sec);
  els.rail.append(e.railItem);
  restore(e, boot.draft?.[q.qid]);
}
paint();

// Highlight the question in view on the rail.
const io = new IntersectionObserver(
  (items) => {
    for (const it of items) {
      if (!it.isIntersecting) continue;
      for (const e of entries) e.railItem.classList.toggle("is-current", e.sec === it.target);
    }
  },
  { rootMargin: "-30% 0px -60% 0px" },
);
for (const e of entries) io.observe(e.sec);

// ---------- send / stop ----------

let done = false;

function showSent(stopped) {
  done = true;
  document.getElementById("sent-title").textContent = stopped ? "Told Claude to stop asking" : "Sent to Claude";
  document.getElementById("sent-body").textContent = stopped
    ? "Anything you answered still went through. You can close this window."
    : "You can close this window.";
  els.sent.hidden = false;
  setTimeout(() => window.close(), 1400);
}

async function send({ force = false, stop = false } = {}) {
  if (done) return;
  els.send.disabled = true;
  try {
    const r = await post("submit", { answers: collect(), force, stop });
    if (r.ok) return showSent(stop);
    missing = new Map(r.pending.map((p) => [p.qid, p.filler]));
    flash = null;
    paint();
    const n = r.pending.length;
    setStatus(`${n} question${n > 1 ? "s" : ""} still open. Answer or skip ${n > 1 ? "them" : "it"}, or send anyway.`, true);
    els.force.hidden = false;
    const first = entries.find((e) => missing.has(e.q.qid));
    first?.sec.scrollIntoView({ behavior: reduceMotion.matches ? "auto" : "smooth", block: "start" });
    first?.panel.focus?.();
  } catch {
    setStatus("Claude's session is not answering. It may have ended; your answers are saved as a draft.", true);
  } finally {
    els.send.disabled = false;
  }
}

els.send.addEventListener("click", () => send());
els.force.addEventListener("click", () => send({ force: true }));

let stopArmed = null;
els.stop.addEventListener("click", () => {
  if (stopArmed) {
    clearTimeout(stopArmed);
    stopArmed = null;
    return send({ stop: true });
  }
  els.stop.textContent = "Click again to stop";
  stopArmed = setTimeout(() => {
    els.stop.textContent = "Stop asking";
    stopArmed = null;
  }, 3000);
});

document.addEventListener("keydown", (ev) => {
  if (ev.key === "Enter" && (ev.metaKey || ev.ctrlKey)) {
    ev.preventDefault();
    send();
  }
});

// ---------- liveness ----------

setInterval(() => {
  if (!done) post("ping", {}).catch(() => {});
}, 4000);
post("ping", {}).catch(() => {});
addEventListener("pagehide", () => {
  if (!done) navigator.sendBeacon(`${base}bye`, "");
});
