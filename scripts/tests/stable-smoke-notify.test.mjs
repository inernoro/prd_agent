import test from 'node:test';
import assert from 'node:assert/strict';
import { generateKeyPairSync } from 'node:crypto';
import { buildNotificationPayload, sendNotification, validateNotificationOptions } from '../stable-smoke-notify.mjs';

const base = {
  baseUrl: 'https://map.example.test',
  accessKey: 'secret-value',
  impersonateUser: 'stsmk_admin',
  targetUserId: 'target-user-id',
  verdict: 'fail',
  runId: 'stsmk-123',
  environment: '正式',
  module: '多图视觉创作',
  caseId: 'REG-multi-image-001',
  recovery: '暂停异常模型并通过 CDS 回滚 previous 版本',
  reportUrl: 'https://reports.example.test/stsmk-123',
  isTest: false,
};

test('通知始终定向用户并包含证据和恢复动作', () => {
  assert.deepEqual(validateNotificationOptions(base), []);
  const payload = buildNotificationPayload(base);
  assert.equal(payload.targetUserId, 'target-user-id');
  assert.equal(payload.actionUrl, base.reportUrl);
  assert.match(payload.message, /CDS 回滚/);
  assert.equal(payload.source, 'stable-smoke');
  assert.equal(payload.dedupKey, 'stsmk-123:summary');
});

test('执行链异常可以把动作改为打开通知中心', () => {
  const payload = buildNotificationPayload({
    verdict: 'fail',
    runId: 'fatal-run',
    environment: 'CDS 环境、正式环境',
    module: '稳定冒烟执行链',
    recovery: '按失败摘要恢复后重试。',
    reportUrl: 'https://map.ebcone.net/?panel=notifications',
    targetUserId: 'user-1',
    actionLabel: '打开通知中心',
    notificationOnly: true,
  });

  assert.equal(payload.actionLabel, '打开通知中心');
  assert.equal(payload.actionUrl, 'https://map.ebcone.net/?panel=notifications');
  assert.match(payload.message, /运行编号：fatal-run/);
  assert.doesNotMatch(payload.message, /查看报告了解|未执行不代表业务故障/);
  assert.equal(payload.dedupKey, 'fatal-run:summary');
});

test('缺少目标用户时拒绝全局通知', () => {
  assert.ok(validateNotificationOptions({ ...base, targetUserId: '' }).some((item) => item.includes('拒绝发送全局通知')));
});

test('通过结果只归档，不发送通知', async () => {
  const result = await sendNotification({ ...base, verdict: 'pass' }, () => {
    throw new Error('不应发出请求');
  });
  assert.deepEqual(result, { sent: false, reason: 'pass-only-archive' });
});

test('失败结果调用 MAP 站内通知接口且不包含其他通知通道', async () => {
  let captured;
  const result = await sendNotification(base, async (url, init) => {
    captured = { url: String(url), init, body: JSON.parse(init.body) };
    return new Response(JSON.stringify({ success: true, data: { created: true, notification: { id: 'n-1', targetUserId: 'target-user-id' } } }), {
      status: 200,
      headers: { 'Content-Type': 'application/json' },
    });
  });
  assert.equal(result.sent, true);
  assert.match(captured.url, /\/api\/dashboard\/notifications\/events$/);
  assert.equal(captured.init.headers['X-AI-Impersonate'], 'stsmk_admin');
  assert.equal(captured.body.targetUserId, 'target-user-id');
  assert.equal(JSON.stringify(captured).toLowerCase().includes('slack'), false);
});

test('签名通知使用固定用户名且接受服务端解析后的真实用户 ID', async () => {
  const { privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
  let captured;
  const result = await sendNotification({
    ...base,
    accessKey: '',
    targetUserId: '',
    targetUsername: 'admin',
    signingKeyId: 'prod-rsa-2026-08',
    signingPrivateKey: privateKey.export({ type: 'pkcs8', format: 'pem' }),
  }, async (url, init) => {
    captured = { url: String(url), init, body: JSON.parse(init.body) };
    return new Response(JSON.stringify({
      success: true,
      data: { created: true, notification: { id: 'n-2', targetUserId: 'admin-user-id' } },
    }), {
      status: 200,
      headers: { 'Content-Type': 'application/json' },
    });
  });

  assert.equal(result.targetUserId, 'admin-user-id');
  assert.equal(captured.body.targetUsername, 'admin');
  assert.equal(captured.body.targetUserId, undefined);
  assert.equal(captured.init.headers['X-Stable-Smoke-Key-Id'], 'prod-rsa-2026-08');
  assert.equal(captured.init.headers['X-AI-Access-Key'], undefined);
});

test('服务端未确认目标用户时不得把接口成功误报为送达', async () => {
  await assert.rejects(
    sendNotification(base, async () => new Response(JSON.stringify({
      success: true,
      data: { created: true, notification: { id: 'n-1', targetUserId: 'deleted-user' } },
    }), {
      status: 200,
      headers: { 'Content-Type': 'application/json' },
    })),
    /没有确认通知已写入指定用户/,
  );
});

test('两种目标同时配置时签名只发送固定用户名，同时校验 ID 并保留服务端首次受理时间', async () => {
  const { privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
  const options = { ...base, targetUsername: 'admin', signingKeyId: 'test',
    signingPrivateKey: privateKey.export({ type: 'pkcs8', format: 'pem' }) };
  const acceptedAt = '2026-10-01T01:02:03.000Z';
  const result = await sendNotification(options, async (_, init) => {
    const payload = JSON.parse(init.body);
    if (payload.targetUserId || payload.targetUsername !== 'admin') {
      return Response.json({ success: false, error: { message: '稳定冒烟通知目标未获授权' } }, { status: 403 });
    }
    assert.equal(init.redirect, 'error');
    assert.ok(init.signal);
    return Response.json({ success: true, data: { created: false, notification: {
      id: 'n-17', targetUserId: base.targetUserId, createdAt: acceptedAt, actionUrl: base.reportUrl, source: 'stable-smoke',
    } } });
  });
  assert.equal(result.created, false);
  assert.equal(result.acceptedAt, acceptedAt);
  assert.equal(JSON.stringify(result).includes('admin'), false);
  await assert.rejects(sendNotification({ ...options, targetUsername: '' }), /固定用户名/);
  await assert.rejects(sendNotification({ ...base, signingKeyId: 'partial' }), /禁止自动切换凭据/);
  assert.equal(buildNotificationPayload({ ...base, targetUsername: 'admin' }).targetUsername, undefined);
  await assert.rejects(sendNotification({ ...base, targetUsername: 'admin', targetUserId: '' }), /用户 ID/);
});

test('仅明确的目标拒绝回报该原因，禁止把原始服务端错误和网络异常写入报告', async () => {
  for (const [status, detail, expected] of [[403, '稳定冒烟通知目标未获授权', /通知目标未获授权/],
    [403, '其他拒绝', /权限/], [503, '上游离线', /503/]]) {
    await assert.rejects(sendNotification(base, async () => Response.json({
      success: false, error: { message: detail + ' secret-value' },
    }, { status })), e => expected.test(e.message) && !e.message.includes('secret-value'));
  }
  await assert.rejects(sendNotification(base, async () => { throw Error('secret-value'); }),
    e => /网络/.test(e.message) && !e.message.includes('secret-value'));
});


test('同一轮的模块、环境与补跑结果变化不产生新通知身份', () => {
  const first = buildNotificationPayload(base);
  const revised = buildNotificationPayload({ ...base, environment: '双环境', module: '全部模块', caseId: 'RUN-SUMMARY', requestId: 'new-trace', recovery: '失败 2 项；未执行 3 项。' });
  assert.equal(first.dedupKey, revised.dedupKey);
  assert.notEqual(first.message, revised.message);
  assert.notEqual(first.dedupKey, buildNotificationPayload({ ...base, runId: 'next-run' }).dedupKey);
  assert.notEqual(first.dedupKey, buildNotificationPayload({ ...base, isTest: true }).dedupKey);
  assert.doesNotMatch(revised.message, /stsmk-|RUN-SUMMARY|new-trace/);
  assert.match(revised.message, /失败 2 项；未执行 3 项/);
  assert.match(revised.message, /未执行不代表业务故障/);
});

test('旧调用方逐项发送136项时也只使用一个整轮身份', () => {
  const payloads = Array.from({length:136}, (_,i) => buildNotificationPayload({ ...base, caseId:`CASE-${i}`, module:`module-${i}`, environment:i % 2 ? '正式环境' : 'CDS 环境' }));
  assert.equal(new Set(payloads.map(p => p.dedupKey)).size, 1);
  assert.ok(payloads.every(p => p.actionUrl === base.reportUrl));
});

for (const verdict of ['fail', 'conditional']) {
  test(`无报告的${verdict}通知保留补跑编号且不冒充报告已归档`, () => {
    const payload = buildNotificationPayload({ ...base, verdict, notificationOnly: true,
      actionLabel: '打开通知中心', reportUrl: 'https://map.example.test/?panel=notifications' });
    assert.match(payload.message, /运行编号：stsmk-123/);
    assert.doesNotMatch(payload.message, /查看报告了解|未执行不代表业务故障/);
    assert.equal(payload.dedupKey, 'stsmk-123:summary');
    assert.equal(payload.actionLabel, '打开通知中心');
  });
}
