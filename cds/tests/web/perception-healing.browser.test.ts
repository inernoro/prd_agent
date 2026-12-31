import path from 'node:path';
import { build } from 'esbuild';
import { chromium } from 'playwright';
import { expect, it } from 'vitest';
import { initialSignalMode } from '../../web/src/pages/status/healing/SourcePicker';

it('监控中心只加载挂载的实时信号，不打包固定的验收样本', async () => {
  const bundle = await build({
    entryPoints: ['web/src/pages/status/healing/Entry.tsx'],
    tsconfig: path.resolve('web/tsconfig.json'),
    alias: { '@': path.resolve('web/src') },
    define: { 'process.env.NODE_ENV': '"production"' },
    format: 'esm', jsx: 'automatic', bundle: true, write: false, metafile: true, outdir: 'out',
  });
  const data = Object.keys(bundle.metafile.inputs).filter(name =>
    name.includes('/tests/fixtures/') || /\/healing\/.*\.json$/.test(name));
  expect(data).toEqual([]);
  for (const file of bundle.outputFiles) {
    expect(file.text).not.toMatch(/内存不足实录|预警实测回放|查看隔离演练|真实案例 · 12 月 28 日/);
  }
});

it('旧的演练参数不能切入内置记录', () => {
  for (const value of ['exercise', 'memory', 'queue', null]) expect(initialSignalMode(value)).toBe('business');
  for (const value of ['probe', 'deployment']) expect(initialSignalMode(value)).toBe(value);
});

it('跟随挂载的任务直至两次复测，原任务仍保留失败记录，暂停不会延长样本时效', async () => {
  const files = await build({
    stdin: {
      resolveDir: path.resolve('web'), loader: 'tsx', contents: `
        import { createRoot } from 'react-dom/client';
        import { useState } from 'react';
        import { Board } from './src/pages/status/healing/Board';
        const now = Date.now();
        const key = 'abcdabcdabcd';
        const tasks = Array.from({ length: 25 }, (_, i) => ({
          task: i+1, signal: 'literary.creation', complete: i !== 1,
          incident: i === 1 ? key : undefined,
          samples: [[now-2000,'request','ok','ok'], i===1 ? [now-1600,'verify','fail','content_mismatch'] :
            [now-1500,'readback','ok','ok']],
        }));
        function App() {
          const [step, update] = useState(0);
          const [mode, choose] = useState('business');
          window.advance = () => update(n => n+1);
          const taken = step >= 1, closed = step >= 2, at = Date.now();
          const last = { id:key, opened:now-1200, taken, takenAt:taken ? now-500 : null,
            firstConfirmedAt:taken ? now-400 : null,
            confirmedAt:closed ? at-10 : null, closed:closed ? at-5 : null, deliveries:[] };
          const current = { id:key, projectId:'prd-agent', title:'写后核验失败', taken,
            state:taken ? 'verifying' : 'failed', observedAt:at-100,
            evidence:'写后核验与提交不符', action:'核对保存回执' };
          const view = { generatedAt:at, expiresAt:at+25000, cases:closed ? [] : [current],
            literary:{ feed:'ok', at, windowMs:900000, activity:{tasks,runs:[]}, lanes:[
              {signal:'literary.creation',origin:'business',flow:'creation',tasks:tasks.length,last},
            ] } };
          return <Board key={mode} mode={mode} onMode={choose} view={mode==='deployment' ? undefined : view}
            reduced={false} />;
        }
        createRoot(document.getElementById('root')).render(<App/>);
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
    const tile = page.locator('[data-task="2"]');
    const card = page.locator('[data-case="abcdabcdabcd"]');
    const advance = async () => {
      await page.evaluate(() => (window as unknown as {advance():void}).advance());
      await page.clock.fastForward(800);
    };
    await page.locator('.mh-grid').waitFor();
    await page.locator('[data-case="abcdabcdabcd"][data-phase="waiting"]').waitFor();
    expect(await page.getByLabel('信号来源').locator('option').allTextContents()).toEqual(['实际业务','独立探针','部署 · 实时队列']);
    expect(await tile.getAttribute('data-tone')).toBe('risk');
    await tile.click();
    const dialog = page.getByRole('region', { name: '任务详情' });
    await expect.poll(() => dialog.evaluate(el => {
      const style = getComputedStyle(el);
      return [style.opacity, style.transform];
    }), { timeout: 6000 }).toEqual(['1', 'none']);
    expect(await dialog.locator('h2').textContent()).toBe('写后核验失败');
    expect(await dialog.locator('.pc-duty').count()).toBe(0);
    expect(await dialog.getByText('通过 2/2').count()).toBe(0);
    const time = page.locator('.mh-clock time');
    const frozen = await time.textContent();
    await page.clock.fastForward(4000);
    expect(await time.textContent()).toBe(frozen);
    await dialog.getByText('跟随这次处置').click();
    await page.locator('.mh-follow').waitFor();
    expect(await page.locator('button[data-log]:not([data-log="2"])').count()).toBe(0);
    await advance();
    await page.getByText('复测已通过 1/2', { exact: false }).waitFor();
    expect(await card.getAttribute('data-phase')).toBe('working');
    expect(await tile.getAttribute('data-tone')).toBe('risk');
    await advance();
    await page.getByText('连续两次通过 · 已恢复', { exact: false }).waitFor();
    expect(await card.getAttribute('data-phase')).toBe('restored');
    expect(await tile.getAttribute('data-tone')).toBe('risk');
    await card.click();
    await dialog.getByText('已复测恢复').waitFor();
    await page.keyboard.press('Escape');
    await page.getByText('取消跟随').click();
    expect(await page.locator('.mh-follow').count()).toBe(0);
    await page.getByLabel('信号来源').selectOption('probe');
    await page.getByText('等待第一笔任务上报').waitFor();
    expect(await card.count()).toBe(0);
    await page.getByLabel('信号来源').selectOption('business');
    await tile.waitFor();
    await page.getByRole('button', { name: '暂停画面' }).click();
    await page.clock.fastForward(26000);
    await page.getByText('等待文学创作信号').waitFor();
    expect(await card.count()).toBe(0);
    expect(await page.locator('.mh-scrub').count()).toBe(0);
    expect(attempted).toEqual([]);
    expect(errors).toEqual([]);
  } finally {
    await browser.close();
  }
}, 90000);
