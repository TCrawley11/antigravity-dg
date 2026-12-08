import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { DgError } from './types.ts';
import type { Doc, EdgeStyle, KindStyle, ResolvedStyles, StylesConfig } from './types.ts';

export const DEFAULT_NODE_KIND = 'process';

interface RawStylesFile {
  kinds?: Array<Partial<KindStyle> & { name: string; meaning: string; color: string; shape: string }>;
  edges?: Array<Partial<EdgeStyle> & { name: string; meaning: string }>;
}

export function defaultStylesPath(): string {
  if (process.env.DG_STYLES) return path.resolve(process.env.DG_STYLES);
  const here = path.dirname(fileURLToPath(import.meta.url));
  const candidates = [
    path.resolve(here, '../../styles.json'),
    path.resolve(here, '../styles.json'),
    path.resolve(process.cwd(), 'styles.json'),
  ];
  for (const p of candidates) {
    if (fs.existsSync(p)) return p;
  }
  return candidates[0]!;
}

export function loadStyles(stylesPath = defaultStylesPath()): StylesConfig {
  let raw: string;
  try {
    raw = fs.readFileSync(stylesPath, 'utf8');
  } catch (err) {
    throw new DgError('missing', `dg: styles config not found at ${stylesPath}: ${(err as Error).message}`);
  }
  let parsed: RawStylesFile;
  try {
    parsed = JSON.parse(raw) as RawStylesFile;
  } catch (err) {
    throw new DgError('bad_input', `dg: invalid styles.json: ${(err as Error).message}`);
  }
  const kinds: KindStyle[] = (parsed.kinds ?? []).map((k) => ({
    ...k,
    border: k.border ?? 'solid',
    fade: k.fade ?? 1,
  }));
  const edges: EdgeStyle[] = (parsed.edges ?? []).map((e) => ({
    ...e,
    border: e.border ?? 'solid',
    arrow: e.arrow ?? 'filled',
  }));
  return { path: stylesPath, kinds, edges };
}

/**
 * Matches a src path (stripping optional :line suffix) against a styles.json glob pattern.
 */
export function matchSrcGlob(src: string, glob: string): boolean {
  const cleanSrc = src.replace(/:\d+(?::\d+)?$/, '').replace(/\\/g, '/');
  const normGlob = glob.replace(/\\/g, '/');
  return globToRegExp(normGlob).test(cleanSrc);
}

function globToRegExp(glob: string): RegExp {
  let out = '^';
  let i = 0;
  while (i < glob.length) {
    if (glob.startsWith('**/', i)) {
      out += '(?:.*/)?';
      i += 3;
    } else if (glob.startsWith('/**', i)) {
      out += '(?:/.*)?';
      i += 3;
    } else if (glob.startsWith('**', i)) {
      out += '.*';
      i += 2;
    } else if (glob[i] === '*') {
      out += '[^/]*';
      i += 1;
    } else if (glob[i] === '?') {
      out += '[^/]';
      i += 1;
    } else {
      out += glob[i]!.replace(/[.+^${}()|[\]\\]/g, '\\$&');
      i += 1;
    }
  }
  out += '$';
  return new RegExp(out);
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

export function suggestNearKind(unknown: string, knownNames: string[]): string | null {
  let best: string | null = null;
  let bestDist = 3;
  const lower = unknown.toLowerCase();
  for (const name of knownNames) {
    const d = editDistance(lower, name.toLowerCase());
    if (d < bestDist) {
      bestDist = d;
      best = name;
    }
  }
  return best;
}

export function resolveStyles(doc: Doc, styles: StylesConfig): ResolvedStyles {
  const knownNodes = styles.kinds.map((k) => k.name);
  const knownNodeSet = new Set(knownNodes);
  const knownEdges = styles.edges.map((e) => e.name);
  const knownEdgeSet = new Set(knownEdges);

  const auto: Record<string, string> = {};
  const nodes: Record<string, string> = {};
  const edges: Record<string, string> = {};
  const warnings: string[] = [];

  for (const n of doc.nodes) {
    let matched = DEFAULT_NODE_KIND;
    if (n.src) {
      for (const k of styles.kinds) {
        if (k.match?.some((pat) => matchSrcGlob(n.src!, pat))) {
          matched = k.name;
          break;
        }
      }
    }
    auto[n.id] = matched;

    if (n.kind) {
      if (knownNodeSet.has(n.kind)) {
        nodes[n.id] = n.kind;
      } else {
        nodes[n.id] = DEFAULT_NODE_KIND;
        const hint = suggestNearKind(n.kind, knownNodes);
        warnings.push(
          `dg: warning: node "${n.id}": unknown kind "${n.kind}"${hint ? ` (did you mean "${hint}"?)` : ''}`,
        );
      }
    } else {
      nodes[n.id] = matched;
    }
  }

  for (const e of doc.edges) {
    if (e.kind) {
      if (knownEdgeSet.has(e.kind)) {
        edges[e.id] = e.kind;
      } else {
        const hint = suggestNearKind(e.kind, knownEdges);
        warnings.push(
          `dg: warning: edge "${e.id}": unknown kind "${e.kind}"${hint ? ` (did you mean "${hint}"?)` : ''}`,
        );
      }
    }
  }

  // Flag test-node clutter on architecture diagrams so agents separate tests into a paired tab.
  if (doc.role !== 'tests') {
    const testNodeCount = doc.nodes.filter((n) => nodes[n.id] === 'test').length;
    const testEdgeCount = doc.edges.filter((e) => edges[e.id] === 'tests').length;
    if (testNodeCount >= 3 || testEdgeCount >= 3) {
      warnings.push(
        `dg: hint: architecture diagram "${doc.id}" has ${testNodeCount} test nodes and ${testEdgeCount} tests edges; move tests into a paired role="tests" diagram (for="${doc.id}") so the architecture tab stays uncluttered.`,
      );
    }
  }

  return {
    kinds: styles.kinds.map(({ match: _match, ...rest }) => rest),
    edges: styles.edges,
    resolved: { auto, nodes, edges },
    warnings,
  };
}

export function formatKinds(styles: StylesConfig): string {
  const lines: string[] = [];
  lines.push(`styles: ${styles.path}`);
  lines.push('node kinds (first matching src glob wins; else process):');
  for (const k of styles.kinds) {
    lines.push(`  ${k.name.padEnd(10)}${k.meaning} [${k.shape}]`);
    if (k.match && k.match.length > 0) {
      lines.push(`            src: ${k.match.join(' ')}`);
    }
  }
  lines.push('edge kinds (unset: plain arrow):');
  for (const e of styles.edges) {
    lines.push(`  ${e.name.padEnd(10)}${e.meaning}`);
  }
  return lines.join('\n');
}
