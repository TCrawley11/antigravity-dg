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

interface WidgetState {
  payload: DiagramPayload | null;
  previewDoc: Doc | null;
  previewChanges: Change[];
  selection: string[];
  editing: boolean;
  pendingOps: Op[];
  hoverDecision: number | null;
  focusPin: string | null;
  focusHover: string | null;
  showDiff: boolean;
  text: string;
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

function buildRequestMessage(doc: Doc, verb: 'ask' | 'change' | 'quiz', selection: string[], text: string): string {
  const sel = `[${selection.join(',')}]`;
  const trimmed = text.trim();
  return trimmed ? `dg ${verb} ${doc.id}@${doc.version} ${sel} ${trimmed}` : `dg ${verb} ${doc.id}@${doc.version} ${sel}`;
}

async function main(): Promise<void> {
  const root = document.getElementById('dg')!;
  const headEl = h('div', { className: 'dg-head' });
  const workspaceEl = h('div', { className: 'dg-workspace' });
  const canvasWrap = h('div', { className: 'dg-canvas' });
  const legendEl = h('div', { className: 'dg-legend' });
  const panelEl = h('div', { className: 'dg-panel' });
  const statusEl = h('div', { className: 'dg-status' });
  const tipEl = h('div', { className: 'dg-tip', hidden: true });
  workspaceEl.append(canvasWrap, legendEl, panelEl);
  root.replaceChildren(headEl, workspaceEl, statusEl, tipEl);

  const host: HostBridge = await createHostBridge();
  root.classList.toggle('dg-inline', host.isInline);

  const state: WidgetState = {
    payload: null,
    previewDoc: null,
    previewChanges: [],
    selection: [],
    editing: false,
    pendingOps: [],
    hoverDecision: null,
    focusPin: null,
    focusHover: null,
    showDiff: true,
    text: '',
    contextSynced: false,
    status: { text: 'Waiting for diagram…', kind: '' },
    decide: null,
    recall: null,
  };

  let canvas: DiagramCanvas | null = null;

  function setStatus(text: string, kind: '' | 'ok' | 'error' = ''): void {
    state.status = { text, kind };
    statusEl.className = `dg-status${kind ? ` ${kind}` : ''}`;
    statusEl.textContent = text;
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
    renderHeader();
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
      setStatus(`Opened ${resolved.path}${resolved.line ? `:${resolved.line}` : ''} in side pane.`, 'ok');
    } else {
      setStatus(`Source: ${node.src} (file viewer unavailable on this surface).`, '');
    }
  }

  async function switchDiagram(id: string): Promise<void> {
    const p = state.payload;
    if (!p || !id || !host.capabilities.serverTools) return;
    setStatus(`Loading ${id}…`);
    try {
      const next = await host.callTool<DiagramPayload>('dg_app_load', {
        id,
        workspace: p.workspaceRoot,
      });
      loadPayload(next);
    } catch (err) {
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
    setStatus('Applying edits and laying out…');
    try {
      const applied = await host.callTool<ApplyAppPayload>('dg_app_apply', {
        id: p.doc.id,
        expect: p.doc.version,
        ops: state.pendingOps,
        workspace: p.workspaceRoot,
      });
      loadPayload(applied);
      // Silent sync via updateModelContext (Decision 3a: zero LLM turn burned for manual Apply).
      await host.syncModelContext(
        `Applied manual edits to ${applied.id}@${applied.version}: ${applied.wireMessage}`,
      );
      setStatus(`Applied directly -> ${applied.id}@${applied.version} (synced to chat context).`, 'ok');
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
    setStatus('Applying picks and notifying agent…');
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
      if (sendRes.ok) {
        setStatus(`Decisions applied -> ${applied.id}@${applied.version} and sent to agent.`, 'ok');
      } else {
        setStatus(`Applied locally (${applied.id}@${applied.version}); copy message: ${wireMsg}`, 'error');
      }
    } catch (err) {
      setStatus(err instanceof Error ? err.message : String(err), 'error');
    }
  }

  async function sendRequest(verb: 'ask' | 'change' | 'quiz'): Promise<void> {
    const doc = state.payload?.doc;
    if (!doc) return;
    if ((verb === 'ask' || verb === 'change') && !state.text.trim()) return;
    const msg = buildRequestMessage(doc, verb, state.selection, state.text);
    setStatus('Sending to chat…');
    const res = await host.sendMessage(msg);
    if (res.ok) {
      if (verb !== 'quiz') state.text = '';
      setStatus(`Sent ${verb} for ${doc.id}@${doc.version}.`, 'ok');
      renderPanel();
    } else {
      setStatus(`${res.error ?? 'Send failed'} - paste: ${msg}`, 'error');
    }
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
      renderCanvas();
      renderPanel();
      void syncSelection();
    },
    onDoubleClickNode(node) {
      if (node.src) void openSource(node);
    },
    onBadgeClick(n) {
      if (!state.decide) return;
      const item = state.decide.items[n - 1];
      if (item) item.open = true;
      renderPanel();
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
      renderPanel();
    },
    onHoverItem: showTooltip,
  });

  function loadPayload(payload: DiagramPayload): void {
    state.payload = payload;
    state.previewDoc = payload.doc ?? null;
    state.previewChanges = [];
    state.selection = [];
    state.hoverDecision = null;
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
      state.editing = false;
    } else {
      state.decide = null;
    }

    if (payload.draft?.recall) {
      state.recall = {
        targets: payload.draft.recall.targets,
        answers: payload.draft.recall.answers,
        focus: payload.draft.recall.targets[0] ?? null,
        revealed: new Set(payload.draft.recall.revealed),
      };
    } else {
      state.recall = null;
    }

    const bare = Boolean(doc && doc.nodes.length + doc.groups.length === 0);
    root.classList.toggle('dg-bare', bare);

    if (doc) {
      setStatus(
        payload.draft
          ? `Restored draft for ${doc.id}@${doc.version}.`
          : `${doc.id}@${doc.version}: ${doc.nodes.length} nodes, ${doc.edges.length} edges.`,
      );
      renderAll();
      if (state.pendingOps.length > 0 || state.decide) {
        void refreshPreview();
      }
    } else {
      renderAll();
    }
  }

  function renderHeader(): void {
    const p = state.payload;
    const doc = p?.doc;
    if (!p || !doc) {
      headEl.replaceChildren(h('span', { className: 'dg-title', textContent: 'Diagram Studio' }));
      return;
    }

    const items: Array<globalThis.Node> = [];

    // Diagram switcher (in aux_pane when multiple diagrams exist or serverTools available).
    if (!host.isInline && p.diagrams && p.diagrams.length > 0) {
      const sel = h('select', {
        className: 'dg-switcher',
        title: 'Switch workspace diagram',
        onchange: () => void switchDiagram(sel.value),
      });
      for (const d of p.diagrams) {
        sel.append(
          h('option', {
            value: d.id,
            textContent: `${d.title} (${d.id}@${d.version})${d.openDecisions ? ` [${d.openDecisions}d]` : ''}`,
            selected: d.id === doc.id,
          }),
        );
      }
      items.push(sel);
    } else {
      items.push(h('span', { className: 'dg-title', textContent: doc.title }));
    }

    items.push(h('span', { className: 'dg-version', textContent: `@${doc.version}` }));

    if (p.diff && p.diff.changes.length > 0) {
      const added = p.diff.changes.filter((c) => c.kind === 'added').length;
      const mod = p.diff.changes.filter((c) => c.kind === 'modified').length;
      const rem = p.diff.changes.filter((c) => c.kind === 'removed').length;
      const parts = [added ? `+${added}` : '', mod ? `~${mod}` : '', rem ? `-${rem}` : ''].filter(Boolean);
      items.push(
        btn(
          `v${p.diff.fromVersion}->v${p.diff.toVersion}: ${parts.join(' ')}`,
          () => {
            state.showDiff = !state.showDiff;
            renderHeader();
            renderCanvas();
          },
          { className: `dg-pill diff${state.showDiff ? ' on' : ''}`, title: 'Toggle in-place version diff highlight' },
        ),
      );
    }

    if (state.contextSynced) {
      items.push(h('span', { className: 'dg-pill synced', textContent: 'Selection synced to chat' }));
    }

    items.push(h('span', { className: 'dg-spacer' }));

    const controls = h('span', { className: 'dg-row dg-view-controls' }, [
      btn('−', () => canvas?.zoom(0.85), { title: 'Zoom out' }),
      btn('+', () => canvas?.zoom(1.18), { title: 'Zoom in' }),
      btn('Fit', () => canvas?.fit(true), { title: 'Fit whole diagram' }),
      ...(!host.isInline
        ? [
            btn(
              'Recall',
              () => {
                if (state.recall) {
                  state.recall = null;
                } else {
                  const picked = state.selection.filter((id) => itemKindOf(doc, id) === 'node');
                  const targets = picked.length > 0 ? picked : doc.nodes.map((n) => n.id);
                  state.recall = { targets, answers: {}, focus: targets[0] ?? null, revealed: new Set() };
                }
                renderAll();
                void persistDraft();
              },
              { className: state.recall ? 'on' : '' },
            ),
            btn(
              'Edit',
              () => {
                state.editing = !state.editing;
                renderAll();
              },
              {
                className: state.editing ? 'on' : '',
                disabled: Boolean(state.decide) || !host.capabilities.serverTools,
                title: state.decide ? 'Answer open decisions first' : 'Toggle direct edit tools',
              },
            ),
          ]
        : []),
    ]);
    items.push(controls);
    headEl.replaceChildren(...items);
  }

  function renderCanvas(): void {
    const p = state.payload;
    if (!p?.doc || !p.layout || !p.styles || !canvas) return;
    canvas.render(
      {
        base: p.doc,
        previewDoc: state.previewDoc ?? p.doc,
        previewChanges: state.previewChanges,
        layout: p.layout,
        styles: p.styles,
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

  function renderLegend(): void {
    const p = state.payload;
    const doc = state.previewDoc ?? p?.doc;
    const styles = p?.styles;
    if (!doc || !styles) {
      legendEl.replaceChildren();
      return;
    }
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
    const edgeCounts = new Map<string, number>();
    for (const e of doc.edges) {
      if (e.kind) edgeCounts.set(e.kind, (edgeCounts.get(e.kind) ?? 0) + 1);
    }

    const makeKey = (key: string, swatch: HTMLElement, label: string, count: number, color?: string) => {
      const b = btn('', () => {
        state.focusPin = state.focusPin === key ? null : key;
        renderLegend();
        renderCanvas();
      }, { className: `dg-key${state.focusPin === key ? ' on' : ''}` });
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

    const chips: HTMLElement[] = [];
    for (const ks of styles.kinds) {
      const count = nodeCounts.get(ks.name) ?? 0;
      if (!count) continue;
      chips.push(makeKey(`node:${ks.name}`, h('span', { className: 'sw' }), ks.label ?? ks.name, count, ks.color));
    }
    for (const es of styles.edges) {
      const count = edgeCounts.get(es.name) ?? 0;
      if (!count) continue;
      const sw = h('span', { className: 'sw-edge' });
      if (es.color) sw.style.setProperty('--ec', es.color);
      chips.push(makeKey(`edge:${es.name}`, sw, es.label ?? es.name, count));
    }

    const untestedIds = untested(
      doc,
      nodeKindOf,
      new Set(styles.kinds.filter((k) => k.needs_tests).map((k) => k.name)),
      new Set(styles.edges.filter((e) => e.covers).map((e) => e.name)),
    );
    if (untestedIds.length > 0) {
      chips.push(makeKey('untested', h('span', { className: 'sw-untested', textContent: '!' }), 'untested', untestedIds.length));
    }

    legendEl.replaceChildren(...chips);
  }

  function renderDecisionsPanel(doc: Doc): HTMLElement[] {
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
          renderPanel();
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
              ...(opt.recommended ? [h('span', { className: 'dg-rec', textContent: '★ recommended' })] : []),
              ...(opt.detail ? [h('span', { className: 'dg-label', textContent: opt.detail })] : []),
              ...(tag ? [h('span', { className: 'dg-tag', textContent: tag })] : []),
              ...(opt.why || opt.cost
                ? [
                    btn(whyOpen ? 'less' : 'why', (ev) => {
                      ev.preventDefault();
                      it.why = whyOpen ? it.why.filter((x) => x !== k) : [...it.why, k];
                      renderPanel();
                    }),
                  ]
                : []),
            ]),
          );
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
      placeholder: 'Optional note sent with your answers (Ctrl+Enter sends)',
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
      h('div', { className: 'dg-panel' }, [
        ...cards,
        noteArea,
        h('div', { className: 'dg-row' }, [
          btn('Apply & Send answers', () => void sendDecisions(), {
            className: 'primary',
            disabled: !host.capabilities.serverTools && !host.capabilities.message,
          }),
        ]),
      ]),
    ];
  }

  function renderPanel(): void {
    const p = state.payload;
    const doc = state.previewDoc ?? p?.doc;
    if (!p || !doc) {
      panelEl.replaceChildren(
        h('div', {
          className: 'dg-empty',
          textContent: 'No diagrams in .dg/ yet. Ask the agent to draw a diagram of this codebase.',
        }),
      );
      return;
    }

    const blocks: HTMLElement[] = [];
    const bare = doc.nodes.length + doc.groups.length === 0;

    // Inline card stays compact (<= 800 px): show decision summary or bare decision cards, no full editor stack.
    if (host.isInline && !bare) {
      const decCount = doc.decisions?.length ?? 0;
      const hint = decCount
        ? `${decCount} open decision${decCount > 1 ? 's' : ''} - open Diagram Studio in the side pane to review and apply.`
        : 'Click items to sync selection to chat, or double-click a code node to open its file.';
      blocks.push(h('div', { className: 'dg-label', textContent: hint }));
      panelEl.replaceChildren(...blocks);
      return;
    }

    if (state.decide) {
      blocks.push(...renderDecisionsPanel(doc));
    }
    if (bare) {
      panelEl.replaceChildren(...blocks);
      return;
    }

    // Selection inspector with clickable src -> toggle-aux-pane.
    const sel = state.selection;
    if (sel.length > 0) {
      const chips = sel.map((id) => {
        const node = doc.nodes.find((n) => n.id === id);
        const chipKids: Array<globalThis.Node | string> = [`${labelOf(doc, id)} (${id})`];
        if (node?.src) {
          chipKids.push(
            btn(node.src, () => void openSource(node), {
              className: 'dg-src-btn',
              title: 'Open source file in side pane',
            }),
          );
        }
        return h('span', { className: 'dg-chip' }, chipKids);
      });
      blocks.push(
        h('div', { className: 'dg-row' }, [
          h('span', { className: 'dg-label', textContent: 'Selected:' }),
          h('span', { className: 'dg-chips' }, chips),
          btn('Clear', () => {
            state.selection = [];
            renderCanvas();
            renderPanel();
            void syncSelection();
          }),
        ]),
      );
    } else {
      blocks.push(
        h('div', {
          className: 'dg-label',
          textContent: 'Click to select (syncs to chat), Shift+drag to box-select, double-click a code node to open its file.',
        }),
      );
    }

    // Request bar (Ask / Change / Quiz) when host supports sendMessage.
    if (host.capabilities.message) {
      const askInput = h('input', {
        className: 'grow',
        value: state.text,
        placeholder: sel.length ? 'Ask about selection or request a change…' : 'Ask about diagram or request a change…',
        oninput: () => {
          state.text = askInput.value;
        },
        onkeydown: (ev: KeyboardEvent) => {
          if (ev.key === 'Enter') void sendRequest('ask');
        },
      });
      blocks.push(
        h('div', { className: 'dg-row' }, [
          askInput,
          btn('Ask', () => void sendRequest('ask')),
          btn('Change', () => void sendRequest('change')),
          btn('Quiz', () => void sendRequest('quiz')),
        ]),
      );
    }

    // Edit drawer (direct server-validated ops + live ELK relayout on Apply).
    if (state.editing && host.capabilities.serverTools) {
      const editCard = h('div', { className: 'dg-card' });
      const taken = new Set([...doc.groups, ...doc.nodes, ...doc.edges].map((x) => x.id));

      if (sel.length === 1) {
        const id = sel[0]!;
        const cur = findItem(doc, id);
        const renameIn = h('input', { value: cur?.label ?? '', placeholder: 'New label' });
        editCard.append(
          h('div', { className: 'dg-row' }, [
            h('span', { className: 'dg-label', textContent: 'Rename' }),
            renameIn,
            btn('Queue rename', () => void queueOp({ op: 'rename', id, label: renameIn.value })),
          ]),
        );
        if (itemKindOf(doc, id) === 'node') {
          const curNode = doc.nodes.find((n) => n.id === id)!;
          const noteIn = h('input', { className: 'grow', value: curNode.note ?? '', placeholder: 'Note (empty clears)' });
          editCard.append(
            h('div', { className: 'dg-row' }, [
              h('span', { className: 'dg-label', textContent: 'Note' }),
              noteIn,
              btn('Queue note', () => void queueOp({ op: 'note', id, text: noteIn.value })),
            ]),
          );
        }
      }

      if (sel.length === 2 && sel.every((id) => itemKindOf(doc, id) === 'node')) {
        const [from, to] = sel as [string, string];
        const edgeLbl = h('input', { placeholder: 'Edge label (optional)' });
        editCard.append(
          h('div', { className: 'dg-row' }, [
            h('span', { className: 'dg-label', textContent: `Link ${labelOf(doc, from)} -> ${labelOf(doc, to)}` }),
            edgeLbl,
            btn('Link', () => void queueOp({ op: 'link', from, to, label: edgeLbl.value.trim() || null })),
          ]),
        );
      }

      if (sel.length > 0) {
        editCard.append(
          h('div', { className: 'dg-row' }, [
            btn(`Delete ${sel.length} selected`, () => {
              for (const id of [...sel]) {
                const k = itemKindOf(doc, id);
                if (k === 'edge') void queueOp({ op: 'unlink', edge: id });
                else if (k) void queueOp({ op: 'del', id });
              }
            }),
          ]),
        );
      }

      const addLabel = h('input', { placeholder: 'New node label' });
      const groupSel = h('select', {}, [
        h('option', { value: '', textContent: 'top level' }),
        ...doc.groups.map((g) => h('option', { value: g.id, textContent: `${g.label} (${g.id})` })),
      ]);
      editCard.append(
        h('div', { className: 'dg-row' }, [
          h('span', { className: 'dg-label', textContent: 'Add node' }),
          addLabel,
          groupSel,
          btn('Add', () => {
            const label = addLabel.value.trim();
            if (!label) return;
            void queueOp({ op: 'add', id: suggestId(label, taken), label, group: groupSel.value || null });
            addLabel.value = '';
          }),
        ]),
      );

      blocks.push(editCard);
    }

    // Queued ops bar.
    if (state.pendingOps.length > 0) {
      blocks.push(
        h('div', { className: 'dg-pending' }, [
          h('div', { className: 'dg-row' }, [
            h('strong', { textContent: `${state.pendingOps.length} queued edit(s)` }),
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
            btn('Apply & Relayout', () => void applyDirect(), { className: 'primary' }),
          ]),
          h('ol', {}, state.pendingOps.map((op) => h('li', { textContent: describeOp(op) }))),
        ]),
      );
    }

    // Recall drawer.
    if (state.recall) {
      const rc = state.recall;
      const graded = Object.values(rc.answers);
      const right = graded.filter((a) => a.grade === 'correct').length;
      const close = graded.filter((a) => a.grade === 'close').length;
      const rcCard = h('div', { className: 'dg-card' }, [
        h('div', { className: 'dg-row' }, [
          h('strong', { textContent: 'Recall' }),
          h('span', {
            className: 'dg-label',
            textContent: `${right} right${close ? `, ${close} close` : ''} of ${rc.targets.length}`,
          }),
          h('span', { className: 'dg-spacer' }),
          btn('Reveal all', () => {
            rc.targets.forEach((t) => rc.revealed.add(t));
            renderAll();
            void persistDraft();
          }),
          btn('Done', () => {
            state.recall = null;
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
            h('span', { className: 'dg-label', textContent: `What is ${targetId}?` }),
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
      blocks.push(rcCard);
    }

    panelEl.replaceChildren(...blocks);
  }

  function renderAll(): void {
    renderHeader();
    renderCanvas();
    renderLegend();
    renderPanel();
  }

  host.onLoading(() => setStatus('Loading diagram…'));
  host.onPayload(loadPayload);
  host.onThemeChange(() => renderCanvas());
}

void main();
