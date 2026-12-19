/**
 * 真实模型检查自己的检查：涌现工作台走查时才发现的几种写法要报，没凭据不能算通过，通过过的不重复花钱。
 * 跑法：node --test .claude/skills/cds/scripts/design/model-run.test.mjs
 */
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { inspectDesignModel } from '../../cli/design-publication-rules.mjs';

const tool = fileURLToPath(new URL('model-run.mjs', import.meta.url)), rule = '每次更新套餐都用对应套餐实测一遍，通过了才发布';
const good = { idea: { audience: '正在比较两种套餐的顾客', task: '一个带样稿的试用页，顾客能拉同事一起改' } };
const spec = { title: '设想', system: ['只写一个设想', '输出 JSON'], user: '材料：{{材料}}\n要求：{{要求}}', json: true,
  cases: [['平常', 'normal'], ['很短', 'short'], ['很长', 'long']].map(([name, kind]) => ({ name, kind, vars: { 材料: name, 要求: rule } })),
  checks: [{ name: '给谁看不写做它的人', path: 'idea.audience', op: 'notMatch', value: '产品经理|研发' }, { name: '做什么不混进试用步骤', path: 'idea.task', op: 'notMatch', value: '实测|验证' },
    { name: '放开了想不照抄要求', path: 'idea.task', op: 'notCopy', value: '要求', most: 6 }] };

async function installFixture(dir) {
  const { appendFileSync, readFileSync } = await import('node:fs');
  const { randomUUID } = await import('node:crypto');
  const { join } = await import('node:path');
  const trace = join(dir, 'sent.jsonl');
  const answer = readFileSync(join(dir, 'answer.json'), 'utf8');
  globalThis.fetch = async (url, init) => {
    const request = new Request(url, init);
    const first = !readFileSync(trace, 'utf8');
    appendFileSync(trace, JSON.stringify({ key: request.headers.get('idempotency-key'), body: init.body }) + '\n');
    if (first) return new Response(null, { status: 503 });
    if (process.env.DENY) return Response.json({ error: { code: 'TASK_INTENT_REQUIRED', message: 'private' } }, { status: 400 });
    return Response.json({ model: 'fixture-model', choices: [{ message: { content: answer } }] }, { headers: { 'x-request-id': randomUUID() } });
  };
}

test('真实模型的几种坏答案都报得出来；没有凭据记缺；通过后不重跑；改了提示词要重跑', async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'model-'));
  const fixture = path.join(dir, 'sample.mjs'), trace = path.join(dir, 'sent.jsonl');
  const env = { PATH: process.env.PATH, SystemRoot: process.env.SystemRoot, DESIGN_MODEL_URL: 'https://fixture.invalid/v1', DESIGN_MODEL_KEY: 'fixture', DESIGN_MODEL: 'fixture-model' };
  // 只在测试子进程内拦截 fetch，所有轮次共用一份发送记录，便于核对缓存和重试。
  const run = (more = env, ...args) => new Promise((done, reject) => {
    const child = spawn(process.execPath, ['--import', pathToFileURL(fixture).href, tool, '--dir', dir, ...args], { env: more });
    let log = '';
    child.stderr.on('data', part => { log += part; });
    child.on('error', reject);
    child.on('close', code => done({ code, log }));
  });
  const sent = () => readFileSync(trace, 'utf8').trim().split('\n').filter(Boolean).map(line => JSON.parse(line));
  const write = (name, value) => { mkdirSync(path.dirname(path.join(dir, name)), { recursive: true }); writeFileSync(path.join(dir, name), JSON.stringify(value)); };
  const manifest = { modelOutputs: [{ id: 'idea', title: '设想' }] };
  const judge = () => inspectDesignModel(manifest, new Map(['model/idea.json', 'checks/model/idea.json'].map(name => [name, readFileSync(path.join(dir, name))])));
  try {
    writeFileSync(trace, '');
    writeFileSync(fixture, 'await (' + installFixture.toString() + ')(' + JSON.stringify(dir) + ');');
    write('answer.json', good);
    write('design.json', manifest); write('model/idea.json', spec);
    const none = await run({ PATH: process.env.PATH, SystemRoot: process.env.SystemRoot });
    assert.equal(sent().length, 0);
    assert.equal(none.code, 0); assert.match(none.log, /没有模型凭据/); assert.deepEqual(judge(), { issues: [], gaps: ['设想'] });

    assert.equal((await run()).code, 0); assert.equal(sent().length, 7); assert.deepEqual(judge(), { issues: [], gaps: [] });
    const operations = new Map();
    for (const { key, body } of sent()) operations.set(key, [...(operations.get(key) ?? []), body]);
    const seen = JSON.parse(sent()[0].body);
    assert.equal(operations.size, 6);
    for (const key of operations.keys()) assert.ok(key);
    const retries = [...operations.values()].filter(group => group.length > 1);
    assert.equal(retries.length, 1);
    assert.equal(retries[0][0], retries[0][1]);
    assert.equal(seen.messages[0].content, '只写一个设想\n输出 JSON'); assert.match(seen.messages[1].content, /要求：每次更新/);
    assert.equal((await run()).code, 0); assert.equal(sent().length, 7);

    const denied = await run({ ...env, DENY: '1' }, '--again');
    assert.match(denied.log, /HTTP 400 .*TASK_INTENT_REQUIRED/);
    assert.doesNotMatch(denied.log, /private/);
    assert.deepEqual(judge().gaps, ['设想']);
    const refused = sent().slice(7);
    assert.ok(refused.length > 0 && refused.length <= 4);
    assert.equal(new Set(refused.map(row => row.key)).size, refused.length);

    for (const [wrong, check] of [[{ audience: '产品经理' }, '给谁看不写做它的人'], [{ task: '做一页，上线前实测' }, '做什么不混进试用步骤'], [{ task: '更新套餐都用对应套餐看过再上' }, '放开了想不照抄要求'], [{ task: undefined }, '没有 idea.task']]) {
      write('answer.json', { idea: { ...good.idea, ...wrong } }); const bad = await run(env, '--again');
      assert.equal(bad.code, 1); assert.match(bad.log, new RegExp(check)); assert.equal(judge().issues.length, 1);
    }
    write('answer.json', good); await run(env, '--again'); write('model/idea.json', { ...spec, system: '换了提示词' });
    assert.match(judge().issues[0], /改过/);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
