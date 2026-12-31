import path from 'node:path';
import { readFile } from 'node:fs/promises';
import { build } from 'esbuild';
import { chromium, type Page } from 'playwright';
import { expect, it } from 'vitest';

async function observeLiterary(source: (activity?: boolean) => object, inspect: (page: Page) => Promise<void>) {
  const bundle = await build({
    stdin: { resolveDir: path.resolve('web'), loader: 'tsx', contents: `
      import { createRoot } from 'react-dom/client';
      import { LiteraryPerception } from './src/pages/status/LiteraryPerception';
      createRoot(document.getElementById('root')).render(<LiteraryPerception source={window.source} />);
    ` },
    alias: { '@': path.resolve('web/src') }, define: { 'process.env.NODE_ENV': '"production"' },
    loader: { '.css': 'empty' }, format: 'iife', jsx: 'automatic', bundle: true, write: false,
  });
  const browser = await chromium.launch(process.env.CDS_CHROMIUM_PATH
    ? { executablePath: process.env.CDS_CHROMIUM_PATH } : { channel: 'chrome' });
  try {
    const page = await browser.newPage({ reducedMotion: 'reduce' });
    page.setDefaultTimeout(6000);
    const errors: string[] = [];
    page.on('pageerror', err => errors.push(err.message));
    await page.route('**/*', route => route.request().isNavigationRequest()
      ? route.fulfill({ contentType: 'text/html', body: '<div id="root"></div>' })
      : route.fulfill({ json: { perception: source(new URL(route.request().url()).searchParams.get('activity') === '1') } }));
    await page.goto('http://localhost/status');
    // Canvas gradients require the same color tokens as the installed CDS page.
    const theme = await readFile('web/src/index.css', 'utf8');
    const colors = theme.match(/--(?:info|ok|warn|bad|muted-foreground):[^;]+;/g);
    await page.addStyleTag({ content: ':root{' + colors?.join('') + '}' });
    await page.addStyleTag({ content: await readFile('web/src/pages/status/literary-perception.css', 'utf8') });
    await page.evaluate(data => { Object.assign(window, { source: data }); }, source());
    await page.addScriptTag({ content: bundle.outputFiles[0].text });
    await page.getByRole('button', { name: '打开感知系统文学创作关系图' }).click();
    await inspect(page);
    expect(errors).toEqual([]);
  } finally {
    await browser.close();
  }
}

it('静态盘查可从新任务回到缺失核验的原任务，不误报新任务失败', async () => {
  const now = Date.now();
  const stages = ['request', 'save', 'verify', 'readback'];
  const events = [1, 4].flatMap(task => stages.filter(s => task !== 1 || s !== 'verify').map((stage, i) =>
    ({ task, stage, at: now - (task === 1 ? 34000 : 1000) + i, outcome: 'ok', reason: 'ok' })));
  const lane = { signal: 'literary.draft', origin: 'business', flow: 'draft', tasks: 2, pending: 1,
    complete: 1, events, last: null, stages: stages.map(stage => ({ stage, ok: stage === 'verify' ? 1 : 2, fail: 0, unknown: 0 })) };
  const source = { generatedAt: now, expiresAt: now + 180000, cases: [],
    literary: { feed: 'ok', windowMs: 900000, at: now, lanes: [lane] } };
  await observeLiterary(() => source, async page => {
    const heading = page.locator('.lf-hero h2');
    expect(await heading.innerText()).toContain('保存结果与回读一致');
    await page.getByRole('button', { name: '查看任务 #1 的核验缺口' }).click();
    await page.locator('.lf-inspector', { hasText: '本次无观测' }).waitFor();
    expect(await heading.innerText()).toContain('写后核验迟迟未到');
    expect(await page.getByLabel('查看同一任务').inputValue()).toBe('1');
    expect(await page.locator('.lf-metric strong').textContent()).toContain('3 / 4');
    await page.getByRole('button', { name: '返回实时处置' }).click();
    await page.locator('.lf-hero h2', { hasText: '保存结果与回读一致' }).waitFor();
    expect(await page.getByLabel('查看同一任务').inputValue()).toBe('');
  });
}, 30_000);

it('分别核对立案、告警实收和接手时刻，不把核验间隔、恢复或其它任务当提前量', async () => {
  const now = Date.now(), id = 'b'.repeat(12), signal = 'literary.probe';
  const tasks = [1, 8].map(task => ({
    signal, task, complete: false, ...(task === 1 && { incident: id }),
    samples: [[now - 8000, 'verify', 'fail', 'content_mismatch'], [now - 3000, 'readback', 'fail', 'content_mismatch']],
  }));
  const lane = {
    signal, origin: 'probe', flow: 'creation', tasks: 2, complete: 0, pending: 0,
    stages: ['request', 'route', 'firstToken', 'stream', 'save', 'verify', 'readback'].map(stage =>
      ({ stage, ok: 0, fail: ['verify', 'readback'].includes(stage) ? 2 : 0, unknown: 0 })),
    events: tasks.flatMap(task => task.samples.map(([at, stage, outcome, reason]) => ({ task: task.task, at, stage, outcome, reason }))),
    last: { id, opened: now - 7000, closed: null, taken: true, takenAt: now - 1000, deliveries: [
      { kind: 'alert', role: 'primary', status: 'accepted', acceptedAt: now - 6500, receivedAt: null },
      { kind: 'alert', role: 'backup', status: 'received', acceptedAt: now - 3500, receivedAt: now - 2900 },
      { kind: 'recovery', role: 'primary', status: 'received', acceptedAt: now - 4500, receivedAt: now - 4200 },
    ] },
  };
  const source = () => ({ generatedAt: now, expiresAt: now + 180000,
    cases: [{ id, state: 'failed', taken: true, title: '文学创作 · 回读异常', evidence: '读写不一致。' }],
    literary: { feed: 'ok', windowMs: 900000, at: now, lanes: [lane], activity: { tasks, runs: [] } } });
  await observeLiterary(source, async page => {
    const hero = page.locator('.lf-metric'), duty = page.getByLabel('链路值班处置');
    expect(await hero.innerText()).toContain('写后核验早于异常回读');
    expect(await duty.innerText()).not.toContain('与异常回读相比');
    await duty.getByRole('button', { name: '查看触发任务 #1' }).click();
    expect(await hero.innerText()).toContain('立案早于异常回读');
    expect(await hero.innerText()).toContain('4.000');
    expect(await hero.innerText()).toContain('客户提前量未知');
    expect(await duty.innerText()).toContain('首次实收晚 0.100 秒 · 接手晚 2.000 秒');
    lane.last.opened = now - 2700;
    await hero.getByText('立案晚于异常回读').waitFor();
    expect(await duty.innerText()).not.toContain('首次实收');
  });
}, 30_000);

it('日志缺口期间保留明确的回读异常，不把后续任务当成触发任务或恢复', async () => {
  const now = Date.now(), id = 'd'.repeat(12), signal = 'literary.probe-draft';
  const names = ['request', 'save', 'verify', 'readback'];
  const tasks = [1, 5].map(task => ({
    signal, task, complete: task === 5, ...(task === 1 && { incident: id }),
    samples: names.map((stage, i) => [now - 8000 + task * 1000 + i, stage, ...(task === 1 && i === 3
      ? ['fail', 'content_mismatch'] : ['ok', 'ok'])]),
  }));
  const lane = {
    signal, origin: 'probe', flow: 'draft', tasks: 2, complete: 1, pending: 0,
    stages: names.map(stage => ({ stage, ok: stage === 'readback' ? 1 : 2, fail: stage === 'readback' ? 1 : 0, unknown: 0 })),
    events: tasks.flatMap(task => task.samples.map(([at, stage, outcome, reason]) => ({ task: task.task, at, stage, outcome, reason }))),
    last: { id, opened: now - 6000, closed: null, taken: false, deliveries: [] },
  };
  await observeLiterary(() => ({ generatedAt: now, expiresAt: now + 180000,
    cases: [{ id, state: 'failed', taken: false, title: '草稿 · 刷新回读异常', evidence: '保存成功，回读正文不一致。' }],
    literary: { feed: 'partial', issue: 'loss', windowMs: 900000, at: now, lanes: [lane], activity: { tasks, runs: [] } } }),
  async page => {
    const hero = page.locator('.lf-hero');
    expect(await page.locator('.lf-launch').getAttribute('data-state')).toBe('failed');
    expect(await page.locator('.lf-launch').textContent()).toContain('刷新回读异常');
    expect(await hero.innerText()).toContain('部分信号未能接收');
    expect(await hero.innerText()).not.toContain('保存结果与回读一致');
    await page.getByText('查看触发任务 #1').click();
    expect(await hero.innerText()).toContain('刷新回读');
    expect(await hero.innerText()).toContain('采集不完整');
    expect(await hero.innerText()).not.toContain('立案早于');
    expect(await page.locator('.lf-body').getAttribute('data-tone')).toBe('failed');
  });
}, 30_000);

it('接手与新证据同时到达，刷新后保留冲突提示且不替值班人重试', async () => {
  const now = Date.now(), id = 'a'.repeat(12);
  const posted: number[] = [];
  const source = () => {
    const taken = posted.length === 2;
    const state = posted.length ? 'failed' : 'warn';
    const events = [{ task: 1, stage: 'verify', outcome: 'fail', reason: 'content_mismatch', at: now - 1 }];
    const lane = {
      signal: 'literary.creation', origin: 'business', flow: 'creation', tasks: 1, pending: 0, complete: 0, events,
      last: { id, opened: now - 100, closed: null, deliveries: [], taken },
      stages: ['request', 'route', 'firstToken', 'stream', 'save', 'verify', 'readback'].map(stage =>
        ({ stage, ok: 0, fail: Number(stage === 'verify'), unknown: 0 })),
    };
    return { generatedAt: now, expiresAt: now + 180000, canRespond: true,
      cases: [{ id, state, title: '文学创作 · 正文不一致', taken, action: '核对原稿', openedAt: now - 100,
        evidence: posted.length ? '刷新回读再次发现差异。' : '写后核验发现差异。', observedAt: posted.length ? now : now - 1 }],
      literary: { feed: 'ok', windowMs: 900000, at: now, lanes: [lane] } };
  };
  await observeLiterary(source, async page => {
    await page.route('**/api/uptime/perception/respond', route => {
      posted.push(route.request().postDataJSON().observedAt);
      return posted.length === 1
        ? route.fulfill({ status: 409, json: { error: 'internal detail' } })
        : route.fulfill({ json: { recorded: true } });
    });
    const take = page.getByRole('button', { name: '接手核查' });
    await take.click();
    const duty = page.getByLabel('链路值班处置');
    await duty.getByText('刷新回读再次发现差异。').waitFor();
    await duty.getByText('本次登记未生效。', { exact: false }).waitFor();
    expect(await duty.innerText()).not.toContain('internal detail');
    expect(posted).toEqual([now - 1]);
    await take.click();
    await duty.getByText('已接手').waitFor();
    expect(posted).toEqual([now - 1, now]);
    expect(await duty.innerText()).not.toContain('本次登记未生效');
  });
}, 30_000);

it('任务与链路分开判定，轮询不串单，核验未知、缺路由与移出窗口各有说明', async () => {
  const now = Date.now();
  const stages = ['request', 'route', 'firstToken', 'stream', 'save', 'verify', 'readback'];
  const signal = 'literary.creation';
  const id = 'a'.repeat(12);
  const task = (n: number) => stages.flatMap((stage, i) => {
    if (n === 1 && stage === 'readback' || n === 7 && i > 0 || n === 20 && stage === 'route') return [];
    const outcome = stage !== 'verify' ? 'ok' : n === 1 ? 'fail' : n === 13 ? 'unknown' : 'ok';
    const reason = outcome === 'fail' ? 'content_mismatch' : outcome === 'unknown' ? 'read_error' : 'ok';
    return [{ task: n, stage, at: now - 7000 + n * 100 + i, outcome, reason }];
  });
  let ids = [1, 7];
  const source = (activity = false) => {
    const events = ids.flatMap(task);
    const last = { id, opened: now - 5000, taken: false, closed: null, deliveries: [] };
    const lane = {
      signal, origin: 'business', flow: 'creation', tasks: ids.length, pending: 0,
      complete: Number(ids.includes(20)), events, last, stages: stages.map(stage => {
        const count = (outcome: string) => events.filter(e => e.stage === stage && e.outcome === outcome).length;
        return { stage, ok: count('ok'), fail: count('fail'), unknown: count('unknown') };
      }),
    };
    const tasks = ids.map(n => ({ task: n, signal, complete: n === 20, ...(n === 1 && { incident: id }),
      samples: task(n).map(e => [e.at, e.stage, e.outcome, e.reason]) }));
    return {
      generatedAt: now, expiresAt: now + 180000, cases: [{ id, state: 'warn', title: '文学创作 · 写后核验异常',
        evidence: '保存已返回成功，写后核验时正文与写入时不一致。', action: '核对版本与正文。' }],
      literary: { feed: 'ok', windowMs: 900000, at: now, lanes: [lane], ...(activity && { activity: { tasks, runs: [] } }) },
    };
  };
  await observeLiterary(source, async page => {
    const body = page.locator('.lf-body');
    const hero = body.locator('.lf-hero');
    const duty = page.getByLabel('链路值班处置');
    expect(await hero.innerText()).toContain('任务 #7');
    expect(await hero.innerText()).toContain('等待模型输出');
    expect(await hero.innerText()).not.toContain('写后核验异常');
    expect(await hero.locator('.lf-metric strong').innerText()).toContain('1 / 7');
    expect(await duty.innerText()).toContain('风险预告 · 写后核验异常');
    await duty.getByRole('button', { name: '查看触发任务 #1' }).click();
    expect(await hero.innerText()).toContain('写后核验 · 正文不一致');
    expect(await page.getByLabel('查看同一任务').inputValue()).toBe('1');
    ids = [7, 13];
    await hero.getByText('所选任务已移出观测窗口').waitFor();
    expect(await page.getByLabel('查看同一任务').inputValue()).toBe('1');
    expect(await duty.getByText('查看触发任务 #1').count()).toBe(0);
    await duty.getByRole('button', { name: '返回实时处置' }).click();
    await hero.getByText('写后核验 · 读取失败').waitFor();
    expect(await body.getAttribute('data-tone')).toBe('none');
    await page.getByRole('button', { name: /写后核验.*读取失败/ }).click();
    expect(await body.locator('.lf-inspector').innerText()).toContain('任务 13');
    expect(await hero.innerText()).toContain('6 通过 · 0 异常 · 1 未知');
    expect(await body.innerText()).toContain('结果未知 1 条');
    ids = [7, 13, 20];
    await hero.getByText('保存结果与回读一致').waitFor();
    expect(await hero.innerText()).toContain('模型路由未观测');
    expect(await hero.locator('.lf-metric strong').innerText()).toContain('6 / 7');
    expect(await duty.innerText()).toContain('风险预告 · 写后核验异常');
    expect(await body.innerText()).not.toContain('已恢复');
  });
}, 30_000);

// The parent refreshes at 30 s. The open dialog also reads a much smaller view.
async function serveMonitor(page: Page) {
  const calls: string[] = [];
  await page.route('**/*', async route => {
    const request = route.request();
    if (request.isNavigationRequest()) return route.fulfill({ contentType: 'text/html', body: '<div id="root"></div>' });
    const url = new URL(request.url());
    calls.push(request.method() + ' ' + url.pathname + url.search);
    if (url.pathname !== '/api/uptime/perception' || request.method() !== 'GET') return route.abort();
    const json = await page.evaluate(() => (window as unknown as { reading: object }).reading);
    await route.fulfill({ json });
  });
  await page.goto('http://localhost/status');
  return calls;
}

it('只读详情跟上其他进程的接手和核查，关闭后停止请求，不授予处置权限', async () => {
  const bundle = await build({
    stdin: { resolveDir: path.resolve('web'), loader: 'tsx', contents: `
      import { createRoot } from 'react-dom/client';
      import { PerceptionPanel } from './src/pages/status/PerceptionPanel';
      const target = { id: 'preview', projectId: 'cds-self-monitor', environment: 'production', overviewIncluded: true };
      const item = { ...target, id: 'a1b2c3d4e5f6', state: 'check', title: '预览进度曾断连',
        observedAt: 1, openedAt: 1, targetIds: [target.id], facts: [], taken: false };
      const summary = { perception: { generatedAt: 10, expiresAt: 180010, cases: [item] } };
      window.reading = structuredClone(summary);
      createRoot(document.getElementById('root')).render(
        <PerceptionPanel summary={summary} targets={[target]} now={10} onOpen={() => {}} />);
    ` },
    alias: { '@': path.resolve('web/src') }, define: { 'process.env.NODE_ENV': '"production"' },
    loader: { '.css': 'empty' }, format: 'iife', jsx: 'automatic', bundle: true, write: false,
  });
  const browser = await chromium.launch(process.env.CDS_CHROMIUM_PATH
    ? { executablePath: process.env.CDS_CHROMIUM_PATH } : { channel: 'chrome' });
  try {
    const page = await browser.newPage({ reducedMotion: 'reduce' });
    page.setDefaultTimeout(5500);
    const calls = await serveMonitor(page);
    await page.addScriptTag({ content: bundle.outputFiles[0].text });
    const open = page.getByRole('button', { name: '查看感知系统研判' });
    await open.waitFor();
    expect(calls).toEqual([]);
    await open.click();
    const action = page.locator('.pc-next');
    await action.filter({ hasText: '待接手' }).waitFor();
    expect(await action.getByRole('button').count()).toBe(0);
    const change = (patch: object) => page.evaluate(p => {
      const { reading } = window as unknown as { reading: { perception: { cases: object[]; canRespond?: boolean } } };
      Object.assign(reading.perception.cases[0], p);
      // A newer detail response alone must not enable an action in a read-only overview.
      if ('review' in p) reading.perception.canRespond = true;
    }, patch);
    await change({ taken: true, work: 'verify' });
    await action.filter({ hasText: '已接手' }).waitFor();
    await change({ review: 'incomplete' });
    await action.filter({ hasText: '已核查，待补证据' }).waitFor();
    expect(await action.getByRole('button').count()).toBe(0);
    await page.keyboard.press('Escape');
    await page.getByRole('dialog').waitFor({ state: 'detached' });
    const atClose = calls.length;
    expect(atClose).toBeGreaterThanOrEqual(2);
    await page.waitForTimeout(1600);
    expect(calls).toEqual(Array(atClose).fill('GET /api/uptime/perception'));
  } finally {
    await browser.close();
  }
}, 25_000);

it('轮询保留正在看的事件，事件消失或摘要过期后不换单、不自动重开', async () => {
  const bundle = await build({
    stdin: {
      resolveDir: path.resolve('web'), loader: 'tsx', contents: `
        import { createRoot } from 'react-dom/client';
        import { PerceptionPanel } from './src/pages/status/PerceptionPanel';
        const root = createRoot(document.getElementById('root'));
        const scope = { projectId: 'prd-agent', environment: 'production' };
        const targets = ['A', 'B'].map(id => ({ ...scope, id, overviewIncluded: true }));
        window.refresh = (ids, now = 1) => {
          const cases = ids.map(id => ({ ...scope, id, title: '事件' + id, state: 'warn',
            targetIds: [id], facts: [], observedAt: 1, openedAt: 1 }));
          const summary = { perception: { generatedAt: 1, expiresAt: 100, cases } };
          window.reading = summary;
          root.render(<PerceptionPanel summary={summary} targets={targets} now={now}
            onOpen={id => { document.title = id; }} />);
        };
        window.verify = (confirmed, stuck = false) => {
          const target = { ...targets[0], projectId: 'cds-self-monitor',
            healthCheck: { componentId: stuck ? 'deploy.stuck' : 'deploy.artifact-verification-stalled' } };
          const item = { ...target, title: '部署镜像核验停滞', state: 'failed', targetIds: [target.id],
            facts: [], openedAt: 1000, observedAt: 61000, trail: { firstState: 'warn',
            firstEvidence: '核验未推进', firstFailureAt: confirmed ? 61000 : undefined } };
          const summary = { perception: { generatedAt: 62000, expiresAt: 180000, cases: [item],
            buildFollowup: { observed: 5, failed: 1, running: 1, pending: 3, cancelled: 0, wait: 1, artifact: 0 } } };
          window.reading = summary;
          root.render(<PerceptionPanel summary={summary} targets={[target]} now={62000} onOpen={() => {}} />);
        };
        window.refresh(['A','B']);
      `,
    },
    alias: { '@': path.resolve('web/src') }, define: { 'process.env.NODE_ENV': '"production"' },
    loader: { '.css': 'empty' }, format: 'iife', jsx: 'automatic', bundle: true, write: false,
  });
  const browser = await chromium.launch(process.env.CDS_CHROMIUM_PATH
    ? { executablePath: process.env.CDS_CHROMIUM_PATH } : { channel: 'chrome' });
  try {
    const page = await browser.newPage();
    page.setDefaultTimeout(5000);
    await serveMonitor(page);
    await page.addScriptTag({ content: bundle.outputFiles[0].text });
    const open = page.getByRole('button', { name: '查看感知系统研判' });
    const modal = page.getByRole('dialog');
    const refresh = (ids: string[], now = 1) => page.evaluate(([ids, now]) => {
      (window as unknown as { refresh: (ids: string[], now: number) => void }).refresh(ids, now);
    }, [ids, now] as const);
    await open.click();
    const heading = modal.locator('.pc-detail h2');
    await heading.waitFor();
    await refresh(['B', 'A']);
    await page.locator('.pc-strip strong', { hasText: '事件B' }).waitFor();
    expect(await heading.innerText()).toBe('事件A');
    await refresh(['B']);
    await modal.waitFor({ state: 'detached' });
    await open.click();
    expect(await heading.innerText()).toBe('事件B');
    await refresh(['B'], 100);
    await page.getByRole('status').waitFor();
    expect(await modal.count()).toBe(0);
    await refresh(['A', 'B']);
    await open.waitFor();
    expect(await modal.count()).toBe(0);
    await open.click();
    await modal.getByRole('button', { name: '查看原监控项' }).click();
    expect(await page.title()).toBe('A');
    const verify = (confirmed: boolean) => page.evaluate(value => {
      (window as unknown as { verify: (confirmed: boolean) => void }).verify(value);
    }, confirmed);
    await verify(false);
    await page.locator('.pc-strip strong', { hasText: '部署镜像核验停滞' }).waitFor();
    await open.click();
    await heading.waitFor();
    expect(await page.locator('.pc-lead').count()).toBe(0);
    await verify(true);
    expect(await page.locator('.pc-lead').innerText()).toContain('比核验监控首次报红早 1 分 0 秒');
    await page.evaluate(() => {
      (window as unknown as { verify: (confirmed: boolean, stuck: boolean) => void }).verify(true, true);
    });
    await page.locator('.pc-lead', { hasText: '比部署监控首次报红早 1 分 0 秒' }).waitFor();
    expect(await page.locator('.pc-builds').innerText()).toContain('阶段等待超时 1');
    await verify(false);
    await page.locator('.pc-lead').waitFor({ state: 'detached' });
    expect(await page.locator('.pc-builds').count()).toBe(0);
  } finally {
    await browser.close();
  }
}, 30_000);

it('多次交接按可用宽度排列，合计与未匹配数保持单行可读', async () => {
  const bundle = await build({
    stdin: {
      resolveDir: path.resolve('web'), loader: 'tsx', contents: `
        import { createRoot } from 'react-dom/client';
        import { PerceptionPanel } from './src/pages/status/PerceptionPanel';
        const scope = { projectId: 'cds-self-monitor', environment: 'production' };
        const targets = [{ ...scope, id: 'A', overviewIncluded: true }];
        const incident = { ...scope, id: 's', state: 'check', title: '断连', observedAt: 1, openedAt: 1,
          targetIds: ['A'], facts: [], unmatched: 3,
          bursts: Array.from({ length: 13 }, (_, i) => ({ at: (i + 1) * 60000, count: 200 })) };
        const summary = { perception: { generatedAt: 1, expiresAt: 100, cases: [incident] } };
        window.reading = summary;
        createRoot(document.getElementById('root')).render(
          <PerceptionPanel summary={summary} targets={targets} now={1} onOpen={() => {}} />);
      `,
    },
    alias: { '@': path.resolve('web/src') }, define: { 'process.env.NODE_ENV': '"production"' },
    loader: { '.css': 'empty' }, format: 'iife', jsx: 'automatic', bundle: true, write: false,
  });
  const browser = await chromium.launch(process.env.CDS_CHROMIUM_PATH
    ? { executablePath: process.env.CDS_CHROMIUM_PATH } : { channel: 'chrome' });
  try {
    const page = await browser.newPage({ reducedMotion: 'reduce' });
    page.setDefaultTimeout(5000);
    await serveMonitor(page);
    await page.addStyleTag({ content: '*{box-sizing:border-box;margin:0;padding:0}' +
      await readFile(path.resolve('web/src/pages/status/perception-panel.css'), 'utf8') });
    await page.addScriptTag({ content: bundle.outputFiles[0].text });
    await page.getByRole('button', { name: '查看感知系统研判' }).click();
    const labels = page.locator('.pc-bursts li b');
    await labels.first().waitFor();
    for (const width of [320, 1440]) {
      await page.setViewportSize({ width, height: 800 });
      // Chromium can report the new viewport while the container query still has the old grid.
      await page.evaluate(() => new Promise<void>(done => requestAnimationFrame(() => requestAnimationFrame(() => done()))));
      const values = await labels.evaluateAll(labels => labels.map(el => {
        const range = document.createRange();
        range.selectNodeContents(el);
        const box = el.getBoundingClientRect();
        return { left: box.left, top: box.top, count: Number(el.textContent), lines: range.getClientRects().length };
      }));
      expect(values.map(v => v.count)).toEqual([1400, 200, 200, 200, 200, 200, 200, 3]);
      const axis = width === 320 ? 'top' : 'left';
      expect(values.every((v, i) => v.lines === 1 && (!i || v[axis] > values[i - 1][axis]))).toBe(true);
    }
  } finally {
    await browser.close();
  }
}, 30_000);
