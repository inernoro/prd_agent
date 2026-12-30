import path from 'node:path';
import { createRequire } from 'node:module';
import { readFile } from 'node:fs/promises';
import { build } from 'esbuild';
import { MOBILE_AESTHETIC_FN } from '../../../.claude/skills/cds/scripts/design/states-core.mjs';
import { chromium } from 'playwright';
import { expect, it } from 'vitest';

const web = createRequire(path.resolve('web/package.json'));

// Use the production Dialog portal, both approval consumers and the real CSS.
// Radix deliberately locks background clicks. The inbox used to override that
// lock and float above the operation awaiting a decision on a narrow screen.
it.each([
  ['预览日志、临时查表和反馈按具体任务批准与收回', ['logs', 'table-light', 'feedback', 'table-compact']],
  ['单份草稿可在深色、浅色和窄屏上核对、批准并收回', ['draft', 'draft-light', 'draft-compact']],
  ['通知先到或后到均不挡住运维决定，稍后处理不代批且保留项目提醒', ['project', 'operator', 'center', 'index', 'upgrade', 'upgrade-light']],
] as const)('%s', async (_, scenarios) => {
  const bundle = await build({
    stdin: { resolveDir: path.resolve('web'), loader: 'tsx', contents: `
      import { createRoot } from 'react-dom/client';
      import { MemoryRouter } from 'react-router-dom';
      import { SiteNoticeInbox } from './src/components/SiteNoticeInbox';
      import { OperatorApprovalModal } from './src/components/OperatorApprovalModal';
      createRoot(document.getElementById('root')).render(<MemoryRouter>
        <SiteNoticeInbox canReadAccessRequests includeOperations={false} />
        <OperatorApprovalModal onInboxChange={() => {}} />
      </MemoryRouter>);
    ` },
    alias: { '@': path.resolve('web/src') }, jsx: 'automatic', format: 'esm', bundle: true, write: false,
    define: { 'process.env.NODE_ENV': '"production"', 'import.meta.env': '{}' },
    loader: { '.css': 'empty', '.svg': 'dataurl', '.webp': 'dataurl' },
  });
  const { css } = await web('postcss')([web('tailwindcss')({
    ...web('tailwindcss/loadConfig')(path.resolve('web/tailwind.config.js')),
    content: ['web/src/components/{SiteNoticeInbox,AccessRequestInbox,OperatorApprovalModal,ui/dialog,ui/button}.tsx'],
  })]).process(await readFile('web/src/index.css', 'utf8'), { from: path.resolve('web/src/index.css') });
  const touchCss = await readFile('web/src/styles/cds-borderless-surface.css', 'utf8');
  const browser = await chromium.launch(process.env.CDS_CHROMIUM_PATH
    ? { executablePath: process.env.CDS_CHROMIUM_PATH } : { channel: 'chrome' });
  try {
    for (const first of scenarios) {
      const draft = first.startsWith('draft');
      const task = first.startsWith('table') ? {
        label: 'feature/activity-list', action: '允许只读查表', purpose: '核对活动列表为空的原因，抽查预览库中的活动记录。',
        agent: '预览助手', time: '15 分钟', key: 'dbo.Activity', restricted: '不能写入',
        target: { kind: 'table-read', branchId: 'activities', resourceId: 'infra:preview-sql',
          database: 'activity_preview', table: 'dbo.Activity' + (first.endsWith('compact') ? 'Item'.repeat(20) : ''), minutes: 15 },
      } : first === 'logs' ? {
        label: 'feature/activity-list', action: '允许查看日志', purpose: '活动列表加载失败，检查预览服务最近的报错。',
        agent: '预览助手', time: '30 分钟', key: 'activity-api', restricted: '不能执行命令',
        target: { kind: 'preview-logs', branchId: 'activities', profileId: 'activity-api' },
      } : first === 'feedback' ? {
        label: '活动列表改版', action: '允许提交反馈', purpose: '把手机上筛选按钮被遮挡的问题反馈给设计师，跟进修改。',
        agent: '实施助手', time: '24 小时', key: 'DSN-ABCD · V3', restricted: '不能改稿',
        target: { kind: 'design-feedback', designId: 'DSN-ABCD', version: 3 },
      } : undefined;
      const scoped = draft || !!task;
      const page = await browser.newPage({ viewport: first.endsWith('compact')
        ? { width: 320, height: 568 } : { width: 390, height: 844 }, hasTouch: true });
      let taskStatus = 'pending';
      page.setDefaultTimeout(6_000);
      const writes: string[] = [], errors: string[] = [];
      page.on('pageerror', e => errors.push(e.message));
      let release!: () => void;
      const second = new Promise<void>(resolve => { release = resolve; });
      await page.route('**/*', async route => {
        const r = route.request();
        const url = new URL(r.url());
        if (r.method() !== 'GET') {
          if (scoped && url.pathname.endsWith('/access-requests/req-draft/approve')) {
            const payload = r.postDataJSON();
            writes.push(task ? payload.taskId + '/' + payload.taskKind : payload.draftBoardId);
            taskStatus = 'approved';
            return route.fulfill({ json: { approved: true } });
          }
          if (scoped && url.pathname.endsWith('/access-requests/req-draft/revoke')) {
            writes.push('revoke');
            taskStatus = 'cancelled';
            return route.fulfill({ json: { cancelled: true } });
          }
          writes.push(r.method());
          return route.abort();
        }
        if (r.resourceType() === 'document') return route.fulfill({ contentType: 'text/html', body:
          '<!doctype html><html><head><meta charset="utf-8"><style>' + css + touchCss + '</style></head>' +
          '<body data-theme="' + (first.endsWith('light') ? 'light' : 'dark') + '"><div id="cds-information-center-host"></div><div id="root"></div>' +
          '<script type="module" src="/fixture.js"></script></body></html>' });
        if (url.pathname === '/fixture.js') return route.fulfill({ contentType: 'text/javascript', body: bundle.outputFiles[0].text });
        if (url.pathname.endsWith('/access-requests')) {
          if (task) return route.fulfill({ json: { requests: [{ id: 'req-draft', status: taskStatus,
            projectId: 'demo', projectName: 'CodeActivityCenter', agentName: task.agent, purpose: task.purpose,
            createdAt: new Date().toISOString(), expiresAt: new Date(Date.now() + 86400000).toISOString(),
            task: { label: task.label, target: task.target } }] } });
          if (draft) return route.fulfill({ json: { requests: [{ id: 'req-draft', status: taskStatus,
            projectId: 'demo', projectName: 'CDS Self', agentName: '设计助手', purpose: '让项目成员核对手机上能否看清申请范围并一键处理。', createdAt: new Date().toISOString(),
            expiresAt: new Date(Date.now() + 86400000).toISOString(),
            draftTask: { boardId: 'BRD-1234', title: first === 'draft-compact' ? '手机审批'.repeat(20) : '手机审批改版',
              topicKey: 'mobile' } }] } });
          if (first === 'operator') await second;
          return route.fulfill({ json: { requests: [{ id: 'project', status: 'pending', agentName: 'fixture',
            projectId: 'demo', purpose: '测试', createdAt: new Date().toISOString() }] } });
        }
        if (url.pathname.endsWith('/operator/requests')) {
          if (scoped) return route.fulfill({ json: { pending: [] } });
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
          } : { opId: 'host.stats', opName: '主机概览', opDanger: 'safe' };
          return route.fulfill({ json: { pending: [{ id: 'operation', status: 'pending', ...op,
            requestedBy: 'fixture', requestedAt: new Date().toISOString() }] } });
        }
        return route.fulfill({ json: {} });
      });
      try {
        await page.goto('https://cds.example.test/project-list');
        const notice = page.getByTestId('cds-access-request-floating').locator('section');
        if (scoped) {
          await notice.waitFor();
          const approve = notice.getByRole('button', { name: task?.action || '允许做这份草稿' });
          const expected = task ? 'req-draft/' + task.target.kind : 'BRD-1234';
          const content = await notice.innerText();
          const required = task ? [task.key, task.label, task.restricted, '最长 ' + task.time, task.purpose, 'CodeActivityCenter']
            : ['最长 24 小时', '不含其他草稿', '同仓联合项目可见', 'CDS Self', '核对手机上能否看清申请范围'];
          for (const field of required) expect(content).toContain(field);
          expect(await notice.evaluate(node => node.scrollWidth <= node.clientWidth)).toBe(true);
          const metrics = await page.evaluate(MOBILE_AESTHETIC_FN, '[data-testid="cds-access-request-floating"]');
          expect(metrics.issues).toEqual([]);
          for (const button of await notice.getByRole('button').all()) {
            const hit = await button.evaluate(node => {
              const rect = node.getBoundingClientRect();
              const style = getComputedStyle(node, '::after');
              return { width: Math.max(rect.width, parseFloat(style.minWidth) || 0),
                height: Math.max(rect.height, parseFloat(style.minHeight) || 0) };
            });
            expect(Math.min(hit.height, hit.width)).toBeGreaterThanOrEqual(44);
          }
          const box = await approve.boundingBox();
          expect(box!.y + box!.height).toBeLessThanOrEqual(page.viewportSize()!.height);
          expect(await approve.evaluate(node => {
            const rect = node.getBoundingClientRect();
            return node.contains(document.elementFromPoint(rect.left + rect.width / 2, rect.top + rect.height / 2));
          })).toBe(true);
          if (process.env.CDS_TASK_SCREENSHOTS) await page.screenshot({ path: path.join(process.env.CDS_TASK_SCREENSHOTS, first + '.png') });
          await approve.tap();
          await notice.waitFor({ state: 'hidden' });
          expect(writes).toEqual([expected]);
          await page.getByRole('button', { name: /^信息中心/ }).tap();
          const active = page.getByRole('region', { name: '生效中的任务授权' });
          await active.getByRole('button', { name: '收回授权' }).tap();
          await active.waitFor({ state: 'hidden' });
          expect(writes).toEqual([expected, 'revoke']);
          expect(errors).toEqual([]);
          continue;
        }
        const modal = page.getByRole('dialog', { name: '需要你的明确授权', exact: true });
        const later = modal.getByRole('button', { name: '稍后处理', exact: true });
        await (first === 'operator' ? later : notice).waitFor();
        const center = page.getByTestId('cds-information-center-panel');
        if (first === 'center') {
          // The positioned portal is still mounted if a request arrives while the panel is open.
          await page.getByRole('button', { name: /^信息中心/ }).tap();
          await center.waitFor();
          expect(await center.evaluate(panel => panel.style.visibility)).toBe('visible');
        }
        release();
        await notice.waitFor({ state: 'attached' });
        await later.waitFor();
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
        await notice.waitFor();
        expect(await notice.innerText()).toContain('fixture');
        if (first === 'center') await center.waitFor();
        expect(writes).toEqual([]);
        expect(errors).toEqual([]);
      } finally {
        release();
        await page.close();
      }
    }
  } finally {
    await browser.close();
  }
}, 75_000);
