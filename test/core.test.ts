import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import { renderDiagramHtml } from '../src/cli/render.ts';
import { coerceDecisions, validateDecisions } from '../src/core/decisions.ts';
import { formatShow, formatShowItems } from '../src/core/format.ts';
import { coerceImportDoc, isValidId } from '../src/core/model.ts';
import { clearDraft, listDiagrams, loadDoc, loadDraft, saveDoc, saveDraft } from '../src/core/store.ts';
import { loadStyles, matchSrcGlob, resolveStyles, suggestNearKind } from '../src/core/styles.ts';
import { DgError } from '../src/core/types.ts';
import {
  buildApplyMessage,
  buildDecideMessage,
  buildRequestMessage,
  parseWireMessage,
} from '../src/core/wire.ts';
import { computeLayout } from '../src/layout/elk.ts';

describe('styles & near-match warnings', () => {
  it('matches src globs with and without :line suffixes', () => {
    assert.equal(matchSrcGlob('tests/test_det.py:1', '**/tests/**'), true);
    assert.equal(matchSrcGlob('src/detector_test.rs:42', '**/*_test.*'), true);
    assert.equal(matchSrcGlob('config/det.yaml:1', '**/*.yaml'), true);
    assert.equal(matchSrcGlob('src/detector.cpp:12', '**/tests/**'), false);
  });

  it('warns on unknown kinds and suggests near match (tests -> test)', () => {
    const styles = loadStyles();
    assert.equal(suggestNearKind('tests', styles.kinds.map((k) => k.name)), 'test');
    const doc = coerceImportDoc(
      {
        title: 'Kinds',
        nodes: [{ id: 'a', label: 'A tests', kind: 'tests' }],
        edges: [],
      },
      'k',
      1,
    );
    const resolved = resolveStyles(doc, styles);
    assert.equal(resolved.resolved.nodes['a'], 'process');
    assert.equal(resolved.warnings.length, 1);
    assert.match(resolved.warnings[0]!, /unknown kind "tests" \(did you mean "test"\?\)/);
  });
});

describe('wire builders & parsers', () => {
  it('reproduces reference golden wire messages byte-for-byte', () => {
    const doc = { id: 'demo', version: 2 };
    assert.equal(buildRequestMessage(doc, 'ask', ['det', 'e1'], 'Why 30 Hz?'), 'dg ask demo@2 [det,e1] Why 30 Hz?');
    assert.equal(
      buildRequestMessage(doc, 'change', ['det'], 'Split detector into preprocess and infer'),
      'dg change demo@2 [det] Split detector into preprocess and infer',
    );
    assert.equal(buildRequestMessage(doc, 'quiz', [], ''), 'dg quiz demo@2 []');
    assert.equal(
      buildApplyMessage(doc, [
        { op: 'rename', id: 'det', label: 'YOLO detector' },
        { op: 'add', id: 'trk', label: 'Tracker' },
        { op: 'link', from: 'det', to: 'trk', label: 'boxes' },
      ]),
      'dg apply demo@2 rename det "YOLO detector"; add trk "Tracker"; link det trk "boxes"',
    );
    assert.equal(
      buildDecideMessage(doc, [{ decision: 1, picks: [1] }], 'Also keep raw boxes please'),
      'dg decide demo@2 1=b -- Also keep raw boxes please',
    );

    const parsed = parseWireMessage('dg decide demo@2 1=b -- Also keep raw boxes please');
    assert.deepEqual(parsed, {
      verb: 'decide',
      id: 'demo',
      version: 2,
      answers: [{ decision: 1, picks: [1] }],
      note: 'Also keep raw boxes please',
    });
  });
});

describe('store, drafts, and ELK layout', () => {
  it('saves, checks stale versions, persists drafts, and computes ELK layout', async () => {
    assert.equal(isValidId('root'), false);
    assert.equal(isValidId('demo_1-a'), true);

    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'dg-test-'));
    try {
      const doc = coerceImportDoc(
        {
          title: 'Demo pipeline',
          groups: [{ id: 'cam', label: 'Cameras' }],
          nodes: [
            { id: 'img', label: 'Image', group: 'cam', kind: 'io' },
            { id: 'det', label: 'Detector', note: 'YOLO 30 Hz', src: 'src/detector.cpp:12' },
          ],
          edges: [{ id: 'e1', from: 'img', to: 'det', label: 'frames', kind: 'data' }],
        },
        'demo',
        1,
      );
      saveDoc(tmp, doc);
      assert.equal(loadDoc(tmp, 'demo').title, 'Demo pipeline');
      assert.equal(listDiagrams(tmp).length, 1);

      assert.throws(
        () => saveDoc(tmp, { ...doc, version: 2 }, { expectVersion: 99 }),
        (err: unknown) => err instanceof DgError && err.kind === 'stale' && err.exitCode === 2,
      );

      saveDraft(tmp, { id: 'demo', version: 1, pendingOps: [{ op: 'rename', id: 'det', label: 'New' }] });
      assert.equal(loadDraft(tmp, 'demo', 1)?.pendingOps.length, 1);
      clearDraft(tmp, 'demo', 1);
      assert.equal(loadDraft(tmp, 'demo', 1), null);

      const styles = resolveStyles(doc, loadStyles());
      const layout = await computeLayout(doc, styles);
      assert.ok(layout.width > 0 && layout.height > 0);
      assert.ok(layout.groups['cam'] && layout.nodes['img'] && layout.nodes['det']);
      assert.ok((layout.edges['e1']?.points.length ?? 0) >= 2);
      assert.match(formatShow(doc), /^demo@1 "Demo pipeline"/);
      assert.match(formatShowItems(doc, ['det']), /src: src\/detector\.cpp:12/);

      // Render refuses diagrams exceeding the 512 KiB size cap (exit 4 / render_failed).
      const hugeDoc = coerceImportDoc(
        {
          title: 'Huge',
          nodes: [{ id: 'big', label: 'Big', note: 'x'.repeat(520 * 1024) }],
          edges: [],
        },
        'huge',
        1,
      );
      await assert.rejects(
        () => renderDiagramHtml(tmp, hugeDoc, loadStyles()),
        (err: unknown) => err instanceof DgError && err.kind === 'render_failed' && err.exitCode === 4,
      );
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });
});

describe('decision validation', () => {
  const baseDoc = coerceImportDoc(
    {
      title: 'Dec test',
      nodes: [{ id: 'det', label: 'Detector' }],
      edges: [],
    },
    'dec',
    1,
  );

  it('rejects unknown anchors, failing single-option ops, and pairwise conflicting ops across decisions', () => {
    assert.throws(
      () =>
        validateDecisions(
          baseDoc,
          coerceDecisions([
            { question: 'Bad anchor?', anchors: ['missing'], options: [{ label: 'A' }, { label: 'B' }] },
          ]),
        ),
      /unknown anchor "missing"/,
    );

    assert.throws(
      () =>
        validateDecisions(
          baseDoc,
          coerceDecisions([
            {
              question: 'Bad op?',
              options: [{ label: 'A' }, { label: 'B', ops: 'rename missing "X"' }],
            },
          ]),
        ),
      /no item "missing"/,
    );

    assert.throws(
      () =>
        validateDecisions(
          baseDoc,
          coerceDecisions([
            {
              question: 'First',
              options: [{ label: 'A' }, { label: 'Add trk', ops: 'add trk "Tracker"' }],
            },
            {
              question: 'Second',
              options: [{ label: 'Keep' }, { label: 'Also add trk', ops: 'add trk "Other"' }],
            },
          ]),
        ),
      /conflict/,
    );
  });
});
