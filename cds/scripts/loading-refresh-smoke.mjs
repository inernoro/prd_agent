import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import { resolveFixture, isEventStream } from './fixtures/mobile-layout-fixtures.mjs';

/** 实际页面的合成验收；GET/PUT 均被本机拦截，不保存真实配置、授权或发起部署。 */
export async function verifyLoadingRefresh(browser, base, out) {
  const context = await browser.newContext({ viewport: { width: 1440, height: 940 } });
  let projectGate, relationGate, projectRequested, relationRequested, releaseProject, releaseRelation, centerGate, centerRequested, releaseCenter, centerRequestSeen, failProject = false, failRelation = false;
  let projectCount = 0, relationCount = 0, projectRequestSeen, relationRequestSeen, savedProject;
  let healthGate, releaseHealth, healthRequestSeen, healthCount = 0, healthInterval = 45, failHealth = false;
  let sectionGate, releaseSection, sectionRequestSeen, jobsCount = 0, runsCount = 0, changesCount = 0, sectionVersion = 1, failCenter = false, failRuns = false, activePoll = false, heldCenterRequests = 0;
  const errors = [];
  let governanceRecords = [], governanceGate, releaseGovernance, governanceRequestSeen, holdGovernanceOnce = false, failGovernance = false;
  let approvalViewerIsApplicant = false;
  let approvalHead = '1'.repeat(40);
  await context.route('**/api/**', async route => {
    const p = new URL(route.request().url()).pathname.replace(/^\/_cds/, '');
    if (isEventStream(p) || p === '/api/activity-stream') return route.fulfill({ contentType: 'text/event-stream', body: ': fixture\n\n' });
    let payload = resolveFixture(p) ?? {};
    if (p === '/api/releases/governance') {
      payload = { authorizations: governanceRecords, attempts: [], mergeBacks: [], checks: [] };
    }
    if (p === '/api/releases/approval-inbox') {
      payload = failGovernance ? {} : { target: { name: '合成审批环境' }, records: governanceRecords.map(record => ({ ...record, purpose: record.reason, applicant: approvalViewerIsApplicant, mayReview: !approvalViewerIsApplicant && record.status === 'pending' })) };
    }
    if (p === '/api/releases/authorizations/fixture-approval') {
      const snapshot = structuredClone({ authorization: governanceRecords[0], target: { name: '合成审批环境' }, viewer: { applicant: approvalViewerIsApplicant, mayReview: !approvalViewerIsApplicant && governanceRecords[0].status === 'pending', mayReapply: approvalViewerIsApplicant } });
      if (holdGovernanceOnce) { holdGovernanceOnce = false; governanceRequestSeen?.(); await governanceGate; }
      payload = snapshot;
    }
    if (p === '/api/releases/authorizations/fixture-approval/recheck') {
      payload = { review: { mainSha: approvalHead, candidateSha: governanceRecords[0].candidateSha, checkedAt: new Date().toISOString() } };
    }
    if (p === '/api/releases/authorizations/fixture-approval/approve') {
      const { mainReview } = route.request().postDataJSON();
      assert.equal(mainReview.candidateSha, governanceRecords[0].candidateSha);
      assert.equal(mainReview.mainSha, approvalHead);
      assert.equal(mainReview.allowUnrelatedAdvance, true);
      if (approvalHead.startsWith('1')) {
        approvalHead = '2'.repeat(40);
        return route.fulfill({ status: 409, json: { code: 'release_main_changed', message: '主干刚刚更新' } });
      }
      governanceRecords[0] = { ...governanceRecords[0], status: 'approved', decidedBy: 'user:reviewer:Reviewer', decidedAt: new Date().toISOString(), decisions: [{ action: 'approved', by: 'user:reviewer:Reviewer', at: new Date().toISOString(), reason: '独立核对测试范围' }] };
      payload = { authorization: governanceRecords[0] };
    }
    if (p === '/api/auth/status') payload = { enabled: true, authenticated: true, user: { name: '合成验收账号', isSystemOwner: true } };
    if (/\/identity-history$/.test(p)) payload = {records:[],nextCursor:null,coverage:'complete'};
    if (p === '/api/cds-system/connections') payload = { connections: [] };
    if (p === '/api/uptime/summary') {
      healthCount++; healthRequestSeen?.();
      if (healthGate) await healthGate;
      if (failHealth) return route.fulfill({status:500,json:{error:'合成：健康刷新失败'}});
      payload = {enabled:true,intervalSeconds:healthInterval,timeoutMs:5432,failureThreshold:3,targets:[]};
    }
    if (p === '/api/scheduled-jobs') {
      jobsCount++; sectionRequestSeen?.(); if (sectionGate) await sectionGate;
      const target = {type:'release',targetId:'fixture-release-target',source:{kind:'branch',branchId:'fixture-branch-alpha'}};
      payload = {jobs:[
        {id:'fixture-refresh-push',projectId:'fixture-project',name:'合成事件规则',enabled:true,schedule:{type:'push',event:'push',branchPattern:`fixture/${sectionVersion}`},target,timeoutSeconds:60,retryCount:0},
        {id:'fixture-refresh-timer',projectId:'fixture-project',name:`合成定时规则 ${sectionVersion}`,enabled:true,schedule:{type:'interval',intervalMinutes:60},target,timeoutSeconds:60,retryCount:0},
      ]};
    }
    if (p === '/api/scheduled-jobs/runs') {
      runsCount++; sectionRequestSeen?.(); if (sectionGate) await sectionGate;
      if (failRuns) return route.fulfill({status:500,json:{error:'合成：运行记录读取失败'}});
      payload = {runs:[{id:'fixture-refresh-run',jobId:'fixture-refresh-timer',status:'failed',trigger:'manual',queuedAt:'2026-11-04T00:00:00Z',error:`合成运行记录 ${sectionVersion}`} ]};
    }
    if (/\/api\/releases\/targets\/[^/]+\/changes$/.test(p)) {
      changesCount++; sectionRequestSeen?.(); if (sectionGate) await sectionGate;
      payload = {changes:[{id:'fixture-refresh-change',targetId:'fixture-release-target',at:'2026-11-04T00:00:00Z',kind:'updated',reason:`合成配置记录 ${sectionVersion}`,changes:[]}]};
    }
    if (p === '/api/projects/fixture-project') {
      if (route.request().method() === 'PUT') {
        savedProject = {...payload,...route.request().postDataJSON()};
        return route.fulfill({json:{project:savedProject}});
      }
      payload = savedProject ?? payload;
      projectCount++; projectRequestSeen?.();
      if (projectGate) await projectGate;
      if (failProject) return route.fulfill({ status: 400, json: { error: '合成：项目读取失败' } });
    }
    if (p === '/api/releases/center' && activePoll) payload={...payload,rows:payload.rows.map(row=>({...row,latestRun:{releaseId:'fixture-active-run',projectId:'fixture-project',branchId:'fixture-branch-alpha',commitSha:'0'.repeat(40),targetId:row.target.id,status:'running',startedAt:'2026-11-04T00:00:00Z',artifact:{type:'image',commitSha:'0'.repeat(40)},logs:[]}}))};
    if (p === '/api/releases/center' && centerGate) {heldCenterRequests++;centerRequestSeen?.(); await centerGate;}
    if (p === '/api/releases/center' && failCenter) return route.fulfill({status:500,json:{error:'合成：发布中心刷新失败'}});
    if (p.endsWith('/service-graph')) {
      relationCount++; relationRequestSeen?.();
      if (relationGate) await relationGate;
      if (failRelation) return route.fulfill({ status: 400, json: { error: '合成：关系读取失败' } });
    }
    try { await route.fulfill({ json: payload }); } catch (e) { if (!/closed|handled|canceled/i.test(String(e))) throw e; }
  });
  const page = await context.newPage(); page.on('pageerror', e => errors.push(e.message));
  function holdProject() { projectRequested = new Promise(r => projectRequestSeen = r); projectGate = new Promise(r => releaseProject = r); }
  function holdRelation() { relationRequested = new Promise(r => relationRequestSeen = r); relationGate = new Promise(r => releaseRelation = r); }
  async function requested(promise) {
    let timer;
    try { await Promise.race([promise,new Promise((_,reject)=>{timer=setTimeout(()=>reject(new Error('manual refresh did not request section data')),15000);})]); }
    finally { clearTimeout(timer); }
  }
  try {
    await page.goto(base + '/settings/fixture-project');
    const name = page.getByLabel('项目名称', { exact: true }); await name.waitFor();
    await name.fill('尚未保存的名称');
    holdProject(); await page.getByRole('button', { name: '刷新项目设置', exact: true }).click(); await projectRequested;
    assert.equal(await page.locator('[data-settings-page-skeleton]').count(), 0);
    await name.focus(); assert.equal(await name.inputValue(), '尚未保存的名称');
    releaseProject(); await page.getByRole('button', { name: '刷新项目设置', exact: true }).waitFor();
    assert.equal(await name.inputValue(), '尚未保存的名称'); assert(await name.evaluate(e => e === document.activeElement));
    projectGate = null; failProject = true;
    await page.getByRole('button', { name: '刷新项目设置', exact: true }).click(); await page.getByRole('alert').filter({ hasText: '合成：项目读取失败' }).waitFor();
    assert.equal(await name.inputValue(), '尚未保存的名称');
    failProject = false; await page.getByRole('button', { name: '刷新项目设置', exact: true }).click(); await page.getByRole('alert').filter({ hasText: '合成：项目读取失败' }).waitFor({ state: 'hidden' });
    // 当前请求未完成就离开，随后再返回：旧响应不得覆盖新挂载的内容。
    holdProject(); await page.getByRole('button', { name: '刷新项目设置', exact: true }).click(); await projectRequested;
    await page.getByRole('link', { name: '项目列表', exact: true }).click(); await name.waitFor({state:'hidden'}); releaseProject(); projectGate = null;
    await page.goBack(); await name.waitFor(); assert.notEqual(await name.inputValue(), '尚未保存的名称');
    await name.fill('  已保存的名称  ');
    await page.locator('form').filter({has:name}).getByRole('button',{name:'保存修改',exact:true}).click();
    await page.waitForFunction(()=>document.querySelector('input[maxlength="60"]')?.value==='已保存的名称');
    assert.equal(await name.inputValue(),'已保存的名称');
    holdProject(); await page.getByRole('button', { name: '刷新项目设置', exact: true }).click(); await projectRequested;
    await name.fill('  保存期间的最新名称  ');
    await page.locator('form').filter({has:name}).getByRole('button',{name:'保存修改',exact:true}).click();
    await page.waitForFunction(()=>document.querySelector('input[maxlength="60"]')?.value==='保存期间的最新名称');
    releaseProject(); projectGate=null;
    await page.getByRole('button', { name: '刷新项目设置', exact: true }).waitFor();
    assert.equal(await name.inputValue(),'保存期间的最新名称','保存成功后迟到GET不得覆盖结果');
    await page.screenshot({ path: path.join(out, 'project-refresh-ready.jpg') });
    await page.goto(base + '/branch-relations/fixture-branch-alpha');
    await page.locator('[data-testid="relation-workspace"]').waitFor();
    holdRelation(); await page.getByRole('button', { name: '刷新', exact: true }).click(); await relationRequested;
    assert.equal(await page.locator('[data-content-loading="panel"]').count(), 0);
    assert(await page.locator('[data-testid="relation-workspace"]').isVisible());
    releaseRelation(); await page.getByRole('button', { name: '刷新', exact: true }).waitFor({ state: 'visible' }); relationGate = null;
    await page.waitForFunction(() => !document.querySelector('button[disabled]'));
    failRelation = true; await page.getByRole('button', { name: '刷新', exact: true }).click(); await page.getByRole('alert').filter({ hasText: '合成：关系读取失败' }).waitFor();
    assert(await page.locator('[data-testid="relation-workspace"]').isVisible());
    failRelation = false; await page.getByRole('button', { name: '刷新', exact: true }).click(); await page.getByRole('alert').filter({ hasText: '合成：关系读取失败' }).waitFor({ state: 'hidden' });
    await page.goto(base + '/release-center/advanced?project=fixture-project');
    await page.getByRole('button',{name:/^全部环境/}).waitFor();
    // 环境选择器也包含同名 option；必须验证可见矩阵行，而不是第一个同名文本。
    const retainedTargetRow = page.getByRole('region', { name: '全部环境', exact: true }).getByRole('button', { name: /^fixture-release-target / })
      .filter({ has: page.getByText('fixture-release-target', { exact: true }) });
    // 导航和刷新按钮可能先于首次请求出现。矩阵行可见后才能拦截下一次手动刷新。
    await retainedTargetRow.waitFor({ state: 'visible' });
    await page.waitForFunction(() => Array.from(document.querySelectorAll('button')).some(button => button.textContent?.trim() === '刷新' && !button.disabled));
    centerRequested = new Promise(r=>centerRequestSeen=r); centerGate = new Promise(r=>releaseCenter=r);
    await page.getByRole('button',{name:'刷新',exact:true}).first().click(); await centerRequested;
    assert.equal(await page.locator('[data-release-center-skeleton]').count(),0);
    assert(await page.getByRole('button',{name:/^全部环境/}).isVisible());
    releaseCenter(); centerGate=null;
    await page.getByRole('button',{name:'刷新',exact:true}).first().waitFor({state:'visible'});
    failCenter=true; await page.getByRole('button',{name:'刷新',exact:true}).first().click();
    await page.getByRole('alert').filter({hasText:'合成：发布中心刷新失败'}).waitFor();
    assert(await retainedTargetRow.isVisible(), '刷新失败后仍保留目标环境的矩阵行');
    assert.equal(await page.locator('[data-release-center-skeleton]').count(),0);
    failCenter=false; await page.getByRole('alert').getByRole('button',{name:'重试',exact:true}).click();
    await page.getByRole('alert').filter({hasText:'合成：发布中心刷新失败'}).waitFor({state:'hidden'});
    await page.getByRole('button',{name:/^健康监测/}).click();
    await page.getByText('45 秒',{exact:true}).waitFor();
    const healthRequested = new Promise(resolve=>healthRequestSeen=resolve);
    healthGate = new Promise(resolve=>releaseHealth=resolve); healthInterval=77;
    await page.getByRole('button',{name:'刷新',exact:true}).first().click(); await requested(healthRequested);
    assert(await page.getByText('45 秒',{exact:true}).isVisible());
    assert.equal(await page.getByRole('status',{name:'读取发布健康数据',exact:true}).count(),0);
    releaseHealth(); healthGate=null; await page.getByText('77 秒',{exact:true}).waitFor();
    failHealth=true; await page.getByRole('button',{name:'刷新',exact:true}).first().click();
    await page.getByText(/合成：健康刷新失败/).waitFor(); assert(await page.getByText('77 秒',{exact:true}).isVisible());
    failHealth=false; await page.getByRole('button',{name:'刷新',exact:true}).first().click();
    await page.getByText(/合成：健康刷新失败/).waitFor({state:'hidden'});

    await page.getByRole('button',{name:/^定时与自动发布/}).click();
    await page.getByText('合成定时规则 1',{exact:true}).waitFor();
    failRuns=true; await page.locator('summary').filter({hasText:'运行记录'}).click();
    await page.getByRole('alert').filter({hasText:'合成：运行记录读取失败'}).waitFor();
    assert.equal(await page.getByText('还没有运行记录。',{exact:true}).count(),0);
    assert.equal(await page.getByRole('status',{name:'读取规则运行记录',exact:true}).count(),0);
    failRuns=false; await page.getByRole('button',{name:'刷新',exact:true}).first().click();
    await page.getByText(/合成运行记录 1/).waitFor();
    await page.getByRole('button',{name:'新建规则',exact:true}).click();
    const draft = page.getByLabel('分支匹配',{exact:true}); await draft.fill('wip/unsaved');
    const beforeJobs=jobsCount, beforeRuns=runsCount;
    const rulesRequested = new Promise(resolve=>sectionRequestSeen=()=>{if(jobsCount>=beforeJobs+2 && runsCount>=beforeRuns+1)resolve();});
    sectionGate=new Promise(resolve=>releaseSection=resolve); sectionVersion=2;
    await page.getByRole('button',{name:'刷新',exact:true}).first().click(); await requested(rulesRequested);
    assert(await page.getByText('合成定时规则 1',{exact:true}).isVisible());
    assert(await page.getByText(/合成运行记录 1/).isVisible());
    assert.equal(await draft.inputValue(),'wip/unsaved'); await draft.focus();
    releaseSection(); sectionGate=null; await page.getByText('合成定时规则 2',{exact:true}).waitFor(); await page.getByText(/合成运行记录 2/).waitFor();
    assert.equal(await draft.inputValue(),'wip/unsaved'); assert(await draft.evaluate(e=>e===document.activeElement));

    await page.getByRole('button',{name:/^发布记录/}).click();
    await page.getByText(/合成配置记录 2/).waitFor();
    const beforeChanges=changesCount;
    const changesRequested = new Promise(resolve=>sectionRequestSeen=()=>{if(changesCount>beforeChanges)resolve();});
    sectionGate=new Promise(resolve=>releaseSection=resolve); sectionVersion=3;
    await page.getByRole('button',{name:'刷新',exact:true}).first().click(); await requested(changesRequested);
    assert(await page.getByText(/合成配置记录 2/).isVisible());
    assert.equal(await page.getByRole('status',{name:'读取变更历史',exact:true}).count(),0);
    releaseSection(); sectionGate=null; await page.getByText(/合成配置记录 3/).waitFor();
    // 模拟一个永不返回的静默轮询，手动刷新仍须可用且能取代它。
    await page.clock.install(); activePoll=true;
    await Promise.all([page.waitForResponse(r=>r.url().includes('/api/releases/center')),page.getByRole('button',{name:'刷新',exact:true}).first().click()]);
    await page.getByRole('button',{name:'刷新',exact:true}).first().waitFor();
    centerRequested=new Promise(r=>centerRequestSeen=r); centerGate=new Promise(r=>releaseCenter=r);
    await page.clock.runFor(12_001); await requested(centerRequested);
    const centerRefresh=page.getByRole('button',{name:'刷新',exact:true}).first();
    assert(await centerRefresh.isEnabled(),'静默请求不能禁用手动刷新');
    const heldBefore=heldCenterRequests;
    const manualRequested=new Promise(r=>centerRequestSeen=r);
    await centerRefresh.click(); await requested(manualRequested);
    assert(heldCenterRequests>heldBefore,'手动刷新必须取代卡住的静默请求');
    releaseCenter();centerGate=null;activePoll=false;
    await page.waitForFunction(()=>!document.querySelector('button[title="刷新"][disabled]'));
    // 审批落地后，先前挂起的旧快照不得把已批准状态改回待批准。
    const pendingApproval = { id:'fixture-approval',projectId:'fixture-project',targetId:'fixture-release-target',branchId:'fixture-branch-alpha',branchName:'feature/approval',kind:'single',action:'release',candidateSha:'0'.repeat(40),mainSha:'0'.repeat(40),basisSha:'0'.repeat(40),requestedBy:'ai:key:fixture',reason:'独立审批响应先后顺序验收',createdAt:new Date().toISOString(),expiresAt:new Date(Date.now()+3_600_000).toISOString(),status:'pending' };
    governanceRecords = [pendingApproval];
    await page.clock.resume();
    await page.goto(base + '/release-center?project=fixture-project&section=trace');
    const governance = page.getByRole('region',{name:'发布审批与连续调试',exact:true});
    await governance.getByRole('link',{name:'审批列表',exact:true}).click();
    const row = page.getByRole('link').filter({hasText:'独立审批响应先后顺序验收'});
    await row.click();
    const dialog = page.getByRole('dialog',{name:'单次发布申请',exact:true});
    await dialog.getByRole('button',{name:'刷新申请',exact:true}).waitFor();
    const governanceRequested = new Promise(resolve=>governanceRequestSeen=resolve);
    governanceGate = new Promise(resolve=>releaseGovernance=resolve); holdGovernanceOnce = true;
    await dialog.getByRole('button',{name:'刷新申请',exact:true}).click(); await requested(governanceRequested);
    await dialog.getByRole('button',{name:'批准申请',exact:true}).click();
    await dialog.getByRole('textbox',{name:/审批意见/}).fill('独立核对测试范围');
    const approvalUrl = page.url();
    await dialog.getByText(/更新至 1111111111/).waitFor();
    await Promise.all([
      page.waitForEvent('requestfailed', request => new URL(request.url()).pathname.endsWith('/authorizations/fixture-approval')),
      dialog.getByRole('button',{name:'确认批准',exact:true}).click(),
    ]);
    await dialog.getByText(/更新至 2222222222/).waitFor();
    assert.equal(page.url(), approvalUrl);
    assert.equal(await dialog.getByRole('textbox',{name:/审批意见/}).inputValue(), '独立核对测试范围');
    assert.equal(governanceRecords[0].status, 'pending');
    await dialog.getByRole('button',{name:'确认批准',exact:true}).click();
    await dialog.getByText('已批准',{exact:true}).waitFor();
    releaseGovernance(); governanceGate = null;
    await dialog.getByText('批准已保存，申请人可以继续执行',{exact:true}).waitFor();
    assert(await dialog.getByText('已批准',{exact:true}).isVisible(),'迟到旧响应不能覆盖新审批决定');
    await dialog.getByRole('button',{name:'返回列表',exact:true}).click();
    const inbox = page.getByRole('region',{name:'环境审批申请',exact:true});
    await inbox.getByText('已批准',{exact:true}).waitFor();
    failGovernance = true; await page.getByRole('button',{name:'刷新记录',exact:true}).click();
    await page.getByRole('alert').filter({hasText:'仍显示上次读取的记录'}).waitFor();
    assert(await inbox.getByText('已批准',{exact:true}).isVisible(),'损坏响应不能使页面崩溃或丢掉已有审批');
    assert.equal(await page.getByRole('status',{name:'读取环境审批列表',exact:true}).count(),0);
    // 另一名成员从外部完成审批时，申请人保留原弹窗即可进入发布工作台。
    const approved = governanceRecords[0];
    failGovernance = false;
    approvalViewerIsApplicant = true;
    governanceRecords = [pendingApproval];
    await row.click();
    await dialog.getByText('等待另一位成员审批',{exact:true}).waitFor();
    await page.clock.pauseAt(new Date(await page.evaluate(() => Date.now() + 1_000)));
    const applicantRead = new Promise(resolve => governanceRequestSeen = resolve);
    governanceGate = new Promise(resolve => releaseGovernance = resolve);
    holdGovernanceOnce = true;
    await page.clock.runFor(10_001);
    await requested(applicantRead);
    governanceRecords = [approved];
    await Promise.all([
      page.waitForEvent('requestfailed', request => new URL(request.url()).pathname.endsWith('/authorizations/fixture-approval')),
      page.clock.runFor(20_001),
    ]);
    await dialog.getByRole('link',{name:'前往发布工作台',exact:true}).waitFor();
    releaseGovernance(); governanceGate = null;
    assert.deepEqual(errors, []);
    return { applicantObservedExternalApproval: true, governanceLateResponseIgnored: true, governanceMalformedResponseRetainsContent: true, saveInvalidatesOlderRefresh: true, hungSilentPollCanBeReplaced: true, projectRefreshKeepsContent: true, unsavedInputAndFocusPreserved: true, savedNormalizationApplied: true, releaseCenterRefreshKeepsContent: true, releaseCenterRefreshFailureRetainsContent: true, releaseCenterHealthRefreshes: true, healthRefreshFailureRetainsContent: true, releaseRulesAndOpenRunsRefresh: true, releaseRuleDraftAndFocusPreserved: true, releaseEvidenceRefreshes: true, refreshFailureRetainsContent: true, retry: true, navigateAwayReopen: true, relationRefreshKeepsGraph: true, projectCount, relationCount, healthCount, jobsCount, runsCount, changesCount, errors };
  } catch(e) {
    await page.screenshot({path:path.join(out,'failure-refresh.jpg')});
    await fs.writeFile(path.join(out,'failure-refresh.html'),await page.content());
    throw e;
  } finally { releaseProject?.(); releaseRelation?.(); releaseCenter?.(); releaseHealth?.(); releaseSection?.(); releaseGovernance?.(); await context.close(); }
}
