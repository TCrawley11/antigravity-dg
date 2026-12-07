import { labelOf } from './model.ts';
import { DgError } from './types.ts';
import type { DecideAnswer, Doc, Op } from './types.ts';

export function quoteOpString(value: string): string {
  return `"${value.replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"`;
}

export function formatOp(op: Op): string {
  switch (op.op) {
    case 'rename':
      return `rename ${op.id} ${quoteOpString(op.label)}`;
    case 'add':
      return op.group
        ? `add ${op.id} ${quoteOpString(op.label)} in ${op.group}`
        : `add ${op.id} ${quoteOpString(op.label)}`;
    case 'group':
      return op.parent
        ? `group ${op.id} ${quoteOpString(op.label)} in ${op.parent}`
        : `group ${op.id} ${quoteOpString(op.label)}`;
    case 'del':
      return `del ${op.id}`;
    case 'link':
      return op.label
        ? `link ${op.from} ${op.to} ${quoteOpString(op.label)}`
        : `link ${op.from} ${op.to}`;
    case 'unlink':
      return `unlink ${op.edge}`;
    case 'move':
      return `move ${op.id} ${op.to ?? 'root'}`;
    case 'note':
      return `note ${op.id} ${quoteOpString(op.text)}`;
    case 'kind':
      return `kind ${op.id} ${op.kind ?? 'auto'}`;
  }
}

export function buildRequestMessage(
  doc: Pick<Doc, 'id' | 'version'>,
  verb: 'ask' | 'change' | 'quiz',
  selection: string[],
  text: string,
): string {
  const trimmed = text.trim();
  if ((verb === 'ask' || verb === 'change') && !trimmed) {
    throw new DgError('bad_input', `${verb} requires a non-empty message`);
  }
  const sel = `[${selection.join(',')}]`;
  const base = `dg ${verb} ${doc.id}@${doc.version} ${sel}`;
  return trimmed ? `${base} ${trimmed}` : base;
}

export function buildApplyMessage(doc: Pick<Doc, 'id' | 'version'>, ops: Op[]): string {
  if (ops.length === 0) return '';
  return `dg apply ${doc.id}@${doc.version} ${ops.map(formatOp).join('; ')}`;
}

export function buildDecideMessage(
  doc: Pick<Doc, 'id' | 'version'>,
  answers: DecideAnswer[],
  note = '',
): string {
  const parts: string[] = [];
  for (const ans of answers) {
    const tokens: string[] = ans.picks.map((k) => String.fromCharCode(97 + k));
    const other = ans.other?.replace(/\s+/g, ' ').trim();
    if (other) {
      tokens.push(quoteOpString(other));
    }
    if (tokens.length > 0) {
      parts.push(`${ans.decision}=${tokens.join(',')}`);
    }
  }
  const cleanNote = note.trim();
  if (parts.length === 0 && !cleanNote) {
    throw new DgError('bad_input', 'pick at least one option or write a message');
  }
  const body = parts.join(' ');
  const head = `dg decide ${doc.id}@${doc.version}`;
  if (body && cleanNote) return `${head} ${body} -- ${cleanNote}`;
  if (body) return `${head} ${body}`;
  return `${head} -- ${cleanNote}`;
}

export type ParsedWireMessage =
  | { verb: 'ask'; id: string; version: number; selection: string[]; question: string }
  | { verb: 'change'; id: string; version: number; selection: string[]; instruction: string }
  | { verb: 'quiz'; id: string; version: number; selection: string[] }
  | { verb: 'apply'; id: string; version: number; opsText: string }
  | { verb: 'decide'; id: string; version: number; answers: DecideAnswer[]; note: string };

const HEAD_RE = /^dg\s+(ask|change|quiz|apply|decide)\s+([A-Za-z0-9_-]{1,64})@(\d+)(?:\s+([\s\S]*))?$/;

export function parseWireMessage(raw: string): ParsedWireMessage {
  const trimmed = raw.trim();
  const match = HEAD_RE.exec(trimmed);
  if (!match) {
    throw new DgError('bad_input', 'dg: invalid widget message (expected "dg <verb> <id>@<version> ...")');
  }
  const verb = match[1] as ParsedWireMessage['verb'];
  const id = match[2]!;
  const version = Number(match[3]);
  const rest = (match[4] ?? '').trim();

  if (verb === 'ask' || verb === 'change' || verb === 'quiz') {
    const selMatch = /^\[([^\]]*)\](?:\s+([\s\S]*))?$/.exec(rest);
    if (!selMatch) {
      throw new DgError('bad_input', `dg: ${verb} message missing [selection]`);
    }
    const selInner = selMatch[1]!.trim();
    const selection = selInner ? selInner.split(',').map((s) => s.trim()).filter(Boolean) : [];
    const text = (selMatch[2] ?? '').trim();
    if (verb === 'ask') {
      if (!text) throw new DgError('bad_input', 'dg: ask message missing question');
      return { verb, id, version, selection, question: text };
    }
    if (verb === 'change') {
      if (!text) throw new DgError('bad_input', 'dg: change message missing instruction');
      return { verb, id, version, selection, instruction: text };
    }
    return { verb, id, version, selection };
  }

  if (verb === 'apply') {
    if (!rest) throw new DgError('bad_input', 'dg: apply message missing ops');
    return { verb, id, version, opsText: rest };
  }

  // decide
  const { answersPart, note } = splitDecideNote(rest);
  const answers = parseDecideTokens(answersPart);
  return { verb: 'decide', id, version, answers, note };
}

function splitDecideNote(rest: string): { answersPart: string; note: string } {
  let inQuotes = false;
  let escape = false;
  for (let i = 0; i < rest.length; i++) {
    const ch = rest[i]!;
    if (escape) {
      escape = false;
      continue;
    }
    if (ch === '\\' && inQuotes) {
      escape = true;
      continue;
    }
    if (ch === '"') {
      inQuotes = !inQuotes;
      continue;
    }
    if (!inQuotes && rest.startsWith('--', i)) {
      const prevOk = i === 0 || /\s/.test(rest[i - 1]!);
      const nextOk = i + 2 === rest.length || /\s/.test(rest[i + 2]!);
      if (prevOk && nextOk) {
        return {
          answersPart: rest.slice(0, i).trim(),
          note: rest.slice(i + 2).trim(),
        };
      }
    }
  }
  return { answersPart: rest.trim(), note: '' };
}

function parseDecideTokens(input: string): DecideAnswer[] {
  if (!input) return [];
  const answers: DecideAnswer[] = [];
  let i = 0;
  while (i < input.length) {
    while (i < input.length && /\s/.test(input[i]!)) i++;
    if (i >= input.length) break;

    const numStart = i;
    while (i < input.length && /\d/.test(input[i]!)) i++;
    if (i === numStart || input[i] !== '=') {
      throw new DgError('bad_input', `dg: invalid decide answer near "${input.slice(numStart)}"`);
    }
    const decision = Number(input.slice(numStart, i));
    i++; // skip '='

    const picks: number[] = [];
    let other: string | undefined;

    while (i < input.length && !/\s/.test(input[i]!)) {
      if (input[i] === ',') {
        i++;
        continue;
      }
      if (input[i] === '"') {
        i++;
        let buf = '';
        let closed = false;
        while (i < input.length) {
          const c = input[i++]!;
          if (c === '\\') {
            if (i >= input.length) throw new DgError('bad_input', 'dg: unterminated escape in decide answer');
            const next = input[i++]!;
            if (next === '"' || next === '\\') buf += next;
            else throw new DgError('bad_input', `dg: invalid escape \\${next} in decide answer`);
          } else if (c === '"') {
            closed = true;
            break;
          } else {
            buf += c;
          }
        }
        if (!closed) throw new DgError('bad_input', 'dg: unterminated quote in decide answer');
        other = buf;
      } else {
        const tokStart = i;
        while (i < input.length && !/[\s,"]/.test(input[i]!)) i++;
        const tok = input.slice(tokStart, i);
        if (/^[a-f]+$/i.test(tok)) {
          for (const ch of tok.toLowerCase()) {
            picks.push(ch.charCodeAt(0) - 97);
          }
        } else {
          other = tok;
        }
      }
    }

    answers.push(other !== undefined ? { decision, picks, other } : { decision, picks });
  }
  return answers;
}

export function formatDecideSummary(doc: Doc, answers: DecideAnswer[], note: string): string[] {
  const decisions = doc.decisions ?? [];
  const lines: string[] = [];
  for (let i = 0; i < decisions.length; i++) {
    const n = i + 1;
    const d = decisions[i]!;
    const ans = answers.find((a) => a.decision === n);
    const anchorsText =
      d.anchors && d.anchors.length > 0
        ? ` (about: ${d.anchors.map((a) => `${labelOf(doc, a)} (${a})`).join(', ')})`
        : '';
    lines.push(`${n}. ${d.question}${anchorsText}`);
    if (!ans || (ans.picks.length === 0 && !ans.other)) {
      lines.push('   (skipped)');
      continue;
    }
    for (const k of ans.picks) {
      const opt = d.options[k];
      if (!opt) {
        throw new DgError('bad_input', `dg: decision ${n}: unknown option index ${k}`);
      }
      const letter = String.fromCharCode(97 + k);
      const detail = opt.detail ? `: ${opt.detail}` : '';
      const rec = opt.recommended ? ' [recommended]' : '';
      lines.push(`   ${letter}) ${opt.label}${detail}${rec}`);
    }
    if (ans.other) {
      lines.push(`   other: ${ans.other}`);
    }
  }
  if (note) {
    lines.push(`message: ${note}`);
  }
  return lines;
}
