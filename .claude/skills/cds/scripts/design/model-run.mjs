#!/usr/bin/env node
// 拿真实模型跑稿件里由模型写出来的内容，用断言判，写 checks/model/<编号>.json，门禁 G-14 核对它。
// 演示数据是设计方自己写的，永远合适；提示词好不好，只有接上真实模型、换几种材料才看得出来。
//
//   node model-run.mjs --dir <稿件目录> [--only 编号,编号] [--again]      提示词、材料和断言没改、上次通过的，不再花钱重跑（--again 重来）
//
// 模型：DESIGN_MODEL_URL（OpenAI 兼容接口的地址，到 /v1 为止）、DESIGN_MODEL_KEY、DESIGN_MODEL（模型名）。用和产品同一个模型。
// 没有凭据，或模型没有答复：如实记缺（missing）和原因，不算通过。这样的稿件能发布来看，不能开始实施。
//
// design.json 的 modelOutputs 列出这些内容：[{ "id": "directions", "title": "三个方向" }]，没有就写 { "none": "为什么没有" }。
// 每一条对应 model/<编号>.json：
//   {
//     "title": "三个方向",
//     "system": "提示词", "user": "材料：{{材料}}\n要求：{{要求}}",     可以写成字符串数组，一行一条
//     "json": true,                                                        输出要是 JSON
//     "cases": [{ "name": "三篇真实材料", "kind": "normal", "vars": { "材料": "…", "要求": "…" } }],   kind 要有 normal、short、long 三种，每种跑两次
//     "checks": [                                                          走查时能说出来的要求都写成断言
//       { "name": "给谁看不写做它的人", "path": "directions[*].audience", "op": "notMatch", "value": "产品经理|研发|运营" },
//       { "name": "放开了想不照抄要求", "path": "idea.task", "op": "notCopy", "value": "要求", "most": 8 } ]
//   }
// op：match、notMatch（正则）、minLength、maxLength（字数）、minCount、maxCount（条数）、oneOf（数组）、notCopy（和哪个变量连续相同的字不超过 most 个）。
// 退出码：0 通过或如实记缺；1 有断言没通过；2 配置问题。
import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { designContentDigest, designModel } from '../../cli/design-publication-rules.mjs';

const argv = process.argv.slice(2), opt = name => { const i = argv.indexOf(`--${name}`); return i >= 0 ? argv[i + 1] : undefined; };
const dir = path.resolve(opt('dir') ?? '.'), only = opt('only')?.split(',');
const design = JSON.parse(readFileSync(path.join(dir, 'design.json'), 'utf8')), rows = Array.isArray(design.modelOutputs) ? design.modelOutputs : [];
const url = process.env.DESIGN_MODEL_URL?.replace(/\/+$/, ''), key = process.env.DESIGN_MODEL_KEY, model = process.env.DESIGN_MODEL;
const lines = value => Array.isArray(value) ? value.join('\n') : String(value ?? '');

/** directions[*].title 这样的路径取出全部值 */
const pick = (value, at) => (at ? at.replace(/\[\*\]/g, '.*').split('.').filter(Boolean) : []).reduce((list, key) => list.flatMap(item => key === '*' ? Array.isArray(item) ? item : [] : item?.[key] === undefined ? [] : [item[key]]), [value]);
/** 两段话里最长的一截相同的字，不看标点和空白 */
function shared(a, b) {
  const [x, y] = [a, b].map(text => String(text ?? '').replace(/[\s\p{P}\p{S}]/gu, '')); let best = 0, row = [];
  for (let i = 0; i < x.length; i++) { const next = []; for (let j = 0; j < y.length; j++) { next[j] = x[i] === y[j] ? (row[j - 1] ?? 0) + 1 : 0; if (next[j] > best) best = next[j]; } row = next; }
  return best;
}
const ops = {
  match: (v, want) => new RegExp(want, 'u').test(String(v)), notMatch: (v, want) => !new RegExp(want, 'u').test(String(v)),
  minLength: (v, want) => [...String(v)].length >= want, maxLength: (v, want) => [...String(v)].length <= want,
  minCount: (v, want) => Array.isArray(v) && v.length >= want, maxCount: (v, want) => Array.isArray(v) && v.length <= want,
  oneOf: (v, want) => want.includes(v), notCopy: (v, want, check, vars) => shared(v, vars[want]) <= (check.most ?? 8),
};

async function ask(spec, vars, operationId) {
  const fill = text => lines(text).replace(/\{\{(.+?)\}\}/g, (all, name) => vars[name.trim()] ?? all), at = Date.now();
  const messages = [...(spec.system ? [{ role: 'system', content: fill(spec.system) }] : []), { role: 'user', content: fill(spec.user) }];
  const response = await fetch(`${url}/chat/completions`, { method: 'POST', signal: AbortSignal.timeout(180_000), headers: { 'Content-Type': 'application/json', 'Idempotency-Key': operationId, Authorization: `Bearer ${key}` },
    body: JSON.stringify({ model, messages, ...(spec.json ? { response_format: { type: 'json_object' } } : {}), ...(spec.temperature === undefined ? {} : { temperature: spec.temperature }) }) });
  if (!response.ok) {
    const code = (await response.json().catch(() => null))?.error?.code;
    const reason = typeof code === 'string' && /^[A-Z][A-Z0-9_]{1,63}$/.test(code) ? ` (${code})` : '';
    const error = new Error(`HTTP ${response.status}${reason}`);
    error.retryable = response.status >= 500 || [408, 429].includes(response.status);
    throw error;
  }
  const body = await response.json(), text = body.choices?.[0]?.message?.content;
  if (typeof text !== 'string' || !text.trim()) throw new Error('模型没有给出内容');
  return { text: text.replace(/^```(?:json)?\s*|\s*```$/g, ''), model: body.model ?? model, requestId: response.headers.get('x-request-id') ?? body.id, ms: Date.now() - at };
}

let bad = 0;
for (const row of rows) {
  if (only && !only.includes(row.id)) continue;
  const file = path.join(dir, 'model', `${row.id}.json`), proofFile = path.join(dir, 'checks', 'model', `${row.id}.json`);
  if (!existsSync(file)) { console.error(`缺少 model/${row.id}.json（写法见本脚本开头）`); process.exit(2); }
  const bytes = readFileSync(file), spec = JSON.parse(bytes.toString('utf8')), digest = designContentDigest(bytes);
  const problems = [...designModel.kinds.filter(kind => !spec.cases?.some(item => item.kind === kind)).map(kind => `cases 里没有 ${kind} 的材料`),
    ...(spec.checks?.length ? [] : ['checks 一条断言都没有']), ...(spec.checks ?? []).filter(check => !ops[check.op] || !check.name).map(check => `断言写法不对：${JSON.stringify(check)}`)];
  if (problems.length) { console.error(`model/${row.id}.json：${problems.join('；')}`); process.exit(2); }
  let old; try { old = JSON.parse(readFileSync(proofFile, 'utf8')); } catch { /* 第一次跑 */ }
  if (!argv.includes('--again') && old?.spec === digest && old.status === 'passed') { console.log(JSON.stringify({ model: row.id, status: 'passed', kept: true })); continue; }

  const proof = { policy: designModel.policy, id: row.id, spec: digest, status: 'missing', checkedAt: new Date().toISOString() };
  if (!url || !key || !model) proof.reason = `出稿时没有模型凭据（${['DESIGN_MODEL_URL', 'DESIGN_MODEL_KEY', 'DESIGN_MODEL'].filter(name => !process.env[name]).join('、')}）`;
  else {
    // 同一材料的两次独立采样分别记账。传输重试复用原标识，不再发起一笔新任务。
    const jobs = spec.cases.flatMap(item => Array.from({ length: designModel.runs }, (_, n) => ({ item, n: n + 1, operationId: randomUUID() })));
    const outputs = [], failed = [];
    let problem;
    try {
      await Promise.all(Array.from({ length: 4 }, async () => {
        for (let job = jobs.shift(); job && !problem; job = jobs.shift()) {
          const { item, operationId } = job, where = `${item.name} 第 ${job.n} 次`;
          const send = () => ask(spec, item.vars, operationId);
          let answer;
          try {
            answer = await send().catch(error => {
              if (error.retryable === false) throw error;
              return send();
            });
          } catch (error) {
            problem ??= error;
            return;
          }
          let value = answer.text; if (spec.json) { try { value = JSON.parse(answer.text); } catch { failed.push({ case: where, check: '输出不是 JSON', got: answer.text.slice(0, 120) }); } }
          if (!spec.json || typeof value === 'object') for (const check of spec.checks) {
            const values = pick(value, check.path), wrong = values.find(v => !ops[check.op](v, check.value, check, item.vars));
            if (!values.length) failed.push({ case: where, check: check.name, got: `没有 ${check.path}` });
            else if (wrong !== undefined) failed.push({ case: where, check: check.name, got: (typeof wrong === 'string' ? wrong : JSON.stringify(wrong)).slice(0, 160) });
          }
          outputs.push({ case: item.name, kind: item.kind, run: job.n, ...answer }); proof.model = answer.model;
        }
      }));
      if (problem) throw problem;
      Object.assign(proof, { status: failed.length ? 'failed' : 'passed', checks: spec.checks.length, failed, outputs: outputs.sort((a, b) => a.case.localeCompare(b.case) || a.run - b.run) });
    } catch (error) { proof.reason = `模型没有答复：${String(error.message).slice(0, 120)}`; }
  }
  mkdirSync(path.dirname(proofFile), { recursive: true }); writeFileSync(proofFile, JSON.stringify(proof, null, 1) + '\n');
  for (const item of proof.failed ?? []) console.error(`  - ${row.title}：${item.case}，${item.check}：「${item.got}」`);
  if (proof.reason) console.error(`  - ${row.title}：${proof.reason}。记为缺项，补上之前不能开始实施`);
  console.log(JSON.stringify({ model: row.id, status: proof.status, runs: proof.outputs?.length ?? 0, failed: proof.failed?.length ?? 0 }));
  if (proof.status === 'failed') bad = 1;
}
process.exitCode = bad;
