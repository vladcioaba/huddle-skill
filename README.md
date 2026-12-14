# Huddle

Async clarification skill for Claude Code. When Claude needs many answers, it opens a form instead of a wall of questions in the terminal:

- **Browser window** (default after `/huddle-ui browser`): a chromeless app window using the Chrome, Edge, Brave or Chromium you already have. Mermaid diagrams you click to annotate or select (or edit with live preview), an editable architecture / execution-flow canvas (boxes holding code, arrows in run order: drag, rewire, edit and comment, then send it back), option cards with code/diagram/image/HTML-mockup previews, scales, drag-to-rank, image drop and paste, "go with Claude's assumption" in one click. Nothing extra is downloaded.
- **Text editor**: the same questions as a markdown form in vim, VS Code, Sublime, etc.
- **Code review before integrating**: after Claude writes code, it lays the change out as a flow of boxes holding the real code and its diff, arrows in run order. You mark each box, comment or suggest code, open anything not in the diagram, then approve or send it back. An optional commit gate (`/huddle-review gate on`) blocks Claude's `git commit` until the exact changes are approved.

Either way you answer, Claude gets a structured bundle back and carries on.

Try it: `npm run demo` (every panel) or `npm run demo:flow` (a proposed login flow with code boxes).

Standalone — no dependency on caveman or any other skill.

## Requirements

- Node.js ≥ 18 (Claude Code already ships with Node)
- Browser mode: any Chromium-based browser (Chrome, Edge, Brave, Chromium) for the app window; otherwise your default browser. Diagrams need network access the first time (Mermaid loads from jsDelivr).
- Editor mode: a text editor — VSCode, Sublime, Cursor, Zed, Neovim, Vim, Nano, etc. Auto-detected on first run.

## Install

### Option A — as a Claude Code plugin (recommended)

Plugins auto-register hooks and pre-allow internal Bash patterns, so you won't be prompted for permission on every `node` call inside the skill.

```bash
claude plugins install vladcioaba/huddle-skill
```

After install, restart Claude Code (or run `claude plugins list` to confirm).

### Option B — as a bare skill (symlink)

```bash
git clone https://github.com/vladcioaba/huddle-skill.git ~/code/huddle
ln -s ~/code/huddle ~/.claude/skills/huddle
```

Or symlink from wherever the source lives:

```bash
ln -s /path/to/huddle ~/.claude/skills/huddle
```

Restart Claude Code so the skill registry refreshes. Note: bare-skill installs will prompt for Bash permission on each internal `node` call unless you add the patterns from `.claude-plugin/plugin.json` (`permissions.allow`) to your `~/.claude/settings.json` manually.

## First run

```
/huddle-setup
```

Detects installed editors, asks which to use, validates, writes `config.json`. Idempotent — re-run anytime.

## Slash commands

| Command | Effect |
|---------|--------|
| `/huddle` | Spawn an editor session for current ambiguities |
| `/huddle-setup` | Pick editor (first-run or re-config) |
| `/huddle-show-config` | Print current config |
| `/huddle-set-editor <cmd>` | Manual editor override |
| `/huddle-enable` | Auto-trigger on (editor for big clarifications) |
| `/huddle-disable` | Auto-trigger off (always inline terminal) |
| `/huddle-threshold <N>` | Question count cutoff |
| `/huddle-force editor\|inline\|off` | Override threshold logic |
| `/huddle-ui browser\|editor` | Browser app window or text editor |

## Statusline badge

Show `[HUDDLE]` in the Claude Code statusline (like the `[CAVEMAN]` badge) so you know the skill is active and how many sessions are open.

States:
- `[HUDDLE]` (blue) — skill configured, idle (no live forms)
- `[HUDDLE:N]` (yellow) — N forms open and waiting for the user to fill

Add the following to `~/.claude/settings.json`:

```json
{
  "statusLine": {
    "type": "command",
    "command": "bash $HOME/.claude/skills/huddle/hooks/huddle-statusline.sh"
  }
}
```

To **chain with the caveman badge** (recommended if both plugins are installed):

```json
{
  "statusLine": {
    "type": "command",
    "command": "HUDDLE_STATUSLINE_CHAIN_CAVEMAN=1 bash $HOME/.claude/skills/huddle/hooks/huddle-statusline.sh"
  }
}
```

Renders `[CAVEMAN] [HUDDLE]` side by side. The script auto-locates caveman under `~/.claude/plugins/marketplaces/` or `~/.claude/plugins/cache/`.

On native Windows (no WSL/Git Bash), use the PowerShell variant:

```json
{
  "statusLine": {
    "type": "command",
    "command": "pwsh -NoProfile -File %USERPROFILE%\\.claude\\skills\\huddle\\hooks\\huddle-statusline.ps1"
  }
}
```

## Auto-trigger logic

Before asking 2+ clarifying questions, main Claude consults:

```
node ${CLAUDE_PLUGIN_ROOT:-$HOME/.claude/skills/huddle}/lib/setup.js auto decide <question_count> <total_chars>
→ "editor" | "inline" | "disabled"
```

Defaults: 4+ questions OR 800+ total chars → editor; else inline.

## Question schema

```json
{
  "qid": "Q1",
  "question": "Use JWT or session tokens?",
  "context": "existing infra uses JWT",
  "assumed": "JWT",
  "panel": "text"
}
```

`panel` defaults to `text`. Shipped panel types: `text`, `radio`, `checkbox`, `scale`, `rank`, `image_picker`, `diagram`, `flow`. Field reference and examples: `commands/huddle.md` and `examples/demo-questions.json`. A new panel needs a browser renderer in `lib/web/ui/app.js` and a markdown fallback in `lib/panels/<type>.js`.

## Config

`~/.claude/skills/huddle/config.json` — written by `/huddle-setup`. Gitignored. Schema documented in `SKILL.md`.

## Status

| Component | Status |
|-----------|--------|
| Editor probe + first-run setup | ✓ shipped |
| Auto-trigger toggles | ✓ shipped |
| Template + parser + validator | ✓ shipped |
| All panels (text, checkbox, radio, image_picker, diagram) | ✓ shipped |
| Slash commands | ✓ 14 shipped |
| Sync `/huddle` runner (`lib/orchestrate.js`) | ✓ shipped |
| Async background spawn + session state registry | ✓ shipped |
| Assumption snapshot + merge diff | ✓ shipped |
| Hooks (SessionStart / UserPromptSubmit) | ✓ shipped |
| Statusline badge | ✓ shipped |
| Terminal-window spawn (`spawn_in_terminal`) — macOS/Linux/Windows | ✓ shipped |
| Browser mode: app window, diagram annotate/select/edit, previews, scale, rank, image drop | ✓ shipped |
| `flow` panel: React Flow canvas with code boxes and step-numbered arrows; change list + Mermaid back to Claude | ✓ shipped |
| Code review before integrating (`lib/review.js`): real diffs in boxes, coverage of every changed line, approvals tied to the exact code, optional commit gate | ✓ shipped |

## Cross-platform

All code is Node.js (no bash, no jq). Tested on macOS. Designed for Linux + Windows (native or WSL). Editor probe checks PATH + macOS app bundles + Windows Program Files.
