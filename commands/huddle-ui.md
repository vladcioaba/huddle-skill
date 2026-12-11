---
description: Switch how huddle shows forms — browser app window (rich panels) or markdown in your editor.
argument-hint: browser | editor | window app|browser | browser-cmd <path>|auto
---

# /huddle-ui

Choose where huddle forms appear.

- `browser` — a local page in a chromeless app window (Chrome, Edge, Brave or
  Chromium already on the machine, launched with `--app` and a throwaway
  profile). Rendered Mermaid diagrams you can click to annotate or select,
  option cards with code/diagram/image/HTML-mockup previews, scales,
  drag-to-rank, image drop/paste. Nothing is downloaded or bundled. Falls back
  to the default browser when no Chromium browser is installed.
- `editor` — the markdown form in the editor picked by `/huddle-setup`.

## Steps

1. Map the argument:
   - `browser` / `editor` → `node ${CLAUDE_PLUGIN_ROOT:-$HOME/.claude/skills/huddle}/lib/setup.js ui mode <value>`
   - `window app|browser` → `… setup.js ui window <value>` (`browser` = open a normal tab instead of an app window)
   - `browser-cmd <path>` → `… setup.js ui browser-cmd <path>` (`auto` clears it)
   - no argument → `… setup.js ui show` and `… setup.js ui detect`, then ask which mode they want with `AskUserQuestion`.
2. Confirm the new setting in one line. For `browser`, also report which browser `ui detect` found (or that it will use the default browser).
