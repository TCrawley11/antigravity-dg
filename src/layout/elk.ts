import ELKModule from 'elkjs/lib/elk.bundled.js';
import { DgError } from '../core/types.ts';
import type { Doc, EdgeLayout, Group, Layout, Node, Rect, ResolvedStyles } from '../core/types.ts';

interface ElkInstance {
  layout(graph: unknown): Promise<unknown>;
}
type ElkCtor = new () => ElkInstance;
const ELK =
  (ELKModule as unknown as { default?: ElkCtor }).default ?? (ELKModule as unknown as ElkCtor);

const ICON_SPACE = 20;
const TAG_SPACE = 14;
const CHAR_WIDTH = 7.8;
const GROUP_CHAR_WIDTH = 7.6;
const EDGE_CHAR_WIDTH = 6.8;
const CANVAS_PAD = 24;

interface ElkNode {
  id: string;
  width?: number;
  height?: number;
  x?: number;
  y?: number;
  children?: ElkNode[];
  edges?: ElkEdge[];
  layoutOptions?: Record<string, string>;
}

interface ElkEdge {
  id: string;
  sources: string[];
  targets: string[];
  container?: string;
  labels?: Array<{ text: string; width: number; height: number; x?: number; y?: number }>;
  sections?: Array<{
    startPoint: { x: number; y: number };
    endPoint: { x: number; y: number };
    bendPoints?: Array<{ x: number; y: number }>;
  }>;
}

interface ElkGraph {
  id: string;
  width?: number;
  height?: number;
  layoutOptions: Record<string, string>;
  children: ElkNode[];
  edges: ElkEdge[];
}

const elk = new ELK();

function estimateNodeSize(node: Node, styles: ResolvedStyles): { width: number; height: number } {
  const kindName = styles.resolved.nodes[node.id] ?? 'process';
  const ks = styles.kinds.find((k) => k.name === kindName);
  const labelText = node.label.length > 34 ? `${node.label.slice(0, 33)}…` : node.label;
  const iconExtra = ks?.icon ? ICON_SPACE : 0;
  const shapeExtra = ks?.shape === 'hexagon' || ks?.shape === 'slanted' ? 28 : 0;
  const tagExtra = ks?.tag ? TAG_SPACE : 0;
  const width = Math.round(
    Math.min(310, Math.max(96, labelText.length * CHAR_WIDTH + 34 + iconExtra + shapeExtra)),
  );
  const height = 44 + tagExtra;
  return { width, height };
}

function buildGroupTree(doc: Doc, styles: ResolvedStyles): ElkNode[] {
  const groupsByParent = new Map<string | undefined, Group[]>();
  for (const g of doc.groups) {
    const list = groupsByParent.get(g.parent) ?? [];
    list.push(g);
    groupsByParent.set(g.parent, list);
  }

  const nodesByGroup = new Map<string | undefined, Node[]>();
  for (const n of doc.nodes) {
    const list = nodesByGroup.get(n.group) ?? [];
    list.push(n);
    nodesByGroup.set(n.group, list);
  }

  const buildNode = (n: Node): ElkNode => {
    const { width, height } = estimateNodeSize(n, styles);
    return { id: n.id, width, height };
  };

  const buildGroup = (g: Group): ElkNode => {
    const childGroups = (groupsByParent.get(g.id) ?? []).map(buildGroup);
    const childNodes = (nodesByGroup.get(g.id) ?? []).map(buildNode);
    // Reserve header room via top padding + MINIMUM_SIZE rather than an ELK label box,
    // which otherwise shifts child nodes right by the full group label width.
    const minW = Math.round(Math.max(150, Math.min(540, g.label.length * GROUP_CHAR_WIDTH + 36)));
    return {
      id: g.id,
      children: [...childGroups, ...childNodes],
      layoutOptions: {
        'elk.padding': '[top=38,left=20,bottom=20,right=20]',
        'elk.nodeSize.constraints': 'MINIMUM_SIZE',
        'elk.nodeSize.minimum': `(${minW}, 76)`,
        'elk.contentAlignment': 'V_CENTER H_LEFT',
      },
    };
  };

  return [
    ...(groupsByParent.get(undefined) ?? []).map(buildGroup),
    ...(nodesByGroup.get(undefined) ?? []).map(buildNode),
  ];
}

export async function computeLayout(doc: Doc, styles: ResolvedStyles): Promise<Layout> {
  if (doc.nodes.length === 0 && doc.groups.length === 0) {
    return { width: 0, height: 0, groups: {}, nodes: {}, edges: {} };
  }

  const graph: ElkGraph = {
    id: 'root',
    layoutOptions: {
      'elk.algorithm': 'layered',
      'elk.direction': doc.direction,
      'elk.hierarchyHandling': 'INCLUDE_CHILDREN',
      'elk.edgeRouting': 'ORTHOGONAL',
      'elk.layered.spacing.nodeNodeBetweenLayers': '60',
      'elk.spacing.nodeNode': '28',
      'elk.spacing.edgeNode': '22',
      'elk.spacing.edgeEdge': '14',
      'elk.spacing.edgeLabel': '8',
      'elk.layered.nodePlacement.strategy': 'NETWORK_SIMPLEX',
      'elk.separateConnectedComponents': 'true',
      'elk.spacing.componentComponent': '44',
      'elk.padding': `[top=${CANVAS_PAD},left=${CANVAS_PAD},bottom=${CANVAS_PAD},right=${CANVAS_PAD}]`,
    },
    children: buildGroupTree(doc, styles),
    edges: doc.edges.map((e) => {
      const edge: ElkEdge = { id: e.id, sources: [e.from], targets: [e.to] };
      if (e.label) {
        const text = e.label.length > 32 ? `${e.label.slice(0, 31)}…` : e.label;
        edge.labels = [
          {
            text,
            width: Math.round(Math.max(28, text.length * EDGE_CHAR_WIDTH + 14)),
            height: 18,
          },
        ];
      }
      return edge;
    }),
  };

  let laid: ElkGraph;
  try {
    laid = (await elk.layout(graph as never)) as unknown as ElkGraph;
  } catch (err) {
    throw new DgError('render_failed', `dg: layout failed: ${(err as Error).message}`);
  }

  const groupIds = new Set(doc.groups.map((g) => g.id));
  const groups: Record<string, Rect> = {};
  const nodes: Record<string, Rect> = {};
  const offsets = new Map<string, { x: number; y: number }>();
  offsets.set('root', { x: 0, y: 0 });

  const collectedEdges: Array<{ edge: ElkEdge; fallbackContainer: string }> = [];

  const walk = (children: ElkNode[] | undefined, ox: number, oy: number) => {
    for (const child of children ?? []) {
      const x = Math.round(ox + (child.x ?? 0));
      const y = Math.round(oy + (child.y ?? 0));
      const w = Math.round(child.width ?? 0);
      const h = Math.round(child.height ?? 0);
      if (groupIds.has(child.id)) {
        groups[child.id] = { x, y, w, h };
        offsets.set(child.id, { x, y });
        for (const nestedEdge of child.edges ?? []) {
          collectedEdges.push({ edge: nestedEdge, fallbackContainer: child.id });
        }
        walk(child.children, x, y);
      } else {
        nodes[child.id] = { x, y, w, h };
      }
    }
  };
  walk(laid.children, 0, 0);

  for (const topEdge of laid.edges ?? []) {
    collectedEdges.push({ edge: topEdge, fallbackContainer: 'root' });
  }

  const edges: Record<string, EdgeLayout> = {};
  for (const { edge: e, fallbackContainer } of collectedEdges) {
    // ELK outputs edge sections & labels relative to `edge.container` when hierarchyHandling is enabled.
    const containerId = e.container ?? fallbackContainer;
    const off = offsets.get(containerId) ?? { x: 0, y: 0 };
    const points: [number, number][] = [];
    for (const sec of e.sections ?? []) {
      points.push([Math.round(sec.startPoint.x + off.x), Math.round(sec.startPoint.y + off.y)]);
      for (const bp of sec.bendPoints ?? []) {
        points.push([Math.round(bp.x + off.x), Math.round(bp.y + off.y)]);
      }
      points.push([Math.round(sec.endPoint.x + off.x), Math.round(sec.endPoint.y + off.y)]);
    }
    const firstLabel = e.labels?.[0];
    const label: Rect | null =
      firstLabel && firstLabel.x !== undefined && firstLabel.y !== undefined
        ? {
            x: Math.round(firstLabel.x + off.x),
            y: Math.round(firstLabel.y + off.y),
            w: Math.round(firstLabel.width),
            h: Math.round(firstLabel.height),
          }
        : null;
    edges[e.id] = { points, label };
  }

  // Normalize coordinates if any self-loop/back-edge routed above/left of CANVAS_PAD.
  let minX = Infinity;
  let minY = Infinity;
  for (const r of [...Object.values(groups), ...Object.values(nodes)]) {
    if (r.x < minX) minX = r.x;
    if (r.y < minY) minY = r.y;
  }
  for (const e of Object.values(edges)) {
    for (const [px, py] of e.points) {
      if (px < minX) minX = px;
      if (py < minY) minY = py;
    }
    if (e.label) {
      if (e.label.x < minX) minX = e.label.x;
      if (e.label.y < minY) minY = e.label.y;
    }
  }
  const shiftX = Number.isFinite(minX) && minX < CANVAS_PAD ? Math.ceil(CANVAS_PAD - minX) : 0;
  const shiftY = Number.isFinite(minY) && minY < CANVAS_PAD ? Math.ceil(CANVAS_PAD - minY) : 0;
  if (shiftX > 0 || shiftY > 0) {
    for (const r of [...Object.values(groups), ...Object.values(nodes)]) {
      r.x += shiftX;
      r.y += shiftY;
    }
    for (const e of Object.values(edges)) {
      e.points = e.points.map(([px, py]) => [px + shiftX, py + shiftY]);
      if (e.label) {
        e.label.x += shiftX;
        e.label.y += shiftY;
      }
    }
  }

  // Compute exact outer bounds across every node, group, edge point, and edge label.
  let maxX = Math.round((laid.width ?? 0) + shiftX);
  let maxY = Math.round((laid.height ?? 0) + shiftY);
  for (const r of [...Object.values(groups), ...Object.values(nodes)]) {
    if (r.x + r.w + CANVAS_PAD > maxX) maxX = r.x + r.w + CANVAS_PAD;
    if (r.y + r.h + CANVAS_PAD > maxY) maxY = r.y + r.h + CANVAS_PAD;
  }
  for (const e of Object.values(edges)) {
    for (const [px, py] of e.points) {
      if (px + CANVAS_PAD > maxX) maxX = px + CANVAS_PAD;
      if (py + CANVAS_PAD > maxY) maxY = py + CANVAS_PAD;
    }
    if (e.label) {
      if (e.label.x + e.label.w + CANVAS_PAD > maxX) maxX = e.label.x + e.label.w + CANVAS_PAD;
      if (e.label.y + e.label.h + CANVAS_PAD > maxY) maxY = e.label.y + e.label.h + CANVAS_PAD;
    }
  }

  return { width: maxX, height: maxY, groups, nodes, edges };
}
