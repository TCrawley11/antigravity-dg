# Kinds (`styles.json`) & Widget Messages

## Kinds

One global `styles.json` defines every node and edge kind (call `dg_kinds` to inspect):

- Every code node gets `src`; its kind is auto-resolved from `styles.json` globs (e.g. `**/tests/**` -> `test`, `**/*.yaml` -> `config`, default -> `process`).
- Set `"kind"` explicitly only when `src` does not imply it: `test` (node kind - NOT `tests`), `store`, `io`, `file`, `actor`, `hw`, `external`.
- Edge kinds: `tests` (used in `role: "tests"` diagrams from a `test` node to the code it checks), `data`, `control`, or unset (plain arrow).
- **Separate tests from architecture**: put test suites and `tests` edges in a dedicated diagram with `"role": "tests"` and `"for": "<arch-id>"` (matching node ids or `src` paths of the architecture diagram). Diagram Studio pairs the **Tests** tab next to the architecture tab and draws clean tested/untested badges on architecture nodes automatically.
- `dg_import`, `dg_check`, and `dg_render` warn on unknown kinds with near-match hints (`tests` -> `test`) and warn if >= 3 test nodes clutter an architecture diagram.

## Handling `dg_msg` outputs

Pass any `dg ask|change|quiz|apply|decide ...` user message verbatim to `dg_msg`:

- **ask**: answer in chat from the printed item context; open `src` files if the question goes beyond the diagram. Refer to items by label.
- **change**: turn the instruction into `dg_apply` ops (or `dg_import` for `src`/title/edge-relabel restructures), then call `dg_studio({ id })`. If ambiguous, ask first.
- **quiz**: ask one question at a time on the selected items (or whole diagram for `[]`), wait for the answer, grade in 1-2 sentences using the diagram and `src`, stop after 3-5 questions with a score.
- **decide**: `dg_msg` prints every picked option (`[recommended]` where agreed), free text, skips, and the attached `message: ...`. Act on the answers and note; if the user wrote a challenge or question in free text instead of picking, answer it with evidence and re-ask that decision with updated `why`/`cost`.
- **apply**: if received via chat, `dg_msg` applies and reports the delta; on stale error, call `dg_show` and re-open `dg_studio`.
