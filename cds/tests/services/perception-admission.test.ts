import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { projectStartQueue } from '../../src/services/start-queue-projection.js';
import { perceptionProjection } from '../../src/services/perception-projection.js';
import type { StartQueue } from '../../src/shared/perception-duty.js';
import { budget, chapters, confirmation, duration, first, frame, last, moment, serving, stamp, trace, wave }
  from '../../web/src/pages/status/healing/startup';
import { summary } from '../../web/src/pages/status/healing/StartupActions';

const now = trace.timeout;
const queue: StartQueue = {
  state: 'confirmed', at: now, starts: 5, slots: 3, unknown: 0, operations: 1, available: 0, required: 1536,
  requested: 512, headroom: 1024, reserved: 0, first: now - 10000, since: now - 30000,
  roles: ['api', 'llmgw', 'llmgw-serve', 'admin', 'design-opendesign'],
  history: [[now - 10000, 0, 5], [now, 0, 5]],
  action: { stage: 'verified', at: now, sha: trace.sha, total: 6, running: 6, passes: 2 },
};

describe('启动队列只投影受授权的观测', () => {
  it('首次确认只作历史记录，不能代替当前复核或改写最早超时点', () => {
    const initial = { first: now - 28000, confirmedAt: now - 22000, clearAt: now - 15000 };
    const returned: StartQueue = {
      ...queue, state: 'observed', first: now, waitingSince: now - 25000,
      history: [[now - 28000, 0, 5], [now - 22000, 0, 5], [now - 15000, 3020, 0], [now, 0, 5]],
    };
    const earlier = { ...initial, ref: 'private' };
    const view = projectStartQueue({ ...returned, initial: earlier }, now);
    expect(view.initial).toEqual(initial);
    expect(view.state).toBe('observed');
    expect(view.confirmedAt).toBeUndefined();
    expect(view.deadlineAt).toBe(now - 25000 + 1200000);
    for (const patch of [{ first: now - 32000 }, { confirmedAt: now - 24000 },
      { clearAt: now - 17000 }, { clearAt: now }, { clearAt: NaN }]) {
      const invalid = projectStartQueue({ ...returned, initial: { ...initial, ...patch } }, now);
      expect(invalid.initial).toBeUndefined();
      expect(invalid.state).toBe('observed');
    }
  });

  it('允许按入队时间切换同一采样中的部署，拒绝混入其它时刻、回执、标识或重复时间', () => {
    const two = { ...queue, operations: 2, roles: queue.roles.slice(0, 4) };
    const other = { ...two, roles: ['admin' as const], since: now - 16000, waitingSince: now - 12000,
      privateRef: 'private', others: [queue] };
    const output = projectStartQueue({ ...two, others: [other] }, now);
    expect(output.others?.[0]?.deadlineAt).toBe(now - 12000 + 1200000);
    expect(output.others?.[0]?.action).toBeUndefined();
    expect(output.others?.[0]?.others).toBeUndefined();
    expect(JSON.stringify(output)).not.toContain('private');
    const badHistory: StartQueue['history'] = [[now - 10001, 0, 5], [now, 0, 5]];
    for (const wrong of [{ ...other, since: queue.since }, { ...other, history: badHistory }, two,
      { ...other, roles: ['admin' as const, 'llmgw' as const] }, { ...other, available: -1 }]) {
      expect(projectStartQueue({ ...two, others: [wrong] }, now)).toEqual(two);
    }
  });

  it('只保留白名单字段，过期、矛盾或伪造的采集不能变成正常', () => {
    const untrusted = { ...queue, privateId: 'hidden', action: { ...queue.action!, raw: 'hidden' } };
    expect(projectStartQueue(untrusted, now)).toEqual(queue);
    expect(projectStartQueue(queue, now + 45001)).toMatchObject({ state: 'gap', history: [], starts: 0 });
    for (const patch of [{ state: 'clear' }, { required: 0 }, { available: null }, { first: now },
      { history: [[now, 0, 5]] }, { history: [[now - 10000, 0, 5], [now, 0, 0]] }, { roles: ['unrelated'] }]) {
      expect(() => projectStartQueue({ ...queue, ...patch } as StartQueue, now)).toThrow();
    }
    const malformed = { ...queue, action: { ...queue.action!, running: 4 } };
    expect(projectStartQueue(malformed, now).action).toEqual({ stage: 'unknown' });
    expect(projectStartQueue(queue, now + 86400001).action).toBeUndefined();
  });

  it('显示等待中请求的超时点，不能把已获准的首个请求或外部传入的期限当作当前期限', () => {
    const later = { ...queue, waitingSince: now - 8000, deadlineAt: now + 100 };
    expect(projectStartQueue(later, now).deadlineAt).toBe(now - 8000 + 1200000);
    for (const waitingSince of [now + 1, queue.since! - 1, NaN]) {
      expect(() => projectStartQueue({ ...later, waitingSince }, now)).toThrow();
    }
  });

  it('仅在确认受阻且账目一致时显示失败单预留，不改变启动门槛', () => {
    const blocked = { ...queue, required: 2048, reserved: 512, failedReservedMB: 512 };
    const raw = { ...blocked, reservations: [{ owner: 'hidden', key: 'hidden' }] };
    expect(projectStartQueue(raw, now)).toEqual(blocked);
    for (const patch of [{ failedReservedMB: 0 }, { failedReservedMB: 513 }, { failedReservedMB: -1 },
      { failedReservedMB: 0.1 }, { failedReservedMB: NaN }, { unknown: 1 },
      { state: 'observed' as const, first: now }]) {
      const projected = projectStartQueue({ ...raw, ...patch }, now);
      expect(projected).not.toHaveProperty('failedReservedMB');
      expect(projected.required).toBe(2048);
    }
    expect(projectStartQueue(raw, now + 45001)).not.toHaveProperty('failedReservedMB');
  });

  it('独立核对原单回执，外部传入的超时点、无效回执不能覆盖当前的排队预警', () => {
    const recent = { since: now - 1202500, first: now - 1201749, confirmedAt: now - 1191528,
      last: now - 7361, ended: now - 108, outcome: 'memory' as const, waitingSince: now - 1202500,
      firstErrorAt: now - 2173 };
    const untrusted = { ...recent, branchId: 'hidden', deadlineAt: 0 };
    const projected = projectStartQueue({ ...queue, recent: untrusted }, now).recent!;
    expect(projected).toEqual({ ...recent, deadlineAt: now - 2500 });
    expect(projected.firstErrorAt! - projected.deadlineAt!).toBe(327);
    expect(projected.ended - projected.confirmedAt).toBe(1191420);
    for (const patch of [{ ended: now + 1 }, { confirmedAt: recent.first + 1 }, { last: now - 600001 },
      { last: now - 50 }, { first: recent.since - 1 }]) {
      expect(projectStartQueue({ ...queue, recent: { ...untrusted, ...patch } }, now)).toEqual(queue);
    }
    for (const firstErrorAt of [recent.ended + 1, recent.last - 1]) {
      const view = projectStartQueue({ ...queue, recent: { ...untrusted, firstErrorAt } }, now);
      expect(view.recent).not.toHaveProperty('firstErrorAt');
    }
    const terminal = projectStartQueue({ ...queue, recent: { ...untrusted, outcome: 'running' } }, now);
    expect(terminal.recent).not.toHaveProperty('deadlineAt');
    expect(terminal.recent).not.toHaveProperty('firstErrorAt');
    const image = { ...untrusted, outcome: 'failed' as const, reason: 'artifact' as const };
    const failure = projectStartQueue({ ...queue, recent: image }, now);
    expect(failure.recent?.reason).toBe('artifact');
    expect(failure.recent).not.toHaveProperty('deadlineAt');
    expect(projectStartQueue({ ...queue, recent: { ...image, outcome: 'running' } }, now).recent)
      .not.toHaveProperty('reason');
  });

  it('空队列可以处于复核中，不能把该次读数写成部署成功', () => {
    const clear: StartQueue = { state: 'clear', rechecking: true, at: now, history: [[now, 1700, 0]],
      available: 1700, starts: 0, operations: 0, slots: 3, roles: [], unknown: 0 };
    expect(projectStartQueue(clear, now)).toEqual(clear);
    expect(() => projectStartQueue({ ...clear, rechecking: 1 as unknown as boolean }, now)).toThrow();
    expect(projectStartQueue(clear, now + 46000)).not.toHaveProperty('rechecking');
  });

  it('仅显示近期调度决策的分类数量。过期或矛盾的回收记录不影响正在等待的请求', () => {
    const cooling = { at: now - 50000, idleSeconds: 86400, outcome: 'no-candidate' as const, eligible: 0,
      busy: 4, protected: 5, recent: 10, unknown: 10, unobserved: 0 };
    const raw = { ...cooling, raw: 'secret', name: 'branch' };
    expect(projectStartQueue({ ...queue, cooling: raw }, now).cooling).toEqual(cooling);
    for (const patch of [{ eligible: 2 }, { at: now - 90001 }, { at: now + 1 }, { busy: -1 }]) {
      expect(projectStartQueue({ ...queue, cooling: { ...raw, ...patch } }, now)).toEqual(queue);
    }
    expect(projectStartQueue({ ...queue, cooling }, now + 40001)).toEqual(queue);
    const cooled = { ...cooling, outcome: 'cooled' as const, eligible: 1 };
    expect(projectStartQueue({ ...queue, cooling: cooled }, now).state).toBe('confirmed');
  });

  it('等长队列仍能区分服务交接，不暴露分支、操作或其它字段', () => {
    const waiting = [{ at: now - 10000, roles: ['llmgw-web' as const], need: 1536 }, { at: now, roles: queue.roles, need: 1536 }];
    const projected = projectStartQueue({ ...queue, waiting: waiting.map(row => ({ ...row, branch: 'secret' })) }, now);
    expect(projected.waiting).toEqual(waiting);
    for (const patch of [waiting.slice(1), waiting.slice().reverse(), [waiting[0], waiting[0]],
      [waiting[0], { ...waiting[1], roles: ['private'] }], [{ ...waiting[0], need: 0 }, waiting[1]]]) {
      expect(() => projectStartQueue({ ...queue, waiting: patch } as StartQueue, now)).toThrow();
    }
  });

  it('队列和预告同时受 MAP 与 CDS 权限约束，损坏队列不影响其他事件', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'start-queue-'));
    const targets = ['prd-agent', 'cds-self-monitor'].map(projectId =>
      ({ id: projectId, projectId, environment: 'production', overviewIncluded: true }));
    const entry = { id: '123456789abc', key: 'preview.map.start-memory', state: 'warn', title: '受阻',
      projectId: targets[1].projectId, environment: 'production', targetIds: [], evidence: '等待', action: '复查',
      facts: [], openedAt: now, observedAt: now, taken: false, work: null };
    const other = { ...entry, id: '987654321abc', key: 'disk' };
    const publish = (admission: unknown) => writeFile(join(dir, 'perception.json'), JSON.stringify({
      version: 1, generatedAt: now, expiresAt: now + 180000, admission, cases: [entry, other],
    }));
    try {
      await publish(queue);
      const visible = (await perceptionProjection(null, targets, dir, now)).perception!;
      expect(visible.admission).toEqual(queue);
      expect(visible.cases).toHaveLength(2);
      for (const id of ['prd-agent', 'cds-self-monitor']) {
        const scoped = (await perceptionProjection(id, targets, dir, now)).perception!;
        const partial = (await perceptionProjection(null, targets.filter(t => t.id === id), dir, now)).perception!;
        for (const data of [scoped, partial]) {
          expect(data.admission).toBeUndefined();
          expect(data.cases.some(c => c.id === entry.id)).toBe(false);
        }
      }
      await publish({ ...queue, roles: ['raw-profile'] });
      const invalid = (await perceptionProjection(null, targets, dir, now)).perception!;
      expect(invalid.admission?.state).toBe('gap');
      expect(invalid.cases.some(c => c.id === other.id)).toBe(true);
    } finally { await rm(dir, { recursive: true, force: true }); }
  });
});

describe('按原始北京时间回放 MAP 部署', () => {
  const cue = (at: number) => summary(frame(at));
  it('从调度提示到首份证据、独立复核和超时，时间线不能知道未来', () => {
    expect(trace.timeout - first).toBe(732472);
    expect(trace.timeout - confirmation).toBe(701270);
    expect([first, confirmation, trace.timeout].map(stamp)).toEqual(['13:35:19', '13:35:51', '13:47:32']);
    expect(frame(first - 1).liveBudget).toBeUndefined();
    expect([budget, wave]).toEqual([1536, 2560]);
    expect(frame(first).samples).toHaveLength(1);
    expect(cue(confirmation - 1).name).toBe('首次发现');
    expect(cue(confirmation).number).toBe('5 → 1');
    expect(frame(trace.timeout - 1).expired).toBe(false);
    expect(cue(trace.timeout).number).toBe('12 分 12 秒');
    expect(trace.samples.map(row => row[2])).toEqual(Array(7).fill(0));
    expect(trace.services.filter(s => s.role !== 'llmgw-web')).toHaveLength(5);
    for (const [offset] of chapters) {
      const at = moment(offset);
      expect(frame(at).events.every(e => e.at <= at)).toBe(true);
    }
  });

  it('拒绝不算受理，运行清单和外部验证按实际回执逐步点亮', () => {
    expect(cue(trace.declined).number).toBe('0');
    expect(frame(trace.declined).checks).toHaveLength(0);
    expect(frame(trace.dispatched).checks).toHaveLength(3);
    expect(frame(trace.accepted - 1).active).toBe(false);
    expect(frame(trace.accepted).active).toBe(true);
    expect(trace.ended - trace.accepted).toBe(35325);
    expect(frame(trace.ended).done).toBe(6);
    expect(frame(serving - 1).verified).toBe(1);
    expect(frame(serving).external).toHaveLength(0);
    expect(cue(trace.denied).number).toBe('HTTP 403');
    expect(cue(last - 1).name).toBe('公网复测');
    expect(cue(moment(duration)).number).toBe('9 / 9');
    expect(frame(moment(0)).done).toBe(0);
    expect(frame(moment(0)).external).toHaveLength(0);
  });
});

describe('独立进程在线采到的另一单部署与原单复算分开', () => {
  it('区分入队、首次采样、独立复核以及预警落账的时钟', async () => {
    const { job, queueChapters, queueTime, queueDuration, decision, snapshot } =
      await import('../../web/src/pages/status/healing/followup');
    const { since, samples, warned, ended, closed } = job;
    expect(samples).toHaveLength(45);
    expect(samples[1].at - since).toBe(836);
    expect(samples[2].at - since).toBe(11112);
    expect(warned - since).toBe(11158);
    expect(decision(snapshot(warned - 1))[3]).toBe('0.84');
    expect(decision(snapshot(warned))[3]).toBe('11.16');
    expect(snapshot(warned).events.some(e => e.at === warned)).toBe(true);
    for (const [offset] of queueChapters) {
      const at = queueTime(offset);
      expect(snapshot(at).events.every(e => e.at <= at)).toBe(true);
      expect(snapshot(at).points.every(e => e.at <= at)).toBe(true);
    }
    expect(queueTime(queueDuration)).toBe(ended);
    expect(ended - since).toBe(445794);
    expect(closed).toBeLessThan(ended);
  });

  it('排队数量相同也展示不同的服务，缺测保持未知，清队不能确认部署已完成', async () => {
    const { job, decision, snapshot } = await import('../../web/src/pages/status/healing/followup');
    const { samples, closed, ended } = job;
    const active = samples.filter(r => r.roles.length > 0);
    expect(active).toHaveLength(40);
    expect(active.at(-2)?.roles).toEqual(['admin', 'design-opendesign']);
    expect(active.at(-1)?.roles).toEqual(['design-opendesign', 'llmgw-web']);
    expect(samples.find(r => r.others)?.roles).toHaveLength(5);
    expect(snapshot(samples.at(-3)!.at).current.free).toBeNull();
    expect(decision(snapshot(samples.at(-3)!.at))[3]).toBe('0 / 2');
    expect(decision(snapshot(closed - 1))[3]).toBe('1 / 2');
    expect(decision(snapshot(closed))[3]).toBe('2 / 2');
    expect(decision(snapshot(ended - 1))[0]).not.toBe('ok');
    expect(decision(snapshot(ended))[0]).toBe('ok');
    expect(snapshot(ended).done).toHaveLength(6);
  });
});
