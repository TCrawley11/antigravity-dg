import type { Change, DecideAnswer, Doc, Edge, Group, Node, Op, Rect } from '../core/types.ts';

const ID_RE = /^[A-Za-z0-9_-]{1,64}$/;

export function isValidId(id: string): boolean {
  return ID_RE.test(id) && id !== 'root';
}

export function suggestId(label: string, taken: Set<string>): string {
  const base =
    label
      .toLowerCase()
      .normalize('NFKD')
      .replace(/[^a-z0-9_-]+/g, '-')
      .replace(/-+/g, '-')
      .replace(/^-|-$/g, '')
      .slice(0, 32) || 'item';
  let id = base === 'root' ? 'root-1' : base;
  for (let n = 2; taken.has(id); n++) id = `${base}-${n}`;
  return id;
}

export function normalizeAnswer(s: string): string {
  return s
    .toLowerCase()
    .normalize('NFKD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/[^a-z0-9]+/g, ' ')
    .trim();
}

export function editDistance(a: string, b: string): number {
  let prev = Array.from({ length: b.length + 1 }, (_, j) => j);
  for (let i = 1; i <= a.length; i++) {
    const cur = [i];
    for (let j = 1; j <= b.length; j++) {
      const cost = a[i - 1] === b[j - 1] ? 0 : 1;
      cur[j] = Math.min(prev[j]! + 1, cur[j - 1]! + 1, prev[j - 1]! + cost);
    }
    prev = cur;
  }
  return prev[b.length]!;
}

export function checkAnswer(expected: string, given: string): 'correct' | 'close' | 'wrong' {
  const want = normalizeAnswer(expected);
  const got = normalizeAnswer(given);
  if (!got) return 'wrong';
  if (want === got || want.replace(/ /g, '') === got.replace(/ /g, '')) return 'correct';
  const allowed = Math.max(1, Math.floor(want.length / 6));
  return editDistance(want, got) <= allowed ? 'close' : 'wrong';
}

export function describeOp(op: Op): string {
  const q = (s: string) => JSON.stringify(s);
  switch (op.op) {
    case 'rename':
      return `rename ${op.id} to ${q(op.label)}`;
    case 'add':
      return `add node ${op.id} ${q(op.label)}${op.group ? ` in ${op.group}` : ''}`;
    case 'group':
      return `add group ${op.id} ${q(op.label)}${op.parent ? ` in ${op.parent}` : ''}`;
    case 'del':
      return `delete ${op.id}`;
    case 'link':
      return `link ${op.from} -> ${op.to}${op.label ? ` ${q(op.label)}` : ''}`;
    case 'unlink':
      return `remove edge ${op.edge}`;
    case 'move':
      return `move ${op.id} to ${op.to ?? 'the top level'}`;
    case 'note':
      return op.text ? `note on ${op.id}: ${q(op.text)}` : `clear note on ${op.id}`;
    case 'kind':
      return op.kind ? `make ${op.id} a ${op.kind}` : `kind of ${op.id} from its src`;
  }
}

export function placeStrip(
  items: Array<{ id: string; w: number; h: number }>,
  width: number,
  top: number,
): Record<string, Rect> {
  const out: Record<string, Rect> = {};
  const gap = 14;
  let x = gap;
  let y = top;
  let rowH = 0;
  for (const it of items) {
    if (x > gap && x + it.w > Math.max(width, it.w + 2 * gap)) {
      x = gap;
      y += rowH + gap;
      rowH = 0;
    }
    out[it.id] = { x, y, w: it.w, h: it.h };
    x += it.w + gap;
    rowH = Math.max(rowH, it.h);
  }
  return out;
}

export function hits(rects: Record<string, Rect>, box: Rect): string[] {
  return Object.keys(rects).filter((id) => {
    const r = rects[id]!;
    return r.x < box.x + box.w && box.x < r.x + r.w && r.y < box.y + box.h && box.y < r.y + r.h;
  });
}

export interface DecideItemState {
  picks: number[];
  other: string | null;
  skip: boolean;
}

export function togglePick(
  item: DecideItemState,
  multi: boolean,
  k: number | 'other' | 'skip',
): DecideItemState {
  if (k === 'skip') return { picks: [], other: null, skip: true };
  if (!multi) {
    return k === 'other'
      ? { picks: [], other: item.other ?? '', skip: false }
      : { picks: [k], other: null, skip: false };
  }
  if (k === 'other') return { picks: item.picks, other: item.other === null ? '' : null, skip: false };
  const picks = item.picks.includes(k)
    ? item.picks.filter((x) => x !== k)
    : [...item.picks, k].sort((a, b) => a - b);
  return { picks, other: item.other, skip: false };
}

export function decideAnswers(items: DecideItemState[]): DecideAnswer[] {
  const out: DecideAnswer[] = [];
  items.forEach((it, i) => {
    if (it.skip) return;
    const other = it.other === null ? '' : it.other.replace(/\s+/g, ' ').trim();
    if (!it.picks.length && !other) return;
    out.push(other ? { decision: i + 1, picks: it.picks, other } : { decision: i + 1, picks: it.picks });
  });
  return out;
}

export function changeSummary(
  changes: Change[],
  describe: (id: string) => { label: string; edge: boolean },
): string {
  const sign: Record<Change['kind'], string> = { added: '+', modified: '~', removed: '-' };
  const seen = new Set<string>();
  const items: string[] = [];
  const links: Record<Change['kind'], number> = { added: 0, modified: 0, removed: 0 };
  for (const c of changes) {
    if (seen.has(c.id)) continue;
    seen.add(c.id);
    const d = describe(c.id);
    if (d.edge) links[c.kind] += 1;
    else items.push(`${sign[c.kind]}${d.label}`);
  }
  for (const kind of ['added', 'modified', 'removed'] as const) {
    const n = links[kind];
    if (n) items.push(`${sign[kind]}${n} link${n > 1 ? 's' : ''}`);
  }
  return items.join(' ');
}

export function badgeSpots(
  anchors: string[][],
  rectOf: (id: string) => Rect | null,
): Array<{ n: number; id: string; x: number; y: number }> {
  const used = new Map<string, number>();
  const out: Array<{ n: number; id: string; x: number; y: number }> = [];
  for (let i = 0; i < anchors.length; i++) {
    for (const id of anchors[i]!) {
      const r = rectOf(id);
      if (!r) continue;
      const j = used.get(id) ?? 0;
      used.set(id, j + 1);
      out.push({ n: i + 1, id, x: r.x + r.w - 2 - j * 20, y: r.y + 1 });
    }
  }
  return out;
}

export function nodeKind(
  node: Pick<Node, 'id' | 'kind'>,
  known: Set<string>,
  auto: Record<string, string>,
  fallback: string,
): string {
  if (node.kind) return known.has(node.kind) ? node.kind : fallback;
  return auto[node.id] ?? fallback;
}

export function untested(
  doc: Pick<Doc, 'nodes' | 'edges'>,
  kindOf: (id: string) => string,
  needsTests: Set<string>,
  covers: Set<string>,
): string[] {
  const covered = new Set(doc.edges.filter((e) => e.kind && covers.has(e.kind)).map((e) => e.to));
  if (!doc.edges.some((e) => e.kind && covers.has(e.kind))) return [];
  return doc.nodes.filter((n) => needsTests.has(kindOf(n.id)) && !covered.has(n.id)).map((n) => n.id);
}

export function focusSet(
  doc: Pick<Doc, 'nodes' | 'edges'>,
  focus: { node?: string; edge?: string; ids?: string[] },
  nodeKindOf: (id: string) => string,
  edgeKindOf: (id: string) => string | null,
): Set<string> {
  const on = new Set<string>();
  if (focus.edge) {
    for (const e of doc.edges) {
      if (edgeKindOf(e.id) === focus.edge) {
        on.add(e.id);
        on.add(e.from);
        on.add(e.to);
      }
    }
    return on;
  }
  for (const n of doc.nodes) {
    if (focus.ids ? focus.ids.includes(n.id) : nodeKindOf(n.id) === focus.node) on.add(n.id);
  }
  for (const e of doc.edges) {
    if (on.has(e.from) || on.has(e.to)) on.add(e.id);
  }
  return on;
}

/**
 * Resolves a node's `src` field (`path/from/root.ext:line`) against `workspaceRoot` into a
 * `file:///` URI for Antigravity's `com.google.antigravity/toggle-aux-pane` (`fileView`).
 */
export function resolveSourceUri(
  workspaceRoot: string,
  src: string,
): { uri: string; path: string; line?: number } | null {
  const trimmed = src.trim();
  if (!trimmed || !workspaceRoot) return null;
  const lineMatch = /^(.*?):(\d+)(?::\d+)?$/.exec(trimmed);
  const relPath = (lineMatch ? lineMatch[1]! : trimmed).replace(/\\/g, '/').replace(/^\/+/, '');
  if (!relPath || relPath.includes('..')) return null;
  const line = lineMatch ? Number(lineMatch[2]) : undefined;
  const cleanRoot = workspaceRoot.replace(/\\/g, '/').replace(/\/+$/, '');
  const absPath = `${cleanRoot}/${relPath}`;
  const encoded = absPath
    .split('/')
    .map((seg) => encodeURIComponent(seg))
    .join('/');
  const uri = `file://${encoded.startsWith('/') ? encoded : `/${encoded}`}`;
  return line !== undefined ? { uri, path: relPath, line } : { uri, path: relPath };
}

/**
 * Formats selected diagram items into a concise context block for `app.updateModelContext()`.
 */
export function formatSelectionContext(doc: Doc, selection: string[]): string | null {
  if (selection.length === 0) return null;
  const labelOf = (id: string): string => {
    const item: Node | Group | Edge | undefined =
      doc.nodes.find((n) => n.id === id) ??
      doc.groups.find((g) => g.id === id) ??
      doc.edges.find((e) => e.id === id);
    return item?.label ?? id;
  };
  const lines: string[] = [
    `Diagram selection: ${doc.id}@${doc.version} "${doc.title}" [${selection.join(',')}]`,
  ];
  for (const id of selection) {
    const node = doc.nodes.find((n) => n.id === id);
    if (node) {
      const meta: string[] = [];
      if (node.kind) meta.push(`kind=${node.kind}`);
      if (node.src) meta.push(`src=${node.src}`);
      if (node.note) meta.push(`note=${JSON.stringify(node.note)}`);
      lines.push(`- node ${node.id} "${node.label}"${meta.length ? ` (${meta.join(', ')})` : ''}`);
      continue;
    }
    const group = doc.groups.find((g) => g.id === id);
    if (group) {
      lines.push(`- group ${group.id} "${group.label}"`);
      continue;
    }
    const edge = doc.edges.find((e) => e.id === id);
    if (edge) {
      lines.push(
        `- edge ${edge.id}: ${edge.from} "${labelOf(edge.from)}" -> ${edge.to} "${labelOf(edge.to)}"${edge.label ? ` "${edge.label}"` : ''}`,
      );
    }
  }
  return lines.join('\n');
}
