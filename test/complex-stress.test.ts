import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import { coerceImportDoc } from '../src/core/model.ts';
import { loadStyles, resolveStyles } from '../src/core/styles.ts';
import type { Doc, Layout, Rect } from '../src/core/types.ts';
import { computeLayout } from '../src/layout/elk.ts';
import { createDgHandlers } from '../src/mcp/handlers.ts';

function pointToRectDist(pt: [number, number], r: Rect): number {
  const dx = Math.max(r.x - pt[0], 0, pt[0] - (r.x + r.w));
  const dy = Math.max(r.y - pt[1], 0, pt[1] - (r.y + r.h));
  return Math.hypot(dx, dy);
}

function rectsOverlap(a: Rect, b: Rect): boolean {
  return a.x < b.x + b.w && b.x < a.x + a.w && a.y < b.y + b.h && b.y < a.y + a.h;
}

/**
 * Verifies every geometric invariant that catches bugs appearing under complex layouts:
 * - Zero missing nodes, groups, or edges; zero NaN/negative/zero-sized coordinates
 * - Every edge startPoint snaps within <=3 px of its source node and endPoint within <=3 px of target
 * - Every child node/group lies strictly inside its parent group and below the 28 px header band
 * - Zero overlapping nodes across the entire diagram
 * - Every node, group, edge point, and edge label lies within [0..width, 0..height]
 * - Zero giant empty left holes inside groups with long titles
 */
function assertLayoutInvariants(doc: Doc, layout: Layout, label: string): void {
  assert.ok(Number.isFinite(layout.width) && layout.width > 0, `${label}: invalid layout width`);
  assert.ok(Number.isFinite(layout.height) && layout.height > 0, `${label}: invalid layout height`);

  for (const g of doc.groups) {
    const r = layout.groups[g.id];
    assert.ok(r, `${label}: missing group "${g.id}"`);
    assert.ok(r.w > 0 && r.h > 0, `${label}: degenerate group "${g.id}"`);
    assert.ok(r.x >= 0 && r.y >= 0 && r.x + r.w <= layout.width && r.y + r.h <= layout.height, `${label}: group "${g.id}" out of bounds`);
  }

  for (const n of doc.nodes) {
    const r = layout.nodes[n.id];
    assert.ok(r, `${label}: missing node "${n.id}"`);
    assert.ok(r.w > 0 && r.h > 0, `${label}: degenerate node "${n.id}"`);
    assert.ok(r.x >= 0 && r.y >= 0 && r.x + r.w <= layout.width && r.y + r.h <= layout.height, `${label}: node "${n.id}" out of bounds`);
  }

  // Child containment + header clearance + no giant empty left hole.
  for (const g of doc.groups) {
    const gr = layout.groups[g.id]!;
    if (g.parent) {
      const pr = layout.groups[g.parent]!;
      assert.ok(
        gr.x >= pr.x && gr.y >= pr.y + 28 && gr.x + gr.w <= pr.x + pr.w && gr.y + gr.h <= pr.y + pr.h,
        `${label}: nested group "${g.id}" escapes parent "${g.parent}"`,
      );
    }
    const directChildren: Rect[] = [
      ...doc.groups.filter((cg) => cg.parent === g.id).map((cg) => layout.groups[cg.id]!),
      ...doc.nodes.filter((cn) => cn.group === g.id).map((cn) => layout.nodes[cn.id]!),
    ];
    for (const cr of directChildren) {
      assert.ok(
        cr.x >= gr.x && cr.y >= gr.y + 28 && cr.x + cr.w <= gr.x + gr.w && cr.y + cr.h <= gr.y + gr.h,
        `${label}: child escapes group "${g.id}" or overlaps header band`,
      );
    }
    if (directChildren.length > 0 && doc.direction === 'RIGHT') {
      const minChildX = Math.min(...directChildren.map((c) => c.x));
      assert.ok(
        minChildX - gr.x <= 60,
        `${label}: group "${g.id}" has huge empty left hole (${minChildX - gr.x}px)`,
      );
    }
  }

  // No overlapping nodes.
  for (let i = 0; i < doc.nodes.length; i++) {
    for (let j = i + 1; j < doc.nodes.length; j++) {
      const a = doc.nodes[i]!;
      const b = doc.nodes[j]!;
      assert.equal(
        rectsOverlap(layout.nodes[a.id]!, layout.nodes[b.id]!),
        false,
        `${label}: nodes "${a.id}" and "${b.id}" overlap`,
      );
    }
  }

  // Every edge connects flush to its source & target nodes (catches container-offset bugs!).
  for (const e of doc.edges) {
    const elay = layout.edges[e.id];
    assert.ok(elay && elay.points.length >= 2, `${label}: missing edge "${e.id}"`);
    const fromRect = layout.nodes[e.from]!;
    const toRect = layout.nodes[e.to]!;
    const startPt = elay.points[0]!;
    const endPt = elay.points[elay.points.length - 1]!;
    const dStart = pointToRectDist(startPt, fromRect);
    const dEnd = pointToRectDist(endPt, toRect);
    assert.ok(
      dStart <= 3,
      `${label}: edge "${e.id}" start (${startPt}) detached from "${e.from}" by ${dStart.toFixed(1)}px`,
    );
    assert.ok(
      dEnd <= 3,
      `${label}: edge "${e.id}" end (${endPt}) detached from "${e.to}" by ${dEnd.toFixed(1)}px`,
    );
    for (const [px, py] of elay.points) {
      assert.ok(
        px >= 0 && py >= 0 && px <= layout.width && py <= layout.height,
        `${label}: edge "${e.id}" point [${px},${py}] outside bounds [${layout.width}x${layout.height}]`,
      );
    }
    if (elay.label) {
      assert.ok(
        elay.label.x >= 0 &&
          elay.label.y >= 0 &&
          elay.label.x + elay.label.w <= layout.width &&
          elay.label.y + elay.label.h <= layout.height,
        `${label}: edge "${e.id}" label outside bounds`,
      );
    }
  }
}

describe('complex real-world diagram stress tests', () => {
  const stylesCfg = loadStyles();

  it('lays out 3-level nested groups with intra-group, cross-sibling, back-edge, and self-loop edges cleanly', async () => {
    const doc = coerceImportDoc(
      {
        title: 'Ground Filter Architecture',
        direction: 'RIGHT',
        groups: [
          { id: 'inputs', label: 'Inputs' },
          { id: 'node_pkg', label: 'ap1_perception/ground_filter/ (built core)' },
          { id: 'seg_grp', label: 'Your core: segment.py (stubs)', parent: 'node_pkg' },
          { id: 'seg_inner', label: 'Inner loop helpers', parent: 'seg_grp' },
          { id: 'outputs', label: 'Outputs' },
          { id: 'bench', label: 'Benchmark (pushed on ARM)' },
        ],
        nodes: [
          { id: 'lidar', label: 'Lidar cloud', group: 'inputs', kind: 'io' },
          { id: 'tf_static', label: '/tf_static', group: 'inputs', kind: 'io' },
          { id: 'cfg', label: 'ground_filter.yaml', group: 'node_pkg', src: 'config/ground_filter.yaml:1' },
          { id: 'tf', label: 'Transform to base_link', group: 'node_pkg', src: 'src/node.py:20' },
          { id: 'params', label: 'GroundFilterParams', group: 'node_pkg', src: 'src/params.py:5' },
          { id: 'cls', label: 'classify() (numba)', group: 'node_pkg', src: 'src/classify.py:12' },
          { id: 'grid', label: 'Polar grid + binning', group: 'node_pkg', src: 'src/grid.py:1' },
          { id: 'cell', label: 'Cell loop', group: 'node_pkg', src: 'src/cell.py:1' },
          { id: 'seed', label: 'seed_cell', group: 'seg_grp', src: 'src/segment.py:10' },
          { id: 'sbreak', label: 'segment_break', group: 'seg_inner', src: 'src/segment.py:40' },
          { id: 'scont', label: 'segment_continue', group: 'seg_inner', src: 'src/segment.py:70' },
          { id: 'recheck', label: 'Ground recheck', group: 'node_pkg', src: 'src/recheck.py:1' },
          { id: 'split', label: 'split() + publish', group: 'node_pkg', src: 'src/node.py:88' },
          { id: 'ng', label: 'Non-ground cloud', group: 'outputs', kind: 'io' },
          { id: 'gnd', label: 'Ground cloud', group: 'outputs', kind: 'io' },
          { id: 'base', label: 'Baselines', group: 'bench', src: 'bench/base.py:1' },
          { id: 'bag', label: 'Bag benchmark', group: 'bench', src: 'bench/bag.py:1' },
        ],
        edges: [
          { id: 'e1', from: 'lidar', to: 'tf', label: 'raw cloud', kind: 'data' },
          { id: 'e2', from: 'tf_static', to: 'tf', label: 'extrinsics', kind: 'control' },
          { id: 'e3', from: 'cfg', to: 'params', label: 'params', kind: 'control' },
          { id: 'e4', from: 'tf', to: 'cls', label: 'cloud in base_link', kind: 'data' },
          { id: 'e5', from: 'params', to: 'cls', kind: 'control' },
          { id: 'e6', from: 'cls', to: 'grid', kind: 'data' },
          { id: 'e7', from: 'grid', to: 'cell', kind: 'data' },
          { id: 'e8', from: 'cell', to: 'seed', label: 'bins', kind: 'data' },
          { id: 'e9', from: 'seed', to: 'sbreak', label: 'gap check', kind: 'data' },
          { id: 'e10', from: 'sbreak', to: 'scont', label: 'short gap', kind: 'data' },
          { id: 'e11', from: 'scont', to: 'sbreak', label: 'next bin', kind: 'control' },
          { id: 'e12', from: 'scont', to: 'recheck', label: 'labels', kind: 'data' },
          { id: 'e13', from: 'recheck', to: 'split', label: 'final mask', kind: 'data' },
          { id: 'e14', from: 'split', to: 'ng', kind: 'data' },
          { id: 'e15', from: 'split', to: 'gnd', kind: 'data' },
          { id: 'e16', from: 'ng', to: 'bag', label: 'obstacles', kind: 'data' },
          { id: 'e17', from: 'gnd', to: 'bag', label: 'ground', kind: 'data' },
          { id: 'e18', from: 'base', to: 'bag', label: 'compare', kind: 'control' },
          { id: 'e19', from: 'cell', to: 'cell', label: 'next sector', kind: 'control' },
        ],
      },
      'ground-filter',
      1,
    );

    const resolved = resolveStyles(doc, stylesCfg);
    const layout = await computeLayout(doc, resolved);
    assertLayoutInvariants(doc, layout, 'ground-filter-3-level');
  });

  it('handles 30-node wide RIGHT pipeline with parallel multi-edges, fan-out, fan-in, and empty group', async () => {
    const groups = [
      { id: 'empty_stage', label: 'Planned Future Stage (empty)' },
      { id: 'ingest', label: 'Ingest' },
      { id: 'workers', label: 'Parallel Workers' },
      { id: 'merge', label: 'Aggregator' },
    ];
    const nodes = [
      { id: 'src1', label: 'Camera Stream', group: 'ingest', kind: 'io' },
      { id: 'src2', label: 'Radar Stream', group: 'ingest', kind: 'io' },
      { id: 'sync', label: 'Time Synchronizer', group: 'ingest' },
      ...Array.from({ length: 12 }, (_, i) => ({
        id: `w${i}`,
        label: `Worker stage ${i} module`,
        group: 'workers',
      })),
      ...Array.from({ length: 12 }, (_, i) => ({
        id: `m${i}`,
        label: `Post-process ${i}`,
        group: 'merge',
      })),
      { id: 'fuse', label: 'Global Fusion Hub', group: 'merge' },
      { id: 'store', label: 'Ring Buffer', kind: 'store' },
      { id: 'pub', label: 'ROS Publisher', kind: 'io' },
    ];
    const edges = [
      { id: 'e_s1', from: 'src1', to: 'sync', label: 'rgb' },
      { id: 'e_s1b', from: 'src1', to: 'sync', label: 'camera_info', kind: 'control' },
      { id: 'e_s2', from: 'src2', to: 'sync', label: 'detections' },
      ...Array.from({ length: 12 }, (_, i) => ({ id: `ef_${i}`, from: 'sync', to: `w${i}` })),
      ...Array.from({ length: 12 }, (_, i) => ({ id: `em_${i}`, from: `w${i}`, to: `m${i}`, label: `out_${i}` })),
      ...Array.from({ length: 12 }, (_, i) => ({ id: `eg_${i}`, from: `m${i}`, to: 'fuse' })),
      { id: 'e_st', from: 'fuse', to: 'store', label: 'history' },
      { id: 'e_pb', from: 'fuse', to: 'pub', label: 'tracks' },
      { id: 'e_fb', from: 'store', to: 'sync', label: 'prior', kind: 'control' },
    ];
    const doc = coerceImportDoc({ title: 'Wide 30-Node Pipeline', direction: 'RIGHT', groups, nodes, edges }, 'wide30', 1);
    const layout = await computeLayout(doc, resolveStyles(doc, stylesCfg));
    assertLayoutInvariants(doc, layout, 'wide-30-node');
  });

  it('handles DOWN strict hierarchy with disconnected components and very long labels', async () => {
    const doc = coerceImportDoc(
      {
        title: 'Strict DOWN Hierarchy + Disconnected Cluster',
        direction: 'DOWN',
        groups: [
          { id: 'g1', label: 'Top-Level Subsystem With An Extraordinarily Long Descriptive Title For Stress Testing' },
          { id: 'g2', label: 'Disconnected Helper Utilities' },
        ],
        nodes: [
          { id: 'r', label: 'Root Orchestrator Service', group: 'g1' },
          { id: 'c1', label: 'Child Module Alpha With Long Name Beyond Thirty Four Chars', group: 'g1' },
          { id: 'c2', label: 'Child Module Beta', group: 'g1' },
          { id: 'l1', label: 'Leaf Storage', group: 'g1', kind: 'store' },
          { id: 'u1', label: 'Standalone Health Check', group: 'g2' },
          { id: 'u2', label: 'Metrics Exporter', group: 'g2', kind: 'external' },
        ],
        edges: [
          { id: 'e1', from: 'r', to: 'c1', label: 'dispatch alpha' },
          { id: 'e2', from: 'r', to: 'c2', label: 'dispatch beta' },
          { id: 'e3', from: 'c1', to: 'l1' },
          { id: 'e4', from: 'c2', to: 'l1' },
          { id: 'e5', from: 'u1', to: 'u2', label: 'scrape' },
        ],
      },
      'down-tree',
      1,
    );
    const layout = await computeLayout(doc, resolveStyles(doc, stylesCfg));
    assertLayoutInvariants(doc, layout, 'down-hierarchy');
  });

  it('pairs architecture and tests tabs in dgStudio and prefers architecture tab on default {} launch', async () => {
    const ws = fs.mkdtempSync(path.join(os.tmpdir(), 'dg-pair-'));
    try {
      const h = createDgHandlers({ getDefaultWorkspace: async () => ws });
      await h.dgImport({
        id: 'perception',
        doc: {
          title: 'Perception',
          nodes: [
            { id: 'cam', label: 'Camera', kind: 'io' },
            { id: 'det', label: 'Detector', src: 'src/det.py:10' },
            { id: 'trk', label: 'Tracker', src: 'src/trk.py:20' },
          ],
          edges: [
            { id: 'e1', from: 'cam', to: 'det', kind: 'data' },
            { id: 'e2', from: 'det', to: 'trk', kind: 'data' },
          ],
        },
      });
      await h.dgImport({
        id: 'perception-tests',
        doc: {
          title: 'Perception Tests',
          role: 'tests',
          for: 'perception',
          nodes: [
            { id: 't1', label: 'Detector unit tests', kind: 'test', src: 'tests/test_det.py:1' },
            { id: 'det', label: 'Detector', src: 'src/det.py:10' },
          ],
          edges: [{ id: 'e1', from: 't1', to: 'det', kind: 'tests' }],
        },
      });

      // Even though `perception-tests` was written last, dgStudio({}) opens the architecture tab first!
      const studio = await h.dgStudio({});
      assert.equal(studio.structured?.id, 'perception');
      assert.equal(studio.structured?.coverage?.pairedTestDiagramId, 'perception-tests');
      assert.deepEqual(studio.structured?.coverage?.coveredNodes['det'], ['Detector unit tests']);
      assert.deepEqual(studio.structured?.coverage?.uncoveredNodeIds, ['trk']);
      assert.deepEqual(
        studio.structured?.diagrams?.map((d) => d.id),
        ['perception', 'perception-tests'],
      );
    } finally {
      fs.rmSync(ws, { recursive: true, force: true });
    }
  });
});
