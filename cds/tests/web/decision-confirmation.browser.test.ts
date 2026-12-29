import path from 'node:path';
import { build } from 'esbuild';
import { chromium } from 'playwright';
import { expect, it } from 'vitest';

it('成员跨登录核对后才能确认，票据不进入跳转链接、查询参数或回顾页', async () => {
  const bundle = await build({
    stdin: {
      resolveDir: path.resolve('web'), loader: 'tsx', contents: `
        import { createRoot } from 'react-dom/client';
        import { BrowserRouter, Route, Routes } from 'react-router-dom';
        import { prepareDecisionLink } from './src/lib/decisionConfirmation';
        import { LoginPage } from './src/pages/LoginPage';
        import { DecisionConfirmationPage } from './src/pages/DecisionConfirmationPage';
        prepareDecisionLink();
        createRoot(document.getElementById('root')).render(<BrowserRouter><Routes>
          <Route path="/login" element={<LoginPage />} />
          <Route path="/confirm-decision" element={<DecisionConfirmationPage />} />
        </Routes></BrowserRouter>);`,
    },
    alias: { '@': path.resolve('web/src') }, define: { 'process.env.NODE_ENV': '"production"', 'import.meta.env': '{}' },
    format: 'esm', loader: { '.css': 'empty', '.svg': 'dataurl', '.webp': 'dataurl' }, jsx: 'automatic', bundle: true, write: false,
  });
  const browser = await chromium.launch(process.env.CDS_CHROMIUM_PATH
    ? { executablePath: process.env.CDS_CHROMIUM_PATH } : { channel: 'chrome' });
  try {
    const page = await browser.newPage({ viewport: { width: 375, height: 812 } });
    page.setDefaultTimeout(6000);
    const requests: string[] = [];
    const confirmations: unknown[] = [];
    let releaseReview!: () => void;
    const reviewReady = new Promise<void>(resolve => { releaseReview = resolve; });
    const token = 't'.repeat(43);
    const view = { projectId: 'team', proposalId: 'PRO-team', expectedVersion: 1, requestId: 'fixture',
      expiresAt: new Date(Date.now() + 900_000).toISOString() };
    const base = 'https://cds.example.test';
    const fragment = '#project=team&proposal=PRO-team&ticket=' + token;
    await page.route('**/*', async route => {
      const req = route.request();
      requests.push(req.url());
      const url = new URL(req.url());
      if (req.resourceType() === 'document') return route.fulfill({ contentType: 'text/html',
        body: '<div id="root"></div><script type="module" src="/ui.js"></script>' });
      if (url.pathname === '/ui.js') return route.fulfill({ contentType: 'text/javascript', body: bundle.outputFiles[0].text });
      const p = url.pathname.replace(/^\/_cds\//, '/');
      if (p === '/api/auth/public-status') return route.fulfill({ json: {
        mode: 'sso', loginMethods: { local: false, sso: true }, sso: { enabled: true, label: '测试登录' },
      } });
      if (p === '/api/auth/bootstrap-status') return route.fulfill({ json: { needsBootstrap: false } });
      if (p === '/api/auth/sign-in-notice') return route.fulfill({ json: { notice: null } });
      if (p === '/api/projects/team/planning/decision-confirmations/review') {
        if (confirmations.length) return route.fulfill({ status: 409, json: { error: 'already_confirmed' } });
        await reviewReady;
        return route.fulfill({ json: { ...view, status: 'pending', member: { id: 'alice', label: '项目成员' },
          draft: { title: '导出后再通知', rationale: '不用守着页面等' }, source: { ref: '会议记录' } } });
      }
      if (p === '/api/projects/team/planning/decision-confirmations/confirm') {
        confirmations.push(req.postDataJSON());
        return route.fulfill({ json: { ...view, status: 'confirmed', decisionId: 'ADR-team' } });
      }
      return route.fulfill({ status: 401, json: {} });
    });
    await page.goto(base + '/login?choose_account=1&redirect=%2Fconfirm-decision' + fragment);
    const login = page.getByRole('link', { name: '测试登录' });
    await login.waitFor();
    const href = new URL((await login.getAttribute('href'))!, base);
    expect(href.href).not.toContain(token);
    expect(page.url()).not.toContain(token);
    await page.goto(base + href.searchParams.get('redirect'));
    const submit = page.getByRole('button', { name: '确认并记录' });
    await page.getByRole('status', { name: '正在核对决定和登录账号' }).waitFor();
    expect(await submit.count()).toBe(0);
    releaseReview();
    await submit.waitFor();
    expect(await page.locator('body').innerText()).toContain('不用守着页面等');
    expect(confirmations).toHaveLength(0);
    await submit.click();
    await page.getByRole('heading', { name: '决定已确认' }).waitFor();
    expect(confirmations).toEqual([{ proposalId: 'PRO-team', ticket: token, memberId: 'alice' }]);
    expect(await page.getByRole('link', { name: '查看决策记录' }).getAttribute('href'))
      .toBe('/engineering-planning?project=team&kind=decision&item=ADR-team');
    await page.goto(base + '/confirm-decision' + fragment);
    await page.getByText('这条决定已经确认，无需重复操作。').waitFor();
    expect(await submit.count()).toBe(0);
    expect(confirmations).toHaveLength(1);
    expect(requests.every(url => !url.includes(token))).toBe(true);
  } finally { await browser.close(); }
}, 30_000);
