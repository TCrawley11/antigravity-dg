import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import * as esbuild from 'esbuild';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const distDir = path.join(root, 'dist');
const pluginDistDir = path.join(root, 'plugin', 'dist');

fs.mkdirSync(distDir, { recursive: true });
fs.mkdirSync(pluginDistDir, { recursive: true });

// 1. Bundle the single-file widget JS (including @modelcontextprotocol/ext-apps).
const widgetResult = await esbuild.build({
  entryPoints: [path.join(root, 'src/widget/app.ts')],
  bundle: true,
  format: 'iife',
  platform: 'browser',
  target: 'es2022',
  minify: true,
  write: false,
});

const widgetJs = widgetResult.outputFiles[0].text.replace(/<\/script>/gi, '<\\/script>');
const widgetCss = fs.readFileSync(path.join(root, 'src/widget/widget.css'), 'utf8');

const widgetHtml = `<!doctype html>
<html lang="en" data-theme="dark">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width, initial-scale=1" />
<title>Diagram Studio (dg)</title>
<style>${widgetCss}</style>
</head>
<body>
<div id="dg" class="dg"></div>
<script>${widgetJs}</script>
</body>
</html>
`;

fs.writeFileSync(path.join(distDir, 'widget.html'), widgetHtml, 'utf8');
fs.writeFileSync(path.join(pluginDistDir, 'widget.html'), widgetHtml, 'utf8');

// 2. Bundle the stdio MCP server (Node ESM, including elkjs, @modelcontextprotocol/sdk, zod).
await esbuild.build({
  entryPoints: [path.join(root, 'src/mcp/server.ts')],
  bundle: true,
  format: 'esm',
  platform: 'node',
  target: 'node22',
  banner: {
    js: `import { createRequire as __dgCreateRequire } from 'node:module'; const require = __dgCreateRequire(import.meta.url);`,
  },
  outfile: path.join(distDir, 'server.mjs'),
});

fs.copyFileSync(path.join(distDir, 'server.mjs'), path.join(pluginDistDir, 'server.mjs'));
fs.copyFileSync(path.join(root, 'styles.json'), path.join(root, 'plugin', 'styles.json'));

const htmlKb = (Buffer.byteLength(widgetHtml, 'utf8') / 1024).toFixed(1);
const serverKb = (fs.statSync(path.join(distDir, 'server.mjs')).size / 1024).toFixed(1);
console.log(`Built dist/widget.html (${htmlKb} KiB) and dist/server.mjs (${serverKb} KiB), synced to plugin/`);
