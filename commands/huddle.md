---
description: Open editor with a Q&A form for many clarifications. User edits inline, results return as a structured bundle.
argument-hint: (no args — main Claude builds the question set from current ambiguities)
---

# /huddle

Run a clarification session. Depending on `ui.mode` in config (see `/huddle-ui`) the form opens either as a **browser app window** (rich panels: clickable diagrams, option cards with previews, scales, ranking, image drop) or as a **markdown file in the user's editor**. Either way the orchestrator returns the same structured bundle. In the browser the page itself flags unanswered questions before sending; in the editor the form reopens for unanswered ones (up to `subagent.max_iterations`, default 5).

## When to invoke

- User explicitly types `/huddle`.
- Main Claude has 4+ clarifications pending AND `setup.js auto decide` returned `editor`.
- User asked you to "open the editor" / "use the popup" / "I'll answer in Sublime".

## Steps

1. **Build the question set.** From the conversation, list the actual questions you'd ask. Each:
   - `qid`: `Q1`, `Q2`, ... (sequential, no gaps).
   - `question`: full self-contained text. Inline any context, tradeoffs, defaults — the user only sees the form, not the surrounding chat. Markdown including code fences (` ``` `) is allowed; in the browser a ` ```mermaid ` fence renders as a diagram.
   - Optional on any question: `context` (markdown shown under the question), `assumed` (your current assumption — the browser offers a one-click "Go with that"), `diagram` (Mermaid source shown as a picture), `image` / `images` (absolute paths of local images to show), `preview: {html, height?}` (an HTML mockup rendered in a sandboxed frame).
   - `panel`: pick the input that fits the answer. All panels also work in editor mode.

   | panel | use for | extra fields | answer text / `value` |
   |---|---|---|---|
   | `text` (default) | free-form | `placeholder` | the text |
   | `radio` | one of N | `options`, `allow_other` (default true) | label / `{choice, other}` |
   | `checkbox` | several of N | `options`, `allow_other` | labels joined / `{choices, other}` |
   | `scale` | how much / how strict | `min`, `max`, `step`, `labels: {"1": "…"}` | "3 on a 1–5 scale (…)" / `3` |
   | `rank` | priorities, order | `options` | numbered list / ordered labels |
   | `image_picker` | screenshots, mockups | `accept: ["png", …]` | file paths / paths |
   | `diagram` | "is this architecture right?" | `diagram` (Mermaid), `mode`: `annotate` (click a box to comment, default) \| `select` (click boxes to pick) \| `edit` (live source editor), `editable`, `links: {"NodeId": "/abs/file.ts:42"}` (adds "Open in VS Code" on that box's note) | notes / selection / edited source; `value` = `{notes, selected, source}` |
   | `flow` | proposing an architecture or an execution flow to approve | `flow: {direction?: "TB"\|"LR", nodes: [{id, label, kind?, code?, lang?, note?, link?}], edges: [{from, to, label?, step?}]}`. A box with `code` is drawn as a code box; `step` numbers the arrows in run order. The user drags, renames, deletes or adds boxes, edits code, rewires arrows and comments, or clicks "Looks right as is" | `"Approved as proposed."`, or the list of changes followed by the resulting design as Mermaid; `value` = `{approved}` or `{changes, graph}` |

   `options` entries may be strings or objects `{label, description?, recommended?, preview?}` where `preview` is one of `{mermaid}`, `{code}`, `{image}` (path or URL), `{html, height?}`. Use previews when the choice is visual (layouts, diagrams, API shapes): the user compares them side by side.

2. **Write the questions JSON** to a temp file, e.g. `/tmp/huddle-questions-<timestamp>.json`:
   ```json
   [
     {"qid": "Q1", "question": "Use JWT or sessions? Existing infra is JWT; sessions add revocation. Default: JWT."},
     {"qid": "Q2", "question": "Rotate keys daily or weekly? Compliance requires ≤7 days. Default: weekly."}
   ]
   ```

2b. **Snapshot your assumptions** so the diff at step 6 can reconcile them
    against the user's actual answers. Write a JSON file alongside the
    questions, then init it for the session id you're about to use:
    ```json
    [
      { "qid": "Q1", "question": "Use JWT or sessions?", "assumption": "JWT", "confidence": "high", "code_paths_affected": [], "decisions_taken": [] },
      { "qid": "Q2", "question": "Rotate keys daily or weekly?", "assumption": "weekly", "confidence": "medium", "code_paths_affected": [], "decisions_taken": [] }
    ]
    ```
    ```bash
    node ${CLAUDE_PLUGIN_ROOT:-$HOME/.claude/skills/huddle}/lib/assumptions.js init "<session-id>" /tmp/huddle-assumptions-<ts>.json
    ```
    Use the SAME session id you pass to `orchestrate.js --id`. If you skip
    this step, /huddle-diff will fall back to "merge_clean" and you'll have
    no way to detect rework caused by mismatched assumptions.

    As you act on assumptions during the async wait (background editor
    session in step 3b), append decisions:
    ```bash
    node ...assumptions.js append "<session-id>" Q2 "src/auth/keystore.ts:42 wrote weekly cron"
    node ...assumptions.js touch  "<session-id>" Q2 "src/auth/keystore.ts"
    ```
    These get diffed against the user's answer when the bundle returns.

3. **Run the orchestrator.** Two modes — pick based on context:

   Add `--ui browser` or `--ui editor` to override the configured mode for
   one session. Browser mode prints the form URL to stderr; if no window
   appears, give the user that URL.

   **3a. Foreground (blocks until the user sends or closes the form).** Use when the
   user is waiting for these answers right now and the conversation
   can pause.
   ```bash
   node ${CLAUDE_PLUGIN_ROOT:-$HOME/.claude/skills/huddle}/lib/orchestrate.js \
     --questions /tmp/huddle-questions-<ts>.json \
     --title "Clarify <topic>" \
     --out /tmp/huddle-bundle-<ts>.json
   ```
   Output is the JSON bundle on stdout AND mirrored to the `--out` file.

   **3b. Background (unblocks main chat).** Use when the user wants to
   keep chatting while filling the form. Pass `run_in_background: true`
   to the Bash tool. You receive a task id back immediately; the
   completion notification will fire with the bundle in the `--out`
   file. List active sessions any time with `/huddle-list`.
   ```bash
   node ${CLAUDE_PLUGIN_ROOT:-$HOME/.claude/skills/huddle}/lib/orchestrate.js \
     --questions /tmp/huddle-questions-<ts>.json \
     --title "Clarify <topic>" \
     --out /tmp/huddle-bundle-<ts>.json
   # (use Bash run_in_background: true)
   ```

   The orchestrator auto-registers itself in
   `~/.claude/state/huddle/index.json` with status `waiting_user`,
   then transitions to `done` on completion or `stopped` if the user
   runs `/huddle-stop <id>`.

4. **Parse the bundle.** Save the orchestrator's JSON output to a file
   (e.g. `/tmp/huddle-bundle-<ts>.json`) so the runner agent can Read it.

   Fields:
   - `summary`: `all_answered` | `user_stop` | `incomplete` | `max_iterations` | `single_pass` | `stalled` (editor: a re-asked round got no new answer) | `window_closed` (browser: closed without sending; answers typed so far are included) | `idle_timeout`
   - `answers`: array of `{qid, question, answer}` — what the user provided. Browser mode adds `value` (structured form, see the panel table), `skipped: true` when the user pressed "Skip", and `kept_assumption: true` when they accepted your `assumed` value.
   - `ui`, `url`, `exit_reason` (browser mode): how the form was shown and how it ended (`submitted` | `stopped` | `window_closed` | `idle_timeout`).
   - `pending`: array of `{qid, question}` — anything still unanswered.
   - `stop`: boolean — user typed `/STOP`/`/CANCEL`/`/ABORT`.
   - `iterations`: how many times the editor reopened.

4b. **Run semantic triage via the huddle-runner sub-agent.** Spawn it
    with the Agent tool so the cheap Haiku model handles classification
    (clear/ambiguous/deferred/skip/invalidated/aborted), flags cross-
    question signals, and proposes follow-up text for any ambiguous
    answers. This keeps main-thread context light.

    ```
    Agent(
      subagent_type: "huddle-runner"   // or "huddle:huddle-runner" under plugin
      description: "Triage huddle bundle",
      prompt: "Read /tmp/huddle-bundle-<ts>.json and return the JSON triage per your spec."
    )
    ```

    Parse the runner's JSON. If `verdict: "needs_followup"`, you can
    optionally:
    - Build a fresh `questions.json` from each `per_question[].followup_question`
      (only for items where it's non-null).
    - Re-run `orchestrate.js` with that new question set (iteration is
      tracked inside the orchestrator).
    - Loop until verdict = `complete` or user aborts.

    If `verdict: "user_aborted"` or `"empty"`, do NOT silently retry —
    surface to the user, ask whether to redo, proceed with assumptions,
    or skip.

5. **Surface to user in chat.**
   - For each answered question: show `Q1: <question>\n→ <answer>`.
   - If `pending` non-empty + `stop=false`: tell user some questions remain, ask whether to retry (`/huddle` again) or proceed with assumptions.
   - If `stop=true`: user explicitly aborted; halt the clarification flow.
   - Then continue the original task using the answers.

5b. **Compute the assumption diff** (if you snapshotted in step 2b):
    ```
    node ${CLAUDE_PLUGIN_ROOT:-$HOME/.claude/skills/huddle}/lib/diff.js compute "<session-id>"
    ```
    Read the result. `recommend_action`:
    - `merge_clean` — assumptions hold. Continue without rework.
    - `rollback_and_revisit` — surface each rework/blocking item to the user
      with paths_affected + decisions_to_revisit. Ask whether to roll back
      or proceed.
    - `ask_user` — some Qs went unanswered. Decide with the user.
    See `/huddle-diff` for the rendering spec.

5c. **Mark session merged** so cross-session reminders no longer flag it:
    ```
    node ${CLAUDE_PLUGIN_ROOT:-$HOME/.claude/skills/huddle}/lib/state.js merge "<session-id>"
    ```
    The session id is the bundle's `id` field.

6. **Cleanup.** The orchestrator leaves the markdown file in tmp for inspection. Remove if not needed:
   ```bash
   rm /tmp/huddle-questions-<ts>.json
   ```
   (Don't delete the answer markdown automatically — user may want to inspect.)

## Example invocation

```bash
TS=$(date +%s)
QFILE=/tmp/huddle-questions-${TS}.json
cat > "$QFILE" <<'JSON'
[
  {"qid":"Q1","question":"..."},
  {"qid":"Q2","question":"..."}
]
JSON
node ${CLAUDE_PLUGIN_ROOT:-$HOME/.claude/skills/huddle}/lib/orchestrate.js --questions "$QFILE"
```

## Notes

- Run-in-background (step 3b) is the recommended mode for long forms — the user can keep chatting while the form is open. The completion notification carries the bundle file path.
- Browser mode keeps a draft as the user types (`<tmp>/<id>.draft.json`). Closing the window or interrupting the orchestrator still returns what was typed.
- Uploaded images land in `<tmp>/huddle-uploads-<id>/`; their paths are in the answer, so you can `Read` them.
- Concurrent `/huddle` sessions ARE supported: each gets a unique id, all live in `~/.claude/state/huddle/index.json`, all can run in parallel. Use `/huddle-list` to see them, `/huddle-stop <id>` to cancel one.
- If `huddle not configured` error: tell user to run `/huddle-setup` first.
- Step 4b (the runner) is optional but recommended for forms with > 3 questions — it catches ambiguous answers and proposes targeted follow-ups before you act on the bundle.
- Cleanup of stale sessions (orphaned by terminal close, crash): `node …/lib/state.js prune` marks entries with dead spawning PIDs as `stale`. Safe to run anytime.
