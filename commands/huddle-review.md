---
description: Have a human review the code Claude wrote, as a flow of real code boxes, before it is committed. Also turns the commit gate on or off.
argument-hint: "[now] | auto on|off | gate on|off|status"
---

# /huddle-review

Review code before it is integrated. Claude lays out what it wrote as a flow:
one box per function or step, each holding the real code from disk with its
diff, arrows in the order it runs. You mark boxes "Looks good" or "Needs
change", comment, suggest code, open every change that is not in the diagram,
then approve or send it back.

## Steps

- no argument or `now` → follow "Review before integrating" in huddle's
  SKILL.md for the current uncommitted changes: write the spec, run
  `node ${CLAUDE_PLUGIN_ROOT:-$HOME/.claude/skills/huddle}/lib/review.js run --spec <file>`,
  act on the verdict.
- `auto on|off` → `… review.js auto on|off`. Off: Claude stops opening
  reviews on its own (you can still ask with `/huddle-review`).
- `gate on` → `… review.js gate on` (plugin install: `gate on --no-hook`).
  Claude's `git commit` is then blocked until the exact current changes have
  an approved review. This edits `~/.claude/settings.json` (a backup is
  written next to it); confirm with the user before running it.
- `gate off` / `gate status` → `… review.js gate off|status`.

Report the resulting setting in one line.
