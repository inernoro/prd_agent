import path from 'node:path';
import { createRequire } from 'node:module';
import { readFile } from 'node:fs/promises';
import { build } from 'esbuild';
import { MOBILE_AESTHETIC_FN } from '../../../.claude/skills/cds/scripts/design/states-core.mjs';
import { chromium, type Page } from 'playwright';
import { afterAll, beforeAll, expect, it } from 'vitest';

const web = createRequire(path.resolve('web/package.json'));

// A second administrator can decide a request while a finger (or a key)
// is still down. Use the real approval refresh handler and browser input.
async function reviewQueue(page: Page, scenario: string) {
  const shared = { projectId: 'demo', projectName: 'CodeActivityCenter', agentName: '预览助手',
    createdAt: new Date().toISOString(), status: scenario === 'queue-active' ? 'approved' : 'pending',
    expiresAt: new Date(Date.now() + 1800000).toISOString(), purpose: '排查活动列表为空',
    deviceLabel: '工作电脑-1234' };
  const logs = { ...shared, id: 'A', task: {
    label: 'feature/activity-list', target: { kind: 'preview-logs', branchId: 'activities', profileId: 'activity-api' },
  } };
  const table = { ...shared, id: 'B', deviceLabel: '云工作区-5678', task: {
    label: 'feature/activity-list', target: { kind: 'table-read', branchId: 'activities', resourceId: 'infra:sql',
      database: 'preview_db', table: 'dbo.Activity', minutes: 15 },
  } };
  const project = { ...shared, id: 'C', principalId: 'member' };
  const second = scenario === 'queue-active' ? { ...logs, id: 'B', deviceLabel: table.deviceLabel }
    : scenario === 'queue-touch' ? { ...project, id: 'B' } : table;
  let rows = [logs, second];
  const writes: string[] = [];
  let complete!: () => void;
  const pending = new Promise<void>(resolve => { complete = resolve; });
  await page.route(/\/api\/access-requests(?:\/.*)?$/, async route => {
    const r = route.request();
    if (r.method() === 'GET') return route.fulfill({ json: { requests: rows } });
    const endpoint = new URL(r.url()).pathname.split('/').slice(-2).join('/');
    writes.push(endpoint);
    if (scenario === 'queue-items' && endpoint === 'B/approve') {
      await pending;
      return route.fulfill({ status: 409, json: { error: 'task_target_changed' } });
    }
    if (scenario === 'queue-items' && endpoint === 'C/approve') {
      return route.fulfill({ status: 409, json: { error: 'device_unavailable' } });
    }
    if (scenario === 'queue-items' && endpoint === 'B/reject') {
      rows = rows.map(row => row.id === 'B' ? { ...row, status: 'rejected' } : row);
      return route.fulfill({ status: 409, json: { error: 'already_decided' } });
    }
    rows = rows.filter(row => !endpoint.startsWith(row.id + '/'));
    return route.fulfill({ json: { approved: true } });
  });
  const refresh = async () => {
    const fetched = page.waitForResponse(r => r.url().endsWith('/api/access-requests') && r.request().method() === 'GET');
    await page.evaluate(() => window.dispatchEvent(new Event('cds:approval-inbox:open')));
    await fetched;
  };
  await page.goto('https://cds.example.test/project-list');
  const floating = page.getByTestId('cds-access-request-floating');
  const center = page.getByTestId('cds-information-center-panel');
  const bell = page.getByRole('button', { name: /^信息中心/ });
  const a = '[data-request-id="A"]', b = '[data-request-id="B"]';
  if (scenario === 'queue-active') {
    await bell.tap();
    const active = center.getByRole('region', { name: '生效中的任务授权' });
    await active.locator(b).waitFor();
    expect(await active.locator(a).innerText()).toContain(shared.deviceLabel);
    expect(await active.locator(b).innerText()).toContain(table.deviceLabel);
    expect(await active.locator(b).innerText()).toContain(shared.purpose);
    await active.getByRole('button', { name: '收回授权 B' }).tap();
    await active.locator(b).waitFor({ state: 'detached' });
    expect(await active.locator(a).isVisible()).toBe(true);
    expect(writes).toEqual(['B/revoke']);
    return;
  }
  await floating.locator(a).waitFor({ timeout: 15_000 });
  expect(await floating.innerText()).toContain(shared.deviceLabel);
  // New arrivals cannot displace a pending request under review.
  rows = [project, second, logs];
  await refresh();
  await floating.getByText('查看全部 3 条申请').waitFor();
  expect(await floating.locator(a).isVisible()).toBe(true);
  if (scenario === 'queue-items') {
    await floating.getByRole('button', { name: '稍后处理这一笔' }).tap();
    await floating.locator(b).waitFor();
    expect(writes).toEqual([]);
    await bell.tap();
    await center.getByText('查看全部 3 条申请').tap();
    const modal = page.getByRole('dialog', { name: '需要你的明确授权' });
    const approveLogs = modal.locator(a).getByRole('button', { name: '允许查看日志' });
    try {
      await Promise.all([
        page.waitForRequest(r => r.url().endsWith('/B/approve')),
        modal.locator(b).getByRole('button', { name: '允许只读查表' }).tap(),
      ]);
      expect(await approveLogs.isDisabled()).toBe(true);
    } finally { complete(); }
    await modal.locator(b).getByRole('alert').waitFor();
    expect(await modal.locator(b).innerText()).toContain('任务目标或原授权已变化');
    expect(await modal.locator(b).getByRole('button', { name: '允许只读查表' }).count()).toBe(0);
    expect(await modal.locator(a).getByRole('alert').count()).toBe(0);
    await approveLogs.tap();
    await modal.locator(a).waitFor({ state: 'detached' });
    expect(await modal.locator(b).getByRole('alert').isVisible()).toBe(true);
    const disconnected = modal.locator('[data-request-id="C"]');
    await disconnected.getByRole('button', { name: '批准项目访问' }).tap();
    await disconnected.getByRole('alert').waitFor();
    expect(await disconnected.innerText()).toContain('设备连接已失效');
    expect(await disconnected.getByRole('button', { name: '批准项目访问' }).count()).toBe(0);
    await modal.locator(b).getByRole('button', { name: '拒绝' }).tap();
    await modal.getByText('申请 B 的最新状态为已拒绝。').waitFor();
    expect(await modal.locator(b).count()).toBe(0);
    expect(await disconnected.innerText()).toContain('设备连接已失效');
    expect(writes).toEqual(['B/approve', 'A/approve', 'C/approve', 'B/reject']);
    return;
  }

  const approve = floating.getByRole('button', { name: '允许查看日志' });
  const box = (await approve.boundingBox())!;
  const x = box.x + box.width / 2, y = box.y + box.height / 2;
  const cdp = await page.context().newCDPSession(page);
  if (scenario === 'queue-touch') {
    await cdp.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [{ x, y }] });
  } else if (scenario === 'queue-keyboard') {
    await approve.focus();
    await page.keyboard.down('Space');
  } else {
    await page.mouse.move(x, y);
    await page.mouse.down();
  }
  const changed = scenario === 'queue-changed';
  rows = changed
    ? [{ ...logs, task: { ...logs.task, target: { ...logs.task.target, profileId: 'other-api' } } }, project]
    : [second, project];
  await refresh();
  if (changed) await floating.getByText('other-api').waitFor();
  else await floating.locator(b).waitFor();
  const next = floating.getByRole('button', { name: /^(允许查看日志|批准项目访问|允许只读查表)$/ });
  expect(await next.evaluate((node, p) => node.contains(document.elementFromPoint(p.x, p.y)), { x, y })).toBe(true);
  if (scenario === 'queue-touch') {
    await cdp.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
  } else if (scenario === 'queue-keyboard') await page.keyboard.up('Space');
  else await page.mouse.up();
  await refresh();
  expect(writes).toEqual([]);
  if (scenario === 'queue-keyboard') await next.press('Space');
  else await next.tap();
  await floating.locator('[data-request-id="C"]').waitFor();
  expect(writes).toEqual([(changed ? 'A' : 'B') + '/approve']);
}

// Use the production Dialog portal, both approval consumers and the real CSS.
// Radix deliberately locks background clicks. The inbox used to override that
// lock and float above the operation awaiting a decision on a narrow screen.
async function approvalFixture() {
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
  const touchCss = await readFile('web/src/styles/cds-borderless-surface.css', 'utf8');
  const browser = await chromium.launch(process.env.CDS_CHROMIUM_PATH
    ? { executablePath: process.env.CDS_CHROMIUM_PATH } : { channel: 'chrome' });
  return { bundle, browser, css, touchCss };
}

// Compile once. Each scenario still has an isolated BrowserContext with its own routes.
let fixture: Awaited<ReturnType<typeof approvalFixture>>;
beforeAll(async () => { fixture = await approvalFixture(); }, 60_000);
afterAll(async () => { await fixture?.browser.close(); }, 30_000);

it.each([
  ['换单或更换目标后，手机、鼠标和键盘均需重新点选', ['queue-touch', 'queue-mouse', 'queue-keyboard', 'queue-changed']],
  ['同一项目的多笔授权可独立推迟、审批、核对失败原因和收回', ['queue-items', 'queue-active']],
  ['预览日志、临时查表和反馈按具体任务批准与收回', ['logs', 'table-light', 'feedback', 'table-compact']],
  ['单份草稿可在深色、浅色和窄屏上核对、批准并收回', ['draft', 'draft-light', 'draft-compact']],
  ['运维申请显示用途、目标、实际命令和有效授权，两个入口共用一组操作', ['shell', 'shell-light', 'shell-wide', 'shell-wide-light', 'shell-long']],
  ['预览库收尾、补读权和独立导入展示各自目标并限单次', ['close-light', 'retire-light', 'reads-compact', 'examples-compact', 'examples-wide']],
  ['通知先到或后到均不挡住运维决定，稍后处理不代批且保留项目提醒', ['project', 'operator', 'center', 'index', 'upgrade', 'upgrade-light']],
] as const)('%s', async (_, scenarios) => {
  const { bundle, browser, css, touchCss } = fixture;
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
      let taskStatus = 'pending';
      const expiresAt = new Date(Date.now() + 86400000).toISOString();
      const wide = first === 'examples-wide' || first.startsWith('shell-wide') || first === 'queue-mouse' || first === 'queue-keyboard';
      const viewport = wide ? { width: 1440, height: 900 } : first === 'shell-long' || first.endsWith('compact') ? { width: 320, height: 568 }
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
          writes.push(r.method() + ' ' + url.pathname);
          if (first === 'shell' && url.pathname.endsWith('/operator/grants/grant-1/revoke')) {
            revoked = true;
            return route.fulfill({ json: { ok: true, revoked: true } });
          }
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
            createdAt: new Date().toISOString(), expiresAt,
            task: { label: task.label, target: task.target } }] } });
          if (draft) return route.fulfill({ json: { requests: [{ id: 'req-draft', status: taskStatus,
            projectId: 'demo', projectName: 'CDS Self', agentName: '设计助手', purpose: '让项目成员核对手机上能否看清申请范围并一键处理。', createdAt: new Date().toISOString(),
            expiresAt,
            draftTask: { boardId: 'BRD-1234', title: first === 'draft-compact' ? '手机审批'.repeat(20) : '手机审批改版',
              topicKey: 'mobile' } }] } });
          if (first === 'operator') await second;
          return route.fulfill({ json: { requests: [{ id: 'project', status: 'pending', agentName: 'fixture',
            projectId: 'demo', purpose: '测试', createdAt: new Date().toISOString() }] } });
        }
        if (url.pathname.endsWith('/operator/requests')) {
          if (scoped || first.startsWith('queue-')) return route.fulfill({ json: { pending: [] } });
          if (first !== 'operator') await second;
          const op = first === 'operator' ? {
            opId: 'database.sqlserver-preview', opName: '初始化 SQL Server 预览库', opDanger: 'destructive',
            args: { mode: 'existing', login: 'app_ro', readTables: ['dbo.Activity', 'dbo.Extend'],
              databaseTarget: { runtime: 'sqlserver', database: 'demo', migrationLogin: 'cds_migrate_demo',
                owner: 'demo|feature-branch|infra:sql', commitSha: 'a'.repeat(40), binding: 'private-fixture' } },
          } : /^(close|reads|examples|retire)-/.test(first) ? {
            opId: 'database.sqlserver-' + first.split('-')[0], opName: '预览库', opDanger: 'destructive',
            purpose: first.startsWith('close') ? '部署失败后原升级单占用已过期，已核对原活动。'
              : first.startsWith('reads') ? '预览服务查不到活动奖项，需要补查询权。'
              : first.startsWith('retire') ? '上次导入中断，需要核实临时账号已撤销。'
              : '为活动详情自测补 6 个样本，保留原活动。',
            args: { projectId: 'demo', branchId: 'feature/demo', profileId: 'api',
              startedAt: Date.now() - 301000, failedRunId: 'dr_' + 'a'.repeat(24), backupId: 'b'.repeat(32),
              readTables: ['dbo.Prize'], insertTables: Array.from({length: 16}, (_, i) => 'dbo.Extend_' + i), expectedRows: 33,
              databaseTarget: { runtime: 'sqlserver', database: 'demo', commitSha: 'a'.repeat(40), previous: ['dbo.Activity'],
                businessLogin: 'app_ro', sampleCommit: 'd'.repeat(40), failedCommit: 'c'.repeat(40),
                tool: { registry: true, ref: 'docker.cnb.cool/team/api:preview-data-' + 'a'.repeat(40), id: 'sha256:' + 'b'.repeat(64), dll: 'Demo.PreviewData.dll' } } },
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
        if (first.startsWith('queue-')) {
          await reviewQueue(page, first);
          expect(errors).toEqual([]);
          expect(writes).toEqual([]);
          continue;
        }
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
        if (/^(close|reads|examples|retire)-/.test(first)) {
          const text = await modal.innerText();
          const expected = first.startsWith('retire') ? ['回收样本任务账号', '原任务开始于', '不确认写入成功']
            : first.startsWith('close') ? ['按失败收尾', 'dr_' + 'a'.repeat(24), '保留备份', '不会还原']
            : first.startsWith('reads') ? ['app_ro', '新增只读', 'dbo.Prize', '不增加写权限']
            : ['33 行', 'dotnet Demo.PreviewData.dll examples', 'dbo.Extend_15', '核实撤权', 'CNB 仓库拉取', 'SELECT、INSERT'];
          for (const field of expected) expect(text).toContain(field);
          if (process.env.CDS_APPROVAL_EVIDENCE) await page.screenshot({ path: path.join(process.env.CDS_APPROVAL_EVIDENCE, first + '.png') });
          expect(text).not.toContain('授权 7 天');
          expect(await modal.getByRole('button', { name: '允许本次' }).isEnabled()).toBe(true);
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
          expect(await center.locator('button, summary').evaluateAll(nodes => nodes.filter(n => {
            if (n.offsetHeight === 0 || n.offsetHeight >= 44) return false;
            const touch = getComputedStyle(n, '::after');
            return touch.content === 'none' || touch.pointerEvents === 'none' || !(parseFloat(touch.minHeight) >= 44);
          }).map(n => n.textContent))).toEqual([]);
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
}, 120_000);
