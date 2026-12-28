import path from 'node:path';
import { build } from 'esbuild';
import { chromium } from 'playwright';
import { expect, it } from 'vitest';
import { beginning, exercise } from '../../web/src/pages/status/healing/exercise';

it('跟随同一格、同一张卡直至两次复测，不调用值班接口，暂停后能退回原位', async () => {
  const ticket = exercise().tickets.find(t => t.opened > beginning && t.opened < beginning + 3000
    && t.task && t.method === 'auto' && t.closed && t.first && t.started)!;
  const files = await build({
    stdin: {
      resolveDir: path.resolve('web'), loader: 'tsx', contents: `
        import { createRoot } from 'react-dom/client';
        import { Board } from './src/pages/status/healing/Board';
        createRoot(document.getElementById('root')).render(<Board demo reduced={false} />);
      `,
    },
    define: { 'process.env.NODE_ENV': '"production"' }, format: 'iife',
    jsx: 'automatic', bundle: true, write: false, outdir: 'out',
  });
  const browser = await chromium.launch(process.env.CDS_CHROMIUM_PATH
    ? { executablePath: process.env.CDS_CHROMIUM_PATH } : { channel: 'chrome' });
  try {
    const page = await browser.newPage({ viewport: { width: 1440, height: 900 } });
    const attempted: string[] = [];
    const errors: string[] = [];
    page.on('pageerror', error => errors.push(error.message));
    await page.route('**/*', route => { attempted.push(route.request().method()); return route.abort(); });
    await page.clock.install({ time: new Date(2026, 1, 1) });
    await page.clock.pauseAt(new Date(2026, 1, 1, 0, 1));
    await page.setContent('<style>html,body,#root{height:100%;margin:0}</style><main id="root"></main>');
    await page.addStyleTag({ content: files.outputFiles.find(f => f.path.endsWith('.css'))!.text });
    await page.addScriptTag({ content: files.outputFiles.find(f => f.path.endsWith('.js'))!.text });
    const tile = page.locator('[data-task="' + ticket.task + '"]');
    const card = page.locator('[data-case="' + ticket.key + '"]');
    await page.locator('.mh-grid').waitFor();
    await page.clock.fastForward(ticket.opened + 150 - beginning);
    await page.locator('[data-case="' + ticket.key + '"][data-phase="waiting"]').waitFor();
    expect(await tile.getAttribute('data-tone')).toBe('risk');
    await tile.click();
    const dialog = page.getByRole('region', { name: '任务详情' });
    await expect.poll(() => dialog.evaluate(el => {
      const style = getComputedStyle(el);
      return [style.opacity, style.transform];
    }), { timeout: 6000 }).toEqual(['1', 'none']);
    expect(await dialog.locator('h2').textContent()).toBe(ticket.title);
    expect(await dialog.locator('.pc-duty').count()).toBe(0);
    expect(await dialog.getByText('通过 2/2').count()).toBe(0);
    const time = page.locator('.mh-scrub');
    const frozen = Number(await time.inputValue());
    await page.clock.fastForward(4000);
    expect(Number(await time.inputValue())).toBe(frozen);
    await dialog.getByText('跟随这次处置').click();
    await page.locator('.mh-follow').waitFor();
    expect(await page.locator('button[data-log]:not([data-log="' + ticket.task + '"])').count()).toBe(0);
    await page.clock.fastForward(ticket.first! - frozen + 150);
    await page.getByText('复测已通过 1/2', { exact: false }).waitFor();
    expect(await card.getAttribute('data-phase')).toBe('working');
    expect(await tile.getAttribute('data-tone')).toBe('pending');
    await page.clock.fastForward(ticket.closed! - ticket.first!);
    await page.getByText('连续两次通过 · 已恢复', { exact: false }).waitFor();
    expect(await card.getAttribute('data-phase')).toBe('restored');
    expect(await tile.getAttribute('data-tone')).toBe('normal');
    await card.click();
    await dialog.getByText('已复测恢复').waitFor();
    await page.keyboard.press('Escape');
    await page.getByText('取消跟随').click();
    expect(await page.locator('.mh-follow').count()).toBe(0);
    expect(attempted).toEqual([]);
    expect(errors).toEqual([]);
  } finally {
    await browser.close();
  }
}, 90000);
