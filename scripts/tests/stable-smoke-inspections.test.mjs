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
  const jobs = [core, models];
  const calls = [];
  async function fetchImpl(url, init) {
    assert.equal(init.headers['X-AI-Access-Key'], 'project-only');
    assert.equal(init.redirect, 'error');
    assert.ok(init.signal);
    calls.push(init.method);
    const endpoint = env.CDS_HOST + '/api/projects/prd-agent/inspection-checks';
    if (init.method === 'GET') {
      assert.equal(url, endpoint);
      return Response.json({ projectId: 'prd-agent', inspections: jobs });
    }
    assert.equal(init.method, 'PUT');
    const body = JSON.parse(init.body);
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
  return { core, models, calls, cases, summary, production, gateway, run, fetchImpl, runDir, gatewayLog };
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
  assert.match(f.models.checks[0].evidenceUrl, /\/gw\/logs\?runId=run-01$/);
  f.calls.length = 0;
  const repeat = await f.run({ apply: true });
  assert.equal(repeat.results[0].updated, 0);
  assert.deepEqual(f.calls, ['GET']);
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
