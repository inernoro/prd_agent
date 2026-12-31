import { resolve } from 'node:path';
import { createHash } from 'node:crypto';
import { pathToFileURL } from 'node:url';
import { buildStableSmokeAuthHeaders } from './stable-smoke-signature.mjs';

// 与 NotificationsController.CreateEvent 的两种定向约束保持一致。
function signed(options) {
  return Boolean(options.signingKeyId && options.signingPrivateKey);
}

export function recipientTag(runId, username) {
  if (!username?.trim()) return null;
  return createHash('sha256').update(JSON.stringify([runId, username.trim().toLowerCase()])).digest('hex');
}

function readArg(argv, name, fallback = '') {
  const index = argv.indexOf(name);
  return index >= 0 ? argv[index + 1] || fallback : fallback;
}

export function buildNotificationPayload(options) {
  const isTest = options.isTest === true;
  const notificationOnly = options.notificationOnly === true;
  const source = options.source || 'stable-smoke';
  const title = isTest ? '业务巡检：通知通道测试' : '业务巡检：有检查项需要处理';
  const detail = [
    `环境：${options.environment}`,
    !isTest && notificationOnly ? `运行编号：${options.runId}` : '',
    isTest ? '这是一条通道测试，无需处理。' : options.recovery,
    isTest || notificationOnly ? '' : '查看报告了解逐项结果与处理进展；未执行不代表业务故障。',
  ].filter(Boolean).join('\n');

  return {
    source,
    title,
    message: detail,
    level: isTest ? 'info' : options.verdict === 'fail' ? 'error' : 'warning',
    targetUserId: signed(options) ? undefined : options.targetUserId?.trim() || undefined,
    targetUsername: signed(options) ? options.targetUsername?.trim() : undefined,
    actionLabel: options.actionLabel || '查看验收证据',
    actionUrl: options.reportUrl,
    actionKind: 'open-url',
    section: 'admin',
    dedupKey: isTest
      ? 'stable-smoke-channel-test'
      : `${options.runId}:summary`,
    expiresInDays: isTest ? 3 : 30,
  };
}

export function validateNotificationOptions(options) {
  const errors = [];
  if (!['fail', 'conditional', 'pass'].includes(options.verdict)) errors.push('verdict 必须是 pass、conditional 或 fail');
  if (!options.runId) errors.push('缺少 runId');
  if (!options.environment) errors.push('缺少 environment');
  if (!options.targetUserId?.trim() && !options.targetUsername?.trim()) {
    errors.push('缺少定向通知用户，拒绝发送全局通知');
  } else if (signed(options) && !options.targetUsername?.trim()) {
    errors.push('签名通知必须配置固定用户名');
  } else if (!signed(options) && !options.targetUserId?.trim()) {
    errors.push('非签名通知必须指定用户 ID');
  }
  if (!options.reportUrl || !/^https:\/\//.test(options.reportUrl)) errors.push('验收证据必须是 HTTPS 地址');
  if (!options.isTest && options.verdict !== 'pass' && !options.recovery) errors.push('失败通知必须给出恢复动作');
  return errors;
}

export async function sendNotification(options, fetchImpl = fetch) {
  const errors = validateNotificationOptions(options);
  if (errors.length > 0) throw new Error(errors.join('；'));
  if (options.verdict === 'pass' && !options.isTest) return { sent: false, reason: 'pass-only-archive' };

  const baseUrl = URL.canParse(options.baseUrl) && new URL(options.baseUrl);
  if (!baseUrl || baseUrl.username || baseUrl.password || (baseUrl.protocol !== 'https:'
      && !(baseUrl.protocol === 'http:' && ['127.0.0.1', 'localhost'].includes(baseUrl.hostname)))) {
    throw new Error('通知地址必须使用 HTTPS');
  }
  if (!options.impersonateUser) throw new Error('通知账号未配置');
  if (Boolean(options.signingKeyId) !== Boolean(options.signingPrivateKey)) {
    throw new Error('通知签名身份配置不完整，禁止自动切换凭据');
  }
  if (!options.accessKey && (!options.signingKeyId || !options.signingPrivateKey)) {
    throw new Error('通知凭据未配置');
  }

  const eventUrl = new URL('/api/dashboard/notifications/events', baseUrl);
  const body = JSON.stringify(buildNotificationPayload(options));
  let headers;
  try {
    headers = buildStableSmokeAuthHeaders({
      method: 'POST',
      url: eventUrl.href,
      body,
      username: options.impersonateUser,
      aiAccessKey: options.accessKey,
      keyId: options.signingKeyId,
      privateKey: options.signingPrivateKey,
    });
  } catch {
    throw new Error('通知凭据不可用，请检查签名身份配置');
  }
  let response;
  try {
    response = await fetchImpl(eventUrl, {
      method: 'POST', redirect: 'error', signal: AbortSignal.timeout(15000),
      headers: { 'Content-Type': 'application/json', ...headers }, body,
    });
  } catch {
    throw new Error('MAP 通知网络异常或超时，受理状态未知。请按相同 runId 核实后补发。');
  }
  const responseBody = await response.json().catch(() => ({}));
  if (!response.ok || responseBody?.success !== true) {
    const denied = response.status === 403 && String(responseBody?.error?.message).startsWith('稳定冒烟通知目标未获授权');
    const reason = denied ? '稳定冒烟通知目标未获授权'
      : response.status === 403 ? 'MAP 通知权限不足'
        : response.status === 401 ? 'MAP 通知身份无效' : 'MAP 通知受理未确认';
    const error = new Error(`${reason} (HTTP ${response.status})，请检查配置后按相同 runId 补发。`);
    if (denied) error.code = 'TARGET_DENIED';
    throw error;
  }
  const notification = responseBody?.data?.notification;
  if (!notification?.id
      || !notification.targetUserId
      || (options.targetUserId?.trim() && notification.targetUserId !== options.targetUserId.trim())) {
    throw new Error('MAP 没有确认通知已写入指定用户。报告已经保留，请核对目标用户后按相同 runId 补发。');
  }
  // 同一 runId 重放可能命中旧通知，不能把本地重放时间当作新的 MAP 受理。
  const accepted = signed(options) && !options.isTest && !options.notificationOnly
    && notification.actionUrl === options.reportUrl && notification.source === 'stable-smoke'
    && Number.isFinite(Date.parse(notification.createdAt));
  return {
    sent: true,
    created: responseBody?.data?.created === true,
    notificationId: notification.id,
    targetUserId: notification.targetUserId,
    ...(accepted ? {
      acceptedAt: new Date(notification.createdAt).toISOString(),
      recipientTag: recipientTag(options.runId, options.targetUsername),
      reportUrl: options.reportUrl,
      evidenceUrl: new URL('/api/dashboard/notifications?includeHandled=true', baseUrl).href,
    } : {}),
  };
}

async function main() {
  const argv = process.argv.slice(2);
  const options = {
    baseUrl: readArg(argv, '--base-url', process.env.STABLE_SMOKE_NOTIFY_BASE_URL || ''),
    accessKey: process.env.STABLE_SMOKE_NOTIFY_AI_ACCESS_KEY || '',
    signingKeyId: process.env.STABLE_SMOKE_NOTIFY_SIGNING_KEY_ID || '',
    signingPrivateKey: process.env.STABLE_SMOKE_NOTIFY_SIGNING_PRIVATE_KEY || '',
    impersonateUser: process.env.STABLE_SMOKE_NOTIFY_USER || '',
    targetUserId: process.env.STABLE_SMOKE_NOTIFY_TARGET_USER_ID || '',
    targetUsername: process.env.STABLE_SMOKE_NOTIFY_TARGET_USERNAME || '',
    source: readArg(argv, '--source', 'stable-smoke'),
    verdict: readArg(argv, '--verdict', 'conditional'),
    runId: readArg(argv, '--run-id'),
    environment: readArg(argv, '--environment'),
    module: readArg(argv, '--module', '整轮'),
    caseId: readArg(argv, '--case-id'),
    requestId: readArg(argv, '--request-id'),
    recovery: readArg(argv, '--recovery'),
    reportUrl: readArg(argv, '--report-url'),
    actionLabel: readArg(argv, '--action-label', '查看验收证据'),
    isTest: argv.includes('--test'),
    notificationOnly: argv.includes('--notification-only'),
  };
  const result = await sendNotification(options);
  process.stdout.write(`${JSON.stringify(result)}\n`);
}

if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) {
  try {
    await main();
  } catch (error) {
    process.stderr.write((error?.message || 'MAP 通知未确认') + '\n');
    process.exitCode = error?.code === 'TARGET_DENIED' ? 3 : 2;
  }
}
