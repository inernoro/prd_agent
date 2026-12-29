import { afterEach, describe, expect, it, vi } from 'vitest';
import os from 'node:os';
import path from 'node:path';
import fs from 'node:fs';
import { backupCoverageGaps, INFRA_BACKUP_HEALTH_FILE, INFRA_BACKUP_INTERVAL_MS, planInfraBackups } from '../../src/services/infra-backup-schedule.js';
import { previousAutomaticCopies, scheduleInfraBackups, verifyBackupResume, startupInspector } from '../../src/services/infra-backup-resume.js';
import { PlatformTaskRegistry } from '../../src/services/platform-tasks.js';
import { buildBackupPanel } from '../../src/services/backup-panel.js';

const MIN = 60_000, period = INFRA_BACKUP_INTERVAL_MS, startupDelay = 10 * MIN;
const start = Date.parse('2026-12-29T02:50:25.000Z');
const at = (mins: number) => new Date(start + mins * MIN).toISOString();
const dirList: string[] = [];
afterEach(() => {
  vi.useRealTimers();
  for (const dir of dirList.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});
function sample() {
  const candidates = [
    { id: 'mongo', projectId: 'a', containerName: 'mongoA', dockerImage: 'mongo:8' },
    { id: 'mongo', projectId: 'b', containerName: 'mongoB', dockerImage: 'mongo:8' },
    { id: 'cds-state-mongo', projectId: '__system__', containerName: 'state', dockerImage: 'mongo:8' },
    { id: 'mq', projectId: 'a', containerName: 'rabbit', dockerImage: 'rabbitmq:3' },
    { id: 'minio', projectId: 'a', containerName: 'minio', dockerImage: 'minio/minio:latest' },
  ];
  const old = planInfraBackups(candidates, { now: new Date(start) });
  const plan = planInfraBackups(candidates, { now: new Date(at(60)) });
  const options = { now: start + 60 * MIN, startupDelay, prefix: 'active', stateDatabase: 'db1' };
  const health = {
    completedAt: at(38), localVerifiedAt: at(38), remoteVerifiedAt: at(38), coverageComplete: false,
    failedTargets: [] as { id: string }[], offsiteOnlyTargets: [] as { id: string }[],
    coverageGaps: [...backupCoverageGaps(plan).map(g => ({ ...g })), { id: 'mq', projectId: 'a', reason: 'definitions only', blocksHealthy: true }],
    objects: old.targets.map(({ id, projectId, fileName }, i) => ({
      id, projectId, fileName, bytes: (i + 1) * 1000, remoteObjectKey: 'active/' + fileName, sha256: 'd'.repeat(64),
    })),
  };
  return { plan, health, options };
}
describe('startup backup cadence', () => {
  it('previous export time survives restarts, same-name projects stay separate and incomplete sources retry', () => {
    const { plan, health, options } = sample();
    const original = JSON.stringify(health);
    for (const minute of [60, 100, 150, 235, 300]) {
      const saved = previousAutomaticCopies(plan, health, { ...options, now: start + minute * MIN })!;
      expect(saved.due).toBe(start + period - startupDelay);
      expect(saved.retainedBytes).toBe(6000);
      expect(saved.retry.map(t => t.id)).toEqual(['mq']);
      expect(saved.targets.map(t => [t.projectId, t.containerName, t.stateDatabase])).toEqual([
        ['a', 'mongoA', undefined], ['b', 'mongoB', undefined], ['__system__', 'state', 'db1'],
      ]);
      expect(saved.completedAt).toBe(health.completedAt);
      expect(JSON.stringify(health)).toBe(original);
    }
  });
  it.each(['local', 'offsite'])('rechecks only the %s failure and the existing coverage gap', kind => {
    const { plan, health, options } = sample();
    const failed = { projectId: 'a', id: 'mongo' };
    const partial = {
      ...health, localVerifiedAt: kind === 'local' ? at(-60) : health.localVerifiedAt, remoteVerifiedAt: at(-60),
      failedTargets: kind === 'local' ? [failed] : [], offsiteOnlyTargets: kind === 'offsite' ? [failed] : [],
      objects: [failed, ...health.objects.slice(1)],
    };
    const result = previousAutomaticCopies(plan, partial, options);
    expect(result?.retry.map(t => [t.projectId,t.id])).toEqual([['a','mongo'],['a','mq']]);
    expect(result?.retainedBytes).toBe(5000);
    expect(result?.targets.map(t => t.containerName)).toEqual(['mongoB','state']);
    expect(result?.due).toBe(start + period - startupDelay);
    expect(result?.completedAt).toBe(at(38));
    for (const invalid of [
      { failedTargets: [failed, failed] }, { failedTargets: [failed], offsiteOnlyTargets: [failed] },
      { failedTargets: [{ id:'mongo' }] }, { failedTargets: [{ ...failed, projectId:'different' }] },
      { objects: [failed, ...partial.objects.slice(1), failed] }, { remoteVerifiedAt: at(50) },
      { coverageComplete: true }, { localVerifiedAt: 'unknown' },
    ]) expect(previousAutomaticCopies(plan, { ...partial, ...invalid }, options)).toBeNull();
  });
  it.each(['past', 'future', 'near', 'failed', 'local-only', 'local-stale', 'remote-stale', 'unknown', 'missing',
    'empty', 'digest', 'path', 'type', 'owner', 'remote-path', 'gap-missing', 'gap-wrong', 'gap-extra', 'duplicate',
    'added', 'health', 'timestamp', 'changed-source', 'newer-than-round'])('will not postpone on %s', reason => {
    const { plan, health, options } = sample();
    if (reason === 'past') options.now = start + 500 * MIN;
    if (reason === 'future') options.now = start + 25 * MIN;
    if (reason === 'near') options.now = start + 348 * MIN;
    if (reason === 'failed') health.failedTargets.push({ id: 'mongo' });
    if (reason === 'local-only') health.offsiteOnlyTargets.push({ id: 'mongo' });
    if (reason === 'local-stale') health.localVerifiedAt = at(-30);
    if (reason === 'remote-stale') health.remoteVerifiedAt = at(-30);
    if (reason === 'unknown') health.completedAt = 'invalid';
    if (reason === 'missing') health.objects.pop();
    if (reason === 'empty') health.objects[0].bytes = 0;
    if (reason === 'digest') health.objects[0].sha256 = 'd'.repeat(63);
    if (reason === 'path') health.objects[0].fileName = '../' + health.objects[0].fileName;
    if (reason === 'type') plan.targets[0].kind = 'mysql';
    if (reason === 'owner') health.objects[1].projectId = 'a';
    if (reason === 'remote-path') health.objects[0].remoteObjectKey += '.old';
    if (reason === 'gap-missing') health.coverageGaps.shift();
    if (reason === 'gap-wrong') health.coverageGaps[0].reason += 'new';
    if (reason === 'gap-extra') health.coverageGaps.push({ ...health.coverageGaps[1], id: 'unknown' });
    if (reason === 'duplicate') health.objects[1] = health.objects[0];
    if (reason === 'added') plan.targets.push({ ...plan.targets[0], id: 'added' });
    if (reason === 'health') health.coverageComplete = true;
    if (reason === 'timestamp') health.objects[0].fileName = 'a--mongo-auto-20260231T020000Z.archive.gz';
    if (reason === 'changed-source') options.prefix = 'replacement';
    if (reason === 'newer-than-round') {
      const obj = health.objects[0];
      obj.fileName = plan.targets[0].fileName;
      obj.remoteObjectKey = 'active/' + obj.fileName;
    }
    expect(previousAutomaticCopies(plan, health, options)).toBeNull();
  });
  it('a recorded earlier deadline cannot be pushed back across multiple restarts', () => {
    const { plan, options, health } = sample();
    expect(previousAutomaticCopies(plan, { ...health, nextFullAt: at(160) }, options)?.due).toBe(start + 160 * MIN);
    for (const nextFullAt of ['invalid', at(50), at(88)]) {
      expect(previousAutomaticCopies(plan, { ...health, nextFullAt }, options)).toBeNull();
    }
  });
  it('a fresh retry cannot extend the oldest full deadline', () => {
    const { plan, health, options } = sample();
    const obj = health.objects[3];
    obj.fileName = plan.targets[3].fileName; obj.remoteObjectKey = 'active/' + obj.fileName;
    const result = previousAutomaticCopies(plan, { ...health, startupRetryAt: at(65) }, { ...options, now: start + 80 * MIN });
    expect(result?.due).toBe(start + period - startupDelay);
    expect(result?.retry[0].id).toBe('mq');
  });
  it('verifies the current directory, inventory and receipts before resuming', async () => {
    vi.useFakeTimers({ now: start + 75 * MIN, toFake: ['Date'] });
    const { plan, health, options } = sample();
    const temp = () => { const d = fs.mkdtempSync(path.join(os.tmpdir(), 'backup-verification-')); dirList.push(d); return d; };
    const directory = temp(), other = temp();
    const name = path.join(directory, INFRA_BACKUP_HEALTH_FILE);
    const check = vi.fn(async (_directory: string, _targets: unknown[]) => true);
    const inspect = async (fileName: string) => {
      const target = health.objects.find(row => row.fileName === fileName)!;
      return { objectKey: target.remoteObjectKey, sha256: target.sha256, bytes: target.bytes };
    };
    const onFallback = vi.fn();
    const input = { ...options, onFallback, inspect, directory, candidates: [other, directory], plan,
      current: () => true, retention: { confirmAutomaticCopies: check } };
    expect(await verifyBackupResume(input)).toBeNull();
    expect(onFallback).toHaveBeenLastCalledWith('health-record');
    fs.writeFileSync(name, JSON.stringify(health));
    expect((await verifyBackupResume(input))?.retainedBytes).toBe(6000);
    expect(await verifyBackupResume({ ...input, inspect: async () => { throw Error('offline'); } })).toBeNull();
    expect(onFallback).toHaveBeenLastCalledWith('offsite');
    for (const change of [{ sha256: '0'.repeat(64) }, { bytes: 12 }, { objectKey: 'other' }]) {
      const partial = await verifyBackupResume({ ...input, inspect: async name => ({
        ...await inspect(name), ...(name === health.objects[0].fileName ? change : {}),
      }) });
      expect(partial?.retry.map(t => [t.projectId, t.id])).toEqual([['a', 'mongo'], ['a', 'mq']]);
      expect(partial?.retainedBytes).toBe(5000);
      expect(check.mock.lastCall?.[1]).toHaveLength(2);
    }
    expect(await verifyBackupResume({ ...input, current: () => false })).toBeNull();
    expect(onFallback).toHaveBeenLastCalledWith('plan-changed');
    check.mockResolvedValueOnce(false);
    expect(await verifyBackupResume(input)).toBeNull();
    expect(onFallback).toHaveBeenLastCalledWith('catalog');
    check.mockImplementationOnce(async () => { fs.writeFileSync(name, JSON.stringify({ ...health, failedTargets: [{ id: 'db' }] })); return true; });
    expect(await verifyBackupResume(input)).toBeNull();
    fs.writeFileSync(name, JSON.stringify(health));
    fs.writeFileSync(path.join(other, INFRA_BACKUP_HEALTH_FILE), JSON.stringify({ ...health, completedAt: at(55) }));
    expect(await verifyBackupResume(input)).toBeNull();
  });
  it('tracks the actual timer, honors the earlier due time and stops both timers', async () => {
    vi.useFakeTimers({ now: start });
    const registry = new PlatformTaskRegistry();
    let calls = 0;
    const clock = scheduleInfraBackups(() => { void run(); }, startupDelay);
    const run = registry.track({ id: 'infra-backup', name: '自动备份', group: '备份', firstDelayMs: startupDelay,
      intervalMs: period }, () => { calls++; }, clock.next);
    const next = () => registry.list()[0].nextRunAt;
    expect(next()).toBe(at(10));
    await vi.advanceTimersByTimeAsync(startupDelay);
    expect(calls).toBe(1); expect(next()).toBe(at(360));
    expect(clock.advance(start + 100 * MIN)).toBe(true);
    expect(clock.advance(start + 125 * MIN)).toBe(false);
    expect(next()).toBe(at(100));
    await vi.advanceTimersByTimeAsync(90 * MIN);
    expect(calls).toBe(2); expect(next()).toBe(at(460));
    await vi.advanceTimersByTimeAsync(period);
    expect(calls).toBe(3);
    clock.stop();
    await vi.advanceTimersByTimeAsync(period * 2);
    expect(calls).toBe(3);
    expect(clock.advance(Date.now() + 1)).toBe(false);
    const cancelled = scheduleInfraBackups(() => { calls++; }, startupDelay);
    cancelled.stop();
    await vi.advanceTimersByTimeAsync(period);
    expect(calls).toBe(3);
  });
  it('reports the actual next full run without using a retry as a new complete backup', () => {
    const { health } = sample();
    const view = buildBackupPanel({ projectId: 'a', files: [], now: new Date(at(65)),
      health: { ...health, nextFullAt: at(350) } });
    expect(view.nextRoundEstimatedAt).toBe(at(350));
    expect(view.lastRoundAt).toBe(at(38));
    expect(view.verdict.tone).not.toBe('ok');
  });
});

describe('启动副本核对的离机响应证据', () => {
  const fileName = 'archive-auto-20261229T040000Z.archive.gz', digest = 'c'.repeat(64);
  const config = { endpoint: 'https://store.invalid', bucket: 'internal', prefix: 'private-prefix',
    accessKeyId: 'test-access-fixture', secretAccessKey: 'test-secret-fixture' };
  const copy = { id:'mysql-db', projectId:'p1', fileName, remoteObjectKey:config.prefix+'/'+fileName, sha256:digest, bytes:84 };
  const headers = { 'content-length':'84','x-amz-meta-sha256':digest, 'x-amz-request-id':'req-123', 'set-cookie':'blocked-cookie' };
  function setup(transport: typeof fetch, loseEvidence = false) {
    const events: any[] = [];
    const trace: string[] = [];
    const fetchImpl: typeof fetch = (...args) => { trace.push('head'); return transport(...args); };
    const store = {
      recordImmediate: async (event: unknown) => { trace.push('save'); events.push(event); },
      findRecent: async () => { trace.push('verify'); return loseEvidence ? [] : events; },
    };
    const inspect = startupInspector({ config, store: store as never, roundId: 'bk-42', fetchImpl, instanceId:'local' });
    return { events, trace, check: () => inspect(fileName, copy) };
  }
  it.each([200, 403, 404, 503, 0])('先持久化、回读，再按结果处理 HEAD %i', async status => {
    const { events, trace, check } = setup(async (_, init) => {
      expect(init?.method).toBe('HEAD');
      if (!status) throw new DOMException('test-secret-fixture', 'TimeoutError');
      return new Response(null, { status, headers });
    });
    if (status === 200) await expect(check()).resolves.toMatchObject({ bytes:84, sha256:digest });
    else await expect(check()).rejects.toBeTruthy();
    expect(trace).toEqual(['head','save','verify']);
    expect(events[0]).toMatchObject({ projectId:'p1', action:'infra.backup.offsite.response',
      details:{ businessRequestId:'bk-42', serviceId:'mysql-db', method:'HEAD', responseReceived:!!status,
        httpStatus:status || null, upstreamRequestId:status ? 'req-123' : null, timeoutMs:8000 } });
    expect(events[0].details.localDecision === 'success').toBe(status===200);
    if (!status) expect(events[0].details.error).toContain('timeout');
    const text=JSON.stringify(events);
    for (const unsafe of [config.accessKeyId, config.secretAccessKey, config.prefix, 'blocked-cookie', fileName]) {
      expect(text).not.toContain(unsafe);
    }
  });
  it('内容摘要不符不可写成核对成功。审计证据不可回读时不接受正确的响应', async () => {
    const wrong = setup(async () => new Response(null, { headers:{ ...headers, 'x-amz-meta-sha256':'f'.repeat(64) } }));
    await wrong.check();
    expect(wrong.events[0].details.localDecision).toBe('offsite-copy-mismatch');
    const unavailable = setup(async () => new Response(null, { headers }), true);
    await expect(unavailable.check()).rejects.toThrow('审计');
    expect(unavailable.trace).toEqual(['head','save','verify']);
    await expect(unavailable.check()).rejects.toThrow('审计');
    expect(unavailable.trace).toHaveLength(3);
  });
  it('审计超时退出并停止继续发起离机核对', async () => {
    vi.useFakeTimers();
    const fetchImpl = vi.fn(async () => new Response(null, { headers }));
    const store = { recordImmediate: () => new Promise<void>(() => {}), findRecent: async () => [] };
    const inspect = startupInspector({ config, store: store as never, roundId:'bk-42', fetchImpl });
    const failed = expect(inspect(fileName, copy)).rejects.toThrow('审计');
    await vi.advanceTimersByTimeAsync(5100);
    await failed;
    await expect(inspect(fileName, copy)).rejects.toThrow('审计');
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });
  it('审计不可用不发出 HEAD', async () => {
    const fetchImpl = vi.fn();
    const inspect = startupInspector({ config, store: null, roundId: 'bk-42', fetchImpl });
    await expect(inspect(fileName, copy)).rejects.toThrow('审计');
    expect(fetchImpl).not.toHaveBeenCalled();
  });
});

it('全部复用时只推进面板截止时间，保留成功和缺口记录，不覆盖并发变化', async () => {
  vi.useFakeTimers({ now:start + 75 * MIN, toFake:['Date'] });
  const { plan, health, options } = sample();
  const before = { ...health, coverageGaps:backupCoverageGaps(plan), nextFullAt:at(360) };
  const directory = fs.mkdtempSync(path.join(os.tmpdir(),'backup-deadline-'));
  dirList.push(directory);
  const file = path.join(directory, INFRA_BACKUP_HEALTH_FILE);
  fs.writeFileSync(file, JSON.stringify(before), { mode:0o600 });
  const check = () => verifyBackupResume({
    ...options, plan, directory, candidates:[directory], current: () => true,
    retention: { confirmAutomaticCopies: async () => true },
    inspect: async fileName => {
      const row = health.objects.find(r => r.fileName === fileName)!;
      return { objectKey:row.remoteObjectKey, bytes:row.bytes, sha256:row.sha256 };
    },
  });
  const resumed = await check();
  expect(resumed?.retry).toEqual([]);
  await resumed!.syncDeadline();
  const saved = JSON.parse(fs.readFileSync(file,'utf8'));
  expect(saved).toEqual({ ...before, nextFullAt:at(350) });
  const panel = buildBackupPanel({ projectId:'a', files:[], now:new Date(at(75)), health:saved });
  expect(panel.nextRoundEstimatedAt).toBe(at(350));
  expect(panel.lastRoundAt).toBe(before.completedAt);
  fs.writeFileSync(file, JSON.stringify(before));
  const parallel = await check();
  const updated = JSON.stringify({ ...before, completedAt:at(72) });
  fs.writeFileSync(file, updated);
  await expect(parallel!.syncDeadline()).rejects.toThrow();
  expect(fs.readFileSync(file,'utf8')).toBe(updated);
  expect(fs.readdirSync(directory)).toEqual([INFRA_BACKUP_HEALTH_FILE]);
});
