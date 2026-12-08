import { DgError } from './types.ts';
import type { DiagramRole, Direction, Doc, Edge, Group, Node } from './types.ts';

const ID_RE = /^[A-Za-z0-9_-]{1,64}$/;

export const MAX_RENDER_BYTES = 512 * 1024;
export const MAX_DECISIONS = 9;
export const MIN_OPTIONS = 2;
export const MAX_OPTIONS = 6;

export function isValidId(id: string): boolean {
  return ID_RE.test(id) && id !== 'root';
}

export function assertValidId(id: string, label = 'id'): void {
  if (!isValidId(id)) {
    throw new DgError('bad_input', `invalid ${label} "${id}" (1-64 chars of [A-Za-z0-9_-], never "root")`);
  }
}

export function cloneDoc(doc: Doc): Doc {
  return structuredClone(doc);
}

export type ItemKind = 'node' | 'group' | 'edge';

export function itemKindOf(doc: Doc, id: string): ItemKind | null {
  if (doc.nodes.some((n) => n.id === id)) return 'node';
  if (doc.groups.some((g) => g.id === id)) return 'group';
  if (doc.edges.some((e) => e.id === id)) return 'edge';
  return null;
}

export function findItem(doc: Doc, id: string): Node | Group | Edge | null {
  return (
    doc.nodes.find((n) => n.id === id) ??
    doc.groups.find((g) => g.id === id) ??
    doc.edges.find((e) => e.id === id) ??
    null
  );
}

export function allIds(doc: Doc): Set<string> {
  const ids = new Set<string>();
  for (const g of doc.groups) ids.add(g.id);
  for (const n of doc.nodes) ids.add(n.id);
  for (const e of doc.edges) ids.add(e.id);
  return ids;
}

export function nextEdgeId(doc: Doc): string {
  const taken = allIds(doc);
  let n = 1;
  while (taken.has(`e${n}`)) n++;
  return `e${n}`;
}

export function labelOf(doc: Doc, id: string): string {
  const item = findItem(doc, id);
  if (!item) return id;
  return item.label ?? id;
}

export function normalizeDirection(raw: string | undefined): Direction {
  if (!raw) return 'RIGHT';
  const upper = raw.toUpperCase();
  if (upper === 'RIGHT' || upper === 'DOWN') return upper;
  throw new DgError('bad_input', `invalid direction "${raw}" (expected RIGHT or DOWN)`);
}

export function normalizeRole(raw: string | undefined): DiagramRole | undefined {
  if (!raw) return undefined;
  const lower = raw.toLowerCase();
  if (lower === 'architecture' || lower === 'tests') return lower;
  throw new DgError('bad_input', `invalid role "${raw}" (expected "architecture" or "tests")`);
}

export function createEmptyDoc(
  id: string,
  title: string,
  direction: Direction = 'RIGHT',
  options?: { role?: DiagramRole; for?: string },
): Doc {
  assertValidId(id, 'diagram id');
  if (!title.trim()) {
    throw new DgError('bad_input', 'title cannot be empty');
  }
  const doc: Doc = {
    id,
    title,
    version: 1,
    direction,
    ...(options?.role && options.role !== 'architecture' ? { role: options.role } : {}),
    ...(options?.for ? { for: options.for } : {}),
    groups: [],
    nodes: [],
    edges: [],
  };
  validateDoc(doc);
  return doc;
}

/**
 * Checks whether setting `groupId`'s parent to `candidateParent` would create a cycle.
 */
export function wouldCycleGroup(groups: Group[], groupId: string, candidateParent: string): boolean {
  let cur: string | undefined = candidateParent;
  const seen = new Set<string>([groupId]);
  while (cur !== undefined) {
    if (seen.has(cur)) return true;
    seen.add(cur);
    cur = groups.find((g) => g.id === cur)?.parent;
  }
  return false;
}

/**
 * Validates structural invariants of a Doc.
 */
export function validateDoc(doc: Doc): void {
  assertValidId(doc.id, 'diagram id');
  if (typeof doc.title !== 'string' || !doc.title.trim()) {
    throw new DgError('bad_input', 'diagram title must be a non-empty string');
  }
  normalizeDirection(doc.direction);
  normalizeRole(doc.role);
  if (doc.for !== undefined) {
    assertValidId(doc.for, 'for diagram id');
    if (doc.for === doc.id) {
      throw new DgError('bad_input', `diagram "${doc.id}" cannot set "for" to itself`);
    }
  }
  if (!Number.isInteger(doc.version) || doc.version < 1) {
    throw new DgError('bad_input', `invalid version ${String(doc.version)}`);
  }

  const seen = new Set<string>();
  const register = (id: string, kind: string) => {
    assertValidId(id, `${kind} id`);
    if (seen.has(id)) {
      throw new DgError('bad_input', `duplicate id "${id}"`);
    }
    seen.add(id);
  };

  for (const g of doc.groups) {
    register(g.id, 'group');
    if (typeof g.label !== 'string' || !g.label.trim()) {
      throw new DgError('bad_input', `group "${g.id}" has an empty label`);
    }
  }
  for (const n of doc.nodes) {
    register(n.id, 'node');
    if (typeof n.label !== 'string' || !n.label.trim()) {
      throw new DgError('bad_input', `node "${n.id}" has an empty label`);
    }
  }
  for (const e of doc.edges) {
    register(e.id, 'edge');
  }

  const groupIds = new Set(doc.groups.map((g) => g.id));
  const nodeIds = new Set(doc.nodes.map((n) => n.id));

  for (const g of doc.groups) {
    if (g.parent !== undefined) {
      if (!groupIds.has(g.parent)) {
        throw new DgError('bad_input', `group "${g.id}": unknown parent group "${g.parent}"`);
      }
      if (wouldCycleGroup(doc.groups, g.id, g.parent)) {
        throw new DgError('bad_input', `group "${g.id}": parent cycle through "${g.parent}"`);
      }
    }
  }

  for (const n of doc.nodes) {
    if (n.group !== undefined && !groupIds.has(n.group)) {
      throw new DgError('bad_input', `node "${n.id}": unknown group "${n.group}"`);
    }
  }

  for (const e of doc.edges) {
    if (!nodeIds.has(e.from)) {
      throw new DgError('bad_input', `edge "${e.id}": unknown source node "${e.from}"`);
    }
    if (!nodeIds.has(e.to)) {
      throw new DgError('bad_input', `edge "${e.id}": unknown target node "${e.to}"`);
    }
  }

  if (doc.decisions !== undefined) {
    if (doc.decisions.length > MAX_DECISIONS) {
      throw new DgError('bad_input', `at most ${MAX_DECISIONS} decisions allowed (got ${doc.decisions.length})`);
    }
    for (let i = 0; i < doc.decisions.length; i++) {
      const d = doc.decisions[i]!;
      if (!d.question || !d.question.trim()) {
        throw new DgError('bad_input', `decision ${i + 1}: question cannot be empty`);
      }
      if (!Array.isArray(d.options) || d.options.length < MIN_OPTIONS || d.options.length > MAX_OPTIONS) {
        throw new DgError(
          'bad_input',
          `decision ${i + 1}: must have ${MIN_OPTIONS}-${MAX_OPTIONS} options (got ${d.options?.length ?? 0})`,
        );
      }
      if (!d.multi) {
        const recCount = d.options.filter((o) => o.recommended).length;
        if (recCount > 1) {
          throw new DgError('bad_input', `decision ${i + 1}: one-of decision may recommend at most one option`);
        }
      }
      for (const anchor of d.anchors ?? []) {
        if (!seen.has(anchor)) {
          throw new DgError('bad_input', `decision ${i + 1}: unknown anchor "${anchor}"`);
        }
      }
    }
  }
}

/**
 * Coerces raw imported JSON into a clean Doc owned by `targetId` and `targetVersion`.
 * Open decisions are dropped on import (writes close open decisions).
 */
export function coerceImportDoc(raw: unknown, targetId: string, targetVersion: number): Doc {
  if (!raw || typeof raw !== 'object') {
    throw new DgError('bad_input', 'import JSON must be an object');
  }
  const obj = raw as Record<string, unknown>;
  const title = typeof obj.title === 'string' ? obj.title : '';
  const direction = normalizeDirection(typeof obj.direction === 'string' ? obj.direction : undefined);
  const role = normalizeRole(typeof obj.role === 'string' ? obj.role : undefined);
  const pairedFor = typeof obj.for === 'string' && obj.for.trim() ? obj.for.trim() : undefined;

  const groups: Group[] = Array.isArray(obj.groups)
    ? obj.groups.map((g) => {
        if (!g || typeof g !== 'object') throw new DgError('bad_input', 'group must be an object');
        const r = g as Record<string, unknown>;
        const out: Group = { id: String(r.id ?? ''), label: String(r.label ?? '') };
        if (typeof r.parent === 'string' && r.parent) out.parent = r.parent;
        return out;
      })
    : [];

  const nodes: Node[] = Array.isArray(obj.nodes)
    ? obj.nodes.map((n) => {
        if (!n || typeof n !== 'object') throw new DgError('bad_input', 'node must be an object');
        const r = n as Record<string, unknown>;
        const out: Node = { id: String(r.id ?? ''), label: String(r.label ?? '') };
        if (typeof r.group === 'string' && r.group) out.group = r.group;
        if (typeof r.kind === 'string' && r.kind) out.kind = r.kind;
        if (typeof r.note === 'string' && r.note) out.note = r.note;
        if (typeof r.src === 'string' && r.src) out.src = r.src;
        if (Array.isArray(r.tests)) {
          const tests = r.tests.map(String).filter((s) => s.trim().length > 0);
          if (tests.length > 0) out.tests = tests;
        }
        return out;
      })
    : [];

  const edges: Edge[] = Array.isArray(obj.edges)
    ? obj.edges.map((e) => {
        if (!e || typeof e !== 'object') throw new DgError('bad_input', 'edge must be an object');
        const r = e as Record<string, unknown>;
        const out: Edge = {
          id: String(r.id ?? ''),
          from: String(r.from ?? ''),
          to: String(r.to ?? ''),
        };
        if (typeof r.label === 'string' && r.label) out.label = r.label;
        if (typeof r.kind === 'string' && r.kind) out.kind = r.kind;
        return out;
      })
    : [];

  const doc: Doc = {
    id: targetId,
    title,
    version: targetVersion,
    direction,
    ...(role && role !== 'architecture' ? { role } : {}),
    ...(pairedFor ? { for: pairedFor } : {}),
    groups,
    nodes,
    edges,
  };
  validateDoc(doc);
  return doc;
}
