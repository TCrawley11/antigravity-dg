import { MAX_DECISIONS, MAX_OPTIONS, MIN_OPTIONS, allIds, cloneDoc } from './model.ts';
import { applyOps, parseOps } from './ops.ts';
import { DgError } from './types.ts';
import type { ApplyResult, Choice, DecideAnswer, Decision, Doc, Op } from './types.ts';

function normalizeChoice(raw: unknown, decisionIdx: number, optIdx: number): Choice {
  if (!raw || typeof raw !== 'object') {
    throw new DgError('bad_input', `dg: decision ${decisionIdx}: option ${optIdx + 1} must be an object`);
  }
  const obj = raw as Record<string, unknown>;
  const label = typeof obj.label === 'string' ? obj.label.trim() : '';
  if (!label) {
    throw new DgError('bad_input', `dg: decision ${decisionIdx}: option ${optIdx + 1} needs a non-empty label`);
  }
  const out: Choice = { label };
  if (typeof obj.detail === 'string' && obj.detail) out.detail = obj.detail;
  if (typeof obj.why === 'string' && obj.why) out.why = obj.why;
  if (typeof obj.cost === 'string' && obj.cost) out.cost = obj.cost;
  if (obj.recommended === true) out.recommended = true;
  if (typeof obj.ops === 'string' && obj.ops.trim()) out.ops = obj.ops.trim();
  return out;
}

export function coerceDecisions(raw: unknown): Decision[] {
  if (!Array.isArray(raw)) {
    throw new DgError('bad_input', 'dg: decisions JSON must be an array');
  }
  if (raw.length > MAX_DECISIONS) {
    throw new DgError('bad_input', `dg: at most ${MAX_DECISIONS} decisions allowed (got ${raw.length})`);
  }
  return raw.map((item, idx) => {
    const n = idx + 1;
    if (!item || typeof item !== 'object') {
      throw new DgError('bad_input', `dg: decision ${n} must be an object`);
    }
    const obj = item as Record<string, unknown>;
    const question = typeof obj.question === 'string' ? obj.question.trim() : '';
    if (!question) {
      throw new DgError('bad_input', `dg: decision ${n}: question cannot be empty`);
    }
    if (!Array.isArray(obj.options) || obj.options.length < MIN_OPTIONS || obj.options.length > MAX_OPTIONS) {
      throw new DgError(
        'bad_input',
        `dg: decision ${n}: must have ${MIN_OPTIONS}-${MAX_OPTIONS} options`,
      );
    }
    const options = obj.options.map((o, k) => normalizeChoice(o, n, k));
    const multi = obj.multi === true;
    if (!multi) {
      const recCount = options.filter((o) => o.recommended).length;
      if (recCount > 1) {
        throw new DgError('bad_input', `dg: decision ${n}: one-of decision may recommend at most one option`);
      }
    }
    const out: Decision = { question, options };
    if (Array.isArray(obj.anchors) && obj.anchors.length > 0) {
      out.anchors = obj.anchors.map(String);
    }
    if (multi) out.multi = true;
    return out;
  });
}

/**
 * Validates that every anchor exists and that every option's `ops` applies cleanly alone
 * and in combination with ops-carrying options of other decisions.
 */
export function validateDecisions(doc: Doc, decisions: Decision[]): void {
  const knownIds = allIds(doc);
  const parsedByDecision: Array<Array<{ optIndex: number; ops: Op[] }>> = [];

  for (let i = 0; i < decisions.length; i++) {
    const d = decisions[i]!;
    const n = i + 1;
    for (const anchor of d.anchors ?? []) {
      if (!knownIds.has(anchor)) {
        throw new DgError('bad_input', `dg: decision ${n}: unknown anchor "${anchor}"`);
      }
    }
    const entries: Array<{ optIndex: number; ops: Op[] }> = [];
    for (let k = 0; k < d.options.length; k++) {
      const opt = d.options[k]!;
      if (!opt.ops) continue;
      let ops: Op[];
      try {
        ops = parseOps(opt.ops);
        applyOps(doc, ops);
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        throw new DgError('bad_input', `dg: decision ${n}, option ${k + 1}: ${msg}`);
      }
      entries.push({ optIndex: k, ops });
    }
    parsedByDecision.push(entries);
  }

  // Pairwise compatibility check across distinct decisions.
  for (let i = 0; i < parsedByDecision.length; i++) {
    for (let j = i + 1; j < parsedByDecision.length; j++) {
      for (const a of parsedByDecision[i]!) {
        for (const b of parsedByDecision[j]!) {
          try {
            applyOps(doc, [...a.ops, ...b.ops]);
          } catch (err) {
            const msg = err instanceof Error ? err.message : String(err);
            throw new DgError(
              'bad_input',
              `dg: decisions ${i + 1} (option ${a.optIndex + 1}) and ${j + 1} (option ${b.optIndex + 1}) conflict: ${msg}`,
            );
          }
        }
      }
    }
  }
}

export function collectDecideOps(doc: Doc, answers: DecideAnswer[]): Op[] {
  const decisions = doc.decisions ?? [];
  const ops: Op[] = [];
  for (const ans of answers) {
    const d = decisions[ans.decision - 1];
    if (!d) {
      throw new DgError('bad_input', `dg: unknown decision ${ans.decision}`);
    }
    for (const pickIdx of ans.picks) {
      const opt = d.options[pickIdx];
      if (!opt) {
        throw new DgError('bad_input', `dg: decision ${ans.decision}: unknown option index ${pickIdx}`);
      }
      if (opt.ops) {
        ops.push(...parseOps(opt.ops));
      }
    }
  }
  return ops;
}

export function previewDecide(doc: Doc, answers: DecideAnswer[]): ApplyResult {
  const ops = collectDecideOps(doc, answers);
  if (ops.length === 0) {
    return {
      doc: cloneDoc(doc),
      changes: [],
      diff: { fromVersion: doc.version, toVersion: doc.version, changes: [] },
    };
  }
  return applyOps(doc, ops);
}
