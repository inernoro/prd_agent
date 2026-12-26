/**
 * Phase 9.5 — env 修改审计日志测试。
 *
 * 锁住"默认视图 ≤ 200 条 + 存储体积有上限 + 不记 value 只记 key + 项目隔离"。
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import type { Request } from 'express';
import { appendEnvironmentAudit, freezeEnvironmentAudit } from '../../src/services/environment-audit.js';
import { StateService } from '../../src/services/state.js';
import { compactEnvironmentAudit, ENV_AUDIT_MAX_BYTES } from '../../src/services/environment-audit-retention.js';
import type { EnvChangeLogEntry } from '../../src/types.js';

import { flushAllJsonStateStores } from '../../src/infra/state-store/json-backing-store.js';
describe('Phase 9.5 — StateService env audit log', () => {
  let tmpDir: string;
  let svc: StateService;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cds-audit-'));
    svc = new StateService(path.join(tmpDir, 'state.json'), tmpDir);
    svc.load();
    svc.addProject({
      id: 'projA',
      slug: 'proj-a',
      name: 'A',
      kind: 'git',
      dockerNetwork: 'cds-a',
      legacyFlag: false,
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    });
  });
  afterEach(async () => {
    await flushAllJsonStateStores();
    fs.rmSync(tmpDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  });

  it('append + 读取', () => {
    svc.appendEnvChangeLog('projA', { op: 'set', keys: ['SMTP_PASSWORD'], actor: 'u1', source: 'ui' });
    const log = svc.getEnvChangeLog('projA');
    expect(log).toHaveLength(1);
    expect(log[0].op).toBe('set');
    expect(log[0].keys).toEqual(['SMTP_PASSWORD']);
    expect(log[0].actor).toBe('u1');
    expect(log[0].ts).toMatch(/\d{4}-\d{2}-\d{2}T/);
  });

  it('ring buffer 上限 200,溢出丢最旧', () => {
    for (let i = 0; i < 250; i++) {
      svc.appendEnvChangeLog('projA', { op: 'set', keys: [`K${i}`] });
    }
    const log = svc.getEnvChangeLog('projA');
    expect(log).toHaveLength(200);
    // 最旧的 50 条应该被丢掉,首条是 K50
    expect(log[0].keys).toEqual(['K50']);
    expect(log[199].keys).toEqual(['K249']);
  });

  it('保留过期留痕供项目导出并保持普通历史的时间范围', () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    try {
      vi.setSystemTime(new Date('2024-01-05T00:00:00Z'));
      const facts = [{ eventId: 'fixture-event', projectId: 'projA', ts: new Date().toISOString(), key: 'FIXTURE_KEY',
        actor: 'fixture-agent', disposition: 'added', effect: { state: 'pending' } }] as const;
      svc.appendEnvChangeLog('projA', { op: 'set', keys: ['FIXTURE_KEY'], facts: [...facts] });
      vi.setSystemTime(new Date('2026-01-06T00:00:00Z'));
      svc.appendEnvChangeLog('projA', { op: 'set', keys: ['CURRENT_KEY'] });
      expect(svc.getEnvChangeLog('projA').flatMap(row => row.keys)).toEqual(['CURRENT_KEY']);
      expect(svc.getEnvChangeLog('projA', true).flatMap(row => row.keys)).toEqual(['FIXTURE_KEY', 'CURRENT_KEY']);
      expect(svc.getEnvChangeLog('projB', true)).toEqual([]);
    } finally { vi.useRealTimers(); }
  });

  type Disposition = 'added' | 'changed' | 'deleted' | 'unchanged';
  const auditRow = (op: EnvChangeLogEntry['op'], dispositions: Disposition[], label = 'K', filler = 0): Omit<EnvChangeLogEntry, 'ts'> => ({
    op, keys: dispositions.map((_, i) => `${label}${i}`), actor: 'fixture-agent',
    facts: dispositions.map((disposition, i) => ({ eventId: `${label}-${i}`, projectId: 'projA', ts: '2026-12-23T00:00:00.000Z',
      key: `${label}${i}`, actor: 'fixture-agent', disposition, note: 'x'.repeat(filler),
      effect: { state: disposition === 'unchanged' ? 'not-applicable' : 'pending' } })),
  });

  it('整体替换只留下真正变化的键,单键写入保留用户的明确动作', () => {
    svc.appendEnvChangeLog('projA', auditRow('bulk-replace', ['unchanged', 'added', 'unchanged', 'changed', 'deleted']));
    svc.appendEnvChangeLog('projA', auditRow('set', ['unchanged']));
    const [bulk, single] = svc.getEnvChangeLog('projA', true);
    expect(bulk.facts?.map(fact => fact.disposition)).toEqual(['added', 'changed', 'deleted']);
    expect(bulk.keys).toHaveLength(5);
    expect(single.facts?.map(fact => fact.disposition)).toEqual(['unchanged']);
  });

  it('留痕超过体积上限时从最旧开始移除,低于上限时不丢记录', () => {
    const rows = Array.from({ length: 20 }, (_, i) => ({ ts: `2026-12-23T00:00:${String(i).padStart(2, '0')}.000Z`, ...auditRow('set', ['changed'], `K${i}-`, 1000) }));
    expect(compactEnvironmentAudit(rows, 1_000_000)).toEqual({ entries: rows, removed: 0 });
    expect(compactEnvironmentAudit(rows, 1_000_000).entries).toBe(rows);
    const { entries, removed } = compactEnvironmentAudit(rows, 10_000);
    expect(removed).toBeGreaterThan(0);
    expect(entries).toEqual(rows.slice(removed));
    expect(Buffer.byteLength(JSON.stringify(entries))).toBeLessThanOrEqual(10_000);
    expect(compactEnvironmentAudit(rows, 1).entries).toEqual(rows.slice(-1));
  });

  it('持续写入真实变更也不会超过体积上限', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      for (let i = 0; i < 12; i++) svc.appendEnvChangeLog('projA', auditRow('bulk-replace', ['changed'], `R${i}-`, 1024 * 1024));
      const log = svc.getEnvChangeLog('projA', true);
      expect(Buffer.byteLength(JSON.stringify(log))).toBeLessThanOrEqual(ENV_AUDIT_MAX_BYTES);
      expect(log.at(-1)?.keys).toEqual(['R11-0']);
      expect(warn).toHaveBeenCalledWith(expect.stringContaining('projA'));
    } finally { warn.mockRestore(); }
  });

  it('启动加载时收敛已撑满的项目与全局留痕并落盘,项目其他字段不变', async () => {
    const file = path.join(tmpDir, 'state.json');
    svc.save();
    await flushAllJsonStateStores();
    const stored = JSON.parse(fs.readFileSync(file, 'utf8'));
    const bloated = Array.from({ length: 18 }, (_, i) => ({ ts: new Date().toISOString(),
      ...auditRow('bulk-replace', ['changed', 'unchanged'], `L${i}-`, 512 * 1024) }));
    const target = stored.projects.find((project: { id: string }) => project.id === 'projA');
    target.envChangeLog = bloated;
    stored.globalEnvironmentChangeLog = bloated.slice(0, 1);
    expect(Buffer.byteLength(JSON.stringify(bloated))).toBeGreaterThan(16 * 1024 * 1024);
    fs.writeFileSync(file, JSON.stringify(stored));

    const reloaded = new StateService(file, tmpDir);
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try { reloaded.load(); } finally { warn.mockRestore(); }
    await flushAllJsonStateStores();

    const saved = JSON.parse(fs.readFileSync(file, 'utf8'));
    const { envChangeLog, ...rest } = saved.projects.find((project: { id: string }) => project.id === 'projA');
    // updatedAt 会被加载阶段的其他迁移刷新，不属于留痕收敛的约定。
    const { envChangeLog: _before, updatedAt: _updatedAt, ...expected } = target;
    expect(rest).toMatchObject(expected);
    expect(Buffer.byteLength(JSON.stringify(envChangeLog))).toBeLessThanOrEqual(ENV_AUDIT_MAX_BYTES);
    expect(envChangeLog.at(-1).keys[0]).toBe('L17-0');
    expect(JSON.stringify([envChangeLog, saved.globalEnvironmentChangeLog])).not.toContain('"unchanged"');
  });

  it('项目级隔离:appendEnvChangeLog projA 不影响 projB', () => {
    svc.addProject({
      id: 'projB',
      slug: 'proj-b',
      name: 'B',
      kind: 'git',
      dockerNetwork: 'cds-b',
      legacyFlag: false,
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    });
    svc.appendEnvChangeLog('projA', { op: 'set', keys: ['A_KEY'] });
    svc.appendEnvChangeLog('projB', { op: 'set', keys: ['B_KEY'] });
    expect(svc.getEnvChangeLog('projA').map((e) => e.keys[0])).toEqual(['A_KEY']);
    expect(svc.getEnvChangeLog('projB').map((e) => e.keys[0])).toEqual(['B_KEY']);
  });

  it('移除说明里带入的配置值并保留单独的安全说明', () => {
    const before = { FIXTURE_KEY: 'synthetic-before-bxqz' };
    const after = { FIXTURE_KEY: 'synthetic-after-bxqz' };
    const request = (note: string) => ({ headers: { 'x-cds-operation-reason': note } }) as unknown as Request;
    appendEnvironmentAudit(svc, request(`Change ${before.FIXTURE_KEY} to ${after.FIXTURE_KEY}`), 'projA', 'set', before, after);
    appendEnvironmentAudit(svc, request('Move to the planned configuration'), 'projA', 'set', before, after);
    const entries = svc.getEnvChangeLog('projA');
    expect(JSON.stringify(entries)).not.toContain(before.FIXTURE_KEY);
    expect(JSON.stringify(entries)).not.toContain(after.FIXTURE_KEY);
    expect(entries[1].facts?.[0].note).toBe('Move to the planned configuration');
  });

  it('不存在的项目静默 noop(不 throw)', () => {
    expect(() => svc.appendEnvChangeLog('nope', { op: 'set', keys: ['X'] })).not.toThrow();
    expect(svc.getEnvChangeLog('nope')).toEqual([]);
  });

  it('入口 entry 不带 ts(由方法自动加),输出 entry 必带 ts', () => {
    const before = Date.now();
    svc.appendEnvChangeLog('projA', { op: 'bulk-replace', keys: ['K1', 'K2'] });
    const log = svc.getEnvChangeLog('projA');
    const ts = new Date(log[0].ts).getTime();
    expect(ts).toBeGreaterThanOrEqual(before);
    expect(ts).toBeLessThanOrEqual(Date.now() + 1000);
  });

  const pendingFact = (eventId: string, branchId?: string) => ({
    eventId, projectId: 'projA', branchId, ts: '2026-03-01T10:00:00Z', key: 'FIELD',
    disposition: 'changed' as const, effect: { state: 'pending' as const },
  });
  const successful = (id: string, branchId: string, environmentAuditIds: string[], n = 1) => ({
    id, branchId, projectId: 'projA', status: 'running', environmentAuditIds,
    finishedAt: new Date(1700000000000 + n).toISOString(),
  } as import('../../src/types.js').DeploymentRun);

  it('成功部署只保存审计所属项目，重复通知和无关分支不写入', async () => {
    svc.appendEnvChangeLog('projA', { op: 'set', keys: ['FIELD'], facts: [pendingFact('bound', 'a')] });
    svc.save();
    await svc.flush();
    const save = vi.spyOn(svc, 'save');
    svc.recordEnvironmentAuditEffect(successful('wrong-branch', 'b', ['bound']));
    svc.recordEnvironmentAuditEffect({ ...successful('failed', 'a', ['bound']), status: 'failed' });
    svc.recordEnvironmentAuditEffect(successful('not-frozen', 'a', []));
    expect(save).not.toHaveBeenCalled();
    const current = successful('first', 'a', ['bound']);
    svc.recordEnvironmentAuditEffect(current);
    svc.recordEnvironmentAuditEffect(successful('again', 'a', ['bound'], 2));
    await svc.flush();
    const restored = new StateService(path.join(tmpDir, 'state.json'), tmpDir);
    restored.load();
    expect(restored.getEnvChangeLog('projA', true)[0].facts?.[0].effect)
      .toEqual({ state: 'effective', runId: 'first', at: current.finishedAt });
    expect(save.mock.calls).toEqual([[[{ kind: 'projects', id: 'projA' }]]]);
  });

  it('批量补记中每个项目仅扫描一次，按首个匹配成功部署结算，同名事件按分支隔离', () => {
    const facts = [pendingFact('x', 'a'), pendingFact('x', 'b'), pendingFact('y'), pendingFact('other', 'c')];
    svc.appendEnvChangeLog('projA', { op: 'set', keys: ['FIELD'], facts });
    const row = svc.getEnvChangeLog('projA', true)[0];
    const save = vi.spyOn(svc, 'save');
    const visited = vi.fn(() => facts);
    Object.defineProperty(row, 'facts', { get: visited, enumerable: true });
    const last = successful('second', 'a', ['x', 'y'], 2);
    const runs = [
      { ...successful('failed', 'a', ['x']), status: 'failed' as const },
      { ...successful('no-time', 'a', ['x']), finishedAt: undefined },
      { ...successful('foreign', 'a', ['x', 'y']), projectId: 'projB' },
      successful('first', 'b', ['x', 'y', 'other']), last,
      ...Array.from({ length: 60 }, (_, i) => successful('late-' + i, 'a', ['x', 'y'], 3 + i)),
    ];
    svc.recordEnvironmentAuditEffects(runs);
    expect(visited).toHaveBeenCalledTimes(1);
    expect(facts.map(f => (f.effect as { runId?: string }).runId)).toEqual(['second', 'first', 'first', undefined]);
    expect(svc.getProject('projA')!.updatedAt).toBe(last.finishedAt);
    svc.recordEnvironmentAuditEffects(runs);
    expect(save.mock.calls).toEqual([[[{ kind: 'projects', id: 'projA' }]]]);
  });


  it('同名冻结事件按项目隔离，归一化的项目编号只写一次', async () => {
    svc.addProject({ ...svc.getProject('projA')!, id: 'projB', slug: 'proj-b', envChangeLog: [] });
    for (const projectId of ['projA', 'projB']) {
      const fact = { ...pendingFact('shared'), projectId };
      svc.appendEnvChangeLog(projectId, { op: 'set', keys: ['FIELD'], facts: [fact] });
    }
    await svc.flush();
    const save = vi.spyOn(svc, 'save');
    const runA = successful('A', 'a', ['shared', 'shared']);
    const runB = { ...successful('B', 'a', ['shared']), projectId: 'proj-b' };
    svc.recordEnvironmentAuditEffects([runB, runA, { ...runB, projectId: 'projB' }]);
    expect(save.mock.calls).toEqual([[[{ kind: 'projects', id: 'projB' }, { kind: 'projects', id: 'projA' }]]]);
    await svc.flush();
    const restored = new StateService(path.join(tmpDir, 'state.json'), tmpDir);
    restored.load();
    for (const id of ['A', 'B']) {
      expect(restored.getEnvChangeLog('proj' + id, true)[0].facts?.[0].effect)
        .toMatchObject({ state: 'effective', runId: id });
    }
  });

  it('冻结部署只使用已有明确事件，不在旧记录上逐次推断部署或计算标识', () => {
    svc.appendEnvChangeLog('projA', { op: 'set', keys: ['LEGACY_KEY'] });
    const earlier = pendingFact('previous');
    const applied = { ...pendingFact('applied'), effect: { state: 'effective' as const } };
    svc.appendEnvChangeLog('projA', { op: 'set', keys: ['FIELD'], facts: [earlier, applied] });
    svc.appendEnvChangeLog('projA', { op: 'set', keys: ['FIELD'], facts: [pendingFact('valid', 'a'), pendingFact('other', 'b')] });
    const runs = vi.spyOn(svc, 'getDeploymentRuns');
    expect(freezeEnvironmentAudit(svc, 'projA', 'a')).toEqual(['valid']);
    expect(runs).not.toHaveBeenCalled();
    expect(svc.getEnvChangeLog('projA', true)).toHaveLength(3);
  });
});
