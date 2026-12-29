import { once } from 'node:events';
import { mkdir, mkdtemp, rm, symlink, unlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import express from 'express';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createNoticesRouter } from '../../src/routes/notices.js';
import { NoticeLedgerService } from '../../src/services/notice-ledger.js';
import { canInspectHealing } from '../../src/routes/healing.js';
import { createPerceptionRouter, perceptionGuard, readPerception } from '../../src/routes/perception.js';
import { isPerceptionSnapshot, type PerceptionSnapshot } from '../../src/shared/perception.js';

const now = Date.now();
const snapshot: PerceptionSnapshot = {
  schema: 1,
  revision: 'f'.repeat(40),
  branch: 'prd-agent-feat-reading',
  startedAt: now - 200,
  asOf: now,
  versionAt: now,
  fault: null,
  ticket: null,
  incident: null,
  ready: { at: now, ok: true },
  sweep: null,
  focus: null,
  logs: {
    at: now,
    minutes: 360,
    polls: 1,
    lastAt: now - 320,
    status: 404,
    ms: 8,
    requests: 0,
    exceptions: 0,
    literary: 0,
    errors: 0,
  },
  serial: 1,
  events: [{ id: 1, kind: 'poll', at: now - 320, value: 404, extra: 8 }],
};

describe('感知只读摘要', () => {
  let directory: string;
  let file: string;
  beforeEach(async () => {
    directory = await mkdtemp(path.join(tmpdir(), 'cds-perception-'));
    await mkdir(path.join(directory, 'perception'));
    file = path.join(directory, 'perception/live.json');
  });
  afterEach(async () => {
    await rm(directory, { recursive: true, force: true });
  });

  type SweepChanges = Partial<NonNullable<PerceptionSnapshot['sweep']>>;

  function guardFixture({ preview = true, sent = true, recipient = 'on-call' } = {}) {
    let time = now,
      changes = 0,
      destination = recipient;
    const outgoing: string[] = [];
    const make = () =>
      perceptionGuard({
        directory,
        target: snapshot.branch + '@' + snapshot.revision,
        preview,
        now: () => time,
        outbound: () => ({
          baseUrl: 'https://map.example.com',
          token: 'test',
          source: 'system-alert',
          targetUserId: destination,
        }),
        forward: async (entry, config) => {
          outgoing.push(entry.title + '@' + config.targetUserId);
          return { ok: sent };
        },
        notify: () => {
          changes++;
        },
      });
    let guard = make();
    const turn = async (
      mode: 'fresh' | 'fault' | 'source' | 'timeout' | 'gap' | 'catalog' | 'other' | 'unknown' | 'proven',
      step = 5000,
      sweep: SweepChanges = {},
      faultAt?: number,
    ) => {
      time += step;
      const alert = mode === 'catalog';
      const feed = {
        ...snapshot,
        asOf: time,
        branch: mode === 'other' ? 'prd-agent-wrong' : snapshot.branch,
        fault:
          mode === 'fault'
            ? { code: 'queue', at: time }
            : mode === 'source' || mode === 'timeout'
              ? { code: mode, at: faultAt ?? time }
              : null,
        logs: { ...snapshot.logs, at: time },
        sweep: {
          at: time,
          total: 2,
          available: mode === 'unknown' || alert ? 1 : 2,
          unavailable: alert ? 1 : 0,
          defaultAvailable: true,
          failures: alert ? 1 : 0,
          probeEligible: 0,
          declared: 21600,
          entries: 6,
          selectors: 4,
          ...sweep,
        },
        incident: alert
          ? {
              firstAt: now,
              detectedAt: now,
              lastBadAt: time,
              alertedAt: now,
              strikes: 2,
              firstGoodAt: null,
              closedAt: null,
            }
          : null,
      };
      const closedAt = now + 60_000;
      const read =
        mode === 'proven'
          ? {
              ...feed,
              incident: {
                firstAt: now,
                detectedAt: now,
                lastBadAt: now + 10_000,
                alertedAt: now + 10_000,
                strikes: 2,
                firstGoodAt: closedAt - 15_000,
                closedAt,
              },
              ticket: {
                id: 'a'.repeat(64),
                state: 'diagnosed',
                attempts: 1,
                readings: 3,
                queuedAt: now + 12_000,
                startedAt: now + 15_000,
                appliedAt: now + 16_000,
                firstProbeAt: now + 16_000,
                verifiedAt: closedAt,
              },
              focus: {
                total: 2,
                available: 2,
                unavailable: 0,
                failures: 0,
                defaultAvailable: true,
                probeEligible: 0,
                at: closedAt,
                recovery: {
                  phase: 'confirmed',
                  observedAt: now + 15_000,
                  startedAt: now + 20_000,
                  completedAt: now + 30_000,
                  markers: 1,
                },
              },
            }
          : feed;
      if (mode !== 'gap') await writeFile(file, JSON.stringify(read));
      await guard.monitor.runCycle();
      await guard.monitor.flush();
    };
    return {
      get inbox() {
        return guard.ledger.list();
      },
      get updates() {
        return changes;
      },
      get outgoing() {
        return outgoing;
      },
      retarget: (who: string) => {
        destination = who;
      },
      turn,
      close: () => guard.monitor.stop(),
      restart: async () => {
        await guard.monitor.stop();
        guard = make();
      },
    };
  }

  it.each(['source', 'timeout'] as const)(
    '复查短时 %s 只标记证据不足，同一份失败重复读取不触发中断和复联',
    async (mode) => {
      const g = guardFixture({ preview: false });
      try {
        await g.turn('catalog');
        await g.turn('catalog');
        await vi.waitFor(() => expect(g.updates).toBe(1));
        await g.turn(mode);
        await g.turn('gap');
        await g.restart();
        await g.turn('gap');
        await g.turn('catalog', 2492);
        for (let i = 0; i < 11; i++) await g.turn('catalog', 60_000);
        expect(g.outgoing).toEqual(['文学对话模型存在不可用项@on-call']);
        expect(g.inbox).toHaveLength(1);
      } finally {
        await g.close();
      }
    },
  );

  it('上游持续失败超过三十秒，即便日志心跳仍在更新也告警，短暂失败会重置恢复计时', async () => {
    const g = guardFixture({ preview: false });
    try {
      await g.turn('fresh');
      await g.turn('source');
      const first = now + 10_000;
      await g.turn('source', 29_999, {}, first);
      await g.turn('source', 1, {}, first);
      expect(g.inbox).toHaveLength(0);
      await g.turn('source', 5000, {}, first);
      await vi.waitFor(() => expect(g.updates).toBe(1));
      for (let i = 0; i < 9; i++) await g.turn('fresh', 60_000);
      await g.turn('source');
      await g.turn('gap');
      for (let i = 0; i < 10; i++) await g.turn('fresh', 60_000);
      expect(g.inbox).toHaveLength(1);
      await g.turn('fresh', 60_000);
      await vi.waitFor(() => expect(g.updates).toBe(2));
      expect(g.outgoing).toEqual(['感知采集中断@on-call', '感知采集已恢复@on-call']);
    } finally {
      await g.close();
    }
  });

  it('关掉页面也能发现停采，重启不中断去重，目录风险不随采集续接消除', async () => {
    const g = guardFixture();
    try {
      await g.turn('fresh');
      await g.turn('catalog');
      expect(g.inbox).toHaveLength(0);
      await g.turn('catalog');
      await vi.waitFor(() => expect(g.updates).toBe(1));
      await g.turn('gap', 30001);
      await g.turn('gap');
      await vi.waitFor(() => expect(g.updates).toBe(2));
      await g.restart();
      for (const mode of ['gap', 'fault', 'other', 'gap', 'catalog'] as const) await g.turn(mode);
      expect(g.inbox.map((n) => n.title)).toEqual(['感知采集中断', '文学对话模型存在不可用项']);
      for (let i = 0; i < 11; i++) await g.turn('catalog', 60000);
      await vi.waitFor(() => expect(g.updates).toBe(3));
      expect(g.inbox.map((n) => n.title)).toEqual(['感知采集已恢复', '感知采集中断', '文学对话模型存在不可用项']);
      expect(g.outgoing).toEqual([]);
      expect(g.inbox.every((n) => n.outbound?.status === 'skipped' && n.occurrences === 1)).toBe(true);
    } finally {
      await g.close();
    }
  });

  it.each([
    ['收件人相同', true, 'on-call', 'on-call', 2],
    ['原告警未送达', false, 'on-call', 'on-call', 1],
    ['故障期间换人', true, 'on-call', 'backup', 1],
    ['没有明确收件人', true, '', 'on-call', 0],
  ] as const)('定向外发按同一故障的实际回执配对 %s', async (_name, sent, recipient, next, wanted) => {
    const g = guardFixture({ preview: false, sent, recipient });
    try {
      await g.turn('fault');
      await g.turn('fault');
      await g.turn('fault');
      await vi.waitFor(() => expect(g.updates).toBe(1));
      expect(g.inbox[0].outbound?.status).toBe(recipient ? (sent ? 'sent' : 'failed') : 'skipped');
      g.retarget(next);
      for (let i = 0; i < 10; i++) await g.turn('fresh', 60000);
      expect(g.inbox).toHaveLength(1);
      await g.turn('fresh', 60000);
      await vi.waitFor(() => expect(g.inbox.length).toBe(2));
      expect(g.outgoing).toEqual(['感知采集中断@on-call', '感知采集已恢复@on-call'].slice(0, wanted));
    } finally {
      await g.close();
    }
  });

  it('重启后只读到健康目录不能发复联，原模型交付并稳定十分钟只通知一次', async () => {
    const g = guardFixture({ preview: false });
    try {
      await g.turn('catalog');
      await g.turn('catalog');
      await vi.waitFor(() => expect(g.updates).toBe(1));
      await g.restart();
      for (let i = 0; i < 12; i++) await g.turn('fresh', 60_000);
      expect(g.inbox).toHaveLength(1);
      for (let i = 0; i < 10; i++) await g.turn('proven', 60_000);
      expect(g.inbox).toHaveLength(1);
      for (let i = 0; i < 3; i++) await g.turn('proven', 60_000);
      await vi.waitFor(() => expect(g.updates).toBe(2));
      expect(g.outgoing).toEqual(['文学对话模型存在不可用项@on-call', '文学对话模型目录已恢复@on-call']);
      expect(g.inbox[0].body).toContain('原模型已完成生成和保存');
    } finally {
      await g.close();
    }
  });

  it('原模型交付后只用文学对话盘查计时，其他场景的故障不阻断复联', async () => {
    const g = guardFixture({ preview: false });
    try {
      await g.turn('catalog');
      await g.turn('catalog');
      await vi.waitFor(() => expect(g.updates).toBe(1));
      // 专项复查在结案时冻结，之后只有全量盘查更新。文学目录缺项或默认模型不可用仍须重新计时。
      const otherFailures = { failures: 2 };
      const tick = (changes: SweepChanges = {}) => g.turn('proven', 60_000, { ...otherFailures, ...changes });
      for (let i = 0; i < 9; i++) await tick();
      await tick({ available: 1 });
      for (let i = 0; i < 9; i++) await tick();
      await tick({ available: 1, unavailable: 1, defaultAvailable: false, failures: 3 });
      for (let i = 0; i < 10; i++) await tick();
      expect(g.inbox).toHaveLength(1);
      await tick();
      await vi.waitFor(() => expect(g.updates).toBe(2));
      await tick();
      expect(g.outgoing).toEqual(['文学对话模型存在不可用项@on-call', '文学对话模型目录已恢复@on-call']);
    } finally {
      await g.close();
    }
  });

  it('初始无文件有启动宽限，错误绑定与证据缺失不会假恢复', async () => {
    const g = guardFixture();
    try {
      await g.turn('gap');
      await g.turn('gap');
      expect(g.inbox).toHaveLength(0);
      await g.turn('other', 30000);
      await g.turn('other');
      await vi.waitFor(() => expect(g.updates).toBe(1));
      expect(g.inbox[0].title).toBe('感知采集中断');
      await g.turn('other');
      await g.turn('catalog');
      await g.turn('catalog');
      for (let i = 0; i < 12; i++) await g.turn('unknown', 60000);
      expect(g.inbox.filter((n) => n.title === '文学对话模型目录已恢复')).toHaveLength(0);
    } finally {
      await g.close();
    }
  });

  it('未启动、刚写入、断流和时钟异常返回不同结果，读取时不修改源时间', async () => {
    expect(await readPerception(directory, now)).toEqual({ status: 'idle' });
    await writeFile(file, JSON.stringify(snapshot));
    expect(await readPerception(directory, now - 8_001)).toEqual({ status: 'unavailable' });
    expect(await readPerception(directory, now + 30_000)).toEqual({ status: 'live', ageMs: 30_000, data: snapshot });
    expect(await readPerception(directory, now + 30_001)).toEqual({ status: 'stale', ageMs: 30_001, data: snapshot });
  });

  it('拒绝截断、超大文件、符号链接和白名单之外的字段', async () => {
    for (const value of [
      '{',
      JSON.stringify(snapshot) + ' '.repeat(32 * 1024),
      JSON.stringify({ ...snapshot, message: 'raw message' }),
      JSON.stringify({ ...snapshot, logs: { ...snapshot.logs, text: 'raw message' } }),
    ]) {
      await writeFile(file, value);
      expect(await readPerception(directory)).toEqual({ status: 'unavailable' });
    }
    await unlink(file);
    const other = path.join(directory, 'other.json');
    await writeFile(other, JSON.stringify(snapshot));
    await symlink(other, file);
    expect(await readPerception(directory)).toEqual({ status: 'unavailable' });
  });

  it('无效来源、异常代码、回执、任意事件文本都不能穿过契约', () => {
    expect(isPerceptionSnapshot(snapshot)).toBe(true);
    for (const changes of [
      { branch: 'prd-agent-main' },
      { revision: 'f'.repeat(8) },
      { next: { kind: 'execute', at: now } },
      { events: [{ ...snapshot.events[0], body: 'arbitrary' }] },
      { events: [{ ...snapshot.events[0], kind: 'send' }] },
      { fault: { code: 'user-supplied error', at: now } },
      { ticket: { id: 'a'.repeat(64), state: 'diagnosed' } },
      { logs: { ...snapshot.logs, status: 900 } },
      { logs: { ...snapshot.logs, errors: 1 } },
      {
        focus: {
          at: now,
          total: 2,
          available: 2,
          unavailable: 1,
          probeEligible: 1,
          defaultAvailable: true,
          failures: 1,
        },
      },
      { events: [{ ...snapshot.events[0], at: Number.MAX_SAFE_INTEGER }] },
    ])
      expect(isPerceptionSnapshot({ ...snapshot, ...changes })).toBe(false);
  });

  it('只允许已认证的系统管理员，不接受路径参数、项目令牌、代理授权或匿名预览', async () => {
    const app = express();
    let stamp: Record<string, unknown> = {};
    app.use((req, _res, next) => {
      Object.assign(req, stamp);
      next();
    });
    app.use('/api', createPerceptionRouter(directory, true));
    const privateNotices = new NoticeLedgerService({ storePath: '' });
    privateNotices.upsert({
      id: 'sensitive',
      source: 'uptime',
      level: 'warning',
      title: '感知采集中断',
      body: 'private',
    });
    app.use(
      '/api',
      createNoticesRouter({
        ledger: new NoticeLedgerService({ storePath: '' }),
        privateLedger: (req) => (canInspectHealing(req) ? privateNotices : undefined),
        getOutboundStatus: () => ({ configured: false }),
      }),
    );
    app.use('/disabled', createPerceptionRouter(directory, false));
    const server = app.listen(0, '127.0.0.1');
    await once(server, 'listening');
    const address = server.address();
    if (!address || typeof address === 'string') throw new Error('test listener');
    const api = 'http://127.0.0.1:' + address.port;
    const owner = { cdsUser: { id: 'owner', isSystemOwner: true }, cdsSession: {} };
    try {
      await writeFile(file, JSON.stringify(snapshot));
      for (const context of [
        {},
        { cdsUser: owner.cdsUser },
        { cdsUser: { id: 'member' }, cdsSession: {} },
        { ...owner, cdsUser: { ...owner.cdsUser, status: 'disabled' } },
        { ...owner, cdsProjectKey: {} },
        { ...owner, cdsAccess: {} },
        { ...owner, cdsMemberDevice: {} },
      ]) {
        stamp = context;
        const deny = await fetch(api + '/api/perception/live', { headers: { 'x-user': 'owner' } });
        expect(deny.status).toBe(403);
        expect(await deny.json()).toEqual({ status: 'restricted' });
        expect((await (await fetch(api + '/api/notices')).json()).notices).toEqual([]);
        expect((await fetch(api + '/api/notices/sensitive/dismiss', { method: 'POST' })).status).toBe(404);
        await fetch(api + '/api/notices/read-all', { method: 'POST' });
        expect(privateNotices.list()[0].readAt).toBeUndefined();
      }
      stamp = owner;
      const inbox = await fetch(api + '/api/notices');
      expect(inbox.headers.get('cache-control')).toContain('no-store');
      expect((await inbox.json()).notices[0].title).toBe('感知采集中断');
      await fetch(api + '/api/notices/read-all', { method: 'POST' });
      expect(privateNotices.list()[0].readAt).toBeDefined();
      expect((await fetch(api + '/api/notices/sensitive/dismiss', { method: 'POST' })).status).toBe(200);
      expect(privateNotices.list()).toEqual([]);
      expect((await fetch(api + '/disabled/perception/live')).status).toBe(403);
      const allowed = await fetch(api + '/api/perception/live?src=another&file=other.json');
      expect(allowed.status).toBe(200);
      expect(allowed.headers.get('cache-control')).toBe('private, no-store');
      expect((await allowed.json()).data).toEqual(snapshot);
      expect((await fetch(api + '/api/perception/live', { method: 'POST' })).status).toBe(404);
    } finally {
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });
});
