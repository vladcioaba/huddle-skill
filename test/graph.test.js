// Tests for lib/web/ui/graph.js (flow panel model) and the flow editor fallback.
import { test, describe } from "node:test";
import assert from "node:assert/strict";
import { normalize, layout, diff, describe as describeChanges, toMermaid, answerFor, sizeOf } from "../lib/web/ui/graph.js";
import { getPanel } from "../lib/panels/registry.js";
import { parse } from "../lib/parser.js";
import { buildInitial } from "../lib/template.js";

const FLOW = {
  nodes: [
    { id: "route", label: "POST /login", code: "router.post('/login', h)", lang: "ts" },
    { id: "verify", label: "verify()", code: "return bcrypt.compare(p, h)", lang: "ts" },
    { id: "db", label: "Postgres", kind: "db" },
  ],
  edges: [
    { from: "route", to: "verify", label: "check", step: 1 },
    { from: "verify", to: "db", label: "byEmail" },
    { from: "route", to: "ghost" }, // dangling: dropped
  ],
};

describe("graph model", () => {
  test("normalize fills defaults, drops dangling edges, picks TB for code", () => {
    const g = normalize(FLOW);
    assert.equal(g.direction, "TB");
    assert.equal(g.nodes[0].kind, "code");
    assert.equal(g.nodes[2].code, "");
    assert.equal(g.edges.length, 2);
    assert.equal(g.edges[0].step, 1);
    assert.equal(normalize({ nodes: [{ id: "a" }, { id: "b" }] }).direction, "LR");
    assert.equal(normalize({ nodes: [{ id: "a", source: 1 }], edges: [{ source: "a", target: "a" }] }).edges[0].from, "a");
  });

  test("layout places every node, keeps given positions, layers follow arrows", () => {
    const g = normalize({ ...FLOW, nodes: FLOW.nodes.map((n) => (n.id === "db" ? { ...n, position: { x: 999, y: 7 } } : n)) });
    const l = layout(g);
    const at = Object.fromEntries(l.nodes.map((n) => [n.id, n.position]));
    assert.deepEqual(at.db, { x: 999, y: 7 });
    assert.ok(at.verify.y > at.route.y, "callee sits below caller in TB");
    const all = layout(g, { all: true });
    assert.notDeepEqual(all.nodes.find((n) => n.id === "db").position, { x: 999, y: 7 });
  });

  test("layout survives cycles", () => {
    const g = normalize({ nodes: [{ id: "a" }, { id: "b" }], edges: [{ from: "a", to: "b" }, { from: "b", to: "a" }] });
    const l = layout(g, { all: true });
    assert.ok(l.nodes.every((n) => Number.isFinite(n.position.x) && Number.isFinite(n.position.y)));
  });

  test("code boxes are wider and taller than plain boxes", () => {
    const [code, , plain] = normalize(FLOW).nodes;
    assert.ok(sizeOf(code).w > sizeOf(plain).w);
    assert.ok(sizeOf(code).h > sizeOf(plain).h);
  });

  test("diff: untouched and moved-only graphs have no changes", () => {
    const a = normalize(FLOW);
    assert.equal(answerFor(a, normalize(FLOW)), null);
    assert.equal(answerFor(a, layout(a, { all: true })), null);
  });

  test("diff reports every kind of edit", () => {
    const a = normalize(FLOW);
    const b = structuredClone(a);
    b.nodes[0].label = "POST /auth/login";
    b.nodes[1].code = "return argon2.verify(h, p)";
    b.nodes[1].note = "use argon2";
    b.nodes[2].kind = "queue";
    b.nodes.push({ id: "n4", label: "rateLimit()", kind: "code", code: "await limiter.consume(ip)", lang: "ts", note: "", link: "" });
    b.edges[0].step = 2;
    b.edges[1].label = "users.byEmail";
    b.edges.push({ from: "route", to: "n4", label: "", step: 1 });
    const types = diff(a, b).map((c) => c.type).sort();
    assert.deepEqual(types, ["code_changed", "edge_added", "edge_relabeled", "kind_changed", "node_added", "note", "renamed", "step_changed"]);
    const c = structuredClone(a);
    c.nodes = c.nodes.filter((n) => n.id !== "db");
    c.edges = c.edges.filter((e) => e.to !== "db");
    assert.deepEqual(diff(a, c).map((x) => x.type).sort(), ["edge_removed", "node_removed"]);
  });

  test("answer text names the change, shows new code, ends with the resulting Mermaid", () => {
    const a = normalize(FLOW);
    const b = structuredClone(a);
    b.nodes[1].code = "return argon2.verify(h, p)";
    b.edges[0].step = 3;
    const ans = answerFor(a, b);
    assert.match(ans.text, /^Changes to the proposed design:/);
    assert.match(ans.text, /Changed the code in "verify\(\)":\n```ts\nreturn argon2\.verify\(h, p\)\n```/);
    assert.match(ans.text, /"POST \/login" → "verify\(\)" is now step 3 \(was 1\)/);
    assert.match(ans.text, /Resulting design:\n```mermaid\nflowchart TD/);
    assert.equal(describeChanges(ans.changes, a, b).length, 2);
  });

  test("toMermaid: shapes by kind, step-numbered labels, unsafe ids rewritten, quotes escaped", () => {
    const g = normalize({
      nodes: [
        { id: "end", label: 'say "hi"', kind: "client" },
        { id: "my-db", label: "DB", kind: "db" },
        { id: "q", label: "Jobs", kind: "queue" },
      ],
      edges: [{ from: "end", to: "my-db", label: "write", step: 2 }, { from: "my-db", to: "q" }],
    });
    const m = toMermaid(g);
    assert.match(m, /^flowchart LR/);
    assert.doesNotMatch(m, /^\s+end\b/m, "reserved id must be rewritten");
    assert.doesNotMatch(m, /my-db/);
    assert.match(m, /\(\["say #quot;hi#quot;"\]\)/);
    assert.match(m, /\[\("DB"\)\]/);
    assert.match(m, /\[\["Jobs"\]\]/);
    assert.match(m, /-->\|"2\. write"\|/);
  });
});

describe("flow panel, editor fallback", () => {
  const q = { qid: "Q1", panel: "flow", question: "Review the login flow", flow: FLOW };

  test("renders the graph as Mermaid plus each box's code for reference", () => {
    const md = getPanel("flow").render(q);
    assert.match(md, /```mermaid\n\s+flowchart TD/);
    assert.match(md, /route: POST \/login/);
    assert.match(md, /router\.post\('\/login', h\)/);
  });

  test("untouched form is unanswered; an edited fence comes back as Mermaid", () => {
    const form = buildInitial("t-id", 1, [q], { title: "t" });
    assert.equal(parse(form, [q]).answers.Q1, "");
    const edited = form.replace('verify -->|"byEmail"| db', 'verify -->|"byEmail"| db\n  route --> db');
    assert.notEqual(edited, form);
    const ans = parse(edited, [q]).answers.Q1;
    assert.match(ans, /^Edited design:\n```mermaid\nflowchart TD/);
    assert.match(ans, /route --> db/);
    assert.doesNotMatch(ans, /router\.post/, "reference code is not part of the answer");
  });
});
