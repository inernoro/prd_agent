import { readFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import compression from 'compression';
import serve from 'serve-handler';

// 与 serve -s dist 使用相同的静态文件处理、缓存配置、压缩和单页回退。
// serve 命令行没有暴露 HTTP 空闲超时。首屏后停留约 6 秒再打开网页或
// 文档时，转发器可能恰好复用正在关闭的连接，导致多个资源同时 502。
export function createAdminServer(directory = 'dist') {
  const root = resolve(directory);
  const config = JSON.parse(readFileSync(resolve(root, 'serve.json'), 'utf8'));
  const options = {
    ...config,
    public: root,
    etag: true,
    rewrites: [{ source: '**', destination: '/index.html' }, ...(config.rewrites ?? [])],
  };
  const compress = promisify(compression());
  return createServer({ keepAliveTimeout: 65_000, headersTimeout: 70_000 }, async (req, res) => {
    const start = Date.now();
    const label = `${req.method} ${req.url.split('?')[0]}`;
    console.info('HTTP', label);
    res.once('finish', () => console.info('HTTP', label, res.statusCode, Date.now() - start, 'ms'));
    try {
      await compress(req, res);
      await serve(req, res, options);
    } catch (error) {
      console.error('HTTP', label, error.code ?? 'STATIC_RESPONSE_FAILED');
      if (res.headersSent) res.destroy();
      else res.writeHead(500).end();
    }
  });
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const port = Number(process.argv[2] ?? 8080);
  createAdminServer().listen(port, () => console.info('Serving MAP on', port));
}
