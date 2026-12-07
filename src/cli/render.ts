import fs from 'node:fs';
import path from 'node:path';
import { MAX_RENDER_BYTES } from '../core/model.ts';
import { resolveStyles } from '../core/styles.ts';
import { htmlPath } from '../core/store.ts';
import { DgError } from '../core/types.ts';
import type { Doc, Layout, ResolvedStyles, StylesConfig } from '../core/types.ts';
import { computeLayout } from '../layout/elk.ts';

export interface RenderOutput {
  filePath: string;
  previewPath: string;
  layout: Layout;
  styles: ResolvedStyles;
  warnings: string[];
}

function escapeJsonScript(data: unknown): string {
  return JSON.stringify(data).replace(/</g, '\\u003c');
}

export async function renderDiagramHtml(
  dgDir: string,
  doc: Doc,
  stylesConfig: StylesConfig,
): Promise<RenderOutput> {
  const serializedSize = Buffer.byteLength(JSON.stringify(doc), 'utf8');
  if (serializedSize > MAX_RENDER_BYTES) {
    throw new DgError(
      'render_failed',
      `dg: diagram "${doc.id}" is ${serializedSize} bytes (limit ${MAX_RENDER_BYTES} bytes)`,
    );
  }

  const styles = resolveStyles(doc, stylesConfig);
  const layout = await computeLayout(doc, styles);
  const outPath = htmlPath(dgDir, doc.id, doc.version);
  fs.mkdirSync(path.dirname(outPath), { recursive: true });

  const payload = { doc, layout, styles };
  const html = `<!doctype html>
<html lang="en" data-theme="dark">
<head>
<meta charset="utf-8" />
<title>${doc.title.replace(/[<>&"]/g, '')} (@${doc.version})</title>
</head>
<body>
<div id="dg" data-id="${doc.id}" data-version="${doc.version}"></div>
<script type="application/json" id="dg-data">${escapeJsonScript(payload)}</script>
</body>
</html>
`;
  const tmpPath = `${outPath}.tmp.${process.pid}.${Date.now()}`;
  fs.writeFileSync(tmpPath, html, 'utf8');
  fs.renameSync(tmpPath, outPath);

  const rel = path.relative(process.cwd(), outPath).replace(/\\/g, '/');
  const previewPath = rel.startsWith('..') ? outPath : rel;
  return {
    filePath: outPath,
    previewPath,
    layout,
    styles,
    warnings: styles.warnings,
  };
}
