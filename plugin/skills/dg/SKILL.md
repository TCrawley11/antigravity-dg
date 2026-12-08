---
name: dg
description: "Code-grounded interactive architecture diagrams, dedicated test-coverage tabs, and decision cards in Antigravity Diagram Studio (MCP App)."
---

# dg: Diagram Studio for Antigravity

Diagrams live in `.dg/<id>.dg.json` inside the active repository and are edited only through the `dg_*` MCP tools (never hand-edit `.dg/*.dg.json`).

## Core workflow

1. **Read the real code first.** Every node that stands for code gets `"src": "path/from/repo/root.ext:line"`; never invent structure you did not see. Clicking a code node in Diagram Studio opens that file directly in Antigravity's side pane.
2. **Keep architecture and tests in separate paired tabs:**
   - **Architecture diagrams** (`role: "architecture"`, the default) show ONLY the real system/data/control flow. **Do NOT put test boxes or `tests` edges into architecture diagrams.**
   - **Test coverage diagrams** (`role: "tests"`, `for: "<arch-id>"`, e.g. `id: "ground-filter-tests"`) hold the test suites and their `tests` edges to the code modules they cover. Diagram Studio automatically places a **Tests** tab beside the architecture tab and derives clean green/orange coverage dots on the architecture nodes with zero cross-diagram edge clutter.
   - If you only need lightweight test metadata without a full test diagram, attach `"tests": ["tests/test_foo.py:12"]` directly on code nodes.
3. **Create or update the diagram:**
   - New or full restructure: call `dg_import({ id, doc, expect? })`.
   - Incremental edits: call `dg_apply({ id, expect, ops })`.
   - Numbered design choices: call `dg_decisions({ id, expect, decisions })`.
4. **Display it:**
   - Default (primary surface): call `dg_studio({ id })` to open or update the full-height **Diagram Studio** side pane in place with live diff highlights and tab bar.
   - Compact inline card (<= 800 px) or bare decision card with no nodes: call `dg_render({ id })`.
5. **Keep chat concise:** say in one or two sentences what the diagram covers or what changed.

## Handling staleness, selections, and widget messages

- Users can edit diagrams directly inside Diagram Studio (`Apply & Relayout`) without a chat turn; their changes sync via model context and bump the file version on disk.
- On any **stale** error, call `dg_show({ id })` first, read what changed in newer versions, and retry against the current version.
- Selecting items in Diagram Studio automatically attaches a `Diagram selection: <id>@<v> [...]` context pill to the user's next chat message. Answer or apply edits against those items directly.
- A user message starting with `dg ask|change|quiz|apply|decide` came from Diagram Studio; pass it verbatim to `dg_msg({ message })`.

## Detailed references

- Diagram layout, labeling, and grouping conventions: [references/conventions.md](references/conventions.md)
- Edit ops grammar and asking decisions: [references/ops-and-decisions.md](references/ops-and-decisions.md)
- Node/edge kinds (`styles.json`) and widget message handling: [references/kinds-and-messages.md](references/kinds-and-messages.md)
