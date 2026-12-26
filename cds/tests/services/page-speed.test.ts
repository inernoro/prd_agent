import { afterEach, describe, expect, it, vi } from 'vitest';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import vm from 'node:vm';
import type { AddressInfo } from 'node:net';
import { ProxyHandler } from '../../src/forwarder/proxy-handler.js';
import { ProxyService } from '../../src/services/proxy.js';
import { SpeedRecorder } from '../../src/services/speed-recorder.js';
import { MemorySpeedStore } from '../../src/services/speed-store.js';
import { StateService } from '../../src/services/state.js';
import { buildWidgetScript } from '../../src/widget-script.js';
import { parsePageReport } from '../../src/shared/speed.js';

const closing: (() => unknown)[] = [];
afterEach(async () => { for (const c of closing.splice(0)) await c(); });
const REPORT = { path: '/orders/12?token=x', ms: 1200, ttfb: 90, kb: 800, reqs: 20 };

function recorder() {
  const store = new MemorySpeedStore();
  const speed = new SpeedRecorder(store);
  closing.push(() => speed.close());
  return { log: { record: vi.fn(), speed }, saved: async () => { await speed.flush(); return [...store.docs.values()].filter(d => d.g === 'd').map(d => [d.b, d.k, d.n]); } };
}
async function listen(handle: http.RequestListener) {
  const server = http.createServer(handle);
  await new Promise<void>(r => server.listen(0, '127.0.0.1', r));
  closing.push(() => { server.closeAllConnections(); server.close(); });
  const { port } = server.address() as AddressInfo;
  return (body: string, headers: Record<string, string> = {}, method = 'POST') => new Promise<number>((resolve, reject) => {
    const req = http.request({ port, host: '127.0.0.1', path: '/_cds/speed', method, headers }, res => { res.resume(); res.on('end', () => resolve(res.statusCode!)); });
    req.on('error', reject); req.end(body);
  });
}

describe('页面打开耗时', () => {
  it('独立转发进程：记到这条路由的分支，坏数据、跨站和超长的都不记', async () => {
    const r = recorder();
    const proxy = new ProxyHandler({ masterPassthroughHost: '127.0.0.1', masterPassthroughPort: 1, httpLogStore: r.log } as never);
    closing.push(() => proxy.destroy());
    const send = await listen((req, res) => { void proxy.handle(req, res, { _id: 'r', host: 'a.example', branchId: 'branch-a', upstreamPort: 1, weight: 100 }); });
    expect(await send(JSON.stringify(REPORT))).toBe(204);
    expect(await send('{oops')).toBe(204);
    expect(await send(JSON.stringify({ ...REPORT, pad: 'x'.repeat(3000) }))).toBe(204);
    expect(await send(JSON.stringify(REPORT), { 'sec-fetch-site': 'cross-site' })).toBe(405);
    expect(await send('', {}, 'GET')).toBe(405);
    expect(await r.saved()).toEqual([['branch-a', 'PAGE /orders/:id', 1]]);
  });

  it('主进程直接转发：按预览域名认出分支', async () => {
    const r = recorder();
    const state = new StateService(path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'cds-speed-')), 'state.json'));
    state.load();
    state.addBranch({ id: 'demo-main', projectId: 'default', branch: 'main', worktreePath: '/tmp/x', services: {}, status: 'running', createdAt: new Date().toISOString() } as never);
    const proxy = new ProxyService(state, { rootDomains: ['preview.test'] } as never);
    proxy.setHttpLogStore(r.log as never);
    const send = await listen((req, res) => proxy.handleRequest(req, res));
    expect(await send(JSON.stringify(REPORT), { host: 'demo-main.preview.test' })).toBe(204);
    expect(await send(JSON.stringify(REPORT), { host: 'unknown.preview.test' })).toBe(204);
    expect(await r.saved()).toEqual([['demo-main', 'PAGE /orders/:id', 1]]);
  });

  it('浏览器端：8 秒后按最大内容出现的时间报一次，不带查询串，后退返回不报', () => {
    const script = buildWidgetScript('b', 'main');
    const start = script.indexOf('(function(){', script.indexOf('页面打开耗时'));
    const source = script.slice(start, script.indexOf('})();', start) + 5);
    const run = (type: string) => {
      const sent: string[] = [], timers: (() => void)[] = [], on: Record<string, () => void> = {};
      const document = { visibilityState: 'visible', addEventListener: (n: string, f: () => void) => { on[n] = f; } };
      vm.runInNewContext(source, {
        location: { pathname: '/orders/12', search: '?token=x' }, document, setTimeout: (f: () => void) => timers.push(f),
        navigator: { sendBeacon: (url: string, body: string) => { sent.push(url, body); return true; } },
        performance: { getEntriesByType: (t: string) => t === 'navigation' ? [{ type, transferSize: 2048, responseStart: 90.4, domContentLoadedEventEnd: 500 }]
          : [{ startTime: 100, transferSize: 1024 }, { startTime: 5000, transferSize: 9e6 }] },
        PerformanceObserver: class { constructor(private f: (l: unknown) => void) {} observe() { this.f({ getEntries: () => [{ startTime: 400 }, { startTime: 1200.6 }] }); } },
      });
      timers.forEach(f => f()); document.visibilityState = 'hidden'; on.visibilitychange?.();
      return sent;
    };
    const [url, body, ...more] = run('navigate');
    expect([url, more]).toEqual(['/_cds/speed', []]);
    expect(JSON.parse(body)).toEqual({ path: '/orders/12', ms: 1201, ttfb: 90, kb: 3, reqs: 2 });
    expect(parsePageReport(JSON.parse(body))?.key).toBe('PAGE /orders/:id');
    expect(run('back_forward')).toEqual([]);
  });
});
