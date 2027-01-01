import path from 'node:path';
import { createRequire } from 'node:module';
import { readFile } from 'node:fs/promises';
import { build } from 'esbuild';
import { MOBILE_AESTHETIC_FN } from '../../../.claude/skills/cds/scripts/design/states-core.mjs';
import { chromium, type Browser, type Page } from 'playwright';
import { afterAll, beforeAll, expect, it } from 'vitest';

let browser: Browser;
let script: string;
let styles: string;

beforeAll(async () => {
  const bundle = await build({
    stdin: {
      resolveDir: path.resolve('web'), loader: 'tsx', contents: `
        import { createRoot } from 'react-dom/client';
        import { DeviceConnectPage } from './src/pages/DeviceConnectPage';
        createRoot(document.getElementById('root')).render(<DeviceConnectPage />);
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
    content: ['web/src/pages/DeviceConnectPage.tsx', 'web/src/components/ui/button.tsx'],
  })]).process(await readFile('web/src/index.css', 'utf8'), { from: path.resolve('web/src/index.css') });
  styles = css + await readFile('web/src/styles/cds-borderless-surface.css', 'utf8');
  browser = await chromium.launch(process.env.CDS_CHROMIUM_PATH
    ? { executablePath: process.env.CDS_CHROMIUM_PATH } : { channel: 'chrome' });
}, 45_000);

afterAll(async () => { await browser?.close(); });

const request = 'ic_' + 'a'.repeat(24);
const origin = 'https://cds.example.test';
const endpoint = '/api/identity/connections/' + request + '/self-confirm';
const callback = 'http://127.0.0.1:45678/cds-device/callback?state=fixture&code=example';
const review = {
  accountId: 'account', accountName: '小林', projectId: 'p1', projectName: '活动中心', repository: 'example/activity-center',
};
async function fixture(page: Page, options: {
  theme: string; multiple?: boolean; extend?: boolean; local?: boolean; first?: boolean; collaboration?: boolean; loginFailure?: boolean; unknown?: boolean;
}) {
  page.setDefaultTimeout(10_000);
  const posts: object[] = [];
  let loginChecks = 0;
  await page.route('**/*', route => {
    const req = route.request(), { pathname } = new URL(req.url());
    if (req.url() === callback) return route.fulfill({ contentType: 'text/html', body: '<!doctype html><meta charset="utf-8"><main>本机终端已收到回执</main>' });
    if (pathname === '/connect-device') return route.fulfill({ contentType: 'text/html', body:
      `<!doctype html><html data-theme="${options.theme}"><meta charset="utf-8"><style>${styles}</style><div id="root"></div></html>` });
    if (pathname === '/api/me') return route.fulfill({ status: options.loginFailure && !loginChecks++ ? 503 : 200, json: {} });
    if (pathname === endpoint && req.method() === 'POST') {
      const body = req.postDataJSON();
      posts.push(body);
      if (options.multiple && !body.projectId) {
        return route.fulfill({ json: { repository: review.repository, choices: [
          { id: 'p2', name: '第二项目', slug: 'other' }, { id: 'p1', name: '活动中心', slug: 'events' },
        ] } });
      }
      if (body.approve) return route.fulfill({ json: options.unknown ? {} : { approved: true, ...(options.local ? { callback } : {}) } });
      return route.fulfill({ json: {
        ...review,
        deviceLabel: options.local ? '办公电脑 · 741abc' : '云端工作区 · 63ab12',
        ...(options.extend ? { extendCollaboration: true } : {}),
        ...(options.first ? { createProjectGrant: true } : {}),
        ...(options.collaboration ? { projectCollaboration: true } : {}),
      } });
    }
    return route.abort();
  });
  await page.goto(origin + '/connect-device?request=' + request + (options.local ? '&mode=local' : ''));
  await page.addScriptTag({ content: script });
  return posts;
}

it.each([true, false])('多项目必须主动选择，复核后单独确认，浏览器回调 %s', async local => {
  const page = await browser.newPage({ viewport: { width: 375, height: 720 } });
  try {
    const posts = await fixture(page, { theme: 'dark', local, multiple: true });
    const proof = local ? {} : { code: 'abcd1234abcd1234' };
    if (!local) {
      await page.getByRole('textbox').fill('ABCD 1234 ABCD 1234');
      await page.getByRole('button', { name: '核对接入信息' }).click();
    }
    const choice = page.getByRole('button', { name: /活动中心/ });
    await choice.waitFor();
    expect(posts).toEqual([proof]);
    expect((await page.evaluate(MOBILE_AESTHETIC_FN, 'body')).issues).toEqual([]);
    await choice.click();
    const approve = page.getByRole('button', { name: '确认接入这台设备' });
    await approve.waitFor();
    expect(posts).toEqual([proof, { ...proof, projectId: 'p1' }]);
    await approve.click();
    if (local) await page.waitForURL(callback);
    else await page.getByText(/无需转发 Key/).waitFor();
    expect(posts[2]).toEqual({ ...proof, accountId: 'account', projectId: 'p1', approve: true });
  } finally { await page.close(); }
}, 45000);

it.each([
  [320, 'light', false], [375, 'light', true], [375, 'dark', true],
  [1440, 'light', false], [1440, 'dark', true],
] as const)('%ipx %s 只在首次登记预览权限时明确提交授权，云端确认码核对与最终确认分开', async (width, theme, first) => {
  const mobile = width < 768;
  const page = await browser.newPage({ viewport: { width, height: mobile ? 812 : 900 }, reducedMotion: 'reduce' });
  const screenshot = async (name: string) => {
    if (process.env.CDS_DEVICE_SCREENSHOTS) await page.screenshot({ path: `${process.env.CDS_DEVICE_SCREENSHOTS}/${width}-${theme}-${name}.png` });
  };
  const check = async () => {
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(width);
    if (mobile) expect((await page.evaluate(MOBILE_AESTHETIC_FN, 'body')).issues).toEqual([]);
  };
  try {
    const collaboration = theme === 'dark' || width === 1440;
    const posts = await fixture(page, { theme, first, collaboration });
    const code = page.getByRole('textbox');
    const verify = page.getByRole('button', { name: '核对接入信息' });
    await code.waitFor();
    await check();
    await screenshot('本人接入');
    expect(await verify.isDisabled()).toBe(true);
    await code.fill('ABCD 1234 ABCD 1234');
    await verify.click();
    const approve = page.getByRole('button', { name: collaboration
      ? first ? '授权项目协作并接入' : '确认接入项目协作'
      : first ? '授权此项目预览并接入' : '确认接入这台设备' });
    await approve.waitFor();
    await check();
    await screenshot('本人核对');
    expect(await page.getByText(/不获得系统管理员权限/).count()).toBe(first ? 1 : 0);
    expect(await page.getByText(/设计、实施反馈、工程规划和验收，不含生产发布/).count()).toBe(collaboration ? 1 : 0);
    expect(await page.getByText('云端工作区 · 63ab12').count()).toBe(1);
    expect(await page.getByText('活动中心', { exact: false }).count()).toBeGreaterThan(0);
    expect(await page.getByRole('textbox').count()).toBe(0);
    expect(posts).toEqual([{ code: 'abcd1234abcd1234' }]);
    if (mobile) await page.setViewportSize({ width, height: 320 });
    await approve.click();
    await page.getByText(/无需转发 Key/).waitFor();
    expect(posts).toEqual([
      { code: 'abcd1234abcd1234' },
      { code: 'abcd1234abcd1234', accountId: 'account', projectId: 'p1', approve: true,
        ...(first ? { createProjectGrant: true } : {}), ...(collaboration ? { projectCollaboration: true } : {}) },
    ]);
  } finally {
    await page.close();
  }
}, 45_000);

it('本机确认后只跳转到回执中的本机终端，不要求再输入确认码', async () => {
  const page = await browser.newPage({ viewport: { width: 1440, height: 900 } });
  try {
    const posts = await fixture(page, { theme: 'light', local: true, collaboration: true });
    await page.getByText('办公电脑 · 741abc').waitFor();
    expect(posts).toEqual([{}]);
    expect(await page.getByRole('textbox').count()).toBe(0);
    await page.getByRole('button', { name: '确认接入项目协作' }).click();
    await page.waitForURL(callback);
    await page.getByText('本机终端已收到回执').waitFor();
    expect(page.url()).toBe(callback);
    expect(posts).toEqual([{}, { accountId: 'account', projectId: 'p1', projectCollaboration: true, approve: true }]);
  } finally {
    await page.close();
  }
}, 45_000);

it('本机模式登录检查失败可重查，批准回执不完整时停止重发', async () => {
  const page = await browser.newPage({ viewport: { width: 375, height: 812 }, reducedMotion: 'reduce' });
  try {
    const posts = await fixture(page, { theme: 'light', local: true, loginFailure: true, unknown: true });
    await page.getByText(/暂时无法检查登录状态/).waitFor();
    expect(posts).toEqual([]);
    await page.getByRole('button', { name: '重新检查' }).click();
    await page.getByText('办公电脑 · 741abc').waitFor();
    expect(posts).toEqual([{}]);
    expect(await page.getByRole('textbox').count()).toBe(0);
    expect((await page.evaluate(MOBILE_AESTHETIC_FN, 'body')).issues).toEqual([]);
    if (process.env.CDS_DEVICE_SCREENSHOTS) await page.screenshot({ path: process.env.CDS_DEVICE_SCREENSHOTS + '/375-light-本机复用.png' });
    await page.getByRole('button', { name: '确认接入这台设备' }).click();
    await page.getByText('接入结果待核对').waitFor();
    expect(posts).toEqual([{}, { accountId: 'account', projectId: 'p1', approve: true }]);
    expect(await page.getByRole('button').count()).toBe(0);
  } finally {
    await page.close();
  }
}, 45_000);

it('在原连接上补充协作时明确列出影响，保留原 Key', async () => {
  const page = await browser.newPage({ viewport: { width: 375, height: 700 }, isMobile: true, hasTouch: true });
  try {
    const posts = await fixture(page, { theme: 'light', collaboration: true, extend: true });
    await page.getByRole('textbox').fill('abcd1234abcd1234');
    await page.getByRole('button', { name: '核对接入信息' }).tap();
    await page.getByText(/保留原项目 Key/).waitFor();
    await page.getByRole('button', { name: '为原连接开通项目协作' }).tap();
    await page.getByText(/无需转发 Key/).waitFor();
    expect(posts[1]).toMatchObject({ projectId: 'p1', extendCollaboration: true, projectCollaboration: true });
  } finally { await page.close(); }
}, 45_000);
