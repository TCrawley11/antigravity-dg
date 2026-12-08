import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import { WIDGET_MIME, WIDGET_URI } from '../src/mcp/server.ts';

const REPO_ROOT = path.resolve(import.meta.dirname, '..');
const SERVER_ENTRY = path.join(REPO_ROOT, 'src', 'mcp', 'server.ts');

interface JsonRpcResponse {
  id: number;
  result?: Record<string, unknown>;
  error?: { code: number; message: string };
}

function runStdioSession(
  requests: Array<Record<string, unknown>>,
  cwd: string,
): Promise<JsonRpcResponse[]> {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [SERVER_ENTRY], {
      cwd,
      env: {
        ...process.env,
        DG_STYLES: path.join(REPO_ROOT, 'styles.json'),
        DG_WIDGET_HTML: path.join(REPO_ROOT, 'dist', 'widget.html'),
      },
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    const expectedIds = new Set(
      requests.filter((r) => typeof r.id === 'number').map((r) => r.id as number),
    );
    const responses: JsonRpcResponse[] = [];
    let buf = '';
    let stderr = '';

    const timer = setTimeout(() => {
      child.kill();
      reject(new Error(`MCP stdio timeout; stderr=${stderr}`));
    }, 6000);

    child.stderr.on('data', (d) => {
      stderr += String(d);
    });

    child.stdout.on('data', (chunk) => {
      buf += String(chunk);
      const lines = buf.split('\n');
      buf = lines.pop() ?? '';
      for (const line of lines) {
        if (!line.trim()) continue;
        const msg = JSON.parse(line) as JsonRpcResponse;
        if (typeof msg.id === 'number') {
          responses.push(msg);
          if (responses.length === expectedIds.size) {
            clearTimeout(timer);
            child.kill();
            resolve(responses);
          }
        }
      }
    });

    child.on('error', (err) => {
      clearTimeout(timer);
      reject(err);
    });

    for (const req of requests) {
      child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', ...req })}\n`);
    }
  });
}

describe('MCP stdio server contract', () => {
  it('exposes UI metadata, visibility separation, widget HTML resource, and live tool round-trip', async () => {
    const ws = fs.mkdtempSync(path.join(os.tmpdir(), 'dg-stdio-'));
    try {
      const responses = await runStdioSession(
        [
          {
            id: 1,
            method: 'initialize',
            params: {
              protocolVersion: '2025-03-26',
              capabilities: {},
              clientInfo: { name: 'test', version: '1.0' },
            },
          },
          { method: 'notifications/initialized' },
          { id: 2, method: 'tools/list', params: {} },
          { id: 3, method: 'resources/read', params: { uri: WIDGET_URI } },
          {
            id: 4,
            method: 'tools/call',
            params: {
              name: 'dg_import',
              arguments: {
                id: 'pipe',
                workspace: ws,
                doc: {
                  title: 'Pipeline',
                  nodes: [
                    { id: 'a', label: 'Cam', kind: 'io', src: 'src/cam.ts:1' },
                    { id: 'b', label: 'Det', src: 'src/det.ts:10' },
                  ],
                  edges: [{ id: 'e1', from: 'a', to: 'b', label: 'frames', kind: 'data' }],
                },
              },
            },
          },
          {
            id: 5,
            method: 'tools/call',
            params: { name: 'dg_studio', arguments: { id: 'pipe', workspace: ws } },
          },
          {
            id: 6,
            method: 'tools/call',
            params: {
              name: 'dg_app_apply',
              arguments: {
                id: 'pipe',
                expect: 1,
                workspace: ws,
                ops: [{ op: 'rename', id: 'b', label: 'YOLO Detector' }],
              },
            },
          },
        ],
        ws,
      );

      const byId = new Map(responses.map((r) => [r.id, r]));

      // Check tool metadata & visibility separation.
      const tools = (byId.get(2)?.result?.tools ?? []) as Array<{
        name: string;
        description?: string;
        _meta?: Record<string, unknown>;
      }>;
      const studio = tools.find((t) => t.name === 'dg_studio');
      const render = tools.find((t) => t.name === 'dg_render');
      const appTools = tools.filter((t) => t.name.startsWith('dg_app_'));

      assert.equal(appTools.length, 7);
      for (const t of appTools) {
        const ui = t._meta?.ui as { visibility?: string[] } | undefined;
        assert.deepEqual(ui?.visibility, ['app'], `${t.name} must be app-only`);
      }

      assert.deepEqual(studio?._meta, {
        ui: { resourceUri: WIDGET_URI },
        'com.google.antigravity/ui': {
          entrypoints: [{ type: 'aux_pane', title: 'Diagram Studio' }],
        },
      });
      assert.deepEqual(render?._meta, { ui: { resourceUri: WIDGET_URI } });

      // Check ui:// resource returns single-file HTML under 10 MiB.
      const contents = (byId.get(3)?.result?.contents ?? []) as Array<{
        mimeType: string;
        text: string;
      }>;
      assert.equal(contents[0]?.mimeType, WIDGET_MIME);
      assert.ok((contents[0]?.text.length ?? 0) > 1000);
      assert.ok(Buffer.byteLength(contents[0]!.text, 'utf8') < 10 * 1024 * 1024);

      // Check live dg_import -> dg_studio -> dg_app_apply round-trip.
      const studioRes = byId.get(5)?.result as {
        structuredContent?: { id: string; version: number; workspaceRoot: string };
      };
      assert.equal(studioRes?.structuredContent?.id, 'pipe');
      assert.equal(studioRes?.structuredContent?.version, 1);
      assert.equal(studioRes?.structuredContent?.workspaceRoot, ws);

      const applyRes = byId.get(6)?.result as {
        structuredContent?: { version: number; wireMessage: string; diff?: { fromVersion: number; toVersion: number } };
      };
      assert.equal(applyRes?.structuredContent?.version, 2);
      assert.equal(applyRes?.structuredContent?.wireMessage, 'dg apply pipe@1 rename b "YOLO Detector"');
      assert.deepEqual(applyRes?.structuredContent?.diff, {
        fromVersion: 1,
        toVersion: 2,
        changes: [{ kind: 'modified', id: 'b' }],
      });
    } finally {
      fs.rmSync(ws, { recursive: true, force: true });
    }
  });
});
