// web/session.js — serve one huddle form over localhost and wait for answers.
//
// One session = one tiny HTTP server on 127.0.0.1 (random port) with a random
// token in every path. The page posts drafts while the user types, and a final
// submit. The server classifies a submit with the same validator the editor
// flow uses; if questions are still open it answers `{ok:false, pending}` and
// the page asks the user to finish or send anyway — no window reopening.
//
// Routes (all under /<token>/):
//   GET  /            the page (questions + restored draft embedded as JSON)
//   GET  /app.js /app.css
//   GET  /frame?q=Q1&o=0   HTML mockup for an option preview (sandboxed iframe)
//   GET  /file?p=<abs>     local image referenced by a question, or an upload
//   POST /draft      {answers}            autosave, also mirrored to disk
//   POST /submit     {answers, force?, stop?}
//   POST /upload?name=<file>  raw bytes → {path}
//   POST /ping, /bye           liveness for the browser fallback
//
// Answers on the wire: { [qid]: { text: string, value?: any, skipped?: true } }.
// `text` is what Claude reads; `value` is the structured form.
//
// Guards: bound to 127.0.0.1 only; Host must match (DNS rebinding); POSTs
// must be JSON or octet-stream (forces a CORS preflight nobody answers) and a
// present Origin must be ours; unknown token → 404.

import { createServer } from "node:http";
import { randomBytes } from "node:crypto";
import { readFileSync, writeFileSync, mkdirSync, existsSync, statSync, realpathSync } from "node:fs";
import { basename, dirname, extname, join, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { classify } from "../validator.js";
import { openWindow } from "./window.js";

const UI_DIR = join(dirname(fileURLToPath(import.meta.url)), "ui");
const MAX_JSON = 4 * 1024 * 1024;
const MAX_UPLOAD = 25 * 1024 * 1024;
const IMAGE_TYPES = {
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".gif": "image/gif",
  ".webp": "image/webp",
  ".svg": "image/svg+xml",
};

const PAGE_CSP = [
  "default-src 'self'",
  // jsDelivr: Mermaid and React Flow's stylesheet. esm.sh: React + React Flow.
  "script-src 'self' https://cdn.jsdelivr.net https://esm.sh",
  "style-src 'self' 'unsafe-inline' https://cdn.jsdelivr.net",
  "img-src 'self' data: blob: https:",
  "font-src 'self' data:",
  "connect-src 'self' https://cdn.jsdelivr.net https://esm.sh",
  "frame-src 'self'",
  "base-uri 'none'",
  "form-action 'none'",
].join("; ");

/** Local image paths a question points at — the only files /file may serve. */
function referencedFiles(questions) {
  const out = new Set();
  const add = (p) => {
    if (typeof p === "string" && p && !/^(https?:|data:)/.test(p)) out.add(resolve(p));
  };
  for (const q of questions) {
    add(q.image);
    for (const p of q.images ?? []) add(p);
    for (const o of q.options ?? []) {
      if (o && typeof o === "object") {
        add(o.image);
        add(o.preview?.image);
      }
    }
  }
  return out;
}

const safeName = (n) =>
  basename(String(n || "file")).replace(/[^\w.\- ]+/g, "_").slice(-120) || "file";

function readBody(req, limit) {
  return new Promise((res, rej) => {
    const chunks = [];
    let size = 0;
    req.on("data", (c) => {
      size += c.length;
      if (size > limit) {
        rej(Object.assign(new Error("body too large"), { status: 413 }));
        req.destroy();
        return;
      }
      chunks.push(c);
    });
    req.on("end", () => res(Buffer.concat(chunks)));
    req.on("error", rej);
  });
}

const textOf = (answers) =>
  Object.fromEntries(Object.entries(answers ?? {}).map(([k, v]) => [k, typeof v === "string" ? v : (v?.text ?? "")]));

/**
 * Start the server, open the window, resolve when the user is done.
 *
 * @returns {Promise<{url, window, result: Promise<Result>, abort(reason)}>}
 *   Result = { answers, stop, reason, submits }
 *   reason ∈ submitted | stopped | window_closed | idle_timeout | aborted
 */
export async function startSession({
  id,
  title,
  questions,
  draftFile = null,
  uploadDir,
  open = true,
  windowMode = "app",
  browserCmd,
  idleKillMs = 30 * 60 * 1000,
  // Chrome throttles timers in hidden windows to about one per minute, so a
  // silent page is only presumed gone after this long. A pagehide beacon
  // ("bye") with no ping after it is the fast path.
  heartbeatGraceMs = 150000,
  byeGraceMs = 4000,
  log = () => {},
}) {
  const token = randomBytes(16).toString("hex");
  const allowFiles = referencedFiles(questions);
  let draft = {};
  if (draftFile && existsSync(draftFile)) {
    try {
      draft = JSON.parse(readFileSync(draftFile, "utf8")).answers ?? {};
    } catch {
      /* corrupt draft — start clean */
    }
  }
  let submits = 0;
  let lastActivity = Date.now();
  let lastPing = 0;
  let byeAt = 0;
  let settled = false;
  let resolveResult;
  const result = new Promise((r) => (resolveResult = r));
  let win = null;
  let port = 0;

  const finish = (reason, answers = draft, stop = false) => {
    if (settled) return;
    settled = true;
    clearInterval(timer);
    resolveResult({ answers, stop, reason, submits });
    // Give the page a moment to show its confirmation before the window goes.
    setTimeout(() => {
      server.close();
      server.closeAllConnections?.();
      win?.close();
    }, reason === "submitted" || reason === "stopped" ? 1500 : 0);
  };

  const saveDraft = (answers) => {
    draft = answers ?? {};
    lastActivity = Date.now();
    if (!draftFile) return;
    try {
      writeFileSync(draftFile, JSON.stringify({ id, saved_at: new Date().toISOString(), answers: draft }, null, 2));
    } catch {
      /* best effort */
    }
  };

  const page = () => {
    const boot = JSON.stringify({ id, title, questions, draft }).replace(/</g, "\\u003c");
    return readFileSync(join(UI_DIR, "index.html"), "utf8")
      .replace("__HUDDLE_TITLE__", title.replace(/[<>&"]/g, (c) => `&#${c.charCodeAt(0)};`))
      .replace("__HUDDLE_BOOT__", boot);
  };

  const send = (res, status, body, headers = {}) => {
    res.writeHead(status, { "Cache-Control": "no-store", "X-Content-Type-Options": "nosniff", ...headers });
    res.end(body);
  };
  const json = (res, status, obj) => send(res, status, JSON.stringify(obj), { "Content-Type": "application/json" });

  const server = createServer(async (req, res) => {
    try {
      const host = req.headers.host ?? "";
      if (host !== `127.0.0.1:${port}` && host !== `localhost:${port}`) return send(res, 421, "bad host");
      const url = new URL(req.url, `http://127.0.0.1:${port}`);
      const prefix = `/${token}/`;
      if (!url.pathname.startsWith(prefix)) return send(res, 404, "not found");
      const route = url.pathname.slice(prefix.length);

      if (req.method === "GET") {
        if (route === "") {
          return send(res, 200, page(), {
            "Content-Type": "text/html; charset=utf-8",
            "Content-Security-Policy": PAGE_CSP,
            "Referrer-Policy": "no-referrer",
          });
        }
        if (["app.js", "app.css", "flow.js", "graph.js"].includes(route)) {
          const type = route.endsWith(".js") ? "text/javascript" : "text/css";
          return send(res, 200, readFileSync(join(UI_DIR, route)), { "Content-Type": `${type}; charset=utf-8` });
        }
        if (route === "frame") {
          const q = questions.find((x) => x.qid === url.searchParams.get("q"));
          const o = q?.options?.[Number(url.searchParams.get("o"))];
          const html = o?.preview?.html ?? (url.searchParams.get("o") === "ctx" ? q?.preview?.html : null);
          if (typeof html !== "string") return send(res, 404, "no preview");
          // Served to a sandboxed iframe (opaque origin): it can draw, not talk to us.
          return send(res, 200, html, {
            "Content-Type": "text/html; charset=utf-8",
            "Content-Security-Policy": "default-src 'none'; img-src data: https:; style-src 'unsafe-inline' https:; font-src data: https:; script-src 'unsafe-inline'",
          });
        }
        if (route === "file") {
          const p = resolve(url.searchParams.get("p") ?? "");
          const inUploads = uploadDir && p.startsWith(resolve(uploadDir) + sep);
          const type = IMAGE_TYPES[extname(p).toLowerCase()];
          if (!type || !(allowFiles.has(p) || inUploads) || !existsSync(p)) return send(res, 404, "not found");
          return send(res, 200, readFileSync(realpathSync(p)), { "Content-Type": type });
        }
        return send(res, 404, "not found");
      }

      if (req.method !== "POST") return send(res, 405, "method not allowed");
      const origin = req.headers.origin;
      if (origin && origin !== `http://127.0.0.1:${port}` && origin !== `http://localhost:${port}`) {
        return send(res, 403, "bad origin");
      }
      const ctype = (req.headers["content-type"] ?? "").split(";")[0].trim();

      if (route === "upload") {
        if (ctype !== "application/octet-stream") return send(res, 415, "octet-stream only");
        const buf = await readBody(req, MAX_UPLOAD);
        mkdirSync(uploadDir, { recursive: true });
        const dest = join(uploadDir, `${Date.now().toString(36)}-${safeName(url.searchParams.get("name"))}`);
        writeFileSync(dest, buf);
        lastActivity = Date.now();
        return json(res, 200, { path: dest });
      }

      if (route === "bye") {
        // pagehide beacon (text/plain). "Maybe closed": a reload pings again within byeGraceMs.
        byeAt = Date.now();
        return send(res, 204, "");
      }

      if (ctype !== "application/json") return send(res, 415, "json only");
      const body = JSON.parse((await readBody(req, MAX_JSON)).toString("utf8") || "{}");

      if (route === "ping") {
        lastPing = Date.now();
        return json(res, 200, { ok: true, settled });
      }
      if (route === "draft") {
        saveDraft(body.answers);
        return json(res, 200, { ok: true });
      }
      if (route === "submit") {
        saveDraft(body.answers);
        submits++;
        if (body.stop) {
          json(res, 200, { ok: true, done: true });
          return finish("stopped", draft, true);
        }
        const c = classify({ answers: textOf(draft), stop: false }, questions);
        if (c.pending.length > 0 && !body.force) {
          return json(res, 200, {
            ok: false,
            pending: c.pending.map((p) => ({ qid: p.qid, filler: p.fillerAnswer })),
          });
        }
        json(res, 200, { ok: true, done: true });
        return finish("submitted", draft, false);
      }
      return send(res, 404, "not found");
    } catch (e) {
      if (!res.headersSent) send(res, e.status ?? 500, String(e.message ?? e));
    }
  });

  await new Promise((r, j) => {
    server.once("error", j);
    server.listen(0, "127.0.0.1", r);
  });
  port = server.address().port;
  const url = `http://127.0.0.1:${port}/${token}/`;

  const timer = setInterval(() => {
    if (settled) return;
    const now = Date.now();
    if (idleKillMs && now - lastActivity > idleKillMs) finish("idle_timeout", draft, true);
    // The page decides "closed" too: on macOS an app window's process outlives
    // its last window, and the default-browser fallback (or --no-open) has no
    // process at all. finish() then kills any leftover app instance.
    else if (byeAt && lastPing < byeAt && now - byeAt > byeGraceMs) finish("window_closed");
    else if (lastPing && now - lastPing > heartbeatGraceMs) finish("window_closed");
  }, Math.min(1000, byeGraceMs));
  timer.unref?.();

  if (open) {
    win = openWindow(url, { mode: windowMode, browserCmd, title });
    log(`[huddle] form open in ${win.kind === "app" ? "app window" : "default browser"}: ${url}`);
    win.closed?.then(() => {
      if (win.failed) win = { kind: "browser", closed: null, close() {} };
      else finish("window_closed");
    });
  }

  return {
    url,
    get window() {
      return win;
    },
    get draft() {
      return draft;
    },
    result,
    abort: (reason = "aborted") => finish(reason, draft, true),
  };
}
