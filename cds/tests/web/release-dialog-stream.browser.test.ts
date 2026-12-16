import path from 'node:path';
import { build } from 'esbuild';
import { chromium } from 'playwright';
import { expect, it } from 'vitest';

type ProbeWindow = Window & typeof globalThis & {
  streams: Array<EventTarget & { closed: boolean }>;
  show: (open: boolean) => void;
  receiveBranches: () => void;
};

it('就地发布按任务订阅，快照和进度不重开流，关闭或到达终态后释放连接', async () => {
  const bundle = await build({
    stdin: {
      resolveDir: path.resolve('web'), loader: 'tsx',
      contents: `
        import { createRoot } from 'react-dom/client';
        import { StartReleaseDialog } from './src/pages/release-center/StartReleaseDialog';
        const root = createRoot(document.getElementById('root'));
        const intent = { row: { target: { id: 'target', name: '验收' } }, branchId: 'b', previewUrl: location.origin };
        let branches = [];
        window.receiveBranches = () => {
          branches = [{ id: 'b', branch: 'demo', commitSha: 'abcd123' }];
          window.show(true);
        };
        window.show = (open) => root.render(<StartReleaseDialog intent={open ? intent : null}
          branches={branches} branchesLoading={false} previewConfig={{}} commitMeta={{}}
          onStarted={() => {}} onToast={() => {}} onClose={() => window.show(false)} />);
        window.show(true);
      `,
    },
    alias: { '@': path.resolve('web/src') },
    define: { 'process.env.NODE_ENV': '"production"', 'import.meta.env': '{}' }, format: 'esm',
    loader: { '.css': 'empty', '.svg': 'dataurl', '.webp': 'dataurl' }, jsx: 'automatic', bundle: true, write: false,
  });
  const browser = await chromium.launch(process.env.CDS_CHROMIUM_PATH
    ? { executablePath: process.env.CDS_CHROMIUM_PATH } : { channel: 'chrome' });
  try {
    const page = await browser.newPage();
    page.setDefaultTimeout(5_000);
    const errors: string[] = [];
    page.on('pageerror', err => errors.push(err.message));
    const log = (seq: number, message: string) => ({ seq, message, at: new Date().toISOString(), level: 'info' });
    let starts = 0;
    const run = () => ({
      releaseId: 'rel-' + starts, projectId: 'demo', branchId: 'b', targetId: 'target',
      status: 'running', startedAt: new Date().toISOString(), logs: [log(1, '已提交')],
    });
    await page.addInitScript(() => {
      const streams: Array<EventTarget & { closed: boolean }> = [];
      class TestStream extends EventTarget {
        closed = false;
        constructor() { super(); streams.push(this); }
        close() { this.closed = true; }
      }
      Object.assign(window, { EventSource: TestStream, streams });
    });
    await page.route('**/*', async route => {
      const url = new URL(route.request().url());
      if (url.origin !== 'https://cds.example.test') return route.abort();
      if (url.pathname === '/') return route.fulfill({
        contentType: 'text/html', body: '<div id="root"></div><script type="module" src="/main.js"></script>',
      });
      if (url.pathname === '/main.js') return route.fulfill({ contentType: 'text/javascript', body: bundle.outputFiles[0].text });
      if (url.pathname.endsWith('/preflight')) return route.fulfill({ json: { checks: [], preflightId: 'ok' } });
      if (url.pathname.endsWith('/runs') && route.request().method() === 'POST') {
        starts++;
        return route.fulfill({ json: { run: run() } });
      }
      return route.abort();
    });
    const begin = async () => {
      await page.getByRole('button', { name: '发布前检查' }).click();
      await page.getByRole('button', { name: '开始发布' }).click();
      await page.getByText('已提交', { exact: false }).first().waitFor();
    };
    const states = () => page.evaluate(() => (window as ProbeWindow).streams.map(s => s.closed));
    const send = (index: number, type: string, payload: unknown) => page.evaluate(({ index, type, payload }) => {
      (window as ProbeWindow).streams[index].dispatchEvent(new MessageEvent(type, { data: JSON.stringify(payload) }));
    }, { index, type, payload });
    await page.goto('https://cds.example.test/');
    await begin();
    await expect.poll(states).toEqual([false]);
    await send(0, 'snapshot', { run: { ...run(), logs: [log(2, '收到快照')] } });
    await page.getByText('收到快照', { exact: false }).first().waitFor();
    // 定时发布通知已指定分支，列表可能在收到首帧后才回来。
    await page.evaluate(() => (window as ProbeWindow).receiveBranches());
    await page.getByText('demo', { exact: true }).first().waitFor();
    await send(0, 'release.status', { run: run() });
    await send(0, 'release.log', { releaseId: 'other', log: log(4, '异任务日志') });
    await send(0, 'release.log', { releaseId: run().releaseId, log: log(3, '新增日志') });
    await page.getByText('新增日志', { exact: false }).first().waitFor();
    expect(await states()).toEqual([false]);
    expect(await page.locator('body').innerText()).not.toContain('异任务日志');
    await page.getByRole('button', { name: '关闭', exact: true }).first().click();
    await expect.poll(states).toEqual([true]);
    await page.evaluate(() => (window as ProbeWindow).show(true));
    await begin();
    await expect.poll(states).toEqual([true, false]);
    await send(0, 'release.status', { run: { ...run(), releaseId: 'rel-1', status: 'failed' } });
    await send(1, 'release.log', { releaseId: 'rel-2', log: log(2, '第二次发布') });
    await page.getByText('第二次发布', { exact: false }).first().waitFor();
    expect(await states()).toEqual([true, false]);
    await send(1, 'release.status', { run: { ...run(), status: 'success' } });
    await expect.poll(states).toEqual([true, true]);
    expect(starts).toBe(2);
    expect(errors).toEqual([]);
  } finally {
    await browser.close();
  }
}, 30_000);
