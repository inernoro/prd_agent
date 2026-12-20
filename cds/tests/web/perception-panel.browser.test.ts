import path from 'node:path';
import { readFile } from 'node:fs/promises';
import { build } from 'esbuild';
import { chromium } from 'playwright';
import { expect, it } from 'vitest';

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
          root.render(<PerceptionPanel summary={summary} targets={targets} now={now}
            onOpen={id => { document.title = id; }} />);
        };
        window.verify = (confirmed, stuck = false) => {
          const target = { ...targets[0], projectId: 'cds-self-monitor',
            healthCheck: { componentId: stuck ? 'deploy.stuck' : 'deploy.artifact-verification-stalled' } };
          const item = { ...target, title: '部署镜像核验停滞', state: 'failed', targetIds: [target.id],
            facts: [], openedAt: 1000, observedAt: 61000, trail: { firstState: 'warn',
            firstEvidence: '核验未推进', firstFailureAt: confirmed ? 61000 : undefined } };
          const summary = { perception: { generatedAt: 62000, expiresAt: 180000, cases: [item] } };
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
    await page.setContent('<div id="root"></div>');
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
    await verify(false);
    await page.locator('.pc-lead').waitFor({ state: 'detached' });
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
    await page.setContent('<div id="root"></div>');
    await page.addStyleTag({ content: '*{box-sizing:border-box;margin:0;padding:0}' +
      await readFile(path.resolve('web/src/pages/status/perception-panel.css'), 'utf8') });
    await page.addScriptTag({ content: bundle.outputFiles[0].text });
    await page.getByRole('button', { name: '查看感知系统研判' }).click();
    const labels = page.locator('.pc-bursts li b');
    await labels.first().waitFor();
    for (const width of [320, 1440]) {
      await page.setViewportSize({ width, height: 800 });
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
