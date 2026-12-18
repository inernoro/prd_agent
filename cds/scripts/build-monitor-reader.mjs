// 与主站的 Vite 版本和资源路径独立。只打包现有展示组件与它们依赖的主题色。
import { build } from 'esbuild';
import { copyFile, mkdir, readFile, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const path = name => fileURLToPath(new URL('../' + name, import.meta.url));
const kit = process.argv[2] === '--kit';
if (kit && !process.argv[3]) throw new Error('请指定一个全新的独立版本目录');
const target = kit ? resolve(process.argv[3]) : path('dist');
if (kit) await mkdir(target, { mode: 0o750 });
const root = join(target, 'monitor-reader');
const tokens = ['foreground','muted-foreground','surface-base','surface-raised','hairline','ok','bad','info','warn-ink','ok-ink'];
const source = await readFile(path('web/src/index.css'), 'utf8');
function theme(name) {
  const block = source.split("[data-theme='" + name + "'] {")[1].split('}')[0];
  return ':root{' + tokens.map(token => {
    const declaration = block.split('\n').find(line => line.trim().startsWith('--' + token + ':'));
    if (!declaration) throw new Error('主题缺少 ' + token);
    return declaration.trim();
  }).join('\n') + '}';
}
await build({
  entryPoints: [path('web/src/monitor-reader/reader.tsx')], outdir: root, bundle: true, minify: true,
  jsx: 'automatic', alias: {'@':path('web/src')}, define: {'process.env.NODE_ENV':'"production"'},
  banner: {css: theme('light') + '@media(prefers-color-scheme:dark){' + theme('dark') + '}'},
});
await writeFile(join(root,'index.html'), `<!doctype html><html lang="zh-CN"><head>
<meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>监控中心 · CDS</title><link rel="stylesheet" href="/status/_reader/reader.css">
<script src="/status/_reader/reader.js" defer></script></head>
<body><div id="root">正在读取最近的业务交付记录</div></body></html>`);

if (kit) {
  // 每个服务各自带齐运行依赖，换掉 CDS 工作树、node_modules 或前端产物不会替换这个版本。
  await build({
    entryPoints: ['monitor-runtime', 'monitor-reader'].map(file => path('src/' + file + '.ts')),
    outdir: target, bundle: true, platform: 'node', target: 'node20', format: 'esm',
    outExtension: { '.js': '.mjs' }, legalComments: 'eof',
    banner: { js: "import {createRequire} from 'node:module'; const require = createRequire(import.meta.url);" },
  });
  await copyFile(path('scripts/monitor-reader.nginx.conf'), join(target, 'monitor-reader.nginx.conf'));
  await copyFile(path('scripts/monitor-reader.md'), join(target, 'README.md'));
}
