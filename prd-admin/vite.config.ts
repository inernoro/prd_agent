import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';
import tailwindcss from '@tailwindcss/vite';
import path from 'path';
import { execSync } from 'child_process';

function getBuildId(): string {
  const raw = process.env.VITE_BUILD_ID || process.env.GITHUB_SHA || (() => {
    try {
      return execSync('git rev-parse --short HEAD', { encoding: 'utf-8', stdio: ['ignore', 'pipe', 'ignore'] }).trim();
    } catch {
      return 'local';
    }
  })();
  return raw.toLowerCase().replace(/[^a-z0-9-]/g, '-').replace(/-+/g, '-').replace(/^-|-$/g, '') || 'local';
}

const buildId = getBuildId();
/** CDS static 部署会注入 VITE_BUILD_ID；此时启用更低内存的 build 配置 */
const isCdsBuild = Boolean(process.env.VITE_BUILD_ID);

// Only this build's actual lazy route can supply a hint. If Rollup inlines
// the route or the layout changes, leave discovery to the original import.
export function previewLoginModule(html: string, files: ReadonlyArray<{
  type: string; fileName: string; isDynamicEntry?: boolean; facadeModuleId?: string | null;
}>) {
  const chunks = files.filter(file => file.type === 'chunk' && file.isDynamicEntry &&
    file.facadeModuleId?.replace(/\\/g, '/').endsWith('/src/pages/LoginPage.tsx') &&
    /^assets\/LoginPage-[\w-]+\.js$/.test(file.fileName));
  return html.replace('__MAP_PREVIEW_LOGIN_MODULE__', chunks.length === 1 ? '/' + chunks[0].fileName : '');
}

export default defineConfig({
  plugins: [tailwindcss(), react(), {
    name: 'map-preview-login-module',
    apply: 'build',
    transformIndexHtml: {
      order: 'post',
      handler: (html, ctx) => previewLoginModule(html, Object.values(ctx.bundle ?? {})),
    },
  }],
  // 默认 Vite 只暴露 VITE_ 前缀；这里额外暴露 TENCENT_ 前缀，便于前端拼接 COS 公网资源地址（如头像）
  envPrefix: ['VITE_', 'TENCENT_'],
  server: {
    // 需要自定义时：PORT=xxxx pnpm dev
    // 默认 8000（与后端 5000 端口区分开，便于联调）
    port: Number.parseInt(process.env.PORT || '', 10) || 8000,
    strictPort: false,
    // Allow all hosts — the dev server runs behind nginx reverse-proxy whose Host header
    // won't match the container hostname. Security is enforced at the nginx layer.
    allowedHosts: true,
    // 本地联调：通过同源 /api 反代到后端，彻底避免 CORS/OPTIONS 预检 403
    proxy: {
      '/api': {
        target: 'http://localhost:5001',
        changeOrigin: true,
        // VLM 图片分析等长时间请求需要足够的超时时间（默认太短会导致代理层提前断开）
        timeout: 180_000,
        // 禁用代理缓冲，确保 SSE 流式响应能立即传递到浏览器
        configure: (proxy, _options) => {
          proxy.on('proxyReq', (proxyReq, req, _res) => {
            // 如果是 SSE 请求，禁用缓冲
            if (req.headers.accept?.includes('text/event-stream')) {
              proxyReq.setHeader('X-Accel-Buffering', 'no');
            }
          });
          proxy.on('proxyRes', (proxyRes, _req, _res) => {
            // 如果是 SSE 响应，禁用缓冲
            if (proxyRes.headers['content-type']?.includes('text/event-stream')) {
              proxyRes.headers['x-accel-buffering'] = 'no';
              proxyRes.headers['cache-control'] = 'no-cache';
            }
          });
        },
      },
      // LocalAssetStorage 返回同源相对地址；直接 pnpm dev 时也必须与 Docker
      // Nginx 一样转发到 API，否则头像、录音和自定义键资产会落入 Vite 的 SPA fallback。
      '/local-assets': {
        target: 'http://localhost:5001',
        changeOrigin: true,
      },
    },
  },
  resolve: {
    alias: {
      '@': path.resolve(__dirname, './src'),
    },
  },
  build: {
    // CDS static 部署在共享主机上 vite build 易 OOM（exitCode=137）。
    // isCdsBuild：关 minify + 限并行 + 关体积报告，优先保活过构建。
    //
    // 2026-06-22 实测：把 maxParallelFileOps 从 1 放宽到 4 对构建时间无改善
    // （同容器顺序 A/B：1→353s，4→369s，反而略慢）——本应用 vite build 的瓶颈
    // 在 transform/bundle 的 CPU 阶段，不是文件 I/O 并行度。故保留 1（防 OOM
    // 的保守值），构建期的真实优化交给「全局构建并发闸」消除互相饿 CPU。
    sourcemap: false,
    minify: isCdsBuild ? false : 'esbuild',
    cssMinify: isCdsBuild ? false : 'esbuild',
    reportCompressedSize: !isCdsBuild,
    target: 'es2022',
    chunkSizeWarningLimit: 2000,
    rollupOptions: {
      maxParallelFileOps: isCdsBuild ? 1 : undefined,
      output: {
        entryFileNames: `assets/[name]-[hash]-${buildId}.js`,
        chunkFileNames: `assets/[name]-[hash]-${buildId}.js`,
        assetFileNames: `assets/[name]-[hash]-${buildId}[extname]`,
      },
    },
  },
});
