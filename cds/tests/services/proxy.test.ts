import { PROBE_MARKER_HEADER } from '../../src/services/probe-marker.js';
import { PreviewCanaryService, branchProbeTarget } from '../../src/services/preview-canary.js';
import { buildPreviewUrlForProject } from '../../src/services/comment-template.js';
import { describe, it, expect, beforeEach } from 'vitest';
import { ProxyService, resolveBranchUpstream } from '../../src/services/proxy.js';
import { StateService } from '../../src/services/state.js';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import http from 'node:http';
import { runInNewContext } from 'node:vm';
import { computePreviewSlug } from '../../src/services/preview-slug.js';

describe('ProxyService', () => {
  let stateFile: string;
  let stateService: StateService;
  let proxy: ProxyService;

  beforeEach(() => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cds-proxy-'));
    stateFile = path.join(tmpDir, 'state.json');
    stateService = new StateService(stateFile);
    stateService.load();
    proxy = new ProxyService(stateService);
  });

  function makeReq(headers: Record<string, string> = {}, url = '/'): http.IncomingMessage {
    return { headers, url } as unknown as http.IncomingMessage;
  }

  it.each([
    ['empty', '/', false], ['script', '/', false], ['style', '/', false],
    ['document', '/', true], ['iframe', '/', true],
    ['iframe', '/api/hosted-site-preview-files/owned/index.html', false],
    ['document', '/api/offline-export.html', false],
    ['', '/api/hosted-site-preview-files/owned/index.html', false],
  ] as const)('真实 HTTP 主代理按导航目的 %s 和路径 %s 决定是否注入挂件', async (destination, requestPath, inject) => {
    const original = '<html><body><h1>Owned HTML</h1></body></html>';
    let forwardedHost: string | string[] | undefined;
    const upstream = http.createServer((req, res) => {
      forwardedHost = req.headers['x-cds-forwarded-host'];
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
      res.end(original);
    });
    await new Promise<void>(resolve => upstream.listen(0, '127.0.0.1', resolve));
    const port = (upstream.address() as { port: number }).port;
    const server = http.createServer((req, res) => {
      if (req.url?.startsWith('/_cds/assets/')) return proxy.handleRequest(req, res);
      (proxy as any).proxyRequest(req, res, `http://127.0.0.1:${port}`, { branchId: 'owned', branchName: 'owned' });
    });
    try {
      await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
      const address = server.address() as { port: number };
      const response = await fetch(`http://127.0.0.1:${address.port}${requestPath}`, {
        headers: { 'sec-fetch-dest': destination, 'x-cds-forwarded-host': 'client.example.test' },
      });
      expect(response.status).toBe(200);
      expect(forwardedHost).toBe(`127.0.0.1:${address.port}`);
      const body = await response.text();
      if (inject) {
        const src = body.match(/data-cds-widget[^>]+src="([^"]+)"/)?.[1];
        expect(src).toBeDefined();
        const asset = await fetch(`http://127.0.0.1:${address.port}${src}`);
        expect(asset.status).toBe(200);
        expect(asset.headers.get('cache-control')).toContain('immutable');
        expect(await asset.text()).toContain('document.currentScript.dataset.branchId');
      } else expect(body).toBe(original);
    } finally {
      server.closeAllConnections(); upstream.closeAllConnections();
      await Promise.all([new Promise<void>(resolve => server.close(() => resolve())),
        new Promise<void>(resolve => upstream.close(() => resolve()))]);
    }
  });

  describe('resolveBranch', () => {
    it('should resolve from X-Branch header', () => {
      const req = makeReq({ 'x-branch': 'feature/new-ui' });
      expect(proxy.resolveBranch(req)).toBe('feature/new-ui');
    });

    it('should resolve from domain routing rule', () => {
      stateService.addRoutingRule({
        id: 'r1', name: 'Feature', type: 'domain',
        match: '{{feature_*}}.dev.example.com',
        branch: '$1', priority: 0, enabled: true,
      });

      const req = makeReq({ host: 'feature-auth.dev.example.com' });
      expect(proxy.resolveBranch(req)).toBe('feature-auth');
    });

    it('should fall back to default branch', () => {
      stateService.setDefaultBranch('main');
      const req = makeReq({ host: 'anything.com' });
      expect(proxy.resolveBranch(req)).toBe('main');
    });

    it('should resolve from cds_branch cookie', () => {
      const req = makeReq({ cookie: 'cds_branch=claude%2Ffix-worktree-creation-rG5DU' });
      expect(proxy.resolveBranch(req)).toBe('claude/fix-worktree-creation-rG5DU');
    });

    it('should prefer X-Branch header over cookie', () => {
      const req = makeReq({
        'x-branch': 'feature/alpha',
        cookie: 'cds_branch=feature%2Fbeta',
      });
      expect(proxy.resolveBranch(req)).toBe('feature/alpha');
    });

    it('should return null when no rules match and no default', () => {
      const req = makeReq({ host: 'anything.com' });
      expect(proxy.resolveBranch(req)).toBeNull();
    });

    it('should skip disabled rules', () => {
      stateService.addRoutingRule({
        id: 'r1', name: 'Disabled', type: 'domain',
        match: '{{*}}.dev.example.com', branch: '$1',
        priority: 0, enabled: false,
      });
      const req = makeReq({ host: 'test.dev.example.com' });
      expect(proxy.resolveBranch(req)).toBeNull();
    });
  });

  describe('patternToRegex', () => {
    it('should convert simple wildcard pattern', () => {
      const regex = proxy.patternToRegex('{{feature_*}}.dev.example.com');
      expect('feature-auth.dev.example.com').toMatch(new RegExp(regex, 'i'));
      expect('somethingelse.dev.example.com').not.toMatch(new RegExp(regex, 'i'));
    });

    it('should convert pattern with multiple wildcards', () => {
      const regex = proxy.patternToRegex('{{*}}-{{*}}.test.com');
      expect('abc-def.test.com').toMatch(new RegExp(regex, 'i'));
    });

    it('should handle exact match (no wildcards)', () => {
      const regex = proxy.patternToRegex('staging.example.com');
      expect('staging.example.com').toMatch(new RegExp(regex, 'i'));
      expect('other.example.com').not.toMatch(new RegExp(regex, 'i'));
    });
  });

  describe('handleRequest — /_switch/', () => {
    function makeRes(): { res: http.ServerResponse; written: { statusCode: number; headers: Record<string, string>; body: string } } {
      const written = { statusCode: 0, headers: {} as Record<string, string>, body: '' };
      const res = {
        writeHead(code: number, headers: Record<string, string>) { written.statusCode = code; written.headers = headers; },
        end(body?: string) { written.body = body || ''; },
      } as unknown as http.ServerResponse;
      return { res, written };
    }

    it('should set cds_branch cookie and redirect on /_switch/<branch>', () => {
      const req = makeReq({}, '/_switch/claude/fix-worktree-creation-rG5DU');
      const { res, written } = makeRes();
      proxy.handleRequest(req, res);
      expect(written.statusCode).toBe(302);
      expect(written.headers['Set-Cookie']).toContain('cds_branch=');
      expect(written.headers['Location']).toBe('/');
    });

    it('should clear cookie on /_clear_branch', () => {
      const req = makeReq({}, '/_clear_branch');
      const { res, written } = makeRes();
      proxy.handleRequest(req, res);
      expect(written.statusCode).toBe(302);
      expect(written.headers['Set-Cookie']).toContain('Max-Age=0');
    });
  });

  describe('handleRequest — /_cds internal context', () => {
    function makeRes(): { res: http.ServerResponse; written: { statusCode: number; headers: Record<string, string>; body: string } } {
      const written = { statusCode: 0, headers: {} as Record<string, string>, body: '' };
      const res = {
        writeHead(code: number, headers: Record<string, string>) { written.statusCode = code; written.headers = headers; },
        end(body?: string) { written.body = body || ''; },
      } as unknown as http.ServerResponse;
      return { res, written };
    }

    it('stamps source project and branch headers from preview host', () => {
      const now = new Date().toISOString();
      stateService.addProject({
        id: 'prd-agent',
        slug: 'prd-agent',
        name: 'PRD Agent',
        kind: 'git',
        createdAt: now,
        updatedAt: now,
      });
      stateService.addBranch({
        id: 'prd-agent-main',
        projectId: 'prd-agent',
        branch: 'main',
        worktreePath: '/tmp/prd-agent-main',
        services: {},
        status: 'running',
        createdAt: now,
      });
      stateService.save();
      proxy = new ProxyService(stateService, {
        repoRoot: '/tmp/repo',
        worktreeBase: '/tmp/worktrees',
        masterPort: 9900,
        workerPort: 5500,
        dockerNetwork: 'cds-network',
        portStart: 10001,
        sharedEnv: {},
        jwt: { secret: 'test-secret', issuer: 'cds' },
        rootDomains: ['miduo.org'],
      });

      let capturedHeaders: http.IncomingHttpHeaders = {};
      (proxy as any).proxyRequest = (req: http.IncomingMessage) => {
        capturedHeaders = req.headers;
      };

      const req = makeReq({ host: 'main-prd-agent.miduo.org' }, '/_cds/api/build-profiles');
      const { res } = makeRes();
      proxy.handleRequest(req, res);

      expect(capturedHeaders['x-cds-internal']).toBe('1');
      expect(capturedHeaders['x-cds-source-host']).toBe('main-prd-agent.miduo.org');
      expect(capturedHeaders['x-cds-source-project-id']).toBe('prd-agent');
      expect(capturedHeaders['x-cds-source-branch-id']).toBe('prd-agent-main');
      expect(req.url).toBe('/api/build-profiles');
    });
  });

  describe('handleRequest — starting state loading page', () => {
    function makeRes(): { res: http.ServerResponse; written: { statusCode: number; headers: Record<string, string>; body: string } } {
      const written = { statusCode: 0, headers: {} as Record<string, string>, body: '' };
      const res = {
        writeHead(code: number, headers: Record<string, string>) { written.statusCode = code; written.headers = headers; },
        end(body?: string) { written.body = body || ''; },
      } as unknown as http.ServerResponse;
      return { res, written };
    }

    function addBranch(
      id: string,
      status: 'running' | 'starting' | 'building' | 'idle' | 'error' | 'restarting' | 'stopping',
      services: Record<string, { profileId: string; status: string }> = {},
      branchName = id,
    ) {
      const svcState: Record<string, any> = {};
      for (const [k, v] of Object.entries(services)) {
        svcState[k] = { profileId: v.profileId, containerName: `cds-${id}-${k}`, hostPort: 9000, status: v.status };
      }
      stateService.addBranch({
        id, branch: branchName, worktreePath: `/tmp/${id}`,
        services: svcState, status, createdAt: new Date().toISOString(),
      });
      stateService.save();
    }

    it('真实主代理不为巡检续期、不向业务转发标记，伪装巡检的普通访问仍然续期', async () => {
      addBranch('demo', 'running', { api: { profileId: 'api', status: 'running' } });
      let touches = 0, visits = 0;
      proxy.setScheduler({ touch() { touches++; } } as never);
      proxy.setOnAccess(() => { visits++; });
      const flags: boolean[] = [];
      const upstream = http.createServer((req, res) => {
        flags.push(PROBE_MARKER_HEADER in req.headers);
        res.statusCode = 400;
        res.end('fixture');
      });
      const server = http.createServer((req, res) => proxy.handleRequest(req, res));
      try {
        await new Promise<void>(resolve => upstream.listen(0, '127.0.0.1', resolve));
        proxy.setResolveUpstream(() => `http://127.0.0.1:${(upstream.address() as { port: number }).port}`);
        await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
        const base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
        const built = buildPreviewUrlForProject('example.test', 'demo', { slug: 'site' });
        const service = new PreviewCanaryService({
          getTargets: () => [branchProbeTarget('example.test', built, 'demo')!],
          fetchImpl: (_target, init) => fetch(base, { ...init, headers: { ...init?.headers, 'x-branch': 'demo' } }),
        });
        expect((await service.runOnce())[0].status).toBe(400);
        expect([touches, visits]).toEqual([0, 0]);
        const normal = await fetch(base, { headers: { 'x-branch': 'demo', 'user-agent': 'CDS-Preview-Canary/1.0',
          'x-cds-poll': 'true', [PROBE_MARKER_HEADER]: '0'.repeat(48) } });
        await normal.text();
        expect([touches, visits]).toEqual([1, 1]);
        expect(flags).toEqual([false, false]);
      } finally {
        for (const instance of [server, upstream]) {
          instance.closeAllConnections();
          await new Promise<void>(resolve => instance.close(() => resolve()));
        }
      }
    });

    it('主控预览代理拦截接口文档及升级请求，不转发到运行中的分支', async () => {
      addBranch('demo', 'running', { api: { profileId: 'api', status: 'running' } });
      const arrivals: string[] = [];
      const upstream = http.createServer((req, res) => {
        arrivals.push(req.url!);
        res.end('fixture');
      });
      upstream.on('upgrade', (req, socket) => {
        arrivals.push(req.url!);
        socket.destroy();
      });
      const server = http.createServer((req, res) => proxy.handleRequest(req, res));
      server.on('upgrade', (req, socket, head) => proxy.handleUpgrade(req, socket, head));
      try {
        await new Promise<void>(resolve => upstream.listen(0, '127.0.0.1', resolve));
        proxy.setResolveUpstream(() => `http://127.0.0.1:${(upstream.address() as { port: number }).port}`);
        await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
        const base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
        const headers = { 'x-branch': 'demo' };
        for (const path of ['/swagger/index.html', '/api/swagger/v1/swagger.json', '/openapi.json']) {
          const response = await fetch(base + path, { headers, redirect: 'manual' });
          expect(response.status, path).toBe(404);
          expect(response.headers.get('cache-control')).toContain('no-store');
          expect(await response.text()).not.toMatch(/fixture|swagger|openapi/i);
        }
        const upgrade = await new Promise<http.IncomingMessage>((resolve, reject) => {
          http.get(base + '/swagger/index.html', {
            headers: { ...headers, connection: 'Upgrade', upgrade: 'websocket' },
          }, resolve).on('error', reject);
        });
        upgrade.resume();
        expect(upgrade.statusCode).toBe(404);
        expect(upgrade.headers['cache-control']).toContain('no-store');
        expect(arrivals).toEqual([]);
        const allowed = ['/health', '/api/data?next=/swagger'];
        for (const path of allowed) {
          const response = await fetch(base + path, { headers });
          expect(response.status).toBe(200);
          expect(await response.text()).toBe('fixture');
        }
        expect(arrivals).toEqual(allowed);
      } finally {
        await Promise.all([server, upstream].map(s => new Promise<void>(resolve => s.close(() => resolve()))));
      }
    });

    it('should serve loading page (HTTP 503 + Retry-After) when branch status is starting', () => {
      addBranch('my-branch', 'starting', {
        admin: { profileId: 'admin', status: 'starting' },
      });
      stateService.setDefaultBranch('my-branch');
      stateService.save();

      const req = makeReq({ host: 'localhost' });
      const { res, written } = makeRes();
      proxy.handleRequest(req, res);

      // 503 + Retry-After lets Cloudflare + browsers know this is transient;
      // the HTML body still renders in the browser. See
      // .claude/rules/cds-auto-deploy.md and proxy.serveStartingPage.
      expect(written.statusCode).toBe(503);
      expect(written.headers['Content-Type']).toContain('text/html');
      expect(written.headers['Retry-After']).toBe('2');
      expect(written.body).toContain('启动中');
      expect(written.body).toContain('magic-rings-bg');
      expect(written.body).toContain('id="magic-rings"');
      expect(written.body).toContain('data-role="progress-estimate"');
      expect(written.body).toContain('预计启动进度');
      expect(written.body).not.toContain('magic-rings-canvas');
      expect(written.body).not.toContain('rings-orbit');
      expect(written.body).not.toContain('class="panel"');
      expect(written.body).toContain('/_cds/waiting-status');
      expect(written.body).toContain('cds-black-hole');
      expect(written.body).not.toContain('setTimeout(function(){location.reload');
    });

    it('should expose waiting status as JSON so the loading page can poll without reloading', () => {
      proxy = new ProxyService(stateService, { previewDomain: 'preview.test' } as any);
      addBranch('my-branch', 'running', {
        api: { profileId: 'api', status: 'running' },
        admin: { profileId: 'admin', status: 'starting' },
      }, 'feature/my-branch');

      const req = makeReq({ host: 'my-branch.preview.test', accept: 'application/json' }, '/_cds/waiting-status?profile=admin');
      const { res, written } = makeRes();
      proxy.handleRequest(req, res);

      expect(written.statusCode).toBe(200);
      expect(written.headers['Content-Type']).toContain('application/json');
      const payload = JSON.parse(written.body) as {
        ready: boolean;
        status: string;
        branch: string;
        branchSlug: string;
        progress: { percent: number; confidence: string };
        waitingProfileId: string;
        services: Array<{ profileId: string; status: string }>;
      };
      expect(payload.ready).toBe(false);
      expect(payload.status).toBe('running');
      expect(payload.branch).toBe('feature/my-branch');
      expect(payload.branchSlug).toBe('my-branch');
      expect(payload.progress.percent).toBeGreaterThan(0);
      expect(payload.waitingProfileId).toBe('admin');
      expect(payload.services).toContainEqual({ profileId: 'admin', status: 'starting' });
    });

    it('等待首屏收起六个服务并保留真实明细和进度，移除重复状态与内部估算说明', () => {
      const services = Object.fromEntries(['api', 'admin', 'llmgw', 'serve', 'web', 'design'].map(profileId =>
        [profileId, { profileId, status: profileId === 'api' ? 'running' : 'starting' }]));
      addBranch('compact-wait', 'starting', services, 'feature/compact-wait');
      const { res, written } = makeRes();
      proxy.handleRequest(makeReq({ 'x-branch': 'compact-wait', accept: 'text/html' }), res);
      expect(written.statusCode).toBe(503);
      expect(written.body).toContain('<details class="service-details">');
      expect(written.body).not.toMatch(/<details[^>]*\bopen\b/);
      expect(written.body).toContain('1 / 6 个服务已就绪');
      expect(written.body.match(/class="svc" data-profile=/g)).toHaveLength(6);
      expect(written.body).toContain('role="progressbar"');
      expect(written.body).toContain('applyTiming({');
      expect(written.body).not.toContain('置信度');
      expect(written.body).not.toContain('分支状态 ·');
      expect(written.body).not.toContain('构建模式 ·');
      expect(written.body).not.toContain('CDS 小提示');
      expect(written.body).not.toContain('非单分支');
    });

    it.each(['restarting', 'building'])('真实轮询 renderer 在 %s 状态保留摘要语义与空服务占位', (status) => {
      addBranch('summary-poll', 'restarting', { api: { profileId: 'api', status: 'starting' } });
      const { res, written } = makeRes();
      proxy.handleRequest(makeReq({ 'x-branch': 'summary-poll', accept: 'text/html' }), res);
      const renderer = written.body.match(/  function renderServices[\s\S]+?(?=  \/\/ 百分比状态)/)![0];
      const root = { children: [] as any[], set innerHTML(_value: string) { this.children = []; }, appendChild(node: any) { this.children.push(node); } };
      const summary = { textContent: '' };
      const createElement = () => ({ className: '', textContent: '', style: { setProperty() {} }, setAttribute() {}, appendChild() {} });
      const context = {
        document: { querySelector: (selector: string) => selector.includes('service-summary') ? summary : root, createElement },
        colors: {}, serviceText: (svc: { profileId: string }) => svc.profileId,
        services: [{ profileId: 'api', status: 'starting' }], status,
      };
      runInNewContext(renderer + '\nrenderServices(services,status);', context);
      expect(summary.textContent).toBe(status === 'restarting' ? '1 个服务重启中' : '1 个服务准备中');
      expect(root.children).toHaveLength(1);
      context.services = [];
      runInNewContext(renderer + '\nrenderServices(services,status);', context);
      expect(summary.textContent).toBe('正在准备服务');
      expect(root.children).toHaveLength(1);
      expect(root.children[0].textContent).toBe('服务尚未创建');
    });

    it('keeps waiting progress aligned with elapsed and remaining time when ETA exists', () => {
      proxy = new ProxyService(stateService, { previewDomain: 'preview.test' } as any);
      addBranch('eta-branch', 'starting', {
        admin: { profileId: 'admin', status: 'starting' },
      }, 'feature/eta-branch');
      const branch = stateService.getBranch('eta-branch')!;
      branch.lastDeployStartedAt = new Date(Date.now() - 15_000).toISOString();
      stateService.recordDeployDuration('default', 'source', 81_000);
      stateService.save();

      const req = makeReq({ host: 'eta-branch.preview.test', accept: 'application/json' }, '/_cds/waiting-status?profile=admin');
      const { res, written } = makeRes();
      proxy.handleRequest(req, res);

      expect(written.statusCode).toBe(200);
      const payload = JSON.parse(written.body) as {
        progress: { percent: number; reason: string };
        timing: { elapsedMs: number; estimateMedianMs: number; remainingMs: number } | null;
      };
      expect(payload.timing).not.toBeNull();
      expect(payload.timing!.elapsedMs).toBeGreaterThanOrEqual(14_000);
      expect(payload.timing!.estimateMedianMs).toBe(81_000);
      expect(payload.timing!.remainingMs).toBeGreaterThan(60_000);
      expect(payload.progress.percent).toBeGreaterThan(15);
      expect(payload.progress.percent).toBeLessThan(25);
      expect(payload.progress.reason).toContain('历史耗时');

      const htmlReq = makeReq({ host: 'eta-branch.preview.test', accept: 'text/html' });
      const { res: htmlRes, written: htmlWritten } = makeRes();
      proxy.handleRequest(htmlReq, htmlRes);
      const match = htmlWritten.body.match(/data-role="progress-percent">([0-9.]+)%/);
      expect(match).not.toBeNull();
      const initialPercent = Number(match![1]);
      expect(initialPercent).toBeGreaterThan(15);
      expect(initialPercent).toBeLessThan(25);
    });

    it('does not use release build ETA for hot restart progress (uses restart bucket instead)', () => {
      // 2026-07-16「卡 86%」修复后语义：热重启不再返回 null timing（进度静止），
      // 而是走独立的 restart 样本桶——绝不复用 release 构建中位（420s 会把 15s
      // 的重启压成 3%），无 restart 样本时 medianMs=null + 时间曲线驱动进度。
      proxy = new ProxyService(stateService, { previewDomain: 'preview.test' } as any);
      addBranch('hot-restart', 'restarting', {
        api: { profileId: 'api', status: 'starting' },
        admin: { profileId: 'admin', status: 'starting' },
      }, 'feature/hot-restart');
      const branch = stateService.getBranch('hot-restart')!;
      branch.lastDeployStartedAt = new Date(Date.now() - 15_000).toISOString();
      stateService.recordDeployDuration('default', 'release', 420_000);
      stateService.save();

      const req = makeReq({ host: 'hot-restart.preview.test', accept: 'application/json' }, '/_cds/waiting-status?profile=admin');
      const { res, written } = makeRes();
      proxy.handleRequest(req, res);

      expect(written.statusCode).toBe(200);
      const payload = JSON.parse(written.body) as {
        progress: { percent: number; label: string; reason: string };
        timing: { estimateMedianMs: number | null; estimateSamples: number; elapsedMs: number } | null;
        buildMode: string | null;
      };
      // restart 桶无样本：medianMs 为 null（不编造、不借 release 的 420s），elapsed 真实
      expect(payload.timing).not.toBeNull();
      expect(payload.buildMode).toBe('restart');
      expect(payload.timing!.estimateMedianMs).toBeNull();
      expect(payload.timing!.estimateSamples).toBe(0);
      expect(payload.timing!.elapsedMs).toBeGreaterThanOrEqual(14_000);
      expect(payload.progress.label).toBe('热重启进度');
      expect(payload.progress.percent).toBeGreaterThan(50);
      expect(payload.progress.reason).toContain('重启时长估算');

      const htmlReq = makeReq({ host: 'hot-restart.preview.test', accept: 'text/html' });
      const { res: htmlRes, written: htmlWritten } = makeRes();
      proxy.handleRequest(htmlReq, htmlRes);
      const match = htmlWritten.body.match(/data-role="progress-percent">([0-9.]+)%/);
      expect(match).not.toBeNull();
      expect(Number(match![1])).toBeGreaterThan(50);
      expect(htmlWritten.body).toContain('cds-black-hole');
      expect(htmlWritten.body).toContain('href="data:image/png;base64,');
      expect(htmlWritten.body).toContain('cds-hole-load');
      expect(htmlWritten.body).not.toContain('cds-gem-story-facet');
      expect(htmlWritten.body).not.toContain('fill="#22d3ee"');
    });

    it('hot restart with restart history uses elapsed/median as the real progress source', () => {
      proxy = new ProxyService(stateService, { previewDomain: 'preview.test' } as any);
      addBranch('hot-restart-hist', 'restarting', {
        api: { profileId: 'api', status: 'starting' },
      }, 'feature/hot-restart-hist');
      const branch = stateService.getBranch('hot-restart-hist')!;
      branch.lastDeployStartedAt = new Date(Date.now() - 15_000).toISOString();
      // 近 3 次热重启中位 30s → 已过 15s,frac=0.5 → 连续映射 35+0.5*61 ≈ 66
      // (2026-07-22 起弃用 max(35, frac*100) 钳制:frac<0.35 时进度恒 35 完全静止)
      stateService.recordDeployDuration('default', 'restart', 30_000);
      stateService.recordDeployDuration('default', 'restart', 30_000);
      stateService.recordDeployDuration('default', 'restart', 30_000);
      stateService.save();

      const req = makeReq({ host: 'hot-restart-hist.preview.test', accept: 'application/json' }, '/_cds/waiting-status');
      const { res, written } = makeRes();
      proxy.handleRequest(req, res);

      expect(written.statusCode).toBe(200);
      const payload = JSON.parse(written.body) as {
        progress: { percent: number; label: string; reason: string };
        timing: { estimateMedianMs: number | null; estimateSamples: number } | null;
        modeLabel: string | null;
      };
      expect(payload.timing!.estimateMedianMs).toBe(30_000);
      expect(payload.timing!.estimateSamples).toBe(3);
      expect(payload.modeLabel).toBe('热重启');
      expect(payload.progress.label).toBe('热重启进度');
      expect(payload.progress.percent).toBeGreaterThanOrEqual(60);
      expect(payload.progress.percent).toBeLessThanOrEqual(72);
      expect(payload.progress.reason).toContain('热重启历史耗时');
    });

    it('serves the auto-refresh "preparing" page (not the manual-redeploy page) for an express branch waiting on the CI image', () => {
      // 极速版（CI 预构建）：push 后分支 status 仍是 idle，但 ciImageStatus='waiting' 表示
      // CDS 在等 GitHub Actions 构建镜像，完成后会自动部署。此窗口必须显示会自动刷新的
      // 「预览环境准备中 · 极速版正在拉取分支」等待页，绝不能落到「未运行 · 请手动重新部署」。
      proxy = new ProxyService(stateService, { previewDomain: 'preview.test' } as any);
      addBranch('ci-wait', 'idle', { api: { profileId: 'api', status: 'stopped' } }, 'claude/ci-wait');
      const branch = stateService.getBranch('ci-wait')!;
      branch.ciImageStatus = 'waiting';
      branch.ciTargetSha = 'abc1234';
      stateService.save();

      const req = makeReq({ host: 'ci-wait.preview.test', accept: 'text/html' });
      const { res, written } = makeRes();
      proxy.handleRequest(req, res);

      expect(written.statusCode).toBe(503);
      expect(written.headers['Content-Type']).toContain('text/html');
      expect(written.body).toContain('预览环境准备中');
      expect(written.body).toContain('极速版正在拉取分支');
      // 会自动刷新的等待页（含轮询脚本），不是静态「手动重新部署」诊断页
      expect(written.body).toContain('/_cds/waiting-status');
      expect(written.body).not.toContain('请回到 CDS 控制台确认日志后手动重新部署');
    });

    it('reports loading=true for an express branch waiting on the CI image (so the page does not self-reload to the diagnostic page)', () => {
      proxy = new ProxyService(stateService, { previewDomain: 'preview.test' } as any);
      addBranch('ci-wait2', 'idle', {}, 'claude/ci-wait2');
      const branch = stateService.getBranch('ci-wait2')!;
      branch.ciImageStatus = 'waiting';
      stateService.save();

      const req = makeReq({ host: 'ci-wait2.preview.test', accept: 'application/json' }, '/_cds/waiting-status');
      const { res, written } = makeRes();
      proxy.handleRequest(req, res);

      expect(written.statusCode).toBe(200);
      const payload = JSON.parse(written.body) as { ready: boolean; loading: boolean; status: string };
      expect(payload.ready).toBe(false);
      expect(payload.loading).toBe(true);
      expect(payload.status).toBe('idle');
    });

    it('shows a CI-failure diagnostic (not the generic not-running page) when the express CI image build failed', () => {
      proxy = new ProxyService(stateService, { previewDomain: 'preview.test' } as any);
      addBranch('ci-failed', 'idle', {}, 'claude/ci-failed');
      const branch = stateService.getBranch('ci-failed')!;
      branch.ciImageStatus = 'failed';
      branch.ciImageError = 'CI 构建未成功（failure）';
      stateService.save();

      const req = makeReq({ host: 'ci-failed.preview.test', accept: 'text/html' });
      const { res, written } = makeRes();
      proxy.handleRequest(req, res);

      expect(written.body).toContain('极速版镜像未就绪');
      expect(written.body).not.toContain('预览访问不会自动重新部署');
    });

    it('still shows the manual-redeploy page for a plain idle branch with no CI-image state', () => {
      // 回归守卫：非极速版的真实 idle（用户停止 / 调度冷却到诊断页）仍走「未运行 · 手动重新部署」，
      // 不被极速版改动误伤。
      proxy = new ProxyService(stateService, { previewDomain: 'preview.test' } as any);
      addBranch('plain-idle', 'idle', { api: { profileId: 'api', status: 'stopped' } }, 'claude/plain-idle');

      const req = makeReq({ host: 'plain-idle.preview.test', accept: 'text/html' });
      const { res, written } = makeRes();
      proxy.handleRequest(req, res);

      expect(written.body).toContain('分支当前未运行');
      expect(written.body).not.toContain('预览环境准备中');
    });

    it('uses lastDeployStartedAt (not stale completed logs) for elapsed time while rebuilding', () => {
      // 回归 PR #865 Codex P2「Use the active redeploy start time for waiting ETAs」：
      // 在途构建的 op-log 直到 finalize 才落库，期间 getLogs() 只剩上一轮已完成的部署。
      // 若以历史 op-log 兜底，已等待会算成几小时/几天并误判 overdue。新逻辑在 building
      // 态优先用分支上钉的 lastDeployStartedAt。
      proxy = new ProxyService(stateService, { previewDomain: 'preview.test' } as any);
      addBranch('rebuilt', 'building', {
        admin: { profileId: 'admin', status: 'building' },
      }, 'feature/rebuilt');
      const branch = stateService.getBranch('rebuilt')!;
      // 上一轮（一天前）已完成的部署日志 —— 陷阱来源
      const oneDayAgo = new Date(Date.now() - 24 * 60 * 60 * 1000).toISOString();
      stateService.appendLog('rebuilt', {
        type: 'build', startedAt: oneDayAgo, finishedAt: oneDayAgo, status: 'completed', events: [],
      });
      // 本轮 building 在 ~20s 前才开始
      branch.lastDeployStartedAt = new Date(Date.now() - 20_000).toISOString();
      stateService.save();

      const req = makeReq({ host: 'rebuilt.preview.test', accept: 'application/json' }, '/_cds/waiting-status?profile=admin');
      const { res, written } = makeRes();
      proxy.handleRequest(req, res);

      expect(written.statusCode).toBe(200);
      const payload = JSON.parse(written.body) as { timing: { elapsedMs: number; overdue: boolean } | null };
      expect(payload.timing).not.toBeNull();
      // 已等待应是 ~20s 量级，绝不能是一天（86_400_000ms）
      expect(payload.timing!.elapsedMs).toBeLessThan(5 * 60_000);
      expect(payload.timing!.elapsedMs).toBeGreaterThanOrEqual(0);
    });

    it('prefers lastDeployStartedAt over stale logs even when branch stays running (single-service redeploy)', () => {
      // 回归 PR #865 Bugbot「单服务部署 ETA 偏斜」：单服务重部署只把 svc.status 置
      // building、分支 status 仍是 running（interim 检测漏接）。stamped 不旧于最新
      // op-log 时必须优先它，否则一条一天前的完成日志会把已等待算成一天。
      proxy = new ProxyService(stateService, { previewDomain: 'preview.test' } as any);
      addBranch('one-svc', 'running', {
        admin: { profileId: 'admin', status: 'building' },
      }, 'feature/one-svc');
      const branch = stateService.getBranch('one-svc')!;
      const oneDayAgo = new Date(Date.now() - 24 * 60 * 60 * 1000).toISOString();
      stateService.appendLog('one-svc', {
        type: 'build', startedAt: oneDayAgo, finishedAt: oneDayAgo, status: 'completed', events: [],
      });
      branch.lastDeployStartedAt = new Date(Date.now() - 15_000).toISOString();
      stateService.save();

      const req = makeReq({ host: 'one-svc.preview.test', accept: 'application/json' }, '/_cds/waiting-status?profile=admin');
      const { res, written } = makeRes();
      proxy.handleRequest(req, res);

      const payload = JSON.parse(written.body) as { timing: { elapsedMs: number } | null };
      expect(payload.timing).not.toBeNull();
      expect(payload.timing!.elapsedMs).toBeLessThan(5 * 60_000);
    });

    it('should not return waiting-page HTML for module assets while branch is starting', () => {
      addBranch('my-branch', 'starting', {
        admin: { profileId: 'admin', status: 'starting' },
      });
      stateService.setDefaultBranch('my-branch');
      stateService.save();

      const req = makeReq({
        host: 'localhost',
        accept: '*/*',
        'sec-fetch-dest': 'script',
      }, '/node_modules/.vite/deps/react.js?v=123');
      const { res, written } = makeRes();
      proxy.handleRequest(req, res);

      expect(written.statusCode).toBe(503);
      expect(written.headers['Content-Type']).toContain('application/javascript');
      expect(written.body).toContain('CDS preview is not ready');
      expect(written.body).not.toContain('<!DOCTYPE html>');
      expect(written.body).not.toContain('CDS Waiting Room');
    });

    it('should not return waiting-page HTML for css module requests while target service is starting', () => {
      addBranch('my-branch', 'running', {
        api: { profileId: 'api', status: 'running' },
        admin: { profileId: 'admin', status: 'starting' },
      });
      stateService.addBuildProfile({
        id: 'api', name: 'API', dockerImage: 'dotnet:8', workDir: 'api',
        containerPort: 5000, pathPrefixes: ['/api/'],
      });
      stateService.addBuildProfile({
        id: 'admin', name: 'Admin', dockerImage: 'node:20', workDir: 'admin',
        containerPort: 5173,
      });
      stateService.setDefaultBranch('my-branch');
      stateService.save();
      proxy.setResolveUpstream(() => 'http://localhost:9000');

      const req = makeReq({
        host: 'localhost',
        accept: '*/*',
        'sec-fetch-dest': 'script',
      }, '/src/globals.css');
      const { res, written } = makeRes();
      proxy.handleRequest(req, res);

      expect(written.statusCode).toBe(503);
      expect(written.headers['Content-Type']).toContain('text/css');
      expect(written.body).toContain('CDS preview is not ready');
      expect(written.body).not.toContain('<!DOCTYPE html>');
    });

    it('should serve terminal error page without triggering auto-build or auto-refresh', () => {
      addBranch('my-branch', 'error', {
        api: { profileId: 'api', status: 'error' },
      });
      const branch = stateService.getBranch('my-branch');
      if (branch) branch.errorMessage = 'api: dotnet build failed';
      stateService.setDefaultBranch('my-branch');
      stateService.save();

      let autoBuildCalled = false;
      proxy.setOnAutoBuild(() => { autoBuildCalled = true; });

      const req = makeReq({ host: 'localhost', accept: 'text/html' }, '/');
      const { res, written } = makeRes();
      proxy.handleRequest(req, res);

      expect(autoBuildCalled).toBe(false);
      expect(written.statusCode).toBe(503);
      expect(written.body).toContain('分支部署出现异常');
      expect(written.body).toContain('api: dotnet build failed');
      expect(written.body).not.toContain('location.reload()');
    });

    it('should serve loading page when target service is starting but branch is running', () => {
      addBranch('my-branch', 'running', {
        api: { profileId: 'api', status: 'running' },
        admin: { profileId: 'admin', status: 'starting' },
      });
      stateService.addBuildProfile({
        id: 'api', name: 'API', dockerImage: 'dotnet:8', workDir: 'api',
        containerPort: 5000, pathPrefixes: ['/api/'],
      });
      stateService.addBuildProfile({
        id: 'admin', name: 'Admin', dockerImage: 'node:20', workDir: 'admin',
        containerPort: 5173,
      });
      stateService.setDefaultBranch('my-branch');
      stateService.save();

      // Must set resolveUpstream — proxy checks it before profile detection
      proxy.setResolveUpstream(() => 'http://localhost:9000');

      // Request to admin (non-API path) → should hit the starting admin service
      const req = makeReq({ host: 'localhost' }, '/dashboard');
      const { res, written } = makeRes();
      proxy.handleRequest(req, res);

      expect(written.statusCode).toBe(503);
      expect(written.headers['Content-Type']).toContain('text/html');
      expect(written.body).toContain('启动中');
      expect(written.body).toContain('admin');
    });

    it.each(['error', 'stopped'] as const)('主入口 %s 时 master 返回错误页，不回退到健康网关', (status) => {
      addBranch('my-branch', 'running', {
        'llmgw-web': { profileId: 'llmgw-web', status: 'running' },
        admin: { profileId: 'admin', status },
      });
      stateService.addBuildProfile({
        id: 'admin', name: 'Admin', dockerImage: 'node:20', workDir: 'admin',
        containerPort: 5173, pathPrefixes: ['/'],
      });
      stateService.setDefaultBranch('my-branch');
      proxy.setResolveUpstream((branchId, profileId) => resolveBranchUpstream(stateService.getBranch(branchId), profileId));

      const { res, written } = makeRes();
      proxy.handleRequest(makeReq({ host: 'localhost', accept: 'text/html' }, '/web-pages'), res);
      expect(written.statusCode).toBe(503);
      expect(written.body).toContain('预览入口不可达');
      expect(written.body).toContain('admin');
      expect(written.body).not.toContain('LLM Gateway');

      const branch = stateService.getBranch('my-branch');
      expect(resolveBranchUpstream(branch, 'admin')).toBeNull();
      expect(resolveBranchUpstream(branch, 'missing')).toBeNull();
      expect(resolveBranchUpstream(branch, 'llmgw-web')).toBe('http://127.0.0.1:9000');
      expect(resolveBranchUpstream(branch)).toBe('http://127.0.0.1:9000');
    });

    it('should serve loading page (not auto-build) when branch is already building', () => {
      // 'building' is a loading state — a build is already in progress, so
      // firing another onAutoBuild would race the running deploy. Loading
      // page auto-refreshes until the build flips status to 'running'.
      addBranch('my-branch', 'building', {});
      stateService.setDefaultBranch('my-branch');
      stateService.save();

      let autoBuildCalled = false;
      proxy.setOnAutoBuild(() => { autoBuildCalled = true; });

      const req = makeReq({ host: 'localhost' }, '/');
      const { res, written } = makeRes();
      proxy.handleRequest(req, res);

      expect(autoBuildCalled).toBe(false);
      expect(written.statusCode).toBe(503);
      expect(written.body).toContain('构建中');
    });

    it('should proxy to upstream when target service is running', () => {
      addBranch('my-branch', 'running', {
        admin: { profileId: 'admin', status: 'running' },
      });
      stateService.setDefaultBranch('my-branch');
      stateService.save();

      let resolvedUpstream = '';
      proxy.setResolveUpstream((_branchSlug, _profileId) => { resolvedUpstream = 'http://localhost:9000'; return resolvedUpstream; });

      // Use a mock req with pipe to avoid TypeError in proxyRequest
      const req = { headers: { host: 'localhost' }, url: '/', pipe: () => {} } as unknown as http.IncomingMessage;
      const { res } = makeRes();
      proxy.handleRequest(req, res);

      expect(resolvedUpstream).toBe('http://localhost:9000');
    });

    it('routes by a branch-local extra service pathPrefix (effective profiles, not just project) — Codex P2', () => {
      // A branch-local extra service `extra-api` with pathPrefixes ['/api/'], plus a project `web`
      // profile as the convention/default catch-all. /api/* must route to extra-api even though it is
      // NOT a project build profile — the proxy must consult effective profiles (project + extra).
      addBranch('extra-branch', 'running', {
        web: { profileId: 'web', status: 'running' },
        'extra-api': { profileId: 'extra-api', status: 'running' },
      });
      stateService.addBuildProfile({
        id: 'web', name: 'Web', dockerImage: 'node:20', workDir: 'web', containerPort: 5173, projectId: 'default',
      });
      // Branch-local only — deliberately NOT a project build profile.
      stateService.setBranchExtraProfiles('extra-branch', [{
        id: 'extra-api', name: 'extra-api', dockerImage: 'nginx:alpine', workDir: '',
        containerPort: 8080, projectId: 'default', pathPrefixes: ['/api/'],
      } as any]);
      stateService.setDefaultBranch('extra-branch');
      stateService.save();

      let routedProfileId = '';
      proxy.setResolveUpstream((_branchSlug, profileId) => { routedProfileId = String(profileId); return 'http://localhost:9000'; });

      const req = { headers: { host: 'localhost' }, url: '/api/orders', pipe: () => {} } as unknown as http.IncomingMessage;
      const { res } = makeRes();
      proxy.handleRequest(req, res);

      expect(routedProfileId).toBe('extra-api');
    });

    it('should not trigger auto-build for existing idle branches from a preview visit', () => {
      // Existing idle branches require an explicit redeploy action from the
      // control plane. A passive preview-page visit must not create a deploy
      // loop or hide the current terminal status.
      addBranch('my-branch', 'idle', {});
      stateService.setDefaultBranch('my-branch');
      stateService.save();

      let autoBuildCalled = false;
      proxy.setOnAutoBuild(() => { autoBuildCalled = true; });

      const req = makeReq({ host: 'localhost' }, '/');
      const { res } = makeRes();
      proxy.handleRequest(req, res);

      expect(autoBuildCalled).toBe(false);
    });

    it('should serve HTML "branch gone" fallback for unknown branch when no onAutoBuild is wired', () => {
      // Executor-only / misconfigured mode: no auto-build hook. Without this
      // fallback the user used to land on Chrome's raw "HTTP ERROR 400/503"
      // blank page. Now we return a 404 HTML that explains the situation.
      stateService.setDefaultBranch('missing-branch');
      stateService.save();
      // Deliberately DO NOT call setOnAutoBuild

      const req = makeReq({ host: 'localhost', accept: 'text/html,*/*' }, '/');
      const { res, written } = makeRes();
      proxy.handleRequest(req, res);

      expect(written.statusCode).toBe(404);
      expect(written.headers['Content-Type']).toContain('text/html');
      expect(written.body).toContain('启动失败');
      expect(written.body).toContain('missing-branch');
    });

    it('should still return JSON 404 for API clients (non-HTML Accept) when branch missing', () => {
      stateService.setDefaultBranch('missing-branch');
      stateService.save();

      const req = makeReq({ host: 'localhost', accept: 'application/json' }, '/api/x');
      const { res, written } = makeRes();
      proxy.handleRequest(req, res);

      expect(written.statusCode).toBe(404);
      expect(written.headers['Content-Type']).toContain('application/json');
      expect(written.body).toContain('not-found');
    });

    it('should serve HTML fallback when no routing rule matches and no default branch', () => {
      // No branches, no rules, no default. Browser request (Accept: text/html)
      // gets the friendly page instead of a 502 JSON.
      const req = makeReq({ host: 'stranger.example.com', accept: 'text/html' }, '/');
      const { res, written } = makeRes();
      proxy.handleRequest(req, res);

      expect(written.statusCode).toBe(404);
      expect(written.headers['Content-Type']).toContain('text/html');
      expect(written.body).toContain('启动失败');
    });
  });

  describe('preview subdomain — 三档解析（v3 优先 / v1 / v2 兼容）', () => {
    it.each(['main', 'codex/combo-gift-admin', 'feature/orders/v2', 'release/2026.10'])(
      '改项目 slug 后 master 对 %s 的新旧主入口和命名服务解析一致', (branch) => {
        stateService.addProject({ id: 'p1', slug: 'old-project', name: '示例', kind: 'git', createdAt: new Date().toISOString() } as any);
        stateService.addBranch({ id: 'persisted-branch-id', projectId: 'p1', branch, worktreePath: '/tmp/slug-compat',
          services: { web: { profileId: 'web', containerName: 'existing-container', hostPort: 9100, status: 'running' } },
          status: 'running', createdAt: new Date().toISOString() });
        stateService.addBuildProfile({ id: 'web', projectId: 'p1', name: 'web', subdomain: 'app' } as any);
        stateService.updateProject('p1', { slug: 'short-project' });
        for (const slug of ['old-project', 'short-project']) {
          const preview = computePreviewSlug(branch, slug);
          expect((proxy as any).resolveBranchEntry(preview)?.id).toBe('persisted-branch-id');
          expect((proxy as any).resolvePreviewServiceSubdomain(`${preview}-app`)).toMatchObject({
            entry: { id: 'persisted-branch-id', projectId: 'p1' }, profileId: 'web', previewSlug: preview,
          });
        }
      },
    );
    // 子域名 `<slug>.<root>` 拿到裸 slug 后，proxy 按
    // ① v3 前向匹配 → ② v1 裸 slug 直查 → ③ v2 `${projectSlug}-${slug}` 拼接
    // 的顺序解析。任何一档命中就返回，三档都 miss 才走 auto-build。
    function makeRes(): { res: http.ServerResponse; written: { statusCode: number; headers: Record<string, string>; body: string } } {
      const written = { statusCode: 0, headers: {} as Record<string, string>, body: '' };
      const res = {
        writeHead(code: number, headers: Record<string, string>) { written.statusCode = code; written.headers = headers; },
        end(body?: string) { written.body = body || ''; },
      } as unknown as http.ServerResponse;
      return { res, written };
    }

    it('① v3 前向匹配：tail-prefix-project 子域名命中正确 entry', () => {
      // 用户访问的是新格式 URL，例如
      // https://fix-refresh-error-handling-2xayx-claude-prd-agent.miduo.org/
      stateService.addProject({
        id: 'prd-agent', slug: 'prd-agent', name: 'PRD Agent', kind: 'git',
        legacyFlag: false, createdAt: new Date().toISOString(),
      } as any);
      stateService.addBranch({
        id: 'prd-agent-claude-fix-refresh-error-handling-2xayx',
        projectId: 'prd-agent',
        branch: 'claude/fix-refresh-error-handling-2Xayx',
        worktreePath: '/tmp/v3',
        services: { admin: { profileId: 'admin', containerName: 'cds-v3-admin', hostPort: 9100, status: 'running' } },
        status: 'running',
        createdAt: new Date().toISOString(),
      });
      const previewProxy = new ProxyService(stateService, {
        masterPort: 9900, workerPort: 5500,
        repoRoot: '/tmp', worktreeBase: '/tmp', portStart: 9000,
        previewDomain: 'preview.example.com',
        rootDomains: ['preview.example.com'],
      } as any);

      let upstreamCalledWith: { branchId: string } | null = null;
      previewProxy.setResolveUpstream((branchId) => {
        upstreamCalledWith = { branchId };
        return 'http://127.0.0.1:9100';
      });
      let autoBuildCalled = false;
      previewProxy.setOnAutoBuild(() => { autoBuildCalled = true; });

      const req = {
        headers: { host: 'fix-refresh-error-handling-2xayx-claude-prd-agent.preview.example.com' },
        url: '/',
        pipe: () => {},
      } as unknown as http.IncomingMessage;
      const { res } = makeRes();
      previewProxy.handleRequest(req, res);

      expect(autoBuildCalled).toBe(false);
      expect(upstreamCalledWith).not.toBeNull();
      // 命中的应该是 entry.id（不是 v3 slug 字面量）
      expect(upstreamCalledWith!.branchId).toBe('prd-agent-claude-fix-refresh-error-handling-2xayx');
    });

    it('①.1 v3 冲突：多个项目产出同一 preview slug 时优先运行中的分支', () => {
      const now = new Date().toISOString();
      stateService.addProject({
        id: 'shared-sidecar-pool-mp4anabh',
        slug: 'shared-sidecar-pool-mp4anabh',
        name: 'Shared Sidecar Pool',
        kind: 'git',
        githubRepoFullName: 'inernoro/prd_agent',
        createdAt: now,
      } as any);
      stateService.addProject({
        id: 'prd-agent',
        slug: 'prd-agent',
        name: 'PRD Agent',
        kind: 'git',
        githubRepoFullName: 'inernoro/prd_agent',
        createdAt: now,
      } as any);
      stateService.addBranch({
        id: 'shared-sidecar-pool-mp4anabh-main',
        projectId: 'shared-sidecar-pool-mp4anabh',
        branch: 'main',
        worktreePath: '/tmp/shared-main',
        services: { admin: { profileId: 'admin', containerName: 'cds-shared-admin', hostPort: 9001, status: 'stopped' } },
        status: 'idle',
        createdAt: now,
      });
      stateService.addBranch({
        id: 'prd-agent-main',
        projectId: 'prd-agent',
        branch: 'main',
        worktreePath: '/tmp/prd-main',
        services: { admin: { profileId: 'admin', containerName: 'cds-prd-admin', hostPort: 9002, status: 'running' } },
        status: 'running',
        createdAt: now,
        lastReadyAt: now,
      });
      const previewProxy = new ProxyService(stateService, {
        masterPort: 9900, workerPort: 5500,
        repoRoot: '/tmp', worktreeBase: '/tmp', portStart: 9000,
        previewDomain: 'preview.example.com',
        rootDomains: ['preview.example.com'],
      } as any);

      let upstreamCalledWith: { branchId: string } | null = null;
      previewProxy.setResolveUpstream((branchId) => {
        upstreamCalledWith = { branchId };
        return 'http://127.0.0.1:9002';
      });

      const req = {
        headers: { host: 'main-prd-agent.preview.example.com' },
        url: '/',
        pipe: () => {},
      } as unknown as http.IncomingMessage;
      const { res } = makeRes();
      previewProxy.handleRequest(req, res);

      expect(upstreamCalledWith).not.toBeNull();
      expect(upstreamCalledWith!.branchId).toBe('prd-agent-main');
    });

    it('③ v2 兼容：旧 `prd-agent-claude-fix-foo.miduo.org` 链接仍可解析', () => {
      // ceb2c01 ~ 本次改造之间外发的链接，proxy 必须继续解析
      stateService.addProject({
        id: 'prd-agent', slug: 'prd-agent', name: 'PRD Agent', kind: 'git',
        legacyFlag: false, createdAt: new Date().toISOString(),
      } as any);
      stateService.addBranch({
        id: 'prd-agent-claude-fix-foo',
        projectId: 'prd-agent',
        branch: 'claude/fix-foo',
        worktreePath: '/tmp/v2',
        services: { admin: { profileId: 'admin', containerName: 'cds-v2-admin', hostPort: 9000, status: 'running' } },
        status: 'running',
        createdAt: new Date().toISOString(),
      });
      const previewProxy = new ProxyService(stateService, {
        masterPort: 9900, workerPort: 5500,
        repoRoot: '/tmp', worktreeBase: '/tmp', portStart: 9000,
        previewDomain: 'preview.example.com',
        rootDomains: ['preview.example.com'],
      } as any);

      let upstreamCalledWith: { branchId: string } | null = null;
      previewProxy.setResolveUpstream((branchId) => {
        upstreamCalledWith = { branchId };
        return 'http://127.0.0.1:9000';
      });
      let autoBuildCalled = false;
      previewProxy.setOnAutoBuild(() => { autoBuildCalled = true; });

      // 旧 v2 URL：项目名做前缀
      const req = {
        headers: { host: 'prd-agent-claude-fix-foo.preview.example.com' },
        url: '/',
        pipe: () => {},
      } as unknown as http.IncomingMessage;
      const { res } = makeRes();
      previewProxy.handleRequest(req, res);

      expect(autoBuildCalled).toBe(false);
      expect(upstreamCalledWith!.branchId).toBe('prd-agent-claude-fix-foo');
    });

    it('should resolve a bare-slug subdomain to a project-scoped canonical entry', () => {
      // 模拟一个非 legacy 项目：分支 entry 存在 canonical id `prd-agent-claude-fix-foo`
      // 下，子域名只带裸 slug `claude-fix-foo`。
      stateService.addProject({
        id: 'prd-agent', slug: 'prd-agent', name: 'PRD Agent', kind: 'git',
        legacyFlag: false, createdAt: new Date().toISOString(),
      } as any);
      stateService.addBranch({
        id: 'prd-agent-claude-fix-foo',
        projectId: 'prd-agent',
        branch: 'claude/fix-foo',
        worktreePath: '/tmp/x',
        services: {
          admin: { profileId: 'admin', containerName: 'cds-x-admin', hostPort: 9000, status: 'running' },
        },
        status: 'running',
        createdAt: new Date().toISOString(),
      });
      // Configure preview routing for the test.
      // We do NOT use stateService config — the proxy reads its own
      // `config` constructor arg, so re-create with previewDomain set.
      const previewProxy = new ProxyService(stateService, {
        masterPort: 9900, workerPort: 5500,
        repoRoot: '/tmp', worktreeBase: '/tmp', portStart: 9000,
        previewDomain: 'preview.example.com',
        rootDomains: ['preview.example.com'],
      } as any);

      let upstreamCalledWith: { branchId: string; profileId: string | undefined } | null = null;
      previewProxy.setResolveUpstream((branchId, profileId) => {
        upstreamCalledWith = { branchId, profileId };
        return 'http://127.0.0.1:9000';
      });
      let autoBuildCalled = false;
      previewProxy.setOnAutoBuild(() => { autoBuildCalled = true; });

      const req = {
        headers: { host: 'claude-fix-foo.preview.example.com' },
        url: '/',
        pipe: () => {},
      } as unknown as http.IncomingMessage;
      const { res } = makeRes();
      previewProxy.handleRequest(req, res);

      // 关键断言：不应再触发 auto-build；resolveUpstream 应该用 canonical id 调用
      expect(autoBuildCalled).toBe(false);
      expect(upstreamCalledWith).not.toBeNull();
      expect(upstreamCalledWith!.branchId).toBe('prd-agent-claude-fix-foo');
    });

    it('should still fall through to auto-build when neither bare slug nor canonical id matches', () => {
      const previewProxy = new ProxyService(stateService, {
        masterPort: 9900, workerPort: 5500,
        repoRoot: '/tmp', worktreeBase: '/tmp', portStart: 9000,
        previewDomain: 'preview.example.com',
        rootDomains: ['preview.example.com'],
      } as any);
      let autoBuildCalled = false;
      previewProxy.setOnAutoBuild(() => { autoBuildCalled = true; });

      const req = {
        headers: { host: 'totally-new-branch.preview.example.com' },
        url: '/',
        pipe: () => {},
      } as unknown as http.IncomingMessage;
      const { res } = makeRes();
      previewProxy.handleRequest(req, res);

      expect(autoBuildCalled).toBe(true);
    });

    it('should prefer exact bare-slug match over a canonical-id suffix match', () => {
      // 两条 entry：`legacy-slug`（legacy project，id == slug）与
      // `other-proj-legacy-slug`（非 legacy）。子域名命中裸 entry 时
      // direct lookup 应该胜出，不被 canonical 兜底"抢走"。
      // 默认 project 在 StateService 初始化时已自动 seed（id=default,
      // legacyFlag=true），这里只补一个非 legacy 的 other-proj。
      stateService.addProject({
        id: 'other-proj', slug: 'other-proj', name: 'Other', kind: 'git',
        legacyFlag: false, createdAt: new Date().toISOString(),
      } as any);
      stateService.addBranch({
        id: 'legacy-slug',
        projectId: 'default',
        branch: 'legacy-slug',
        worktreePath: '/tmp/a',
        services: { admin: { profileId: 'admin', containerName: 'cds-a-admin', hostPort: 9001, status: 'running' } },
        status: 'running',
        createdAt: new Date().toISOString(),
      });
      stateService.addBranch({
        id: 'other-proj-legacy-slug',
        projectId: 'other-proj',
        branch: 'legacy-slug',
        worktreePath: '/tmp/b',
        services: { admin: { profileId: 'admin', containerName: 'cds-b-admin', hostPort: 9002, status: 'running' } },
        status: 'running',
        createdAt: new Date().toISOString(),
      });
      const previewProxy = new ProxyService(stateService, {
        masterPort: 9900, workerPort: 5500,
        repoRoot: '/tmp', worktreeBase: '/tmp', portStart: 9000,
        previewDomain: 'preview.example.com',
        rootDomains: ['preview.example.com'],
      } as any);

      let upstreamCalledWith: { branchId: string; profileId: string | undefined } | null = null;
      previewProxy.setResolveUpstream((branchId, profileId) => {
        upstreamCalledWith = { branchId, profileId };
        return 'http://127.0.0.1:9001';
      });

      const req = {
        headers: { host: 'legacy-slug.preview.example.com' },
        url: '/',
        pipe: () => {},
      } as unknown as http.IncomingMessage;
      const { res } = makeRes();
      previewProxy.handleRequest(req, res);

      expect(upstreamCalledWith).not.toBeNull();
      expect(upstreamCalledWith!.branchId).toBe('legacy-slug');
    });
  });

  describe('matchRule', () => {
    it('should match domain rule and extract capture group', () => {
      const result = proxy.matchRule(
        { id: 'r', name: 'r', type: 'domain', match: '{{agent_*}}.dev.com', branch: '$1', priority: 0, enabled: true },
        'agent-chat.dev.com', '/',
      );
      expect(result).toBe('agent-chat');
    });

    it('should match URL pattern rule', () => {
      const result = proxy.matchRule(
        { id: 'r', name: 'r', type: 'pattern', match: '/preview/{{*}}/', branch: '$1', priority: 0, enabled: true },
        'localhost', '/preview/feature-auth/',
      );
      expect(result).toBe('feature-auth');
    });

    it('should return null for non-matching rule', () => {
      const result = proxy.matchRule(
        { id: 'r', name: 'r', type: 'domain', match: '{{agent_*}}.dev.com', branch: '$1', priority: 0, enabled: true },
        'other.com', '/',
      );
      expect(result).toBeNull();
    });
  });

  describe('named subdomain — 状态门控（停止服务不被强制为上游）', () => {
    // resolvePreviewServiceSubdomain（master 命名子域兜底）必须与 forwarder 同口径：
    // 只有 hostPort>0 **且** 状态可路由（running/starting/building/restarting）的服务才命中命名 host；
    // 停止/错误但残留 hostPort 的服务不得被命名 host 强制为上游（否则产生 forwarder 本会省略的坏路由）。
    function makeRes() {
      const written = { statusCode: 0, headers: {} as Record<string, string>, body: '' };
      const res = {
        writeHead(code: number, headers: Record<string, string>) { written.statusCode = code; written.headers = headers; },
        end(body?: string) { written.body = body || ''; },
      } as unknown as http.ServerResponse;
      return { res, written };
    }

    function namedProxy(svcStatus: string) {
      stateService.addProject({
        id: 'prd-agent', slug: 'prd-agent', name: 'PRD Agent', kind: 'git',
        legacyFlag: false, createdAt: new Date().toISOString(),
      } as any);
      stateService.addBranch({
        id: 'prd-agent-main',
        projectId: 'prd-agent',
        branch: 'main',
        worktreePath: '/tmp/named-sub',
        // branch-local extra profile 声明命名子域 llmgw
        extraProfiles: [{ id: 'llmgw', name: 'llmgw', subdomain: 'llmgw' } as any],
        services: { llmgw: { profileId: 'llmgw', containerName: 'cds-x-llmgw', hostPort: 9200, status: svcStatus } },
        // 分支顶层状态跟随服务：running 才会进入上游解析路径，否则 routeToBranch 提前返回等待页。
        status: svcStatus === 'running' ? 'running' : 'idle',
        createdAt: new Date().toISOString(),
      } as any);
      const previewProxy = new ProxyService(stateService, {
        masterPort: 9900, workerPort: 5500,
        repoRoot: '/tmp', worktreeBase: '/tmp', portStart: 9000,
        previewDomain: 'preview.example.com',
        rootDomains: ['preview.example.com'],
      } as any);
      return previewProxy;
    }

    it.each([
      ['running', 'GET', '/branches?branch=prd-agent-main', true],
      ['running', 'GET', '/branches/stream?branch=prd-agent-main', true],
      ['running', 'GET', '/build-profiles?project=prd-agent', true],
      ['stopped', 'GET', '/branches?branch=prd-agent-main', false],
      ['running', 'POST', '/branches/prd-agent-main/deploy', false],
    ] as const)('命名服务重建来源头，%s %s %s', (status, method, endpoint, matched) => {
      const service = namedProxy(status);
      let headers: http.IncomingHttpHeaders = {};
      (service as any).proxyRequest = (req: http.IncomingMessage) => { headers = req.headers; };
      const host = 'main-prd-agent-llmgw.preview.example.com';
      const request = makeReq({ host, 'x-cds-source-host': 'unrelated', 'x-cds-source-project-id': 'other',
        'x-cds-source-branch-id': 'other' }, '/_cds/api' + endpoint);
      request.method = method;
      service.handleRequest(request, makeRes().res);
      expect(headers['x-cds-source-host']).toBe(host);
      expect(headers['x-cds-source-project-id']).toBe(matched ? 'prd-agent' : undefined);
      expect(headers['x-cds-source-branch-id']).toBe(matched ? 'prd-agent-main' : undefined);
    });

    function setup(svcStatus: string) {
      const previewProxy = namedProxy(svcStatus);
      let upstreamCalledWith: { branchId: string } | null = null;
      previewProxy.setResolveUpstream((branchId: string) => {
        upstreamCalledWith = { branchId };
        return 'http://127.0.0.1:9200';
      });
      let autoBuildCalled = false;
      previewProxy.setOnAutoBuild(() => { autoBuildCalled = true; });
      const req = {
        // previewSlug(main, prd-agent) = "main-prd-agent" → 命名 host "<slug>-llmgw"
        headers: { host: 'main-prd-agent-llmgw.preview.example.com' },
        url: '/',
        pipe: () => {},
      } as unknown as http.IncomingMessage;
      const { res } = makeRes();
      previewProxy.handleRequest(req, res);
      return { upstreamCalledWith: () => upstreamCalledWith, autoBuildCalled: () => autoBuildCalled };
    }

    it('停止(stopped)的命名服务不被强制为上游，落回常规路径(auto-build)而非坏路由', () => {
      const h = setup('stopped');
      expect(h.upstreamCalledWith()).toBeNull(); // 没有把停止的 llmgw 容器强制成上游
      expect(h.autoBuildCalled()).toBe(true);    // 落回常规 slug 路径，触发 auto-build
    });

    it('运行中(running)的命名服务正常命中其容器（门控不误伤可路由服务）', () => {
      const h = setup('running');
      expect(h.autoBuildCalled()).toBe(false);
      expect(h.upstreamCalledWith()).not.toBeNull();
      expect(h.upstreamCalledWith()!.branchId).toBe('prd-agent-main');
    });
  });

  describe('subdomain alias resolution (via extractPreviewBranch)', () => {
    // ProxyService.extractPreviewBranch is private — we reach it via any-cast
    // because the alternative (full HTTP dance through handleRequest with
    // a mock upstream) is much heavier and obscures the unit being tested.
    // This is a surgical whitebox test of the alias override path.
    type ProxyWithPrivate = ProxyService & {
      extractPreviewBranch(host: string): string | null;
    };

    const makeProxy = (): ProxyWithPrivate => {
      const p = new ProxyService(stateService, {
        repoRoot: '/repo',
        worktreeBase: '/wt',
        masterPort: 9900,
        workerPort: 5500,
        dockerNetwork: 'cds-net',
        portStart: 10000,
        sharedEnv: {},
        jwt: { secret: 's', issuer: 'i' },
        mode: 'standalone',
        executorPort: 9901,
        previewDomain: 'preview.example.com',
        rootDomains: ['preview.example.com'],
      });
      return p as ProxyWithPrivate;
    };

    const addBranch = (id: string, aliases?: string[]) => {
      stateService.addBranch({
        id,
        branch: id,
        worktreePath: `/wt/${id}`,
        services: {},
        status: 'idle',
        createdAt: '2026-02-12T00:00:00Z',
        ...(aliases ? { subdomainAliases: aliases } : {}),
      });
    };

    it('falls back to slug when no alias matches', () => {
      const p = makeProxy();
      addBranch('feat-a');
      expect(p.extractPreviewBranch('feat-a.preview.example.com')).toBe('feat-a');
    });

    it('returns branch id when an alias matches', () => {
      const p = makeProxy();
      addBranch('feat-long-slug-id', ['demo']);
      expect(p.extractPreviewBranch('demo.preview.example.com')).toBe('feat-long-slug-id');
    });

    it('alias match is case-insensitive', () => {
      const p = makeProxy();
      addBranch('feat-a', ['paypal-webhook']);
      expect(p.extractPreviewBranch('PAYPAL-WEBHOOK.preview.example.com')).toBe('feat-a');
    });

    it('alias wins over a branch whose slug happens to be the same', () => {
      // Edge case: branch A has slug "demo", branch B has alias "demo".
      // Branch B's alias wins because aliases are checked before slug fallback.
      const p = makeProxy();
      addBranch('demo');
      addBranch('feat-b', ['demo']);
      expect(p.extractPreviewBranch('demo.preview.example.com')).toBe('feat-b');
    });

    it('returns null when host is not under any configured rootDomain', () => {
      const p = makeProxy();
      addBranch('feat-a', ['demo']);
      expect(p.extractPreviewBranch('demo.other-domain.com')).toBeNull();
    });

    it('ignores port suffix in host header', () => {
      const p = makeProxy();
      addBranch('feat-a', ['demo']);
      expect(p.extractPreviewBranch('demo.preview.example.com:8080')).toBe('feat-a');
    });
  });
});

describe('预览代理按当前项目选择入口', () => {
  function fixture(count = 1) {
    let scans = 0;
    const project: any = {
      id: 'p', slug: 'atlas', previewAddresses: {},
      get identityHistory() { scans += 1; return []; },
      mirror: { routingIdentity: { historicalSlugs: ['old'] } },
    };
    const entries = Array.from({ length: count }, (_, i): any => ({
      id: 'id' + i, projectId: 'p', branch: 'topic' + i, status: 'running',
      services: { web: { status: 'running', hostPort: 3000 + i } },
    }));
    const branches = Object.fromEntries(entries.map(e => [e.id, e]));
    const state = {
      getState: () => ({ branches }), getProjects: () => [project],
      getEffectiveProfilesForBranch: () => [{ id: 'web', subdomain: 'app' }],
      findBranchByAlias: () => undefined,
    };
    const proxy = new ProxyService(state as any, { previewDomain: 'preview.test' } as any);
    return { proxy, entries, project, branches, scans: () => scans };
  }

  it('实际回源时项目历史名称只需计算一轮，不能给每个分支复制项目对象', () => {
    const { proxy, project, scans } = fixture(145);
    let copied = 0;
    Object.defineProperty(project, 'unrelatedSettings', { enumerable: true, get() { copied++; return {}; } });
    let target = '';
    proxy.setResolveUpstream(id => { target = id; return 'http://127.0.0.1:1234'; });
    (proxy as any).proxyRequest = () => {};
    proxy.handleRequest({
      method: 'GET', url: '/index.html', headers: { host: 'topic144-old.preview.test' },
    } as any, {} as any);
    expect(target).toBe('id144');
    expect(copied).toBe(0);
    expect(scans()).toBe(1);
  });

  it('重用同一分支对象时跟随改名、覆盖地址、历史替换、分支迁移、停用和删除', () => {
    const { proxy, project, entries, branches } = fixture();
    const primary = (slug: string) => (proxy as any).resolveBranchEntry(slug);
    const named = (slug: string) => (proxy as any).resolvePreviewServiceSubdomain(slug);
    const entry = entries[0];
    expect(primary('topic0-atlas')).toBe(entry);
    expect(named('topic0-old-app')?.entry).toBe(entry);
    project.slug = 'new';
    project.mirror.routingIdentity.historicalSlugs[0] = 'archive';
    expect(primary('topic0-old')).toBeUndefined();
    expect(primary('topic0-atlas')).toBeUndefined();
    expect(primary('topic0-new')).toBe(entry);
    expect(primary('topic0-archive')).toBe(entry);
    project.previewAddresses.topic0 = { branchName: 'fix' };
    expect(primary('topic0-new')).toBeUndefined();
    expect(primary('fix-archive')).toBe(entry);
    project.previewAddresses.topic0.customSubdomain = 'custom';
    expect(primary('custom')).toBe(entry);
    expect(primary('fix-archive')).toBeUndefined();
    delete project.previewAddresses.topic0;
    expect(primary('topic0-new')).toBe(entry);
    entry.branch = 'changed';
    expect(primary('topic0-new')).toBeUndefined();
    expect(named('changed-new-app')?.entry).toBe(entry);
    entry.services.web.status = 'stopped';
    expect(named('changed-new-app')).toBeUndefined();
    entry.projectId = 'b';
    expect(primary('changed-new')).toBeUndefined();
    expect(primary('changed-b')).toBe(entry);
    delete branches[entry.id];
    expect(primary('changed-b')).toBeUndefined();
  });

  it('同名冲突以当前运行状态决定，地址计算结果不能固定路由归属', () => {
    const { proxy, entries } = fixture(2);
    const resolve = () => (proxy as any).resolveBranchEntry('topic0-atlas');
    entries[1].branch = entries[0].branch;
    entries[1].status = 'stopped';
    expect(resolve()).toBe(entries[0]);
    entries[0].status = 'stopped';
    entries[1].status = 'running';
    expect(resolve()).toBe(entries[1]);
  });
});
