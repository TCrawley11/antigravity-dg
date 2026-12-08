import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import { coerceDecisions, validateDecisions } from '../src/core/decisions.ts';
import { formatShow, formatShowItems } from '../src/core/format.ts';
import { coerceImportDoc, isValidId } from '../src/core/model.ts';
import {
  clearDraft,
  computeCoverage,
  listDiagrams,
  loadDoc,
  loadDraft,
  saveDoc,
  saveDraft,
} from '../src/core/store.ts';
import { loadStyles, matchSrcGlob, resolveStyles, suggestNearKind } from '../src/core/styles.ts';
import { DgError } from '../src/core/types.ts';
import {
  buildApplyMessage,
  buildDecideMessage,
  buildRequestMessage,
  parseWireMessage,
} from '../src/core/wire.ts';
import { computeLayout } from '../src/layout/elk.ts';

describe('styles, near-match warnings, and architecture test-clutter hints', () => {
  it('matches src globs with and without :line suffixes', () => {
    assert.equal(matchSrcGlob('tests/test_det.py:1', '**/tests/**'), true);
    assert.equal(matchSrcGlob('src/detector_test.rs:42', '**/*_test.*'), true);
    assert.equal(matchSrcGlob('config/det.yaml:1', '**/*.yaml'), true);
    assert.equal(matchSrcGlob('src/detector.cpp:12', '**/tests/**'), false);
  });

  it('warns on unknown kinds with near match and flags >=3 test nodes inside architecture diagrams', () => {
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
    assert.match(resolved.warnings[0]!, /unknown kind "tests" \(did you mean "test"\?\)/);

    // Clutter hint fires on architecture diagram with >=3 test nodes, NOT on role="tests".
    const clutteredArch = coerceImportDoc(
      {
        title: 'Cluttered',
        nodes: [
          { id: 't1', label: 'T1', kind: 'test' },
          { id: 't2', label: 'T2', kind: 'test' },
          { id: 't3', label: 'T3', kind: 'test' },
          { id: 'p1', label: 'Proc' },
        ],
        edges: [],
      },
      'arch',
      1,
    );
    assert.ok(
      resolveStyles(clutteredArch, styles).warnings.some((w) => w.includes('role="tests"')),
    );
    const cleanTestTab = coerceImportDoc(
      {
        title: 'Arch Tests',
        role: 'tests',
        for: 'arch',
        nodes: clutteredArch.nodes,
        edges: [],
      },
      'arch-tests',
      1,
    );
    assert.equal(
      resolveStyles(cleanTestTab, styles).warnings.some((w) => w.includes('role="tests"')),
      false,
    );
  });
});

describe('wire builders & parsers', () => {
  it('builds and parses all five wire verbs cleanly', () => {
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
    assert.deepEqual(parseWireMessage('dg decide demo@2 1=b -- Also keep raw boxes please'), {
      verb: 'decide',
      id: 'demo',
      version: 2,
      answers: [{ decision: 1, picks: [1] }],
      note: 'Also keep raw boxes please',
    });
  });
});

describe('store, paired test coverage, drafts, and ELK layout', () => {
  it('orders paired tests tab next to its architecture tab and computes cross-diagram coverage', async () => {
    assert.equal(isValidId('root'), false);
    assert.equal(isValidId('demo_1-a'), true);

    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'dg-test-'));
    try {
      const arch = coerceImportDoc(
        {
          title: 'Ground Filter',
          groups: [{ id: 'core', label: 'Core' }],
          nodes: [
            { id: 'xyz', label: 'Lidar Cloud', kind: 'io' },
            { id: 'cls', label: 'classify()', group: 'core', src: 'src/filter.py:12' },
            { id: 'seg', label: 'segment()', group: 'core', src: 'src/segment.py:4' },
            { id: 'recheck', label: 'Ground recheck', group: 'core', src: 'src/recheck.py:1' },
          ],
          edges: [
            { id: 'e1', from: 'xyz', to: 'cls', label: 'points', kind: 'data' },
            { id: 'e2', from: 'cls', to: 'seg', kind: 'data' },
            { id: 'e3', from: 'seg', to: 'recheck', kind: 'data' },
          ],
        },
        'ground-filter',
        1,
      );
      const otherArch = coerceImportDoc(
        { title: 'CI Runs', nodes: [{ id: 'ci', label: 'CI' }], edges: [] },
        'ci-runs',
        1,
      );
      const testsDoc = coerceImportDoc(
        {
          title: 'Ground Filter Tests',
          role: 'tests',
          for: 'ground-filter',
          nodes: [
            { id: 't_cls', label: 'Filter tests', kind: 'test', src: 'tests/test_filter.py:1' },
            { id: 't_seg', label: 'Segment tests', kind: 'test', src: 'tests/test_segment.py:1' },
            { id: 'cls', label: 'classify()', src: 'src/filter.py:12' },
            { id: 'seg_ref', label: 'segment_module', src: 'src/segment.py:99' },
          ],
          edges: [
            { id: 'e1', from: 't_cls', to: 'cls', kind: 'tests' },
            { id: 'e2', from: 't_seg', to: 'seg_ref', kind: 'tests' },
          ],
        },
        'ground-filter-tests',
        1,
      );

      saveDoc(tmp, otherArch);
      saveDoc(tmp, arch);
      saveDoc(tmp, testsDoc);

      assert.equal(loadDoc(tmp, 'ground-filter').title, 'Ground Filter');

      // Tab ordering: paired test tab immediately follows its architecture tab.
      const listed = listDiagrams(tmp);
      assert.deepEqual(
        listed.map((d) => d.id),
        ['ci-runs', 'ground-filter', 'ground-filter-tests'],
      );

      // Coverage: `cls` matched by id, `seg` matched by src path (ignoring :line), `recheck` uncovered, `xyz` ignored (io).
      const styles = resolveStyles(arch, loadStyles());
      const cov = computeCoverage(tmp, arch, styles);
      assert.ok(cov);
      assert.equal(cov.pairedTestDiagramId, 'ground-filter-tests');
      assert.deepEqual(cov.coveredNodes['cls'], ['Filter tests']);
      assert.deepEqual(cov.coveredNodes['seg'], ['Segment tests']);
      assert.deepEqual(cov.uncoveredNodeIds, ['recheck']);

      // Stale version check & draft persistence.
      assert.throws(
        () => saveDoc(tmp, { ...arch, version: 2 }, { expectVersion: 99 }),
        (err: unknown) => err instanceof DgError && err.kind === 'stale' && err.exitCode === 2,
      );
      saveDraft(tmp, { id: 'ground-filter', version: 1, pendingOps: [{ op: 'rename', id: 'cls', label: 'New' }] });
      assert.equal(loadDraft(tmp, 'ground-filter', 1)?.pendingOps.length, 1);
      clearDraft(tmp, 'ground-filter', 1);
      assert.equal(loadDraft(tmp, 'ground-filter', 1), null);

      const layout = await computeLayout(arch, styles);
      assert.ok(layout.width > 0 && layout.height > 0);
      assert.match(formatShow(arch), /^ground-filter@1 "Ground Filter"/);
      assert.match(formatShowItems(arch, ['cls']), /src: src\/filter\.py:12/);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });
});

describe('decision validation', () => {
  const baseDoc = coerceImportDoc(
    { title: 'Dec test', nodes: [{ id: 'det', label: 'Detector' }], edges: [] },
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
            { question: 'Bad op?', options: [{ label: 'A' }, { label: 'B', ops: 'rename missing "X"' }] },
          ]),
        ),
      /no item "missing"/,
    );
    assert.throws(
      () =>
        validateDecisions(
          baseDoc,
          coerceDecisions([
            { question: 'First', options: [{ label: 'A' }, { label: 'Add trk', ops: 'add trk "Tracker"' }] },
            { question: 'Second', options: [{ label: 'Keep' }, { label: 'Also add trk', ops: 'add trk "Other"' }] },
          ]),
        ),
      /conflict/,
    );
  });
});
