import { once } from 'node:events';
import { mkdir, mkdtemp, rm, symlink, unlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import express from 'express';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createPerceptionRouter, readPerception } from '../../src/routes/perception.js';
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
      { focus: { at: now, total: 2, available: 2, unavailable: 1, probeEligible: 1, defaultAvailable: true, failures: 1 } },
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
      }
      stamp = owner;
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
