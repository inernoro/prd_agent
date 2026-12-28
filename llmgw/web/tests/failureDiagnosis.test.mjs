import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { diagnoseFailure } from '../src/lib/failureDiagnosis.ts';

describe('diagnoseFailure plain-Chinese failure triage', () => {
  it('classifies gateway-auth lease invalid 403 as normal protection', () => {
    const res = diagnoseFailure({ provider: 'gateway-auth', statusCode: 403, error: 'TASK_EXECUTION_LEASE_INVALID' });
    assert.equal(res.code, 'lease_cancelled');
    assert.equal(res.ownerLabel, '正常保护');
    assert.equal(res.ownerTone, 'neutral');
    assert.equal(res.actionTo, undefined);
  });

  it('classifies upstream 404 model missing as config issue with logical-models CTA', () => {
    const res = diagnoseFailure({ provider: 'openai', statusCode: 404, error: 'The model gpt-4.1-preview does not exist' });
    assert.equal(res.code, 'model_not_found');
    assert.equal(res.shortLabel, '模型已下线');
    assert.equal(res.ownerLabel, '我方配置');
    assert.equal(res.actionTo, '/logical-models');
  });

  it('classifies upstream 429 rate limit with fallback', () => {
    const res = diagnoseFailure({ provider: 'openai', statusCode: 429, error: 'Rate limit reached', isFallback: true });
    assert.equal(res.code, 'upstream_rate_limit');
    assert.match(res.shortLabel, /已切备用/);
    assert.equal(res.ownerLabel, '上游限流');
  });

  it('classifies 400 context length exceeded as input issue', () => {
    const res = diagnoseFailure({ provider: 'openai', statusCode: 400, error: 'maximum context length is 128000 tokens' });
    assert.equal(res.code, 'context_too_long');
    assert.equal(res.ownerLabel, '输入太长');
    assert.equal(res.ownerTone, 'warn');
  });

  it('classifies 401 invalid api key with platforms CTA', () => {
    const res = diagnoseFailure({ provider: 'volc', statusCode: 401, error: 'Incorrect API key provided' });
    assert.equal(res.code, 'invalid_api_key');
    assert.equal(res.actionTo, '/platforms');
  });

  it('does not misclassify ordinary parameter errors containing max_tokens, rpm, or 502 digits', () => {
    const paramErr = diagnoseFailure({
      provider: 'openai',
      statusCode: 400,
      error: "Unsupported parameter: 'max_tokens' is not supported; see trace 50219 for custom_rpm",
    });
    assert.equal(paramErr.code, 'bad_request_400');
  });
});
