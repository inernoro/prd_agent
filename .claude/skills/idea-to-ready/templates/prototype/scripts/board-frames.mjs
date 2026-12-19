// 把原型导出成能放进 CDS 画板的单文件页面：routes.ts 里每个页面一张，
// 写到 dist-board/<代号>.html，清单写到 dist-board/frames.json。随后运行 cdscli idea draft --pages 推到想法画板。
//
// 为什么是单文件：画板的每个画框是一段独立的 HTML，在沙箱里打开，引用不到原型的其他文件，
// 所以脚本、样式、图片都内联进来。每张只是开头多一行 __IDEA_BOARD_ROUTE__，App.tsx 据此用内存路由打开对应页面
// （沙箱里没有正常的网址，HashRouter 用不了）。
import { mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { build } from 'vite';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const out = path.join(root, 'dist-board');
const staging = path.join(out, '.build');
const LIMIT = 512 * 1024; // CDS 画板单张画框的上限

await rm(out, { recursive: true, force: true });
await build({
  root,
  logLevel: 'warn',
  build: {
    outDir: staging,
    emptyOutDir: true,
    assetsInlineLimit: Number.MAX_SAFE_INTEGER,
    cssCodeSplit: false,
    modulePreload: false,
    rollupOptions: { output: { inlineDynamicImports: true } },
  },
});

const read = file => readFile(path.join(staging, file.replace(/^\.?\//, '')), 'utf8');
let html = await read('index.html');
for (const [tag, src] of [...html.matchAll(/<script\b[^>]*\bsrc="([^"]+)"[^>]*><\/script>/g)]) {
  const code = (await read(src)).replace(/<\/script/gi, '<\\/script');
  html = html.replace(tag, () => `<script type="module">${code}</script>`);
}
for (const [tag, href] of [...html.matchAll(/<link\b[^>]*\brel="stylesheet"[^>]*\bhref="([^"]+)"[^>]*>/g)]) {
  const css = (await read(href)).replace(/<\/style/gi, '<\\/style');
  html = html.replace(tag, () => `<style>${css}</style>`);
}
const leftover = html.match(/\b(?:src|href)="\.?\/?assets\/[^"]+"/);
if (leftover) throw new Error(`还有没内联的资源：${leftover[0]}。把它放进 src/ 里用 import 引用。`);

// 和门禁检查脚本同样的读法：routes.ts 里每个 { path, title, job } 对象是一个页面。
const source = (await readFile(path.join(root, 'src', 'routes.ts'), 'utf8'))
  .replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|[^:])\/\/[^\n]*/g, '$1');
const routes = [...source.matchAll(/\{[^{}]*\bpath\s*:\s*['"]([^'"]+)['"][^{}]*\}/g)].map(([obj, route]) => ({
  route,
  title: (obj.match(/\btitle\s*:\s*['"]([^'"]*)['"]/) ?? [])[1]?.trim() || route,
}));
if (!routes.length) throw new Error('src/routes.ts 里没有找到页面');

const used = new Set();
const frames = [];
routes.forEach(({ route, title }, index) => {
  let code = route.replace(/^\/+|\/+$/g, '').replace(/:/g, '').replace(/[^A-Za-z0-9_-]+/g, '-').slice(0, 32) || 'root';
  if (!/^[A-Za-z0-9]/.test(code) || used.has(code)) code = `p${index + 1}`;
  used.add(code);
  const target = route.replace(/:[^/]+/g, '1');
  const page = html.replace(/<head>/i, () => `<head><script>window.__IDEA_BOARD_ROUTE__ = ${JSON.stringify(target)};</script>`);
  const bytes = Buffer.byteLength(page);
  if (bytes > LIMIT) throw new Error(`「${title}」导出后 ${Math.round(bytes / 1024)} KiB，超过画板单张 512 KiB：把大图片压小或去掉`);
  frames.push({ code, title, file: `${code}.html`, route, html: page });
});

await mkdir(out, { recursive: true });
for (const frame of frames) await writeFile(path.join(out, frame.file), frame.html);
await writeFile(path.join(out, 'frames.json'), JSON.stringify(frames.map(({ html: _html, ...rest }) => rest), null, 2) + '\n');
await rm(staging, { recursive: true, force: true });
console.log(`已导出 ${frames.length} 张画板页面到 dist-board/，下一步：cdscli idea draft --pages`);
