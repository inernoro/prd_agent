import path from 'node:path';
import { createRequire } from 'node:module';
import { readFile } from 'node:fs/promises';
import { build } from 'esbuild';
import { chromium, type Browser } from 'playwright';
import { afterAll, beforeAll, expect, it } from 'vitest';
import { AGENT_APPROVAL_POLICY, agentApprovalPrompt } from '../../src/shared/agent-approval-policy.js';

let browser: Browser;
let script: string;
let styles: string;

// 只编译、启动一次。每个场景都在全新的浏览器上下文里操作。
beforeAll(async () => {
  const bundle = await build({
    stdin: {
      resolveDir: path.resolve('web'), loader: 'tsx', contents: `
        import { createRoot } from 'react-dom/client';
        import { MemoryRouter } from 'react-router-dom';
        import { ConsoleAuthContext } from './src/lib/consoleAuthContext';
        import { AccessKeysTab } from './src/pages/cds-settings/tabs/AccessKeysTab';
        const root = createRoot(document.getElementById('root'));
        const status = {enabled:true, user:{id:'owner-fixture'}};
        let n = 0;
        window.mountKeys = () => root.render(<MemoryRouter initialEntries={[location.pathname + location.search + location.hash]}><ConsoleAuthContext.Provider value={{status}}>
          <AccessKeysTab key={++n} onToast={() => {}} />
        </ConsoleAuthContext.Provider></MemoryRouter>);
        window.mountKeys();
      `,
    },
    define: { 'process.env.NODE_ENV': '"production"', 'import.meta.env': '{}' },
    alias: { '@': path.resolve('web/src') }, jsx: 'automatic', loader: { '.css': 'empty', '.svg': 'dataurl' },
    bundle: true, write: false,
  });
  script = bundle.outputFiles[0].text;
  const web = createRequire(path.resolve('web/package.json'));
  const { css } = await web('postcss')([web('tailwindcss')({
    ...web('tailwindcss/loadConfig')(path.resolve('web/tailwind.config.js')),
    content: ['web/src/pages/cds-settings/tabs/AccessKeysTab.tsx', 'web/src/components/ui/{dialog,button}.tsx'],
  })]).process(await readFile('web/src/index.css', 'utf8'), { from: path.resolve('web/src/index.css') });
  styles = css + await readFile('web/src/styles/cds-borderless-surface.css', 'utf8');
  browser = await chromium.launch(process.env.CDS_CHROMIUM_PATH
    ? { executablePath: process.env.CDS_CHROMIUM_PATH } : { channel: 'chrome' });
}, 30_000);

afterAll(async () => { await browser?.close(); });

it('签发回执不确定时弹窗关闭仍展示核对入口，换页不能隐去风险或重复签发', async () => {
  const page = await browser.newPage();
  try {
    page.setDefaultTimeout(6_000);
    const errors: string[] = [];
    let count = 0;
    page.on('pageerror', e => errors.push(e.message));
    await page.route('**/*', route => {
      const req = route.request(), url = new URL(req.url());
      if (url.origin !== 'https://cds.example.test') return route.abort();
      if (url.pathname === '/') return route.fulfill({ contentType: 'text/html', body: '<main id="root"></main>' });
      if (req.method() === 'GET') {
        if (url.pathname.endsWith('/projects')) return route.fulfill({ json: { projects: [] } });
        if (url.pathname.endsWith('/global-agent-keys/catalog')) return route.fulfill({ json: { keys: [] } });
      }
      if (url.pathname.endsWith('/global-agent-keys') && req.method() === 'POST') {
        count++;
        return route.fulfill({ status: count === 1 ? 422 : 500, json: { error: '合成回执' } });
      }
      return route.abort();
    });
    await page.goto('https://cds.example.test/');
    await page.addScriptTag({ content: script });
    const button = (name: string) => page.getByRole('button', { name, exact: true });
    const pending = page.getByRole('alert').filter({ hasText: '签发结果未确认' });
    await button('签发新 Key').click();
    await page.getByRole('combobox', { name: '能访问' }).selectOption({ label: '只能创建新项目' });
    await button('签发').click();
    await page.getByRole('dialog').getByText(/签发被拒绝/).waitFor();
    expect(await pending.count()).toBe(0);
    await button('签发').click();
    await page.getByRole('dialog').waitFor({ state: 'hidden' });
    await pending.waitFor();
    expect(await button('签发待核对').isDisabled()).toBe(true);
    await button('审批方式').click();
    await page.getByRole('dialog', { name: '审批方式' }).waitFor();
    await page.keyboard.press('Escape');
    await page.getByRole('dialog').waitFor({ state: 'hidden' });
    expect(await pending.isVisible()).toBe(true);
    expect(await button('签发待核对').isDisabled()).toBe(true);
    const refresh = page.waitForResponse(r => r.url().endsWith('/global-agent-keys/catalog'));
    await page.evaluate(() => (window as any).mountKeys());
    await refresh;
    await button('我已核对并处理，重新准备签发').waitFor();
    expect(await pending.isVisible()).toBe(true);
    expect(await button('签发待核对').isDisabled()).toBe(true);
    expect(count).toBe(2);
    expect(errors).toEqual([]);
  } finally {
    await page.close();
  }
}, 25_000);

it.each([1366, 320])('%ipx 页头展示同源审批方式，复制不带项目或凭据，不触发申请', async width => {
  const origin = 'https://cds.example.test';
  const compact = width === 320;
  const height = compact ? 568 : 768;
  const page = await browser.newPage({ viewport: { width, height } });
  try {
    page.setDefaultTimeout(5_000);
    const writes: string[] = [];
    await page.route('**/*', route => {
      const req = route.request(), { pathname } = new URL(req.url());
      if (req.method() !== 'GET') writes.push(req.method());
      if (pathname === '/cds-settings') return route.fulfill({ contentType: 'text/html', body:
        '<!doctype html><meta charset="utf-8"><style>' + styles + '</style><main id="root"></main>' });
      if (pathname.endsWith('/projects')) return route.fulfill({ json: { projects: [{ id: 'private-project', name: '超长项目名称'.repeat(20) }] } });
      if (pathname.endsWith('/global-agent-keys/catalog')) return route.fulfill({ json: compact ? {} : { keys: [] } });
      return route.abort();
    });
    await page.goto(origin + '/cds-settings' + (compact ? '?project=private-project' : '') + '#access-keys');
    await page.evaluate(fail => {
      Object.defineProperty(navigator, 'clipboard', { value: { writeText: async (text: string) => {
        if (fail) throw new Error('禁止复制');
        (window as any).copied = text;
      } } });
    }, compact);
    await page.addScriptTag({ content: script });
    const button = (name: string) => page.getByRole('button', { name, exact: true });
    if (compact) await page.getByText(/Key 列表格式无法识别/).first().waitFor();
    const trigger = button('审批方式');
    const rect = (await trigger.boundingBox())!;
    expect(rect.x).toBeGreaterThan(width / 2);
    expect(rect.x + rect.width).toBeLessThanOrEqual(width + 1);
    expect(rect.y).toBeLessThan(64);
    if (compact) expect(rect.height).toBeGreaterThanOrEqual(44);
    await trigger.click();
    const dialog = page.getByRole('dialog', { name: '审批方式' });
    const body = dialog.getByRole('region');
    await body.waitFor();
    expect(await dialog.getByRole('listitem').allTextContents())
      .toEqual(AGENT_APPROVAL_POLICY.rules.map((rule, i) => `${i + 1}${rule.label}${rule.when}${rule.action}`));
    expect(await dialog.innerText()).toContain(AGENT_APPROVAL_POLICY.grouping);
    expect(await body.evaluate(e => e.scrollWidth <= e.clientWidth + 1)).toBe(true);
    await body.evaluate(e => e.scrollTo(0, e.scrollHeight));
    const copy = button('复制给 Agent');
    const footer = (await copy.boundingBox())!;
    expect(footer.y + footer.height).toBeLessThanOrEqual(height);
    await copy.click();
    const prompt = compact ? await dialog.getByRole('textbox').inputValue() : await page.evaluate(() => (window as any).copied);
    expect(prompt).toBe(agentApprovalPrompt(origin));
    expect(prompt).not.toContain('private-project');
    await page.keyboard.press('Escape');
    await dialog.waitFor({ state: 'detached' });
    await page.waitForFunction(() => document.activeElement?.textContent === '审批方式');
    if (!compact) {
      await button('签发新 Key').click();
      await button('让 Agent 申请').click();
      await page.getByRole('combobox', { name: '能访问' }).selectOption({ label: '只能创建新项目' });
      await button('复制').click();
      const ask = await page.evaluate(() => (window as any).copied);
      expect(ask).toContain(prompt);
      expect(ask).toContain('--new-project');
    }
    expect(writes).toEqual([]);
  } finally {
    await page.close();
  }
}, 30_000);
