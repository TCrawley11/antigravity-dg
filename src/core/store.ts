import fs from 'node:fs';
import path from 'node:path';
import { assertValidId, validateDoc } from './model.ts';
import { DgError } from './types.ts';
import type { Doc, DraftState } from './types.ts';

export interface DiagramSummary {
  id: string;
  title: string;
  version: number;
  nodeCount: number;
  openDecisions: number;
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

export function htmlPath(dgDir: string, id: string, version: number): string {
  assertValidId(id, 'diagram id');
  return path.join(dgDir, `${id}.v${version}.html`);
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
      // Clear stale lock older than 10s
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

export function listDiagrams(dgDir: string): DiagramSummary[] {
  if (!fs.existsSync(dgDir)) return [];
  const entries = fs.readdirSync(dgDir).filter((f) => f.endsWith('.dg.json')).sort();
  const out: DiagramSummary[] = [];
  for (const name of entries) {
    const id = name.slice(0, -'.dg.json'.length);
    try {
      const doc = loadDoc(dgDir, id);
      out.push({
        id: doc.id,
        title: doc.title,
        version: doc.version,
        nodeCount: doc.nodes.length,
        openDecisions: doc.decisions?.length ?? 0,
      });
    } catch {
      // Skip malformed files when scanning directory.
    }
  }
  return out;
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
