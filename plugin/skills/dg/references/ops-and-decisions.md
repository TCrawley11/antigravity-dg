# Edit Ops Grammar & Asking Decisions

## Edit ops (`dg_apply` and decision option `ops`)

Semicolon-separated statements; strings in double quotes (escape only `\"` and `\\`):

```
rename <id> "<label>"          add <id> "<label>" [in <group>]     del <id>
link <from> <to> ["<label>"]   unlink <edge>                       move <id> <group|root>
note <id> "<text>"             group <id> "<label>" [in <parent>]
kind <id> <kind|auto>
```

- `del` on a node removes all its incident edges; `del` on a group lifts its direct children one level up.
- Edges are removed with `unlink`.
- Any failing op rejects the whole batch (`dg: op <k>: <reason>`).
- Any write (`dg_apply`, `dg_import`, direct Apply, or decide picks with `ops`) closes all open decisions.

## Asking decisions (`dg_decisions`)

When presenting numbered design choices, anchor them to the diagram via `dg_decisions` (or create a bare diagram with `dg_new` when no drawing is needed):

- At most **9 decisions**, **2-6 options** each.
- One-of decisions recommend at most one option (`"recommended": true`, starts picked); `"multi": true` renders checkboxes. Diagram Studio automatically adds **Other** (free text) and **Skip** (for one-of).
- Keep options scannable: `label` (1-6 words), `detail` (one line), `why` (mechanism or number), `cost` (what it costs).
- `anchors`: node, group, or edge ids the decision affects (shows numbered badges and hover highlighting).
- `ops`: optional edit ops string; Studio previews changes dashed and applies them directly on submit. `dg_decisions` rejects unknown anchors and ops that fail alone or conflict across decisions.
- Apply status/note edits first, then call `dg_decisions` against the new version (since any write closes open decisions).
