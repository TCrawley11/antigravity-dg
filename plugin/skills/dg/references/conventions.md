# Diagram Conventions

- **Ids**: 1-64 chars of `[A-Za-z0-9_-]`, never `root`. Short and lowercase (`det`, `kalman`). Nodes, groups, and edges share one id space. Edge ids are `e1`, `e2`, ...
- **Labels**: 1-4 words (labels over ~24 chars ellipsis). Put details, guards, and conditions in `note`.
- **Direction**: `RIGHT` (left to right) by default. Use `DOWN` only for strict hierarchies (class trees, org charts). Keep the longest chain to ~8 steps and split larger systems into subsystem diagrams (aim for <= 40 nodes; render refuses > 512 KiB).
- **Flow completeness**: give every node a path onward. An input node with no outgoing edge reads as a reversed arrow; connect it to a stand-in `process` node for another subsystem (never `external`, which means third-party code/services).
- **System boundaries (`io`)**: mark only where data crosses the system boundary (camera, keyboard, HTTP endpoint, window). Processing steps before output stay `process` with verb labels.
- **Avoid back-edge detours**: an edge running against the flow forces long routing detours. Fold callbacks into the forward/return edge label when clear, and keep edge labels to ~4 words.
- **Restructuring or `src` edits**: call `dg_show`, then re-import the full JSON via `dg_import({ id, expect, doc })`.
