import path from 'node:path';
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
  } finally {
    await browser.close();
  }
}, 30_000);
