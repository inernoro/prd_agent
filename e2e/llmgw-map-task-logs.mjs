// Run after dotnet build llmgw/console-api. Uses a disposable MongoDB on
// loopback and a fresh console process. Never seed a configured tenant.
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { createInterface } from 'node:readline';
import { setTimeout as delay } from 'node:timers/promises';

function docker(...args) {
  return execFileSync('docker', args, { encoding: 'utf8' }).trim();
}

const container = docker('run', '--rm', '-d', '-p', '127.0.0.1::27017', 'mongo:8.0');
let api;
try {
  const uri = 'mongodb://' + docker('port', container, '27017/tcp');
  const password = randomBytes(24).toString('hex');
  api = spawn('dotnet', ['llmgw/console-api/bin/Debug/net8.0/prd-llmgw.dll', '--urls', 'http://127.0.0.1:0'], {
    env: {
      PATH: process.env.PATH, HOME: process.env.HOME, DOTNET_ROOT: process.env.DOTNET_ROOT,
      ASPNETCORE_ENVIRONMENT: 'Development', MongoDB__ConnectionString: uri,
      LlmGateway__MongoConnectionString: uri, LLMGW_ADMIN_PASSWORD: password,
    },
    timeout: 90_000,
  });
  api.stderr.resume();
  const lines = createInterface({ input: api.stdout });
  let base;
  for await (const line of lines) {
    base = line.match(/Now listening on: (http:\/\/127\.0\.0\.1:\d+)/)?.[1];
    if (base) break;
  }
  assert.ok(base, 'Local console failed to start');
  const login = await fetch(base + '/gw/auth/login', {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ username: 'admin', password }),
  }).then(response => response.json());
  assert.ok(login.success, login.error?.code);
  const read = async query => {
    const response = await fetch(base + '/gw/logs?view=logical&' + query, {
      headers: { Authorization: 'Bearer ' + login.data.token },
    });
    assert.equal(response.status, 200);
    const result = await response.json();
    assert.ok(result.success, result.error?.code);
    return result.data;
  };
  assert.equal((await read('groupTasks=true')).total, 0);
  docker('exec', container, 'mongosh', '--quiet', '--eval', `
    const start = Date.now() - 120000;
    const rows = Array.from({ length: 65 }, (_, i) => {
      const t = start + (i < 12 ? (i % 5) * 1000 : -60000 + i * 500);
      return {
        _id: 'entry' + i, TenantId: i === 6 ? 'private' : 'tenant_map_internal',
        UserId: i === 5 ? 'other' : 'user', SourceSystem: i === 8 || i === 9 ? 'api' : 'map',
        RunId: i >= 12 ? 'long' : i >= 10 ? ' ' : 'quick', SessionId: 'shared',
        RequestId: 'request-' + i, AppCallerCode: 'creation.' + i,
        Operation: i === 7 ? 'status' : 'invoke', Status: i === 2 ? 'failed' : 'succeeded',
        StartedAt: new Date(t), EndedAt: new Date(t + 2000), DurationMs: 2000,
        InputTokens: 500, OutputTokens: 1000, EstimatedCostUsd: NumberDecimal('0.099'),
        EstimatedCost: i === 2 ? null : NumberDecimal('0.004'), EstimatedCostCurrency: 'USD',
        ProviderReportedCost: i === 0 ? NumberDecimal('0.007') : null, ProviderCostCurrency: 'USD',
        CostStatus: i === 2 ? 'stale_currency' : 'priced'
      };
    });
    const gateway = db.getSiblingDB('llm_gateway');
    gateway.llmrequestlogs.insertMany(rows);
    gateway.llmgw_app_callers.insertMany([0, 5].map(i => ({
      _id: 'caller' + i, AppCallerCode: 'creation.' + i, RequestType: 'chat',
      TenantId: 'tenant_map_internal', Title: '快速创作 ' + i,
    })));
  `);
  assert.equal((await read('')).total, 63);
  const page = await read('groupTasks=true');
  assert.equal(page.total, 7);
  const task = page.items.find(x => x.id === 'entry0').taskSummary;
  assert.equal(task.count, 5);
  assert.equal(task.failed, 1);
  assert.equal(task.tokens, 7500);
  assert.equal(task.missingCost, 1);
  assert.equal(task.costUsd, 0.019);
  assert.deepEqual(task.costs, [{ currency: 'USD', amount: 0.019, providerCount: 1, estimatedCount: 3 }]);
  for (const i of [0, 5]) {
    const row = page.items.find(item => item.id === 'entry' + i);
    assert.equal(row.appCallerCodeDisplayName, '快速创作 ' + i);
  }
  assert.equal(task.elapsedMs, 6000);
  assert.equal((await read('taskAnchor=entry6')).total, 0);
  assert.equal((await read('taskAnchor=entry8')).total, 0);
  assert.equal((await read('taskAnchor=entry0')).total, 5);
  assert.equal((await read('taskAnchor=entry12&page=2&pageSize=50')).items.length, 3);
  assert.equal((await read('groupTasks=true&pageSize=1&page=7')).items[0].taskSummary.count, 53);
  assert.equal((await read('groupTasks=true&status=failed')).total, 1);
  console.log('MAP task grouping, scope, pagination and totals passed');
} finally {
  if (api?.exitCode === null) {
    api.kill();
    await Promise.race([new Promise(resolve => api.once('exit', resolve)), delay(2000)]);
  }
  docker('stop', container);
}
