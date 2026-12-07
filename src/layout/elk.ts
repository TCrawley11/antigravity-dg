import ELKModule from 'elkjs/lib/elk.bundled.js';
import { DgError } from '../core/types.ts';
import type { Doc, EdgeLayout, Group, Layout, Node, Rect, ResolvedStyles } from '../core/types.ts';

interface ElkInstance {
  layout(graph: unknown): Promise<unknown>;
}
type ElkCtor = new () => ElkInstance;
const ELK = (
  (ELKModule as unknown as { default?: ElkCtor }).default ?? (ELKModule as unknown as ElkCtor)
);

const ICON_SPACE = 18;
const TAG_SPACE = 12;
const CHAR_WIDTH = 7.4;
const EDGE_CHAR_WIDTH = 6.5;
const PAD = 8;

interface ElkNode {
  id: string;
  width?: number;
  height?: number;
  x?: number;
  y?: number;
  labels?: Array<{ text: string; width: number; height: number }>;
  children?: ElkNode[];
  layoutOptions?: Record<string, string>;
}

interface ElkEdge {
  id: string;
  sources: string[];
  targets: string[];
  labels?: Array<{ text: string; width: number; height: number; x?: number; y?: number }>;
  sections?: Array<{
    startPoint: { x: number; y: number };
    endPoint: { x: number; y: number };
    bendPoints?: Array<{ x: number; y: number }>;
  }>;
}

interface ElkGraph {
  id: string;
  layoutOptions: Record<string, string>;
  children: ElkNode[];
  edges: ElkEdge[];
}

const elk = new ELK();

function estimateNodeSize(node: Node, styles: ResolvedStyles): { width: number; height: number } {
  const kindName = styles.resolved.nodes[node.id] ?? 'process';
  const ks = styles.kinds.find((k) => k.name === kindName);
  const labelText = node.label.length > 24 ? `${node.label.slice(0, 23)}…` : node.label;
  const iconExtra = ks?.icon ? ICON_SPACE : 0;
  const shapeExtra = ks?.shape === 'hexagon' || ks?.shape === 'slanted' ? 24 : 0;
  const tagExtra = ks?.tag ? TAG_SPACE : 0;
  const width = Math.round(Math.min(260, Math.max(76, labelText.length * CHAR_WIDTH + 28 + iconExtra + shapeExtra)));
  const height = 40 + tagExtra;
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
    const labelW = Math.round(Math.max(80, g.label.length * 7.2 + 24));
    return {
      id: g.id,
      labels: [{ text: g.label, width: labelW, height: 18 }],
      children: [...childGroups, ...childNodes],
      layoutOptions: {
        'elk.padding': '[top=30,left=14,bottom=14,right=14]',
        'elk.nodeLabels.placement': 'INSIDE V_TOP H_LEFT',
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
      'elk.layered.spacing.nodeNodeBetweenLayers': '48',
      'elk.spacing.nodeNode': '26',
      'elk.spacing.edgeNode': '18',
      'elk.spacing.edgeEdge': '12',
      'elk.padding': `[top=${PAD},left=${PAD},bottom=${PAD},right=${PAD}]`,
    },
    children: buildGroupTree(doc, styles),
    edges: doc.edges.map((e) => {
      const edge: ElkEdge = { id: e.id, sources: [e.from], targets: [e.to] };
      if (e.label) {
        edge.labels = [
          {
            text: e.label,
            width: Math.round(Math.max(24, e.label.length * EDGE_CHAR_WIDTH + 10)),
            height: 16,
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

  const walk = (children: ElkNode[] | undefined, ox: number, oy: number) => {
    for (const child of children ?? []) {
      const x = Math.round(ox + (child.x ?? 0));
      const y = Math.round(oy + (child.y ?? 0));
      const w = Math.round(child.width ?? 0);
      const h = Math.round(child.height ?? 0);
      if (groupIds.has(child.id)) {
        groups[child.id] = { x, y, w, h };
        offsets.set(child.id, { x, y });
        walk(child.children, x, y);
      } else {
        nodes[child.id] = { x, y, w, h };
      }
    }
  };
  walk(laid.children, 0, 0);

  const edges: Record<string, EdgeLayout> = {};
  for (const e of laid.edges ?? []) {
    const points: [number, number][] = [];
    for (const sec of e.sections ?? []) {
      points.push([Math.round(sec.startPoint.x), Math.round(sec.startPoint.y)]);
      for (const bp of sec.bendPoints ?? []) {
        points.push([Math.round(bp.x), Math.round(bp.y)]);
      }
      points.push([Math.round(sec.endPoint.x), Math.round(sec.endPoint.y)]);
    }
    const firstLabel = e.labels?.[0];
    const label: Rect | null =
      firstLabel && firstLabel.x !== undefined && firstLabel.y !== undefined
        ? {
            x: Math.round(firstLabel.x),
            y: Math.round(firstLabel.y),
            w: Math.round(firstLabel.width),
            h: Math.round(firstLabel.height),
          }
        : null;
    edges[e.id] = { points, label };
  }

  const width = Math.round((laid as unknown as { width?: number }).width ?? 0);
  const height = Math.round((laid as unknown as { height?: number }).height ?? 0);
  return { width, height, groups, nodes, edges };
}
