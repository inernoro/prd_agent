import { createHash } from 'node:crypto';
import path from 'node:path';
import { build } from 'esbuild';
import { chromium } from 'playwright';
import { expect, it } from 'vitest';
import { readImprovement, type ImprovementRecord } from '../../src/shared/improvements.js';

/** Real input, portal, visibility, client cancellation and HTTP handling.
 * The fixture never contacts an external service or requires a CDS account. */
it('持续优化只在前台读取，确认前不发文件，保留未确认条目，会话失效立即撤回', async () => {
  const bundle = await build({
    stdin: {
      resolveDir: path.resolve('web'), loader: 'tsx',
      contents: `
        import { createRoot } from 'react-dom/client';
        import { useImprovementData } from './src/components/improvements/useImprovementData';
        import { PublishMeasurements } from './src/components/improvements/PublishMeasurements';
        import { ReportChecks } from './src/components/improvements/ReportChecks';
        import { summarize } from './src/components/improvements/report-model';
        function Test() {
          const { denied, data, refresh, unavailable } = useImprovementData();
          if (denied) return <p role="alert">已失效</p>;
          return <>
            <span id="result">{data?.revision ?? '未读'}</span>
            <button onClick={refresh}>刷新</button>
            <PublishMeasurements onSaved={refresh} onDenied={unavailable} />
            {data && <ReportChecks summary={summarize(data.latest)} go={{}} />}
          </>;
        }
        createRoot(document.getElementById('root')).render(<Test />);
      `,
    },
    alias: { '@': path.resolve('web/src') },
    define: { 'process.env.NODE_ENV': '"production"', 'import.meta.env': '{}' }, format: 'esm',
    loader: { '.css': 'empty', '.svg': 'dataurl' }, jsx: 'automatic', bundle: true, write: false,
  });
  const browser = await chromium.launch(process.env.CDS_CHROMIUM_PATH
    ? { executablePath: process.env.CDS_CHROMIUM_PATH } : { channel: 'chrome' });
  let release!: () => void;
  const held = new Promise<void>(resolve => { release = resolve; });
  try {
    const page = await browser.newPage({ viewport: { width: 375, height: 830 } });
    page.setDefaultTimeout(5000);
    const records: ImprovementRecord[] = [];
    const ids: number[] = [];
    const errors: string[] = [];
    let reads = 0, revoked = false;
    page.on('pageerror', error => errors.push(error.name));
    await page.addInitScript(() => {
      Object.defineProperty(document, 'hidden', { get: () => (window as any).testHidden !== false });
      const send = window.fetch.bind(window);
      window.fetch = (input, init) => {
        if (String(input).includes('/improvements')) {
          init?.signal?.addEventListener('abort', () => { (window as any).didAbort = true; });
        }
        return send(input, init);
      };
    });
    const hide = (value: boolean) => page.evaluate(hidden => {
      (window as any).testHidden = hidden;
      document.dispatchEvent(new Event('visibilitychange'));
    }, value);
    await page.route('**/*', async route => {
      const req = route.request();
      const url = new URL(req.url());
      if (url.origin !== 'https://fixture.test') return route.abort();
      if (req.resourceType() === 'document') return route.fulfill({ contentType: 'text/html',
        body: '<div id="root"></div><script type="module" src="/screen.js"></script>' });
      if (url.pathname === '/screen.js') return route.fulfill({ contentType: 'text/javascript', body: bundle.outputFiles[0].text });
      if (!url.pathname.endsWith('/api/improvements')) return route.abort();
      if (revoked) return route.fulfill({ status: 403, json: { message: '撤销' } });
      if (req.method() === 'GET') {
        if (++reads === 1) { await held; return route.fulfill({ json: {} }).catch(() => {}); }
        return route.fulfill({ json: { revision: records.length, latest: records.slice(0, 1), records, nextBefore: null } });
      }
      const data = readImprovement(req.postDataJSON())!;
      ids.push(data.after.from);
      if (ids.length === 2) return route.fulfill({ status: 503, json: { message: '未确认' } });
      const record = { ...data, digest: createHash('sha256').update(JSON.stringify(data)).digest('hex'),
        revision: records.length + 1, publishedAt: Date.now() };
      records.unshift(record);
      return route.fulfill({ status: 201, json: { record, reused: false } });
    });
    const measurement = (n: number) => ({
      schema: 1, scenario: 'design', change: 'check', after: { source: 'chromium', from: n, to: n + 1, cards: 7, release: null,
        script: 'f'.repeat(64), profile: 'e'.repeat(64), evidence: String(n).repeat(64), completed: 1, failed: 0,
        abandoned: 0, timedOut: 0, hidden: 0, missingStart: 0, pending: 0, stopped: false, httpErrors: 0,
        measures: [{ metric: 'design', n: 1, over5s: 0, value: 800 }] },
    });
    await page.goto('https://fixture.test/improvements');
    await page.getByText('未读').waitFor();
    expect(reads).toBe(0);
    await hide(false);
    await expect.poll(() => reads).toBe(1);
    await hide(true);
    await page.waitForFunction(() => (window as any).didAbort === true);
    release();
    await hide(false);
    await expect.poll(() => page.locator('#result').textContent()).toBe('0');
    // A search by metric should reveal the matching details without having to
    // guess which collapsed category contains it, including on narrow screens.
    const query = page.getByRole('searchbox', { name: '搜索检查项' });
    await query.fill('镜像版本冲突');
    expect(await page.locator('summary.ir-check').count()).toBe(1);
    expect(await page.getByText('镜像版本冲突', { exact: true }).isVisible()).toBe(true);
    await query.fill('');
    expect(await page.locator('summary.ir-check').count()).toBe(8);
    const dialog = page.getByRole('dialog');
    const file = (input: unknown) => dialog.locator('input[type="file"]').setInputFiles({
      name: 'approved.json', mimeType: 'application/json', buffer: Buffer.from(JSON.stringify(input)),
    });
    await page.getByRole('button', { name: '发布测量' }).click();
    await file({ ...measurement(1), note: 'private' });
    await dialog.getByRole('alert').waitFor();
    expect(await dialog.getByText('private').count()).toBe(0);
    await file([measurement(1), measurement(2)]);
    const publish = dialog.getByRole('button', { name: '确认发布 2 条' });
    await publish.waitFor();
    expect(ids).toEqual([]);
    await publish.click();
    await dialog.getByText(/后续记录未确认/).waitFor();
    expect(ids).toEqual([1, 2]);
    await dialog.getByRole('button', { name: '确认发布 1 条' }).click();
    await dialog.getByText(/新增 1 条/).waitFor();
    expect(ids).toEqual([1, 2, 2]);
    await page.keyboard.press('Escape');
    await dialog.waitFor({ state: 'hidden' });
    await expect.poll(() => page.locator('#result').textContent()).toBe('2');
    revoked = true;
    await page.getByRole('button', { name: '刷新' }).click();
    await page.getByText('已失效').waitFor();
    expect(await page.locator('#result').count()).toBe(0);
    expect(errors).toEqual([]);
  } finally {
    release();
    await browser.close();
  }
}, 30_000);
