import type {
  Change,
  Doc,
  Edge,
  EdgeStyle,
  Group,
  KindStyle,
  Layout,
  Node,
  Rect,
  ResolvedStyles,
  VersionDiff,
} from '../core/types.ts';
import { badgeSpots, focusSet, hits, nodeKind, placeStrip, untested } from './logic.ts';

const SVG_NS = 'http://www.w3.org/2000/svg';
const ICON_SPACE = 18;
const TAG_SPACE = 12;
const STRIP_GAP = 34;
const MIN_FIT_SCALE = 0.8;

const ICONS: Record<string, string> = {
  check: 'M2 6.5l2.8 2.8L10 3.5',
  gear: 'M6 4.2a1.8 1.8 0 1 0 0 3.6a1.8 1.8 0 1 0 0-3.6zM6 1v2M6 9v2M1 6h2M9 6h2M2.5 2.5l1.4 1.4M8.1 8.1l1.4 1.4M2.5 9.5l1.4-1.4M8.1 3.9l1.4-1.4',
  database: 'M2 3c0-1.1 1.8-2 4-2s4 .9 4 2-1.8 2-4 2-4-.9-4-2zM2 3v6c0 1.1 1.8 2 4 2s4-.9 4-2V3M2 6c0 1.1 1.8 2 4 2s4-.9 4-2',
  file: 'M3 1h4l3 3v7H3zM7 1v3h3',
  user: 'M6 6a2.2 2.2 0 1 0 0-4.4A2.2 2.2 0 0 0 6 6zM2 11c0-2.2 1.8-3.6 4-3.6s4 1.4 4 3.6',
  cloud: 'M3.5 10h5.3a2.2 2.2 0 0 0 .3-4.4A3 3 0 0 0 3.4 5a2.5 2.5 0 0 0 .1 5z',
  chip: 'M3 3h6v6H3zM5 1v2M7 1v2M5 9v2M7 9v2M1 5h2M1 7h2M9 5h2M9 7h2',
  bolt: 'M7 1L2.5 7H6l-1 4 4.5-6H6z',
};

export interface RenderState {
  base: Doc;
  previewDoc: Doc;
  previewChanges: Change[];
  layout: Layout;
  styles: ResolvedStyles;
  selection: string[];
  hoverDecision: number | null;
  focusKey: string | null; // node:<k> | edge:<k> | untested
  showDiff: boolean;
  diff?: VersionDiff;
  recall?: {
    targets: string[];
    answers: Record<string, { given: string; grade: string }>;
    focus: string | null;
    revealed: Set<string>;
  } | null;
}

export interface CanvasCallbacks {
  onSelect: (ids: string[]) => void;
  onDoubleClickNode: (node: Node) => void;
  onBadgeClick: (decisionNumber: number) => void;
  onBadgeHover: (decisionNumber: number | null) => void;
  onRecallClick: (id: string) => void;
  onHoverItem: (ev: PointerEvent, itemId: string | null, badgeNum: number | null) => void;
}

function el(
  tag: string,
  attrs: Record<string, string | number | null | undefined> = {},
  kids: Array<globalThis.Node | string> = [],
): SVGElement {
  const node = document.createElementNS(SVG_NS, tag);
  for (const [k, v] of Object.entries(attrs)) {
    if (v !== null && v !== undefined) node.setAttribute(k, String(v));
  }
  for (const k of kids) node.append(k);
  return node;
}

function truncate(s: string, max: number): string {
  return s.length > max ? `${s.slice(0, max - 1)}…` : s;
}

function clip(r: Rect, p: [number, number]): [number, number] {
  const cx = r.x + r.w / 2;
  const cy = r.y + r.h / 2;
  const dx = p[0] - cx;
  const dy = p[1] - cy;
  if (dx === 0 && dy === 0) return [cx, cy];
  const t = Math.min(dx ? r.w / 2 / Math.abs(dx) : Infinity, dy ? r.h / 2 / Math.abs(dy) : Infinity);
  return [cx + dx * t, cy + dy * t];
}

function shapeElements(r: Rect, shape: string, border: string): SVGElement[] {
  const bCls = border && border !== 'solid' ? ` b-${border}` : '';
  const { x, y, w, h } = r;
  switch (shape) {
    case 'square':
      return [el('rect', { class: `shape${bCls}`, x, y, width: w, height: h, rx: 2, ry: 2 })];
    case 'pill':
      return [el('rect', { class: `shape${bCls}`, x, y, width: w, height: h, rx: h / 2, ry: h / 2 })];
    case 'cylinder': {
      const ry = Math.min(7, h * 0.2);
      const body = `M${x} ${y + ry} A${w / 2} ${ry} 0 0 1 ${x + w} ${y + ry} L${x + w} ${y + h - ry} A${w / 2} ${ry} 0 0 1 ${x} ${y + h - ry} Z`;
      const rim = `M${x} ${y + ry} A${w / 2} ${ry} 0 0 0 ${x + w} ${y + ry}`;
      return [
        el('path', { class: `shape${bCls}`, d: body }),
        el('path', { class: 'shape-rim', d: rim }),
      ];
    }
    case 'slanted': {
      const s = 10;
      const pts = `${x + s},${y} ${x + w},${y} ${x + w - s},${y + h} ${x},${y + h}`;
      return [el('polygon', { class: `shape${bCls}`, points: pts })];
    }
    case 'hexagon': {
      const s = 12;
      const mid = y + h / 2;
      const pts = `${x + s},${y} ${x + w - s},${y} ${x + w},${mid} ${x + w - s},${y + h} ${x + s},${y + h} ${x},${mid}`;
      return [el('polygon', { class: `shape${bCls}`, points: pts })];
    }
    case 'document': {
      const fold = 10;
      const d = `M${x} ${y} H${x + w - fold} L${x + w} ${y + fold} V${y + h} H${x} Z`;
      const crease = `M${x + w - fold} ${y} V${y + fold} H${x + w}`;
      return [
        el('path', { class: `shape${bCls}`, d }),
        el('path', { class: 'shape-inner', d: crease }),
      ];
    }
    default: {
      const els = [el('rect', { class: `shape${bCls}`, x, y, width: w, height: h, rx: 7, ry: 7 })];
      if (border === 'double') {
        els.push(
          el('rect', {
            class: 'shape-inner',
            x: x + 3,
            y: y + 3,
            width: Math.max(0, w - 6),
            height: Math.max(0, h - 6),
            rx: 5,
            ry: 5,
          }),
        );
      }
      return els;
    }
  }
}

export class DiagramCanvas {
  private readonly container: HTMLElement;
  private readonly svg: SVGSVGElement;
  private readonly hbar: HTMLElement;
  private readonly hthumb: HTMLElement;
  private readonly callbacks: CanvasCallbacks;

  private scene: SVGGElement;
  private state: RenderState | null = null;
  private view = { scale: 1, tx: 0, ty: 0, fitted: true, whole: false, cw: 0, ch: 0 };
  private lastRects: { all: Record<string, Rect>; width: number; height: number } = {
    all: {},
    width: 0,
    height: 0,
  };
  private isInline = false;

  constructor(container: HTMLElement, callbacks: CanvasCallbacks) {
    this.container = container;
    this.callbacks = callbacks;
    this.svg = document.createElementNS(SVG_NS, 'svg');
    this.svg.setAttribute('class', 'dg-svg');
    this.scene = document.createElementNS(SVG_NS, 'g');
    this.svg.append(this.scene);

    this.hbar = document.createElement('div');
    this.hbar.className = 'dg-hbar';
    this.hthumb = document.createElement('div');
    this.hthumb.className = 'dg-hthumb';
    this.hbar.append(this.hthumb);
    this.hbar.hidden = true;

    this.container.append(this.svg, this.hbar);
    this.bindInteractions();

    new ResizeObserver(() => {
      if (this.state && this.view.fitted) this.render(this.state, this.isInline);
    }).observe(this.container);
  }

  zoom(factor: number): void {
    const rect = this.container.getBoundingClientRect();
    const cx = rect.width / 2;
    const cy = this.view.ch / 2;
    const next = Math.max(0.25, Math.min(3, this.view.scale * factor));
    const ratio = next / this.view.scale;
    this.view.tx = cx - (cx - this.view.tx) * ratio;
    this.view.ty = cy - (cy - this.view.ty) * ratio;
    this.view.scale = next;
    this.view.fitted = false;
    this.applyTransform();
  }

  fit(whole = true): void {
    this.view.fitted = true;
    this.view.whole = whole;
    if (this.state) this.render(this.state, this.isInline);
  }

  panToIds(ids: string[]): void {
    if (!this.state || ids.length === 0) return;
    const boxes = ids
      .map((id) => this.lastRects.all[id] ?? this.state!.layout.edges[id]?.label ?? null)
      .filter((r): r is Rect => Boolean(r));
    if (boxes.length === 0) return;
    const vw = this.container.clientWidth || 600;
    const vh = this.view.ch || 360;
    const visible = (r: Rect) =>
      r.x * this.view.scale + this.view.tx < vw &&
      (r.x + r.w) * this.view.scale + this.view.tx > 0 &&
      r.y * this.view.scale + this.view.ty < vh &&
      (r.y + r.h) * this.view.scale + this.view.ty > 0;
    if (boxes.some(visible)) return;
    const x0 = Math.min(...boxes.map((r) => r.x));
    const x1 = Math.max(...boxes.map((r) => r.x + r.w));
    const y0 = Math.min(...boxes.map((r) => r.y));
    const y1 = Math.max(...boxes.map((r) => r.y + r.h));
    this.view.tx = vw / 2 - ((x0 + x1) / 2) * this.view.scale;
    this.view.ty = vh / 2 - ((y0 + y1) / 2) * this.view.scale;
    this.view.fitted = false;
    this.applyTransform();
  }

  render(state: RenderState, isInline: boolean): void {
    this.state = state;
    this.isInline = isInline;
    const { base, previewDoc, previewChanges, layout, styles } = state;

    const kindMap = new Map<string, Omit<KindStyle, 'match'>>(styles.kinds.map((k) => [k.name, k]));
    const edgeMap = new Map<string, EdgeStyle>(styles.edges.map((e) => [e.name, e]));
    const knownKinds = new Set(kindMap.keys());
    const nodeKindOf = (id: string) => {
      const n = previewDoc.nodes.find((x) => x.id === id) ?? base.nodes.find((x) => x.id === id);
      return n ? nodeKind(n, knownKinds, styles.resolved.auto, 'process') : 'process';
    };
    const edgeKindOf = (id: string) => {
      const e = previewDoc.edges.find((x) => x.id === id) ?? base.edges.find((x) => x.id === id);
      return e && e.kind && edgeMap.has(e.kind) ? e.kind : null;
    };

    const beforeIds = new Set([...base.groups, ...base.nodes, ...base.edges].map((x) => x.id));
    const nowIds = new Set([...previewDoc.groups, ...previewDoc.nodes, ...previewDoc.edges].map((x) => x.id));
    const added = new Set([...nowIds].filter((id) => !beforeIds.has(id)));
    const removed = new Set([...beforeIds].filter((id) => !nowIds.has(id)));
    const modified = new Set(previewChanges.filter((c) => c.kind === 'modified').map((c) => c.id));

    const diffAdded = new Set(state.showDiff ? (state.diff?.changes.filter((c) => c.kind === 'added').map((c) => c.id) ?? []) : []);
    const diffMod = new Set(state.showDiff ? (state.diff?.changes.filter((c) => c.kind === 'modified').map((c) => c.id) ?? []) : []);

    // Place pending-add items in a strip below the laid-out drawing.
    const extra: Array<{ id: string; w: number; h: number }> = [];
    for (const g of previewDoc.groups) {
      if (added.has(g.id)) extra.push({ id: g.id, w: Math.max(120, g.label.length * 7.5 + 32), h: 56 });
    }
    for (const n of previewDoc.nodes) {
      if (added.has(n.id)) extra.push({ id: n.id, w: Math.min(240, Math.max(80, n.label.length * 7.5 + 28)), h: 40 });
    }
    const strip = placeStrip(extra, Math.max(layout.width, 240), layout.height + STRIP_GAP);
    const all: Record<string, Rect> = { ...layout.groups, ...layout.nodes, ...strip };
    const totalW = Math.max(layout.width, ...Object.values(strip).map((r) => r.x + r.w + 10));
    const totalH = Math.max(layout.height, ...Object.values(strip).map((r) => r.y + r.h + 10));
    this.lastRects = { all, width: totalW, height: totalH };

    const hoverAnchors =
      state.hoverDecision !== null ? (base.decisions?.[state.hoverDecision - 1]?.anchors ?? []) : [];

    // Focus set from legend hover/pin.
    let focusIds: Set<string> | null = null;
    if (state.focusKey) {
      if (state.focusKey === 'untested') {
        const needs = new Set(styles.kinds.filter((k) => k.needs_tests).map((k) => k.name));
        const covers = new Set(styles.edges.filter((e) => e.covers).map((e) => e.name));
        focusIds = focusSet(previewDoc, { ids: untested(previewDoc, nodeKindOf, needs, covers) }, nodeKindOf, edgeKindOf);
      } else if (state.focusKey.startsWith('node:')) {
        focusIds = focusSet(previewDoc, { node: state.focusKey.slice(5) }, nodeKindOf, edgeKindOf);
      } else if (state.focusKey.startsWith('edge:')) {
        focusIds = focusSet(previewDoc, { edge: state.focusKey.slice(5) }, nodeKindOf, edgeKindOf);
      }
    }

    const untestedSet = new Set(
      untested(
        previewDoc,
        nodeKindOf,
        new Set(styles.kinds.filter((k) => k.needs_tests).map((k) => k.name)),
        new Set(styles.edges.filter((e) => e.covers).map((e) => e.name)),
      ),
    );

    const defs = el('defs', {}, [
      el('marker', { id: 'dg-arrow-filled', viewBox: '0 0 10 10', refX: 9, refY: 5, markerWidth: 7, markerHeight: 7, orient: 'auto-start-reverse' }, [
        el('path', { d: 'M0 1.5 L9 5 L0 8.5 Z', class: 'arrow' }),
      ]),
      el('marker', { id: 'dg-arrow-open', viewBox: '0 0 10 10', refX: 9, refY: 5, markerWidth: 7, markerHeight: 7, orient: 'auto-start-reverse' }, [
        el('path', { d: 'M1 1.5 L9 5 L1 8.5', class: 'arrow-open' }),
      ]),
    ]);

    const nextScene = document.createElementNS(SVG_NS, 'g');
    const clsFor = (id: string, baseCls: string) => {
      const c = [baseCls];
      if (state.selection.includes(id)) c.push('selected');
      if (hoverAnchors.includes(id)) c.push('anchor');
      if (added.has(id)) c.push('pending-add');
      else if (removed.has(id)) c.push('pending-del');
      else if (modified.has(id)) c.push('pending-mod');
      if (diffAdded.has(id)) c.push('diff-add');
      else if (diffMod.has(id)) c.push('diff-mod');
      if (focusIds?.has(id)) c.push('kon');
      return c.join(' ');
    };

    // Draw groups outer-first.
    const mergedGroups: Group[] = [
      ...previewDoc.groups,
      ...base.groups.filter((g) => removed.has(g.id)),
    ];
    const depthOf = (id: string) => {
      let d = 0;
      let g = mergedGroups.find((x) => x.id === id);
      while (g?.parent && d < 32) {
        d++;
        g = mergedGroups.find((x) => x.id === g!.parent);
      }
      return d;
    };
    mergedGroups.sort((a, b) => depthOf(a.id) - depthOf(b.id));

    for (const g of mergedGroups) {
      const r = all[g.id];
      if (!r) continue;
      nextScene.append(
        el('g', { class: clsFor(g.id, 'group'), 'data-id': g.id }, [
          el('rect', { x: r.x, y: r.y, width: r.w, height: r.h, rx: 8, ry: 8 }),
          el('text', { x: r.x + 10, y: r.y + 17 }, [truncate(g.label, 34)]),
        ]),
      );
    }

    if (extra.length > 0) {
      nextScene.append(
        el('text', { class: 'pending-strip', x: 14, y: layout.height + STRIP_GAP - 10 }, ['Pending additions (laid out on Apply)']),
      );
    }

    // Draw edges.
    const mergedEdges: Edge[] = [
      ...previewDoc.edges,
      ...base.edges.filter((e) => removed.has(e.id)),
    ];
    for (const e of mergedEdges) {
      const elay = layout.edges[e.id];
      let pts = elay?.points;
      if (!pts || pts.length < 2) {
        const fromR = all[e.from];
        const toR = all[e.to];
        if (!fromR || !toR) continue;
        const p1 = clip(fromR, [toR.x + toR.w / 2, toR.y + toR.h / 2]);
        const p2 = clip(toR, [fromR.x + fromR.w / 2, fromR.y + fromR.h / 2]);
        pts = [p1, p2];
      }
      const ek = edgeKindOf(e.id);
      const es = ek ? edgeMap.get(ek) : undefined;
      const bCls = es?.border && es.border !== 'solid' ? ` b-${es.border}` : '';
      const marker = es?.arrow === 'open' ? 'url(#dg-arrow-open)' : 'url(#dg-arrow-filled)';
      const d = pts.map(([x, y], i) => `${i === 0 ? 'M' : 'L'}${x} ${y}`).join(' ');
      const gEdge = el('g', {
        class: `${clsFor(e.id, 'edge')}${bCls}`,
        'data-id': e.id,
        style: es?.color ? `--ec: ${es.color}` : undefined,
      });
      gEdge.append(el('path', { class: 'hit', d }));
      gEdge.append(el('path', { d, 'marker-end': marker }));
      if (e.label) {
        const lbox = elay?.label ?? {
          x: (pts[0]![0] + pts[pts.length - 1]![0]) / 2 - (e.label.length * 6.4 + 8) / 2,
          y: (pts[0]![1] + pts[pts.length - 1]![1]) / 2 - 8,
          w: e.label.length * 6.4 + 8,
          h: 16,
        };
        gEdge.append(el('rect', { class: 'label-bg', x: lbox.x, y: lbox.y, width: lbox.w, height: lbox.h, rx: 3 }));
        gEdge.append(el('text', { x: lbox.x + lbox.w / 2, y: lbox.y + lbox.h / 2 }, [truncate(e.label, 28)]));
      }
      nextScene.append(gEdge);
    }

    // Draw nodes.
    const mergedNodes: Node[] = [
      ...previewDoc.nodes,
      ...base.nodes.filter((n) => removed.has(n.id)),
    ];
    for (const n of mergedNodes) {
      const r = all[n.id];
      if (!r) continue;
      const kn = nodeKindOf(n.id);
      const ks = kindMap.get(kn) ?? { name: 'process', meaning: '', color: '#8b949e', shape: 'rounded', border: 'solid', fade: 1 };
      const rc = state.recall;
      const isHidden = Boolean(rc && rc.targets.includes(n.id) && !rc.revealed.has(n.id));
      const rcAns = rc?.answers[n.id];
      const rcCls = isHidden
        ? ` recall${rcAns ? ` recall-${rcAns.grade}` : ''}${rc?.focus === n.id ? ' selected' : ''}`
        : '';

      const gNode = el('g', {
        class: `${clsFor(n.id, 'node')}${rcCls}`,
        'data-id': n.id,
        style: `--c: ${ks.color}; --fade: ${ks.fade}`,
      });
      for (const sEl of shapeElements(r, ks.shape, ks.border)) gNode.append(sEl);

      const hasTag = Boolean(ks.tag);
      const hasIcon = Boolean(ks.icon && ICONS[ks.icon]);
      const textY = hasTag ? r.y + TAG_SPACE + (r.h - TAG_SPACE) / 2 : r.y + r.h / 2;
      const textX = hasIcon ? r.x + r.w / 2 + ICON_SPACE / 3 : r.x + r.w / 2;

      if (hasTag) {
        gNode.append(el('text', { class: 'tag', x: r.x + 8, y: r.y + 10 }, [ks.tag!]));
      }
      if (hasIcon) {
        const ix = r.x + (ks.shape === 'hexagon' || ks.shape === 'slanted' ? 16 : 9);
        const iy = textY - 6;
        gNode.append(
          el('g', { transform: `translate(${ix}, ${iy})` }, [
            el('path', { class: 'icon', d: ICONS[ks.icon!]! }),
          ]),
        );
      }

      const displayLabel = isHidden ? (rcAns ? `${rcAns.given} (?)` : '?') : truncate(n.label, 24);
      gNode.append(el('text', { x: textX, y: textY }, [displayLabel]));

      // Subtle code indicator dot in bottom-right when node carries `src` (click-to-code affordance).
      if (n.src) {
        gNode.append(
          el('circle', {
            class: 'dg-src-dot',
            cx: r.x + r.w - 7,
            cy: r.y + r.h - 7,
            r: 2.5,
          }),
        );
      }

      if (untestedSet.has(n.id)) {
        gNode.append(
          el('g', { class: 'dg-untested', transform: `translate(${r.x + 4}, ${r.y + 4})` }, [
            el('circle', { cx: 0, cy: 0, r: 7 }),
            el('text', { x: 0, y: 0 }, ['!']),
          ]),
        );
      }
      nextScene.append(gNode);
    }

    // Draw decision badges on anchored items.
    const decisions = base.decisions ?? [];
    if (decisions.length > 0) {
      const spots = badgeSpots(
        decisions.map((d) => d.anchors ?? []),
        (id) => all[id] ?? layout.edges[id]?.label ?? null,
      );
      for (const spot of spots) {
        nextScene.append(
          el(
            'g',
            {
              class: `dg-badge${state.hoverDecision === spot.n ? ' on' : ''}`,
              'data-badge': String(spot.n),
              transform: `translate(${spot.x}, ${spot.y})`,
            },
            [el('circle', { cx: 0, cy: 0, r: 9 }), el('text', { x: 0, y: 0 }, [String(spot.n)])],
          ),
        );
      }
    }

    this.svg.replaceChildren(defs, nextScene);
    this.scene = nextScene;
    this.svg.classList.toggle('dim', state.hoverDecision !== null);
    this.svg.classList.toggle('kfocus', focusIds !== null);

    // Compute viewport sizing and fit transform.
    const vw = Math.max(240, this.container.clientWidth || 640);
    const maxH = isInline ? 460 : Math.max(320, this.container.clientHeight || 520);
    const pad = 16;
    const contentW = Math.max(1, totalW + pad * 2);
    const contentH = Math.max(1, totalH + pad * 2);

    if (this.view.fitted) {
      let scale = Math.min(1, vw / contentW);
      if (!this.view.whole && scale < MIN_FIT_SCALE) {
        scale = MIN_FIT_SCALE;
      }
      if (!isInline) {
        const ch = Math.max(240, this.container.clientHeight || Math.min(maxH, Math.ceil(contentH * scale)));
        this.view.ch = ch;
        if (this.view.whole) scale = Math.min(scale, ch / contentH);
      } else {
        this.view.ch = Math.min(maxH, Math.max(160, Math.ceil(contentH * scale)));
      }
      this.view.scale = scale;
      this.view.cw = vw;
      this.view.tx = contentW * scale <= vw ? (vw - totalW * scale) / 2 : pad * scale;
      this.view.ty = Math.max(pad * scale, (this.view.ch - totalH * scale) / 2);
    }

    if (isInline) {
      this.svg.setAttribute('height', String(this.view.ch));
    } else {
      this.svg.removeAttribute('height');
    }
    this.applyTransform();
  }

  private applyTransform(): void {
    const vw = Math.max(240, this.container.clientWidth || 640);
    const scaledW = this.lastRects.width * this.view.scale;
    const overflows = scaledW > vw - 16;
    this.container.classList.toggle('dg-overflows', overflows);
    this.scene.setAttribute(
      'transform',
      `translate(${this.view.tx.toFixed(1)}, ${this.view.ty.toFixed(1)}) scale(${this.view.scale.toFixed(4)})`,
    );

    if (overflows) {
      this.hbar.hidden = false;
      const trackW = Math.max(40, vw - 12);
      const thumbW = Math.max(28, (vw / (scaledW + 32)) * trackW);
      const maxPan = Math.max(1, scaledW + 32 - vw);
      const ratio = Math.max(0, Math.min(1, (-this.view.tx + 16) / maxPan));
      this.hthumb.style.width = `${thumbW}px`;
      this.hthumb.style.left = `${ratio * (trackW - thumbW)}px`;
    } else {
      this.hbar.hidden = true;
    }
  }

  private itemAt(target: EventTarget | null): string | null {
    const elNode = target instanceof Element ? target.closest('[data-id]') : null;
    return elNode?.getAttribute('data-id') ?? null;
  }

  private badgeAt(target: EventTarget | null): number | null {
    const elNode = target instanceof Element ? target.closest('[data-badge]') : null;
    const raw = elNode?.getAttribute('data-badge');
    return raw ? Number(raw) : null;
  }

  private bindInteractions(): void {
    let dragMode: 'none' | 'pan' | 'box' = 'none';
    let startX = 0;
    let startY = 0;
    let startTx = 0;
    let startTy = 0;
    let moved = false;
    let boxEl: SVGRectElement | null = null;

    const toSvgCoords = (ev: PointerEvent) => {
      const rect = this.svg.getBoundingClientRect();
      return {
        x: (ev.clientX - rect.left - this.view.tx) / this.view.scale,
        y: (ev.clientY - rect.top - this.view.ty) / this.view.scale,
      };
    };

    this.svg.addEventListener('pointerdown', (ev) => {
      if (ev.button !== 0) return;
      startX = ev.clientX;
      startY = ev.clientY;
      startTx = this.view.tx;
      startTy = this.view.ty;
      moved = false;

      if (ev.shiftKey && !this.itemAt(ev.target)) {
        dragMode = 'box';
        const pt = toSvgCoords(ev);
        boxEl = document.createElementNS(SVG_NS, 'rect');
        boxEl.setAttribute('class', 'box-select');
        boxEl.setAttribute('x', String(pt.x));
        boxEl.setAttribute('y', String(pt.y));
        boxEl.setAttribute('width', '0');
        boxEl.setAttribute('height', '0');
        this.scene.append(boxEl);
      } else if (!this.itemAt(ev.target) && !this.badgeAt(ev.target)) {
        dragMode = 'pan';
        this.container.classList.add('panning');
      } else {
        dragMode = 'none';
      }
      this.svg.setPointerCapture(ev.pointerId);
    });

    this.svg.addEventListener('pointermove', (ev) => {
      if (dragMode === 'pan') {
        const dx = ev.clientX - startX;
        const dy = ev.clientY - startY;
        if (Math.hypot(dx, dy) > 3) moved = true;
        this.view.tx = startTx + dx;
        this.view.ty = startTy + dy;
        this.view.fitted = false;
        this.applyTransform();
        return;
      }
      if (dragMode === 'box' && boxEl) {
        moved = true;
        const rect = this.svg.getBoundingClientRect();
        const x0 = (startX - rect.left - this.view.tx) / this.view.scale;
        const y0 = (startY - rect.top - this.view.ty) / this.view.scale;
        const x1 = (ev.clientX - rect.left - this.view.tx) / this.view.scale;
        const y1 = (ev.clientY - rect.top - this.view.ty) / this.view.scale;
        boxEl.setAttribute('x', String(Math.min(x0, x1)));
        boxEl.setAttribute('y', String(Math.min(y0, y1)));
        boxEl.setAttribute('width', String(Math.abs(x1 - x0)));
        boxEl.setAttribute('height', String(Math.abs(y1 - y0)));
        return;
      }
      const badge = this.badgeAt(ev.target);
      const item = badge === null ? this.itemAt(ev.target) : null;
      this.callbacks.onBadgeHover(badge);
      this.callbacks.onHoverItem(ev, item, badge);
    });

    this.svg.addEventListener('pointerup', (ev) => {
      if (dragMode === 'pan') {
        this.container.classList.remove('panning');
      }
      if (dragMode === 'box' && boxEl) {
        const box: Rect = {
          x: Number(boxEl.getAttribute('x')),
          y: Number(boxEl.getAttribute('y')),
          w: Number(boxEl.getAttribute('width')),
          h: Number(boxEl.getAttribute('height')),
        };
        boxEl.remove();
        boxEl = null;
        if (moved && this.state) {
          const picked = hits(this.lastRects.all, box);
          this.callbacks.onSelect(picked);
        }
        dragMode = 'none';
        return;
      }

      const wasPan = dragMode === 'pan' && moved;
      dragMode = 'none';
      if (wasPan) return;

      const badge = this.badgeAt(ev.target);
      if (badge !== null) {
        this.callbacks.onBadgeClick(badge);
        return;
      }
      const id = this.itemAt(ev.target);
      if (!id) {
        if (!ev.shiftKey) this.callbacks.onSelect([]);
        return;
      }
      if (this.state?.recall && this.state.recall.targets.includes(id) && !this.state.recall.revealed.has(id)) {
        this.callbacks.onRecallClick(id);
        return;
      }
      const cur = this.state?.selection ?? [];
      if (ev.shiftKey) {
        const next = cur.includes(id) ? cur.filter((x) => x !== id) : [...cur, id];
        this.callbacks.onSelect(next);
      } else {
        this.callbacks.onSelect([id]);
      }
    });

    this.svg.addEventListener('dblclick', (ev) => {
      const id = this.itemAt(ev.target);
      if (!id || !this.state) return;
      const node = this.state.previewDoc.nodes.find((n) => n.id === id);
      if (node) this.callbacks.onDoubleClickNode(node);
    });

    this.svg.addEventListener('pointerleave', (ev) => {
      this.callbacks.onBadgeHover(null);
      this.callbacks.onHoverItem(ev, null, null);
    });

    this.svg.addEventListener(
      'wheel',
      (ev) => {
        if (ev.ctrlKey || ev.metaKey) {
          ev.preventDefault();
          this.zoom(ev.deltaY < 0 ? 1.12 : 0.89);
        } else if (ev.shiftKey || Math.abs(ev.deltaX) > Math.abs(ev.deltaY)) {
          ev.preventDefault();
          this.view.tx -= ev.shiftKey ? ev.deltaY : ev.deltaX;
          this.view.fitted = false;
          this.applyTransform();
        }
      },
      { passive: false },
    );
  }
}
