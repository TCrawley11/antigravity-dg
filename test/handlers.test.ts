import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import { createDgHandlers } from '../src/mcp/handlers.ts';

function makeTempWorkspace(): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'dg-mcp-'));
}

const SAMPLE_DOC = {
  title: 'Demo pipeline',
  direction: 'RIGHT',
  groups: [{ id: 'cam', label: 'Cameras' }],
  nodes: [
    { id: 'img', label: 'Image', group: 'cam', kind: 'io' },
    { id: 'det', label: 'Detector', note: 'YOLO 30 Hz', src: 'src/detector.cpp:12' },
    { id: 'tdet', label: 'Detector tests', src: 'tests/test_det.py:1' },
  ],
  edges: [
    { id: 'e1', from: 'img', to: 'det', label: 'frames', kind: 'data' },
    { id: 'e2', from: 'tdet', to: 'det', kind: 'tests' },
  ],
};

describe('MCP handlers core (src/mcp/handlers.ts)', () => {
  it('resolves workspace, opens empty dgStudio({}) cleanly, and runs full model tool lifecycle', async () => {
    const ws = makeTempWorkspace();
    try {
      const h = createDgHandlers({ getDefaultWorkspace: async () => ws });

      // Empty workspace "+" launch must succeed without error.
      const emptyStudio = await h.dgStudio({});
      assert.equal(emptyStudio.isError, undefined);
      assert.equal(emptyStudio.structured?.workspaceRoot, ws);
      assert.deepEqual(emptyStudio.structured?.diagrams, []);

      // Import v1 with unknown kind warns with near-match hint.
      const badKind = await h.dgImport({
        id: 'k',
        doc: { title: 'Kinds', nodes: [{ id: 'a', label: 'A', kind: 'tests' }], edges: [] },
      });
      assert.equal(badKind.isError, undefined);
      assert.match(badKind.text, /did you mean "test"\?/);

      // Import demo v1 and verify dgShow / dgCheck / dgKinds / dgStudio (latest).
      const imp = await h.dgImport({ id: 'demo', doc: SAMPLE_DOC });
      assert.equal(imp.isError, undefined);
      assert.equal(imp.structured?.id, 'demo');
      assert.equal(imp.structured?.version, 1);
      assert.ok(imp.structured?.layout && imp.structured.layout.width > 0);

      // Stale import without matching expect fails with errorKind 'stale'.
      const staleImp = await h.dgImport({ id: 'demo', doc: SAMPLE_DOC });
      assert.equal(staleImp.isError, true);
      assert.equal(staleImp.errorKind, 'stale');

      // Apply ops -> v2 + VersionDiff cached for dgStudio.
      const applied = await h.dgApply({ id: 'demo', expect: 1, ops: 'add trk "Tracker"; link det trk "boxes"' });
      assert.equal(applied.isError, undefined);
      assert.equal(applied.structured?.version, 2);
      assert.deepEqual(applied.structured?.diff, {
        fromVersion: 1,
        toVersion: 2,
        changes: [
          { kind: 'added', id: 'trk' },
          { kind: 'added', id: 'e3' },
        ],
      });

      const studio = await h.dgStudio({ id: 'demo' });
      assert.equal(studio.structured?.version, 2);
      assert.deepEqual(studio.structured?.diff?.fromVersion, 1);

      const show = await h.dgShow({ id: 'demo', items: ['det'] });
      assert.match(show.text, /src: src\/detector\.cpp:12/);
      const check = await h.dgCheck({ id: 'demo' });
      assert.match(check.text, /^ok demo@2:/);
      const kinds = await h.dgKinds();
      assert.match(kinds.text, /node kinds/);
    } finally {
      fs.rmSync(ws, { recursive: true, force: true });
    }
  });

  it('supports app-only preview, eager draft save/restore, direct apply, and stale rejection', async () => {
    const ws = makeTempWorkspace();
    const otherWs = makeTempWorkspace();
    try {
      const h = createDgHandlers({ getDefaultWorkspace: async () => otherWs });

      // Explicit workspace override pins operations to `ws`, not default `otherWs`.
      await h.dgImport({ id: 'demo', doc: SAMPLE_DOC, workspace: ws });

      const listed = await h.dgAppList({ workspace: ws });
      assert.equal(listed.structured?.workspaceRoot, ws);
      assert.equal(listed.structured?.diagrams.length, 1);

      // Save a draft and confirm dgAppLoad restores it.
      const draftOps = [{ op: 'rename' as const, id: 'det', label: 'YOLO v8' }];
      const saved = await h.dgAppDraftSave({
        workspace: ws,
        draft: { id: 'demo', version: 1, pendingOps: draftOps },
      });
      assert.equal(saved.structured?.saved, true);

      const loaded = await h.dgAppLoad({ id: 'demo', workspace: ws });
      assert.deepEqual(loaded.structured?.draft?.pendingOps, draftOps);

      // Preview validates ops via dg-core without modifying disk.
      const prev = await h.dgAppPreview({ id: 'demo', version: 1, ops: draftOps, workspace: ws });
      assert.equal(prev.isError, undefined);
      assert.equal(prev.structured?.doc.nodes.find((n) => n.id === 'det')?.label, 'YOLO v8');
      assert.equal(prev.structured?.wireMessage, 'dg apply demo@1 rename det "YOLO v8"');

      // Direct apply bumps version, relayouts, returns wireMessage, and clears v1 draft on disk.
      const appApplied = await h.dgAppApply({ id: 'demo', expect: 1, ops: draftOps, workspace: ws });
      assert.equal(appApplied.isError, undefined);
      assert.equal(appApplied.structured?.version, 2);
      assert.equal(appApplied.structured?.wireMessage, 'dg apply demo@1 rename det "YOLO v8"');
      assert.ok(appApplied.structured?.layout && appApplied.structured.layout.width > 0);
      assert.equal(appApplied.structured?.draft, null);
      assert.equal(fs.existsSync(path.join(ws, '.dg', '.drafts', 'demo@1.json')), false);

      // Stale direct apply short-circuits before ops validation with exact contract message.
      const stale = await h.dgAppApply({
        id: 'demo',
        expect: 1,
        ops: [{ op: 'rename', id: 'deleted_in_v2', label: 'X' }],
        workspace: ws,
      });
      assert.equal(stale.isError, true);
      assert.equal(stale.errorKind, 'stale');
      assert.match(stale.text, /edits were made against @1, the file is at @2/);
    } finally {
      fs.rmSync(ws, { recursive: true, force: true });
      fs.rmSync(otherWs, { recursive: true, force: true });
    }
  });

  it('handles decisions, dgAppDecide, and dgMsg parity', async () => {
    const ws = makeTempWorkspace();
    try {
      const h = createDgHandlers({ getDefaultWorkspace: async () => ws });
      await h.dgImport({ id: 'demo', doc: SAMPLE_DOC });

      const decRes = await h.dgDecisions({
        id: 'demo',
        expect: 1,
        decisions: [
          {
            question: 'Where does tracking run?',
            anchors: ['det'],
            options: [
              { label: 'In detector', recommended: true },
              { label: 'Separate node', ops: 'add trk "Tracker"; link det trk "boxes"' },
            ],
          },
        ],
      });
      assert.equal(decRes.isError, undefined);
      assert.equal(decRes.structured?.version, 2);

      // Preview decision picks and option change tags.
      const decPrev = await h.dgAppPreview({
        id: 'demo',
        version: 2,
        answers: [{ decision: 1, picks: [1] }],
        note: 'Keep raw boxes',
      });
      assert.equal(decPrev.isError, undefined);
      assert.equal(decPrev.structured?.wireMessage, 'dg decide demo@2 1=b -- Keep raw boxes');
      assert.ok((decPrev.structured?.tags?.[0]?.[1] ?? '').includes('+Tracker'));

      // Ask message via dgMsg returns item context.
      const ask = await h.dgMsg({ message: 'dg ask demo@2 [det] Why 30 Hz?' });
      assert.equal(ask.isError, undefined);
      assert.match(ask.text, /question: Why 30 Hz\?/);
      assert.match(ask.text, /src: src\/detector\.cpp:12/);

      // Direct decide applies option b's ops -> v3 and returns wireMessage.
      const decided = await h.dgAppDecide({
        id: 'demo',
        expect: 2,
        answers: [{ decision: 1, picks: [1] }],
        note: 'Keep raw boxes',
      });
      assert.equal(decided.isError, undefined);
      assert.equal(decided.structured?.version, 3);
      assert.equal(decided.structured?.wireMessage, 'dg decide demo@2 1=b -- Keep raw boxes');
      assert.ok(decided.structured?.doc?.nodes.some((n) => n.id === 'trk'));
    } finally {
      fs.rmSync(ws, { recursive: true, force: true });
    }
  });

  it('guards model-facing UI payloads over 950 KiB with tooLarge pointer while dgAppLoad returns full data', async () => {
    const ws = makeTempWorkspace();
    try {
      const h = createDgHandlers({ getDefaultWorkspace: async () => ws });
      // Create a valid diagram whose JSON + layout + styles exceeds 950 KiB.
      const bigNodes = Array.from({ length: 12 }, (_, i) => ({
        id: `n${i}`,
        label: `Node ${i}`,
        note: 'x'.repeat(85 * 1024),
      }));
      await h.dgImport({ id: 'big', doc: { title: 'Big', nodes: bigNodes, edges: [] } });

      const rendered = await h.dgRender({ id: 'big' });
      assert.equal(rendered.isError, undefined);
      assert.equal(rendered.structured?.tooLarge, true);
      assert.equal(rendered.structured?.doc, undefined);
      assert.equal(rendered.structured?.workspaceRoot, ws);

      const full = await h.dgAppLoad({ id: 'big' });
      assert.equal(full.isError, undefined);
      assert.equal(full.structured?.tooLarge, undefined);
      assert.equal(full.structured?.doc?.nodes.length, 12);
    } finally {
      fs.rmSync(ws, { recursive: true, force: true });
    }
  });
});
