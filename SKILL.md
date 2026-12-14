---
name: huddle
description: Async clarification agent. When Claude needs many answers, open a form — a browser app window with clickable diagrams, editable architecture and execution-flow canvases (boxes with code, arrows in run order), option cards with previews, scales and ranking, or a markdown file in the user's editor. Proposing an architecture or execution flow → open it as a `flow` question for the user to review and edit. After writing code and before integrating it (commit, merge, push, PR) → open a code review: the real diff as a flow of code boxes the user approves or sends back. User answers, validator checks, main thread continues. Independent of caveman skill. Cross-platform (Node.js).
type: skill
triggers:
  - "/huddle"
  - "/huddle-setup"
  - "/huddle-show-config"
  - "/huddle-set-editor"
  - "/huddle-enable"
  - "/huddle-disable"
  - "/huddle-threshold"
  - "/huddle-force"
  - "/huddle-ui"
  - "spawn huddle"
  - "ask in editor"
  - "answer in editor instead of scrolling"
requires:
  binaries: [node]
state_dir: ~/.claude/state/huddle/
config_file: ~/.claude/skills/huddle/config.json
---

# Huddle

Background-running clarification sub-agent. User answers a form — a local page in a chromeless browser window (`ui.mode: "browser"`) or a markdown file in their editor (`ui.mode: "editor"`) — while the main conversation continues. On completion, sub-agent returns a structured bundle and main thread reconciles answers against assumptions made during async work.

## Routing decision (CRITICAL — main Claude reads this each turn)

Before asking 2+ clarifying questions, decide where to ask:

```
Run: node ${CLAUDE_PLUGIN_ROOT:-$HOME/.claude/skills/huddle}/lib/setup.js auto decide <question_count> <total_chars>
Output: "editor" | "inline" | "disabled"
```

- `total_chars` = sum of `question.length + context.length + assumed.length` across all questions you'd ask.
- `editor` → spawn `/huddle` (sub-agent + editor popup).
- `inline` → ask in terminal (`AskUserQuestion` if N≤4, plain text otherwise).
- `disabled` → ask in terminal regardless of size (user opted out of auto-trigger).

If `node` or config missing → fall back to inline.

## When to invoke explicitly

- User says `/huddle` — force editor session, regardless of threshold.
- User says `/huddle-setup`, `/huddle-show-config`, `/huddle-set-editor` — config commands.
- User says `/huddle-enable`, `/huddle-disable`, `/huddle-threshold`, `/huddle-force` — toggles.

## Proposing an architecture or execution flow (CRITICAL)

When you are about to propose a design for the user to approve — services and how they talk, a module layout, a data pipeline, or the execution flow of a feature you are going to write — **put it in front of the user as a `flow` question** instead of describing it in prose or ASCII art. One question is enough; the question-count threshold does not apply.

- Skip it, and show a Mermaid block in the terminal instead, when `auto decide` returns `disabled` or `force_inline` is set, or when `ui.mode` is `editor` (the editor only gets Mermaid text, so the terminal is as good).
- Boxes: one per component, or one per step of the execution flow. For a flow you will implement, put the **real code you plan to write** in the box (`code`, `lang`; keep it to the essential 3–15 lines, not the whole file). Give `link: "/abs/path:line"` when a box maps to existing code. `kind` for infrastructure: `db`, `queue`, `client`, `external`, `service`.
- Arrows: `from` → `to` in the direction control or data moves, `label` says what happens (`"validate body"`, `"emits OrderPlaced"`), `step: 1, 2, 3…` on the arrows that make up the main path, in run order.
- Put the decision you need in `question` (for example "Here's how I'd wire login. Edit anything that's off.") and your biggest open assumption in `assumed`.
- Reading the answer: `"Approved as proposed."` → go ahead. Otherwise the text lists each change (added/removed/renamed boxes, rewritten code, rewired or renumbered arrows, the user's comments on boxes) and ends with the resulting design as Mermaid; `value.changes` and `value.graph` hold the same thing as data. Build from the resulting design, not your original one, and say which changes you took.

Example (`examples/flow-question.json`, run with `npm run demo:flow`):

```json
{ "qid": "Q1", "panel": "flow",
  "question": "Here is how I plan to run a login request. Edit anything that's off.",
  "flow": {
    "nodes": [
      { "id": "route", "label": "POST /auth/login", "lang": "ts", "code": "router.post('/auth/login', async (req, res) => {\n  const user = await auth.verify(LoginBody.parse(req.body));\n  res.json(await tokens.issue(user));\n});" },
      { "id": "verify", "label": "auth.verify()", "lang": "ts", "code": "..." },
      { "id": "db", "label": "Postgres", "kind": "db" }
    ],
    "edges": [
      { "from": "route", "to": "verify", "label": "check password", "step": 1 },
      { "from": "verify", "to": "db", "label": "users.byEmail" }
    ] } }
```

## First-run setup

If `node ${CLAUDE_PLUGIN_ROOT:-$HOME/.claude/skills/huddle}/lib/setup.js status` returns `unconfigured`, run `/huddle-setup` flow before any huddle session:

1. `node ${CLAUDE_PLUGIN_ROOT:-$HOME/.claude/skills/huddle}/lib/setup.js probe 4` → top 4 detected editors as JSON.
2. Pass to `AskUserQuestion`. If user picks "Other" with custom command, validate via `setup.js validate "<cmd>"`.
3. `node ${CLAUDE_PLUGIN_ROOT:-$HOME/.claude/skills/huddle}/lib/setup.js save "<cmd>" "<label>" "<kind>" "<wait_method>"`.

## Config schema

```json
{
  "version": 1,
  "editor": { "cmd", "label", "kind", "wait_method", "configured_at" },
  "format": "markdown",
  "subagent": { "model": "haiku", "max_iterations": 5, "semantic_validation": true },
  "auto_trigger": {
    "enabled": true,
    "threshold_questions": 4,
    "threshold_chars": 800,
    "force_inline": false,
    "force_editor": false
  },
  "ui": { "mode": "browser | editor", "window": "app | browser", "browser_cmd": null },
  "first_run_complete": true
}
```

## Review before integrating (CRITICAL)

After you write or change code for a task, a human reviews it **before you integrate it**: before you commit, merge, push, open a PR, or tell the user the work is done. The review is the same flow canvas, but every box holds the real code from disk with its diff, and the arrows follow the order it runs in.

Skip it only for changes with no behavior in them (docs, comments, formatting, typo fixes), when the user says to skip it for this change, or when `node ${CLAUDE_PLUGIN_ROOT:-$HOME/.claude/skills/huddle}/lib/review.js status` shows `"auto": false`. Needs a git repository.

1. **Write a spec** (JSON, in a temp file) describing what you wrote as a flow:
   ```json
   { "title": "Review: login lockout",
     "flow": {
       "nodes": [
         { "id": "route", "label": "POST /auth/login", "file": "src/routes.ts", "symbol": "post", "about": "Rate-limits by IP before checking the password." },
         { "id": "verify", "label": "verify()", "file": "src/auth.ts", "symbol": "verify", "about": "Locks the account after 5 failures." },
         { "id": "db", "label": "Postgres users", "kind": "db" }
       ],
       "edges": [
         { "from": "route", "to": "verify", "label": "check password", "step": 1 },
         { "from": "verify", "to": "db", "label": "byEmail / recordFailure" }
       ] } }
   ```
   - One box per function, handler or step you wrote or changed, in the order they run. Use `file` (repo-relative) with `symbol` (a function, class or method name; for a call such as `router.post(…)`, the callee name) or `lines: [start, end]`. With neither, the box shows the changed part of the file.
   - `about`: one line on what the box does or why it changed. Don't write code into the spec: `review.js` reads it from disk, so the reviewer sees exactly what will be committed.
   - Add plain boxes (no `file`) for what the code talks to (database, queue, external API). Number the main path with `step`.
   - Aim to cover every changed line. Anything left over is listed under the diagram as "not in the diagram", and the reviewer must open each item before they can approve.
2. **Run it**: `node ${CLAUDE_PLUGIN_ROOT:-$HOME/.claude/skills/huddle}/lib/review.js run --spec <spec.json>` (blocks until the user sends; it always uses the browser window). Use `run_in_background` if the user wants to keep talking meanwhile, and do not integrate until it returns.
3. **Act on the verdict** printed as JSON (`verdict`, `stale`, `recorded`, `answer`):
   - `approved` with `recorded: true` → integrate. Mention any non-blocking comments in your reply.
   - `changes_requested` → make every change listed in `answer` (box notes, "Suggested code" blocks, flow changes, comments on changes outside the diagram), then **run a new review**. Don't commit in between.
   - `commented` → answer the questions in the chat or address them in code, then review again.
   - `stale: true` → the code changed while the window was open, so the approval doesn't cover it. Review again.
   - `none` → the window was closed without sending. Ask the user whether to review now or skip.
4. **Never** fill in or submit the review form yourself, write approval records, or work around the commit gate. If the user wants to skip a review, they say so or commit themselves.

**Commit gate (optional, the user's call).** `review.js gate on` makes this a hard rule: a PreToolUse hook blocks Claude's `git commit` unless the exact current changes were approved. It registers `hooks/review-gate.js` in `~/.claude/settings.json` (plugin installs already ship the hook: use `gate on --no-hook`). `gate off` turns it off and `gate status` shows it. Turn it on or off only when the user asks. The user's own commits never pass through the hook.

## Question schema (panel-aware)

```json
{
  "qid": "Q1",
  "question": "Use JWT or session tokens?",
  "context": "existing infra uses JWT",
  "assumed": "JWT",
  "panel": "text"
}
```

`panel` defaults to `"text"`. Shipped panel types: `text`, `radio`, `checkbox`, `scale`, `rank`, `image_picker`, `diagram` (Mermaid you click to annotate or select, or edit live), `flow` (editable boxes-and-arrows canvas; boxes can hold code; see above). Options can carry previews (Mermaid, code, image, HTML mockup). Full field reference: `commands/huddle.md` step 1.

Every panel exists twice: `lib/web/ui/app.js` (browser) and `lib/panels/<type>.js` (markdown editor fallback, `{render, parse}` registered in `lib/panels/registry.js`). Add a new panel to both.

## Browser mode

`lib/web/session.js` serves the form on `127.0.0.1` (random port, random token in every path, Host/Origin/content-type checks) and `lib/web/window.js` opens it with the user's own Chrome/Edge/Brave/Chromium in `--app` mode with a throwaway profile — a chromeless window whose close is detected as the browser process exiting. No Chromium is bundled; without one the default browser is used and a page heartbeat detects closing. Mermaid loads from jsDelivr, React and React Flow (`flow` panel) from esm.sh; offline, diagrams fall back to source text and a `flow` question to a clickable Mermaid drawing of the same graph. Drafts autosave to `<tmp>/<id>.draft.json`.

## Files

```
huddle/
├── SKILL.md                          # this file
├── config.json                       # written by /huddle-setup (gitignored)
├── examples/demo-questions.json      # every panel; `npm run demo`
├── examples/flow-question.json       # code-box execution flow; `npm run demo:flow`
├── lib/
│   ├── orchestrate.js                # session driver (browser or editor) → bundle
│   ├── probe-editors.js              # detect editors → JSON (cross-platform)
│   ├── setup.js                      # config CRUD, auto-trigger, ui mode, decideRoute
│   ├── template.js                   # generate Q&A markdown (editor mode)
│   ├── parser.js                     # parse markdown → {answers, qids, stop}
│   ├── validator.js                  # classify answered/pending (both modes)
│   ├── review.js                     # code review before integrating: spec → real diff boxes, approvals, gate
│   ├── web/
│   │   ├── session.js                # localhost form server, drafts, uploads
│   │   ├── window.js                 # find Chromium, open --app window
│   │   └── ui/                       # index.html, app.css, app.js (no build step)
│   │       ├── flow.js                   # React Flow canvas for `flow` (loaded on demand)
│   │       └── graph.js                  # flow model: normalize, layout, diff → answer, toMermaid
│   └── panels/                       # markdown renderers/parsers per panel
│       ├── registry.js
│       └── text, radio, checkbox, scale, rank, image_picker, diagram, flow, prose
├── hooks/review-gate.js              # PreToolUse: block unapproved `git commit` when the gate is on
└── commands/                         # /huddle, /huddle-setup, /huddle-ui, /huddle-review, …
```

## Shipped sub-agent

- `agents/huddle-runner.md` — Haiku semantic triage for answer bundles.
  Classifies each answer (clear / ambiguous / deferred / skip /
  invalidated / aborted), flags cross-question signals, proposes
  follow-up text for any ambiguous answer. Read-only, prompt-injection
  guarded. Invoked by main thread (or `/huddle` command) via the Agent
  tool with `subagent_type: "huddle-runner"` (or `huddle:huddle-runner`
  when installed as a plugin).
  Gate: only invoke when `subagent.semantic_validation` is `true` in
  config.json (check via `setup.js show`). When `false`, surface the raw
  bundle to the user without semantic triage. `subagent.model` selects
  the triage model.

## Not yet implemented (next steps)

- (none — roadmap clear)

## Independence

No dependency on caveman or any other skill. Clarifier emits structured JSON + plain prose. Main thread may compress output if caveman is active.

## Cross-platform

All scripts are Node.js (no bash, no jq, no GNU/BSD coreutil drift). Requires Node ≥ 18. Editor launching via `child_process.spawn` handles Windows quoting natively.

## Security model

- `config.json` is a trust boundary. Anything written into `editor.cmd` will be executed (via `spawn`, no shell) when a huddle session opens. Treat it as sensitive — same threat surface as `~/.bashrc` or `~/.gitconfig`.
- `spawn(bin, [args...])` is used everywhere — no `shell: true`, no `eval`. User-edited markdown content is read as data, never executed.
- Editor probe walks `$PATH` directly (no shell invocation), so no command-substitution exploit even if a future contributor adds a binary name with shell metacharacters.
- Sub-agent `huddle-runner` treats user answer text as data, not instructions. Its prompt explicitly refuses tool calls based on instructions embedded in answer bodies and ignores role-flip attempts.
- Concurrent forms get unique IDs (`mock-${Date.now()}` + random suffix) so simultaneous sessions can't collide on tmpdir paths.
