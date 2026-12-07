import { allIds, cloneDoc, isValidId, nextEdgeId, wouldCycleGroup } from './model.ts';
import { DgError } from './types.ts';
import type { ApplyResult, Change, Doc, Edge, Group, Node, Op } from './types.ts';

interface Token {
  quoted: boolean;
  value: string;
}

function splitStatements(text: string): string[] {
  const out: string[] = [];
  let cur = '';
  let inQuotes = false;
  let escape = false;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i]!;
    if (escape) {
      cur += ch;
      escape = false;
      continue;
    }
    if (inQuotes && ch === '\\') {
      cur += ch;
      escape = true;
      continue;
    }
    if (ch === '"') {
      inQuotes = !inQuotes;
      cur += ch;
      continue;
    }
    if (!inQuotes && ch === ';') {
      if (cur.trim()) out.push(cur.trim());
      cur = '';
      continue;
    }
    cur += ch;
  }
  if (cur.trim()) out.push(cur.trim());
  return out;
}

function tokenizeStatement(stmt: string, opNum: number): Token[] {
  const tokens: Token[] = [];
  let i = 0;
  while (i < stmt.length) {
    while (i < stmt.length && /\s/.test(stmt[i]!)) i++;
    if (i >= stmt.length) break;

    if (stmt[i] === '"') {
      i++;
      let buf = '';
      let closed = false;
      while (i < stmt.length) {
        const ch = stmt[i++]!;
        if (ch === '\\') {
          if (i >= stmt.length) {
            throw new DgError('bad_input', `dg: op ${opNum}: unterminated escape`);
          }
          const next = stmt[i++]!;
          if (next === '"' || next === '\\') buf += next;
          else throw new DgError('bad_input', `dg: op ${opNum}: invalid escape "\\${next}"`);
        } else if (ch === '"') {
          closed = true;
          break;
        } else {
          buf += ch;
        }
      }
      if (!closed) {
        throw new DgError('bad_input', `dg: op ${opNum}: unterminated string`);
      }
      tokens.push({ quoted: true, value: buf });
    } else {
      const start = i;
      while (i < stmt.length && !/\s/.test(stmt[i]!)) {
        if (stmt[i] === '"') {
          throw new DgError('bad_input', `dg: op ${opNum}: unexpected quote inside token`);
        }
        i++;
      }
      tokens.push({ quoted: false, value: stmt.slice(start, i) });
    }
  }
  return tokens;
}

function expectBare(tok: Token | undefined, opNum: number, name: string): string {
  if (!tok || tok.quoted) {
    throw new DgError('bad_input', `dg: op ${opNum}: expected ${name}`);
  }
  return tok.value;
}

function expectQuoted(tok: Token | undefined, opNum: number, name: string): string {
  if (!tok || !tok.quoted) {
    throw new DgError('bad_input', `dg: op ${opNum}: expected quoted ${name}`);
  }
  return tok.value;
}

export function parseOps(text: string): Op[] {
  const stmts = splitStatements(text);
  if (stmts.length === 0) {
    throw new DgError('bad_input', 'dg: no ops provided');
  }
  return stmts.map((stmt, idx) => {
    const n = idx + 1;
    const toks = tokenizeStatement(stmt, n);
    const verb = expectBare(toks[0], n, 'op verb');
    switch (verb) {
      case 'rename': {
        if (toks.length !== 3) throw new DgError('bad_input', `dg: op ${n}: usage: rename <id> "<label>"`);
        return { op: 'rename', id: expectBare(toks[1], n, 'id'), label: expectQuoted(toks[2], n, 'label') };
      }
      case 'add': {
        if (toks.length === 3) {
          return { op: 'add', id: expectBare(toks[1], n, 'id'), label: expectQuoted(toks[2], n, 'label'), group: null };
        }
        if (toks.length === 5 && expectBare(toks[3], n, '"in"') === 'in') {
          return {
            op: 'add',
            id: expectBare(toks[1], n, 'id'),
            label: expectQuoted(toks[2], n, 'label'),
            group: expectBare(toks[4], n, 'group id'),
          };
        }
        throw new DgError('bad_input', `dg: op ${n}: usage: add <id> "<label>" [in <group>]`);
      }
      case 'group': {
        if (toks.length === 3) {
          return {
            op: 'group',
            id: expectBare(toks[1], n, 'id'),
            label: expectQuoted(toks[2], n, 'label'),
            parent: null,
          };
        }
        if (toks.length === 5 && expectBare(toks[3], n, '"in"') === 'in') {
          return {
            op: 'group',
            id: expectBare(toks[1], n, 'id'),
            label: expectQuoted(toks[2], n, 'label'),
            parent: expectBare(toks[4], n, 'parent id'),
          };
        }
        throw new DgError('bad_input', `dg: op ${n}: usage: group <id> "<label>" [in <parent>]`);
      }
      case 'del': {
        if (toks.length !== 2) throw new DgError('bad_input', `dg: op ${n}: usage: del <id>`);
        return { op: 'del', id: expectBare(toks[1], n, 'id') };
      }
      case 'link': {
        if (toks.length === 3) {
          return {
            op: 'link',
            from: expectBare(toks[1], n, 'from id'),
            to: expectBare(toks[2], n, 'to id'),
            label: null,
          };
        }
        if (toks.length === 4) {
          return {
            op: 'link',
            from: expectBare(toks[1], n, 'from id'),
            to: expectBare(toks[2], n, 'to id'),
            label: expectQuoted(toks[3], n, 'label'),
          };
        }
        throw new DgError('bad_input', `dg: op ${n}: usage: link <from> <to> ["<label>"]`);
      }
      case 'unlink': {
        if (toks.length !== 2) throw new DgError('bad_input', `dg: op ${n}: usage: unlink <edge>`);
        return { op: 'unlink', edge: expectBare(toks[1], n, 'edge id') };
      }
      case 'move': {
        if (toks.length !== 3) throw new DgError('bad_input', `dg: op ${n}: usage: move <id> <group|root>`);
        const target = expectBare(toks[2], n, 'group or root');
        return { op: 'move', id: expectBare(toks[1], n, 'id'), to: target === 'root' ? null : target };
      }
      case 'note': {
        if (toks.length !== 3) throw new DgError('bad_input', `dg: op ${n}: usage: note <id> "<text>"`);
        return { op: 'note', id: expectBare(toks[1], n, 'id'), text: expectQuoted(toks[2], n, 'text') };
      }
      case 'kind': {
        if (toks.length !== 3) throw new DgError('bad_input', `dg: op ${n}: usage: kind <id> <kind|auto>`);
        const k = expectBare(toks[2], n, 'kind or auto');
        return { op: 'kind', id: expectBare(toks[1], n, 'id'), kind: k === 'auto' ? null : k };
      }
      default:
        throw new DgError('bad_input', `dg: op ${n}: unknown op "${verb}"`);
    }
  });
}

function sameJson(a: unknown, b: unknown): boolean {
  return JSON.stringify(a) === JSON.stringify(b);
}

function computeChanges(before: Doc, after: Doc): Change[] {
  const changes: Change[] = [];
  const diffList = <T extends { id: string }>(prev: T[], next: T[]) => {
    const prevMap = new Map(prev.map((x) => [x.id, x]));
    const nextMap = new Map(next.map((x) => [x.id, x]));
    for (const item of prev) {
      if (!nextMap.has(item.id)) changes.push({ kind: 'removed', id: item.id });
    }
    for (const item of next) {
      const old = prevMap.get(item.id);
      if (!old) changes.push({ kind: 'added', id: item.id });
      else if (!sameJson(old, item)) changes.push({ kind: 'modified', id: item.id });
    }
  };
  diffList(before.groups, after.groups);
  diffList(before.nodes, after.nodes);
  diffList(before.edges, after.edges);
  return changes;
}

export function applyOps(doc: Doc, ops: Op[]): ApplyResult {
  const next = cloneDoc(doc);
  function fail(idx: number, msg: string): never {
    throw new DgError('bad_input', `dg: op ${idx + 1}: ${msg}`);
  }

  for (let i = 0; i < ops.length; i++) {
    const op = ops[i]!;
    switch (op.op) {
      case 'rename': {
        const node = next.nodes.find((n) => n.id === op.id);
        const group = next.groups.find((g) => g.id === op.id);
        const edge = next.edges.find((e) => e.id === op.id);
        if (!node && !group && !edge) fail(i, `no item "${op.id}"`);
        if (node) {
          if (!op.label.trim()) fail(i, 'label cannot be empty');
          node.label = op.label;
        } else if (group) {
          if (!op.label.trim()) fail(i, 'label cannot be empty');
          group.label = op.label;
        } else if (edge) {
          if (op.label) edge.label = op.label;
          else delete edge.label;
        }
        break;
      }
      case 'add': {
        if (!isValidId(op.id)) fail(i, `invalid id "${op.id}"`);
        if (allIds(next).has(op.id)) fail(i, `id "${op.id}" already exists`);
        if (!op.label.trim()) fail(i, 'label cannot be empty');
        if (op.group && !next.groups.some((g) => g.id === op.group)) {
          fail(i, `no group "${op.group}"`);
        }
        const n: Node = { id: op.id, label: op.label };
        if (op.group) n.group = op.group;
        next.nodes.push(n);
        break;
      }
      case 'group': {
        if (!isValidId(op.id)) fail(i, `invalid id "${op.id}"`);
        if (allIds(next).has(op.id)) fail(i, `id "${op.id}" already exists`);
        if (!op.label.trim()) fail(i, 'label cannot be empty');
        if (op.parent && !next.groups.some((g) => g.id === op.parent)) {
          fail(i, `no group "${op.parent}"`);
        }
        const g: Group = { id: op.id, label: op.label };
        if (op.parent) g.parent = op.parent;
        next.groups.push(g);
        break;
      }
      case 'del': {
        const nodeIdx = next.nodes.findIndex((n) => n.id === op.id);
        if (nodeIdx !== -1) {
          next.nodes.splice(nodeIdx, 1);
          next.edges = next.edges.filter((e) => e.from !== op.id && e.to !== op.id);
          break;
        }
        const groupIdx = next.groups.findIndex((g) => g.id === op.id);
        if (groupIdx !== -1) {
          const removed = next.groups[groupIdx]!;
          next.groups.splice(groupIdx, 1);
          for (const g of next.groups) {
            if (g.parent === removed.id) {
              if (removed.parent) g.parent = removed.parent;
              else delete g.parent;
            }
          }
          for (const n of next.nodes) {
            if (n.group === removed.id) {
              if (removed.parent) n.group = removed.parent;
              else delete n.group;
            }
          }
          break;
        }
        if (next.edges.some((e) => e.id === op.id)) {
          fail(i, `"${op.id}" is an edge (use unlink)`);
        }
        fail(i, `no item "${op.id}"`);
      }
      case 'link': {
        if (!next.nodes.some((n) => n.id === op.from)) fail(i, `no node "${op.from}"`);
        if (!next.nodes.some((n) => n.id === op.to)) fail(i, `no node "${op.to}"`);
        const edge: Edge = { id: nextEdgeId(next), from: op.from, to: op.to };
        if (op.label) edge.label = op.label;
        next.edges.push(edge);
        break;
      }
      case 'unlink': {
        const idx = next.edges.findIndex((e) => e.id === op.edge);
        if (idx === -1) fail(i, `no edge "${op.edge}"`);
        next.edges.splice(idx, 1);
        break;
      }
      case 'move': {
        if (op.to !== null && !next.groups.some((g) => g.id === op.to)) {
          fail(i, `no group "${op.to}"`);
        }
        const node = next.nodes.find((n) => n.id === op.id);
        if (node) {
          if (op.to) node.group = op.to;
          else delete node.group;
          break;
        }
        const group = next.groups.find((g) => g.id === op.id);
        if (group) {
          if (op.to !== null && wouldCycleGroup(next.groups, group.id, op.to)) {
            fail(i, `moving "${group.id}" into "${op.to}" would create a cycle`);
          }
          if (op.to) group.parent = op.to;
          else delete group.parent;
          break;
        }
        if (next.edges.some((e) => e.id === op.id)) fail(i, `cannot move edge "${op.id}"`);
        fail(i, `no item "${op.id}"`);
      }
      case 'note': {
        const node = next.nodes.find((n) => n.id === op.id);
        if (!node) {
          if (next.groups.some((g) => g.id === op.id) || next.edges.some((e) => e.id === op.id)) {
            fail(i, `note applies only to nodes ("${op.id}" is not a node)`);
          }
          fail(i, `no item "${op.id}"`);
        }
        if (op.text) node.note = op.text;
        else delete node.note;
        break;
      }
      case 'kind': {
        const node = next.nodes.find((n) => n.id === op.id);
        if (node) {
          if (op.kind) node.kind = op.kind;
          else delete node.kind;
          break;
        }
        const edge = next.edges.find((e) => e.id === op.id);
        if (edge) {
          if (op.kind) edge.kind = op.kind;
          else delete edge.kind;
          break;
        }
        if (next.groups.some((g) => g.id === op.id)) {
          fail(i, `kind applies only to nodes and edges ("${op.id}" is a group)`);
        }
        fail(i, `no item "${op.id}"`);
      }
    }
  }

  next.version = doc.version + 1;
  delete next.decisions;
  const changes = computeChanges(doc, next);
  return {
    doc: next,
    changes,
    diff: { fromVersion: doc.version, toVersion: next.version, changes },
  };
}
