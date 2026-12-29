import path from 'node:path';
import { createRequire } from 'node:module';
import { readFile } from 'node:fs/promises';
import { build } from 'esbuild';
import { chromium } from 'playwright';
import { expect, it } from 'vitest';

const web = createRequire(path.resolve('web/package.json'));

// Use the production Dialog portal, both approval consumers and the real CSS.
// Radix deliberately locks background clicks. The inbox used to override that
// lock and float above the operation awaiting a decision on a narrow screen.
it('通知先到或后到均不挡住运维决定，稍后处理不代批且保留项目提醒', async () => {
  const bundle = await build({
    stdin: { resolveDir: path.resolve('web'), loader: 'tsx', contents: `
      import { createRoot } from 'react-dom/client';
      import { MemoryRouter } from 'react-router-dom';
      import { SiteNoticeInbox } from './src/components/SiteNoticeInbox';
      import { OperatorApprovalModal } from './src/components/OperatorApprovalModal';
      import { useState } from 'react';
      function Fixture() {
        const [inbox, setInbox] = useState({ pending: [], alerts: [] });
        return <>
          <SiteNoticeInbox canReadAccessRequests includeOperations={false} operatorInbox={inbox} />
          <OperatorApprovalModal onInboxChange={setInbox} />
        </>;
      }
      createRoot(document.getElementById('root')).render(<MemoryRouter><Fixture /></MemoryRouter>);
    ` },
    alias: { '@': path.resolve('web/src') }, jsx: 'automatic', format: 'esm', bundle: true, write: false,
    define: { 'process.env.NODE_ENV': '"production"', 'import.meta.env': '{}' },
    loader: { '.css': 'empty', '.svg': 'dataurl', '.webp': 'dataurl' },
  });
  const { css } = await web('postcss')([web('tailwindcss')({
    ...web('tailwindcss/loadConfig')(path.resolve('web/tailwind.config.js')),
    content: ['web/src/components/{SiteNoticeInbox,AccessRequestInbox,OperatorApprovalModal,OperatorRecords,ui/dialog,ui/button}.tsx'],
  })]).process(await readFile('web/src/index.css', 'utf8'), { from: path.resolve('web/src/index.css') });
  const browser = await chromium.launch(process.env.CDS_CHROMIUM_PATH
    ? { executablePath: process.env.CDS_CHROMIUM_PATH } : { channel: 'chrome' });
  try {
    for (const first of ['project', 'operator', 'center', 'index', 'upgrade', 'upgrade-light', 'shell', 'shell-light', 'shell-wide', 'shell-wide-light', 'shell-long']) {
      const wide = first.startsWith('shell-wide');
      const viewport = wide ? { width: 1440, height: 900 } : first === 'shell-long' ? { width: 320, height: 568 }
        : first.startsWith('shell') ? { width: 375, height: 812 } : { width: 390, height: 844 };
      const page = await browser.newPage({ viewport, hasTouch: true });
      page.setDefaultTimeout(6_000);
      const writes: string[] = [], errors: string[] = [];
      page.on('pageerror', e => errors.push(e.message));
      let release!: () => void;
      let revoked = false;
      const second = new Promise<void>(resolve => { release = resolve; });
      await page.route('**/*', async route => {
        const r = route.request();
        const url = new URL(r.url());
        if (r.method() !== 'GET') {
          writes.push(r.method() + ' ' + url.pathname);
          if (first === 'shell' && url.pathname.endsWith('/operator/grants/grant-1/revoke')) {
            revoked = true;
            return route.fulfill({ json: { ok: true, revoked: true } });
          }
          return route.abort();
        }
        if (r.resourceType() === 'document') return route.fulfill({ contentType: 'text/html', body:
          '<!doctype html><html><head><meta charset="utf-8"><style>' + css + '</style></head>' +
          '<body data-theme="' + (first.endsWith('light') ? 'light' : 'dark') + '"><div id="cds-information-center-host"></div><div id="root"></div>' +
          '<script type="module" src="/fixture.js"></script></body></html>' });
        if (url.pathname === '/fixture.js') return route.fulfill({ contentType: 'text/javascript', body: bundle.outputFiles[0].text });
        if (url.pathname.endsWith('/access-requests')) {
          if (first === 'operator') await second;
          return route.fulfill({ json: { requests: [{ id: 'project', status: 'pending', agentName: 'fixture',
            projectId: 'demo', purpose: '测试', createdAt: new Date().toISOString() }] } });
        }
        if (url.pathname.endsWith('/operator/requests')) {
          if (first !== 'operator') await second;
          const op = first === 'operator' ? {
            opId: 'database.sqlserver-preview', opName: '初始化 SQL Server 预览库', opDanger: 'destructive',
            args: { mode: 'existing', login: 'app_ro', readTables: ['dbo.Activity', 'dbo.Extend'],
              databaseTarget: { runtime: 'sqlserver', database: 'demo', migrationLogin: 'cds_migrate_demo',
                owner: 'demo|feature-branch|infra:sql', commitSha: 'a'.repeat(40), binding: 'private-fixture' } },
          } : first.startsWith('upgrade') ? {
            opId: 'database.sqlserver-upgrade', opName: '升级已绑定的 SQL Server 预览库', opDanger: 'destructive',
            args: { projectId: 'demo', branchId: 'feature/upgrade', profileId: 'api',
              tables: { 'dbo.Activity': ['Id'], 'dbo.Prize': ['Id', 'Title'] }, readTables: ['dbo.Activity', 'dbo.Prize'],
              databaseTarget: { runtime: 'sqlserver', database: 'demo', commitSha: 'a'.repeat(40),
                pending: ['20261228085654_ExpandActivityTables'], applied: ['Initial'], previous: ['dbo.Activity'],
                binding: 'private-fixture' } },
          } : first === 'index' ? {
            opId: 'maintenance.build-index', opName: '查询索引', opDanger: 'destructive',
            args: { projectId:'prd-agent', branchId:'prd-agent-main', dbName:'demo', docCount:1_002_000,
              indexId:'apirequestlogs.idx_api_request_logs_running_deadline', revision:'private-fixture',
              definition:'{"key":{"Status":1}}', impact:'低峰确认', profileId:'api', catalogSha:'01' },
          } : first.startsWith('shell') ? {
            opId: 'shell.run', opName: '执行任意 shell 命令', opDanger: 'destructive',
            args: { command: first === 'shell-long' ? 'df -h /' + 'long-file-name-'.repeat(160) + 'END' : 'df -h /', other: 'private-fixture' },
            purpose: '检查构建失败是否由根分区空间不足引起', reuseNotice: '已有授权的命令或参数与本次不同。',
          } : { opId: 'host.stats', opName: '主机概览', opDanger: 'safe' };
          const grants = first === 'shell' && !revoked ? [{ id: 'grant-1', requestId: 'original', requestedBy: 'fixture',
            opName: '在 CDS 主机上执行命令', purpose: '核对先前构建占用', autoApprovals: 3, expiresAt: Date.now() + 86400000 }] : [];
          return route.fulfill({ json: { grants, pending: [{ id: 'operation', status: 'pending', ...op,
            requestedBy: 'fixture', requestedAt: new Date().toISOString() }] } });
        }
        return route.fulfill({ json: {} });
      });
      try {
        await page.goto('https://cds.example.test/project-list');
        const notice = page.getByTestId('cds-access-request-floating').locator('section');
        const modal = page.getByRole('dialog', { name: /^需要你的明确授权/ });
        const later = modal.getByRole('button', { name: '稍后处理', exact: true });
        await (first === 'operator' ? later : notice).waitFor();
        const center = page.getByTestId('cds-information-center-panel');
        const inCenter = center.locator('section[aria-label="1 个授权申请需要处理"]');
        const activeNotice = first === 'center' ? inCenter : notice;
        if (first === 'center') {
          // The positioned portal is still mounted if a request arrives while the panel is open.
          await page.getByRole('button', { name: /^信息中心/ }).tap();
          await center.waitFor();
          expect(await center.evaluate(panel => panel.style.visibility)).toBe('visible');
        }
        release();
        await activeNotice.waitFor({ state: 'attached' });
        await later.waitFor();
        expect(await activeNotice.isVisible()).toBe(false);
        expect(await notice.isVisible()).toBe(false);
        if (first === 'center') {
          await center.waitFor({ state: 'attached' });
          expect(await center.isVisible()).toBe(false);
        }
        if (first === 'operator') {
          const text = await modal.innerText();
          expect(text).toContain('使用现有空库');
          expect(text).toContain('demo|feature-branch|infra:sql');
          expect(text).toContain('dbo.Activity、dbo.Extend');
          expect(text).not.toContain('private-fixture');
          expect(text).not.toContain('授权 7 天');
          expect(await modal.getByRole('button', { name: '允许本次' }).count()).toBe(1);
          expect(await modal.evaluate(el => el.scrollWidth <= el.clientWidth)).toBe(true);
        }
        if (first.startsWith('upgrade')) {
          const text = await modal.innerText();
          expect(text).toContain('追加 1 条');
          expect(text).toContain('2 张表、3 列');
          expect(text).toContain('dbo.Prize');
          expect(text).toContain('先备份并校验原库');
          expect(text).not.toContain('private-fixture');
          expect(text).not.toContain('授权 7 天');
          expect(await modal.getByRole('button', { name: '允许本次' }).count()).toBe(1);
          expect(await modal.evaluate(el => el.scrollWidth <= el.clientWidth)).toBe(true);
        }
        if (!wide) {
          const sizes = await modal.locator('button').evaluateAll(buttons => buttons.map(b => [b.textContent, b.offsetWidth, b.offsetHeight]));
          expect(sizes.filter(([, w, h]) => Number(w) < 44 || Number(h) < 44)).toEqual([]);
        }
        if (first.startsWith('shell')) {
          const text = await modal.innerText();
          expect(text).toContain('根分区空间不足');
          expect(await modal.getAttribute('aria-labelledby')).toBeTruthy();
          if (first === 'shell-long') {
            const content = modal.locator('pre');
            await content.focus();
            await page.keyboard.press('End');
            await content.evaluate(el => { el.scrollTop = el.scrollHeight; });
            expect(await content.evaluate(el => el.scrollTop > 0 && el.scrollWidth <= el.clientWidth)).toBe(true);
            expect(await content.textContent()).toMatch(/END$/);
            await modal.locator('summary').last().scrollIntoViewIfNeeded();
            const title = modal.locator('h2');
            await expect(title.evaluate(el => {
              const rect = el.getBoundingClientRect();
              return rect.top >= 0 && rect.bottom < window.innerHeight;
            })).resolves.toBe(true);
            const grant = modal.getByRole('button', { name: '同一命令授权 7 天' });
            expect(await grant.evaluate(el => el.getBoundingClientRect().bottom <= window.innerHeight)).toBe(true);
            expect(await grant.locator('span').evaluate(el => el.offsetHeight <= parseFloat(getComputedStyle(el).lineHeight) + 1)).toBe(true);
          }
          expect(text).toContain('当前 CDS 主机 / root');
          expect(text).toContain('df -h /');
          expect(text).toContain('已有授权的命令或参数与本次不同');
          expect(text).toContain('同一命令授权 7 天');
          expect(text).not.toContain('private-fixture');
          expect(await modal.evaluate(el => el.scrollWidth <= el.clientWidth)).toBe(true);
          if (process.env.CDS_APPROVAL_EVIDENCE) await page.screenshot({ path: path.join(process.env.CDS_APPROVAL_EVIDENCE, first + '.png') });
        }
        if (first === 'index') {
          const text = await modal.innerText();
          expect(text).toContain('仅建 1 条');
          expect(text).toContain('apirequestlogs.idx_api_request_logs_running_deadline');
          expect(text).not.toContain('授权 7 天');
          expect(text).not.toContain('private-fixture');
          expect(await modal.getByRole('button', {name:'允许本次'}).count()).toBe(1);
          expect(await modal.evaluate(el => el.scrollWidth <= el.clientWidth)).toBe(true);
        }
        await later.tap();
        await modal.waitFor({ state: 'hidden' });
        await activeNotice.waitFor();
        expect(await activeNotice.innerText()).toContain('fixture');
        if (first === 'center') await center.waitFor();
        expect(writes).toEqual([]);
        if (first === 'shell') {
          await page.getByRole('button', { name: /^信息中心/ }).tap();
          const summary = center.getByText('有效的运维授权 · 1');
          await summary.tap();
          await inCenter.waitFor();
          expect(await notice.count()).toBe(0);
          expect(await center.locator('button, summary').evaluateAll(nodes => nodes.filter(n => n.offsetHeight > 0 && n.offsetHeight < 44).map(n => n.textContent))).toEqual([]);
          expect(await page.getByRole('button', { name: '批准项目访问' }).count()).toBe(1);
          await center.getByText('已免确认 3 次').waitFor();
          expect(await center.innerText()).toContain('核对先前构建占用');
          expect(await center.innerText()).not.toContain('df -h /');
          if (process.env.CDS_APPROVAL_EVIDENCE) await page.screenshot({ path: path.join(process.env.CDS_APPROVAL_EVIDENCE, 'grants.png') });
          await center.getByRole('button', { name: /^撤销授权.*original/ }).tap();
          await summary.waitFor({ state: 'detached' });
          expect(writes).toEqual(['POST /_cds/api/cds-system/operator/grants/grant-1/revoke']);
          expect(await modal.isVisible()).toBe(false);
        }
        if (first === 'shell-light') {
          await notice.getByRole('button', { name: '稍后在信息中心处理' }).tap();
          await notice.waitFor({ state: 'detached' });
          const bell = page.getByRole('button', { name: /^信息中心/ });
          await bell.tap();
          await inCenter.waitFor();
          await bell.tap();
          await center.waitFor({ state: 'detached' });
          expect(await notice.count()).toBe(0);
          expect(writes).toEqual([]);
        }
        expect(errors).toEqual([]);
      } finally {
        release();
        await page.close();
      }
    }
  } finally {
    await browser.close();
  }
}, 120_000);
