#!/usr/bin/env node
// 已授权稳定冒烟的单轮接入点。不会启动冒烟、发送通知、调用模型或创建巡检。
import { readFileSync } from 'node:fs';
import { basename, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { isDeepStrictEqual, parseArgs } from 'node:util';
import { recipientTag } from './stable-smoke-notify.mjs';
import { collectPlaywrightCases } from './stable-smoke-results.mjs';

const CORE = 'core-business-48h';
const MODELS = 'active-models-48h';
const LITERARY = ['LIT-001', 'LIT-002', 'LIT-005', 'LIT-008', 'LIT-010'];
const GRACE = 300_000;
const HELP = `稳定冒烟巡检桥接
  node scripts/stable-smoke-inspections.mjs [--run-dir <本轮目录>] [--gateway-log <导出文件>]
    [--inspection core-business-48h|active-models-48h] [--apply]
仅使用 CDS_HOST 与 CDS_PROJECT_KEY。默认 GET 已有计划，显示截止时间和缺证原因。
停用的计划标记为未覆盖。模型巡检的通知状态只读取该计划原记录，不沿用核心业务汇总回执。
--run-dir 读取稳定冒烟归档后的 summary.json、production-results.json。
--gateway-log 读取同轮正式网关 /gw/logs?runId=<本轮编号>&pageSize=500 的完整 JSON。
--apply 仅供获授权的原有调度使用。逐项保留未测结果，部分回填不刷新整轮时钟。
只在 CDS 提供该巡检计划的版本时写入。版本变化则停止，重新核对后再决定是否回填。
回填后重新 GET 核对。退出 0 表示所选计划证据完整且检查通过，2 表示缺证、未就绪或失败。`;

class InspectionError extends Error {}
export function inspectionFailure(error) {
  return { ok: false, error: error instanceof InspectionError ? error.message : '巡检未完成，请核对参数与 --help' };
}
function requireFact(valid, message) {
  if (!valid) throw new InspectionError(message);
}

function readJson(file) {
  try { return JSON.parse(readFileSync(file, 'utf8')); }
  catch { return null; }
}

function https(value) {
  if (typeof value !== 'string' || !URL.canParse(value)) return null;
  const url = new URL(value);
  return url.protocol === 'https:' && !url.username && !url.password
    && ![...url.searchParams.keys()].some(k => /^(token|api[-_]?key|access[-_]?key|authorization|secret)$/i.test(k))
    ? url : null;
}

function client({ CDS_HOST, CDS_PROJECT_KEY }, fetchImpl) {
  const url = https(CDS_HOST);
  requireFact(url && url.pathname === '/' && !url.search && !url.hash, '需要 HTTPS 的 CDS_HOST 根地址');
  requireFact(CDS_PROJECT_KEY?.trim(), '缺少 CDS_PROJECT_KEY，未读取也未写入巡检');
  const root = new URL('/api/projects/prd-agent/inspection-checks', url).href;
  async function request(job, expectedVersion) {
    const method = job ? 'PUT' : 'GET';
    let response;
    try {
      response = await fetchImpl(job ? root + '/' + job.id : root, {
        method, signal: AbortSignal.timeout(15000), redirect: 'error',
        headers: { 'X-AI-Access-Key': CDS_PROJECT_KEY, 'Content-Type': 'application/json' },
        body: job ? JSON.stringify({ expectedVersion, inspection: job }) : undefined,
      });
    } catch { throw new InspectionError(`CDS ${method} 网络异常，写入状态须通过 GET 核实`); }
    requireFact(!job || response.status !== 409, 'CDS 拒绝回填（HTTP 409），请重新读取并核对巡检计划和实测时间');
    requireFact(response.ok, `CDS ${method} HTTP ${response.status}，请核对项目授权及最新巡检版本`);
    const doc = await response.json().catch(() => null);
    if (job) {
      requireFact(doc?.inspection?.id === job.id, 'CDS 未确认巡检标识，请重新 GET');
      return;
    }
    requireFact(doc?.projectId === 'prd-agent' && Array.isArray(doc.inspections), 'CDS 未返回 MAP 巡检');
    return doc;
  }
  return request;
}

function loadRun(runDir, gatewayLog, now) {
  requireFact(runDir, '未提供 --run-dir，请由原稳定冒烟执行器完成并归档本轮实测');
  const summary = readJson(resolve(runDir, 'summary.json'));
  requireFact(summary?.runId === basename(resolve(runDir)) && ['pass', 'conditional', 'fail'].includes(summary.verdict)
    && Array.isArray(summary.executions), '缺少同轮已完成的 summary.json');
  const archive = summary.archive;
  requireFact(['archived', 'provided'].includes(archive?.status) && archive.verifyOpen === 'passed'
    && https(archive.reportUrl), '缺少本轮已验证可打开的 HTTPS 归档');
  const prod = summary.executions.find(e => e.environment === 'production');
  requireFact(prod?.signedIdentity === true, '缺少本轮正式稳定冒烟签名身份记录，请核对原执行器授权');
  const start = Date.parse(prod?.startedAt);
  const end = Date.parse(prod?.finishedAt);
  requireFact(summary.productionSafetyGate?.restricted === false && prod?.policy === 'full'
    && ['executed', 'failed'].includes(prod.status) && start <= end && end <= now
    && summary.executions.some(e => e.environment === 'cds' && e.status === 'executed'),
  '没有通过双环境门禁的正式实测，或运行器未记录实测时间窗');
  return { summary, prod, start, end, reportUrl: archive.reportUrl,
    report: readJson(resolve(runDir, 'production-results.json')), gateway: gatewayLog && readJson(gatewayLog) };
}

function literary(run) {
  const rows = collectPlaywrightCases(run.report, 'production');
  const selected = LITERARY.map(id => rows.filter(r => r.caseId === id));
  if (selected.some(group => group.length !== 1)) return null;
  const observations = selected.flat();
  if (!observations.every(r => run.prod.requiredCaseIds?.includes(r.caseId)
    && r.startedAt >= run.start && r.finishedAt <= run.end && ['pass', 'fail'].includes(r.status))) return null;
  const fail = observations.some(r => r.status === 'fail');
  if (!fail && observations.some(r => r.hadFailedAttempt || r.retryCount)) return null;
  return {
    outcome: fail ? 'fail' : 'pass', evidenceUrl: run.reportUrl,
    checkedAt: new Date(Math.max(...observations.map(r => r.finishedAt))).toISOString(),
    result: `正式文学新建、流式生成、保存回读、长文与清理检查${fail ? '有失败' : '通过'}（${LITERARY.join('、')}）`,
  };
}

function notification(job, run, now) {
  const { notification: route } = job;
  const { runId, notification: delivery } = run.summary;
  if (route.channel !== 'MAP 站内定向汇总' || !route.recipient?.trim() || delivery?.results?.length !== 1) return null;
  const tag = recipientTag(runId, route.recipient);
  const [attempt] = delivery.results;
  if (!['summary', 'visual-gate', 'run-gate'].some(id => attempt.requestId === runId + ':' + id)) return null;
  const receipt = attempt.result;
  const denied = delivery.status === 'delivery-failed' && attempt.status === 'delivery-failed'
    && attempt.recipientTag === tag && attempt.targetDeniedAt;
  const at = denied || receipt?.acceptedAt;
  if (!(Date.parse(at) >= run.end && Date.parse(at) <= now && Date.parse(at) > (Date.parse(route.at) || 0))) return null;
  if (denied) {
    const { evidenceUrl, ...retained } = route;
    return { notice: { ...retained, outcome: 'failed', at },
      check: { outcome: 'fail', checkedAt: at, result: '稳定冒烟通知目标未获授权，核对签名身份与固定用户名' } };
  }
  const evidence = https(receipt?.evidenceUrl);
  if (delivery.status !== 'sent' || attempt.status !== 'sent' || !receipt?.sent || !receipt.targetUserId
      || receipt.recipientTag !== tag || receipt.reportUrl !== run.reportUrl
      || !/^[\w.-]{1,120}$/.test(receipt.notificationId || '') || !evidence
      || evidence.pathname + evidence.search !== '/api/dashboard/notifications?includeHandled=true') return null;
  return {
    notice: { ...route, outcome: 'accepted', at, evidenceUrl: evidence.href },
    check: { outcome: 'pass', checkedAt: at, evidenceUrl: evidence.href,
      result: `MAP 已受理定向汇总，在收件人通知列表核对 ID ${receipt.notificationId}。设备送达与接手待确认` },
  };
}

function models(run) {
  const page = run.gateway?.data;
  requireFact(run.gateway?.success === true && page?.page === 1 && Array.isArray(page.items)
    && page.total === page.items.length && page.total > 0 && https(run.prod.gatewayOrigin),
  '缺少同轮完整的 --gateway-log 导出或正式网关地址，目录可见不能代替实测');
  const groups = new Map();
  for (const log of page.items) {
    requireFact(log.runId === run.summary.runId && log.environment === 'production'
      && Date.parse(log.startedAt) >= run.start && Date.parse(log.endedAt) <= run.end
      && Date.parse(log.startedAt) <= Date.parse(log.endedAt) && log.requestId,
    '网关日志不是同轮正式实测，或缺少请求编号和起止时间');
    if (!log.logicalModelPublicId) continue;
    const id = 'model.' + log.logicalModelPublicId;
    if (!groups.has(id)) groups.set(id, []);
    groups.get(id).push(log);
  }
  const facts = new Map();
  for (const [id, logs] of groups) {
    const failures = logs.filter(log => log.status === 'failed');
    if (!failures.length && !logs.every(log => log.status === 'succeeded'
        && log.statusCode >= 200 && log.statusCode < 300 && (log.outputTokens > 0 || log.imageSuccessCount > 0))) continue;
    const evidence = new URL('/gw/logs', run.prod.gatewayOrigin);
    evidence.searchParams.set('runId', run.summary.runId);
    facts.set(id, { outcome: failures.length ? 'fail' : 'pass', evidenceUrl: evidence.href,
      checkedAt: new Date(Math.max(...(failures.length ? failures : logs).map(log => Date.parse(log.endedAt)))).toISOString(),
      result: `同轮正式网关记录 ${logs.length} 次请求，${failures.length ? failures.length + ' 次失败' : '均成功且有输出'}` });
  }
  return facts;
}

function selectJob(rows, id) {
  const jobs = rows.filter(row => row.id === id);
  requireFact(jobs.length === 1 && typeof jobs[0].enabled === 'boolean', '未找到唯一且状态明确的计划，本轮未覆盖，禁止创建或启用');
  const job = jobs[0];
  if (!job.enabled) return job;
  requireFact(job.intervalSeconds === 48 * 3600 && Array.isArray(job.checks) && job.checks.length
    && new Set(job.checks.map(c => c.id)).size === job.checks.length, '计划周期或检查标识与 48 小时契约不符');
  return job;
}

// 原计划的受理证据仅说明上次通知状态。即使收件人与渠道相同，F31 也不能为另一份巡检作证。
function previousNotification(job, now, host) {
  const notice = job.notification;
  if (notice?.outcome === 'failed') return 'failed';
  if (!notice?.channel?.trim() || !notice.recipient?.trim()) return 'unknown';
  if (notice.outcome === 'not-triggered') return 'not-triggered';
  const at = Date.parse(notice.at);
  const evidence = notice.evidenceUrl;
  if (notice.outcome !== 'accepted' || !(at >= Date.parse(job.registeredAt) && at <= now
      && at <= Date.parse(job.receivedAt)) || typeof evidence !== 'string') return 'unknown';
  const link = /^\/(?![\/\\])/.test(evidence) ? new URL(evidence, host).href : evidence;
  return https(link) ? 'accepted' : 'unknown';
}

function requireEnabled(job, status) {
  status.enabled = job.enabled;
  requireFact(job.enabled, status.written ? '写后回读发现计划已停用，不能确认本轮覆盖'
    : '计划已停用，本轮未覆盖，保留历史记录，不写入也不启用');
}

// 与 cds/src/shared/project-inspections.ts 的 inspectionOverdue 保持同一时间口径。
function deadline(job) {
  const last = [job.lastCompletedAt, ...job.checks.filter(c => c.outcome !== 'skipped').map(c => c.checkedAt)];
  const due = Math.min(...last.map(t => Date.parse(t || job.registeredAt))) + job.intervalSeconds * 1000 + GRACE;
  requireFact(Number.isFinite(due), '计划缺少可验证的检查时间');
  return new Date(due).toISOString();
}

function prepare(job, run, now) {
  const facts = job.id === MODELS ? models(run) : new Map();
  let receipt;
  if (job.id === CORE) {
    if (job.checks.some(c => c.id === 'F14' && c.name === '文学创作、保存与回读')) {
      facts.set('F14', literary(run));
    }
    if (job.checks.some(c => c.id === 'F31' && c.name === '异常定向通知')) {
      receipt = notification(job, run, now);
      facts.set('F31', receipt?.check);
    }
  }
  const updated = [];
  const floor = Math.max(now - job.intervalSeconds * 1000 - GRACE, Date.parse(job.registeredAt),
    Date.parse(job.lastCompletedAt) || 0);
  const checks = job.checks.map(c => {
    const fact = facts.get(c.id);
    if (!fact || !(Date.parse(fact.checkedAt) > Math.max(floor, Date.parse(c.checkedAt) || 0))) return c;
    updated.push(c.id);
    const { evidenceUrl, ...meta } = c;
    return { ...meta, ...fact };
  });
  const complete = updated.length === job.checks.length;
  // CDS 不接受无完成时间的实测。保留以前的计划时钟和报告，不能以一次单项检查更新全部。
  requireFact(complete || job.lastCompletedAt, '首次回填必须完整实测，缺项时保留原计划');
  const next = { ...job, checks };
  if (updated.includes('F31')) next.notification = receipt.notice;
  if (complete) {
    next.lastCompletedAt = new Date(Math.max(run.end, ...checks.map(c => Date.parse(c.checkedAt)))).toISOString();
    next.reportUrl = run.reportUrl;
  }
  return { next, updated, complete };
}

function writable({ registeredAt, receivedAt, reportedBy, ...body }) { return body; }

export async function syncInspections({ runDir, gatewayLog, inspection, apply = false,
  env = process.env, fetchImpl = fetch, now = Date.now() } = {}) {
  requireFact(!inspection || [CORE, MODELS].includes(inspection), '未知巡检计划');
  const request = client(env, fetchImpl);
  const initial = await request();
  const results = [];
  for (const id of inspection ? [inspection] : [CORE, MODELS]) {
    const status = { id, updated: 0, written: false, verified: false, blockers: [] };
    results.push(status);
    try {
      const job = selectJob(initial.inspections, id);
      status.total = Array.isArray(job.checks) ? job.checks.length : 0;
      status.previousNotification = previousNotification(job, now, env.CDS_HOST);
      requireEnabled(job, status);
      if (id === MODELS && status.previousNotification === 'failed') {
        status.blockers.push('模型巡检上次通知失败，请单独核对该计划同一收件人和渠道的后续受理回执');
      } else if (id === MODELS && status.previousNotification === 'unknown') {
        status.blockers.push('模型巡检通知状态未确认，请核对该计划的受理时间和证据');
      }
      status.dueAt = deadline(job);
      status.overdue = now > Date.parse(status.dueAt);
      if (!job.executor?.trim() || job.executor.includes('未暴露 durable 运行面')) {
        status.blockers.push('计划仍缺常驻执行器，请恢复原有授权调度');
      }
      const run = loadRun(runDir, gatewayLog, now);
      const { next, updated, complete } = prepare(job, run, now);
      status.updated = updated.length;
      status.failed = next.checks.filter(c => updated.includes(c.id) && c.outcome === 'fail').length;
      status.nextDueAt = deadline(next);
      if (!complete) status.blockers.push('本轮缺少较新的完整逐项实测，保留原轮次时钟');
      if (id === CORE) {
        status.literaryMeasured = updated.includes('F14');
        status.receipt = updated.includes('F31') ? next.notification.outcome : 'unconfirmed';
        if (!status.literaryMeasured) status.blockers.push('F14 缺同轮正式文学创作、保存回读或清理证据');
        if (status.receipt !== 'accepted') status.blockers.push('F31 缺同一接收人更新的 MAP 受理回执，检查固定授权和原通知');
      }
      if (status.failed) status.blockers.push('实测存在失败，请核对归档并复测失败项');
      if (apply === true && updated.length) {
        // PUT 替换整份检查表。写前重读拒绝覆盖已变化的配置或结果，写后再读实际存储。
        const version = initial.versions?.[id];
        requireFact(typeof version === 'string' && /^[a-f0-9]{64}$/.test(version),
          'CDS 未返回该计划的版本，已停止写入，请核对条件回填支持');
        const refreshed = await request();
        const current = selectJob(refreshed.inspections, id);
        requireEnabled(current, status);
        requireFact(refreshed.versions?.[id] === version && isDeepStrictEqual(current, job),
          '计划发生变化或缺少版本，已停止写入，请重新读取');
        await request(writable(next), version);
        status.written = true;
        const saved = selectJob((await request()).inspections, id);
        requireEnabled(saved, status);
        requireFact(isDeepStrictEqual(writable(saved), writable(next)) && saved.registeredAt === job.registeredAt,
          '写后回读有差异，请核对 CDS，不能视为恢复');
        status.verified = true;
        status.dueAt = deadline(saved);
        status.overdue = now > Date.parse(status.dueAt);
      }
    } catch (error) {
      status.blockers.push(error instanceof InspectionError ? error.message : '证据格式异常，未能确认巡检状态');
    }
  }
  return { readOnly: apply !== true, ok: results.every(status => status.blockers.length === 0), results };
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    const { values } = parseArgs({ options: { 'run-dir': { type: 'string' }, 'gateway-log': { type: 'string' },
      inspection: { type: 'string' }, apply: { type: 'boolean' }, help: { type: 'boolean' } } });
    if (values.help) console.log(HELP);
    else {
      const result = await syncInspections({ runDir: values['run-dir'], gatewayLog: values['gateway-log'],
        inspection: values.inspection, apply: values.apply });
      console.log(JSON.stringify(result));
      if (!result.ok) process.exitCode = 2;
    }
  } catch (error) {
    console.error(inspectionFailure(error).error);
    process.exitCode = 2;
  }
}
