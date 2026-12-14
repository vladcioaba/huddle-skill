// web.test.js — browser-mode session server + window launcher.
//
// Run: node --test test/web.test.js
// No browser is opened: sessions start with open:false and are driven over HTTP.

import { test, describe } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, existsSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { startSession } from "../lib/web/session.js";
import { findChromium, appArgs, macBundleOf, pidFromPs } from "../lib/web/window.js";

const tmp = mkdtempSync(join(tmpdir(), "huddle-web-test-"));

const QUESTIONS = [
  { qid: "Q1", question: "Pick a store", panel: "radio", options: ["pg", "redis"] },
  { qid: "Q2", question: "Anything else?" },
];

async function session(extra = {}) {
  return startSession({
    id: `t-${Math.random().toString(36).slice(2, 7)}`,
    title: "Test <form>",
    questions: QUESTIONS,
    uploadDir: join(tmp, "uploads"),
    open: false,
    ...extra,
  });
}

const postJson = (url, body, headers = {}) =>
  fetch(url, { method: "POST", headers: { "Content-Type": "application/json", ...headers }, body: JSON.stringify(body) });

describe("web/session", () => {
  test("serves the page with questions embedded and title escaped", async () => {
    const s = await session();
    const html = await (await fetch(s.url)).text();
    assert.match(html, /<title>Test &#60;form&#62;<\/title>/);
    const boot = JSON.parse(html.match(/<script type="application\/json" id="boot">(.*?)<\/script>/s)[1]);
    assert.deepEqual(boot.questions.map((q) => q.qid), ["Q1", "Q2"]);
    s.abort();
    await s.result;
  });

  test("serves the flow modules as JS and allows esm.sh in the page CSP", async () => {
    const s = await session();
    for (const f of ["flow.js", "graph.js"]) {
      const r = await fetch(`${s.url}${f}`);
      assert.equal(r.status, 200, f);
      assert.match(r.headers.get("content-type"), /javascript/);
    }
    assert.equal((await fetch(`${s.url}session.js`)).status, 404);
    const csp = (await fetch(s.url)).headers.get("content-security-policy");
    assert.match(csp, /script-src 'self' https:\/\/cdn\.jsdelivr\.net https:\/\/esm\.sh/);
    s.abort();
    await s.result;
  });

  test("submit with open questions is refused, force sends anyway", async () => {
    const s = await session();
    const r1 = await (await postJson(`${s.url}submit`, { answers: { Q1: { text: "pg", value: { choice: "pg" } } } })).json();
    assert.equal(r1.ok, false);
    assert.deepEqual(r1.pending.map((p) => p.qid), ["Q2"]);
    const r2 = await (await postJson(`${s.url}submit`, { answers: { Q1: { text: "pg" } }, force: true })).json();
    assert.equal(r2.ok, true);
    const res = await s.result;
    assert.equal(res.reason, "submitted");
    assert.equal(res.submits, 2);
    assert.equal(res.answers.Q1.text, "pg");
  });

  test("filler answers count as open and are reported back", async () => {
    const s = await session();
    const r = await (await postJson(`${s.url}submit`, { answers: { Q1: { text: "pg" }, Q2: { text: "?" } } })).json();
    assert.equal(r.ok, false);
    assert.deepEqual(r.pending, [{ qid: "Q2", filler: "?" }]);
    s.abort();
    await s.result;
  });

  test("stop resolves with stop=true and keeps the draft", async () => {
    const s = await session();
    await postJson(`${s.url}draft`, { answers: { Q2: { text: "ship friday" } } });
    await postJson(`${s.url}submit`, { answers: { Q2: { text: "ship friday" } }, stop: true });
    const res = await s.result;
    assert.equal(res.reason, "stopped");
    assert.equal(res.stop, true);
    assert.equal(res.answers.Q2.text, "ship friday");
  });

  test("draft is mirrored to disk and restored into a new page", async () => {
    const draftFile = join(tmp, "draft.json");
    const s = await session({ draftFile });
    await postJson(`${s.url}draft`, { answers: { Q2: { text: "keep me" } } });
    assert.equal(JSON.parse(readFileSync(draftFile, "utf8")).answers.Q2.text, "keep me");
    s.abort();
    await s.result;
    const s2 = await session({ draftFile });
    const html = await (await fetch(s2.url)).text();
    assert.match(html, /keep me/);
    s2.abort();
    await s2.result;
  });

  test("guards: host, token, origin, content type, file allowlist", async () => {
    const s = await session();
    const { port } = new URL(s.url);
    const bad = async (p) => (await p).status;
    // Node's fetch will not override Host, so use a raw request for that one.
    const { request } = await import("node:http");
    const hostStatus = await new Promise((res) => {
      const req = request({ host: "127.0.0.1", port, path: new URL(s.url).pathname, headers: { Host: "evil.test" } }, (r) =>
        res(r.statusCode),
      );
      req.end();
    });
    assert.equal(hostStatus, 421);
    assert.equal(await bad(fetch(`http://127.0.0.1:${port}/not-the-token/`)), 404);
    assert.equal(await bad(postJson(`${s.url}submit`, {}, { Origin: "https://evil.test" })), 403);
    assert.equal(
      await bad(fetch(`${s.url}submit`, { method: "POST", headers: { "Content-Type": "text/plain" }, body: "{}" })),
      415,
    );
    assert.equal(await bad(fetch(`${s.url}file?p=/etc/hosts`)), 404);
    s.abort();
    await s.result;
  });

  test("upload stores bytes under uploadDir and serves them back", async () => {
    const s = await session();
    const png = Buffer.from("89504e470d0a1a0a", "hex");
    const r = await fetch(`${s.url}upload?name=../../evil name.png`, {
      method: "POST",
      headers: { "Content-Type": "application/octet-stream" },
      body: png,
    });
    const { path } = await r.json();
    assert.ok(path.startsWith(join(tmp, "uploads")), path);
    assert.doesNotMatch(path, /\.\./);
    assert.ok(existsSync(path));
    const back = Buffer.from(await (await fetch(`${s.url}file?p=${encodeURIComponent(path)}`)).arrayBuffer());
    assert.deepEqual(back, png);
    s.abort();
    await s.result;
  });

  test("referenced local images are served, html previews go to the frame route", async () => {
    const img = join(tmp, "shot.png");
    writeFileSync(img, Buffer.from("89504e47", "hex"));
    const s = await session({
      questions: [
        {
          qid: "Q1",
          question: "Which?",
          panel: "radio",
          options: [{ label: "A", image: img }, { label: "B", preview: { html: "<b>mock</b>" } }],
        },
      ],
    });
    assert.equal((await fetch(`${s.url}file?p=${encodeURIComponent(img)}`)).status, 200);
    const frame = await fetch(`${s.url}frame?q=Q1&o=1`);
    assert.equal(await frame.text(), "<b>mock</b>");
    assert.match(frame.headers.get("content-security-policy"), /default-src 'none'/);
    s.abort();
    await s.result;
  });
});

describe("web/session — closing the page", () => {
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  const bye = (s) => fetch(`${s.url}bye`, { method: "POST", body: "" });

  test("pagehide beacon with no ping after it ends the session as window_closed", async () => {
    const s = await session({ byeGraceMs: 150 });
    await postJson(`${s.url}draft`, { answers: { Q2: { text: "typed" } } });
    await postJson(`${s.url}ping`, {});
    await bye(s);
    const res = await s.result;
    assert.equal(res.reason, "window_closed");
    assert.equal(res.answers.Q2.text, "typed");
  });

  test("a reload (beacon then ping) keeps the session open", async () => {
    const s = await session({ byeGraceMs: 150 });
    await postJson(`${s.url}ping`, {});
    await bye(s);
    await sleep(20);
    await postJson(`${s.url}ping`, {});
    await sleep(500);
    let settled = false;
    s.result.then(() => (settled = true));
    await sleep(10);
    assert.equal(settled, false);
    s.abort();
    await s.result;
  });
});

describe("web/window", () => {
  test("macOS bundle path from the binary path", () => {
    assert.equal(macBundleOf("/Applications/Google Chrome.app/Contents/MacOS/Google Chrome"), "/Applications/Google Chrome.app");
    assert.equal(macBundleOf("/usr/local/bin/chromium"), null);
  });
  test("pid lookup matches the main process for this profile only", () => {
    const bin = "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome";
    const ps = [
      `  101 ${bin} --user-data-dir=/tmp/other`,
      `  202 /Applications/Google Chrome.app/Contents/Frameworks/Google Chrome Helper --type=renderer --user-data-dir=/tmp/mine`,
      `  303 ${bin} --app=http://x --user-data-dir=/tmp/mine --no-first-run`,
    ].join("\n");
    assert.equal(pidFromPs(ps, bin, "/tmp/mine"), 303);
    assert.equal(pidFromPs(ps, bin, "/tmp/none"), null);
  });

  test("HUDDLE_BROWSER overrides detection", () => {
    assert.equal(findChromium({ env: { HUDDLE_BROWSER: "/opt/x/chrome" } }), "/opt/x/chrome");
  });
  test("macOS: first installed Chromium wins", () => {
    const want = "/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge";
    assert.equal(findChromium({ env: {}, plat: "darwin", exists: (p) => p === want }), want);
    assert.equal(findChromium({ env: {}, plat: "darwin", exists: () => false }), null);
  });
  test("windows: looks under Program Files", () => {
    const want = join("C:\\PF", "Google", "Chrome", "Application", "chrome.exe");
    assert.equal(findChromium({ env: { PROGRAMFILES: "C:\\PF" }, plat: "win32", exists: (p) => p === want }), want);
  });
  test("app args: app url, isolated profile, mock keychain on mac only", () => {
    const mac = appArgs("http://127.0.0.1:1/t/", { profileDir: "/tmp/p", plat: "darwin" });
    assert.ok(mac.includes("--app=http://127.0.0.1:1/t/"));
    assert.ok(mac.includes("--user-data-dir=/tmp/p"));
    assert.ok(mac.includes("--use-mock-keychain"));
    assert.ok(!appArgs("u", { profileDir: "/p", plat: "linux" }).includes("--use-mock-keychain"));
  });
});
