import path from 'node:path';
import { build } from 'esbuild';
import { chromium } from 'playwright';
import { expect, it } from 'vitest';

it('调度器只读执行状态，按需单独盘点，旧执行记录与迟到的响应不能解锁回收', async () => {
  const bundle = await build({
    stdin: { resolveDir: path.resolve('web'), loader: 'tsx', contents: `
      import { createRoot } from 'react-dom/client';
      import { AcceptanceRetentionPanel } from './src/pages/cds-settings/components/AcceptanceRetentionPanel';
      import { ImageCachePanel } from './src/pages/cds-settings/components/ImageCachePanel';
      const root = createRoot(document.getElementById('root'));
      window.showPanels = key => root.render(<main key={key}><AcceptanceRetentionPanel/><ImageCachePanel/></main>);
    ` },
    define: { 'process.env.NODE_ENV': '"production"', 'import.meta.env': '{}' },
    alias: { '@': path.resolve('web/src') }, jsx: 'automatic', loader: { '.css': 'empty', '.svg': 'dataurl' },
    bundle: true, write: false,
  });
  const browser = await chromium.launch(process.env.CDS_CHROMIUM_PATH
    ? { executablePath: process.env.CDS_CHROMIUM_PATH } : { channel: 'chrome' });
  let resume!: () => void;
  const blocked = new Promise<void>(resolve => { resume = resolve; });
  try {
    const page = await browser.newPage({ viewport: { width: 390, height: 844 }, serviceWorkers: 'block' });
    page.setDefaultTimeout(5000);
    const seen: string[] = [];
    const writes: string[] = [];
    const errors: string[] = [];
    let imageReads = 0;
    let running = true;
    let stopDenied = true;
    let taskId = 'a'.repeat(32);
    let changeDuringPreview = false;
    let taskActive = false;
    let malformed = false;
    let disposed = false;
    const stopIds: string[] = [];
    let deny = false;
    const images = '/janitor/tasks/images', tasks = '/janitor/tasks';
    const done = { scanStatus: 'complete', canExecute: true, counts: {}, held: [], removed: [], failed: [] };
    const state = (active: boolean) => ({
      canExecute: true, canAdopt: true, execution: {
        id: 'a'.repeat(32), startedAt: '2026-06-01T00:00:00.000Z',
        status: active ? 'running' : 'completed', report: active ? undefined : done,
      },
    });
    page.on('pageerror', error => errors.push(error.message));
    await page.route('**/*', async route => {
      const req = route.request(), u = new URL(req.url());
      if (u.origin !== 'https://cds.example.test') return route.abort();
      if (u.pathname === '/') return route.fulfill({ contentType: 'text/html', body: '<div id="root"></div>' });
      const key = u.pathname.replace(/^.*\/api\//, '/');
      if (!key.startsWith(tasks)) return route.abort();
      seen.push(key);
      if (req.method() !== 'GET') {
        writes.push(key);
        if (key === images + '/cancel') {
          stopIds.push(req.postDataJSON().id);
          if (stopDenied) return route.fulfill({ status: 409, json: { error: '停止请求未确认' } });
          running = false;
          return route.fulfill({ json: { cancelled: true } });
        }
        if (key === tasks + '/data-cases/case/confirm') {
          disposed = true;
          return route.fulfill({ json: { ok: true } });
        }
        if (key === tasks + '/reconcile') {
          taskActive = true;
          const active = state(true);
          active.execution.id = taskId;
          return route.fulfill({ json: active });
        }
        return route.abort();
      }
      if (key === tasks + '/state') {
        const next = state(taskActive);
        next.execution.id = taskId;
        return route.fulfill({ json: malformed ? { canExecute: true } : next });
      }
      if (key === images + '/state') return route.fulfill({ json: state(running) });
      if (key === tasks + '/data-cases') return route.fulfill({ json: {
        cases: disposed ? [] : [{ id: 'case', projectId: 'project', dataIdentity: 'isolated-test', status: 'needs-owner' }],
      } });
      if (key === tasks) {
        if (changeDuringPreview) taskId = 'b'.repeat(32);
        return route.fulfill({ json: { ...done, canExecute: !deny, tasks: [], filesystems: [] } });
      }
      if (key === images) {
        if (++imageReads === 1) { await blocked; return route.fulfill({ json: done }).catch(() => {}); }
        return route.fulfill({ json: { ...done, scanStatus: 'partial', catalogError: 'docker-query-timeout',
          canExecute: false, batchCoverage: { inspected: 4, catalog: 235 }, counts: { unknown: 82 },
          pullReservations: [{ identity: 'a', image: 'test/old', reservedBytesEstimate: 0, confirmed: false,
            slotState: 'reference-only', reason: 'awaiting-current-and-inflight-reference-publication' }],
        } });
      }
      return route.abort();
    });
    await page.goto('https://cds.example.test/');
    await page.addScriptTag({ content: bundle.outputFiles[0].text });
    const open = (key: number) => page.evaluate(k => (window as any).showPanels(k), key);
    const imagePanel = page.getByTestId('image-cache-panel');
    const taskPanel = page.getByTestId('acceptance-retention-panel');
    const imageButton = imagePanel.getByRole('button', { name: '预览镜像ID与预算' });
    const taskButton = taskPanel.getByRole('button', { name: '预览资源与保护原因' });
    const removeImages = imagePanel.getByRole('button', { name: '回收最多2个镜像ID' });
    const removeTasks = taskPanel.getByRole('button', { name: '执行受控批次' });
    await open(1);
    await taskPanel.getByText(/isolated-test/).waitFor();
    await imagePanel.getByRole('button', { name: '停止后续处理' }).waitFor();
    expect(seen.filter(k => k === tasks || k === images)).toEqual([]);
    expect(await removeImages.isDisabled()).toBe(true);
    expect(await removeTasks.isDisabled()).toBe(true);
    expect(await imageButton.isDisabled()).toBe(true);
    expect(writes).toEqual([]);
    const stop = imagePanel.getByRole('button', { name: '停止后续处理' });
    await stop.click();
    await imagePanel.getByRole('alert').waitFor();
    expect(await stop.isDisabled()).toBe(true);
    stopDenied = false;
    await imagePanel.getByRole('button', { name: '重新读取执行状态' }).click();
    await stop.click();
    await imagePanel.getByRole('button', { name: '停止后续处理' }).waitFor({ state: 'hidden' });
    expect(await removeImages.isDisabled()).toBe(true);
    await imageButton.click();
    await page.waitForFunction(() => document.querySelector('[data-testid="image-cache-panel"] button:disabled')?.textContent?.includes('预览镜像'));
    expect(await taskButton.isEnabled()).toBe(true);
    await taskButton.click();
    await page.waitForFunction(() => [...document.querySelectorAll('button')].some(el => el.textContent === '执行受控批次' && !el.disabled));
    expect(seen.filter(k => k === tasks || k === images)).toEqual([images, tasks]);
    await open(2);
    await taskPanel.getByText(/isolated-test/).waitFor();
    await imageButton.click();
    await imagePanel.getByText(/镜像查询超时/).waitFor();
    await imagePanel.getByText(/4.*235/).first().waitFor();
    await imagePanel.getByText(/仅保留引用/).first().waitFor();
    resume();
    deny = true;
    await taskButton.click();
    await taskPanel.getByText(/扫描：完整/).first().waitFor();
    await page.waitForFunction(() => [...document.querySelectorAll('button')].some(el => el.textContent === '预览资源与保护原因' && !el.disabled));
    expect(await removeImages.isDisabled()).toBe(true);
    expect(await removeTasks.isDisabled()).toBe(true);
    expect(seen.filter(k => k === tasks || k === images)).toEqual([images, tasks, images, tasks]);
    expect(stopIds).toEqual(['a'.repeat(32), 'a'.repeat(32)]);
    expect(writes).toEqual([images + '/cancel', images + '/cancel']);
    deny = false;
    changeDuringPreview = true;
    await taskButton.click();
    await taskPanel.getByText(/盘点期间执行记录已改变/).waitFor();
    expect(await removeTasks.isDisabled()).toBe(true);
    changeDuringPreview = false;
    malformed = true;
    const reload = taskPanel.getByRole('button', { name: '重新读取执行状态' });
    await reload.click();
    await taskPanel.getByText(/未读到完整的任务状态/).waitFor();
    expect(await removeTasks.isDisabled()).toBe(true);
    malformed = false;
    await reload.click();
    const enabled = () => page.waitForFunction(() =>
      [...document.querySelectorAll('button')].some(el => el.textContent === '执行受控批次' && !el.disabled));
    await taskButton.click();
    await enabled();
    const scans = () => seen.filter(key => key === tasks).length;
    const n = scans();
    await taskPanel.getByLabel('归属与处置说明').fill('仅在隔离夹具中确认');
    await taskPanel.getByRole('button', { name: '登记处置，不删除数据' }).click();
    await taskPanel.getByText(/isolated-test/).waitFor({ state: 'hidden' });
    expect(scans()).toBe(n);
    expect(await removeTasks.isDisabled()).toBe(true);
    await taskButton.click();
    await enabled();
    await removeTasks.evaluate(el => { (el as HTMLButtonElement).click(); (el as HTMLButtonElement).click(); });
    const runningTask = taskPanel.getByRole('button', { name: '停止后续处理' });
    await runningTask.waitFor();
    expect(writes.slice(2)).toEqual([tasks + '/data-cases/case/confirm', tasks + '/reconcile']);
    taskActive = false;
    await runningTask.waitFor({ state: 'hidden' });
    expect(await removeTasks.isDisabled()).toBe(true);
    expect(scans()).toBe(n + 1);
    expect(errors).toEqual([]);
  } finally { resume(); await browser.close(); }
}, 30_000);

it('历史镜像按项目只读预检，逐项选择与导出，遇到变化不重试也不触发回收', async () => {
  const bundle = await build({
    stdin: { resolveDir: path.resolve('web'), loader: 'tsx', contents: [
      "import {createRoot} from 'react-dom/client';",
      "import {ImageCachePanel} from './src/pages/cds-settings/components/ImageCachePanel';",
      "createRoot(document.getElementById('root')).render(<ImageCachePanel/>);",
    ].join('\n') },
    define: { 'process.env.NODE_ENV': '"production"', 'import.meta.env': '{}' },
    alias: { '@': path.resolve('web/src') }, jsx: 'automatic', loader: { '.css': 'empty', '.svg': 'dataurl' },
    bundle: true, write: false,
  });
  const browser = await chromium.launch(process.env.CDS_CHROMIUM_PATH
    ? { executablePath: process.env.CDS_CHROMIUM_PATH } : { channel: 'chrome' });
  try {
    const page = await browser.newPage({ viewport: { width: 390, height: 844 }, serviceWorkers: 'block' });
    page.setDefaultTimeout(5000);
    const ids = ['a','b','c','d'].map(c => 'sha256:' + c.repeat(64));
    const submitted: any[] = [], unexpected: string[] = [];
    const errors: string[] = [];
    const gate = () => {
      let release!: () => void;
      const wait = new Promise<void>(resolve => { release = resolve; });
      return { wait, release };
    };
    const lookup = gate(), batch = gate(), byId = gate(), first = gate(), second = gate();
    let owner = true, transportLost = false;
    page.on('pageerror', error => errors.push(error.message));
    await page.route('**/*', async route => {
      const req = route.request(), u = new URL(req.url());
      if (u.origin !== 'https://cds.example.test') return route.abort();
      if (u.pathname === '/') return route.fulfill({ contentType: 'text/html', body: '<div id="root"></div>' });
      const key = u.pathname.replace(/^.*\/api\/janitor\/tasks\/images/, '');
      if (key === '/state') return route.fulfill({ json: { canExecute: false, canAdopt: owner, execution: null } });
      if (key === '/owners') {
        await lookup.wait;
        return route.fulfill({ json: { projects: [{ id: 'p', name: 'One' }, { id: 'q', name: 'Two' }] } });
      }
      if (key === '/adopt/preview') {
        const { projectId, identities, historyOffset } = req.postDataJSON();
        if (historyOffset === 0) await batch.wait;
        if (historyOffset === undefined) await byId.wait;
        if (historyOffset !== undefined) {
          const lookups = Array.from({ length: historyOffset === 0 ? 8 : 1 }, (_, i) => ({
            source: 'fixture/item' + i + '@' + ids[0], reason: 'image-not-found',
          }));
          return route.fulfill({ json: { projectId, items: [], history: { total: 9, offset: historyOffset, lookups } } });
        }
        return route.fulfill({ json: { projectId, items: identities.map((identity: string, index: number) => ({
          identity, aliases: ['fixture/old:v1'], digests: ['fixture/old@' + identity], created: '2026-01-02T00:00:00Z',
          reason: index === 3 ? 'running-or-stopped-container-reference' : 'legacy-image-ownership-needs-review',
        })) } });
      }
      if (key === '/adopt') {
        const body = req.postDataJSON();
        submitted.push(body);
        if (transportLost) return route.abort();
        await (body.identity === ids[0] ? first : second).wait;
        if (body.identity === ids[1]) return route.fulfill({ status: 409, json: { code: 'review-image-changed', error: '别名变化' } });
        return route.fulfill({ json: { identity: body.identity, registered: true, deletionAuthorized: false, registryAuditId: 'test-audit' } });
      }
      unexpected.push(key);
      return route.abort();
    });
    await page.goto('https://cds.example.test/');
    await page.addScriptTag({ content: bundle.outputFiles[0].text });
    const button = (name: string) => page.getByRole('button', { name, exact: true });
    await button('按项目核对历史镜像').click();
    const timer = page.getByRole('timer');
    const ticking = () => page.waitForFunction(() => /已等 [1-9]\d* 秒/.test(document.querySelector('[role=timer]')?.textContent || ''));
    await page.getByText('正在读取可选项目').waitFor();
    expect(await timer.innerText()).toContain('上限 15 秒');
    lookup.release();
    const project = page.getByLabel('拟归属项目');
    await project.selectOption('p');
    await button('从项目历史查找').click();
    await page.getByText(/只读预检 · 第 1 批 · 最多 8 个来源/).waitFor();
    expect(await timer.innerText()).toContain('上限 35 秒');
    await ticking();
    batch.release();
    await page.getByText('来源 1–8 / 9', { exact: true }).waitFor();
    expect(await timer.count()).toBe(0);
    await button('下一批').click();
    await page.getByText('来源 9–9 / 9', { exact: true }).waitFor();
    expect(await button('下一批').isDisabled()).toBe(true);
    await page.getByText('或指定镜像 ID').click();
    const input = page.getByLabel(/完整镜像 ID/);
    await input.fill([ids[0], ids[0]].join('\n'));
    expect(await button('只读预检').isDisabled()).toBe(true);
    await input.fill(ids.join('\n'));
    const check = (index: number) => page.getByLabel('核对 ' + ids[index], { exact: true });
    await button('只读预检').click();
    await page.getByText('只读预检 · 本批 4 项').waitFor();
    byId.release();
    await check(0).waitFor();
    expect(await check(0).isChecked()).toBe(false);
    expect(await check(3).isDisabled()).toBe(true);
    await check(0).check();
    await project.selectOption('q');
    expect(await input.inputValue()).toBe('');
    expect(await button('只读预检').isDisabled()).toBe(true);
    await input.fill(ids.join('\n'));
    expect(await check(0).count()).toBe(0);
    await button('只读预检').click();
    await check(0).check();
    await check(1).check();
    const confirm = button('确认登记 2 项');
    expect(await confirm.isDisabled()).toBe(true);
    await page.getByLabel(/所选镜像的归属/).fill('synthetic evidence');
    expect(await confirm.isDisabled()).toBe(true);
    await page.getByLabel(/已逐项核对/).check();
    expect(submitted).toEqual([]);
    await confirm.click();
    await page.getByText('核对归属并登记 · 第 1 / 2 项').waitFor();
    expect(await timer.innerText()).toContain('上限 110 秒');
    await ticking();
    first.release();
    await page.getByText('核对归属并登记 · 第 2 / 2 项').waitFor();
    expect(await timer.innerText()).toContain('上限 110 秒');
    second.release();
    await page.getByText('预检后有变化，未登记').waitFor();
    expect(await timer.count()).toBe(0);
    expect(submitted.map(x => [x.identity, x.projectId, x.reviewProjectId])).toEqual([[ids[0],'q','q'],[ids[1],'q','q']]);
    expect(await confirm.count()).toBe(0);
    const download = page.waitForEvent('download');
    await button('导出逐项结果').click();
    const stream = await (await download).createReadStream();
    let text = '';
    for await (const chunk of stream) text += chunk.toString();
    expect(JSON.parse(text).items.map((r: any) => r.result.status)).toEqual(['registered','changed','not-submitted','not-submitted']);
    expect(text).not.toContain('synthetic evidence');
    expect(text).toContain('test-audit');
    transportLost = true;
    await button('重新预检').click();
    await check(0).check();
    await check(1).check();
    await page.getByLabel(/所选镜像的归属/).fill('new evidence');
    await page.getByLabel(/已逐项核对/).check();
    await confirm.click();
    await page.getByText('未提交', { exact: true }).waitFor();
    expect(submitted.map(x => x.identity)).toEqual([ids[0],ids[1],ids[0]]);
    expect(await timer.count()).toBe(0);
    owner = false;
    await button('返回镜像总量与引用').click();
    await page.getByText(/打开本页不会扫描宿主/).waitFor();
    expect(await button('按项目核对历史镜像').count()).toBe(0);
    expect(unexpected).toEqual([]);
    expect(errors).toEqual([]);
  } finally { await browser.close(); }
}, 30000);
