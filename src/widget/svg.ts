import type {
  Change,
  CoverageInfo,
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
import {
  badgeSpots,
  buildRoundedPath,
  computeDefaultCamera,
  computeFitCamera,
  focusSet,
  hits,
  minimapPointToCamera,
  nodeKind,
  placeStrip,
  untested,
} from './logic.ts';

const SVG_NS = 'http://www.w3.org/2000/svg';
const ICON_SPACE = 20;
const TAG_SPACE = 14;
const STRIP_GAP = 36;
const MINI_W = 176;
const MINI_H = 108;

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
  coverage?: CoverageInfo;
  selection: string[];
  hoverDecision: number | null;
  focusKey: string | null;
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
  onZoomChange: (scale: number) => void;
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
      return [el('rect', { class: `shape${bCls}`, x, y, width: w, height: h, rx: 3, ry: 3 })];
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
      const s = 11;
      const pts = `${x + s},${y} ${x + w},${y} ${x + w - s},${y + h} ${x},${y + h}`;
      return [el('polygon', { class: `shape${bCls}`, points: pts })];
    }
    case 'hexagon': {
      const s = 13;
      const mid = y + h / 2;
      const pts = `${x + s},${y} ${x + w - s},${y} ${x + w},${mid} ${x + w - s},${y + h} ${x + s},${y + h} ${x},${mid}`;
      return [el('polygon', { class: `shape${bCls}`, points: pts })];
    }
    case 'document': {
      const fold = 11;
      const d = `M${x} ${y} H${x + w - fold} L${x + w} ${y + fold} V${y + h} H${x} Z`;
      const crease = `M${x + w - fold} ${y} V${y + fold} H${x + w}`;
      return [
        el('path', { class: `shape${bCls}`, d }),
        el('path', { class: 'shape-inner', d: crease }),
      ];
    }
    default: {
      const els = [el('rect', { class: `shape${bCls}`, x, y, width: w, height: h, rx: 8, ry: 8 })];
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
  private readonly miniWrap: HTMLElement;
  private readonly miniSvg: SVGSVGElement;
  private readonly callbacks: CanvasCallbacks;

  private scene: SVGGElement;
  private state: RenderState | null = null;
  private camera = { scale: 1, tx: 20, ty: 20 };
  private cameraMode: 'default' | 'fit' | 'manual' = 'default';
  private hoveredNodeId: string | null = null;
  private lastDiagramId: string | null = null;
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

    this.miniWrap = document.createElement('div');
    this.miniWrap.className = 'dg-minimap';
    this.miniSvg = document.createElementNS(SVG_NS, 'svg');
    this.miniSvg.setAttribute('viewBox', `0 0 ${MINI_W} ${MINI_H}`);
    this.miniSvg.setAttribute('width', String(MINI_W));
    this.miniSvg.setAttribute('height', String(MINI_H));
    this.miniWrap.append(this.miniSvg);
    this.miniWrap.hidden = true;

    this.container.append(this.svg, this.miniWrap);
    this.bindInteractions();
    this.bindMinimapInteractions();

    new ResizeObserver(() => {
      if (!this.state) return;
      if (this.cameraMode === 'default') this.applyDefaultCamera();
      else if (this.cameraMode === 'fit') this.applyFitCamera();
      else this.updateMinimap();
    }).observe(this.container);
  }

  getScale(): number {
    return this.camera.scale;
  }

  zoom(factor: number, anchor?: { x: number; y: number }): void {
    const rect = this.container.getBoundingClientRect();
    const cx = anchor ? anchor.x : rect.width / 2;
    const cy = anchor ? anchor.y : rect.height / 2;
    const next = Math.max(0.2, Math.min(2.5, this.camera.scale * factor));
    const ratio = next / this.camera.scale;
    this.camera.tx = cx - (cx - this.camera.tx) * ratio;
    this.camera.ty = cy - (cy - this.camera.ty) * ratio;
    this.camera.scale = next;
    this.cameraMode = 'manual';
    this.applyTransform();
  }

  resetZoom(): void {
    this.cameraMode = 'default';
    this.applyDefaultCamera();
  }

  fit(): void {
    this.cameraMode = 'fit';
    this.applyFitCamera();
  }

  panToIds(ids: string[]): void {
    if (!this.state || ids.length === 0) return;
    const boxes = ids
      .map((id) => this.lastRects.all[id] ?? this.state!.layout.edges[id]?.label ?? null)
      .filter((r): r is Rect => Boolean(r));
    if (boxes.length === 0) return;
    const vw = this.container.clientWidth || 640;
    const vh = this.container.clientHeight || 420;
    const visible = (r: Rect) =>
      r.x * this.camera.scale + this.camera.tx < vw &&
      (r.x + r.w) * this.camera.scale + this.camera.tx > 0 &&
      r.y * this.camera.scale + this.camera.ty < vh &&
      (r.y + r.h) * this.camera.scale + this.camera.ty > 0;
    if (boxes.some(visible)) return;
    const x0 = Math.min(...boxes.map((r) => r.x));
    const x1 = Math.max(...boxes.map((r) => r.x + r.w));
    const y0 = Math.min(...boxes.map((r) => r.y));
    const y1 = Math.max(...boxes.map((r) => r.y + r.h));
    this.camera.tx = Math.round(vw / 2 - ((x0 + x1) / 2) * this.camera.scale);
    this.camera.ty = Math.round(vh / 2 - ((y0 + y1) / 2) * this.camera.scale);
    this.cameraMode = 'manual';
    this.applyTransform();
  }

  private applyDefaultCamera(): void {
    if (!this.state) return;
    const vw = Math.max(240, this.container.clientWidth || 640);
    const vh = Math.max(180, this.container.clientHeight || (this.isInline ? 420 : 520));
    this.camera = computeDefaultCamera(
      this.lastRects.width,
      this.lastRects.height,
      vw,
      vh,
      this.state.base.direction,
    );
    this.applyTransform();
  }

  private applyFitCamera(): void {
    const vw = Math.max(240, this.container.clientWidth || 640);
    const vh = Math.max(180, this.container.clientHeight || (this.isInline ? 420 : 520));
    this.camera = computeFitCamera(this.lastRects.width, this.lastRects.height, vw, vh);
    this.applyTransform();
  }

  render(state: RenderState, isInline: boolean): void {
    const switchedDiagram = this.lastDiagramId !== state.base.id;
    this.lastDiagramId = state.base.id;
    this.state = state;
    this.isInline = isInline;
    if (switchedDiagram) {
      this.cameraMode = 'default';
      this.hoveredNodeId = null;
    }

    const { base, previewDoc, previewChanges, layout, styles, coverage } = state;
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

    const diffAdded = new Set(
      state.showDiff ? (state.diff?.changes.filter((c) => c.kind === 'added').map((c) => c.id) ?? []) : [],
    );
    const diffMod = new Set(
      state.showDiff ? (state.diff?.changes.filter((c) => c.kind === 'modified').map((c) => c.id) ?? []) : [],
    );

    const extra: Array<{ id: string; w: number; h: number }> = [];
    for (const g of previewDoc.groups) {
      if (added.has(g.id)) extra.push({ id: g.id, w: Math.max(140, g.label.length * 7.8 + 36), h: 60 });
    }
    for (const n of previewDoc.nodes) {
      if (added.has(n.id)) extra.push({ id: n.id, w: Math.min(260, Math.max(96, n.label.length * 7.8 + 32)), h: 44 });
    }
    const strip = placeStrip(extra, Math.max(layout.width, 280), layout.height + STRIP_GAP);
    const all: Record<string, Rect> = { ...layout.groups, ...layout.nodes, ...strip };
    const totalW = Math.max(layout.width, ...Object.values(strip).map((r) => r.x + r.w + 20));
    const totalH = Math.max(layout.height, ...Object.values(strip).map((r) => r.y + r.h + 20));
    this.lastRects = { all, width: totalW, height: totalH };

    const hoverAnchors =
      state.hoverDecision !== null ? (base.decisions?.[state.hoverDecision - 1]?.anchors ?? []) : [];

    // Coverage sets (derived from paired test diagram or legacy edges).
    const coveredMap = coverage?.coveredNodes ?? {};
    const untestedSet = new Set(
      coverage
        ? coverage.uncoveredNodeIds
        : untested(
            previewDoc,
            nodeKindOf,
            new Set(styles.kinds.filter((k) => k.needs_tests).map((k) => k.name)),
            new Set(styles.edges.filter((e) => e.covers).map((e) => e.name)),
          ),
    );

    let focusIds: Set<string> | null = null;
    if (state.focusKey) {
      if (state.focusKey === 'untested') {
        focusIds = focusSet(previewDoc, { ids: [...untestedSet] }, nodeKindOf, edgeKindOf);
      } else if (state.focusKey.startsWith('node:')) {
        focusIds = focusSet(previewDoc, { node: state.focusKey.slice(5) }, nodeKindOf, edgeKindOf);
      } else if (state.focusKey.startsWith('edge:')) {
        focusIds = focusSet(previewDoc, { edge: state.focusKey.slice(5) }, nodeKindOf, edgeKindOf);
      }
    }

    // Build arrowhead markers (default + accent + edge kind colors).
    const markerDefs: SVGElement[] = [
      el('marker', { id: 'dg-arr-default', viewBox: '0 0 10 10', refX: 8.5, refY: 5, markerWidth: 7, markerHeight: 7, orient: 'auto-start-reverse' }, [
        el('path', { d: 'M1 1.8 L8.8 5 L1 8.2 Z', class: 'arrow' }),
      ]),
      el('marker', { id: 'dg-arr-open', viewBox: '0 0 10 10', refX: 8.5, refY: 5, markerWidth: 7, markerHeight: 7, orient: 'auto-start-reverse' }, [
        el('path', { d: 'M1.5 2 L8.5 5 L1.5 8', class: 'arrow-open' }),
      ]),
      el('marker', { id: 'dg-arr-hot', viewBox: '0 0 10 10', refX: 8.5, refY: 5, markerWidth: 7.5, markerHeight: 7.5, orient: 'auto-start-reverse' }, [
        el('path', { d: 'M1 1.8 L8.8 5 L1 8.2 Z', class: 'arrow-hot' }),
      ]),
    ];
    for (const es of styles.edges) {
      if (!es.color) continue;
      markerDefs.push(
        el('marker', { id: `dg-arr-k-${es.name}`, viewBox: '0 0 10 10', refX: 8.5, refY: 5, markerWidth: 7, markerHeight: 7, orient: 'auto-start-reverse' }, [
          es.arrow === 'open'
            ? el('path', { d: 'M1.5 2 L8.5 5 L1.5 8', fill: 'none', stroke: es.color, 'stroke-width': 1.6, 'stroke-linecap': 'round', 'stroke-linejoin': 'round' })
            : el('path', { d: 'M1 1.8 L8.8 5 L1 8.2 Z', fill: es.color }),
        ]),
      );
    }
    const defs = el('defs', {}, markerDefs);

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

    // Draw groups outer-first with clean header bands (no truncated headers).
    const mergedGroups: Group[] = [...previewDoc.groups, ...base.groups.filter((g) => removed.has(g.id))];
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
      const maxChars = Math.max(10, Math.floor((r.w - 24) / 7.4));
      const gEl = el('g', { class: clsFor(g.id, 'group'), 'data-id': g.id }, [
        el('rect', { class: 'group-box', x: r.x, y: r.y, width: r.w, height: r.h, rx: 10, ry: 10 }),
        el('path', {
          class: 'group-head-line',
          d: `M${r.x + 1} ${r.y + 28} H${r.x + r.w - 1}`,
        }),
        el('text', { x: r.x + 12, y: r.y + 18 }, [truncate(g.label, maxChars)]),
      ]);
      nextScene.append(gEl);
    }

    if (extra.length > 0) {
      nextScene.append(
        el('text', { class: 'pending-strip', x: 16, y: layout.height + STRIP_GAP - 10 }, [
          'Pending additions (laid out on Apply)',
        ]),
      );
    }

    // Draw edges with rounded orthogonal corners and hover highlighting.
    const mergedEdges: Edge[] = [...previewDoc.edges, ...base.edges.filter((e) => removed.has(e.id))];
    const activeHover = this.hoveredNodeId;
    for (const e of mergedEdges) {
      const elay = layout.edges[e.id];
      let pts = elay?.points;
      if (!pts || pts.length < 2) {
        const fromR = all[e.from];
        const toR = all[e.to];
        if (!fromR || !toR) continue;
        pts = [
          clip(fromR, [toR.x + toR.w / 2, toR.y + toR.h / 2]),
          clip(toR, [fromR.x + fromR.w / 2, fromR.y + fromR.h / 2]),
        ];
      }
      const ek = edgeKindOf(e.id);
      const es = ek ? edgeMap.get(ek) : undefined;
      const bCls = es?.border && es.border !== 'solid' ? ` b-${es.border}` : '';
      const isHot = Boolean(activeHover && (e.from === activeHover || e.to === activeHover));
      const isDim = Boolean(activeHover && !isHot);
      const baseMarker = es?.color
        ? `url(#dg-arr-k-${es.name})`
        : es?.arrow === 'open'
          ? 'url(#dg-arr-open)'
          : 'url(#dg-arr-default)';
      const marker = isHot ? 'url(#dg-arr-hot)' : baseMarker;

      const d = buildRoundedPath(pts, 8);
      const gEdge = el('g', {
        class: `${clsFor(e.id, 'edge')}${bCls}${isHot ? ' ehot' : ''}${isDim ? ' edim' : ''}`,
        'data-id': e.id,
        'data-from': e.from,
        'data-to': e.to,
        style: es?.color ? `--ec: ${es.color}` : undefined,
      });
      gEdge.append(el('path', { class: 'hit', d }));
      gEdge.append(el('path', { class: 'wire', d, 'marker-end': marker, 'data-base-marker': baseMarker }));
      if (e.label) {
        const lbox = elay?.label ?? {
          x: (pts[0]![0] + pts[pts.length - 1]![0]) / 2 - (e.label.length * 6.8 + 12) / 2,
          y: (pts[0]![1] + pts[pts.length - 1]![1]) / 2 - 9,
          w: e.label.length * 6.8 + 12,
          h: 18,
        };
        gEdge.append(
          el('rect', {
            class: 'label-bg',
            x: lbox.x - 2,
            y: lbox.y,
            width: lbox.w + 4,
            height: lbox.h,
            rx: 4,
          }),
        );
        gEdge.append(el('text', { x: lbox.x + lbox.w / 2, y: lbox.y + lbox.h / 2 }, [truncate(e.label, 32)]));
      }
      nextScene.append(gEdge);
    }

    // Draw nodes.
    const mergedNodes: Node[] = [...previewDoc.nodes, ...base.nodes.filter((n) => removed.has(n.id))];
    for (const n of mergedNodes) {
      const r = all[n.id];
      if (!r) continue;
      const kn = nodeKindOf(n.id);
      const ks = kindMap.get(kn) ?? {
        name: 'process',
        meaning: '',
        color: '#8b949e',
        shape: 'rounded',
        border: 'solid',
        fade: 1,
      };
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
        gNode.append(el('text', { class: 'tag', x: r.x + 9, y: r.y + 11 }, [ks.tag!]));
      }
      if (hasIcon) {
        const ix = r.x + (ks.shape === 'hexagon' || ks.shape === 'slanted' ? 18 : 10);
        const iy = textY - 6;
        gNode.append(
          el('g', { transform: `translate(${ix}, ${iy})` }, [
            el('path', { class: 'icon', d: ICONS[ks.icon!]! }),
          ]),
        );
      }

      const displayLabel = isHidden ? (rcAns ? `${rcAns.given} (?)` : '?') : truncate(n.label, 34);
      gNode.append(el('text', { x: textX, y: textY }, [displayLabel]));

      // Subtle code link indicator inset cleanly inside slanted/hexagon corners.
      if (n.src) {
        const dotInset = ks.shape === 'hexagon' || ks.shape === 'slanted' ? 17 : 8;
        gNode.append(
          el('circle', { class: 'dg-src-dot', cx: r.x + r.w - dotInset, cy: r.y + r.h - 7, r: 2.6 }),
        );
      }

      // Coverage indicator at top-right so it never collides with left-entering arrows.
      const covX = ks.shape === 'hexagon' || ks.shape === 'slanted' ? r.x + r.w - 15 : r.x + r.w - 4;
      if (untestedSet.has(n.id)) {
        gNode.append(
          el('g', { class: 'dg-untested', transform: `translate(${covX}, ${r.y + 2})` }, [
            el('circle', { cx: 0, cy: 0, r: 7.5 }),
            el('text', { x: 0, y: 0 }, ['!']),
          ]),
        );
      } else if (coveredMap[n.id] && coveredMap[n.id]!.length > 0 && base.role !== 'tests') {
        gNode.append(
          el('g', { class: 'dg-tested', transform: `translate(${covX}, ${r.y + 2})` }, [
            el('circle', { cx: 0, cy: 0, r: 6.5 }),
            el('path', { d: 'M-2.8 0.2 L-0.8 2.2 L3 -2', class: 'check' }),
          ]),
        );
      }

      nextScene.append(gNode);
    }

    // Decision badges on anchored items (shifted left when a coverage badge already occupies top-right).
    const decisions = base.decisions ?? [];
    if (decisions.length > 0) {
      const spots = badgeSpots(
        decisions.map((d) => d.anchors ?? []),
        (id) => {
          const r = all[id] ?? layout.edges[id]?.label ?? null;
          if (!r) return null;
          const hasCov = untestedSet.has(id) || (Boolean(coveredMap[id]?.length) && base.role !== 'tests');
          return hasCov ? { ...r, w: Math.max(20, r.w - 18) } : r;
        },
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
            [el('circle', { cx: 0, cy: 0, r: 9.5 }), el('text', { x: 0, y: 0 }, [String(spot.n)])],
          ),
        );
      }
    }

    this.svg.replaceChildren(defs, nextScene);
    this.scene = nextScene;
    this.svg.classList.toggle('dim', state.hoverDecision !== null);
    this.svg.classList.toggle('kfocus', focusIds !== null);

    if (isInline) {
      const inlineH = Math.min(480, Math.max(200, Math.ceil(totalH + 24)));
      this.svg.setAttribute('height', String(inlineH));
    } else {
      this.svg.removeAttribute('height');
    }

    if (this.cameraMode === 'default') this.applyDefaultCamera();
    else if (this.cameraMode === 'fit') this.applyFitCamera();
    else this.applyTransform();
  }

  private applyTransform(): void {
    this.scene.setAttribute(
      'transform',
      `translate(${this.camera.tx.toFixed(1)}, ${this.camera.ty.toFixed(1)}) scale(${this.camera.scale.toFixed(4)})`,
    );
    this.callbacks.onZoomChange(this.camera.scale);
    this.updateMinimap();
  }

  private updateMinimap(): void {
    if (!this.state || this.isInline || this.lastRects.width <= 0 || this.lastRects.height <= 0) {
      this.miniWrap.hidden = true;
      return;
    }
    const vw = this.container.clientWidth || 640;
    const vh = this.container.clientHeight || 420;
    const overflows =
      this.lastRects.width * this.camera.scale > vw + 8 ||
      this.lastRects.height * this.camera.scale > vh + 8;
    this.miniWrap.hidden = !overflows;
    if (!overflows) return;

    const pad = 6;
    const mScale = Math.min(
      (MINI_W - pad * 2) / Math.max(1, this.lastRects.width),
      (MINI_H - pad * 2) / Math.max(1, this.lastRects.height),
    );
    const ox = (MINI_W - this.lastRects.width * mScale) / 2;
    const oy = (MINI_H - this.lastRects.height * mScale) / 2;

    const kids: SVGElement[] = [];
    for (const r of Object.values(this.state.layout.groups)) {
      kids.push(
        el('rect', {
          class: 'mini-group',
          x: ox + r.x * mScale,
          y: oy + r.y * mScale,
          width: Math.max(2, r.w * mScale),
          height: Math.max(2, r.h * mScale),
          rx: 2,
        }),
      );
    }
    const kindMap = new Map(this.state.styles.kinds.map((k) => [k.name, k.color]));
    for (const n of this.state.previewDoc.nodes) {
      const r = this.lastRects.all[n.id];
      if (!r) continue;
      const k = this.state.styles.resolved.nodes[n.id] ?? 'process';
      const color = kindMap.get(k) ?? '#8b949e';
      kids.push(
        el('rect', {
          x: ox + r.x * mScale,
          y: oy + r.y * mScale,
          width: Math.max(3, r.w * mScale),
          height: Math.max(2.5, r.h * mScale),
          rx: 1,
          fill: color,
          opacity: this.state.selection.includes(n.id) ? '1' : '0.75',
        }),
      );
    }

    // Current viewport rectangle in minimap coordinates.
    const worldLeft = -this.camera.tx / this.camera.scale;
    const worldTop = -this.camera.ty / this.camera.scale;
    const worldW = vw / this.camera.scale;
    const worldH = vh / this.camera.scale;
    kids.push(
      el('rect', {
        class: 'mini-view',
        x: ox + worldLeft * mScale,
        y: oy + worldTop * mScale,
        width: Math.max(8, worldW * mScale),
        height: Math.max(6, worldH * mScale),
        rx: 2,
      }),
    );

    this.miniSvg.replaceChildren(...kids);
  }

  private updateHoverFocus(nodeId: string | null): void {
    if (this.hoveredNodeId === nodeId) return;
    this.hoveredNodeId = nodeId;
    const edges = this.scene.querySelectorAll('.edge');
    edges.forEach((edgeEl) => {
      const wire = edgeEl.querySelector('.wire');
      const baseMarker = wire?.getAttribute('data-base-marker');
      if (!nodeId) {
        edgeEl.classList.remove('ehot', 'edim');
        if (wire && baseMarker) wire.setAttribute('marker-end', baseMarker);
      } else {
        const hot =
          edgeEl.getAttribute('data-from') === nodeId || edgeEl.getAttribute('data-to') === nodeId;
        edgeEl.classList.toggle('ehot', hot);
        edgeEl.classList.toggle('edim', !hot);
        if (wire && baseMarker) {
          wire.setAttribute('marker-end', hot ? 'url(#dg-arr-hot)' : baseMarker);
        }
      }
    });
  }

  private itemAt(target: EventTarget | null): string | null {
    const node = target instanceof Element ? target.closest('[data-id]') : null;
    return node?.getAttribute('data-id') ?? null;
  }

  private badgeAt(target: EventTarget | null): number | null {
    const node = target instanceof Element ? target.closest('[data-badge]') : null;
    const raw = node?.getAttribute('data-badge');
    return raw ? Number(raw) : null;
  }

  private bindMinimapInteractions(): void {
    let dragging = false;
    const jump = (ev: PointerEvent) => {
      const rect = this.miniSvg.getBoundingClientRect();
      const mx = ev.clientX - rect.left;
      const my = ev.clientY - rect.top;
      const vw = this.container.clientWidth || 640;
      const vh = this.container.clientHeight || 420;
      const next = minimapPointToCamera(
        mx,
        my,
        MINI_W,
        MINI_H,
        this.lastRects.width,
        this.lastRects.height,
        vw,
        vh,
        this.camera.scale,
      );
      this.camera.tx = next.tx;
      this.camera.ty = next.ty;
      this.cameraMode = 'manual';
      this.applyTransform();
    };
    this.miniSvg.addEventListener('pointerdown', (ev) => {
      ev.stopPropagation();
      dragging = true;
      this.miniSvg.setPointerCapture(ev.pointerId);
      jump(ev);
    });
    this.miniSvg.addEventListener('pointermove', (ev) => {
      if (!dragging) return;
      ev.stopPropagation();
      jump(ev);
    });
    this.miniSvg.addEventListener('pointerup', (ev) => {
      if (!dragging) return;
      ev.stopPropagation();
      dragging = false;
    });
  }

  private bindInteractions(): void {
    let dragMode: 'none' | 'pan' | 'box' = 'none';
    let spaceDown = false;
    let startX = 0;
    let startY = 0;
    let startTx = 0;
    let startTy = 0;
    let moved = false;
    let boxEl: SVGRectElement | null = null;

    window.addEventListener('keydown', (ev) => {
      if (ev.code === 'Space' && !(ev.target instanceof HTMLInputElement || ev.target instanceof HTMLTextAreaElement)) {
        spaceDown = true;
        this.container.classList.add('space-pan');
      }
    });
    window.addEventListener('keyup', (ev) => {
      if (ev.code === 'Space') {
        spaceDown = false;
        this.container.classList.remove('space-pan');
      }
    });

    const toSvgCoords = (ev: PointerEvent) => {
      const rect = this.svg.getBoundingClientRect();
      return {
        x: (ev.clientX - rect.left - this.camera.tx) / this.camera.scale,
        y: (ev.clientY - rect.top - this.camera.ty) / this.camera.scale,
      };
    };

    this.svg.addEventListener('pointerdown', (ev) => {
      if (ev.button !== 0 && ev.button !== 1) return;
      startX = ev.clientX;
      startY = ev.clientY;
      startTx = this.camera.tx;
      startTy = this.camera.ty;
      moved = false;

      if (ev.button === 1 || spaceDown) {
        dragMode = 'pan';
        this.container.classList.add('panning');
      } else if (ev.shiftKey && !this.itemAt(ev.target)) {
        dragMode = 'box';
        const pt = toSvgCoords(ev);
        boxEl = document.createElementNS(SVG_NS, 'rect');
        boxEl.setAttribute('class', 'box-select');
        boxEl.setAttribute('x', String(pt.x));
        boxEl.setAttribute('y', String(pt.y));
        boxEl.setAttribute('width', '0');
        boxEl.setAttribute('height', '0');
        this.scene.append(boxEl);
      } else {
        // Allow click-drag panning from anywhere once pointer moves > 4 px.
        dragMode = 'pan';
      }
      this.svg.setPointerCapture(ev.pointerId);
    });

    this.svg.addEventListener('pointermove', (ev) => {
      if (dragMode === 'pan') {
        const dx = ev.clientX - startX;
        const dy = ev.clientY - startY;
        if (!moved && Math.hypot(dx, dy) > 4) {
          moved = true;
          this.container.classList.add('panning');
        }
        if (moved) {
          this.camera.tx = startTx + dx;
          this.camera.ty = startTy + dy;
          this.cameraMode = 'manual';
          this.applyTransform();
        }
        return;
      }
      if (dragMode === 'box' && boxEl) {
        moved = true;
        const rect = this.svg.getBoundingClientRect();
        const x0 = (startX - rect.left - this.camera.tx) / this.camera.scale;
        const y0 = (startY - rect.top - this.camera.ty) / this.camera.scale;
        const x1 = (ev.clientX - rect.left - this.camera.tx) / this.camera.scale;
        const y1 = (ev.clientY - rect.top - this.camera.ty) / this.camera.scale;
        boxEl.setAttribute('x', String(Math.min(x0, x1)));
        boxEl.setAttribute('y', String(Math.min(y0, y1)));
        boxEl.setAttribute('width', String(Math.abs(x1 - x0)));
        boxEl.setAttribute('height', String(Math.abs(y1 - y0)));
        return;
      }
      const badge = this.badgeAt(ev.target);
      const item = badge === null ? this.itemAt(ev.target) : null;
      const isNode = Boolean(item && this.state?.previewDoc.nodes.some((n) => n.id === item));
      this.updateHoverFocus(isNode ? item : null);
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
          this.callbacks.onSelect(hits(this.lastRects.all, box));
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
      this.updateHoverFocus(null);
      this.callbacks.onBadgeHover(null);
      this.callbacks.onHoverItem(ev, null, null);
    });

    // Smooth 2D trackpad/wheel panning and cursor-anchored pinch/Ctrl zoom.
    this.svg.addEventListener(
      'wheel',
      (ev) => {
        ev.preventDefault();
        if (ev.ctrlKey || ev.metaKey) {
          const rect = this.container.getBoundingClientRect();
          const factor = Math.exp(-ev.deltaY * 0.0045);
          this.zoom(factor, { x: ev.clientX - rect.left, y: ev.clientY - rect.top });
        } else {
          const dx = ev.shiftKey && ev.deltaX === 0 ? ev.deltaY : ev.deltaX;
          const dy = ev.shiftKey && ev.deltaX === 0 ? 0 : ev.deltaY;
          this.camera.tx -= dx;
          this.camera.ty -= dy;
          this.cameraMode = 'manual';
          this.applyTransform();
        }
      },
      { passive: false },
    );
  }
}
