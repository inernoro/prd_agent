import path from 'node:path';
import { build } from 'esbuild';
import { chromium } from 'playwright';
import { expect, it } from 'vitest';
import type { BrowserExperience } from '../../src/shared/experience-diagnostics.js';

function buildBranchApp(jsx: string) {
  return build({
    stdin: {
      resolveDir: path.resolve('web'), loader: 'tsx',
      contents: `
        import { createRoot } from 'react-dom/client';
        import { MemoryRouter, Routes, Route } from 'react-router-dom';
        import { ConsoleAuthContext } from './src/lib/consoleAuthContext';
        import { BranchListPage } from './src/pages/BranchListPage';
        ${jsx}
      `,
    },
    alias: { '@': path.resolve('web/src') },
    define: { 'process.env.NODE_ENV': '"production"', 'import.meta.env': '{}' }, format: 'esm',
    loader: { '.css': 'empty', '.svg': 'dataurl', '.webp': 'dataurl' }, jsx: 'automatic', bundle: true, write: false,
  });
}

it.each(['持续失败后手动重试', '单次文本 503 后自动恢复'] as const)('首屏与事件流同时失败，首次读取有终态 · %s', async scenario => {
  const recover = scenario === '单次文本 503 后自动恢复';
  const bundle = await buildBranchApp(`
        createRoot(document.getElementById('root')).render(
          <MemoryRouter initialEntries={['/branches/demo']}>
            <ConsoleAuthContext.Provider value={{status:{enabled:true,user:{isSystemOwner:false}},pending:false}}>
              <Routes><Route path="/branches/:projectId" element={<BranchListPage />} /></Routes>
            </ConsoleAuthContext.Provider>
          </MemoryRouter>);
  `);
  const browser = await chromium.launch(process.env.CDS_CHROMIUM_PATH
    ? { executablePath: process.env.CDS_CHROMIUM_PATH } : { channel: 'chrome' });
  try {
    const page = await browser.newPage();
    const pageErrors: string[] = [];
    page.on('pageerror', e => pageErrors.push(e.message));
    page.setDefaultTimeout(8_000);
    const events: BrowserExperience[] = [];
    const writes: string[] = [];
    let documents = 0, reads = 0, online = false, disconnected = false;
    const branchQueries: string[] = [];
    await page.addInitScript(() => { Object.assign(window, { __CDS_EVIDENCE_BUILD__: 'a'.repeat(40) }); });
    await page.route('**/*', async route => {
      const req = route.request();
      const url = new URL(req.url());
      const api = url.pathname.replace(/^\/_cds\//, '/');
      if (req.resourceType() === 'document') {
        documents++;
        return route.fulfill({ contentType: 'text/html', body: '<div id="root"></div><script type="module" src="/ui.js"></script>' });
      }
      if (api === '/ui.js') return route.fulfill({ contentType: 'text/javascript', body: bundle.outputFiles[0].text });
      if (api === '/api/client-performance') {
        const batch = req.postDataJSON().events;
        for (const { sample } of batch) if (sample.kind === 'page' && sample.route === 'branches') events.push(sample);
        return route.fulfill({ json: { acknowledged: batch.map((e: { id: string }) => e.id), rejected: [] } });
      }
      if (req.method() !== 'GET') writes.push(req.method());
      if (api === '/api/branches/stream') {
        disconnected = true;
        return route.fulfill({ status: 503, body: '' });
      }
      if (api === '/api/projects/demo') return route.fulfill({ json: { id: 'demo', name: 'demo', branchPreview: { mode: 'multi', address: {} } } });
      if (api === '/api/branches' && url.searchParams.get('project') === 'demo') {
        branchQueries.push(url.search);
        reads++;
        if (recover && reads === 1) {
          return route.fulfill({ status: 503, contentType: 'text/plain', body: 'Service Temporarily Unavailable'.padEnd(100) });
        }
        if (!recover && !online) return route.fulfill({ status: 503, body: '' });
        return route.fulfill({ json: { branches: [{ id: 'latest', projectId: 'demo', branch: 'latest', status: 'stopped', services: {} }] } });
      }
      return route.fulfill({ json: {} });
    });
    await page.goto('https://cds.example.test/branches/demo');
    if (recover) {
      await page.locator('[data-branch-card-id="latest"]').waitFor();
      await expect.poll(() => events.some(e => e.kind === 'page' && e.from === 'navigation' && e.phase === 'ready'
        && e.resources?.some(r => r.resource === 'branches' && r.httpStatus === 503))).toBe(true);
      expect(events.some(e => e.kind === 'page' && e.phase === 'error')).toBe(false);
      const initial = '?project=demo&view=cards&live=false&fresh=0';
      expect(branchQueries.slice(0, 2)).toEqual([initial, initial]);
      // 断线补读仅允许在首屏成功后启动，不属于首屏重试。
      expect(branchQueries.slice(2).every(q => q === '?project=demo&view=cards&live=false')).toBe(true);
      expect(disconnected).toBe(true);
    } else {
      const retry = page.getByRole('button', { name: '重试加载分支' });
      await retry.waitFor();
      const message = await page.getByRole('alert').filter({ hasText: '分支列表读取失败' }).innerText();
      expect(message).toContain('请稍后重试');
      expect(message).not.toMatch(/HTTP|503|\/api/);
      await expect.poll(() => events.some(e => e.kind === 'page' && e.from === 'navigation' &&
        e.phase === 'error' && e.readFailure?.httpStatus === 503)).toBe(true);
      expect(disconnected).toBe(true);
      expect(reads).toBe(2);
      expect(await page.locator('[aria-label="加载项目与本地分支列表"]').count()).toBe(0);
      online = true;
      await retry.click();
      await page.locator('[data-branch-card-id="latest"]').waitFor();
      await expect.poll(() => events.some(e => e.kind === 'page' && e.from === 'action' && e.phase === 'ready')).toBe(true);
    }
    expect(documents).toBe(1);
    expect(writes).toEqual([]);
    expect(pageErrors).toEqual([]);
  } finally {
    await browser.close();
  }
}, 40_000);

it('管理权限迟到只补读设施，角色或账号变化、项目切换重新核对，失效的设施响应不再触发通知', async () => {
  const bundle = await buildBranchApp(`
    import { useState } from 'react';
    import { useNavigate } from 'react-router-dom';
    function Harness() {
      const [who, setWho] = useState(null);
      const go = useNavigate();
      window.asUser = setWho;
      window.nextProject = () => go('/branches/other');
      const status = who && { enabled:true, user:{ id:who, isSystemOwner:who.startsWith('owner') } };
      return <ConsoleAuthContext.Provider value={{ status, pending:!who }}>
        <Routes><Route path="/branches/:projectId" element={<BranchListPage />} /></Routes>
      </ConsoleAuthContext.Provider>;
    }
    createRoot(document.getElementById('root')).render(
      <MemoryRouter initialEntries={['/branches/demo']}><Harness /></MemoryRouter>);
  `);
  const browser = await chromium.launch(process.env.CDS_CHROMIUM_PATH
    ? { executablePath: process.env.CDS_CHROMIUM_PATH } : { channel: 'chrome' });
  let release!: () => void;
  const pending = new Promise<void>(resolve => { release = resolve; });
  try {
    const page = await browser.newPage();
    page.setDefaultTimeout(7000);
    const errors: string[] = [], reads: string[] = [], facilities: string[] = [], profiles: string[] = [];
    page.on('pageerror', e => errors.push(e.message));
    await page.addInitScript(() => {
      (window as any).schemas = [];
      window.addEventListener('cds:notice:upsert', e => {
        const detail = (e as CustomEvent).detail;
        if (detail?.source === 'schema') (window as any).schemas.push(detail.projectId);
      });
    });
    await page.route('**/*', async route => {
      const req = route.request(), url = new URL(req.url());
      const api = url.pathname.replace(/^\/_cds\//, '/');
      const id = url.searchParams.get('project') || '';
      if (req.resourceType() === 'document') return route.fulfill({ contentType: 'text/html', body: '<div id="root"></div><script type="module" src="/ui.js"></script>' });
      if (api === '/ui.js') return route.fulfill({ contentType: 'text/javascript', body: bundle.outputFiles[0].text });
      if (/^\/api\/projects\/(demo|other)$/.test(api)) {
        const project = api.split('/').pop();
        return route.fulfill({ json: { id: project, name: project, branchPreview: { mode: 'multi', address: {} } } });
      }
      if (api === '/api/branches') {
        if (url.searchParams.has('fresh') || url.searchParams.get('live') === 'true') reads.push(id);
        return route.fulfill({ json: { branches: [{ id, projectId: id, branch: id, status: 'stopped', services: {} }] } });
      }
      if (api === '/api/build-profiles') { profiles.push(id); return route.fulfill({ json: { profiles: [] } }); }
      if (api === '/api/infra') {
        facilities.push(id);
        const delayed = facilities.length === 1;
        if (delayed) await pending;
        return route.fulfill({ json: { services: delayed || id === 'other' ? [{ id: 'mysql' }] : [] } });
      }
      if (api.endsWith('/stream')) return route.fulfill({ status: 503, body: '' });
      return route.fulfill({ json: {} });
    });
    const user = (who: string | null) => page.evaluate(name => (window as any).asUser(name), who);
    await page.goto('https://cds.example.test/branches/demo');
    await page.locator('[data-branch-card-id="demo"]').waitFor();
    await expect.poll(() => profiles.length).toBe(1);
    expect(facilities).toEqual([]);
    await user('owner-A');
    await expect.poll(() => facilities.length).toBe(1);
    expect(reads).toEqual(['demo']);
    expect(profiles).toEqual(['demo']);
    await user('member-A');
    await expect.poll(() => profiles.length).toBe(2);
    release();
    await user('owner-B');
    await expect.poll(() => facilities.length).toBe(2);
    await user('owner-C');
    await expect.poll(() => facilities.length).toBe(3);
    expect(reads).toEqual(['demo', 'demo', 'demo', 'demo']);
    await user(null);
    await page.locator('[data-branch-card-id="demo"]').waitFor({ state: 'detached' });
    expect(facilities).toHaveLength(3);
    await user('owner-C');
    await expect.poll(() => facilities.length).toBe(4);
    await page.evaluate(() => (window as any).nextProject());
    await page.locator('[data-branch-card-id="other"]').waitFor();
    await page.waitForFunction(() => (window as any).schemas.includes('other'));
    expect(facilities).toEqual(['demo', 'demo', 'demo', 'demo', 'other']);
    expect(await page.evaluate(() => (window as any).schemas)).not.toContain('demo');
    expect(errors).toEqual([]);
  } finally { release(); await browser.close(); }
}, 30_000);
