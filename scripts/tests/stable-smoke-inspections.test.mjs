import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { syncInspections } from '../stable-smoke-inspections.mjs';
import { parseRunnerArgs, runInspectionBridge } from '../stable-smoke-run.mjs';
import { recipientTag } from '../stable-smoke-notify.mjs';

const CORE = 'core-business-48h';
const MODELS = 'active-models-48h';
const now = Date.parse('2026-12-01T10:00:00Z');
const iso = seconds => new Date(now + seconds * 1000).toISOString();
const env = { CDS_HOST: 'https://cds.example.test', CDS_PROJECT_KEY: 'project-only' };
const reportUrl = 'https://cds.example.test/reports/run-01';
const owner = 'private-tester';
const runId = 'run-01';
const at = iso(-20);
const old = iso(-50 * 3600);
const tag = recipientTag(runId, owner);
const result = {
  sent: true, notificationId: 'n-17', targetUserId: 'person-1', recipientTag: tag, acceptedAt: at, reportUrl,
  evidenceUrl: 'https://map.example.test/api/dashboard/notifications?includeHandled=true',
};

function check(id, name) {
  return { id, name, purpose: '受控验证', outcome: 'skipped', result: '未执行' };
}
function job(id, checks) {
  return { id, name: '受控计划', executor: '已授权执行器', enabled: true, intervalSeconds: 172800, checks,
    registeredAt: iso(-80 * 3600), lastCompletedAt: old, receivedAt: old, reportedBy: 'project:prd-agent',
    reportUrl: 'https://cds.example.test/previous', runKind: 'scheduled',
    notification: { channel: 'MAP 站内定向汇总', recipient: owner, policy: '异常汇总', outcome: 'failed', at: old } };
}

function fixture(t) {
  const parent = mkdtempSync(join(tmpdir(), 'inspection-'));
  t.after(() => rmSync(parent, { force: true, recursive: true }));
  const runDir = join(parent, runId);
  const gatewayLog = join(parent, 'logs.json');
  const production = { environment: 'production', status: 'executed', policy: 'full', startedAt: iso(-90),
    finishedAt: iso(-30), requiredCaseIds: ['LIT-001', 'LIT-002', 'LIT-005', 'LIT-008', 'LIT-010'],
    gatewayOrigin: 'https://gateway.example.test', signedIdentity: true };
  const summary = { runId, verdict: 'conditional', executions: [{ environment: 'cds', status: 'executed' }, production],
    productionSafetyGate: { restricted: false }, archive: { status: 'archived', verifyOpen: 'passed', reportUrl },
    notification: { status: 'sent', results: [{ requestId: runId + ':summary', status: 'sent', result: { ...result } }] } };
  const cases = ['[LIT-001]', '[LIT-002][LIT-005][LIT-010]', '[LIT-008]'].map(title => ({
    title, tests: [{ results: [{ status: 'passed', duration: 2000, startTime: iso(-66) }] }],
  }));
  const gateway = { success: true, data: { page: 1, total: 1, items: [{
    logicalModelPublicId: 'org/model.v2', model: 'other-model', runId, requestId: 'req-one',
    status: 'succeeded', statusCode: 200, environment: 'production', outputTokens: 28,
    startedAt: iso(-65), endedAt: iso(-60), error: 'must-not-leak',
  }] } };
  const core = job(CORE, [check('F14', '文学创作、保存与回读'), check('F31', '异常定向通知')]);
  const models = job(MODELS, [check('model.org/model.v2', '模型')]);
  // 模型巡检有独立的通知记录。本轮没有模型异常时无需为验证而另发通知。
  models.notification = { ...models.notification, outcome: 'not-triggered', at: undefined };
  const jobs = [core, models];
  const versions = { [CORE]: 'a'.repeat(64), [MODELS]: 'b'.repeat(64) };
  const calls = [];
  async function fetchImpl(url, init) {
    assert.equal(init.headers['X-AI-Access-Key'], 'project-only');
    assert.equal(init.redirect, 'error');
    assert.ok(init.signal);
    calls.push(init.method);
    const endpoint = env.CDS_HOST + '/api/projects/prd-agent/inspection-checks';
    if (init.method === 'GET') {
      assert.equal(url, endpoint);
      return Response.json({ projectId: 'prd-agent', inspections: jobs, versions });
    }
    assert.equal(init.method, 'PUT');
    const { inspection: body, expectedVersion } = JSON.parse(init.body);
    assert.equal(expectedVersion, versions[body.id]);
    assert.equal(url, endpoint + '/' + body.id);
    assert.equal(body.registeredAt, undefined);
    assert.equal(body.receivedAt, undefined);
    const current = jobs.find(j => j.id === body.id);
    Object.assign(current, body, { receivedAt: iso(0) });
    return Response.json({ inspection: current });
  }
  const run = async (options = {}) => {
    writeFileSync(join(runDir, 'summary.json'), JSON.stringify(summary));
    writeFileSync(join(runDir, 'production-results.json'), JSON.stringify({ suites: [{ specs: cases }] }));
    writeFileSync(gatewayLog, JSON.stringify(gateway));
    return syncInspections({ env, now, runDir, gatewayLog, fetchImpl, ...options });
  };
  mkdirSync(runDir);
  return { core, models, versions, calls, cases, summary, production, gateway, run, fetchImpl, runDir, gatewayLog };
}

test('现有稳定冒烟入口默认不接巡检，只有双环境显式启用，桥接失败独立返回', async t => {
  const f = fixture(t);
  const config = { fetchImpl: f.fetchImpl, now };
  assert.equal(await runInspectionBridge(parseRunnerArgs([]), f.runDir, env, config), undefined);
  assert.deepEqual(f.calls, []);
  for (const arg of ['--preflight', '--dry-run', '--production-only', '--cds-only']) {
    assert.throws(() => parseRunnerArgs([arg, '--inspection-mode', 'apply']), /双环境/);
  }
  assert.throws(() => parseRunnerArgs(['--inspection-gateway-log', f.gatewayLog]), /双环境/);
  await f.run();
  f.calls.length = 0;
  const mode = value => parseRunnerArgs(['--inspection-mode', value, '--inspection-gateway-log', f.gatewayLog]);
  assert.equal((await runInspectionBridge(mode('preview'), f.runDir, env, config)).ok, true);
  assert.deepEqual(f.calls, ['GET']);
  const blocked = await runInspectionBridge(mode('apply'), f.runDir, {}, config);
  assert.equal(blocked.ok, false);
  assert.deepEqual(f.calls, ['GET']);
  assert.equal((await runInspectionBridge(mode('apply'), f.runDir, env, config)).ok, true);
  assert.equal(f.calls.filter(c => c === 'PUT').length, 2);
});

test('直接读取本轮正式 Playwright 产物与网关导出，默认只读且不输出路由、日志和凭据', async t => {
  const f = fixture(t);
  const data = await f.run();
  assert.equal(data.ok, true);
  assert.equal(data.readOnly, true);
  assert.deepEqual(f.calls, ['GET']);
  assert.deepEqual(data.results.map(r => r.updated), [2, 1]);
  assert.equal(data.results[0].overdue, true);
  assert.equal(data.results[0].dueAt, iso(-2 * 3600 + 300));
  assert.equal(data.results[0].nextDueAt, iso(48 * 3600 + 300 - 64));
  assert.doesNotMatch(JSON.stringify(data), /project-only|private-tester|must-not-leak|org\/model|person-1/);
});

test('明确写入后逐项重新 GET，原样复跑不写入，也不以补测时间刷新检查', async t => {
  const f = fixture(t);
  const report = await f.run({ apply: true });
  assert.equal(report.ok, true);
  assert.ok(report.results.every(r => r.written && r.verified && !r.overdue));
  assert.deepEqual(f.calls, ['GET', 'GET', 'PUT', 'GET', 'GET', 'PUT', 'GET']);
  assert.equal(f.core.checks[0].checkedAt, iso(-64));
  assert.equal(f.core.notification.outcome, 'accepted');
  assert.equal(f.core.notification.at, at);
  assert.match(f.core.checks[1].result, /n-17/);
  assert.equal(f.models.checks[0].checkedAt, iso(-60));
  assert.equal(report.results[1].previousNotification, 'not-triggered');
  assert.equal(f.models.notification.outcome, 'not-triggered');
  assert.match(f.models.checks[0].evidenceUrl, /\/gw\/logs\?runId=run-01$/);
  f.calls.length = 0;
  const repeat = await f.run({ apply: true });
  assert.equal(repeat.results[0].updated, 0);
  assert.deepEqual(f.calls, ['GET']);
});

test('同一收件人和渠道的核心汇总已受理，不能确认模型巡检的通知失败已恢复', async t => {
  for (const recipient of [owner, 'other-recipient']) {
    const f = fixture(t);
    f.models.notification = { ...f.models.notification, recipient, outcome: 'failed',
      at: iso(-51 * 3600), evidenceUrl: '/reports/previous' };
    const before = { ...f.models.notification };
    const result = await f.run({ apply: true });
    assert.equal(result.ok, false);
    assert.equal(result.results[0].receipt, 'accepted');
    const model = result.results[1];
    assert.equal(model.previousNotification, 'failed');
    assert.match(model.blockers.join(' '), /模型巡检.*通知失败/);
    assert.ok(model.written && model.verified);
    assert.equal(f.models.checks[0].outcome, 'pass');
    assert.deepEqual(f.models.notification, before);
    assert.doesNotMatch(JSON.stringify(result), /private-tester|other-recipient|reports\/previous/);
  }
});

test('只读核对模型通知时保留未知，缺少可信时间或证据时不得确认受理', async t => {
  for (const notice of [
    { outcome: 'unknown' },
    { outcome: 'accepted', at: old },
    { outcome: 'accepted', at: iso(30), evidenceUrl: '/reports/late' },
    { outcome: 'accepted', at: old, evidenceUrl: 'https://map.example.test/?token=private' },
  ]) {
    const f = fixture(t);
    Object.assign(f.models.notification, notice);
    f.summary.notification = { status: 'skipped' };
    const report = await f.run({ inspection: MODELS });
    assert.equal(report.ok, false);
    assert.equal(report.results[0].previousNotification, 'unknown');
    assert.match(report.results[0].blockers.join(' '), /模型巡检.*通知.*未确认/);
    assert.deepEqual(f.calls, ['GET']);
  }
  for (const evidenceUrl of ['/reports/previous', 'https://map.example.test/receipts/previous']) {
    const f = fixture(t);
    Object.assign(f.models.notification, { outcome: 'accepted', at: old, evidenceUrl });
    const report = await f.run({ inspection: MODELS });
    assert.equal(report.ok, true);
    assert.equal(report.results[0].previousNotification, 'accepted');
    assert.equal(report.results[0].receipt, undefined);
  }
});

test('两项停用计划逐项标出未覆盖，历史失败不作本轮结论，授权回填也不写入或启用', async t => {
  const f = fixture(t);
  for (const [plan, total] of [[f.core, 42], [f.models, 27]]) {
    plan.enabled = false;
    plan.notification = { ...plan.notification, outcome: 'failed', at: old, evidenceUrl: '/reports/previous' };
    while (plan.checks.length < total) plan.checks.push(check('item.' + plan.checks.length, '未测'));
  }
  const result = await f.run({ apply: true });
  assert.equal(result.ok, false);
  assert.deepEqual(result.results.map(r => [r.id, r.total]), [[CORE, 42], [MODELS, 27]]);
  for (const r of result.results) {
    assert.equal(r.enabled, false);
    assert.equal(r.previousNotification, 'failed');
    assert.equal(r.updated, 0);
    assert.equal(r.written, false);
    assert.equal(r.verified, false);
    assert.equal(r.overdue, undefined);
    assert.match(r.blockers.join(' '), /停用.*未覆盖/);
  }
  assert.deepEqual(f.calls, ['GET']);
  assert.doesNotMatch(JSON.stringify(result), /private-tester|reports\/previous/);
});

test('按每项计划独立核对启用状态，写前发现停用也不覆盖，不影响另一项按实测回填', async t => {
  for (const disabledOnFirstRead of [true, false]) {
    const f = fixture(t);
    f.core.enabled = !disabledOnFirstRead;
    const report = await f.run({ apply: true, fetchImpl: (...args) => {
      if (f.calls.length === 1) f.core.enabled = false;
      return f.fetchImpl(...args);
    } });
    const [core, models] = report.results;
    assert.equal(report.ok, false);
    assert.equal(core.enabled, false);
    assert.match(core.blockers.join(' '), /停用.*未覆盖/);
    assert.equal(core.written, false);
    assert.equal(f.core.lastCompletedAt, old);
    assert.equal(f.core.enabled, false);
    assert.ok(models.written && models.verified);
    assert.equal(f.calls.filter(c => c === 'PUT').length, 1);
  }
});

test('保留新增与未测项、旧计划时钟和执行器故障，单项有证据仍可回填', async t => {
  const f = fixture(t);
  const untouched = check('F15', '停止、续写、改写与扩写');
  f.core.checks.push(untouched);
  f.core.executor = '未暴露 durable 运行面';
  const data = await f.run({ apply: true, inspection: CORE });
  assert.equal(data.ok, false);
  assert.equal(data.results[0].verified, true);
  assert.equal(data.results[0].overdue, true);
  assert.match(data.results[0].blockers.join(' '), /常驻执行器/);
  assert.deepEqual(f.core.checks[2], untouched);
  assert.equal(f.core.lastCompletedAt, old);
  assert.equal(f.core.reportUrl, 'https://cds.example.test/previous');
  assert.equal(f.core.runKind, 'scheduled');
});

test('F31 只认签名身份的同轮同路由受理，不把归档、错误或旧回执算作恢复', async t => {
  for (const mutate of [
    f => { f.core.notification.recipient = 'another'; },
    f => { f.core.notification.channel = '其他'; },
    f => { f.summary.notification.results[0].result.acceptedAt = iso(-100); },
    f => { f.summary.notification.results[0].result.reportUrl += '/another'; },
    f => { f.summary.notification.results[0].result.notificationId = ''; },
    f => { f.summary.notification.results[0].result.evidenceUrl = reportUrl; },
    f => { f.summary.notification = { status: 'skipped' }; f.summary.verdict = 'pass'; },
  ]) {
    const f = fixture(t);
    mutate(f);
    const data = await f.run({ apply: true, inspection: CORE });
    assert.equal(data.ok, false);
    assert.equal(f.core.notification.outcome, 'failed');
    assert.equal(f.core.notification.at, old);
    assert.equal(f.core.checks[1].outcome, 'skipped');
    assert.equal(f.core.lastCompletedAt, old);
  }
});

test('受限范围明确拒绝按 F31 实际时间回填，感知侧可区分拒绝与未知', async t => {
  const f = fixture(t);
  f.summary.notification = { status: 'delivery-failed', results: [{ status: 'delivery-failed', recipientTag: tag,
    requestId: runId + ':summary', targetDeniedAt: at }] };
  const data = await f.run({ apply: true, inspection: CORE });
  assert.equal(data.ok, false);
  assert.equal(f.core.notification.outcome, 'failed');
  assert.equal(f.core.notification.at, f.core.checks[1].checkedAt);
  assert.match(f.core.checks[1].result, /通知目标未获授权/);
  assert.equal(f.core.checks[1].evidenceUrl, undefined);
  assert.equal(data.results[0].failed, 1);
});

test('不认失败门禁、旧产物、未归档、缺用例、重试通过或只读执行', async t => {
  for (const mutate of [
    f => { f.summary.productionSafetyGate.restricted = true; },
    f => { f.summary.archive.verifyOpen = 'failed'; },
    f => { f.summary.executions[0].status = 'blocked'; },
    f => { f.production.policy = 'read-only'; },
    f => { f.production.signedIdentity = false; },
    f => { f.summary.runId = 'stale'; },
    f => { f.cases.pop(); },
    f => { f.cases[0].tests[0].results[0].startTime = old; },
    f => { f.cases[0].tests[0].results.unshift({ status: 'failed' }); },
    f => { f.cases[1].tests[0].results[0].status = 'skipped'; },
    f => { f.core.checks[0].name = '名称变更'; },
  ]) {
    const f = fixture(t);
    f.summary.notification = { status: 'skipped' };
    mutate(f);
    const data = await f.run({ apply: true, inspection: CORE });
    assert.equal(data.ok, false);
    assert.deepEqual(f.calls, ['GET']);
  }
});

test('网关模型仅精确关联公开标识，不按物理名、空输出、分页残缺或错误轮次刷新', async t => {
  for (const mutate of [
    (r, f) => { f.models.checks[0].id = 'model.' + r.model; },
    r => { r.logicalModelPublicId = 'org/model'; },
    r => { r.outputTokens = 0; },
    r => { r.runId += '2'; },
    r => { r.environment = 'test'; },
    r => { r.endedAt = iso(-15); },
    (_, f) => { f.gateway.data.total = 2; },
  ]) {
    const f = fixture(t);
    mutate(f.gateway.data.items[0], f);
    const data = await f.run({ apply: true, inspection: MODELS });
    assert.equal(data.ok, false);
    assert.deepEqual(f.calls, ['GET']);
  }
});

test('正式网关有失败请求和文学用例失败时均记录失败，不宣布恢复', async t => {
  const f = fixture(t);
  const page = f.gateway.data;
  page.items.push({ ...page.items[0], requestId: 'req-two', status: 'failed', statusCode: 503 });
  page.total++;
  f.cases[0].tests[0].results[0].status = 'failed';
  const data = await f.run({ apply: true });
  assert.equal(data.ok, false);
  assert.equal(f.models.checks[0].outcome, 'fail');
  assert.equal(f.core.checks[0].outcome, 'fail');
  assert.doesNotMatch(JSON.stringify(f.models), /must-not-leak/);
});

test('写前计划变化停止写入，写后回读异常明确返回未核实', async t => {
  for (const conflict of [true, false]) {
    const f = fixture(t);
    const data = await f.run({ apply: true, inspection: CORE, fetchImpl: (...args) => {
      if (f.calls.length === (conflict ? 1 : 3)) f.core.executor = '另一执行器';
      return f.fetchImpl(...args);
    } });
    assert.equal(data.ok, false);
    assert.equal(data.results[0].written, !conflict);
    assert.equal(data.results[0].verified, false);
    assert.match(data.results[0].blockers.join(' '), conflict ? /计划发生变化/ : /写后回读/);
  }
});

test('旧版 CDS 缺少条件写入支持时仍可只读，申请回填或版本变化时绝不退回无条件写入', async t => {
  for (const stale of [false, true]) {
    const f = fixture(t);
    if (!stale) delete f.versions[MODELS];
    const report = await f.run({ apply: true, inspection: MODELS, fetchImpl: (...args) => {
      if (stale && f.calls.length === 1) f.versions[MODELS] = 'c'.repeat(64);
      return f.fetchImpl(...args);
    } });
    assert.equal(report.ok, false);
    assert.equal(report.results[0].written, false);
    assert.match(report.results[0].blockers.join(' '), /版本/);
    assert.ok(f.calls.every(c => c === 'GET'));
    assert.equal(f.models.lastCompletedAt, old);
  }
});

test('写入时服务器拒绝陈旧版本不自动重试，不泄露路由与回执内容', async t => {
  const f = fixture(t);
  let attempts = 0;
  const report = await f.run({ apply: true, inspection: CORE, fetchImpl: (url, init) => {
    if (init.method === 'GET') return f.fetchImpl(url, init);
    attempts++;
    const body = JSON.parse(init.body);
    assert.equal(body.expectedVersion, f.versions[CORE]);
    assert.equal(body.inspection.id, CORE);
    assert.equal(body.enabled, undefined);
    return Response.json({ message: 'private' }, { status: 409 });
  } });
  assert.equal(attempts, 1);
  assert.equal(report.ok, false);
  assert.equal(report.results[0].written, false);
  assert.equal(report.results[0].verified, false);
  assert.match(report.results[0].blockers.join(' '), /409/);
  assert.doesNotMatch(JSON.stringify(report), /private|aaaaaaaa|bbbbbbbb/);
});

test('缺授权、缺计划、未实测、未启用均不会新建计划或写入', async t => {
  const f = fixture(t);
  await assert.rejects(f.run({ env: { CDS_HOST: env.CDS_HOST, AI_ACCESS_KEY: 'broad' } }), /CDS_PROJECT_KEY/);
  await assert.rejects(f.run({ fetchImpl: async () => new Response('private', { status: 403 }) }), /HTTP 403/);
  assert.deepEqual(f.calls, []);
  f.models.enabled = false;
  f.core.id = 'another';
  assert.equal((await f.run({ apply: true })).ok, false);
  assert.deepEqual(f.calls, ['GET']);
  const cli = spawnSync(process.execPath, ['scripts/stable-smoke-inspections.mjs', '--apply'],
    { env: { CDS_HOST: env.CDS_HOST }, encoding: 'utf8' });
  assert.equal(cli.status, 2);
  assert.match(cli.stderr, /CDS_PROJECT_KEY/);
});
