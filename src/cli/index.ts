import fs from 'node:fs';
import { coerceDecisions, collectDecideOps, validateDecisions } from '../core/decisions.ts';
import {
  formatCheck,
  formatCounts,
  formatDecisionsSummary,
  formatDelta,
  formatShow,
  formatShowItems,
} from '../core/format.ts';
import { cloneDoc, coerceImportDoc, createEmptyDoc, normalizeDirection } from '../core/model.ts';
import { applyOps, parseOps } from '../core/ops.ts';
import { clearDraft, loadDoc, loadDocIfExists, resolveDgDir, saveDoc } from '../core/store.ts';
import { formatKinds, loadStyles, resolveStyles } from '../core/styles.ts';
import { DgError } from '../core/types.ts';
import { formatDecideSummary, parseWireMessage } from '../core/wire.ts';
import { renderDiagramHtml } from './render.ts';

const VERSION = '0.1.0';

function readStdin(): string {
  return fs.readFileSync(0, 'utf8');
}

function takeFlag(args: string[], name: string): string | undefined {
  const idx = args.indexOf(name);
  if (idx === -1) return undefined;
  const val = args[idx + 1];
  if (val === undefined) {
    throw new DgError('bad_input', `dg: ${name} requires a value`);
  }
  args.splice(idx, 2);
  return val;
}

function takeBoolFlag(args: string[], name: string): boolean {
  const idx = args.indexOf(name);
  if (idx === -1) return false;
  args.splice(idx, 1);
  return true;
}

function parseExpect(raw: string | undefined, required: boolean): number | undefined {
  if (raw === undefined) {
    if (required) throw new DgError('bad_input', 'dg: --expect <N> is required');
    return undefined;
  }
  const n = Number(raw);
  if (!Number.isInteger(n) || n < 1) {
    throw new DgError('bad_input', `dg: invalid --expect value "${raw}"`);
  }
  return n;
}

function printWarnings(warnings: string[]): void {
  for (const w of warnings) {
    process.stderr.write(`${w}\n`);
  }
}

export async function runCli(argv: string[]): Promise<number> {
  const args = [...argv];
  const dirOverride = takeFlag(args, '--dir');
  const dgDir = resolveDgDir(dirOverride);

  if (args.length === 0 || args[0] === '--help' || args[0] === '-h') {
    process.stdout.write(
      'usage: dg [--dir DIR] <new|import|apply|decisions|render|show|check|kinds|msg> ...\n',
    );
    return 0;
  }
  if (args[0] === '--version' || args[0] === '-V') {
    process.stdout.write(`dg ${VERSION}\n`);
    return 0;
  }

  const cmd = args.shift()!;

  switch (cmd) {
    case 'kinds': {
      const styles = loadStyles();
      process.stdout.write(`${formatKinds(styles)}\n`);
      return 0;
    }

    case 'new': {
      const title = takeFlag(args, '--title');
      const dirRaw = takeFlag(args, '--direction');
      const id = args[0];
      if (!id || !title) {
        throw new DgError('bad_input', 'dg: usage: dg new <id> --title T [--direction right|down]');
      }
      if (loadDocIfExists(dgDir, id)) {
        throw new DgError('bad_input', `dg: diagram "${id}" already exists`);
      }
      const doc = createEmptyDoc(id, title, normalizeDirection(dirRaw));
      saveDoc(dgDir, doc);
      process.stdout.write(`${formatCounts(doc)}\n`);
      return 0;
    }

    case 'import': {
      const expect = parseExpect(takeFlag(args, '--expect'), false);
      const shouldRender = takeBoolFlag(args, '--render');
      const id = args[0];
      if (!id) throw new DgError('bad_input', 'dg: usage: dg import <id> [--expect N] [--render]');

      let raw: unknown;
      try {
        raw = JSON.parse(readStdin());
      } catch (err) {
        throw new DgError('bad_input', `dg: invalid JSON: ${(err as Error).message}`);
      }

      const existing = loadDocIfExists(dgDir, id);
      let nextVersion = 1;
      if (existing) {
        if (expect === undefined) {
          throw new DgError('stale', `dg: stale: "${id}" already exists at @${existing.version} (pass --expect ${existing.version})`);
        }
        if (existing.version !== expect) {
          throw new DgError('stale', `dg: stale: expected @${expect}, the file is at @${existing.version}`);
        }
        nextVersion = existing.version + 1;
      } else if (expect !== undefined) {
        throw new DgError('missing', `dg: ${dgDir}/${id}.dg.json not found`);
      }

      const doc = coerceImportDoc(raw, id, nextVersion);
      const styles = loadStyles();
      const resolved = resolveStyles(doc, styles);
      saveDoc(dgDir, doc, existing ? { expectVersion: expect } : undefined);
      printWarnings(resolved.warnings);
      process.stdout.write(`${formatCounts(doc)}\n`);

      if (shouldRender) {
        const rendered = await renderDiagramHtml(dgDir, doc, styles);
        process.stdout.write(`::preview{file="${rendered.previewPath}"}\n`);
      }
      return 0;
    }

    case 'apply': {
      const expect = parseExpect(takeFlag(args, '--expect'), true)!;
      const opsFlag = takeFlag(args, '--ops');
      const shouldRender = takeBoolFlag(args, '--render');
      const id = args[0];
      if (!id || opsFlag === undefined) {
        throw new DgError('bad_input', 'dg: usage: dg apply <id> --expect N --ops <text|-> [--render]');
      }
      const opsText = opsFlag === '-' ? readStdin() : opsFlag;
      const doc = loadDoc(dgDir, id);
      if (doc.version !== expect) {
        throw new DgError('stale', `dg: stale: expected @${expect}, the file is at @${doc.version}`);
      }
      const ops = parseOps(opsText);
      const result = applyOps(doc, ops);
      saveDoc(dgDir, result.doc, { expectVersion: expect });
      clearDraft(dgDir, id, expect);
      process.stdout.write(`${formatDelta(result.doc, result.changes)}\n`);

      if (shouldRender) {
        const styles = loadStyles();
        const rendered = await renderDiagramHtml(dgDir, result.doc, styles);
        printWarnings(rendered.warnings);
        process.stdout.write(`::preview{file="${rendered.previewPath}"}\n`);
      }
      return 0;
    }

    case 'decisions': {
      const expect = parseExpect(takeFlag(args, '--expect'), true)!;
      const shouldRender = takeBoolFlag(args, '--render');
      const id = args[0];
      if (!id) throw new DgError('bad_input', 'dg: usage: dg decisions <id> --expect N [--render]');

      const doc = loadDoc(dgDir, id);
      if (doc.version !== expect) {
        throw new DgError('stale', `dg: stale: expected @${expect}, the file is at @${doc.version}`);
      }

      let raw: unknown;
      try {
        raw = JSON.parse(readStdin());
      } catch (err) {
        throw new DgError('bad_input', `dg: invalid JSON: ${(err as Error).message}`);
      }

      const decisions = coerceDecisions(raw);
      validateDecisions(doc, decisions);
      const updated = cloneDoc(doc);
      updated.version = doc.version + 1;
      if (decisions.length > 0) updated.decisions = decisions;
      else delete updated.decisions;

      saveDoc(dgDir, updated, { expectVersion: expect });
      process.stdout.write(`${formatDecisionsSummary(updated)}\n`);

      if (shouldRender) {
        const styles = loadStyles();
        const rendered = await renderDiagramHtml(dgDir, updated, styles);
        printWarnings(rendered.warnings);
        process.stdout.write(`::preview{file="${rendered.previewPath}"}\n`);
      }
      return 0;
    }

    case 'render': {
      const id = args[0];
      if (!id) throw new DgError('bad_input', 'dg: usage: dg render <id>');
      const doc = loadDoc(dgDir, id);
      const styles = loadStyles();
      const rendered = await renderDiagramHtml(dgDir, doc, styles);
      printWarnings(rendered.warnings);
      process.stdout.write(`::preview{file="${rendered.previewPath}"}\n`);
      return 0;
    }

    case 'show': {
      const id = args[0];
      if (!id) throw new DgError('bad_input', 'dg: usage: dg show <id> [ids...]');
      const doc = loadDoc(dgDir, id);
      const itemIds = args.slice(1);
      const text = itemIds.length > 0 ? formatShowItems(doc, itemIds) : formatShow(doc);
      process.stdout.write(`${text}\n`);
      return 0;
    }

    case 'check': {
      const id = args[0];
      if (!id) throw new DgError('bad_input', 'dg: usage: dg check <id>');
      const doc = loadDoc(dgDir, id);
      const styles = loadStyles();
      const resolved = resolveStyles(doc, styles);
      process.stdout.write(`${formatCheck(doc, resolved.warnings)}\n`);
      return 0;
    }

    case 'msg': {
      const raw = readStdin();
      const parsed = parseWireMessage(raw);
      const doc = loadDoc(dgDir, parsed.id);
      const staleNote =
        doc.version !== parsed.version
          ? `note: widget was @${parsed.version}, file is now @${doc.version}`
          : null;

      if (parsed.verb === 'ask') {
        const lines = [`ask ${parsed.id}@${parsed.version}`, `question: ${parsed.question}`];
        if (staleNote) lines.push(staleNote);
        lines.push(parsed.selection.length > 0 ? formatShowItems(doc, parsed.selection) : formatShow(doc));
        process.stdout.write(`${lines.join('\n')}\n`);
        return 0;
      }

      if (parsed.verb === 'change') {
        const lines = [
          `change ${parsed.id}@${parsed.version}`,
          `instruction: ${parsed.instruction}`,
          `then: dg apply ${parsed.id} --expect ${doc.version} --ops -`,
        ];
        if (staleNote) lines.push(staleNote);
        lines.push(parsed.selection.length > 0 ? formatShowItems(doc, parsed.selection) : formatShow(doc));
        process.stdout.write(`${lines.join('\n')}\n`);
        return 0;
      }

      if (parsed.verb === 'quiz') {
        const lines = [`quiz ${parsed.id}@${parsed.version}`];
        if (staleNote) lines.push(staleNote);
        lines.push(parsed.selection.length > 0 ? formatShowItems(doc, parsed.selection) : formatShow(doc));
        process.stdout.write(`${lines.join('\n')}\n`);
        return 0;
      }

      if (parsed.verb === 'apply') {
        if (doc.version !== parsed.version) {
          throw new DgError(
            'stale',
            `dg: stale: edits were made against @${parsed.version}, the file is at @${doc.version}`,
          );
        }
        const ops = parseOps(parsed.opsText);
        const result = applyOps(doc, ops);
        saveDoc(dgDir, result.doc, {
          expectVersion: parsed.version,
          staleMessage: (actual) =>
            `dg: stale: edits were made against @${parsed.version}, the file is at @${actual}`,
        });
        clearDraft(dgDir, parsed.id, parsed.version);
        const styles = loadStyles();
        const rendered = await renderDiagramHtml(dgDir, result.doc, styles);
        printWarnings(rendered.warnings);
        process.stdout.write(`${formatDelta(result.doc, result.changes)}\n`);
        process.stdout.write(`::preview{file="${rendered.previewPath}"}\n`);
        return 0;
      }

      // decide
      if (doc.version !== parsed.version) {
        throw new DgError(
          'stale',
          `dg: stale: decisions were made against @${parsed.version}, the file is at @${doc.version}`,
        );
      }
      if (!doc.decisions || doc.decisions.length === 0) {
        throw new DgError('stale', `dg: stale: no open decisions on ${parsed.id}@${doc.version}`);
      }
      const lines = [`decide ${parsed.id}@${parsed.version}`, ...formatDecideSummary(doc, parsed.answers, parsed.note)];
      const ops = collectDecideOps(doc, parsed.answers);
      if (ops.length > 0) {
        const result = applyOps(doc, ops);
        saveDoc(dgDir, result.doc, { expectVersion: parsed.version });
        clearDraft(dgDir, parsed.id, parsed.version);
        const styles = loadStyles();
        const rendered = await renderDiagramHtml(dgDir, result.doc, styles);
        printWarnings(rendered.warnings);
        lines.push(formatDelta(result.doc, result.changes));
        lines.push(`::preview{file="${rendered.previewPath}"}`);
      }
      process.stdout.write(`${lines.join('\n')}\n`);
      return 0;
    }

    default:
      throw new DgError('bad_input', `dg: unknown command "${cmd}"`);
  }
}

if (import.meta.url === `file://${process.argv[1]}`) {
  runCli(process.argv.slice(2)).then(
    (code) => {
      process.exitCode = code;
    },
    (err: unknown) => {
      if (err instanceof DgError) {
        process.stderr.write(`${err.message}\n`);
        process.exitCode = err.exitCode;
      } else {
        process.stderr.write(`dg: ${(err as Error).message ?? String(err)}\n`);
        process.exitCode = 1;
      }
    },
  );
}
