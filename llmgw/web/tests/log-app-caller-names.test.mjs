import assert from 'node:assert/strict';
import test from 'node:test';
import { upstreamModelName, appDisplayName, describeGatewayAuthDetail, gatewayRejection } from '../src/lib/logsHelpers.ts';

test('型号取上游原始标识，不能用业务路由填补缺失数据', () => {
  const entry = { logicalModelPublicId: 'map-emergence-openai-gpt-6.3-astra', provider: 'OpenAI', model: 'gpt-6.3-astra' };
  assert.equal(upstreamModelName(entry), 'gpt-6.3-astra');
  assert.equal(upstreamModelName({ ...entry, model: 'provider/name-v2' }), 'provider/name-v2');
  assert.equal(upstreamModelName({ ...entry, routerTrace: { actualModel: 'actual-version' } }), 'actual-version');
  assert.equal(upstreamModelName({ ...entry, model: '  ' }), '');
  assert.equal(upstreamModelName({ ...entry, model: null }), '');
  assert.equal(upstreamModelName({ ...entry, provider: 'gateway-auth' }), '');
});

test('图片任务与按月发布的模型保留上游原始标识，业务别名不能填补缺失的型号', () => {
  const image = { logicalModelPublicId: 'image-quality', provider: 'OpenAI', model: 'gpt-image-2.5-sunburst-2026-09-08' };
  assert.equal(upstreamModelName(image), image.model);
  assert.equal(upstreamModelName({ ...image, model: null, routerTrace: { actualModel: '  ' } }), '');
  assert.equal(upstreamModelName({ ...image, model: 'deepseek-ai/DeepSeek-V4-Flash' }), 'deepseek-ai/DeepSeek-V4-Flash');
});

test('网关准入拦截（403/404）在详情抽屉提供中文可读诊断说明，不影响 429 列表标签契约', () => {
  const leaseMsg = describeGatewayAuthDetail({
    provider: 'gateway-auth',
    statusCode: 403,
    error: 'TASK_EXECUTION_LEASE_INVALID',
  });
  assert.ok(leaseMsg && leaseMsg.includes('45 秒执行租约') && leaseMsg.includes('0 计费'));

  const route404Msg = describeGatewayAuthDetail({
    provider: 'gateway-auth',
    statusCode: 404,
    error: 'APP_CALLER_NOT_FOUND',
  });
  assert.ok(route404Msg && route404Msg.includes('调用方'));
  assert.equal(describeGatewayAuthDetail({ provider: 'OpenAI', statusCode: 403, error: 'TASK_EXECUTION_LEASE_INVALID' }), null);
});

test('App labels use a known name or the original caller code', () => {
  const appCallerCode = 'example.summary::chat';
  assert.equal(appDisplayName({ appCallerCode, appCallerCodeDisplayName: '网页托管-向我提问', appCallerTitle: '请求标题' }), '网页托管-向我提问');
  assert.equal(appDisplayName({ appCallerCode, appCallerCodeDisplayName: appCallerCode.toUpperCase(), appCallerTitle: '请求标题' }), '请求标题');
  assert.equal(appDisplayName({ appCallerCode, appCallerTitle: appCallerCode }), appCallerCode);
  assert.equal(appDisplayName({}), '未知调用方');
});

test('仅网关频率拦截显示已限流，预算、上游及其他错误不套用', () => {
  const item = { provider: 'gateway-auth', statusCode: 429, error: 'APP_CALLER_RATE_LIMITED' };
  for (const error of ['APP_CALLER_RATE_LIMITED', 'TENANT_RATE_LIMITED', 'GATEWAY_SAFETY_LIMITED', 'AUTOMATIC_CONSUMPTION_LIMITED']) {
    assert.equal(gatewayRejection({ ...item, error })?.label, '已限流');
  }
  assert.equal(gatewayRejection({ ...item, error: 'GATEWAY_RUNTIME_TASK_BUDGET_EXCEEDED' }), null);
  assert.equal(gatewayRejection({ ...item, error: 'TASK_PERMIT_EXHAUSTED' })?.label, '任务受限');
  assert.equal(gatewayRejection({ ...item, error: 'GATEWAY_REQUEST_REJECTED' })?.label, '429');
  assert.equal(gatewayRejection({ ...item, error: 'GATEWAY_KEY_RATE_LIMITED' })?.label, '密钥限流');
  assert.equal(gatewayRejection({ ...item, provider: 'upstream' }), null);
  assert.equal(gatewayRejection({ ...item, statusCode: 404 }), null);
});
