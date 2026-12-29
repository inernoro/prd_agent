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
