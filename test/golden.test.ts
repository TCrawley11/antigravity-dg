import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import { applyOps } from '../src/core/ops.ts';
import { buildApplyMessage, buildDecideMessage, buildRequestMessage } from '../src/core/wire.ts';
import type { Doc, Op } from '../src/core/types.ts';

const REPO_ROOT = path.resolve(import.meta.dirname, '..');
const GOLDEN_DIR = path.join(REPO_ROOT, 'dg-antigravity', 'reference', 'golden');
const DG_BIN = path.join(REPO_ROOT, 'bin', 'dg');

function readGolden(name: string): string {
  return fs.readFileSync(path.join(GOLDEN_DIR, name), 'utf8');
}

function runDg(
  args: string[],
  workDir: string,
  dgDir: string,
  stdin?: string,
): { out: string; exit: number } {
  const res = spawnSync(DG_BIN, args, {
    cwd: workDir,
    env: { ...process.env, DG_DIR: dgDir, DG_STYLES: path.join(REPO_ROOT, 'styles.json') },
    input: stdin,
    encoding: 'utf8',
  });
  const combined = `${res.stdout ?? ''}${res.stderr ?? ''}`
    .replaceAll(workDir, '<work>')
    .replaceAll(REPO_ROOT, '<dg-install>');
  return { out: combined, exit: res.status ?? 1 };
}

describe('golden transcript parity (dg 0.1.0 contract + known defect fix)', () => {
  it('matches all 16 golden cases (with near-match warning fix on case 14)', () => {
    assert.ok(fs.existsSync(GOLDEN_DIR), `golden dir missing at ${GOLDEN_DIR}`);
    const work = fs.mkdtempSync(path.join(os.tmpdir(), 'dg-golden-'));
    const dgDir = path.join(work, '.dg');

    try {
      const checkCase = (name: string, args: string[], stdin?: string) => {
        const res = runDg(args, work, dgDir, stdin);
        const expectedExit = Number(readGolden(`${name}.exit`).trim());
        const expectedOut = readGolden(`${name}.out`);
        assert.equal(res.exit, expectedExit, `${name}: exit code mismatch (out=${res.out})`);
        assert.equal(res.out, expectedOut, `${name}: output mismatch`);
      };

      checkCase('01-kinds', ['kinds']);
      checkCase('02-import', ['import', 'demo', '--render'], readGolden('demo.import.json'));
      checkCase('03-decisions', ['decisions', 'demo', '--expect', '1', '--render'], readGolden('demo.decisions.json'));
      checkCase('04-show', ['show', 'demo']);
      checkCase('05-show-items', ['show', 'demo', 'det', 'e1']);
      checkCase('06-check', ['check', 'demo']);

      // Verify wire messages + preview match reference/golden/messages.json.
      const demoV2 = JSON.parse(fs.readFileSync(path.join(dgDir, 'demo.dg.json'), 'utf8')) as Doc;
      const refMessages = JSON.parse(readGolden('messages.json')) as Record<string, unknown>;
      const applyOpList: Op[] = [
        { op: 'rename', id: 'det', label: 'YOLO detector' },
        { op: 'add', id: 'trk', label: 'Tracker' },
        { op: 'link', from: 'det', to: 'trk', label: 'boxes' },
      ];
      const previewRes = applyOps(demoV2, applyOpList);
      const messages = {
        ask: buildRequestMessage(demoV2, 'ask', ['det', 'e1'], 'Why 30 Hz?'),
        change: buildRequestMessage(demoV2, 'change', ['det'], 'Split detector into preprocess and infer'),
        quiz: buildRequestMessage(demoV2, 'quiz', [], ''),
        apply: buildApplyMessage(demoV2, applyOpList),
        preview: { doc: previewRes.doc, changes: previewRes.changes },
        decide: buildDecideMessage(demoV2, [{ decision: 1, picks: [1] }], 'Also keep raw boxes please'),
      };
      assert.deepEqual(messages, refMessages, 'wire messages + preview must match reference messages.json');

      checkCase('07-msg-ask', ['msg'], messages.ask);
      checkCase('08-msg-change', ['msg'], messages.change);
      checkCase('09-msg-quiz', ['msg'], messages.quiz);
      checkCase('10-msg-decide', ['msg'], messages.decide);
      checkCase('11-msg-apply-stale', ['msg'], messages.apply);
      checkCase('12-apply-bad-op', ['apply', 'demo', '--expect', '3', '--ops', '-'], 'rename nosuch "X"');
      checkCase('13-show-missing', ['show', 'nosuch']);

      // Case 14: intended Phase 1 defect fix - import warns on unknown kind with near-match hint on stderr.
      const c14 = runDg(['import', 'k'], work, dgDir, readGolden('unknown-kind.import.json'));
      assert.equal(c14.exit, 0);
      assert.equal(
        c14.out,
        `${readGolden('14-unknown-kind.out')}dg: warning: node "a": unknown kind "tests" (did you mean "test"?)\n`,
      );

      checkCase(
        '15-apply-ok',
        ['apply', 'demo', '--expect', '3', '--ops', '-', '--render'],
        'add trk2 "Tracker 2"; link trk trk2',
      );

      const files = fs.readdirSync(dgDir).sort().join('\n') + '\n';
      assert.equal(files, readGolden('16-files.out'));
    } finally {
      fs.rmSync(work, { recursive: true, force: true });
    }
  });
});
