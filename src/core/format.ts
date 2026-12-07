import { findItem, itemKindOf, labelOf } from './model.ts';
import { DgError } from './types.ts';
import type { Change, Doc, Edge } from './types.ts';

export function formatEdgeLine(doc: Doc, edge: Edge): string {
  const fromLabel = labelOf(doc, edge.from);
  const toLabel = labelOf(doc, edge.to);
  const lbl = edge.label ? ` "${edge.label}"` : '';
  const kind = edge.kind ? ` [${edge.kind}]` : '';
  return `${edge.id} ${edge.from} "${fromLabel}" -> ${edge.to} "${toLabel}"${lbl}${kind}`;
}

export function formatShow(doc: Doc): string {
  const lines: string[] = [`${doc.id}@${doc.version} "${doc.title}"`];

  const emitGroup = (groupId: string, indent: string) => {
    const g = doc.groups.find((x) => x.id === groupId)!;
    lines.push(`${indent}${g.id} "${g.label}" (group)`);
    const childIndent = `${indent}  `;
    for (const childGroup of doc.groups) {
      if (childGroup.parent === groupId) emitGroup(childGroup.id, childIndent);
    }
    for (const n of doc.nodes) {
      if (n.group === groupId) lines.push(`${childIndent}${n.id} "${n.label}"`);
    }
  };

  for (const g of doc.groups) {
    if (!g.parent) emitGroup(g.id, '');
  }
  for (const n of doc.nodes) {
    if (!n.group) lines.push(`${n.id} "${n.label}"`);
  }

  if (doc.edges.length > 0) {
    lines.push('edges:');
    for (const e of doc.edges) {
      lines.push(`  ${formatEdgeLine(doc, e)}`);
    }
  }

  if (doc.decisions && doc.decisions.length > 0) {
    lines.push('open decisions (answered from the widget):');
    doc.decisions.forEach((d, idx) => {
      const about = d.anchors && d.anchors.length > 0 ? ` (about: ${d.anchors.join(', ')})` : '';
      lines.push(`  ${idx + 1}. ${d.question}${about}`);
    });
  }

  return lines.join('\n');
}

export function formatShowItems(doc: Doc, ids: string[]): string {
  const lines: string[] = [`${doc.id}@${doc.version} "${doc.title}"`];
  for (const id of ids) {
    const kind = itemKindOf(doc, id);
    const item = findItem(doc, id);
    if (!kind || !item) {
      throw new DgError('bad_input', `dg: no item "${id}"`);
    }
    if (kind === 'edge') {
      lines.push(formatEdgeLine(doc, item as Edge));
      continue;
    }
    if (kind === 'group') {
      const g = doc.groups.find((x) => x.id === id)!;
      lines.push(`${g.id} "${g.label}" (group)`);
      if (g.parent) lines.push(`  in: ${g.parent} "${labelOf(doc, g.parent)}"`);
      continue;
    }
    const n = doc.nodes.find((x) => x.id === id)!;
    lines.push(`${n.id} "${n.label}"`);
    if (n.group) lines.push(`  in: ${n.group} "${labelOf(doc, n.group)}"`);
    if (n.kind) lines.push(`  kind: ${n.kind}`);
    if (n.src) lines.push(`  src: ${n.src}`);
    if (n.note) lines.push(`  note: ${n.note}`);
    for (const e of doc.edges) {
      if (e.to === n.id) lines.push(`  in:  ${formatEdgeLine(doc, e)}`);
      if (e.from === n.id) lines.push(`  out: ${formatEdgeLine(doc, e)}`);
    }
  }
  return lines.join('\n');
}

export function formatCounts(doc: Doc): string {
  return `${doc.id}@${doc.version}: ${doc.groups.length} groups, ${doc.nodes.length} nodes, ${doc.edges.length} edges`;
}

export function formatCheck(doc: Doc, warnings: string[]): string {
  const lines = [...warnings, `ok ${formatCounts(doc)}`];
  return lines.join('\n');
}

export function formatDecisionsSummary(doc: Doc): string {
  const count = doc.decisions?.length ?? 0;
  return `${doc.id}@${doc.version}: ${count} open decision${count === 1 ? '' : 's'}`;
}

export function formatDelta(doc: Doc, changes: Change[]): string {
  const sign: Record<Change['kind'], string> = { added: '+', modified: '~', removed: '-' };
  if (changes.length === 0) return `${doc.id}@${doc.version}: no changes`;
  return `${doc.id}@${doc.version}: ${changes.map((c) => `${sign[c.kind]}${c.id}`).join(' ')}`;
}
