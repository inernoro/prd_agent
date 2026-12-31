import path from 'node:path';
import { build } from 'esbuild';
import { chromium } from 'playwright';
import { expect, it } from 'vitest';

it('实时监测优先显示在途阻塞，过期时不可用旧回执确认恢复，历史定位不触发网络请求', async () => {
  const files = await build({
    stdin: { resolveDir: path.resolve('web'), loader: 'tsx', contents: `
      import { createRoot } from 'react-dom/client';
      import { useState } from 'react';
      import { StartupBoard } from './src/pages/status/healing/StartupBoard';
      const at = Date.now();
      const view = {
        generatedAt: at, expiresAt: at + 180000, cases: [],
        admission: {
          at, since: at - 24000, waitingSince: at - 8000, deadlineAt: at + 1192000, first: at - 22000, confirmedAt: at - 12000,
          state: 'confirmed', available: 1090, required: 2048, starts: 3, operations: 2, unknown: 0,
          requested: 512, headroom: 1024, reserved: 512, failedReservedMB: 512,
          roles: ['api','admin'], history: [[at - 22000,1080,2], [at - 12000,1081,2], [at,1090,3]],
          waiting: [{at: at - 22000,need: 1536,roles: ['api','llmgw']},
            {at: at - 12000,need: 2048,roles: ['api','llmgw']},{at,need: 2048,roles: ['api','admin']}],
          recent: {since: at - 1202500,first: at - 1201749,confirmedAt: at - 1191528,last: at - 7361,
            ended: at - 108,outcome: 'memory',waitingSince: at - 1202500,deadlineAt: at - 2500,firstErrorAt: at - 2173},
          cooling: {at: at - 15680, outcome: 'no-candidate', idleSeconds: 86400, eligible: 0,
            protected: 5, busy: 4, recent: 10, unknown: 10, unobserved: 0},
          action: { stage: 'verified', at: at - 60000, sha: 'a12345678', running: 6, total: 6, passes: 2 }
        }
      };
      const other = { ...view.admission, since: at - 2900, waitingSince: at - 2900, first: at, confirmedAt: undefined,
        state: 'observed', deadlineAt: at + 1197100, failedReservedMB: undefined, roles: ['llmgw'],
        waiting: [{at,need: 2048,roles:['llmgw']}] };
      const returned = { ...other, since: at - 69000, waitingSince: at - 67000,
        initial: { first: at - 66800, confirmedAt: at - 56200, clearAt: at - 10000 } };
      view.admission.others = [other, returned];
      function App(){
        const [mode, choose] = useState('deployment');
        const [checks, setChecks] = useState(0);
        window.checkQueue = () => setChecks(count => count + 1);
        const current = checks ? { ...view, admission: { ...view.admission, state: 'clear',
          starts: 0, operations: 0, rechecking: checks === 1, roles: [], history: [[at, 2300, 0]], available: 2300,
          recent: checks === 3 ? { ...view.admission.recent, outcome: 'failed', reason: 'artifact',
            deadlineAt: undefined, firstErrorAt: undefined, waitingSince: undefined } : view.admission.recent,
          since: undefined, others: undefined } } : view;
        return <StartupBoard key={mode} replay={mode!=='deployment'} measured={mode==='queue'} view={current} onMode={choose} reduced={true} />;
      }
      createRoot(document.getElementById('root')).render(<App/>);
    ` },
    define: { 'process.env.NODE_ENV': '"production"' }, format: 'iife', jsx: 'automatic',
    bundle: true, write: false, outdir: 'out',
  });
  const browser = await chromium.launch(process.env.CDS_CHROMIUM_PATH
    ? { executablePath: process.env.CDS_CHROMIUM_PATH } : { channel: 'chrome' });
  try {
    const page = await browser.newPage({ viewport: { width: 1440, height: 900 } });
    const attempts: string[] = [], errors: string[] = [];
    page.on('pageerror', error => errors.push(error.message));
    await page.route('**/*', route => { attempts.push(route.request().method()); return route.abort(); });
    await page.clock.install({ time: new Date(2026, 11, 28) });
    await page.clock.pauseAt(new Date(2026, 11, 28, 0, 1));
    await page.setContent('<style>html,body,#root{height:100%;margin:0}</style><main id="root"></main>');
    await page.addStyleTag({ content: files.outputFiles.find(f => f.path.endsWith('.css'))!.text });
    await page.addScriptTag({ content: files.outputFiles.find(f => f.path.endsWith('.js'))!.text });
    const text = () => page.locator('.mh.st').innerText();
    const button = (name: string) => page.getByRole('button', { name, exact: true })
      .evaluate((el: HTMLElement) => el.click());
    expect(await text()).toContain('12.00 秒');
    expect(await text()).toContain('958 MB');
    expect(await text()).toContain('512 MB 由失败单预留');
    expect(await text()).toContain('核实前不释放');
    expect(await text()).toContain('19 分 52 秒');
    expect(await text()).toContain('没有可自动回收的空闲分支');
    expect(await text()).toContain('空闲门槛 24 小时');
    expect(await text()).toContain('状态不明 10');
    expect(await text()).not.toContain('运行清单复核通过');
    const picker = page.getByLabel('选择排队部署');
    await picker.selectOption({ index: 1 });
    expect(await text()).toContain('12.80 秒');
    expect(await text()).toContain('本轮待复核');
    expect(await text()).toContain('一次未见受阻');
    expect(await text()).toContain('未判恢复');
    expect(await text()).not.toContain('已形成预警');
    await picker.selectOption({ index: 3 });
    expect(await text()).toContain('2.90 秒');
    expect(await text()).not.toContain('由失败单预留');
    expect(await page.locator('.st-cells [data-lit]').count()).toBe(1);
    await picker.selectOption('0');
    expect(await text()).toContain('12.00 秒');
    expect(await text()).toContain('512 MB 由失败单预留');
    await page.setViewportSize({ width: 360, height: 800 });
    expect(await page.locator('.st-live-events time:visible').count()).toBe(5);
    await page.setViewportSize({ width: 1440, height: 900 });
    await button('核对最近一笔原单');
    const receipt = page.locator('.st-outcome');
    expect(await receipt.innerText()).toContain('327 毫秒');
    expect(await receipt.innerText()).toContain('19 分 51 秒');
    await page.keyboard.press('Escape');
    await receipt.waitFor({ state: 'detached' });
    await page.evaluate(() => (window as unknown as { checkQueue(): void }).checkQueue());
    await page.getByText('队列预警仍在复核中').waitFor();
    expect(await text()).toContain('1 / 2');
    expect(await text()).not.toContain('空闲门槛');
    expect(await text()).not.toContain('由失败单预留');
    expect(await text()).not.toContain('运行清单复核通过');
    await page.evaluate(() => (window as unknown as { checkQueue(): void }).checkQueue());
    await page.getByText('原单已超时。', { exact: false }).waitFor();
    expect(await text()).not.toContain('运行清单复核通过');
    await page.evaluate(() => (window as unknown as { checkQueue(): void }).checkQueue());
    await page.getByText('不触发内存重试', { exact: false }).waitFor();
    await button('核对最近一笔原单');
    expect(await receipt.innerText()).toContain('本地产物未确认');
    expect(await receipt.innerText()).not.toContain('首次超时错误');
    await page.keyboard.press('Escape');
    await receipt.waitFor({ state: 'detached' });
    await page.clock.fastForward(46000);
    await page.getByText('暂时无法核对部署状态').waitFor();
    expect(await text()).not.toContain('958 MB');
    await page.locator('.mh-source select').selectOption('memory');
    await page.locator('.st-seek').waitFor();
    expect(await text()).not.toContain('MAP 测试分支已恢复');
    await button('跳转到关联判断');
    expect(await text()).toContain('5 → 1');
    expect(await page.locator('.st-cells [data-lit]').count()).toBe(10);
    await button('核对回执');
    const drawer = page.locator('.st-drawer');
    expect(await drawer.innerText()).not.toContain('部署终止');
    expect(await drawer.innerText()).not.toContain('公网');
    await page.keyboard.press('Escape');
    await drawer.waitFor({ state: 'detached' });
    await button('跳转到处置结果');
    expect(await text()).toContain('9 / 9');
    expect(await page.locator('.st-public [data-tone="ok"]').count()).toBe(9);
    await button('跳转到容量预警');
    expect(await page.locator('.st-cells [data-lit]').count()).toBe(0);
    expect(await text()).not.toContain('已恢复');
    expect(await text()).not.toContain('12 分 12 秒');
    await page.locator('.mh-source select').selectOption('queue');
    await button('跳转到首次采样');
    expect(await text()).toContain('0.84');
    expect(await text()).not.toContain('11.16');
    await button('跳转到写入预警');
    expect(await text()).toContain('11.16');
    expect(await text()).not.toContain('原部署完成');
    await button('核对回执');
    expect(await drawer.innerText()).toContain('14:39:28.601');
    expect(await drawer.innerText()).not.toContain('14:46');
    await page.keyboard.press('Escape');
    await drawer.waitFor({ state: 'detached' });
    await button('跳转到读数缺失');
    expect(await text()).toContain('暂停结案');
    expect(await text()).toContain('缺测');
    await button('跳转到队列复核');
    expect(await text()).not.toContain('原部署完成');
    await button('跳转到原单完成');
    expect(await text()).toContain('原部署完成，无需重提');
    expect(await text()).not.toContain('公网');
    await button('跳转到原单入队');
    expect(await text()).not.toContain('11.16');
    expect(attempts).toEqual([]);
    expect(errors).toEqual([]);
  } finally { await browser.close(); }
}, 60000);
