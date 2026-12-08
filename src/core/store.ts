import fs from 'node:fs';
import path from 'node:path';
import { assertValidId, validateDoc } from './model.ts';
import { DgError } from './types.ts';
import type { CoverageInfo, DiagramRole, Doc, DraftState, ResolvedStyles } from './types.ts';

export interface DiagramSummary {
  id: string;
  title: string;
  version: number;
  role: DiagramRole;
  for?: string;
  nodeCount: number;
  openDecisions: number;
  mtimeMs: number;
}

export function resolveDgDir(override?: string): string {
  if (override) return path.resolve(override);
  if (process.env.DG_DIR) return path.resolve(process.env.DG_DIR);
  return path.resolve(process.cwd(), '.dg');
}

export function diagramPath(dgDir: string, id: string): string {
  assertValidId(id, 'diagram id');
  return path.join(dgDir, `${id}.dg.json`);
}

export function loadDoc(dgDir: string, id: string): Doc {
  const filePath = diagramPath(dgDir, id);
  let raw: string;
  try {
    raw = fs.readFileSync(filePath, 'utf8');
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code === 'ENOENT') {
      throw new DgError('missing', `dg: ${filePath} not found`);
    }
    throw new DgError('missing', `dg: failed to read ${filePath}: ${(err as Error).message}`);
  }

  let parsed: Doc;
  try {
    parsed = JSON.parse(raw) as Doc;
  } catch (err) {
    throw new DgError('missing', `dg: broken JSON in ${filePath}: ${(err as Error).message}`);
  }
  validateDoc(parsed);
  return parsed;
}

export function loadDocIfExists(dgDir: string, id: string): Doc | null {
  const filePath = diagramPath(dgDir, id);
  if (!fs.existsSync(filePath)) return null;
  return loadDoc(dgDir, id);
}

function withLock<T>(dgDir: string, id: string, fn: () => T): T {
  fs.mkdirSync(dgDir, { recursive: true });
  const lockFile = path.join(dgDir, `.${id}.lock`);
  let fd: number | null = null;
  const maxAttempts = 40;
  for (let attempt = 0; attempt < maxAttempts; attempt++) {
    try {
      fd = fs.openSync(lockFile, 'wx');
      fs.writeSync(fd, `${process.pid}\n`);
      break;
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'EEXIST') throw err;
      try {
        const stat = fs.statSync(lockFile);
        if (Date.now() - stat.mtimeMs > 10_000) {
          fs.unlinkSync(lockFile);
          continue;
        }
      } catch {
        continue;
      }
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 25);
    }
  }
  if (fd === null) {
    throw new DgError('missing', `dg: could not acquire lock ${lockFile}`);
  }
  try {
    return fn();
  } finally {
    try {
      fs.closeSync(fd);
    } finally {
      try {
        fs.unlinkSync(lockFile);
      } catch {
        // Lock already cleaned up.
      }
    }
  }
}

export function saveDoc(
  dgDir: string,
  doc: Doc,
  options?: { expectVersion?: number; staleMessage?: (actual: number) => string },
): void {
  validateDoc(doc);
  withLock(dgDir, doc.id, () => {
    const filePath = diagramPath(dgDir, doc.id);
    if (options?.expectVersion !== undefined) {
      const existing = loadDoc(dgDir, doc.id);
      if (existing.version !== options.expectVersion) {
        const msg =
          options.staleMessage?.(existing.version) ??
          `dg: stale: expected @${options.expectVersion}, the file is at @${existing.version}`;
        throw new DgError('stale', msg);
      }
    }
    const tmpPath = `${filePath}.tmp.${process.pid}.${Date.now()}`;
    fs.writeFileSync(tmpPath, `${JSON.stringify(doc, null, 2)}\n`, 'utf8');
    fs.renameSync(tmpPath, filePath);
  });
}

/**
 * Lists all workspace diagrams, grouping paired `role: "tests"` tabs right after their
 * parent architecture tab for intuitive tab-bar ordering.
 */
export function listDiagrams(dgDir: string): DiagramSummary[] {
  if (!fs.existsSync(dgDir)) return [];
  const entries = fs.readdirSync(dgDir).filter((f) => f.endsWith('.dg.json')).sort();
  const raw: DiagramSummary[] = [];
  for (const name of entries) {
    const id = name.slice(0, -'.dg.json'.length);
    try {
      const full = path.join(dgDir, name);
      const stat = fs.statSync(full);
      const doc = loadDoc(dgDir, id);
      raw.push({
        id: doc.id,
        title: doc.title,
        version: doc.version,
        role: doc.role ?? 'architecture',
        ...(doc.for ? { for: doc.for } : {}),
        nodeCount: doc.nodes.length,
        openDecisions: doc.decisions?.length ?? 0,
        mtimeMs: stat.mtimeMs,
      });
    } catch {
      // Skip malformed files when scanning directory.
    }
  }

  // Place each paired tests tab immediately after its parent architecture tab.
  const archIds = new Set(raw.filter((d) => d.role !== 'tests').map((d) => d.id));
  const pairedByParent = new Map<string, DiagramSummary[]>();
  const standalone: DiagramSummary[] = [];

  for (const d of raw) {
    if (d.role === 'tests') {
      const inferredParent = d.for ?? (d.id.endsWith('-tests') ? d.id.slice(0, -'-tests'.length) : undefined);
      if (inferredParent && archIds.has(inferredParent)) {
        const list = pairedByParent.get(inferredParent) ?? [];
        list.push({ ...d, for: inferredParent });
        pairedByParent.set(inferredParent, list);
        continue;
      }
    }
    standalone.push(d);
  }

  const ordered: DiagramSummary[] = [];
  for (const d of standalone) {
    ordered.push(d);
    const paired = pairedByParent.get(d.id);
    if (paired) ordered.push(...paired);
  }
  return ordered;
}

function stripLine(src?: string): string | null {
  if (!src) return null;
  return src.replace(/:\d+(?::\d+)?$/, '').replace(/\\/g, '/').toLowerCase();
}

/**
 * Computes test coverage for an architecture diagram from:
 * 1) a paired `role: "tests"` diagram (`for === doc.id` or `<id>-tests`)
 * 2) lightweight `node.tests` arrays on architecture nodes
 * 3) any legacy in-diagram `tests` edges
 */
export function computeCoverage(
  dgDir: string,
  doc: Doc,
  styles: ResolvedStyles,
): CoverageInfo | undefined {
  if (doc.role === 'tests') return undefined;

  const summaries = listDiagrams(dgDir);
  const pairedSummary = summaries.find(
    (s) => s.role === 'tests' && (s.for === doc.id || s.id === `${doc.id}-tests`),
  );
  const pairedDoc = pairedSummary ? loadDocIfExists(dgDir, pairedSummary.id) : null;

  const coversEdgeKinds = new Set(styles.edges.filter((e) => e.covers).map((e) => e.name));
  const needsTestsKinds = new Set(styles.kinds.filter((k) => k.needs_tests).map((k) => k.name));

  const coveredNodes: Record<string, string[]> = {};
  const addCover = (nodeId: string, label: string) => {
    const list = coveredNodes[nodeId] ?? [];
    if (!list.includes(label)) list.push(label);
    coveredNodes[nodeId] = list;
  };

  let hasTracking = Boolean(pairedDoc);

  // 1. Direct `node.tests` metadata on architecture nodes.
  for (const n of doc.nodes) {
    if (n.tests && n.tests.length > 0) {
      hasTracking = true;
      for (const t of n.tests) addCover(n.id, t);
    }
  }

  // 2. Legacy in-diagram covering edges.
  for (const e of doc.edges) {
    if (e.kind && coversEdgeKinds.has(e.kind)) {
      hasTracking = true;
      const fromNode = doc.nodes.find((n) => n.id === e.from);
      addCover(e.to, fromNode?.label ?? e.from);
    }
  }

  // 3. Cross-diagram coverage from paired `role: "tests"` diagram.
  if (pairedDoc) {
    const archById = new Map(doc.nodes.map((n) => [n.id, n]));
    const archBySrc = new Map<string, string[]>();
    const archByLabel = new Map<string, string[]>();
    for (const n of doc.nodes) {
      const sp = stripLine(n.src);
      if (sp) {
        const list = archBySrc.get(sp) ?? [];
        list.push(n.id);
        archBySrc.set(sp, list);
      }
      const norm = n.label.trim().toLowerCase();
      const llist = archByLabel.get(norm) ?? [];
      llist.push(n.id);
      archByLabel.set(norm, llist);
    }

    for (const e of pairedDoc.edges) {
      const fromNode = pairedDoc.nodes.find((n) => n.id === e.from);
      const toNode = pairedDoc.nodes.find((n) => n.id === e.to);
      if (!toNode) continue;
      const isCoverEdge = (e.kind && coversEdgeKinds.has(e.kind)) || !e.kind;
      if (!isCoverEdge) continue;

      const testLabel = fromNode?.label ?? e.from;
      if (archById.has(toNode.id)) {
        addCover(toNode.id, testLabel);
        continue;
      }
      const sp = stripLine(toNode.src);
      if (sp && archBySrc.has(sp)) {
        for (const aid of archBySrc.get(sp)!) addCover(aid, testLabel);
        continue;
      }
      const norm = toNode.label.trim().toLowerCase();
      if (archByLabel.has(norm)) {
        for (const aid of archByLabel.get(norm)!) addCover(aid, testLabel);
      }
    }
  }

  if (!hasTracking) return undefined;

  const uncoveredNodeIds = doc.nodes
    .filter((n) => needsTestsKinds.has(styles.resolved.nodes[n.id] ?? 'process') && !coveredNodes[n.id])
    .map((n) => n.id);

  return {
    ...(pairedDoc ? { pairedTestDiagramId: pairedDoc.id } : {}),
    coveredNodes,
    uncoveredNodeIds,
  };
}

function draftPath(dgDir: string, id: string, version: number): string {
  assertValidId(id, 'diagram id');
  return path.join(dgDir, '.drafts', `${id}@${version}.json`);
}

export function loadDraft(dgDir: string, id: string, version: number): DraftState | null {
  const filePath = draftPath(dgDir, id, version);
  if (!fs.existsSync(filePath)) return null;
  try {
    return JSON.parse(fs.readFileSync(filePath, 'utf8')) as DraftState;
  } catch {
    return null;
  }
}

export function saveDraft(dgDir: string, draft: DraftState): void {
  const filePath = draftPath(dgDir, draft.id, draft.version);
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const tmpPath = `${filePath}.tmp.${process.pid}.${Date.now()}`;
  fs.writeFileSync(tmpPath, `${JSON.stringify(draft, null, 2)}\n`, 'utf8');
  fs.renameSync(tmpPath, filePath);
}

export function clearDraft(dgDir: string, id: string, version: number): void {
  const filePath = draftPath(dgDir, id, version);
  try {
    fs.unlinkSync(filePath);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err;
  }
}
