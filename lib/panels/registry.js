// registry.js — dispatch question rendering + parsing by panel type.
//
// Panel types:
//   text          (DEFAULT)   free-form markdown answer below question
//   checkbox                  multi-select fixed options ([ ] / [x])
//   radio                     single-select fixed options (( ) / (x))
//   image_picker              file path(s) — drag from Finder/Explorer
//   diagram                   mermaid (or any) code-fenced round-trip
//   scale                     numeric rating (radio list in the editor)
//   rank                      order options (type "3,1,2" in the editor)
//   flow                      architecture / execution flow: boxes (optionally
//                             holding code) + arrows. React Flow canvas in the
//                             browser; editable Mermaid in the editor
//
// The browser UI (lib/web/ui/app.js) has its own renderer per panel; these
// files are the markdown-editor fallback and must accept the same schema.
//
// Each panel exports: { render(question, opts), parse(blockText, opts) }.
//   render(question, opts) → string (markdown block for the question section)
//   parse(blockText, opts) → string (normalized answer) or null (no answer)
//
// Adding a new panel: drop a file in lib/panels/<type>.js exporting render/parse,
// register it below.

import * as text from "./text.js";
import * as checkbox from "./checkbox.js";
import * as radio from "./radio.js";
import * as imagePicker from "./image_picker.js";
import * as diagram from "./diagram.js";
import * as scale from "./scale.js";
import * as rank from "./rank.js";
import * as flow from "./flow.js";

const PANELS = {
  text,
  checkbox,
  radio,
  image_picker: imagePicker,
  diagram,
  scale,
  rank,
  flow,
};

export function getPanel(type = "text") {
  const p = PANELS[type];
  if (!p) {
    throw new Error(
      `unknown panel type "${type}" — supported: ${Object.keys(PANELS).join(", ")}`,
    );
  }
  return p;
}

export function listPanels() {
  return Object.keys(PANELS);
}
