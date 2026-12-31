import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import express from 'express';
import { createUptimeRouter } from '../../src/routes/uptime.js';
import { perceptionProjection } from '../../src/services/perception-projection.js';
import { journeySteps } from '../../src/shared/perception-duty.js';

const now = Date.now();
const id = 'deaddeadbeef';
const target = { id:'t', status:'up', measured:true, overviewIncluded:true, projectId:'prd-agent', environment:'production' };
const owner = { cdsSession:{}, cdsUser:{ id:'person', isSystemOwner:true } };
const body = { id, operation:'verify', observedAt:now };
function fixture() {
  const lanes = ['literary.creation','literary.draft','literary.probe','literary.probe-draft'].map((signal, i) => ({
    signal, origin:i < 2 ? 'business' : 'probe', flow:i%2 ? 'draft':'creation', tasks:1, complete:0, pending:0,
    stages:(i%2 ? [journeySteps[0], ...journeySteps.slice(4)] : journeySteps).map(stage => ({stage,ok:1,fail:0,unknown:0})),
    events:[{task:1, at:now, stage:'request', outcome:'ok', reason:'ok', taskKey:'private-key'}],
    last:i ? null : { id, opened:now, closed:null, taken:false, owner:'private-account',
      deliveries:[{kind:'alert', role:'primary', status:'accepted', acceptedAt:now, receivedAt:null, target:'private-target'}] },
  }));
  return { version:1, generatedAt:now, expiresAt:now+180000, canRespond:true, literary:{feed:'ok', at:now, lanes, windowMs:900000},
    cases:[{ id, projectId:target.projectId, environment:'production', title:'核验异常', evidence:'版本落后', action:'复测', state:'warn',
      taken:false, work:null, openedAt:now, observedAt:now, targetIds:[], facts:[] }] };
}

let dir: string, path: string;
const write = (doc: unknown) => writeFileSync(join(dir, 'perception.json'), JSON.stringify(doc));
describe('感知接手与任务范围', () => {
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'perception-'));
    path = join(dir,'control');
    vi.stubEnv('CDS_PERCEPTION_VIEW_DIR', dir);
    vi.stubEnv('CDS_PERCEPTION_SOCKET', path);
    write(fixture());
  });
  afterEach(() => { vi.unstubAllEnvs(); rmSync(dir,{ recursive:true, force:true }); });
  it('只透出 MAP 正式订阅的白名单字段，摘要无权开启接手', async () => {
    const result = await perceptionProjection('prd-agent', [target]);
    expect(result.perception?.literary?.lanes).toHaveLength(4);
    expect(result.perception?.canRespond).toBeUndefined();
    expect(JSON.stringify(result)).not.toContain('private-');
    expect((await perceptionProjection('other', [target])).perception?.literary).toBeUndefined();
    expect((await perceptionProjection(null, [{...target,overviewIncluded:false}])).perception?.literary).toBeUndefined();
    expect((await perceptionProjection(null, [target],dir,now+50000)).perception?.literary?.feed).toBe('stale');
  });
  it('明细须显式请求，过滤额外字段，未授权项目没有明细', async () => {
    const doc = fixture();
    const activity = {
      tasks: [{ task: 1, signal: 'literary.creation', complete: false, samples: [[now, 'request', 'ok', 'ok']], raw: 'private-body' }],
      runs: [{ issue: 'timeout', opened: now - 50, last: now, retry: now - 30, attempts: 2, first: now - 20, closed: now, key: 'private-feed' }],
    };
    write({ ...doc, literary: { ...doc.literary, activity } });
    expect((await perceptionProjection(null, [target])).perception?.literary?.activity).toBeUndefined();
    const visible = await perceptionProjection('prd-agent', [target], dir, now, true);
    expect(visible.perception?.literary?.activity?.tasks[0].samples).toEqual([[now, 'request', 'ok', 'ok']]);
    expect(visible.perception?.literary?.activity?.runs[0].closed).toBe(now);
    expect(JSON.stringify(visible)).not.toContain('private-');
    expect((await perceptionProjection('elsewhere', [target], dir, now, true)).perception?.literary).toBeUndefined();
    const linked = { ...activity.tasks[0], incident: id, samples: [[now, 'stream', 'fail', 'interrupted']] };
    write({ ...doc, literary: { ...doc.literary, activity: { ...activity, tasks: [linked] } } });
    expect((await perceptionProjection(null, [target], dir, now, true)).perception?.literary?.activity?.tasks[0].incident).toBe(id);
    const invalid = [
      { ...activity, tasks: [{ ...activity.tasks[0], complete: true }] },
      { ...activity, tasks: [{ ...activity.tasks[0], incident: id }] }, // an unrelated success is not a trigger
      { ...activity, tasks: [{ ...activity.tasks[0], samples: [[now,'stream','fail','interrupted']], incident: 'f00df00df00d' }] },
      { ...activity, tasks: [{ ...activity.tasks[0], gapAt: now }] },
      { ...activity, tasks: [{ ...activity.tasks[0], samples: [[now, 'request', 'ok', 'secret']] }] },
      { ...activity, tasks: [activity.tasks[0], activity.tasks[0]] },
      { ...activity, runs: [{ ...activity.runs[0], first: null }] },
      { ...activity, runs: [{ ...activity.runs[0], first: now }] },
      { ...activity, runs: [{ ...activity.runs[0], issue: 'unknown' }] },
    ];
    for (const bad of invalid) {
      write({ ...doc, literary: { ...doc.literary, activity: bad } });
      const prior = await perceptionProjection(null, [target], dir, now, true);
      expect(prior.perception?.literary?.activity).toBeUndefined();
      expect(prior.perception?.cases).toHaveLength(1);
      expect(prior.perceptionIssue).toContain('明细');
    }
  });
  it('接手与复测是独立证据，无回执不能投影接手时间', async () => {
    const doc = fixture();
    const last = doc.literary.lanes[0].last!;
    Object.assign(last, { opened: now - 100, taken: true, takenAt: now - 80, firstConfirmedAt: now - 60, confirmedAt: now - 20, closed: now });
    write(doc);
    const read = async () => (await perceptionProjection(null, [target], dir, now)).perception?.literary?.lanes[0].last;
    expect(await read()).toMatchObject({ taken: true, takenAt: now - 80, firstConfirmedAt: now - 60, confirmedAt: now - 20 });
    last.taken = false;
    write(doc);
    expect(await read()).toBeUndefined();
  });
  it('仅在采集异常时投影已知原因，不转发身份、端点或错误原文', async () => {
    const doc = fixture();
    for (const [feed, issue, expected] of [
      ['invalid', 'access', 'access'], ['invalid', 'endpoint', 'endpoint'], ['partial', 'loss', 'loss'],
      ['invalid', 'audit', 'audit'], ['ok', 'audit', undefined],
      ['ok', 'access', undefined], ['invalid', 'private-http-error', undefined], ['partial', 'access', undefined],
    ] as const) {
      write({ ...doc, literary: { ...doc.literary, feed, issue, origin: 'private-endpoint',
        attemptId: 'private-attempt', evidence: { responseSha256: 'private-response' } } });
      const result = (await perceptionProjection(null, [target])).perception?.literary;
      expect(result?.feed).toBe(feed);
      expect(result?.issue).toBe(expected);
      expect(JSON.stringify(result)).not.toContain('private-');
    }
  });
  it('异常日志只影响关系图，不隐藏其他事件', async () => {
    const doc = fixture();
    doc.literary.lanes[1].events[0].reason = 'invalid';
    write(doc);
    const result = await perceptionProjection(null, [target]);
    expect(result.perception?.literary).toBeUndefined();
    expect(result.perception?.cases).toHaveLength(1);
    expect(result.perceptionIssue).toContain('校验失败');
  });
  it('验证真实会话、来源和证据，私有接口仅收到不可逆的值班代号', async () => {
    const calls: object[] = [];
    const socket = createServer(s => s.once('data', buf => {
      calls.push(JSON.parse(buf.toString()));
      s.end(calls.length === 1 ? 'recorded\n' : 'conflict\n');
    }));
    await new Promise<void>(ok => socket.listen(path, ok));
    chmodSync(path, 0o600);
    let auth:object = owner;
    const app = express();
    app.use(express.json());
    app.use((req,_res,next) => { Object.assign(req,auth); next(); });
    app.use('/api',createUptimeRouter({monitor:{ getSummary:()=>({targets:[target]}) } as never,
      store:{ getMonitorSubscriptions:()=>({ t:{subscribed:true} }) } as never}));
    const server = app.listen(0,'127.0.0.1');
    try {
      await new Promise(ok => server.once('listening',ok));
      const url = 'http://127.0.0.1:'+(server.address() as {port:number}).port+'/api/uptime/perception';
      const post = (data:object = body, site='same-origin') => fetch(url+'/respond',{method:'POST',
        headers:{'content-type':'application/json','sec-fetch-site':site}, body:JSON.stringify(data)}).then(r => r.status);
      expect((await (await fetch(url)).json() as any).perception.canRespond).toBe(true);
      for (const a of [{}, {cdsUser:owner.cdsUser}, {...owner,cdsProjectKey:{projectId:'prd-agent'}},
        {...owner,cdsAccess:{access:{projects:'all'}}}, {...owner,cdsUser:{...owner.cdsUser,isSystemOwner:false}}]) {
        auth = a;
        expect(await post()).toBe(403);
      }
      auth=owner;
      expect(await post({...body,actor:'test'})).toBe(400);
      expect(await post({...body,operation:'close'})).toBe(400);
      expect(await post({...body,observedAt:now-1})).toBe(409);
      expect(await post(body,'cross-site')).toBe(403);
      expect(calls).toHaveLength(0);
      expect(await post()).toBe(200);
      expect(calls[0]).toEqual({case:id,operation:'verify',observedAt:now,actor:expect.stringMatching(/^cds\.[0-9a-f]{32}$/)});
      expect(await post()).toBe(409);
      chmodSync(path,0o660);
      expect(await post()).toBe(403);
    } finally {
      server.closeAllConnections(); server.close(); socket.close();
    }
  });
});
