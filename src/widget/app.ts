import type { Change, Doc, DraftState, Node, Op } from '../core/types.ts';
import type { ApplyAppPayload, DiagramPayload, PreviewPayload } from '../mcp/types.ts';
import { createHostBridge } from './host.ts';
import type { HostBridge } from './host.ts';
import {
  checkAnswer,
  decideAnswers,
  describeOp,
  formatSelectionContext,
  nodeKind,
  resolveSourceUri,
  suggestId,
  togglePick,
  untested,
} from './logic.ts';
import type { DecideItemState } from './logic.ts';
import { DiagramCanvas } from './svg.ts';

type DrawerMode = 'closed' | 'inspect' | 'edit' | 'decisions' | 'recall';

interface WidgetState {
  payload: DiagramPayload | null;
  previewDoc: Doc | null;
  previewChanges: Change[];
  selection: string[];
  drawer: DrawerMode;
  pendingOps: Op[];
  hoverDecision: number | null;
  focusPin: string | null;
  focusHover: string | null;
  showDiff: boolean;
  zoomPct: number;
  contextSynced: boolean;
  status: { text: string; kind: '' | 'ok' | 'error' };
  decide: {
    items: Array<DecideItemState & { open: boolean; why: number[] }>;
    tags: string[][];
    note: string;
    sent: string | null;
  } | null;
  recall: {
    targets: string[];
    answers: Record<string, { given: string; grade: string }>;
    focus: string | null;
    revealed: Set<string>;
  } | null;
}

function h<K extends keyof HTMLElementTagNameMap>(
  tag: K,
  props: Record<string, unknown> = {},
  kids: Array<globalThis.Node | string> = [],
): HTMLElementTagNameMap[K] {
  const el = document.createElement(tag);
  for (const [k, v] of Object.entries(props)) {
    if (k.startsWith('on') && typeof v === 'function') {
      el.addEventListener(k.slice(2), v as EventListener);
    } else if (v !== undefined && v !== null && v !== false) {
      (el as unknown as Record<string, unknown>)[k] = v;
    }
  }
  for (const kid of kids) el.append(kid);
  return el;
}

function btn(text: string, onclick: (ev: MouseEvent) => void, props: Record<string, unknown> = {}): HTMLButtonElement {
  return h('button', { type: 'button', textContent: text, onclick, ...props });
}

function findItem(doc: Doc, id: string) {
  return (
    doc.nodes.find((n) => n.id === id) ??
    doc.groups.find((g) => g.id === id) ??
    doc.edges.find((e) => e.id === id) ??
    null
  );
}

function itemKindOf(doc: Doc, id: string): 'node' | 'group' | 'edge' | null {
  if (doc.nodes.some((n) => n.id === id)) return 'node';
  if (doc.groups.some((g) => g.id === id)) return 'group';
  if (doc.edges.some((e) => e.id === id)) return 'edge';
  return null;
}

function labelOf(doc: Doc, id: string): string {
  const item = findItem(doc, id);
  return item?.label ?? id;
}

async function main(): Promise<void> {
  const root = document.getElementById('dg')!;
  const tabsEl = h('div', { className: 'dg-tabs' });
  const toolbarEl = h('div', { className: 'dg-toolbar' });
  const stageEl = h('div', { className: 'dg-stage' });
  const canvasWrap = h('div', { className: 'dg-canvas' });
  const statusEl = h('div', { className: 'dg-status-bar' });
  const drawerEl = h('aside', { className: 'dg-drawer', hidden: true });
  const tipEl = h('div', { className: 'dg-tip', hidden: true });

  canvasWrap.append(statusEl);
  stageEl.append(canvasWrap, drawerEl);
  root.replaceChildren(tabsEl, toolbarEl, stageEl, tipEl);

  const host: HostBridge = await createHostBridge();
  root.classList.toggle('dg-inline', host.isInline);

  const state: WidgetState = {
    payload: null,
    previewDoc: null,
    previewChanges: [],
    selection: [],
    drawer: 'closed',
    pendingOps: [],
    hoverDecision: null,
    focusPin: null,
    focusHover: null,
    showDiff: true,
    zoomPct: 100,
    contextSynced: false,
    status: { text: 'Waiting for diagram…', kind: '' },
    decide: null,
    recall: null,
  };

  let zoomPctBtn: HTMLButtonElement | null = null;
  let canvas: DiagramCanvas | null = null;
  let loadSeq = 0;

  function setStatus(text: string, kind: '' | 'ok' | 'error' = ''): void {
    state.status = { text, kind };
    statusEl.className = `dg-status-bar${kind ? ` ${kind}` : ''}`;
    statusEl.textContent = text;
    statusEl.hidden = !text;
  }

  async function persistDraft(): Promise<void> {
    const p = state.payload;
    if (!p?.doc || !host.capabilities.serverTools) return;
    const draft: DraftState = {
      id: p.doc.id,
      version: p.doc.version,
      pendingOps: state.pendingOps,
      ...(state.decide
        ? {
            decisionPicks: state.decide.items.map(({ picks, other, skip }) => ({ picks, other, skip })),
            decisionNote: state.decide.note,
          }
        : {}),
      ...(state.recall
        ? {
            recall: {
              targets: state.recall.targets,
              answers: state.recall.answers,
              revealed: [...state.recall.revealed],
            },
          }
        : {}),
    };
    try {
      await host.callTool('dg_app_draft_save', { draft, workspace: p.workspaceRoot });
    } catch {
      // Best-effort eager persistence.
    }
  }

  async function syncSelection(): Promise<void> {
    const doc = state.previewDoc ?? state.payload?.doc;
    if (!doc) return;
    const ctxText = formatSelectionContext(doc, state.selection);
    await host.syncModelContext(ctxText);
    state.contextSynced = Boolean(ctxText && host.capabilities.modelContext);
    renderToolbar();
  }

  async function openSource(node: Node): Promise<void> {
    const p = state.payload;
    if (!p || !node.src) return;
    const resolved = resolveSourceUri(p.workspaceRoot, node.src);
    if (!resolved) {
      setStatus(`Cannot resolve source path "${node.src}".`, 'error');
      return;
    }
    const ok = await host.openFileInAuxPane(resolved.uri);
    if (ok) {
      setStatus(`Opened ${resolved.path}${resolved.line ? `:${resolved.line}` : ''}`, 'ok');
    } else {
      setStatus(`Source: ${node.src}`, '');
    }
  }

  async function switchDiagram(id: string): Promise<void> {
    const p = state.payload;
    if (!p || !id || !host.capabilities.serverTools) return;
    const seq = ++loadSeq;
    setStatus(`Switching to ${id}…`);
    try {
      const next = await host.callTool<DiagramPayload>('dg_app_load', {
        id,
        workspace: p.workspaceRoot,
      });
      if (seq !== loadSeq) return;
      loadPayload(next);
    } catch (err) {
      if (seq !== loadSeq) return;
      setStatus(err instanceof Error ? err.message : String(err), 'error');
    }
  }

  async function refreshPreview(): Promise<void> {
    const p = state.payload;
    if (!p?.doc) return;
    if (!host.capabilities.serverTools) {
      state.previewDoc = p.doc;
      state.previewChanges = [];
      renderAll();
      return;
    }
    try {
      if (state.decide && !state.decide.sent) {
        const answers = decideAnswers(state.decide.items);
        const prev = await host.callTool<PreviewPayload>('dg_app_preview', {
          id: p.doc.id,
          version: p.doc.version,
          answers,
          note: state.decide.note,
          workspace: p.workspaceRoot,
        });
        state.previewDoc = prev.doc;
        state.previewChanges = prev.changes;
        if (prev.tags) state.decide.tags = prev.tags;
      } else if (state.pendingOps.length > 0) {
        const prev = await host.callTool<PreviewPayload>('dg_app_preview', {
          id: p.doc.id,
          version: p.doc.version,
          ops: state.pendingOps,
          workspace: p.workspaceRoot,
        });
        state.previewDoc = prev.doc;
        state.previewChanges = prev.changes;
      } else {
        state.previewDoc = p.doc;
        state.previewChanges = [];
      }
      renderAll();
    } catch (err) {
      setStatus(err instanceof Error ? err.message : String(err), 'error');
    }
  }

  async function queueOp(op: Op): Promise<void> {
    const p = state.payload;
    if (!p?.doc || !host.capabilities.serverTools) return;
    const candidate = [...state.pendingOps, op];
    try {
      const prev = await host.callTool<PreviewPayload>('dg_app_preview', {
        id: p.doc.id,
        version: p.doc.version,
        ops: candidate,
        workspace: p.workspaceRoot,
      });
      state.pendingOps = candidate;
      state.previewDoc = prev.doc;
      state.previewChanges = prev.changes;
      state.selection = state.selection.filter((id) => itemKindOf(prev.doc, id) !== null);
      setStatus(`Queued: ${describeOp(op)}`);
      renderAll();
      void persistDraft();
    } catch (err) {
      setStatus(err instanceof Error ? err.message : String(err), 'error');
    }
  }

  async function applyDirect(): Promise<void> {
    const p = state.payload;
    if (!p?.doc || state.pendingOps.length === 0) return;
    setStatus('Applying edits & re-laying out…');
    try {
      const applied = await host.callTool<ApplyAppPayload>('dg_app_apply', {
        id: p.doc.id,
        expect: p.doc.version,
        ops: state.pendingOps,
        workspace: p.workspaceRoot,
      });
      loadPayload(applied);
      await host.syncModelContext(
        `Applied manual edits to ${applied.id}@${applied.version}: ${applied.wireMessage}`,
      );
      setStatus(`Applied -> ${applied.id}@${applied.version} (synced to chat)`, 'ok');
    } catch (err) {
      setStatus(err instanceof Error ? err.message : String(err), 'error');
    }
  }

  async function sendDecisions(): Promise<void> {
    const p = state.payload;
    const d = state.decide;
    if (!p?.doc || !d || d.sent) return;
    const answers = decideAnswers(d.items);
    if (answers.length === 0 && !d.note.trim()) {
      setStatus('Pick at least one option or write a note.', 'error');
      return;
    }
    setStatus('Applying picks & notifying agent…');
    try {
      const applied = await host.callTool<ApplyAppPayload>('dg_app_decide', {
        id: p.doc.id,
        expect: p.doc.version,
        answers,
        note: d.note,
        workspace: p.workspaceRoot,
      });
      const wireMsg = applied.wireMessage;
      const sendRes = await host.sendMessage(wireMsg);
      loadPayload(applied);
      state.drawer = 'closed';
      renderDrawer();
      if (sendRes.ok) {
        setStatus(`Decisions applied -> ${applied.id}@${applied.version}`, 'ok');
      } else {
        setStatus(`Applied locally; copy: ${wireMsg}`, 'error');
      }
    } catch (err) {
      setStatus(err instanceof Error ? err.message : String(err), 'error');
    }
  }

  async function triggerQuiz(): Promise<void> {
    const doc = state.payload?.doc;
    if (!doc) return;
    const msg = `dg quiz ${doc.id}@${doc.version} [${state.selection.join(',')}]`;
    const res = await host.sendMessage(msg);
    setStatus(res.ok ? `Quiz requested for ${doc.id}@${doc.version}` : (res.error ?? 'Failed'), res.ok ? 'ok' : 'error');
  }

  function showTooltip(ev: PointerEvent, itemId: string | null, badgeNum: number | null): void {
    const doc = state.previewDoc ?? state.payload?.doc;
    const styles = state.payload?.styles;
    if (!doc || !styles || (itemId === null && badgeNum === null)) {
      tipEl.hidden = true;
      return;
    }
    const rows: Array<[string, string]> = [];
    if (badgeNum !== null) {
      const dec = state.payload?.doc?.decisions?.[badgeNum - 1];
      if (!dec) {
        tipEl.hidden = true;
        return;
      }
      rows.push([`Decision ${badgeNum}`, dec.question]);
    } else if (itemId) {
      const item = findItem(doc, itemId);
      const kind = itemKindOf(doc, itemId);
      if (!item || !kind) {
        tipEl.hidden = true;
        return;
      }
      if (kind === 'edge') {
        const e = doc.edges.find((x) => x.id === itemId)!;
        rows.push(['', `${labelOf(doc, e.from)} -> ${labelOf(doc, e.to)}`]);
        if (e.label) rows.push(['label', e.label]);
        if (e.kind) rows.push(['kind', e.kind]);
      } else if (kind === 'node') {
        const n = doc.nodes.find((x) => x.id === itemId)!;
        rows.push(['', n.label]);
        const kn = nodeKind(n, new Set(styles.kinds.map((k) => k.name)), styles.resolved.auto, 'process');
        rows.push(['kind', kn]);
        if (n.note) rows.push(['note', n.note]);
        if (n.src) rows.push(['src (dbl-click to open)', n.src]);
        const tests = state.payload?.coverage?.coveredNodes[n.id];
        if (tests && tests.length > 0) rows.push(['tests', tests.join(', ')]);
        else if (state.payload?.coverage?.uncoveredNodeIds.includes(n.id)) rows.push(['tests', 'untested']);
      } else {
        rows.push(['group', item.label ?? itemId]);
      }
      rows.push(['id', itemId]);
    }
    tipEl.replaceChildren(
      ...rows.map(([k, v]) => {
        const row = h('div');
        if (k) row.append(h('span', { className: 'k', textContent: `${k}: ` }));
        row.append(k.startsWith('src') || k === 'id' ? h('code', { textContent: v }) : v);
        return row;
      }),
    );
    tipEl.hidden = false;
    const below = ev.clientY + 14;
    const fits = below + tipEl.offsetHeight <= window.innerHeight - 6;
    tipEl.style.top = `${Math.max(4, fits ? below : ev.clientY - 10 - tipEl.offsetHeight)}px`;
    tipEl.style.left = `${Math.max(4, Math.min(ev.clientX + 14, window.innerWidth - tipEl.offsetWidth - 6))}px`;
  }

  canvas = new DiagramCanvas(canvasWrap, {
    onSelect(ids) {
      state.selection = ids;
      if (!host.isInline && state.drawer !== 'edit' && state.drawer !== 'recall') {
        if (ids.length > 0) state.drawer = 'inspect';
        else if (state.drawer === 'inspect') state.drawer = 'closed';
      }
      renderCanvas();
      renderDrawer();
      void syncSelection();
    },
    onDoubleClickNode(node) {
      if (node.src) void openSource(node);
    },
    onBadgeClick(n) {
      if (!state.decide) return;
      const item = state.decide.items[n - 1];
      if (item) item.open = true;
      state.drawer = 'decisions';
      renderToolbar();
      renderDrawer();
    },
    onBadgeHover(n) {
      if (state.hoverDecision === n) return;
      state.hoverDecision = n;
      renderCanvas();
    },
    onRecallClick(id) {
      if (!state.recall) return;
      state.recall.focus = id;
      renderCanvas();
      renderDrawer();
    },
    onHoverItem: showTooltip,
    onZoomChange(scale) {
      state.zoomPct = Math.round(scale * 100);
      if (zoomPctBtn) zoomPctBtn.textContent = `${state.zoomPct}%`;
    },
  });

  function loadPayload(payload: DiagramPayload): void {
    const prevId = state.payload?.id;
    state.payload = payload;
    state.previewDoc = payload.doc ?? null;
    state.previewChanges = [];
    state.selection = [];
    state.hoverDecision = null;
    state.focusPin = null;
    state.focusHover = null;
    state.showDiff = Boolean(payload.diff && payload.diff.changes.length > 0);
    state.pendingOps = payload.draft?.pendingOps ?? [];

    const doc = payload.doc;
    if (doc?.decisions && doc.decisions.length > 0) {
      const savedPicks = payload.draft?.decisionPicks;
      state.decide = {
        items: doc.decisions.map((d, idx) => {
          const restored = savedPicks?.[idx];
          return {
            picks: restored ? restored.picks : d.options.flatMap((o, k) => (o.recommended ? [k] : [])),
            other: restored ? restored.other : null,
            skip: restored ? restored.skip : false,
            open: true,
            why: [],
          };
        }),
        tags: [],
        note: payload.draft?.decisionNote ?? '',
        sent: null,
      };
      state.drawer = 'decisions';
    } else {
      state.decide = null;
      if (prevId !== payload.id || state.drawer === 'decisions') {
        state.drawer = state.pendingOps.length > 0 ? 'edit' : 'closed';
      }
    }

    if (payload.draft?.recall) {
      state.recall = {
        targets: payload.draft.recall.targets,
        answers: payload.draft.recall.answers,
        focus: payload.draft.recall.targets[0] ?? null,
        revealed: new Set(payload.draft.recall.revealed),
      };
      state.drawer = 'recall';
    } else {
      state.recall = null;
    }

    const bare = Boolean(doc && doc.nodes.length + doc.groups.length === 0);
    root.classList.toggle('dg-bare', bare);

    if (doc) {
      setStatus(
        payload.draft
          ? `Restored draft for ${doc.id}@${doc.version}`
          : `${doc.title} (${doc.nodes.length} nodes · drag or scroll to pan)`,
      );
      renderAll();
      if (state.pendingOps.length > 0 || state.decide) {
        void refreshPreview();
      }
    } else {
      setStatus('');
      renderAll();
    }
  }

  function renderTabs(): void {
    const p = state.payload;
    const diagrams = p?.diagrams ?? [];
    if (host.isInline || diagrams.length === 0) {
      tabsEl.hidden = true;
      tabsEl.replaceChildren();
      return;
    }
    tabsEl.hidden = false;
    const tabs = diagrams.map((d) => {
      const active = d.id === p?.id;
      const tabBtn = btn('', () => {
        if (!active) void switchDiagram(d.id);
      }, { className: `dg-tab${active ? ' active' : ''}`, title: `${d.title} (${d.id}@${d.version})` });
      if (d.role === 'tests') {
        tabBtn.append(h('span', { className: 'dg-tab-role', textContent: 'Tests' }));
      }
      tabBtn.append(
        h('span', { textContent: d.role === 'tests' && d.for ? d.title.replace(/\s*tests?$/i, '') || d.title : d.title }),
        h('span', { className: 'dg-tab-ver', textContent: `@${d.version}` }),
      );
      if (d.openDecisions > 0) {
        tabBtn.append(h('span', { className: 'dg-tab-dec', textContent: String(d.openDecisions) }));
      }
      return tabBtn;
    });
    tabsEl.replaceChildren(...tabs);
  }

  function renderToolbar(): void {
    const p = state.payload;
    const doc = state.previewDoc ?? p?.doc;
    const styles = p?.styles;
    if (!p || !doc || !styles) {
      toolbarEl.replaceChildren(h('span', { className: 'dg-label', textContent: 'Diagram Studio' }));
      return;
    }

    const left: HTMLElement[] = [];

    // Inline mode shows title since tab bar is hidden.
    if (host.isInline) {
      left.push(
        h('strong', { textContent: doc.title }),
        h('span', { className: 'dg-tab-ver', textContent: `@${doc.version}` }),
      );
    }

    // Legend chips inline inside toolbar so zero extra vertical row is wasted.
    const legendStrip = h('div', { className: 'dg-legend' });
    const known = new Set(styles.kinds.map((k) => k.name));
    const nodeKindOf = (id: string) => {
      const n = doc.nodes.find((x) => x.id === id);
      return n ? nodeKind(n, known, styles.resolved.auto, 'process') : 'process';
    };
    const nodeCounts = new Map<string, number>();
    for (const n of doc.nodes) {
      const k = nodeKindOf(n.id);
      nodeCounts.set(k, (nodeCounts.get(k) ?? 0) + 1);
    }
    const makeKey = (key: string, swatch: HTMLElement, label: string, count: number, color?: string) => {
      const b = btn(
        '',
        () => {
          state.focusPin = state.focusPin === key ? null : key;
          renderToolbar();
          renderCanvas();
        },
        { className: `dg-key${state.focusPin === key ? ' on' : ''}` },
      );
      if (color) b.style.setProperty('--c', color);
      b.addEventListener('mouseenter', () => {
        state.focusHover = key;
        renderCanvas();
      });
      b.addEventListener('mouseleave', () => {
        state.focusHover = null;
        renderCanvas();
      });
      b.append(swatch, label, h('span', { className: 'n', textContent: String(count) }));
      return b;
    };
    for (const ks of styles.kinds) {
      const count = nodeCounts.get(ks.name) ?? 0;
      if (!count) continue;
      legendStrip.append(makeKey(`node:${ks.name}`, h('span', { className: 'sw' }), ks.label ?? ks.name, count, ks.color));
    }
    const untestedIds = p.coverage
      ? p.coverage.uncoveredNodeIds
      : untested(
          doc,
          nodeKindOf,
          new Set(styles.kinds.filter((k) => k.needs_tests).map((k) => k.name)),
          new Set(styles.edges.filter((e) => e.covers).map((e) => e.name)),
        );
    if (untestedIds.length > 0) {
      legendStrip.append(makeKey('untested', h('span', { className: 'sw-untested', textContent: '!' }), 'untested', untestedIds.length));
    }
    left.push(legendStrip);

    // Quick link to paired Tests tab (or back to Architecture tab).
    if (!host.isInline && p.coverage?.pairedTestDiagramId) {
      const testId = p.coverage.pairedTestDiagramId;
      left.push(
        btn('Tests ->', () => void switchDiagram(testId), {
          className: 'dg-pill tests-link',
          title: `Open paired test diagram (${testId})`,
        }),
      );
    } else if (!host.isInline && doc.role === 'tests' && doc.for) {
      const archId = doc.for;
      left.push(
        btn('<- Architecture', () => void switchDiagram(archId), {
          className: 'dg-pill diff',
          title: `Back to ${archId}`,
        }),
      );
    }

    if (p.diff && p.diff.changes.length > 0) {
      const added = p.diff.changes.filter((c) => c.kind === 'added').length;
      const mod = p.diff.changes.filter((c) => c.kind === 'modified').length;
      const rem = p.diff.changes.filter((c) => c.kind === 'removed').length;
      const parts = [added ? `+${added}` : '', mod ? `~${mod}` : '', rem ? `-${rem}` : ''].filter(Boolean);
      left.push(
        btn(
          `v${p.diff.fromVersion}->v${p.diff.toVersion} ${parts.join(' ')}`,
          () => {
            state.showDiff = !state.showDiff;
            renderToolbar();
            renderCanvas();
          },
          { className: `dg-pill diff${state.showDiff ? ' on' : ''}`, title: 'Toggle version diff highlight' },
        ),
      );
    }

    if (state.contextSynced) {
      left.push(h('span', { className: 'dg-pill synced', textContent: 'Synced to chat' }));
    }

    zoomPctBtn = btn(`${state.zoomPct}%`, () => canvas?.resetZoom(), {
      className: 'dg-zoom-pct',
      title: 'Reset to crisp 100% scale',
    });

    const rightControls = h('div', { className: 'dg-row' }, [
      h('span', { className: 'dg-zoom-group' }, [
        btn('−', () => canvas?.zoom(0.85), { title: 'Zoom out' }),
        zoomPctBtn,
        btn('+', () => canvas?.zoom(1.18), { title: 'Zoom in' }),
        btn('Fit', () => canvas?.fit(), { title: 'Fit whole diagram in pane' }),
      ]),
      ...(!host.isInline
        ? [
            ...(state.decide
              ? [
                  btn(
                    `Decisions (${doc.decisions?.length ?? 0})`,
                    () => {
                      state.drawer = state.drawer === 'decisions' ? 'closed' : 'decisions';
                      renderToolbar();
                      renderDrawer();
                    },
                    { className: state.drawer === 'decisions' ? 'primary on' : 'primary' },
                  ),
                ]
              : []),
            btn(
              'Edit',
              () => {
                state.drawer = state.drawer === 'edit' ? 'closed' : 'edit';
                renderToolbar();
                renderDrawer();
              },
              {
                className: state.drawer === 'edit' ? 'on' : '',
                disabled: Boolean(state.decide) || !host.capabilities.serverTools,
                title: state.decide ? 'Answer decisions first' : 'Edit diagram directly',
              },
            ),
            btn(
              'Recall',
              () => {
                if (state.recall) {
                  state.recall = null;
                  if (state.drawer === 'recall') state.drawer = 'closed';
                } else {
                  const picked = state.selection.filter((id) => itemKindOf(doc, id) === 'node');
                  const targets = picked.length > 0 ? picked : doc.nodes.map((n) => n.id);
                  state.recall = { targets, answers: {}, focus: targets[0] ?? null, revealed: new Set() };
                  state.drawer = 'recall';
                }
                renderAll();
                void persistDraft();
              },
              { className: state.recall ? 'on' : '' },
            ),
          ]
        : []),
    ]);

    toolbarEl.replaceChildren(...left, h('span', { className: 'dg-spacer' }), rightControls);
  }

  function renderCanvas(): void {
    const p = state.payload;
    if (!p?.doc || !p.layout || !p.styles || !canvas) {
      if (!p?.doc) {
        const empty = canvasWrap.querySelector('.dg-empty') ?? h('div', { className: 'dg-empty' });
        empty.textContent = 'No diagrams in .dg/ yet. Ask Antigravity to diagram this repository.';
        if (!empty.isConnected) canvasWrap.append(empty);
      }
      return;
    }
    canvasWrap.querySelector('.dg-empty')?.remove();
    canvas.render(
      {
        base: p.doc,
        previewDoc: state.previewDoc ?? p.doc,
        previewChanges: state.previewChanges,
        layout: p.layout,
        styles: p.styles,
        coverage: p.coverage,
        selection: state.selection,
        hoverDecision: state.hoverDecision,
        focusKey: state.focusHover ?? state.focusPin,
        showDiff: state.showDiff,
        diff: p.diff,
        recall: state.recall,
      },
      host.isInline,
    );
  }

  function renderDecisionsDrawer(doc: Doc): HTMLElement[] {
    const d = state.decide;
    const decisions = doc.decisions ?? [];
    if (!d || decisions.length === 0) return [];
    const cards = decisions.map((dec, i) => {
      const n = i + 1;
      const it = d.items[i]!;
      const head = btn(
        '',
        () => {
          it.open = !it.open;
          renderDrawer();
        },
        { className: 'dg-dec-q' },
      );
      head.append(
        h('span', { className: 'dg-num', textContent: String(n) }),
        h('strong', { textContent: dec.question }),
        h('span', { className: 'dg-spacer' }),
        h('span', { className: 'dg-label', textContent: it.open ? '▾' : '▸' }),
      );
      const kids: HTMLElement[] = [head];
      if (it.open) {
        const opts: HTMLElement[] = [];
        const inputType = dec.multi ? 'checkbox' : 'radio';
        const makeInput = (k: number | 'other' | 'skip', checked: boolean) => {
          const inp = h('input', { type: inputType, name: `dg-dec-${n}`, checked });
          inp.addEventListener('change', () => {
            Object.assign(it, togglePick(it, Boolean(dec.multi), k));
            void refreshPreview();
            void persistDraft();
          });
          return inp;
        };
        dec.options.forEach((opt, k) => {
          const tag = d.tags[i]?.[k] ?? (opt.ops ? 'edits diagram' : '');
          const whyOpen = it.why.includes(k);
          opts.push(
            h('label', { className: 'dg-opt' }, [
              makeInput(k, it.picks.includes(k)),
              h('span', { className: 'dg-label', textContent: String.fromCharCode(97 + k) }),
              h('span', { textContent: opt.label }),
              ...(opt.recommended ? [h('span', { className: 'dg-rec', textContent: '★' })] : []),
              ...(tag ? [h('span', { className: 'dg-tag', textContent: tag })] : []),
              ...(opt.why || opt.cost
                ? [
                    btn(whyOpen ? 'less' : 'why', (ev) => {
                      ev.preventDefault();
                      it.why = whyOpen ? it.why.filter((x) => x !== k) : [...it.why, k];
                      renderDrawer();
                    }, { className: 'dg-why-btn' }),
                  ]
                : []),
            ]),
          );
          if (opt.detail) opts.push(h('div', { className: 'dg-why', textContent: opt.detail }));
          if (whyOpen && (opt.why || opt.cost)) {
            opts.push(
              h('div', { className: 'dg-why' }, [
                ...(opt.why ? [h('div', { textContent: `why: ${opt.why}` })] : []),
                ...(opt.cost ? [h('div', { textContent: `cost: ${opt.cost}` })] : []),
              ]),
            );
          }
        });
        const otherBox = makeInput('other', it.other !== null);
        const otherInput = h('input', {
          type: 'text',
          value: it.other ?? '',
          placeholder: 'Other answer',
          onfocus: () => {
            if (it.other === null) {
              otherBox.checked = true;
              Object.assign(it, togglePick(it, Boolean(dec.multi), 'other'));
            }
          },
          oninput: () => {
            it.other = otherInput.value;
            void persistDraft();
          },
        });
        opts.push(h('label', { className: 'dg-opt' }, [otherBox, h('span', { textContent: 'Other' }), otherInput]));
        if (!dec.multi) {
          opts.push(h('label', { className: 'dg-opt' }, [makeInput('skip', it.skip), h('span', { textContent: 'Skip' })]));
        }
        kids.push(h('div', { className: 'dg-opts' }, opts));
      }
      const card = h('section', { className: `dg-dec${state.hoverDecision === n ? ' hot' : ''}` }, kids);
      card.addEventListener('mouseenter', () => {
        state.hoverDecision = n;
        canvas?.panToIds(dec.anchors ?? []);
        renderCanvas();
      });
      card.addEventListener('mouseleave', () => {
        state.hoverDecision = null;
        renderCanvas();
      });
      return card;
    });

    const noteArea = h('textarea', {
      className: 'dg-note',
      value: d.note,
      placeholder: 'Optional note with your answers (Ctrl+Enter sends)',
      oninput: () => {
        d.note = noteArea.value;
        void persistDraft();
      },
      onkeydown: (ev: KeyboardEvent) => {
        if (ev.key === 'Enter' && (ev.ctrlKey || ev.metaKey)) {
          ev.preventDefault();
          void sendDecisions();
        }
      },
    });

    return [
      ...cards,
      noteArea,
      btn('Apply & Send answers', () => void sendDecisions(), {
        className: 'primary',
        disabled: !host.capabilities.serverTools && !host.capabilities.message,
      }),
    ];
  }

  function renderDrawer(): void {
    const p = state.payload;
    const doc = state.previewDoc ?? p?.doc;
    if (!p || !doc) {
      drawerEl.hidden = true;
      return;
    }

    const bare = doc.nodes.length + doc.groups.length === 0;
    if (host.isInline && !bare) {
      drawerEl.hidden = true;
      return;
    }

    const mode: DrawerMode = bare && state.decide ? 'decisions' : state.drawer;
    if (mode === 'closed') {
      drawerEl.hidden = true;
      return;
    }

    drawerEl.hidden = false;
    const titleMap: Record<Exclude<DrawerMode, 'closed'>, string> = {
      inspect: `Inspector (${state.selection.length})`,
      edit: 'Edit Diagram',
      decisions: `Decisions (${doc.decisions?.length ?? 0})`,
      recall: 'Recall',
    };

    const head = h('div', { className: 'dg-drawer-head' }, [
      h('span', { textContent: titleMap[mode] }),
      h('span', { className: 'dg-spacer' }),
      ...(!bare
        ? [
            btn('×', () => {
              state.drawer = 'closed';
              renderToolbar();
              renderDrawer();
            }, { title: 'Close drawer' }),
          ]
        : []),
    ]);

    const body = h('div', { className: 'dg-drawer-body' });

    if (mode === 'decisions') {
      body.append(...renderDecisionsDrawer(doc));
    } else if (mode === 'inspect') {
      for (const id of state.selection) {
        const node = doc.nodes.find((n) => n.id === id);
        if (node) {
          const card = h('div', { className: 'dg-card' }, [
            h('div', { className: 'dg-row' }, [
              h('strong', { textContent: node.label }),
              h('span', { className: 'dg-tab-ver', textContent: node.id }),
            ]),
          ]);
          if (node.note) card.append(h('div', { className: 'dg-label', textContent: node.note }));
          if (node.src) {
            card.append(
              btn(`Open ${node.src}`, () => void openSource(node), {
                className: 'dg-src-btn',
                title: 'Open file in Antigravity side pane',
              }),
            );
          }
          const coveredBy = p.coverage?.coveredNodes[node.id];
          if (coveredBy && coveredBy.length > 0) {
            const covRow = h('div', { className: 'dg-row' }, [
              h('span', { className: 'dg-label', textContent: `Tests: ${coveredBy.join(', ')}` }),
            ]);
            if (p.coverage?.pairedTestDiagramId) {
              const tid = p.coverage.pairedTestDiagramId;
              covRow.append(btn('View Tests ->', () => void switchDiagram(tid), { className: 'dg-pill tests-link' }));
            }
            card.append(covRow);
          } else if (p.coverage?.uncoveredNodeIds.includes(node.id)) {
            card.append(h('div', { className: 'dg-label', textContent: 'Coverage: no linked tests yet' }));
          }
          const inc = doc.edges.filter((e) => e.from === node.id || e.to === node.id);
          if (inc.length > 0) {
            for (const e of inc) {
              const dir = e.from === node.id ? `-> ${labelOf(doc, e.to)}` : `<- ${labelOf(doc, e.from)}`;
              card.append(h('div', { className: 'dg-label', textContent: `${dir}${e.label ? ` (${e.label})` : ''}` }));
            }
          }
          body.append(card);
        } else {
          const item = findItem(doc, id);
          if (item) {
            body.append(
              h('div', { className: 'dg-card' }, [
                h('strong', { textContent: item.label ?? id }),
                h('span', { className: 'dg-tab-ver', textContent: `${itemKindOf(doc, id)} · ${id}` }),
              ]),
            );
          }
        }
      }
      body.append(
        h('div', {
          className: 'dg-label',
          textContent: host.capabilities.modelContext
            ? 'Selection is synced to Antigravity chat - ask questions or request edits directly in the chat box.'
            : 'Click items to inspect.',
        }),
        h('div', { className: 'dg-row' }, [
          ...(host.capabilities.message ? [btn('Quiz me on selection', () => void triggerQuiz())] : []),
          btn('Clear selection', () => {
            state.selection = [];
            state.drawer = 'closed';
            renderAll();
            void syncSelection();
          }),
        ]),
      );
    } else if (mode === 'edit') {
      const sel = state.selection;
      const taken = new Set([...doc.groups, ...doc.nodes, ...doc.edges].map((x) => x.id));
      const editCard = h('div', { className: 'dg-card' });

      if (sel.length === 1) {
        const id = sel[0]!;
        const cur = findItem(doc, id);
        const renameIn = h('input', { className: 'grow', value: cur?.label ?? '', placeholder: 'New label' });
        editCard.append(
          h('div', { className: 'dg-row' }, [
            renameIn,
            btn('Rename', () => void queueOp({ op: 'rename', id, label: renameIn.value })),
          ]),
        );
        if (itemKindOf(doc, id) === 'node') {
          const curNode = doc.nodes.find((n) => n.id === id)!;
          const noteIn = h('input', { className: 'grow', value: curNode.note ?? '', placeholder: 'Note (empty clears)' });
          editCard.append(
            h('div', { className: 'dg-row' }, [
              noteIn,
              btn('Note', () => void queueOp({ op: 'note', id, text: noteIn.value })),
            ]),
          );
        }
      }
      if (sel.length === 2 && sel.every((id) => itemKindOf(doc, id) === 'node')) {
        const [from, to] = sel as [string, string];
        const edgeLbl = h('input', { className: 'grow', placeholder: 'Edge label (optional)' });
        editCard.append(
          h('div', { className: 'dg-row' }, [
            edgeLbl,
            btn(`Link ${from}->${to}`, () => void queueOp({ op: 'link', from, to, label: edgeLbl.value.trim() || null })),
          ]),
        );
      }
      if (sel.length > 0) {
        editCard.append(
          btn(`Delete ${sel.length} selected`, () => {
            for (const id of [...sel]) {
              const k = itemKindOf(doc, id);
              if (k === 'edge') void queueOp({ op: 'unlink', edge: id });
              else if (k) void queueOp({ op: 'del', id });
            }
          }),
        );
      }

      const addLabel = h('input', { className: 'grow', placeholder: 'New node label' });
      const groupSel = h('select', {}, [
        h('option', { value: '', textContent: 'top level' }),
        ...doc.groups.map((g) => h('option', { value: g.id, textContent: g.label })),
      ]);
      editCard.append(
        h('div', { className: 'dg-row' }, [
          addLabel,
          groupSel,
          btn('Add node', () => {
            const label = addLabel.value.trim();
            if (!label) return;
            void queueOp({ op: 'add', id: suggestId(label, taken), label, group: groupSel.value || null });
            addLabel.value = '';
          }),
        ]),
      );
      body.append(editCard);

      if (state.pendingOps.length > 0) {
        body.append(
          h('div', { className: 'dg-pending' }, [
            h('div', { className: 'dg-row' }, [
              h('strong', { textContent: `${state.pendingOps.length} queued` }),
              h('span', { className: 'dg-spacer' }),
              btn('Undo', () => {
                state.pendingOps = state.pendingOps.slice(0, -1);
                void refreshPreview();
                void persistDraft();
              }),
              btn('Discard', () => {
                state.pendingOps = [];
                void refreshPreview();
                void host.callTool('dg_app_draft_clear', { id: doc.id, version: doc.version, workspace: p.workspaceRoot }).catch(() => {});
              }),
            ]),
            h('ol', {}, state.pendingOps.map((op) => h('li', { textContent: describeOp(op) }))),
            btn('Apply & Relayout', () => void applyDirect(), { className: 'primary' }),
          ]),
        );
      }
    } else if (mode === 'recall' && state.recall) {
      const rc = state.recall;
      const graded = Object.values(rc.answers);
      const right = graded.filter((a) => a.grade === 'correct').length;
      const close = graded.filter((a) => a.grade === 'close').length;
      const rcCard = h('div', { className: 'dg-card' }, [
        h('div', { className: 'dg-row' }, [
          h('span', { className: 'dg-label', textContent: `${right} right${close ? `, ${close} close` : ''} / ${rc.targets.length}` }),
          h('span', { className: 'dg-spacer' }),
          btn('Reveal all', () => {
            rc.targets.forEach((t) => rc.revealed.add(t));
            renderAll();
            void persistDraft();
          }),
        ]),
      ]);
      if (rc.focus && !rc.revealed.has(rc.focus)) {
        const targetId = rc.focus;
        const ansInput = h('input', {
          className: 'grow',
          value: rc.answers[targetId]?.given ?? '',
          placeholder: `Label for ${targetId}…`,
          onkeydown: (ev: KeyboardEvent) => {
            if (ev.key === 'Enter') check();
          },
        });
        const check = () => {
          const grade = checkAnswer(labelOf(doc, targetId), ansInput.value);
          rc.answers[targetId] = { given: ansInput.value, grade };
          if (grade !== 'wrong') {
            const next = rc.targets.find((t) => !rc.answers[t] || rc.answers[t]!.grade === 'wrong');
            rc.focus = next ?? targetId;
          }
          renderAll();
          void persistDraft();
        };
        rcCard.append(
          h('div', { className: 'dg-row' }, [
            ansInput,
            btn('Check', check, { className: 'primary' }),
            btn('Reveal', () => {
              rc.revealed.add(targetId);
              renderAll();
              void persistDraft();
            }),
          ]),
        );
      }
      body.append(rcCard);
    }

    drawerEl.replaceChildren(head, body);
  }

  function renderAll(): void {
    renderTabs();
    renderToolbar();
    renderCanvas();
    renderDrawer();
  }

  window.addEventListener('keydown', (ev) => {
    if (ev.target instanceof HTMLInputElement || ev.target instanceof HTMLTextAreaElement || ev.target instanceof HTMLSelectElement) {
      return;
    }
    if (ev.key === 'Escape') {
      state.selection = [];
      if (state.drawer !== 'decisions') state.drawer = 'closed';
      renderAll();
      void syncSelection();
    } else if (ev.key === '0') {
      canvas?.resetZoom();
    } else if (ev.key === 'f' || ev.key === 'F') {
      canvas?.fit();
    } else if (ev.key === '=' || ev.key === '+') {
      canvas?.zoom(1.18);
    } else if (ev.key === '-') {
      canvas?.zoom(0.85);
    }
  });

  host.onLoading(() => setStatus('Loading diagram…'));
  host.onPayload((p) => {
    loadSeq++;
    loadPayload(p);
  });
  host.onThemeChange(() => renderCanvas());
  host.onSurfaceChange((inline) => {
    root.classList.toggle('dg-inline', inline);
    renderAll();
  });
}

void main();
