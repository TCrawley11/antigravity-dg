import path from 'node:path';
import { coerceDecisions, collectDecideOps, previewDecide, validateDecisions } from '../core/decisions.ts';
import {
  formatCheck,
  formatCounts,
  formatDecisionsSummary,
  formatDelta,
  formatShow,
  formatShowItems,
} from '../core/format.ts';
import {
  MAX_RENDER_BYTES,
  cloneDoc,
  coerceImportDoc,
  createEmptyDoc,
  findItem,
  itemKindOf,
  normalizeDirection,
  normalizeRole,
} from '../core/model.ts';
import { applyOps, parseOps } from '../core/ops.ts';
import {
  clearDraft,
  computeCoverage,
  diagramPath,
  listDiagrams,
  loadDoc,
  loadDocIfExists,
  loadDraft,
  saveDoc,
  saveDraft,
} from '../core/store.ts';
import { defaultStylesPath, formatKinds, loadStyles, resolveStyles } from '../core/styles.ts';
import { DgError } from '../core/types.ts';
import type { DecideAnswer, Doc, Op, VersionDiff } from '../core/types.ts';
import {
  buildApplyMessage,
  buildDecideMessage,
  formatDecideSummary,
  parseWireMessage,
} from '../core/wire.ts';
import { computeLayout } from '../layout/elk.ts';
import { changeSummary } from '../widget/logic.ts';
import { MAX_TOOL_PAYLOAD_BYTES } from './types.ts';
import type {
  ApplyAppPayload,
  DgToolHandlers,
  DiagramPayload,
  HandlerContext,
  PreviewPayload,
  ToolResponse,
} from './types.ts';

export function createDgHandlers(ctx: HandlerContext): DgToolHandlers {
  const diffCache = new Map<string, VersionDiff>();

  const diffKey = (dgDir: string, id: string, version: number) => `${dgDir}::${id}@${version}`;

  async function resolvePaths(workspace?: string): Promise<{ workspaceRoot: string; dgDir: string }> {
    if (workspace) {
      const abs = path.resolve(workspace);
      if (path.basename(abs) === '.dg') {
        return { workspaceRoot: path.dirname(abs), dgDir: abs };
      }
      return { workspaceRoot: abs, dgDir: path.join(abs, '.dg') };
    }
    const workspaceRoot = path.resolve(await ctx.getDefaultWorkspace());
    const dgDir = process.env.DG_DIR ? path.resolve(process.env.DG_DIR) : path.join(workspaceRoot, '.dg');
    return { workspaceRoot, dgDir };
  }

  function stylesConfig() {
    return loadStyles(ctx.stylesPath ?? defaultStylesPath());
  }

  async function buildPayload(
    dgDir: string,
    workspaceRoot: string,
    doc: Doc,
    options: { diff?: VersionDiff; capForTrajectory: boolean; enforceSizeCap?: boolean },
  ): Promise<DiagramPayload> {
    if (options.enforceSizeCap) {
      const docBytes = Buffer.byteLength(JSON.stringify(doc), 'utf8');
      if (docBytes > MAX_RENDER_BYTES) {
        throw new DgError(
          'render_failed',
          `dg: diagram "${doc.id}" is ${docBytes} bytes (limit ${MAX_RENDER_BYTES} bytes)`,
        );
      }
    }

    const styles = resolveStyles(doc, stylesConfig());
    const layout = await computeLayout(doc, styles);
    const coverage = computeCoverage(dgDir, doc, styles);
    const diff = options.diff ?? diffCache.get(diffKey(dgDir, doc.id, doc.version));
    const draft = loadDraft(dgDir, doc.id, doc.version);
    const diagrams = listDiagrams(dgDir);
    const full: DiagramPayload = {
      id: doc.id,
      version: doc.version,
      workspaceRoot,
      doc,
      layout,
      styles,
      ...(coverage ? { coverage } : {}),
      ...(diff ? { diff } : {}),
      draft,
      diagrams,
    };
    if (options.capForTrajectory && Buffer.byteLength(JSON.stringify(full), 'utf8') > MAX_TOOL_PAYLOAD_BYTES) {
      return {
        id: doc.id,
        version: doc.version,
        workspaceRoot,
        tooLarge: true,
      };
    }
    return full;
  }

  async function wrap<T>(fn: () => Promise<ToolResponse<T>>): Promise<ToolResponse<T>> {
    try {
      return await fn();
    } catch (err) {
      if (err instanceof DgError) {
        return { text: err.message, isError: true, errorKind: err.kind };
      }
      const msg = err instanceof Error ? err.message : String(err);
      return { text: `dg: ${msg}`, isError: true, errorKind: 'bad_input' };
    }
  }

  function defaultDiagramId(dgDir: string): string | null {
    const all = listDiagrams(dgDir);
    if (all.length === 0) return null;
    // Prefer the most recently modified architecture diagram over standalone tests tabs.
    const arch = all.filter((d) => d.role !== 'tests').sort((a, b) => b.mtimeMs - a.mtimeMs);
    if (arch[0]) return arch[0].id;
    return [...all].sort((a, b) => b.mtimeMs - a.mtimeMs)[0]?.id ?? null;
  }

  function computeDecisionTags(doc: Doc): string[][] {
    const decisions = doc.decisions ?? [];
    return decisions.map((d, i) =>
      d.options.map((opt, k) => {
        if (!opt.ops) return '';
        try {
          const prev = previewDecide(doc, [{ decision: i + 1, picks: [k] }]);
          return (
            changeSummary(prev.changes, (id) => {
              const item = findItem(prev.doc, id) ?? findItem(doc, id);
              const kind = itemKindOf(prev.doc, id) ?? itemKindOf(doc, id);
              return { label: item?.label ?? id, edge: kind === 'edge' };
            }) || 'edits diagram'
          );
        } catch {
          return 'edits diagram';
        }
      }),
    );
  }

  return {
    dgNew: (args) =>
      wrap(async () => {
        const { dgDir } = await resolvePaths(args.workspace);
        if (loadDocIfExists(dgDir, args.id)) {
          throw new DgError('bad_input', `dg: diagram "${args.id}" already exists`);
        }
        const doc = createEmptyDoc(args.id, args.title, normalizeDirection(args.direction), {
          role: normalizeRole(args.role),
          for: args.for,
        });
        saveDoc(dgDir, doc);
        return { text: formatCounts(doc) };
      }),

    dgImport: (args) =>
      wrap(async () => {
        const { workspaceRoot, dgDir } = await resolvePaths(args.workspace);
        const existing = loadDocIfExists(dgDir, args.id);
        let nextVersion = 1;
        if (existing) {
          if (args.expect === undefined) {
            throw new DgError(
              'stale',
              `dg: stale: "${args.id}" already exists at @${existing.version} (pass expect=${existing.version})`,
            );
          }
          if (existing.version !== args.expect) {
            throw new DgError('stale', `dg: stale: expected @${args.expect}, the file is at @${existing.version}`);
          }
          nextVersion = existing.version + 1;
        } else if (args.expect !== undefined) {
          throw new DgError('missing', `dg: ${diagramPath(dgDir, args.id)} not found`);
        }

        const doc = coerceImportDoc(args.doc, args.id, nextVersion);
        const resolved = resolveStyles(doc, stylesConfig());
        saveDoc(dgDir, doc, existing ? { expectVersion: args.expect } : undefined);
        const payload = await buildPayload(dgDir, workspaceRoot, doc, { capForTrajectory: true });
        const lines = [...resolved.warnings, formatCounts(doc)];
        return { text: lines.join('\n'), structured: payload };
      }),

    dgApply: (args) =>
      wrap(async () => {
        const { workspaceRoot, dgDir } = await resolvePaths(args.workspace);
        const doc = loadDoc(dgDir, args.id);
        if (doc.version !== args.expect) {
          throw new DgError('stale', `dg: stale: expected @${args.expect}, the file is at @${doc.version}`);
        }
        const ops = parseOps(args.ops);
        const res = applyOps(doc, ops);
        saveDoc(dgDir, res.doc, { expectVersion: args.expect });
        clearDraft(dgDir, args.id, args.expect);
        diffCache.set(diffKey(dgDir, res.doc.id, res.doc.version), res.diff);
        const payload = await buildPayload(dgDir, workspaceRoot, res.doc, {
          diff: res.diff,
          capForTrajectory: true,
        });
        return { text: formatDelta(res.doc, res.changes), structured: payload };
      }),

    dgDecisions: (args) =>
      wrap(async () => {
        const { workspaceRoot, dgDir } = await resolvePaths(args.workspace);
        const doc = loadDoc(dgDir, args.id);
        if (doc.version !== args.expect) {
          throw new DgError('stale', `dg: stale: expected @${args.expect}, the file is at @${doc.version}`);
        }
        const decisions = coerceDecisions(args.decisions);
        validateDecisions(doc, decisions);
        const updated = cloneDoc(doc);
        updated.version = doc.version + 1;
        if (decisions.length > 0) updated.decisions = decisions;
        else delete updated.decisions;
        saveDoc(dgDir, updated, { expectVersion: args.expect });
        const payload = await buildPayload(dgDir, workspaceRoot, updated, { capForTrajectory: true });
        return { text: formatDecisionsSummary(updated), structured: payload };
      }),

    dgShow: (args) =>
      wrap(async () => {
        const { dgDir } = await resolvePaths(args.workspace);
        const doc = loadDoc(dgDir, args.id);
        const text = args.items && args.items.length > 0 ? formatShowItems(doc, args.items) : formatShow(doc);
        return { text };
      }),

    dgCheck: (args) =>
      wrap(async () => {
        const { dgDir } = await resolvePaths(args.workspace);
        const doc = loadDoc(dgDir, args.id);
        const resolved = resolveStyles(doc, stylesConfig());
        return { text: formatCheck(doc, resolved.warnings) };
      }),

    dgKinds: () =>
      wrap(async () => {
        return { text: formatKinds(stylesConfig()) };
      }),

    dgMsg: (args) =>
      wrap(async () => {
        const { workspaceRoot, dgDir } = await resolvePaths(args.workspace);
        const parsed = parseWireMessage(args.message);
        const doc = loadDoc(dgDir, parsed.id);
        const staleNote =
          doc.version !== parsed.version
            ? `note: widget was @${parsed.version}, file is now @${doc.version}`
            : null;

        if (parsed.verb === 'ask') {
          const lines = [`ask ${parsed.id}@${parsed.version}`, `question: ${parsed.question}`];
          if (staleNote) lines.push(staleNote);
          lines.push(parsed.selection.length > 0 ? formatShowItems(doc, parsed.selection) : formatShow(doc));
          return { text: lines.join('\n') };
        }
        if (parsed.verb === 'change') {
          const lines = [
            `change ${parsed.id}@${parsed.version}`,
            `instruction: ${parsed.instruction}`,
            `then: dg_apply id="${parsed.id}" expect=${doc.version}`,
          ];
          if (staleNote) lines.push(staleNote);
          lines.push(parsed.selection.length > 0 ? formatShowItems(doc, parsed.selection) : formatShow(doc));
          return { text: lines.join('\n') };
        }
        if (parsed.verb === 'quiz') {
          const lines = [`quiz ${parsed.id}@${parsed.version}`];
          if (staleNote) lines.push(staleNote);
          lines.push(parsed.selection.length > 0 ? formatShowItems(doc, parsed.selection) : formatShow(doc));
          return { text: lines.join('\n') };
        }
        if (parsed.verb === 'apply') {
          if (doc.version !== parsed.version) {
            throw new DgError(
              'stale',
              `dg: stale: edits were made against @${parsed.version}, the file is at @${doc.version}`,
            );
          }
          const ops = parseOps(parsed.opsText);
          const res = applyOps(doc, ops);
          saveDoc(dgDir, res.doc, { expectVersion: parsed.version });
          clearDraft(dgDir, parsed.id, parsed.version);
          diffCache.set(diffKey(dgDir, res.doc.id, res.doc.version), res.diff);
          const payload = await buildPayload(dgDir, workspaceRoot, res.doc, {
            diff: res.diff,
            capForTrajectory: true,
          });
          return { text: formatDelta(res.doc, res.changes), structured: payload };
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
          const res = applyOps(doc, ops);
          saveDoc(dgDir, res.doc, { expectVersion: parsed.version });
          clearDraft(dgDir, parsed.id, parsed.version);
          diffCache.set(diffKey(dgDir, res.doc.id, res.doc.version), res.diff);
          const payload = await buildPayload(dgDir, workspaceRoot, res.doc, {
            diff: res.diff,
            capForTrajectory: true,
          });
          lines.push(formatDelta(res.doc, res.changes));
          return { text: lines.join('\n'), structured: payload };
        }
        return { text: lines.join('\n') };
      }),

    dgRender: (args) =>
      wrap(async () => {
        const { workspaceRoot, dgDir } = await resolvePaths(args.workspace);
        const doc = loadDoc(dgDir, args.id);
        const resolved = resolveStyles(doc, stylesConfig());
        const payload = await buildPayload(dgDir, workspaceRoot, doc, { capForTrajectory: true });
        return { text: [...resolved.warnings, formatCounts(doc)].join('\n'), structured: payload };
      }),

    dgStudio: (args) =>
      wrap(async () => {
        const { workspaceRoot, dgDir } = await resolvePaths(args.workspace);
        const targetId = args.id ?? defaultDiagramId(dgDir);
        if (!targetId) {
          return {
            text: `No diagrams in ${dgDir} yet.`,
            structured: { id: '', version: 0, workspaceRoot, diagrams: [] },
          };
        }
        const doc = loadDoc(dgDir, targetId);
        const resolved = resolveStyles(doc, stylesConfig());
        const payload = await buildPayload(dgDir, workspaceRoot, doc, { capForTrajectory: true });
        return {
          text: [...resolved.warnings, formatShow(doc)].join('\n'),
          structured: payload,
        };
      }),

    dgAppList: (args) =>
      wrap(async () => {
        const { workspaceRoot, dgDir } = await resolvePaths(args.workspace);
        const diagrams = listDiagrams(dgDir);
        return { text: `${diagrams.length} diagram(s)`, structured: { workspaceRoot, diagrams } };
      }),

    dgAppLoad: (args) =>
      wrap(async () => {
        const { workspaceRoot, dgDir } = await resolvePaths(args.workspace);
        const doc = loadDoc(dgDir, args.id);
        const payload = await buildPayload(dgDir, workspaceRoot, doc, { capForTrajectory: false });
        return { text: formatCounts(doc), structured: payload };
      }),

    dgAppPreview: (args) =>
      wrap<PreviewPayload>(async () => {
        const { dgDir } = await resolvePaths(args.workspace);
        const doc = loadDoc(dgDir, args.id);
        if (doc.version !== args.version) {
          throw new DgError('stale', `dg: stale: preview against @${args.version}, the file is at @${doc.version}`);
        }
        if (args.answers !== undefined) {
          const answers: DecideAnswer[] = args.answers;
          const prev = previewDecide(doc, answers);
          const wireMessage =
            answers.length > 0 || (args.note ?? '').trim()
              ? buildDecideMessage(doc, answers, args.note ?? '')
              : '';
          const tags = computeDecisionTags(doc);
          return {
            text: `preview ${doc.id}@${doc.version}`,
            structured: { doc: prev.doc, changes: prev.changes, wireMessage, tags },
          };
        }
        const ops: Op[] = args.ops ?? [];
        if (ops.length === 0) {
          return {
            text: `preview ${doc.id}@${doc.version}`,
            structured: { doc: cloneDoc(doc), changes: [], wireMessage: '' },
          };
        }
        const prev = applyOps(doc, ops);
        return {
          text: `preview ${doc.id}@${doc.version}`,
          structured: {
            doc: prev.doc,
            changes: prev.changes,
            wireMessage: buildApplyMessage(doc, ops),
          },
        };
      }),

    dgAppApply: (args) =>
      wrap<ApplyAppPayload>(async () => {
        const { workspaceRoot, dgDir } = await resolvePaths(args.workspace);
        const doc = loadDoc(dgDir, args.id);
        if (doc.version !== args.expect) {
          throw new DgError(
            'stale',
            `dg: stale: edits were made against @${args.expect}, the file is at @${doc.version}`,
          );
        }
        const res = applyOps(doc, args.ops);
        saveDoc(dgDir, res.doc, { expectVersion: args.expect });
        clearDraft(dgDir, args.id, args.expect);
        diffCache.set(diffKey(dgDir, res.doc.id, res.doc.version), res.diff);
        const payload = await buildPayload(dgDir, workspaceRoot, res.doc, {
          diff: res.diff,
          capForTrajectory: false,
        });
        const wireMessage = buildApplyMessage({ id: args.id, version: args.expect }, args.ops);
        return {
          text: formatDelta(res.doc, res.changes),
          structured: { ...payload, wireMessage },
        };
      }),

    dgAppDecide: (args) =>
      wrap<ApplyAppPayload>(async () => {
        const { workspaceRoot, dgDir } = await resolvePaths(args.workspace);
        const doc = loadDoc(dgDir, args.id);
        if (doc.version !== args.expect) {
          throw new DgError(
            'stale',
            `dg: stale: decisions were made against @${args.expect}, the file is at @${doc.version}`,
          );
        }
        if (!doc.decisions || doc.decisions.length === 0) {
          throw new DgError('stale', `dg: stale: no open decisions on ${args.id}@${doc.version}`);
        }
        const wireMessage = buildDecideMessage({ id: args.id, version: args.expect }, args.answers, args.note ?? '');
        const ops = collectDecideOps(doc, args.answers);
        let finalDoc = doc;
        let diff: VersionDiff | undefined;
        if (ops.length > 0) {
          const res = applyOps(doc, ops);
          saveDoc(dgDir, res.doc, { expectVersion: args.expect });
          diff = res.diff;
          diffCache.set(diffKey(dgDir, res.doc.id, res.doc.version), res.diff);
          finalDoc = res.doc;
        }
        clearDraft(dgDir, args.id, args.expect);
        const payload = await buildPayload(dgDir, workspaceRoot, finalDoc, {
          diff,
          capForTrajectory: false,
        });
        return {
          text: wireMessage,
          structured: { ...payload, wireMessage },
        };
      }),

    dgAppDraftSave: (args) =>
      wrap(async () => {
        const { dgDir } = await resolvePaths(args.workspace);
        saveDraft(dgDir, args.draft);
        return { text: `draft saved ${args.draft.id}@${args.draft.version}`, structured: { saved: true as const } };
      }),

    dgAppDraftClear: (args) =>
      wrap(async () => {
        const { dgDir } = await resolvePaths(args.workspace);
        clearDraft(dgDir, args.id, args.version);
        return { text: `draft cleared ${args.id}@${args.version}`, structured: { cleared: true as const } };
      }),
  };
}
