import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { z } from 'zod';
import { createDgHandlers } from './handlers.ts';
import type { ToolResponse } from './types.ts';

export const WIDGET_URI = 'ui://dg/widget.html';
export const WIDGET_MIME = 'text/html;profile=mcp-app';

const INLINE_META = { ui: { resourceUri: WIDGET_URI } };
const STUDIO_META = {
  ui: { resourceUri: WIDGET_URI },
  'com.google.antigravity/ui': {
    entrypoints: [{ type: 'aux_pane', title: 'Diagram Studio' }],
  },
};
const APP_ONLY_META = { ui: { visibility: ['app'] } };

const OpSchema = z.discriminatedUnion('op', [
  z.object({ op: z.literal('rename'), id: z.string(), label: z.string() }),
  z.object({ op: z.literal('add'), id: z.string(), label: z.string(), group: z.string().nullable().optional() }),
  z.object({ op: z.literal('group'), id: z.string(), label: z.string(), parent: z.string().nullable().optional() }),
  z.object({ op: z.literal('del'), id: z.string() }),
  z.object({ op: z.literal('link'), from: z.string(), to: z.string(), label: z.string().nullable().optional() }),
  z.object({ op: z.literal('unlink'), edge: z.string() }),
  z.object({ op: z.literal('move'), id: z.string(), to: z.string().nullable() }),
  z.object({ op: z.literal('note'), id: z.string(), text: z.string() }),
  z.object({ op: z.literal('kind'), id: z.string(), kind: z.string().nullable() }),
]);

const DecideAnswerSchema = z.object({
  decision: z.number().int().min(1),
  picks: z.array(z.number().int().min(0)),
  other: z.string().optional(),
});

const DraftSchema = z.object({
  id: z.string(),
  version: z.number().int().min(1),
  pendingOps: z.array(OpSchema),
  decisionPicks: z
    .array(
      z.object({
        picks: z.array(z.number().int().min(0)),
        other: z.string().nullable(),
        skip: z.boolean(),
      }),
    )
    .optional(),
  decisionNote: z.string().optional(),
  recall: z
    .object({
      targets: z.array(z.string()),
      answers: z.record(z.string(), z.object({ given: z.string(), grade: z.string() })),
      revealed: z.array(z.string()),
    })
    .optional(),
});

function resolveWidgetHtmlPath(): string {
  if (process.env.DG_WIDGET_HTML) return path.resolve(process.env.DG_WIDGET_HTML);
  const here = path.dirname(fileURLToPath(import.meta.url));
  const candidates = [
    path.resolve(here, 'widget.html'),
    path.resolve(here, '../dist/widget.html'),
    path.resolve(here, '../../dist/widget.html'),
    path.resolve(process.cwd(), 'dist/widget.html'),
  ];
  for (const p of candidates) {
    if (fs.existsSync(p)) return p;
  }
  return candidates[0]!;
}

function toMcpResult<T>(res: ToolResponse<T>) {
  return {
    content: [{ type: 'text' as const, text: res.text }],
    ...(res.structured ? { structuredContent: res.structured as Record<string, unknown> } : {}),
    ...(res.isError ? { isError: true } : {}),
  };
}

export function createDgMcpServer(options?: {
  getDefaultWorkspace?: () => Promise<string>;
  stylesPath?: string;
  widgetHtmlPath?: string;
}): McpServer {
  const server = new McpServer({ name: 'antigravity-dg', version: '0.2.0' });

  const getDefaultWorkspace =
    options?.getDefaultWorkspace ??
    (async () => {
      try {
        const listed = await server.server.listRoots();
        const firstFileRoot = listed.roots.find((r) => r.uri.startsWith('file://'));
        if (firstFileRoot) {
          return fileURLToPath(firstFileRoot.uri);
        }
      } catch {
        // Host does not expose roots/list; fall back to process cwd.
      }
      return process.cwd();
    });

  const handlers = createDgHandlers({
    getDefaultWorkspace,
    stylesPath: options?.stylesPath,
  });

  server.registerResource(
    'Diagram Studio UI',
    WIDGET_URI,
    {
      description: 'Interactive dark-first diagram viewer and studio widget for dg',
      mimeType: WIDGET_MIME,
      _meta: { ui: { prefersBorder: false } },
    },
    async () => {
      const htmlPath = options?.widgetHtmlPath ?? resolveWidgetHtmlPath();
      const html = fs.readFileSync(htmlPath, 'utf8');
      return {
        contents: [{ uri: WIDGET_URI, mimeType: WIDGET_MIME, text: html }],
      };
    },
  );

  // ---------- Model-facing tools (dense, character-tight descriptions) ----------

  server.registerTool(
    'dg_studio',
    {
      title: 'Diagram Studio',
      description:
        'Open/update full-height Diagram Studio side pane in place (primary visual surface). Omit id for latest diagram; click src opens code; edits apply directly.',
      inputSchema: {
        id: z.string().optional().describe('Diagram id; omit for latest in workspace'),
        workspace: z.string().optional().describe('Absolute repo root (defaults to active workspace)'),
      },
      _meta: STUDIO_META,
    },
    async (args) => toMcpResult(await handlers.dgStudio(args)),
  );

  server.registerTool(
    'dg_render',
    {
      title: 'Render Diagram Inline',
      description:
        'Render compact inline card (<=800px) in chat. Use for bare decision cards or explicit inline views; prefer dg_studio for wide diagrams and editing.',
      inputSchema: {
        id: z.string().describe('Diagram id'),
        workspace: z.string().optional().describe('Absolute repo root'),
      },
      _meta: INLINE_META,
    },
    async (args) => toMcpResult(await handlers.dgRender(args)),
  );

  server.registerTool(
    'dg_new',
    {
      title: 'New Diagram',
      description:
        'Create empty v1 .dg/<id>.dg.json. Ids: 1-64 [A-Za-z0-9_-], never root. Role "architecture" (default) or "tests" (set for="<arch-id>" to pair tab).',
      inputSchema: {
        id: z.string().describe('Diagram id'),
        title: z.string().describe('Short diagram title'),
        direction: z.enum(['RIGHT', 'DOWN']).optional().describe('Layout direction (default RIGHT)'),
        role: z.enum(['architecture', 'tests']).optional().describe('Tab role: architecture (default) or tests'),
        for: z.string().optional().describe('Paired architecture diagram id when role="tests"'),
        workspace: z.string().optional().describe('Absolute repo root'),
      },
    },
    async (args) => toMcpResult(await handlers.dgNew(args)),
  );

  server.registerTool(
    'dg_import',
    {
      title: 'Import Diagram',
      description:
        'Create v1 or replace vN (expect=N) from doc JSON {title,role?,for?,direction?,groups?,nodes,edges}. Keep test nodes OUT of architecture diagrams: put them in role="tests" with for="<arch-id>". Code nodes need src path:line. Call dg_studio after.',
      inputSchema: {
        id: z.string().describe('Diagram id'),
        doc: z.record(z.string(), z.unknown()).describe('Full diagram JSON {title,role?,for?,direction?,groups?,nodes,edges}'),
        expect: z.number().int().min(1).optional().describe('Required when replacing existing vN'),
        workspace: z.string().optional().describe('Absolute repo root'),
      },
    },
    async (args) => toMcpResult(await handlers.dgImport(args)),
  );

  server.registerTool(
    'dg_apply',
    {
      title: 'Apply Diagram Ops',
      description:
        'Atomic ";"-separated ops on vN (bumps version, closes decisions). Grammar: rename|add|group|del|link|unlink|move|note|kind. On stale, call dg_show first. Call dg_studio after.',
      inputSchema: {
        id: z.string().describe('Diagram id'),
        expect: z.number().int().min(1).describe('Expected current version'),
        ops: z.string().describe('Semicolon-separated ops string'),
        workspace: z.string().optional().describe('Absolute repo root'),
      },
    },
    async (args) => toMcpResult(await handlers.dgApply(args)),
  );

  server.registerTool(
    'dg_decisions',
    {
      title: 'Set Diagram Decisions',
      description:
        'Replace open decisions (<=9, 2-6 opts, valid anchors, verified ops) against vN. Recommended opt starts picked; option ops preview dashed and apply on decide. Call dg_studio after.',
      inputSchema: {
        id: z.string().describe('Diagram id'),
        expect: z.number().int().min(1).describe('Expected current version'),
        decisions: z.array(z.record(z.string(), z.unknown())).describe('Decision objects [{question,anchors?,multi?,options}]'),
        workspace: z.string().optional().describe('Absolute repo root'),
      },
    },
    async (args) => toMcpResult(await handlers.dgDecisions(args)),
  );

  server.registerTool(
    'dg_show',
    {
      title: 'Show Diagram',
      description:
        'Read outline + open decisions, or pass items=[ids] for src, note, kind, and incident edges. Always call before retrying after a stale error.',
      inputSchema: {
        id: z.string().describe('Diagram id'),
        items: z.array(z.string()).optional().describe('Specific node/group/edge ids to inspect'),
        workspace: z.string().optional().describe('Absolute repo root'),
      },
    },
    async (args) => toMcpResult(await handlers.dgShow(args)),
  );

  server.registerTool(
    'dg_check',
    {
      title: 'Check Diagram',
      description:
        'Validate structural invariants (unique ids, acyclic groups, valid endpoints/anchors) and unknown node/edge kinds with near-match hints.',
      inputSchema: {
        id: z.string().describe('Diagram id'),
        workspace: z.string().optional().describe('Absolute repo root'),
      },
    },
    async (args) => toMcpResult(await handlers.dgCheck(args)),
  );

  server.registerTool(
    'dg_kinds',
    {
      title: 'List Diagram Kinds',
      description:
        'List global styles.json node kinds (src auto-match globs, shapes, colors, needs_tests) and edge kinds (tests/data/control).',
      inputSchema: {},
    },
    async () => toMcpResult(await handlers.dgKinds()),
  );

  server.registerTool(
    'dg_msg',
    {
      title: 'Handle Widget Message',
      description:
        'Parse/execute widget message ("dg ask|change|quiz|apply|decide <id>@<v> ...") verbatim. Returns item context for ask/change/quiz; applies ops for apply/decide.',
      inputSchema: {
        message: z.string().describe('Raw widget message starting with "dg "'),
        workspace: z.string().optional().describe('Absolute repo root'),
      },
    },
    async (args) => toMcpResult(await handlers.dgMsg(args)),
  );

  // ---------- App-only tools (hidden from the model) ----------

  server.registerTool(
    'dg_app_list',
    {
      title: 'List Workspace Diagrams',
      description: 'App-only: list .dg/*.dg.json diagrams in workspace.',
      inputSchema: { workspace: z.string().optional() },
      _meta: APP_ONLY_META,
    },
    async (args) => toMcpResult(await handlers.dgAppList(args)),
  );

  server.registerTool(
    'dg_app_load',
    {
      title: 'Load Diagram Payload',
      description: 'App-only: load full DiagramPayload, ELK layout, saved draft, and diff.',
      inputSchema: {
        id: z.string(),
        fromVersion: z.number().int().min(1).optional(),
        workspace: z.string().optional(),
      },
      _meta: APP_ONLY_META,
    },
    async (args) => toMcpResult(await handlers.dgAppLoad(args)),
  );

  server.registerTool(
    'dg_app_preview',
    {
      title: 'Preview Diagram Changes',
      description: 'App-only: validate queued ops or decision picks via dg-core and return preview.',
      inputSchema: {
        id: z.string(),
        version: z.number().int().min(1),
        ops: z.array(OpSchema).optional(),
        answers: z.array(DecideAnswerSchema).optional(),
        note: z.string().optional(),
        workspace: z.string().optional(),
      },
      _meta: APP_ONLY_META,
    },
    async (args) => toMcpResult(await handlers.dgAppPreview(args)),
  );

  server.registerTool(
    'dg_app_apply',
    {
      title: 'Apply Queued Ops Directly',
      description: 'App-only: apply ops atomically, bump version, relayout via ELK, and clear draft.',
      inputSchema: {
        id: z.string(),
        expect: z.number().int().min(1),
        ops: z.array(OpSchema),
        workspace: z.string().optional(),
      },
      _meta: APP_ONLY_META,
    },
    async (args) => toMcpResult(await handlers.dgAppApply(args)),
  );

  server.registerTool(
    'dg_app_decide',
    {
      title: 'Apply Decision Picks Directly',
      description: 'App-only: apply ops from picked decisions, relayout via ELK, and return wire message.',
      inputSchema: {
        id: z.string(),
        expect: z.number().int().min(1),
        answers: z.array(DecideAnswerSchema),
        note: z.string().optional(),
        workspace: z.string().optional(),
      },
      _meta: APP_ONLY_META,
    },
    async (args) => toMcpResult(await handlers.dgAppDecide(args)),
  );

  server.registerTool(
    'dg_app_draft_save',
    {
      title: 'Save Widget Draft',
      description: 'App-only: eagerly persist pending ops, decision picks, or Recall state.',
      inputSchema: {
        draft: DraftSchema,
        workspace: z.string().optional(),
      },
      _meta: APP_ONLY_META,
    },
    async (args) => toMcpResult(await handlers.dgAppDraftSave(args)),
  );

  server.registerTool(
    'dg_app_draft_clear',
    {
      title: 'Clear Widget Draft',
      description: 'App-only: remove persisted draft for id@version.',
      inputSchema: {
        id: z.string(),
        version: z.number().int().min(1),
        workspace: z.string().optional(),
      },
      _meta: APP_ONLY_META,
    },
    async (args) => toMcpResult(await handlers.dgAppDraftClear(args)),
  );

  return server;
}

export async function startStdioServer(): Promise<void> {
  const server = createDgMcpServer();
  const transport = new StdioServerTransport();
  await server.connect(transport);
}

const isEntry =
  process.argv[1] &&
  (import.meta.url === `file://${path.resolve(process.argv[1])}` ||
    process.argv[1].endsWith('server.mjs'));

if (isEntry) {
  startStdioServer().catch((err: unknown) => {
    process.stderr.write(`dg-mcp fatal: ${err instanceof Error ? err.stack ?? err.message : String(err)}\n`);
    process.exit(1);
  });
}
