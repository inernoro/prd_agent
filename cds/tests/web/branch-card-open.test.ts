import { readFileSync } from 'node:fs';
import path from 'node:path';
import { build } from 'esbuild';
import { chromium } from 'playwright';
import { expect, it } from 'vitest';

it('首个点击立即反馈，取数和装载不等动画；换卡、离开及取消会清理，表格和后台不延迟', async () => {
  const bundle = await build({
    stdin: {
      resolveDir: path.resolve('web'), loader: 'ts',
      contents: `import { showBranchOpenFeedback } from './src/lib/branchOpenFeedback';
        Object.assign(window, { start: showBranchOpenFeedback });`,
    },
    bundle: true, write: false,
  });
  const css = readFileSync('web/src/index.css', 'utf8');
  const indicator = css.match(/\[data-branch-opening\] > header::after\s*\{[^}]+\}/)?.[0];
  expect(indicator).toBeTruthy();
  const browser = await chromium.launch(process.env.CDS_CHROMIUM_PATH
    ? { executablePath: process.env.CDS_CHROMIUM_PATH } : { channel: 'chrome' });
  try {
    const page = await browser.newPage();
    const errors: string[] = [];
    page.on('pageerror', error => errors.push(error.name));
    await page.setContent('<article data-branch-card-id="a"><header>分支</header></article>'
      + '<article data-branch-card-id="b"><header>分支</header></article><table><tr><td>分支</td></tr></table>');
    await page.addStyleTag({ content: indicator! });
    await page.addScriptTag({ content: bundle.outputFiles[0].text });
    const status = await page.evaluate(async () => {
      const start = (window as typeof window & {
        start: (card: HTMLElement | null, cancel: () => void) => { painted: Promise<void>; finish(): void } | undefined;
      }).start;
      const [first, next] = document.querySelectorAll('article');
      let cancels = 0;
      const cancel = () => { cancels++; };
      const badge = () => getComputedStyle(first.querySelector('header')!, '::after').content;
      const esc = () => document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' }));
      const a = start(first, cancel)!;
      const immediate = [first.ariaBusy, badge(), next.ariaBusy];
      await a.painted;
      const visible = badge();
      a.finish();
      esc();
      const complete = [first.ariaBusy, badge(), cancels];
      // Hold the next animation frame. Cancelling must unblock an outstanding
      // await even in a hidden or discarded document.
      window.requestAnimationFrame = () => 0;
      const b = start(first, cancel)!;
      b.finish();
      const c = start(next, cancel)!;
      await b.painted;
      b.finish();
      const changed = [first.ariaBusy, next.ariaBusy];
      esc();
      await c.painted;
      esc();
      const cancelled = [next.ariaBusy, cancels];
      const slow = start(first, cancel)!;
      await slow.painted;
      slow.finish();
      const skip = [start(document.querySelector('tr'), cancel), start(null, cancel)];
      Object.defineProperty(document, 'hidden', { value: true });
      skip.push(start(first, cancel));
      return { immediate, visible, complete, changed, cancelled, skipped: skip.every(x => x === undefined),
        remaining: document.querySelectorAll('[aria-busy], [data-branch-opening]').length };
    });
    expect(status.immediate).toEqual(['true', '"正在打开详情…"', null]);
    expect(status.visible).toBe('"正在打开详情…"');
    expect(status.complete).toEqual([null, 'none', 0]);
    expect(status.changed).toEqual([null, 'true']);
    expect(status.cancelled).toEqual([null, 1]);
    expect(status.skipped).toBe(true);
    expect(status.remaining).toBe(0);
    expect(errors).toEqual([]);
  } finally { await browser.close(); }
}, 20_000);
