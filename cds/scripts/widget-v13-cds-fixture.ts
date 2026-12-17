/** 原版 V13 + 真实 CDS 分支路由 / SSE。GitHub 和部署结果由本地测试数据驱动。 */
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { cdsHoleShaderHash } from '../src/shared/cds-hole.js';
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import path from 'node:path';
import express from 'express';
import { chromium } from 'playwright';
import { createBranchRouter } from '../src/routes/branches.js';
import { createDeploymentRunsRouter } from '../src/routes/deployment-runs.js';
import { branchEvents, nowIso } from '../src/services/branch-events.js';
import { ContainerService } from '../src/services/container.js';
import { DeploymentRunService } from '../src/services/deployment-run.js';
import { classifyDeploymentFailure } from '../src/services/deployment-failure-classifier.js';
import { MockShellExecutor } from '../src/services/shell-executor.js';
import { StateService } from '../src/services/state.js';
import { WorktreeService } from '../src/services/worktree.js';
import type { CdsConfig, CiImageDiagnosis } from '../src/types.js';
import { buildWidgetScript } from '../src/widget-script.js';

const temp = mkdtempSync(path.join(tmpdir(), 'cds-v13-state-'));
const output = process.env.CDS_WIDGET_FIXTURE_OUTPUT || mkdtempSync(path.join(tmpdir(), 'cds-v13-results-'));
mkdirSync(output, { recursive: true });
const config: CdsConfig = {
  repoRoot: temp, worktreeBase: temp, masterPort: 9900, workerPort: 5500,
  dockerNetwork: 'cds-network', portStart: 10001, rootDomains: ['example.test'], previewDomain: 'example.test',
  publicBaseUrl: 'https://cds.example.test', sharedEnv: {}, jwt: { secret: 'local-fixture', issuer: 'cds-fixture' },
};
const stateService = new StateService(path.join(temp, 'state.json'));
stateService.load();
const shell = new MockShellExecutor();
const projectId = 'v13-fixture';
const branchId = 'preview-v13';
const branchName = 'codex/cds-panel-v13';
const previous = 'a3f9c12'.padEnd(40, 'a');
const target = '1ee4953'.padEnd(40, 'b');
const next = '7c2b9d0'.padEnd(40, 'c');
const image = (sha: string) => `ghcr.io/example/fixture:sha-${sha}`;
stateService.addProject({ id: projectId, name: 'V13 Fixture', slug: projectId, kind: 'git', createdAt: nowIso(), updatedAt: nowIso() });
stateService.addBranch({ id: branchId, projectId, branch: branchName, worktreePath: temp, createdAt: nowIso(), status: 'running',
  githubCommitSha: target, lastPushAt: nowIso(), services: { web: { profileId: 'web', containerName: 'fixture', hostPort: 10001, status: 'running', deployedImage: image(previous) } } });
const runs = new DeploymentRunService(stateService);
const app = express();
app.use(express.json());
app.use('/_cds/api', createBranchRouter({ stateService, shell, config, deploymentRunService: runs,
  containerService: new ContainerService(shell, config), worktreeService: new WorktreeService(shell, temp) }));
app.use('/_cds/api', createDeploymentRunsRouter({ deploymentRunService: runs, assertProjectAccess: () => null }));
app.get('/', (_request, response) => response.send('<html><a href="/preview">打开分支预览</a></html>'));
app.get('/preview', (_request, response) => response.type('text/html').send(`<!doctype html><html lang="zh"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><body style="background:#242735;color:#edf1ff;font:16px system-ui;margin:24px"><h1>V13 分支预览</h1>${buildWidgetScript(branchId, branchName, previous)}</body></html>`));
const server = createServer(app);
await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
const address = server.address();
assert.ok(address && typeof address !== 'string');
const base = `http://127.0.0.1:${address.port}`;
const browser = await chromium.launch({ executablePath: process.env.ACC_BROWSER_EXECUTABLE, args: ['--no-sandbox', '--enable-unsafe-swiftshader', '--use-angle=swiftshader'] });
const actionUrl = 'https://github.com/example/fixture/actions/runs/123';
const diagnosis = (code: CiImageDiagnosis['code'], title: string): CiImageDiagnosis => ({ code, title,
  message: code === 'build_failed' ? '镜像构建失败，详情见 GitHub。' : '', targetSha: target, checkedAt: nowIso(), actionUrl, actionLabel: '查看构建' });
const published: Record<string, unknown>[] = [];
const publish = (patch: Parameters<StateService['updateBranchGithubMeta']>[1] = {}) => {
  stateService.updateBranchGithubMeta(branchId, patch);
  stateService.save();
  branchEvents.emitEvent({ type: 'branch.updated', payload: { branchId, projectId, ts: nowIso(), patch } });
};
try {
  const page = await browser.newPage({ viewport: { width: 1030, height: 810 }, deviceScaleFactor: 2, recordVideo: { dir: output, size: { width: 1030, height: 810 } } });
  page.setDefaultTimeout(12000);
  const errors: string[] = [];
  page.on('pageerror', error => { errors.push(error.message); });
  await page.route('**/*', route => route.request().url().startsWith(base + '/') ? route.continue() : route.abort());
  await page.addInitScript(() => {
    const history: { stage: string; at: number }[] = [];
    Object.assign(window, { fixtureStages: history });
    new MutationObserver(() => {
      const stage = document.querySelector('#cds-v13-widget')?.getAttribute('data-cds-stage');
      if (stage && history.at(-1)?.stage !== stage) history.push({ stage, at: performance.now() });
    }).observe(document, { subtree: true, childList: true, attributes: true, attributeFilter: ['data-cds-stage'] });
  });
  await page.goto(base);
  await page.getByRole('link', { name: '打开分支预览' }).click();
  const widget = page.locator('#cds-v13-widget');
  const panel = widget.getByRole('dialog', { name: 'CDS 操纵面板' });
  const wait = async (stage: string, head: string, expectedRunning = previous) => {
    await page.waitForFunction(stage => document.querySelector('#cds-v13-widget')?.getAttribute('data-cds-stage') === stage, stage);
    assert.equal(await panel.locator('.cds-head').innerText(), head);
    assert.equal(await panel.locator('.cds-from').innerText(), expectedRunning.slice(0, 7));
    const response = await fetch(base + '/_cds/api/branches/' + branchId);
    assert.equal(response.status, 200);
    const { branch } = await response.json();
    assert.equal(branch.runningCommitSha, expectedRunning);
    published.push({ stage, head, runningSha: branch.runningCommitSha, targetSha: branch.targetCommitSha,
      ciStatus: branch.ciImageStatus, deployment: branch.previewDeployment?.status });
    console.log(`${stage} ${branch.runningCommitSha.slice(0, 7)}`);
  };
  await widget.locator('.cds-open').click();
  await wait('pushed', '已收到新提交');
  for (const [name, expected] of Object.entries({
    // #2368 用 revision 区分镜像复用与页面内容更新，固定该次合入的原文件。
    'cds-panel.js': '09a4845145ac956ded702712a06b3b95ea5bb2d2edbd03857a060d899afd10d9',
    'cds-panel.css': '285d4a086f9b496a0a81324c20a217132241033d694eacf78c79c8c7cbef2059',
    'cds-hole.js': cdsHoleShaderHash,
  })) {
    const asset = readFileSync(new URL('../src/widget-v13/' + name, import.meta.url));
    assert.equal(createHash('sha256').update(asset).digest('hex'), expected);
    if (name.endsWith('.js')) assert.ok(buildWidgetScript(branchId, branchName).includes(asset.toString()));
    else assert.equal(await widget.locator('style[data-cds-v13-template]').textContent(), asset.toString());
  }
  publish({ ciTargetSha: target, ciImageStatus: 'waiting', ciWaitingSince: nowIso(), ciDiagnosis: diagnosis('queued', 'CI 等待执行') });
  await wait('ci_wait', '等待 CI');
  const ciRunTiming = { targetSha: target, runId: 123, attempt: 1, queuedAt: nowIso(), startedAt: nowIso() };
  publish({ ciDiagnosis: diagnosis('building', 'CI 正在构建'), ciWorkflowRunUrl: actionUrl, ciRunTiming });
  await wait('building', '构建中');
  publish({ ciImageStatus: 'failed', ciWorkflowConclusion: 'failure', ciDiagnosis: diagnosis('build_failed', 'CI 构建失败'),
    ciRunTiming: { ...ciRunTiming, receivedAt: nowIso() } });
  await wait('build_failed', '构建失败');
  assert.equal(await panel.getByRole('link', { name: '查看 GitHub 构建记录' }).getAttribute('href'), actionUrl);
  await panel.locator('.cds-mark').waitFor();
  const shape = await widget.locator('.cds').evaluate(root => ({ webgl: root.classList.contains('gl'), width: root.querySelector('.cds-panel')?.getBoundingClientRect().width }));
  assert.equal(shape.webgl, true, '需要模板的原生黑洞着色器');
  assert.equal(shape.width, 392);
  await panel.screenshot({ path: path.join(output, 'v13-ci-failed.png') });
  const keycap = widget.locator('.cds-fold');
  const morph = await keycap.evaluate(async node => {
    const path = node.querySelector('.cds-t')!;
    const before = getComputedStyle(path).strokeDashoffset;
    (node as HTMLButtonElement).click();
    getComputedStyle(path).strokeDashoffset;
    const transition = path.getAnimations().find(animation => (animation as CSSTransition).transitionProperty === 'stroke-dashoffset');
    if (!transition) throw new Error('没有创建原版 SVG 过渡');
    await transition.ready;
    const end = transition.effect!.getComputedTiming().endTime;
    const mid = await new Promise<string>((resolve, reject) => {
      const timer = setInterval(() => {
        const time = Number(transition.currentTime);
        if(time > end/5 && time < end) {
          clearInterval(timer);
          resolve(getComputedStyle(path).strokeDashoffset);
        }else if(time >= end){
          clearInterval(timer);
          reject(new Error('没有观测到字形过渡的中间帧'));
        }
      },16);
    });
    await transition.finished;
    return { before, mid, after: getComputedStyle(path).strokeDashoffset, sameNode: path === node.querySelector('.cds-t') };
  });
  assert.ok(morph.sameNode && morph.before!==morph.mid && morph.mid!==morph.after, JSON.stringify(morph));
  await keycap.click();
  await panel.waitFor();
  publish({ ciImageStatus: 'ready', ciWorkflowConclusion: 'success' });
  await wait('await_deploy', '等待部署');
  const run = await runs.begin({ branchId, projectId, trigger: 'webhook', commitSha: target, initialStatus: 'queued' });
  runs.transition(run.id, 'preparing', { phase: 'prepare', message: '准备部署' });
  await wait('deploying', '部署中');
  runs.transition(run.id, 'starting', { phase: 'start', message: '启动服务' });
  runs.transition(run.id, 'verifying', { phase: 'verify', message: '验证服务' });
  runs.transition(run.id, 'running', { phase: 'complete', message: '部署流水线完成' });
  await wait('confirming', '部署完成，运行版本待确认');
  assert.equal(await widget.locator('.cds-status').textContent(), '版本待确认');
  assert.equal(await panel.getByRole('button', { name: '刷新页面，查看新版本' }).count(), 0);
  stateService.getBranch(branchId)!.services.web.deployedImage = image(target);
  publish();
  await wait('deployed', '新版本已上线', target);
  await panel.getByRole('button', { name: '刷新页面，查看新版本' }).waitFor();
  await panel.screenshot({ path: path.join(output, 'v13-new-version.png') });
  // The preview intentionally starts with no title. Repeated reads must settle.
  assert.equal(await page.title(), '[cds-panel-v13]');

  const liveBranch = stateService.getBranch(branchId)!;
  liveBranch.status = 'restarting';
  liveBranch.lastDeployStartedAt = nowIso();
  branchEvents.emitEvent({ type: 'branch.status', payload: { branchId, projectId, status: 'restarting', previousStatus: 'running', ts: nowIso() } });
  await wait('restarting', '正在重启预览', target);
  liveBranch.status = 'running';

  publish({ githubCommitSha: next, ciTargetSha: undefined, ciImageStatus: undefined, lastPushAt: nowIso() });
  await wait('pushed', '已收到新提交', target);
  publish({ ciTargetSha: next, ciImageStatus: 'waiting' });
  await new Promise(resolve => setTimeout(resolve, 310));
  publish({ ciDiagnosis: { ...diagnosis('building', 'CI 正在构建'), targetSha: next } });
  await new Promise(resolve => setTimeout(resolve, 320));
  publish({ ciImageStatus: 'ready' });
  await wait('await_deploy', '等待部署', target);

  publish({ ciTargetSha: undefined, ciImageStatus: undefined });
  const source = await runs.begin({ branchId, projectId, trigger: 'manual', commitSha: next, initialStatus: 'queued' });
  runs.transition(source.id, 'preparing', { phase: 'prepare', message: '准备本地源码' });
  runs.transition(source.id, 'building', { phase: 'build', message: '在 CDS 本地构建' });
  await wait('local_building', 'CDS 本地构建中', target);
  runs.fail(source.id, classifyDeploymentFailure({ message: 'error TS2339: 属性不存在', phase: 'build', run: source }));
  await wait('compile_failed', '开发代码编译失败', target);
  assert.equal(await panel.getByRole('button', { name: '手动恢复部署' }).count(), 0);
  await panel.getByText('服务日志', { exact: true }).click();
  await panel.locator('.cds-log').getByText(/error TS2339/).waitFor();
  assert.match(await panel.locator('.cds-log').textContent() || '', /构建或准备产物 \d+\.[0-9] 秒/);
  await panel.getByText('服务日志', { exact: true }).click();
  await panel.screenshot({ path: path.join(output, 'v13-code-failure.png') });

  const interrupted = await runs.begin({ branchId, projectId, trigger: 'manual', commitSha: next });
  // The new run starts pending. Observe its receipt before advancing it, even
  // when logging and screenshot capture outlast the previous three-second hold.
  await wait('await_deploy', '等待部署', target);
  runs.transition(interrupted.id, 'preparing', { phase: 'prepare', message: '准备部署' });
  await wait('deploying', '部署中', target);
  runs.fail(interrupted.id, { code: 'cds.run.interrupted-by-restart', owner: 'cds', retryable: true, summary: 'CDS 重启中断运行', evidenceRefs: [] });
  await wait('cds_interrupted', 'CDS 中断了部署', target);
  await panel.getByRole('button', { name: '手动恢复部署' }).waitFor();
  await panel.screenshot({ path: path.join(output, 'v13-cds-interruption.png') });
  const recoveryUrl = `${base}/_cds/api/branches/${branchId}/deploy`;
  await page.route(recoveryUrl, route => route.fulfill({ status: 409, json: { error: '联调截停，未启动容器' } }));
  const recoveryRequest = page.waitForRequest(recoveryUrl);
  await panel.getByRole('button', { name: '手动恢复部署' }).click();
  const sent = await recoveryRequest;
  assert.equal(sent.method(), 'POST');
  assert.deepEqual(sent.postDataJSON(), { commitSha: next, recoveryRunId: interrupted.id });
  console.log('恢复请求绑定原提交，已在本地截停');

  const seen = await page.evaluate(() => (window as unknown as {fixtureStages: {stage: string; at: number}[]}).fixtureStages);
  assert.deepEqual(seen.map(item => item.stage), ['pushed','ci_wait','building','build_failed','await_deploy','deploying','confirming','deployed','restarting','pushed','await_deploy','local_building','compile_failed','await_deploy','deploying','cds_interrupted']);
  for (let i = 1; i < seen.length; i++) assert.ok(seen[i].at - seen[i-1].at >= 3000, JSON.stringify(seen));
  assert.deepEqual(errors, []);
  const video = page.video();
  writeFileSync(path.join(output, 'state-evidence.json'), JSON.stringify({ published, seen, shape, morph, source: 'local CDS branch routes and SSE; controlled CI and runtime inputs' }, null, 2));
  console.log(JSON.stringify({ output, states: seen, shape, morph }, null, 2));
  await page.context().close();
  if (video) copyFileSync(await video.path(), path.join(output, 'v13-cds-state-replay.webm'));
} finally {
  await browser.close();
  await stateService.flush();
  await new Promise<void>(resolve => {
    server.close(() => resolve());
    server.closeAllConnections();
  });
  rmSync(temp, { recursive: true, force: true });
}
