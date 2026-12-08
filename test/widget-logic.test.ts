import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  badgeSpots,
  buildRoundedPath,
  changeSummary,
  checkAnswer,
  computeDefaultCamera,
  computeFitCamera,
  decideAnswers,
  describeOp,
  focusSet,
  formatSelectionContext,
  minimapPointToCamera,
  nodeKind,
  resolveSourceUri,
  suggestId,
  togglePick,
  untested,
} from '../src/widget/logic.ts';
import type { Doc } from '../src/core/types.ts';

describe('widget pure logic', () => {
  it('resolves workspace src paths (with and without :line) into safe file:/// URIs', () => {
    assert.deepEqual(resolveSourceUri('/home/tygo/code/app', 'src/detector.cpp:12'), {
      uri: 'file:///home/tygo/code/app/src/detector.cpp',
      path: 'src/detector.cpp',
      line: 12,
    });
    assert.deepEqual(resolveSourceUri('/home/tygo/code/app/', 'src/my file.ts'), {
      uri: 'file:///home/tygo/code/app/src/my%20file.ts',
      path: 'src/my file.ts',
    });
    assert.equal(resolveSourceUri('/home/tygo/code/app', '../secret.txt'), null);
  });

  it('formats selected diagram items for app.updateModelContext()', () => {
    const doc: Doc = {
      id: 'demo',
      title: 'Demo pipeline',
      version: 2,
      direction: 'RIGHT',
      groups: [{ id: 'cam', label: 'Cameras' }],
      nodes: [
        { id: 'img', label: 'Image', group: 'cam', kind: 'io' },
        { id: 'det', label: 'Detector', src: 'src/det.cpp:12', note: '30 Hz' },
      ],
      edges: [{ id: 'e1', from: 'img', to: 'det', label: 'frames', kind: 'data' }],
    };
    assert.equal(formatSelectionContext(doc, []), null);
    const ctx = formatSelectionContext(doc, ['det', 'e1'])!;
    assert.match(ctx, /^Diagram selection: demo@2 "Demo pipeline" \[det,e1\]/);
    assert.match(ctx, /node det "Detector" \(src=src\/det\.cpp:12, note="30 Hz"\)/);
    assert.match(ctx, /edge e1: img "Image" -> det "Detector" "frames"/);
  });

  it('builds smooth rounded orthogonal SVG paths and collapses collinear points', () => {
    assert.equal(buildRoundedPath([[0, 0], [50, 0], [100, 0]]), 'M0 0 L100 0');
    const bent = buildRoundedPath([[0, 0], [100, 0], [100, 80]], 8);
    assert.equal(bent, 'M0 0 L92.0 0.0 Q100 0 100.0 8.0 L100 80');
    // Very short segments clamp radius cleanly (never overshoots).
    const tight = buildRoundedPath([[0, 0], [4, 0], [4, 4]], 8);
    assert.equal(tight, 'M0 0 L2.0 0.0 Q4 0 4.0 2.0 L4 4');
  });

  it('computes 100% default camera anchored at entry, fit camera, and minimap jump coordinates', () => {
    // Wide RIGHT diagram stays at 1.0 scale, anchored to left padding (tx=20).
    const wide = computeDefaultCamera(1800, 300, 700, 500, 'RIGHT');
    assert.equal(wide.scale, 1);
    assert.equal(wide.tx, 20);
    assert.equal(wide.ty, 100);

    // Small diagram centers horizontally & vertically at 1.0 scale.
    const small = computeDefaultCamera(300, 200, 700, 500, 'RIGHT');
    assert.deepEqual(small, { scale: 1, tx: 200, ty: 150 });

    // Fit shrinks wide diagram to fit inside viewport.
    const fitted = computeFitCamera(1800, 300, 700, 500);
    assert.ok(fitted.scale < 0.4 && fitted.scale > 0.3);

    // Minimap click at exact center centers the diagram in the viewport.
    const jump = minimapPointToCamera(88, 54, 176, 108, 1000, 500, 600, 400, 1);
    assert.equal(jump.tx, 300 - 500);
    assert.equal(jump.ty, 200 - 250);
  });

  it('handles recall grading, decide picks, kind resolution, untested flags, and badge placement', () => {
    assert.equal(checkAnswer('YOLO Detector', 'yolo detector'), 'correct');
    assert.equal(checkAnswer('YOLO Detector', 'yolo detectr'), 'close');
    assert.equal(checkAnswer('YOLO Detector', 'kalman'), 'wrong');

    assert.equal(suggestId('Kalman filter', new Set(['kalman-filter'])), 'kalman-filter-2');
    assert.equal(describeOp({ op: 'link', from: 'a', to: 'b', label: 'boxes' }), 'link a -> b "boxes"');

    const picked = togglePick({ picks: [0], other: null, skip: false }, false, 1);
    assert.deepEqual(decideAnswers([picked]), [{ decision: 1, picks: [1] }]);

    const multi = togglePick(togglePick({ picks: [0], other: null, skip: false }, true, 2), true, 0);
    assert.deepEqual(multi.picks, [2]);

    assert.equal(
      changeSummary([{ kind: 'added', id: 'trk' }, { kind: 'added', id: 'e4' }], (id) =>
        id === 'e4' ? { label: 'e4', edge: true } : { label: 'Tracker', edge: false },
      ),
      '+Tracker +1 link',
    );

    const spots = badgeSpots([['det'], ['det']], () => ({ x: 100, y: 20, w: 80, h: 40 }));
    assert.deepEqual(spots, [
      { n: 1, id: 'det', x: 178, y: 21 },
      { n: 2, id: 'det', x: 158, y: 21 },
    ]);

    assert.equal(nodeKind({ id: 'a' }, new Set(['test', 'process']), { a: 'test' }, 'process'), 'test');
    const doc = {
      nodes: [
        { id: 'det', label: 'Detector' },
        { id: 'fuse', label: 'Fusion' },
        { id: 'tdet', label: 'Detector tests' },
      ],
      edges: [{ id: 'e1', from: 'tdet', to: 'det', kind: 'tests' }],
    };
    const kindOf = (id: string) => (id === 'tdet' ? 'test' : 'process');
    assert.deepEqual(untested(doc, kindOf, new Set(['process']), new Set(['tests'])), ['fuse']);
    assert.deepEqual(
      [...focusSet(doc, { edge: 'tests' }, kindOf, (id) => (id === 'e1' ? 'tests' : null))].sort(),
      ['det', 'e1', 'tdet'],
    );
  });
});
