/**
 * Route-level access control for CDS self-hosted acceptance reports.
 *
 * Pins PR #865 Bugbot finding: a project-scoped agent key (cdsp_) must only be
 * able to list / read / patch / delete reports tied to its own project — not
 * any report cluster-wide. Cookie / bootstrap (human owner) auth leaves
 * req.cdsProjectKey undefined and stays unrestricted, per the feature's
 * "CDS 登录即可、无需单独权限" design.
 *
 * The gate normally stamps req.cdsProjectKey; here a tiny middleware simulates
 * it from an x-test-project-key header so we can exercise the router directly.
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import express from 'express';
import { StateService } from '../../src/services/state.js';
import { createReportsRouter, registerReportVideoCheck } from '../../src/routes/reports.js';
import { discoverMonitors } from '../../src/services/monitor-discovery.js';
import { SELF_CHECK_PATH } from '../../src/services/self-check-path.js';
import * as video from '../../src/services/report-video.js';
import { buildReportsOverview } from '../../src/services/acceptance-overview.js';

import { flushAllJsonStateStores } from '../../src/infra/state-store/json-backing-store.js';
interface Res { status: number; body: any; rawBody: Buffer; headers: http.IncomingHttpHeaders; }

async function call(
  server: http.Server,
  method: string,
  urlPath: string,
  opts: { projectKey?: string; body?: unknown; raw?: Buffer; contentType?: string } = {},
): Promise<Res> {
  return new Promise((resolve, reject) => {
    const addr = server.address() as { port: number };
    const headers: Record<string, string> = { Accept: 'application/json' };
    if (opts.projectKey) headers['x-test-project-key'] = opts.projectKey;
    const payload = opts.raw ?? (opts.body !== undefined ? Buffer.from(JSON.stringify(opts.body)) : undefined);
    if (payload) {
      headers['Content-Type'] = opts.contentType || 'application/json';
      headers['Content-Length'] = String(payload.length);
    }
    const req = http.request(
      { hostname: '127.0.0.1', port: addr.port, path: urlPath, method, headers },
      (res) => {
        const chunks: Buffer[] = [];
        res.on('data', (c: Buffer) => chunks.push(c));
        res.on('end', () => {
          const rawBody = Buffer.concat(chunks);
          const raw = rawBody.toString('utf8');
          let body: any = raw;
          try { body = JSON.parse(raw); } catch { /* keep raw */ }
          resolve({ status: res.statusCode!, body, rawBody, headers: res.headers });
        });
      },
    );
    req.on('error', reject);
    if (payload) req.write(payload);
    req.end();
  });
}

describe('Acceptance report routes — project-scoped key access', () => {
  let server: http.Server;
  let stateFile: string;
  let service: StateService;
  let reportA: { id: string };
  let reportB: { id: string };
  let reportGlobal: { id: string };

  beforeEach(async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cds-reports-access-'));
    stateFile = path.join(tmpDir, 'state.json');
    process.env.CDS_CACHE_BASE = path.join(tmpDir, 'cache');
    service = new StateService(stateFile);
    service.load();
    reportA = service.createAcceptanceReport({
      title: 'A report', format: 'md', content: '# a', projectId: 'proj-a', branchId: null, createdBy: 't',
    });
    reportB = service.createAcceptanceReport({
      title: 'B report', format: 'md', content: '# b', projectId: 'proj-b', branchId: null, createdBy: 't',
    });
    reportGlobal = service.createAcceptanceReport({
      title: 'Global report', format: 'md', content: '# g', projectId: null, branchId: null, createdBy: 't',
    });

    const app = express();
    // Simulate the auth gate stamping a project-scoped key from a test header.
    app.use((req, _res, next) => {
      const pk = req.headers['x-test-project-key'];
      if (typeof pk === 'string' && pk) {
        (req as unknown as { cdsProjectKey?: { projectId: string; keyId: string } }).cdsProjectKey =
          { projectId: pk, keyId: 'test-key' };
      }
      next();
    });
    registerReportVideoCheck(app, service);
    const cached = Object.freeze({ serviceId: 'cds', status: 'warn', checks: Object.freeze({ existing: { status: 'warn' } }) });
    app.get(SELF_CHECK_PATH, (req, res) => {
      if (req.query.denied) return res.status(401).json({ error: 'unauthorized' });
      if (req.query.unavailable) return res.status(503).json({ ...cached, status: 'fail' });
      return res.json(cached);
    });
    app.use('/api', createReportsRouter({ stateService: service }));
    server = await new Promise((resolve) => {
      const s = app.listen(0, '127.0.0.1', () => resolve(s));
    });
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    await flushAllJsonStateStores();
    server?.close();
    delete process.env.CDS_CACHE_BASE;
    // json store 的 save 是去抖异步落盘（2026-07-09）：先 flush 等在途写完成，
    // 否则 rmSync 遍历目录期间原子写又落新 tmp 文件 → ENOTEMPTY（CI 抽风）。
    await (service.getBackingStore() as unknown as { flush(): Promise<void> }).flush().catch(() => {});
    const dir = path.dirname(stateFile);
    if (fs.existsSync(dir)) fs.rmSync(dir, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
  });

  it('project-a key cannot read another project report (403)', async () => {
    const res = await call(server, 'GET', `/api/reports/${reportB.id}`, { projectKey: 'proj-a' });
    expect(res.status).toBe(403);
    expect(res.body.error).toBe('project_mismatch');
  });

  it('视频识别失败进入自检并可被常设监控发现，鉴权、项目巡检和缓存不受影响', async () => {
    const read = async (query = '') => (await call(server, 'GET', SELF_CHECK_PATH + query)).body;
    const id = 'reports.video-detection';
    const normal = await read();
    expect(normal.status).toBe('warn');
    expect(normal.checks[id]).toMatchObject({ status: 'pass', observedValue: 0 });
    vi.spyOn(video, 'reportHasVideoAsync').mockRejectedValueOnce(new Error('worker failed'));
    const now = Date.now();
    vi.spyOn(Date, 'now').mockReturnValue(now);
    const created = await service.createAcceptanceReportAsync({ title: '模拟识别失败', format: 'html', content: '<video src="clip"/>' });
    expect(created).not.toHaveProperty('hasVideo');
    const failed = await read();
    expect(failed.status).toBe('fail');
    expect(failed.checks.existing).toEqual({ status: 'warn' });
    expect(failed.checks[id]).toMatchObject({ status: 'fail', observedValue: 1 });
    const parsed = discoverMonitors(failed, 'http://127.0.0.1:7000' + SELF_CHECK_PATH);
    expect(parsed.monitors.find(m => m.componentId === id)).toMatchObject({ intervalSeconds: 300, failuresToAlarm: 1 });
    expect(await read('?denied=1')).toEqual({ error: 'unauthorized' });
    expect((await read('?unavailable=1')).checks[id]).toBeUndefined();
    expect((await read('?projectInspection=proj-a')).checks[id]).toBeUndefined();
    vi.mocked(Date.now).mockReturnValue(now + 600_001);
    expect(await read()).toMatchObject({ status: 'warn', checks: { [id]: { status: 'pass', observedValue: 0 } } });
  });

  it('历史视频盘点和写入均校验身份、项目、版本及批次边界', async () => {
    const api = '/api/reports/video-backfill';
    const projectKey = 'proj-a';
    const a = service.getAcceptanceReport(reportA.id)!;
    const b = service.getAcceptanceReport(reportB.id)!;
    delete a.hasVideo;
    delete b.hasVideo;
    expect((await call(server, 'GET', api)).status).toBe(403);
    expect((await call(server, 'GET', api + '?projectId=proj-b', { projectKey })).status).toBe(403);
    expect((await call(server, 'GET', api + '?limit=6', { projectKey })).status).toBe(400);
    const plan = (await call(server, 'GET', api, { projectKey })).body;
    expect(plan).toMatchObject({ total: 1, missing: 1, projectId: projectKey, candidates: [{ id: a.id }] });
    expect(Object.keys(plan.candidates[0]).sort()).toEqual(['id', 'version']);
    const post = (body: unknown, key?: string) => call(server, 'POST', api, { projectKey: key, body });
    const batch = { projectId: projectKey, candidates: plan.candidates, apply: true };
    expect((await post(batch)).status).toBe(403);
    expect((await post(batch, 'proj-b')).status).toBe(403);
    expect((await post({ ...batch, projectId: null }, projectKey)).status).toBe(403);
    for (const invalid of [
      { apply: false }, { hasVideo: true }, { candidates: [] }, { candidates: [null] },
      { candidates: [plan.candidates[0], plan.candidates[0]] },
      { candidates: [{ ...plan.candidates[0], hasVideo: true }] },
      { candidates: Array.from({ length: 6 }, (_, i) => ({ ...plan.candidates[0], id: 'id' + i })) },
    ]) {
      expect((await post({ ...batch, ...invalid }, projectKey)).status).toBe(400);
    }
    const foreign = (await call(server, 'GET', api, { projectKey: 'proj-b' })).body;
    expect((await post({ ...batch, candidates: foreign.candidates }, projectKey)).body.results[0].status).toBe('changed');
    expect(a).not.toHaveProperty('hasVideo');
    expect(b).not.toHaveProperty('hasVideo');
    expect((await post(batch, projectKey)).body.results).toEqual([{ id: a.id, status: 'updated', hasVideo: false }]);
    expect((await post(batch, projectKey)).body.results[0].status).toBe('changed');
    expect((await call(server, 'GET', api, { projectKey })).body.missing).toBe(0);
    expect(b).not.toHaveProperty('hasVideo');
  });

  it('project-a key can read its own project report (200)', async () => {
    const res = await call(server, 'GET', `/api/reports/${reportA.id}`, { projectKey: 'proj-a' });
    expect(res.status).toBe(200);
    expect(res.body.report.id).toBe(reportA.id);
  });

  it('project-a key list is scoped to its project only', async () => {
    const res = await call(server, 'GET', '/api/reports', { projectKey: 'proj-a' });
    expect(res.status).toBe(200);
    const ids = (res.body.reports as Array<{ id: string }>).map((r) => r.id);
    expect(ids).toContain(reportA.id);
    expect(ids).not.toContain(reportB.id);
  });

  it('cookie/human auth (no project key) sees all reports', async () => {
    const res = await call(server, 'GET', '/api/reports');
    expect(res.status).toBe(200);
    const ids = (res.body.reports as Array<{ id: string }>).map((r) => r.id);
    expect(ids).toEqual(expect.arrayContaining([reportA.id, reportB.id]));
  });

  it('reportId list filter returns only the selected report', async () => {
    const res = await call(server, 'GET', `/api/reports?reportId=${reportA.id}`);
    expect(res.status).toBe(200);
    expect((res.body.reports as Array<{ id: string }>).map((report) => report.id)).toEqual([reportA.id]);
  });

  it('交叉分类在创建、修改与列表真实路径生效，不越项目、不重复计数', async () => {
    const classification = { categories: ['result', 'billing', 'upstream'], primarySystem: 'map', relatedSystems: ['llmgw'], environments: ['production', 'test'] };
    const made = await call(server, 'POST', '/api/reports', { projectKey: 'proj-a', body: { title: '交叉分类验证', format: 'md', content: '# 验证', classification } });
    expect(made.status).toBe(201);
    expect(made.body.report.classification).toEqual(classification);
    const list = await call(server, 'GET', '/api/reports?categories=billing,upstream&systems=llmgw&environments=test', { projectKey: 'proj-a' });
    expect(list.body.reports.map((r: any) => r.id)).toEqual([made.body.report.id]);
    expect((await call(server, 'GET', '/api/reports?categories=billing&systems=map&environments=production', { projectKey: 'proj-b' })).body.reports).toEqual([]);
    expect((await call(server, 'PATCH', `/api/reports/${made.body.report.id}`, { projectKey: 'proj-b', body: { classification } })).status).toBe(403);
    const invalid = await call(server, 'PATCH', `/api/reports/${made.body.report.id}`, { projectKey: 'proj-a', body: { title: '不得部分写入', classification: { ...classification, environments: ['invented'] } } });
    expect(invalid.status).toBe(400);
    expect(service.getAcceptanceReport(made.body.report.id)!.title).toBe('交叉分类验证');
    const changed = await call(server, 'PATCH', `/api/reports/${made.body.report.id}`, { projectKey: 'proj-a', body: { classification: { ...classification, categories: ['acceptance'] } } });
    expect(changed.status).toBe(200);
    expect(changed.body.report.classification.categories).toEqual(['acceptance']);
  });

  it('downloads an offline ZIP containing body, metadata and referenced assets', async () => {
    const assetName = `${'a'.repeat(64)}.png`;
    service.writeReportAsset(assetName, Buffer.from([1, 2, 3, 4]));
    const report = service.createAcceptanceReport({
      title: 'Offline package',
      format: 'html',
      content: `<img src="http://cds.example/api/reports/assets/${assetName}">`,
      projectId: 'proj-a',
    });
    const res = await call(server, 'GET', `/api/reports/${report.id}/download`, { projectKey: 'proj-a' });
    expect(res.status).toBe(200);
    expect(res.headers['content-type']).toBe('application/zip');
    expect(res.headers['content-disposition']).toContain('attachment');
    expect(res.rawBody.readUInt32LE(0)).toBe(0x04034b50);
    expect(res.rawBody.includes(Buffer.from('report.html'))).toBe(true);
    expect(res.rawBody.includes(Buffer.from('metadata.json'))).toBe(true);
    expect(res.rawBody.includes(Buffer.from(`assets/${assetName}`))).toBe(true);
  });

  it('project-a key cannot delete another project report (403, report survives)', async () => {
    const res = await call(server, 'DELETE', `/api/reports/${reportB.id}`, { projectKey: 'proj-a' });
    expect(res.status).toBe(403);
    expect(service.getAcceptanceReport(reportB.id)).toBeTruthy();
  });

  it('project-a key cannot read another project report raw content (403)', async () => {
    const res = await call(server, 'GET', `/api/reports/${reportB.id}/raw`, { projectKey: 'proj-a' });
    expect(res.status).toBe(403);
  });

  it('HTML raw reports allow target=_blank links to open from the sandbox', async () => {
    const report = service.createAcceptanceReport({
      title: 'HTML report',
      format: 'html',
      content: '<!doctype html><a target="_blank" href="https://example.com">open</a>',
      projectId: 'proj-a',
      branchId: null,
      createdBy: 't',
    });
    const res = await call(server, 'GET', `/api/reports/${report.id}/raw`, { projectKey: 'proj-a' });
    expect(res.status).toBe(200);
    expect(res.headers['content-security-policy']).toContain('sandbox allow-scripts allow-popups allow-popups-to-escape-sandbox');
  });

  it('project key cannot read/delete a global (null-project) report (403)', async () => {
    const meta = await call(server, 'GET', `/api/reports/${reportGlobal.id}`, { projectKey: 'proj-a' });
    expect(meta.status).toBe(403);
    const raw = await call(server, 'GET', `/api/reports/${reportGlobal.id}/raw`, { projectKey: 'proj-a' });
    expect(raw.status).toBe(403);
    const del = await call(server, 'DELETE', `/api/reports/${reportGlobal.id}`, { projectKey: 'proj-a' });
    expect(del.status).toBe(403);
    expect(service.getAcceptanceReport(reportGlobal.id)).toBeTruthy();
  });

  it('human auth can read the global report', async () => {
    const res = await call(server, 'GET', `/api/reports/${reportGlobal.id}`);
    expect(res.status).toBe(200);
    expect(res.body.report.id).toBe(reportGlobal.id);
  });

  it('project key create is forced into its own project (no orphan/global), then listable', async () => {
    const created = await call(server, 'POST', '/api/reports', {
      projectKey: 'proj-a',
      body: { title: 'no-project', format: 'md', content: '# x' }, // no projectId given
    });
    expect(created.status).toBe(201);
    expect(created.body.report.projectId).toBe('proj-a');
    // The same scoped key can now see it in its list.
    const list = await call(server, 'GET', '/api/reports', { projectKey: 'proj-a' });
    const ids = (list.body.reports as Array<{ id: string }>).map((r) => r.id);
    expect(ids).toContain(created.body.report.id);
  });

  it.each([
    { title: '普通失败验收', reportType: 'code-review' },
    { title: '代码审查报告 · 普通失败验收' },
    { title: '代码审查报告 · 普通失败验收 · 2026-11-07' },
  ])('普通验收不能靠类型或标题绕开质量统计：$title', async fields => {
    const created = await call(server, 'POST', '/api/reports', {
      projectKey: 'proj-a', body: { ...fields, format: 'md', content: '# 失败验收', verdict: 'fail', defectCounts: { p0: 1 } },
    });
    expect(created.status).toBe(201);
    expect(created.body.report.reportType).not.toBe('code-review');
    const report = service.getAcceptanceReport(created.body.report.id)!;
    expect(report.reportType).toBe('acceptance');
    // The aggregation window has an exclusive end; keep this classification test inside its own window.
    const overview = buildReportsOverview([report], [], { to: new Date(Date.parse(report.createdAt) + 1) });
    expect(overview.totals.counted).toBe(1);
    expect(overview.totals.fail).toBe(1);
    expect(overview.kinds).toEqual([{ kind: '其他', count: 1 }]);
  });

  it('project key cannot create a report under another project', async () => {
    const created = await call(server, 'POST', '/api/reports', {
      projectKey: 'proj-a',
      body: { title: 'cross', format: 'md', content: '# x', projectId: 'proj-b' },
    });
    expect(created.status).toBe(201);
    expect(created.body.report.projectId).toBe('proj-a'); // forced back to the key's project
  });

  it('PATCH with invalid folderId rejects before mutating content (atomic, Codex P2)', async () => {
    // 同时改 title 和给一个非法 folderId（不存在）→ 必须 400 且 title 不被改。
    const res = await call(server, 'PATCH', `/api/reports/${reportA.id}`, {
      body: { title: '被改后的标题', folderId: 'nonexistent-folder' },
    });
    expect(res.status).toBe(400);
    expect(res.body.error).toBe('invalid_folder');
    // 内容/标题未被部分修改。
    expect(service.getAcceptanceReport(reportA.id)!.title).toBe('A report');
  });

  it('PATCH with cross-project folderId rejects before mutating content (Codex P2)', async () => {
    // proj-b 的文件夹不能用于 proj-a 的报告。
    const folderB = service.createReportFolder({ name: 'B 夹', projectId: 'proj-b' });
    const res = await call(server, 'PATCH', `/api/reports/${reportA.id}`, {
      body: { title: '跨项目改名', folderId: folderB.id },
    });
    expect(res.status).toBe(400);
    expect(res.body.error).toBe('invalid_folder');
    expect(service.getAcceptanceReport(reportA.id)!.title).toBe('A report');
    expect(service.getAcceptanceReport(reportA.id)!.folderId ?? null).toBeNull();
  });

  it('PATCH with valid same-project folderId moves and applies title together', async () => {
    const folderA = service.createReportFolder({ name: 'A 夹', projectId: 'proj-a' });
    const res = await call(server, 'PATCH', `/api/reports/${reportA.id}`, {
      body: { title: '新标题', folderId: folderA.id },
    });
    expect(res.status).toBe(200);
    expect(service.getAcceptanceReport(reportA.id)!.title).toBe('新标题');
    expect(service.getAcceptanceReport(reportA.id)!.folderId).toBe(folderA.id);
  });

  it('PATCH can switch report format to Markdown together with content', async () => {
    const res = await call(server, 'PATCH', `/api/reports/${reportA.id}`, {
      body: {
        title: '规范文档',
        format: 'md',
        content: '# 规范文档\n\n正文',
        sourceId: 'acceptance.rule.enterprise',
        sourcePath: 'doc/rule.acceptance.map-enterprise.md',
        contentHash: 'sha256:abc',
        publishedAt: '2026-07-07T00:00:00.000Z',
      },
    });
    expect(res.status).toBe(200);
    expect(res.body.report.format).toBe('md');
    expect(res.body.report.sourceId).toBe('acceptance.rule.enterprise');
    expect(res.body.report.sourcePath).toBe('doc/rule.acceptance.map-enterprise.md');
    expect(res.body.report.contentHash).toBe('sha256:abc');
    expect(res.body.report.publishedAt).toBe('2026-07-07T00:00:00.000Z');
    expect(service.readAcceptanceReportContent(reportA.id)).toContain('# 规范文档');

    const raw = await call(server, 'GET', `/api/reports/${reportA.id}/raw`);
    expect(raw.status).toBe(200);
    expect(raw.headers['content-type']).toContain('text/markdown');
  });

  it('extracts inline base64 images into content-addressed assets on ingest', async () => {
    // Minimal valid 1x1 PNG.
    const b64 = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==';
    const html = `<html><body><img src="data:image/png;base64,${b64}"></body></html>`;
    const created = await call(server, 'POST', '/api/reports', {
      body: { title: 'with image', format: 'html', content: html },
    });
    expect(created.status).toBe(201);
    const id = created.body.report.id as string;

    // Stored body no longer carries base64; it points at a content-addressed asset.
    const stored = service.readAcceptanceReportContent(id)!;
    expect(stored).not.toContain('data:image');
    const m = stored.match(/\/api\/reports\/assets\/([a-f0-9]{64}\.png)/);
    expect(m).toBeTruthy();
    const name = m![1];

    // Bytes round-trip exactly through the state asset store.
    const asset = service.readReportAsset(name);
    expect(asset!.data.equals(Buffer.from(b64, 'base64'))).toBe(true);

    // The public asset route serves it (200).
    const got = await call(server, 'GET', `/api/reports/assets/${name}`);
    expect(got.status).toBe(200);
  });

  it('uploads screenshots separately and returns an immutable asset URL', async () => {
    const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==', 'base64');
    const uploaded = await call(server, 'POST', '/api/reports/assets', {
      projectKey: 'proj-a',
      raw: png,
      contentType: 'image/png',
    });
    expect(uploaded.status).toBe(201);
    expect(uploaded.body.asset.name).toMatch(/^[a-f0-9]{64}\.png$/);
    expect(uploaded.body.asset.url).toContain(`/api/reports/assets/${uploaded.body.asset.name}`);
    expect(uploaded.body.asset.sizeBytes).toBe(png.length);

    const downloaded = await call(server, 'GET', `/api/reports/assets/${uploaded.body.asset.name}`);
    expect(downloaded.status).toBe(200);
    expect(downloaded.headers['cache-control']).toContain('immutable');

    const duplicate = await call(server, 'POST', '/api/reports/assets', {
      projectKey: 'proj-a',
      raw: png,
      contentType: 'image/png',
    });
    expect(duplicate.status).toBe(201);
    expect(duplicate.body.asset.name).toBe(uploaded.body.asset.name);
  });

  it('rejects unsupported or disguised screenshot uploads', async () => {
    const unsupported = await call(server, 'POST', '/api/reports/assets', {
      raw: Buffer.from('<svg></svg>'),
      contentType: 'image/svg+xml',
    });
    expect(unsupported.status).toBe(415);

    const disguised = await call(server, 'POST', '/api/reports/assets', {
      raw: Buffer.from('not a png'),
      contentType: 'image/png',
    });
    expect(disguised.status).toBe(400);
    expect(disguised.body.error).toBe('invalid_asset');
  });

  it('rejects execution acceptance HTML without the standard report template', async () => {
    const badDailyHtml = `
      <!doctype html>
      <html><head><title>prd-agent 每日验收 2026-07-06</title></head>
      <body><h1>prd-agent 每日自动验收报告</h1><div class="grid"><div class="card">Verdict: 不通过</div></div></body></html>
    `;
    const res = await call(server, 'POST', '/api/reports', {
      body: {
        title: 'prd-agent 每日验收 2026-07-06',
        format: 'html',
        content: badDailyHtml,
        verdict: 'fail',
        tier: 'L2',
      },
    });
    expect(res.status).toBe(422);
    expect(res.body.error).toBe('acceptance_html_template_required');
  });

  it('accepts execution acceptance HTML with the current standard template marker', async () => {
    const standardHtml = `
      <!doctype html>
      <!-- map-acceptance-template: interactive-html-v2 -->
      <html lang="zh-CN" data-template="map-acceptance-interactive-html-v2">
      <body><div class="layout"><aside class="evidence-nav"></aside><main><header class="hero"></header><article id="reportBody"></article></main></div></body></html>
    `;
    const res = await call(server, 'POST', '/api/reports', {
      body: {
        title: 'prd-agent · 每日验收 · 2026-07-06 · 验收报告',
        format: 'html',
        content: standardHtml,
        verdict: 'fail',
        tier: 'L2',
      },
    });
    expect(res.status).toBe(201);
  });

  // 2026-07-27 验收报告改版（米多刊系「检验档案」皮肤 v2）：皮肤只动 CSS 与装饰性结构，
  // 契约标记与结构 class 必须原样保留。这条用例钉住改版后的真实骨架仍能通过准入闸，
  // 未来再改皮肤时如果误删 layout/hero/evidence-nav/reportBody 会在这里红。
  it('accepts the redesigned dossier skin as long as the template contract stays intact', async () => {
    const redesignedHtml = `<!doctype html>
      <!-- map-acceptance-template: interactive-html-v2 -->
      <html lang="zh-CN" data-template="map-acceptance-interactive-html-v2" data-skin="miduo-press-dossier">
      <head><meta name="map-acceptance-template" content="interactive-html-v2"/></head>
      <body>
      <div class="layout">
        <aside id="report-navigation">
          <div class="side-verdict is-conditional"><b>有条件通过</b></div>
          <div class="evidence-nav"><a href="#fig-01-entry">图01</a></div>
        </aside>
        <main>
          <header class="hero"><div class="masthead"></div><div class="dateline"></div><div class="metric-grid"></div></header>
          <section id="evidence-gallery"><div class="evidence-gallery"></div></section>
          <article id="reportBody"><figure class="shot"><figcaption class="shot-head"></figcaption></figure></article>
          <footer class="colophon"></footer>
        </main>
      </div>
      <div class="lightbox" id="evidence-lightbox" hidden></div>
      </body></html>`;
    const res = await call(server, 'POST', '/api/reports', {
      body: {
        title: 'prd-agent · 每日验收 · 2026-07-27 · 验收报告',
        format: 'html',
        content: redesignedHtml,
        verdict: 'conditional',
        tier: 'L2',
      },
    });
    expect(res.status).toBe(201);
  });

  it('does not apply the acceptance template gate to generic HTML reports', async () => {
    const res = await call(server, 'POST', '/api/reports', {
      body: {
        title: '普通 HTML 附件',
        format: 'html',
        content: '<!doctype html><html><body><h1>普通报告</h1></body></html>',
      },
    });
    expect(res.status).toBe(201);
  });

  it('rejects PATCH that would replace an execution acceptance report with ad-hoc HTML', async () => {
    const standard = service.createAcceptanceReport({
      title: 'prd-agent · 每日验收 · 2026-07-06 · 验收报告',
      format: 'html',
      content: '<!doctype html><!-- map-acceptance-template: interactive-html-v2 --><html><body><div class="layout"><aside class="evidence-nav"></aside><main><header class="hero"></header><article id="reportBody"></article></main></div></body></html>',
      projectId: 'proj-a',
      branchId: null,
      verdict: 'fail',
      tier: 'L2',
      createdBy: 't',
    });
    const original = service.readAcceptanceReportContent(standard.id);
    const res = await call(server, 'PATCH', `/api/reports/${standard.id}`, {
      body: {
        content: '<!doctype html><html><body><h1>prd-agent 每日自动验收报告</h1><div class="grid"></div></body></html>',
      },
    });
    expect(res.status).toBe(422);
    expect(res.body.error).toBe('acceptance_html_template_required');
    expect(service.readAcceptanceReportContent(standard.id)).toBe(original);
  });
});
