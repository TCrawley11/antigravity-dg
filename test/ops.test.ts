import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { applyOps, parseOps } from '../src/core/ops.ts';
import { DgError } from '../src/core/types.ts';
import type { Doc } from '../src/core/types.ts';

function sampleDoc(): Doc {
  return {
    id: 'demo',
    title: 'Demo pipeline',
    version: 2,
    direction: 'RIGHT',
    groups: [
      { id: 'outer', label: 'Outer' },
      { id: 'cam', label: 'Cameras', parent: 'outer' },
    ],
    nodes: [
      { id: 'img', label: 'Image', group: 'cam', kind: 'io' },
      { id: 'det', label: 'Detector', note: 'YOLO 30 Hz', src: 'src/detector.cpp:12' },
      { id: 'tdet', label: 'Detector tests', src: 'tests/test_det.py:1' },
    ],
    edges: [
      { id: 'e1', from: 'img', to: 'det', label: 'frames', kind: 'data' },
      { id: 'e2', from: 'tdet', to: 'det', kind: 'tests' },
    ],
    decisions: [
      {
        question: 'Where does tracking run?',
        anchors: ['det'],
        options: [{ label: 'In detector', recommended: true }, { label: 'Separate node' }],
      },
    ],
  };
}

function assertBadOp(fn: () => unknown, pattern: RegExp): void {
  assert.throws(fn, (err: unknown) => {
    assert.ok(err instanceof DgError, `expected DgError, got ${String(err)}`);
    assert.equal(err.kind, 'bad_input');
    assert.equal(err.exitCode, 1);
    assert.match(err.message, pattern);
    return true;
  });
}

describe('parseOps', () => {
  it('parses all 9 operation forms', () => {
    const text = [
      'rename det "YOLO detector"',
      'add trk "Tracker" in cam',
      'add sink "Sink"',
      'group sub "Subgroup" in outer',
      'group top "Top"',
      'del tdet',
      'link det trk "boxes"',
      'link trk sink',
      'unlink e2',
      'move det cam',
      'move img root',
      'note det "30 Hz FP16"',
      'kind det store',
      'kind det auto',
    ].join('; ');

    assert.deepEqual(parseOps(text), [
      { op: 'rename', id: 'det', label: 'YOLO detector' },
      { op: 'add', id: 'trk', label: 'Tracker', group: 'cam' },
      { op: 'add', id: 'sink', label: 'Sink', group: null },
      { op: 'group', id: 'sub', label: 'Subgroup', parent: 'outer' },
      { op: 'group', id: 'top', label: 'Top', parent: null },
      { op: 'del', id: 'tdet' },
      { op: 'link', from: 'det', to: 'trk', label: 'boxes' },
      { op: 'link', from: 'trk', to: 'sink', label: null },
      { op: 'unlink', edge: 'e2' },
      { op: 'move', id: 'det', to: 'cam' },
      { op: 'move', id: 'img', to: null },
      { op: 'note', id: 'det', text: '30 Hz FP16' },
      { op: 'kind', id: 'det', kind: 'store' },
      { op: 'kind', id: 'det', kind: null },
    ]);
  });

  it('keeps semicolons inside quotes and unescapes \\" and \\\\ only', () => {
    const ops = parseOps('note det "a; \\"b\\" \\\\ c"; ; rename det "X";');
    assert.deepEqual(ops, [
      { op: 'note', id: 'det', text: 'a; "b" \\ c' },
      { op: 'rename', id: 'det', label: 'X' },
    ]);
  });

  it('rejects empty input, unknown escapes, unterminated quotes, and bad verbs with 1-based op index', () => {
    assertBadOp(() => parseOps('   ;  '), /empty|no ops/i);
    assertBadOp(() => parseOps('rename det "ok"; note det "bad \\n"'), /^dg: op 2:/);
    assertBadOp(() => parseOps('rename det "unterminated'), /^dg: op 1:/);
    assertBadOp(() => parseOps('rename det "ok"; bogus det'), /^dg: op 2:/);
    assertBadOp(() => parseOps('add x "X" into cam'), /^dg: op 1:/);
  });
});

describe('applyOps', () => {
  it('applies ops without mutating input, bumps version, clears decisions, and computes diff', () => {
    const orig = sampleDoc();
    const origSnapshot = structuredClone(orig);

    const ops = parseOps('rename det "YOLO detector"; add trk "Tracker"; link det trk "boxes"');
    const res = applyOps(orig, ops);

    assert.deepEqual(orig, origSnapshot, 'must not mutate caller doc');
    assert.equal(res.doc.version, 3);
    assert.equal(res.doc.decisions, undefined);
    assert.equal(res.doc.nodes.find((n) => n.id === 'det')?.label, 'YOLO detector');
    assert.deepEqual(res.doc.nodes.find((n) => n.id === 'trk'), { id: 'trk', label: 'Tracker' });
    assert.deepEqual(res.doc.edges.find((e) => e.id === 'e3'), {
      id: 'e3',
      from: 'det',
      to: 'trk',
      label: 'boxes',
    });
    assert.deepEqual(res.changes, [
      { kind: 'modified', id: 'det' },
      { kind: 'added', id: 'trk' },
      { kind: 'added', id: 'e3' },
    ]);
    assert.deepEqual(res.diff, {
      fromVersion: 2,
      toVersion: 3,
      changes: res.changes,
    });
  });

  it('cascades edge deletion when deleting a node and lifts children when deleting a group', () => {
    const orig = sampleDoc();
    const resNode = applyOps(orig, [{ op: 'del', id: 'det' }]);
    assert.equal(resNode.doc.nodes.some((n) => n.id === 'det'), false);
    assert.equal(resNode.doc.edges.length, 0);
    assert.deepEqual(
      resNode.changes.map((c) => `${c.kind}:${c.id}`).sort(),
      ['removed:det', 'removed:e1', 'removed:e2'],
    );

    // Deleting nested group `cam` lifts `img` to `cam`'s parent (`outer`).
    const resCam = applyOps(orig, [{ op: 'del', id: 'cam' }]);
    assert.equal(resCam.doc.groups.some((g) => g.id === 'cam'), false);
    assert.equal(resCam.doc.nodes.find((n) => n.id === 'img')?.group, 'outer');

    // Deleting top-level group `outer` lifts `cam` to top level (no parent property).
    const resOuter = applyOps(orig, [{ op: 'del', id: 'outer' }]);
    assert.equal(resOuter.doc.groups.find((g) => g.id === 'cam')?.parent, undefined);
  });

  it('handles move, note, kind, unlink, and group cycle rejection', () => {
    const orig = sampleDoc();
    const res = applyOps(orig, [
      { op: 'move', id: 'det', to: 'cam' },
      { op: 'move', id: 'img', to: null },
      { op: 'note', id: 'det', text: '' },
      { op: 'kind', id: 'det', kind: 'store' },
      { op: 'kind', id: 'e1', kind: null },
      { op: 'unlink', edge: 'e2' },
    ]);
    const det = res.doc.nodes.find((n) => n.id === 'det')!;
    assert.equal(det.group, 'cam');
    assert.equal('note' in det, false);
    assert.equal(det.kind, 'store');
    assert.equal('group' in res.doc.nodes.find((n) => n.id === 'img')!, false);
    assert.equal('kind' in res.doc.edges.find((e) => e.id === 'e1')!, false);
    assert.equal(res.doc.edges.some((e) => e.id === 'e2'), false);

    // Group cycle: moving `outer` into its child `cam` must fail.
    assertBadOp(() => applyOps(orig, [{ op: 'move', id: 'outer', to: 'cam' }]), /^dg: op 1:.*cycle/i);
    assertBadOp(() => applyOps(orig, [{ op: 'move', id: 'cam', to: 'cam' }]), /^dg: op 1:.*cycle/i);
  });

  it('enforces shared id space, missing item wording, and all-or-nothing atomicity', () => {
    const orig = sampleDoc();
    assertBadOp(() => applyOps(orig, [{ op: 'rename', id: 'nosuch', label: 'X' }]), /^dg: op 1: no item "nosuch"$/);
    assertBadOp(() => applyOps(orig, [{ op: 'add', id: 'root', label: 'Bad' }]), /^dg: op 1:.*invalid id "root"/);
    assertBadOp(() => applyOps(orig, [{ op: 'add', id: 'e1', label: 'Dup' }]), /^dg: op 1:.*already exists/);
    assertBadOp(() => applyOps(orig, [{ op: 'del', id: 'e1' }]), /^dg: op 1:/);
    assertBadOp(() => applyOps(orig, [{ op: 'note', id: 'cam', text: 'nope' }]), /^dg: op 1:/);
    assertBadOp(() => applyOps(orig, [{ op: 'kind', id: 'cam', kind: 'process' }]), /^dg: op 1:/);

    // Op 1 succeeds, op 2 fails -> error cites op 2 and input doc is untouched.
    const snapshot = structuredClone(orig);
    assertBadOp(
      () =>
        applyOps(orig, [
          { op: 'add', id: 'trk', label: 'Tracker' },
          { op: 'rename', id: 'missing', label: 'Boom' },
        ]),
      /^dg: op 2: no item "missing"$/,
    );
    assert.deepEqual(orig, snapshot);
  });

  it('treats add followed by del of the same id as net no-op in changes', () => {
    const orig = sampleDoc();
    const res = applyOps(orig, [
      { op: 'add', id: 'tmp', label: 'Temp' },
      { op: 'del', id: 'tmp' },
    ]);
    assert.deepEqual(res.changes, []);
  });
});
