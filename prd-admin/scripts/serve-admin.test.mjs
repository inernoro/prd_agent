import { once } from 'node:events';
import { copyFile, mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { Agent, get } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { gunzipSync } from 'node:zlib';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createAdminServer } from './serve-admin.mjs';

describe('预览静态服务', () => {
  const code = '/* MAP */\n'.repeat(300);
  const agent = new Agent({ keepAlive: true, maxSockets: 1 });
  let root;
  let server;

  beforeAll(async () => {
    root = await mkdtemp(join(tmpdir(), 'map-static-'));
    await mkdir(join(root, 'assets'));
    await copyFile(new URL('../public/serve.json', import.meta.url), join(root, 'serve.json'));
    await writeFile(join(root, 'index.html'), '<main>MAP</main>');
    await writeFile(join(root, 'assets', 'page.js'), code);
    await writeFile(join(root, 'manifest.webmanifest'), '{}');
    server = createAdminServer(root);
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
  });

  afterAll(async () => {
    agent.destroy();
    if (server?.listening) await new Promise((done) => server.close(done));
    if (root) await rm(root, { recursive: true, force: true });
  });

  function read(path, headers = {}) {
    return new Promise((done, reject) => {
      const req = get({ hostname: '127.0.0.1', port: server.address().port, agent, path, headers }, (res) => {
        const chunks = [];
        res.on('data', (part) => chunks.push(part));
        res.once('error', reject);
        res.once('end', () => done({
          status: res.statusCode, headers: res.headers, body: Buffer.concat(chunks), reused: req.reusedSocket,
        }));
      });
      req.once('error', reject);
    });
  }

  it('首页停留后继续访问静态文件，连接可复用且不在第 6 秒到期', async () => {
    const page = await read('/');
    expect(page.headers['keep-alive']).toContain('timeout=65');
    expect(server.headersTimeout).toBeGreaterThan(server.keepAliveTimeout);
    const script = await read('/assets/page.js');
    expect(script.reused).toBe(true);
    expect(script.body.toString()).toBe(code);
  });

  it('刷新深层路由仍能进入应用，索引与资源都需要重新验证', async () => {
    for (const path of ['/web-pages', '/document-store/record']) {
      const page = await read(path);
      expect(page.body.toString()).toBe('<main>MAP</main>');
      expect(page.headers['cache-control']).toContain('must-revalidate');
    }
    expect((await read('/manifest.webmanifest')).headers['content-type']).toContain('application/manifest+json');
  });

  it('保留脚本压缩、缓存协商和分段读取', async () => {
    const url = '/assets/page.js';
    const zip = await read(url, { 'accept-encoding': 'gzip' });
    expect(zip.headers['content-encoding']).toBe('gzip');
    expect(gunzipSync(zip.body).toString()).toBe(code);
    expect(zip.headers['cache-control']).toContain('must-revalidate');
    expect((await read(url, { 'if-none-match': zip.headers.etag })).status).toBe(304);
    const range = await read(url, { range: 'bytes=1-20' });
    expect(range.status).toBe(206);
    expect(range.body.toString()).toBe(code.slice(1, 21));
  });
});
