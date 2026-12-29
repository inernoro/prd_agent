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
      const initial = '?project=demo&view=cards&live=false&fresh=0&archives=rows';
      expect(branchQueries.slice(0, 2)).toEqual([initial, initial]);
      // 断线补读仅允许在首屏成功后启动，不属于首屏重试。
      expect(branchQueries.slice(2).every(q => q === '?project=demo&view=cards&live=false&archives=rows')).toBe(true);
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

it('点击后详情读取和过渡并行，同次只读一次，权限拒绝后撤回列表带来的数据', async () => {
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
    page.setDefaultTimeout(8000);
    const errors: string[] = [];
    page.on('pageerror', e => errors.push(e.message));
    await page.addInitScript(() => {
      const trace: string[] = (window as any).trace = [];
      const fetch = window.fetch.bind(window);
      window.fetch = (input, options) => {
        const url = new URL(String(input), location.href);
        if (url.pathname.endsWith('/api/branches') && url.searchParams.get('branch')) {
          trace.push('read:' + url.searchParams.get('branch'));
          options?.signal?.addEventListener('abort', () => trace.push('abort:' + url.searchParams.get('branch')), { once: true });
        }
        return fetch(input, options);
      };
      const motion = document.startViewTransition.bind(document);
      document.startViewTransition = (change: any) => {
        trace.push('transition');
        return motion(change);
      };
      // Control the polling cadence to distinguish the initial read from a poll.
      const interval = window.setInterval.bind(window);
      window.setInterval = (fn, ms, ...args) => ms === 2000 ? -1 : interval(fn, ms, ...args);
    });
    const branch = { id: 'first', branch: 'private-first', projectId: 'demo', status: 'stopped', services: {} };
    const another = { ...branch, id: 'other', branch: 'private-other' };
    await page.route('**/*', route => {
      const req = route.request(), url = new URL(req.url()), api = url.pathname.replace(/^\/_cds\//, '/');
      if (req.resourceType() === 'document') return route.fulfill({ contentType: 'text/html', body: '<style>article { padding: 12px }</style><div id="root"></div><script type="module" src="/ui.js"></script>' });
      if (api === '/ui.js') return route.fulfill({ contentType: 'text/javascript', body: bundle.outputFiles[0].text });
      if (api === '/api/projects/demo') return route.fulfill({ json: { id: 'demo', name: 'demo', branchPreview: { mode: 'multi', address: {} } } });
      if (api === '/api/branches' && url.searchParams.get('branch')) {
        return route.fulfill({ status: 403, json: { error: '项目访问已撤销' } });
      }
      if (api === '/api/branches') return route.fulfill({ json: { branches: [branch, another] } });
      return route.fulfill({ json: { entries: [], services: [], logs: [], profiles: [] } });
    });
    await page.goto('https://cds.example.test/branches/demo');
    const card = page.locator('[data-branch-card-id="first"]');
    await card.hover();
    expect(await page.evaluate(() => (window as any).trace)).toEqual([]);
    // In one task, switch cards and cancel before the first frame. Both
    // provisional reads must be aborted and neither drawer may mount.
    const cancelled = await card.evaluate(first => {
      const second = document.querySelector<HTMLElement>('[data-branch-card-id="other"]')!;
      const busy = () => [...document.querySelectorAll('[data-branch-opening][aria-busy="true"]')]
        .map(node => node.getAttribute('data-branch-card-id'));
      (first as HTMLElement).click();
      const one = busy();
      second.click();
      const two = busy();
      document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' }));
      return { one, two, end: busy(), trace: (window as any).trace.splice(0) };
    });
    expect(cancelled).toEqual({ one: ['first'], two: ['other'], end: [],
      trace: ['read:first', 'abort:first', 'read:other', 'abort:other'] });
    // The browser can advance to another history entry while the previous
    // route is still mounted (e.g. pending lazy route). Hold that state.
    for (const path of ['/projects', '/branches/demo']) {
      await card.evaluate((first, path) => {
        (first as HTMLElement).click();
        window.history.pushState({ key: 'new-' + path }, '', path);
      }, path);
      await page.locator('[data-branch-opening]').waitFor({ state: 'detached' });
      await page.evaluate(() => new Promise<void>(done => requestAnimationFrame(() => requestAnimationFrame(() => done()))));
      expect(await page.evaluate(() => (window as any).trace.splice(0))).toEqual(['read:first', 'abort:first']);
      expect(await page.getByRole('dialog', { name: '分支详情' }).count()).toBe(0);
      await page.evaluate(() => window.history.replaceState(null, '', '/branches/demo'));
    }
    // The unstyled fixture places the deploy button at the card's center.
    // Click the card padding so no nested action consumes the click.
    await card.click({ position: { x: 5, y: 5 } });
    const dialog = page.getByRole('dialog', { name: '分支详情' });
    await dialog.getByText('项目访问已撤销', { exact: false }).first().waitFor();
    expect(await dialog.innerText()).not.toContain('private-first');
    expect(await dialog.innerText()).not.toContain('private-other');
    expect(await page.locator('[data-branch-opening]').count()).toBe(0);
    expect(await page.evaluate(() => (window as any).trace)).toEqual(['read:first', 'transition']);
    expect(errors).toEqual([]);
  } finally { await browser.close(); }
}, 30_000);

it('详情迟到时只为未操作的失败分支引导到容器，保留系统日志、部署与键盘选择', async () => {
  const bundle = await buildBranchApp(
    "createRoot(document.getElementById('root')).render(" +
    '<MemoryRouter initialEntries={["/branches/demo"]}>' +
    '<ConsoleAuthContext.Provider value={{status:{enabled:true,user:{isSystemOwner:false}},pending:false}}>' +
    '<Routes><Route path="/branches/:projectId" element={<BranchListPage />} /></Routes>' +
    '</ConsoleAuthContext.Provider></MemoryRouter>);',
  );
  const browser = await chromium.launch(process.env.CDS_CHROMIUM_PATH
    ? { executablePath: process.env.CDS_CHROMIUM_PATH } : { channel: 'chrome' });
  try {
    for (const action of ['idle', 'system', 'deployment', 'keyboard']) {
      const page = await browser.newPage();
      page.setDefaultTimeout(6000);
      const errors: string[] = [];
      page.on('pageerror', e => errors.push(e.message));
      const branch = { id: 'delayed', branch: 'demo', projectId: 'demo', status: 'running',
        services: { api: { status: 'running', profileId: 'api', containerName: 'demo-api', hostPort: 8090 } } };
      const failure = { ...branch, status: 'error', services: { api: { ...branch.services.api, status: 'error' } } };
      let finish!: () => void;
      const response = new Promise<void>(resolve => { finish = resolve; });
      let reads = 0;
      await page.route('**/*', async route => {
        const request = route.request();
        const url = new URL(request.url());
        const api = url.pathname.replace(/^\/_cds\//, '/');
        if (request.resourceType() === 'document') return route.fulfill({ contentType: 'text/html', body:
          '<style>article { padding: 12px }</style><div id="root"></div><script type="module" src="/ui.js"></script>' });
        if (api === '/ui.js') return route.fulfill({ contentType: 'text/javascript', body: bundle.outputFiles[0].text });
        if (api === '/api/projects/demo') return route.fulfill({ json: { id: 'demo', name: 'demo', branchPreview: { mode: 'multi', address: {} } } });
        if (api.endsWith('/service-graph')) return route.fulfill({ json: { graph: { nodes: [], edges: [] } } });
        if (api.endsWith('/container-logs')) return route.fulfill({ json: { logs: 'fixture' } });
        if (api === '/api/branches' && url.searchParams.get('branch')) {
          await response;
          return route.fulfill({ json: { branches: [failure] } });
        }
        if (api === '/api/branches') return route.fulfill({ json: { branches: [branch] } });
        if (api.endsWith('/activity-logs')) {
          reads++;
          return route.fulfill({ json: { logs: [{ id: 'entry', at: '2026-12-18T00:00:00Z', type: 'stop', note: '日志仍可见' }] } });
        }
        return route.fulfill({ json: { entries: [], services: [], logs: [], profiles: [], runs: [], versions: [], failedServices: [] } });
      });
      try {
        await page.goto('https://cds.example.test/branches/demo');
        await page.locator('[data-branch-card-id="delayed"]').click({ position: { x: 3, y: 3 } });
        const dialog = page.getByRole('dialog', { name: '分支详情', exact: true });
        const tabs = dialog.locator('.cds-branch-detail-tabs');
        const system = dialog.getByRole('button', { name: '系统日志', exact: true });
        const deployments = tabs.getByRole('button', { name: '部署与版本', exact: true });
        await deployments.waitFor();
        const diagnosis = page.waitForResponse(r => new URL(r.url()).pathname.endsWith('/failure-diagnosis'));
        if (action === 'system') {
          await tabs.getByRole('button', { name: '日志', exact: true }).click();
          await system.click();
          await dialog.getByText('日志仍可见', { exact: true }).waitFor();
        }
        if (action === 'deployment') await deployments.click();
        if (action === 'keyboard') await deployments.press('Alt+3');
        finish();
        await diagnosis;
        await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
        if (action === 'idle') {
          await system.waitFor();
          expect(await dialog.getByRole('button', { name: '容器日志', exact: true }).evaluate(el => el.classList.contains('font-semibold'))).toBe(true);
        } else if (action === 'system') {
          expect(await dialog.getByText('日志仍可见', { exact: true }).isVisible()).toBe(true);
          expect(reads).toBe(1);
        } else {
          expect(await system.count()).toBe(0);
          expect(await deployments.evaluate(el => el.classList.contains('font-semibold'))).toBe(true);
        }
        expect(errors).toEqual([]);
      } finally {
        finish();
        await page.close();
      }
    }
  } finally {
    await browser.close();
  }
}, 45_000);


it('同一快照的补读保留在途实时事件，断线与重连重新取全量，不继承摘要', async () => {
  const bundle = await buildBranchApp(`
    createRoot(document.getElementById('root')).render(
      <MemoryRouter initialEntries={['/branches/demo']}>
        <ConsoleAuthContext.Provider value={{status:{enabled:true,user:{isSystemOwner:true}},pending:false}}>
          <Routes><Route path="/branches/:projectId" element={<BranchListPage />} /></Routes>
        </ConsoleAuthContext.Provider>
      </MemoryRouter>);
  `);
  const browser = await chromium.launch(process.env.CDS_CHROMIUM_PATH
    ? { executablePath: process.env.CDS_CHROMIUM_PATH } : { channel: 'chrome' });
  const token = 'a'.repeat(64);
  let allowConfirmation!: () => void;
  const pending = new Promise<void>(resolve => { allowConfirmation = resolve; });
  try {
    const page = await browser.newPage();
    page.setDefaultTimeout(8_000);
    const reads: Array<[string | null, string | undefined]> = [], errors: string[] = [];
    page.on('pageerror', e => errors.push(e.message));
    await page.addInitScript(() => {
      sessionStorage.setItem('cds:performance-trace', '1');
      (window as any).starts = [];
      navigator.sendBeacon = (_, body) => {
        if (body instanceof Blob) void body.text().then(raw => {
          const sample = JSON.parse(raw);
          if (sample.kind === 'stream' && sample.stream === 'branches-stream' && sample.phase === 'frame') {
            (window as any).starts.push(sample.startReason);
          }
        });
        return true;
      };
      (window as any).EventSource = class extends EventTarget {
        constructor(url: string) {
          super();
          if (url.includes('/branches/stream')) {
            (window as any).stream = this;
            setTimeout(() => this.dispatchEvent(new MessageEvent('snapshot', { data: '{"branches":[{"id":"first"}]}' })), 1);
          }
        }
        close() {}
      };
    });
    await page.route('**/*', async route => {
      const req = route.request(), url = new URL(req.url()), api = url.pathname.replace(/^\/_cds\//, '/');
      if (req.resourceType() === 'document') return route.fulfill({ contentType: 'text/html', body: '<div id="root"></div><script type="module" src="/ui.js"></script>' });
      if (api === '/ui.js') return route.fulfill({ contentType: 'text/javascript', body: bundle.outputFiles[0].text });
      if (api === '/api/projects/demo') return route.fulfill({ json: { id: 'demo', name: 'demo', branchPreview: { mode: 'multi', address: {} } } });
      if (api === '/api/branches') {
        const condition = req.headers()['x-cds-if-cards-snapshot'];
        const fresh = url.searchParams.get('fresh');
        reads.push([fresh, condition]);
        if (condition) {
          await pending;
          return route.fulfill({ json: { unchanged: true, cardsSnapshot: token } });
        }
        const id = fresh === '1' ? 'recovered' : 'first';
        return route.fulfill({ headers: { 'X-CDS-Cards-Snapshot': token },
          json: { branches: [{ id, projectId: 'demo', branch: id, status: 'stopped', services: {} }] } });
      }
      return route.fulfill({ json: {} });
    });
    await page.goto('https://cds.example.test/branches/demo');
    await page.locator('[data-branch-card-id="first"]').waitFor();
    await expect.poll(() => reads).toEqual([['0', undefined], [null, token]]);
    await page.evaluate(() => (window as any).stream.dispatchEvent(new MessageEvent('branch.created', {
      data: JSON.stringify({ branch: { id: 'new', projectId: 'demo', branch: 'new', status: 'stopped', services: {} } }),
    })));
    const added = page.locator('[data-branch-card-id="new"]');
    await added.waitFor();
    const replied = page.waitForResponse(r => r.request().headers()['x-cds-if-cards-snapshot'] === token);
    allowConfirmation();
    await (await replied).finished();
    await page.evaluate(() => new Promise<void>(done => requestAnimationFrame(() => requestAnimationFrame(() => done()))));
    expect(await added.count()).toBe(1);
    await page.evaluate(() => (window as any).stream.onerror());
    await page.locator('[data-branch-card-id="recovered"]').waitFor();
    expect(reads.slice(2)).toEqual([[null, undefined], ['1', undefined]]);
    await expect.poll(() => page.evaluate(() => (window as any).starts)).toEqual(['initial', 'transport']);
    expect(await added.count()).toBe(0);
    expect(errors).toEqual([]);
  } finally { allowConfirmation(); await browser.close(); }
}, 30_000);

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

it('归档行无需打开详情即可按服务端口过滤、核对退役项和返回分支', async () => {
  const bundle = await buildBranchApp(`
    createRoot(document.getElementById('root')).render(
      <MemoryRouter initialEntries={['/branches/demo']}>
        <ConsoleAuthContext.Provider value={{status:{enabled:true,user:{isSystemOwner:true}},pending:false}}>
          <Routes><Route path="/branches/:projectId" element={<BranchListPage />} /></Routes>
        </ConsoleAuthContext.Provider>
      </MemoryRouter>);
  `);
  const browser = await chromium.launch(process.env.CDS_CHROMIUM_PATH
    ? { executablePath: process.env.CDS_CHROMIUM_PATH } : { channel: 'chrome' });
  try {
    const page = await browser.newPage();
    page.setDefaultTimeout(8_000);
    const errors: string[] = [], writes: string[] = [], views: string[] = [];
    page.on('pageerror', error => errors.push(error.message));
    const base = { projectId: 'demo', createdAt: '2026-01-01T10:00:00Z', status: 'idle', services: {} };
    const archive = { archivedAt: '2026-01-02T10:00:00Z', retireAt: '2099-01-01T00:00:00Z', reason: '历史验收' };
    await page.route('**/*', route => {
      const req = route.request();
      const url = new URL(req.url());
      const api = url.pathname.replace(/^\/_cds\//, '/');
      if (req.resourceType() === 'document') return route.fulfill({ contentType: 'text/html', body: '<div id="root"></div><script type="module" src="/ui.js"></script>' });
      if (api === '/ui.js') return route.fulfill({ contentType: 'application/javascript', body: bundle.outputFiles[0].text });
      if (req.method() !== 'GET' && api.startsWith('/api/branches')) writes.push(api);
      if (api === '/api/projects/demo') return route.fulfill({ json: { id: 'demo', name: 'demo', branchPreview: { mode: 'multi', address: {} } } });
      if (api === '/api/branches') {
        views.push(url.searchParams.get('archives') ?? '');
        return route.fulfill({ json: { branches: [
          { ...base, id: 'latest', branch: 'latest' },
          { ...base, id: 'other', branch: 'earlier', archive },
          { ...base, id: 'old', branch: 'archived', archive, services: { web: { profileId: 'web', status: 'stopped', hostPort: 18100, containerName: 'web' } },
            retirementNeedsDeploy: true, retirementSnapshotPreserved: true, retiredExtraProfileIds: ['retired-web'] },
        ] } });
      }
      return route.fulfill({ json: {} });
    });
    await page.goto('http://cds.test/branches/demo');
    const active = page.locator('[data-branch-card-id="latest"]');
    await active.waitFor();
    await page.getByLabel('更多分支操作').first().click();
    await page.getByText(/^归档 2$/).first().click();
    const card = page.locator('[data-archived-branch-id="old"]');
    await card.waitFor();
    await page.getByLabel('即时过滤当前分支列表').first().fill(':18100');
    await page.locator('[data-archived-branch-id="other"]').waitFor({ state: 'detached' });
    await card.locator('summary').click();
    await card.getByText('retired-web').waitFor();
    expect(await card.innerText()).toContain('按当前配置完整部署');
    await page.getByLabel('即时过滤当前分支列表').first().fill('');
    await page.getByRole('button', { name: '返回分支' }).click();
    await active.waitFor();
    expect(views[0]).toBe('rows');
    expect(writes).toEqual([]);
    expect(errors).toEqual([]);
  } finally { await browser.close(); }
}, 30_000);

it('基础设施实时刷新出错仍可操作，清理部分失败不报全部删除或反复重试', async () => {
  const bundle = await buildBranchApp(`
    createRoot(document.getElementById('root')).render(
      <MemoryRouter initialEntries={['/branches/demo']}>
        <ConsoleAuthContext.Provider value={{status:{enabled:true,user:{isSystemOwner:true}},pending:false}}>
          <Routes><Route path="/branches/:projectId" element={<BranchListPage />} /></Routes>
        </ConsoleAuthContext.Provider>
      </MemoryRouter>);
  `);
  const browser = await chromium.launch(process.env.CDS_CHROMIUM_PATH
    ? { executablePath: process.env.CDS_CHROMIUM_PATH } : { channel: 'chrome' });
  try {
    const page = await browser.newPage();
    page.setDefaultTimeout(8_000);
    const errors: string[] = [], writes: string[] = [];
    page.on('pageerror', error => errors.push(error.message));
    const base = { projectId: 'demo', createdAt: '2026-01-01T10:00:00Z', status: 'idle', services: {} };
    await page.route('**/*', route => {
      const req = route.request();
      const url = new URL(req.url());
      const api = url.pathname.replace(/^\/_cds\//, '/');
      if (req.resourceType() === 'document') return route.fulfill({ contentType: 'text/html', body: '<div id="root"></div><script type="module" src="/ui.js"></script>' });
      if (api === '/ui.js') return route.fulfill({ contentType: 'application/javascript', body: bundle.outputFiles[0].text });
      if (req.method() !== 'GET' && api.startsWith('/api/branches')) writes.push(api);
      if (api === '/api/projects/demo') return route.fulfill({ json: { id: 'demo', name: 'demo', branchPreview: { mode: 'multi', address: {} } } });
      if (api === '/api/branches/stream') return route.fulfill({ status: 503, body: '' });
      if (api === '/api/infra' && url.searchParams.get('live') === 'true') {
        return route.fulfill({ status: 503, json: { error: '读取运行清单失败', code: 'runtime.inventory_unavailable' } });
      }
      if (api === '/api/branches/cleanup-damaged-containers') {
        return route.fulfill({ json: { ok: false, removedCount: 1, failedCount: 1, code: 'runtime.cleanup_incomplete' } });
      }
      if (api === '/api/branches') {
        return route.fulfill({ json: { branches: [{ ...base, id: 'latest', branch: 'latest', status: 'error', services: {
          api: { profileId: 'api', status: 'error', containerName: 'api', hostPort: 18100 },
          web: { profileId: 'web', status: 'error', containerName: 'web', hostPort: 18101 },
          busy: { profileId: 'busy', status: 'stopping', containerName: 'busy', hostPort: 18102 },
          serving: { profileId: 'serving', status: 'error', containerName: 'a', hostPort: 18103, servingRuntime: { containerName: 'a', hostPort: 18103 } },
          retained: { profileId: 'retained', status: 'stopped', containerName: 'b', hostPort: 18104, retainedRuntimes: [{ containerName: 'earlier', hostPort: 19032 }] },
          pending: { profileId: 'pending', status: 'error', containerName: 'c', hostPort: 18105, pendingRuntime: { containerName: 'next', hostPort: 19033 } },
        } }] } });
      }
      return route.fulfill({ json: {} });
    });
    await page.goto('http://cds.test/branches/demo');
    const active = page.locator('[data-branch-card-id="latest"]');
    await active.waitFor();
    await page.getByLabel('重新拉取(SSE 已中断)').first().click();
    await page.getByText('基础设施刷新失败，已保留上次状态。请稍后重试。', { exact: true }).waitFor();
    expect(await active.isVisible()).toBe(true);
    await page.getByLabel('更多分支操作').first().click();
    const item = page.getByText(/^清理损坏的 \d+$/).first();
    await item.waitFor();
    expect((await item.textContent())?.trim()).toBe('清理损坏的 2');
    await item.click();
    await page.getByText('已清理 1 个，另有 1 个未能确认，已保留记录。请在运维活动中核对。', { exact: true }).waitFor();
    expect(writes).toEqual(['/api/branches/cleanup-damaged-containers']);
    expect(await active.isVisible()).toBe(true);
    expect(errors).toEqual([]);
  } finally { await browser.close(); }
}, 30_000);
