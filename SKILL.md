---
name: huddle
description: Async clarification agent. When Claude needs many answers, open a form — a browser app window with clickable diagrams, option cards with previews, scales and ranking, or a markdown file in the user's editor. User answers, validator checks, main thread continues. Independent of caveman skill. Cross-platform (Node.js).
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

`panel` defaults to `"text"`. Shipped panel types: `text`, `radio`, `checkbox`, `scale`, `rank`, `image_picker`, `diagram` (Mermaid you click to annotate or select, or edit live). Options can carry previews (Mermaid, code, image, HTML mockup). Full field reference: `commands/huddle.md` step 1.

Every panel exists twice: `lib/web/ui/app.js` (browser) and `lib/panels/<type>.js` (markdown editor fallback, `{render, parse}` registered in `lib/panels/registry.js`). Add a new panel to both.

## Browser mode

`lib/web/session.js` serves the form on `127.0.0.1` (random port, random token in every path, Host/Origin/content-type checks) and `lib/web/window.js` opens it with the user's own Chrome/Edge/Brave/Chromium in `--app` mode with a throwaway profile — a chromeless window whose close is detected as the browser process exiting. No Chromium is bundled; without one the default browser is used and a page heartbeat detects closing. Mermaid loads from jsDelivr; offline, diagrams fall back to source text. Drafts autosave to `<tmp>/<id>.draft.json`.

## Files

```
huddle/
├── SKILL.md                          # this file
├── config.json                       # written by /huddle-setup (gitignored)
├── examples/demo-questions.json      # every panel; `npm run demo`
├── lib/
│   ├── orchestrate.js                # session driver (browser or editor) → bundle
│   ├── probe-editors.js              # detect editors → JSON (cross-platform)
│   ├── setup.js                      # config CRUD, auto-trigger, ui mode, decideRoute
│   ├── template.js                   # generate Q&A markdown (editor mode)
│   ├── parser.js                     # parse markdown → {answers, qids, stop}
│   ├── validator.js                  # classify answered/pending (both modes)
│   ├── web/
│   │   ├── session.js                # localhost form server, drafts, uploads
│   │   ├── window.js                 # find Chromium, open --app window
│   │   └── ui/                       # index.html, app.css, app.js (no build step)
│   └── panels/                       # markdown renderers/parsers per panel
│       ├── registry.js
│       └── text, radio, checkbox, scale, rank, image_picker, diagram, prose
└── commands/                         # /huddle, /huddle-setup, /huddle-ui, …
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
