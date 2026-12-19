// node scripts/emergence-teacher/worker.mjs <本机配置.json>
// 与开发工作器共用 map、workerKey、codex。identity 是讲师自己的登录文件，output 必须是单独的本机作品目录。
import path from 'node:path';
import {fileURLToPath} from 'node:url';
import {existsSync, appendFileSync} from 'node:fs';
import {readFile, writeFile, mkdir} from 'node:fs/promises';
import {randomUUID} from 'node:crypto';
import {setTimeout as sleep} from 'node:timers/promises';
import {hash} from '../emergence-builder/author.mjs';
import {author, planSpec, planResult} from './author.mjs';

const load = async p => (await readFile(p, 'utf8')).replace(/^\uFEFF/,'').trim();
export const isId = id => typeof id === 'string' && /^(?:[a-f0-9]{32}|[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12})$/i.test(id);
export function validateSource(job) {
  const {source} = job;
  if (typeof source?.html !== 'string' || !source.html || hash(source.html) !== source.hash?.toLowerCase()) throw Error('source-mismatch');
}
export function localMap(map) {
  const api = new URL(map);
  if (api.protocol !== 'http:' || !['localhost','127.0.0.1'].includes(api.hostname) || api.username || api.password)
    throw Error('local-map-required');
  return api;
}
export function client(api, identity, key, channel = 'teaching') {
  if (!['teaching', 'live'].includes(channel)) throw Error('invalid-channel');
  let token = '', actor = '';
  async function login() {
    const response = await fetch(new URL('/api/v1/auth/login', api), {method:'POST', redirect:'error',
      headers:{'Content-Type':'application/json','Idempotency-Key':randomUUID()},
      body:await load(identity), signal:AbortSignal.timeout(15000)});
    const result = await response.json();
    const uid = result?.data?.user?.userId;
    if (!response.ok || !result?.success || !result.data?.accessToken || !uid || (actor && uid !== actor)) throw Error('teacher-login');
    token = result.data.accessToken;
    actor = uid;
    return uid;
  }
  async function post(action, body, retry = true) {
    const response = await fetch(new URL('/api/emergence/' + channel + '/' + action, api), {method:'POST', redirect:'error',
      headers:{'Content-Type':'application/json','Idempotency-Key':randomUUID(),
        'Authorization':'Bearer '+token,'X-Emergence-Worker':key},
      body:JSON.stringify(body), signal:AbortSignal.timeout(action === 'claim' ? 15000 : 60000)});
    if (response.status === 401 && retry) { await login(); return post(action, body, false); }
    if ([403,409].includes(response.status)) throw Error('permission-expired');
    if (!response.ok) throw Error('map-' + action + '-' + response.status);
    const result = await response.json();
    if (!result?.success || !result.data) throw Error('map-' + action + '-invalid');
    if (action === 'progress' && !result.data.accepted) throw Error('permission-expired');
    return result.data;
  }
  return {login, post};
}

export function publicFailure(reason) {
  if (reason === 'source-mismatch') return '交接网页已变化，无法继续。请联系开发者重新选择成品交接。';
  if (reason === 'codex-unavailable') return '讲师智能体未完成创作，请检查工作区登录状态后重试。';
  if (reason.startsWith('capture-')) return '有一步无法在练习页完成，请核对操作要求再试。';
  if (reason.startsWith('media-')) return '教学作品未通过播放或配图检查，请重新生成。';
  return '本次没有收到完整的教学作品，请核对要求后重新生成。';
}

async function execute(job, {teacher, executable, output, audit, post}) {
  const {requestId, step} = job.turns.at(-1);
  if (job.teacherId !== teacher || !isId(job.id) || !isId(requestId) || !['plan','video','tutorial'].includes(step)) throw Error('claim-scope');
  const trace = data => audit({job:job.id, requestId, step, ...data});
  const dir = path.join(output, job.id, requestId);
  const abort = new AbortController();
  let last = '', updating = Promise.resolve();
  const send = message => post('progress', {requestId, phase:'', ...message});
  const progress = () => {
    updating = updating.then(() => {
      if (!abort.signal.aborted) return send({phase:last});
    }).catch(e => {
      trace({event:'progress.lost', reason:e.name});
      if (e.message === 'permission-expired') abort.abort();
    });
  };
  const phase = label => {
    if (last === label || abort.signal.aborted) return;
    last = label;
    trace({event:'phase', label});
    console.log(label);
    progress();
  };
  const timer = setInterval(progress, 11000);
  try {
    validateSource(job);
    trace({event:'claimed', sourceSha256:job.source.hash});
    phase(step === 'plan' ? '正在读取开发成果与核对项，提炼教学方向' : '正在核对托管原文与交接版本');
    await mkdir(path.dirname(dir), {recursive:true});
    await mkdir(dir);
    await writeFile(path.join(dir,'source.html'), job.source.html, {flag:'wx'});
    const ctx = {job, dir, executable, audit:trace, phase, signal:abort.signal};
    let result;
    if (step === 'plan') {
      result = planResult(await author(ctx, planSpec, 'plan'));
    } else {
      const {makeCourse} = await import('./course.mjs');
      result = await makeCourse(ctx);
    }
    clearInterval(timer);
    await updating;
    abort.signal.throwIfAborted();
    await send(result);
    trace({event:'delivered', digest:hash(JSON.stringify(result))});
    console.log('DELIVERED', step, requestId);
  } catch (e) {
    clearInterval(timer);
    await updating;
    const reason = /^[a-z0-9-]{1,80}$/.test(e.message) ? e.message : e.name;
    trace({event:'failed', reason, code:e.code, diagnosticDigest:hash(String(e.message))});
    console.error('FAILED', step, requestId, reason);
    if (!abort.signal.aborted && reason !== 'permission-expired') await send({failure:publicFailure(reason), failureCode:reason});
  }
}

async function run(file) {
  const config = JSON.parse(await load(file));
  const resolve = p => path.resolve(path.dirname(file), p);
  const api = localMap(config.map);
  const key = await load(resolve(config.workerKey));
  const executable = config.codex ?? process.env.CODEX_APP_RUNTIME_CLI_PATH;
  if (key.length < 32 || !executable || !path.isAbsolute(executable) || !existsSync(executable)) throw Error('workspace-settings');
  const output = resolve(config.output);
  await mkdir(output, {recursive:true});
  const stop = path.join(output,'STOP');
  const initial = existsSync(stop) ? await load(stop) : '';
  const audit = entry => appendFileSync(path.join(output,'history.ndjson'), JSON.stringify({at:new Date().toISOString(), ...entry}) + '\n');
  const {login, post} = client(api, resolve(config.identity), key);
  const teacher = await login();
  console.log('READY');
  while (!existsSync(stop) || initial === await load(stop)) {
    try {
      const {job} = await post('claim', {});
      if (job) await execute(job, {teacher, executable, output, audit, post});
      else await sleep(1750);
    } catch (e) {
      console.error('QUEUE', /^[a-z0-9-]{1,80}$/.test(e.message) ? e.message : e.name);
      await sleep(5000);
    }
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  run(path.resolve(process.argv[2])).catch(e => {
    console.error('START', /^[a-z0-9-]{1,80}$/.test(e.message) ? e.message : e.name);
    process.exitCode = 1;
  });
}
