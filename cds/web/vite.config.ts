import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';
import { retryChunkOn400 } from './chunkRetry';
import path from 'node:path';
import fs from 'node:fs';
import { parseInstanceCatalog } from '../src/shared/instance-catalog';
import { cdsHoleImage, cdsHoleImageHash } from '../src/shared/cds-hole';

// Rollup supplies one graph per output. Never reuse a previous watch build's imports.
const iconDependencies = new WeakMap<object, Set<string>>();

const favicon = '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 192 192" width="192" height="192"><image width="192" height="192" href="' + cdsHoleImage + '"/></svg>\n';

// CDS web build config (React + Vite + Tailwind + shadcn/ui).
//
// Output lives at cds/web/dist/ (Vite default). Express serves it under root
// for every non-API dashboard route; React Router owns page-level routing.
//
// Local dev: `pnpm dev` → http://localhost:5173/. The dev proxy forwards
// /api/* to the running CDS scheduler on :9900.
export default defineConfig({
  base: '/',
  plugins: [react(), retryChunkOn400(), {
    name: 'cds-favicon',
    transformIndexHtml() {
      return [{ tag: 'link', attrs: { rel: 'icon', type: 'image/svg+xml', href: '/favicon.svg?v=' + cdsHoleImageHash.slice(0, 12) }, injectTo: 'head-prepend' }];
    },
    configureServer(server) {
      server.middlewares.use('/favicon.svg', (_req, res) => {
        res.setHeader('Content-Type', 'image/svg+xml');
        res.setHeader('Cache-Control', 'no-cache');
        res.end(favicon);
      });
    },
    generateBundle() {
      this.emitFile({ type: 'asset', fileName: 'favicon.svg', source: favicon });
    },
  }, {
    name: 'cds-route-preload',
    apply: 'build',
    transformIndexHtml(html, { bundle }) {
      if (!bundle) return;
      // 只提示当前路由的静态依赖，不递归加载弹窗、3D 叙事等动态分块。
      const routes: Record<string, string[]> = {};
      for (const entry of Object.values(bundle)) {
        if (entry.type !== 'chunk' || entry.isEntry) continue;
        // 与详情抽屉共享导出时，Rollup 可以让页面的 facadeModuleId 为空。
        const page = ['ProjectListPage', 'BranchListPage', 'BranchDetailPage', 'DesignWorkspacePage', 'LoginPage']
          .find(name => entry.moduleIds.some(id => id.endsWith('/pages/' + name + '.tsx')));
        if (!page) continue;
        const modules = new Set<string>();
        const styles = new Set<string>();
        function collect(file: string) {
          const chunk = bundle?.[file];
          if (!chunk || chunk.type !== 'chunk' || chunk.isEntry || modules.has(file)) return;
          modules.add(file);
          chunk.viteMetadata?.importedCss.forEach(style => styles.add(style));
          chunk.imports.forEach(collect);
        }
        collect(entry.fileName);
        routes[page] = [...modules, ...styles].map(file => '/' + file);
      }
      // Vite 已在 head 尾部插入入口、共享模块提示和样式表。排在样式表后的
      // 内联脚本会一直等到 CSS 返回。保留入口优先级，让路由模块和 CSS 并行。
      const routeHint = `<script id="cds-route-preload">(function(routes) {
          var path = location.pathname.split('/')[1];
          var page = path === 'project-list' ? 'ProjectListPage'
            : path === 'branch-list' || path === 'branches' ? 'BranchListPage'
            : path === 'branch-panel' ? 'BranchDetailPage'
            : location.pathname === '/design' || location.pathname === '/design/' ? 'DesignWorkspacePage'
            : path === 'login' ? 'LoginPage' : '';
          var saveData = typeof navigator !== 'undefined' && navigator.connection && navigator.connection.saveData;
          (routes[page] || []).forEach(function (href) {
            var css = href.endsWith('.css');
            if (css && saveData) return;
            if (document.querySelector('link[rel="' + (css ? 'stylesheet' : 'modulepreload') + '"][href="' + href + '"]')) return;
            var hint = document.createElement('link');
            // 让 Vite 继续决定样式应用时机和错误处理，跨域模式与其保持一致。
            hint.rel = css ? 'preload' : 'modulepreload';
            if (css) hint.as = 'style';
            hint.crossOrigin = '';
            hint.href = href;
            document.head.appendChild(hint);
          });
        })(${JSON.stringify(routes).replace(/</g, '\\u003c')});</script>`;
      const style = html.search(/<link\b[^>]*\srel=["']stylesheet["']/i);
      const at = style < 0 ? html.indexOf('</head>') : style;
      if (at < 0) throw new Error('CDS 网页入口缺少 head，无法插入路由预加载提示');
      return html.slice(0, at) + routeHint + '\n    ' + html.slice(at);
    },
  }, {
    name: 'cds-instance-catalog',
    generateBundle() {
      // Keep the public catalog in the same prebuilt artifact as the control panel.
      const file = path.resolve(__dirname, '../../cds-instances.json');
      this.emitFile({ type: 'asset', fileName: 'cds-instances.json', source: fs.existsSync(file)
        ? JSON.stringify(parseInstanceCatalog(JSON.parse(fs.readFileSync(file, 'utf8')))) : JSON.stringify({ version: 1, instances: [] }) });
    },
  }],
  resolve: {
    alias: {
      '@': path.resolve(__dirname, './src'),
    },
  },
  build: {
    // Keep each V13 sheet inside its own lazy import. Direct .webp requests
    // can be redirected to /login and cached there by the dashboard gateway.
    assetsInlineLimit(file) {
      if (/\/src\/components\/brand\/(orbit|echo)\.webp$/.test(file.replaceAll('\\', '/'))) return true;
      return undefined;
    },
    outDir: path.resolve(__dirname, './dist'),
    emptyOutDir: true,
    rollupOptions: {
      output: {
        // One-time generation boundary for the atomic dist rollout. The
        // executable banner is retained in every emitted module, forcing new
        // fingerprints so browsers cannot reuse a previously failed chunk.
        banner: 'globalThis.__CDS_ATOMIC_WEB_DIST_GENERATION__ = "v1";',
        // 子面板若从父页面分块导入共享状态，即使父页面通过 ?cds-retry=1 恢复，
        // 再打开子面板仍会读失败的原 URL。只把独占模块和懒加载页面打进同一块，
        // 共享状态由 Rollup 单独分配，避免重复实例，也不提前下载面板。
        onlyExplicitManualChunks: true,
        manualChunks(id, graph) {
          // 保留原 icons 包的静态依赖，否则 icons 与入口会相互引用。
          let icons = iconDependencies.get(graph);
          if (!icons) {
            icons = new Set<string>();
            for (const file of graph.getModuleIds()) {
              if (file.includes('/node_modules/lucide-react/dist/esm/icons/')) icons.add(file);
            }
            // Set 迭代也会遍历新加入的项，自动去重并终止环路。
            for (const file of icons) {
              for (const dep of graph.getModuleInfo(file)?.importedIds ?? []) icons.add(dep);
            }
            iconDependencies.set(graph, icons);
          }
          if (icons.has(id)) return 'icons';

          const seen = new Set<string>();
          while (id.includes('/src/') && !seen.has(id)) {
            seen.add(id);
            const info = graph.getModuleInfo(id);
            // Rollup 在分块时仍会遍历已裁掉的路由。强制分块可能引用已被移除的共享样式。
            if (!info || info.isEntry || info.isIncluded === false) return;
            if (info.dynamicImporters.length) {
              if (info.importers.length || !info.dynamicallyImportedIds.length) return;
              return /\/src\/pages\/([\w-]+Page)\.tsx$/.exec(id)?.[1];
            }
            if (info.importers.length !== 1) return;
            id = info.importers[0];
          }
        },
      },
    },
    // 2026-05-04 fix:关 sourcemap + 用 esbuild minify 降内存。
    // production CDS host 实测 vite build 在 rollup "rendering chunks" 阶段 OOM。
    // sourcemap 占内存巨大(每个 chunk 都要 inline source) — 关掉省 ~40% RAM。
    // esbuild minifier 比默认 terser 省 ~30% RAM 而且快 10x。
    // 调试用 sourcemap → 本地 `pnpm dev` 走 vite dev server 自带 inline sourcemap。
    sourcemap: false,
    minify: 'esbuild',
    target: 'es2022',
    chunkSizeWarningLimit: 1000,
  },
  server: {
    port: 5173,
    proxy: {
      '/api': {
        target: 'http://localhost:9900',
        changeOrigin: true,
      },
    },
  },
});
