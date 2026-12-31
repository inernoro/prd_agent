import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { createServer } from 'vite';

test('resolveRouteBadgeClass 语义色严格分离 & formatRelativeTimeZh 时间格式化', async () => {
  const server = await createServer({
    root: fileURLToPath(new URL('../', import.meta.url)),
    server: { middlewareMode: true },
    appType: 'custom',
    logLevel: 'silent',
    optimizeDeps: { noDiscovery: true, include: [] },
    plugins: [{
      name: 'lifecycle-api-stub',
      enforce: 'pre',
      load(id) {
        if (id.endsWith('/src/lib/api.ts')) {
          return 'export const API_BASE="/gw"; export const SESSION_EXPIRED_MESSAGE="expired"; export function getToken(){return null;} export function applyRenewedToken(){} export function expireSession(){}';
        }
      },
    }],
  });
  try {
    const { resolveRouteBadgeClass, formatRelativeTimeZh } = await server.ssrLoadModule('/src/lib/lifecycleApi.ts');
    assert.equal(resolveRouteBadgeClass('live'), 'a3-tag is-ok');
    assert.equal(resolveRouteBadgeClass('standby'), 'a3-tag is-acc');
    assert.equal(resolveRouteBadgeClass('disabled'), 'a3-tag is-muted');
    assert.equal(resolveRouteBadgeClass('down'), 'a3-tag is-err');
    assert.equal(resolveRouteBadgeClass('blocked'), 'a3-tag is-err');
    assert.equal(resolveRouteBadgeClass('standby', true), 'a3-tag is-warn');
    assert.notEqual(resolveRouteBadgeClass('live'), resolveRouteBadgeClass('disabled'));
    assert.notEqual(resolveRouteBadgeClass('standby'), resolveRouteBadgeClass('disabled'));

    assert.equal(formatRelativeTimeZh(null), '尚未巡检');
    assert.equal(formatRelativeTimeZh('invalid'), '尚未巡检');
    assert.equal(formatRelativeTimeZh(new Date(Date.now() - 10_000).toISOString()), '刚刚');
    assert.equal(formatRelativeTimeZh(new Date(Date.now() - 5 * 60_000).toISOString()), '5 分钟前');
    assert.equal(formatRelativeTimeZh(new Date(Date.now() - 3 * 3600_000).toISOString()), '3 小时前');
    assert.equal(formatRelativeTimeZh(new Date(Date.now() - 2 * 86400_000).toISOString()), '2 天前');
  } finally {
    await server.close();
  }
});

test('SmartDeleteDialog 与 lifecycleApi 路径契约：不得双拼 /gw 前缀，包含 Sheet 断点与弱灰徽章', async () => {
  const apiSrc = await readFile(new URL('../src/lib/lifecycleApi.ts', import.meta.url), 'utf8');
  assert.doesNotMatch(apiSrc, /lifecycleRequest<[^>]*>\(\s*['"`]\/gw\//);
  assert.match(apiSrc, /\/lifecycle\/delete-preview/);
  assert.match(apiSrc, /\/lifecycle\/unbind-and-delete/);
  assert.match(apiSrc, /\/lifecycle\/cleanup-disabled\/preview/);
  assert.match(apiSrc, /\/lifecycle\/cleanup-disabled/);
  assert.match(apiSrc, /\/logical-models\/pinned-sync\/preview/);
  assert.match(apiSrc, /\/logical-models\/pinned-sync\/apply/);

  const cssSrc = await readFile(new URL('../src/components/a3/SmartDeleteDialog.css', import.meta.url), 'utf8');
  assert.match(cssSrc, /\.a3-tag\.is-muted/);
  assert.match(cssSrc, /@media\s*\(max-width:\s*767px\)/);
  assert.match(cssSrc, /border-radius:\s*16px 16px 0 0/);
  assert.match(cssSrc, /min-height:\s*44px/);
});
