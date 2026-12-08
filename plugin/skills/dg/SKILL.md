---
name: dg
description: "Code-grounded interactive architecture diagrams and decision cards in Antigravity Diagram Studio (MCP App)."
---

# dg: Diagram Studio for Antigravity

Diagrams live in `.dg/<id>.dg.json` inside the active repository and are edited only through the `dg_*` MCP tools (never hand-edit `.dg/*.dg.json`).

## Core workflow

1. **Read the real code first.** Every node that stands for code gets `"src": "path/from/repo/root.ext:line"`; never invent structure you did not see. Clicking a code node in Diagram Studio opens that file directly in Antigravity's side pane.
2. **Create or update the diagram:**
   - New or full restructure: call `dg_import({ id, doc, expect? })`.
   - Incremental edits: call `dg_apply({ id, expect, ops })`.
   - Numbered design choices: call `dg_decisions({ id, expect, decisions })`.
3. **Display it:**
   - Default (primary surface): call `dg_studio({ id })` to open or update the full-height **Diagram Studio** side pane in place with live diff highlights.
   - Compact inline card (<= 800 px) or bare decision card with no nodes: call `dg_render({ id })`.
   - In Antigravity CLI or IDE (where MCP Apps do not render), every `dg_*` tool still returns the full plain-text outline/summary.
4. **Keep chat concise:** say in one or two sentences what the diagram covers or what changed.

## Handling staleness and user edits

- Users can edit diagrams directly inside Diagram Studio (`Apply & Relayout`) without a chat turn; their changes sync via model context and bump the file version on disk.
- If `dg_apply`, `dg_import`, or `dg_decisions` returns a **stale** error, call `dg_show({ id })` first, read what changed in newer versions, and retry against the current version (re-anchoring decisions if needed).

## Handling widget messages and selection pills

- A user message starting with `dg ask|change|quiz|apply|decide` came from Diagram Studio. Pass it verbatim to `dg_msg({ message })`.
- Selecting items in Diagram Studio also attaches a `Diagram selection: <id>@<v> [...]` context pill to the user's next chat message. Answer or apply edits against those items directly.

## Detailed references

Read the relevant reference when you need exact rules:
- Diagram layout, labeling, and grouping conventions: [references/conventions.md](references/conventions.md)
- Edit ops grammar and asking decisions: [references/ops-and-decisions.md](references/ops-and-decisions.md)
- Node/edge kinds (`styles.json`) and widget message handling: [references/kinds-and-messages.md](references/kinds-and-messages.md)
