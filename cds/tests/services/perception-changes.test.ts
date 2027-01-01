import { expect, it, vi } from 'vitest';
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { cdsEventsBus } from '../../src/services/cds-events-bus.js';
import { attachProductionChanges, productionChange } from '../../src/services/perception-changes.js';
import { releaseEvents } from '../../src/services/release-events.js';
import type { ReleaseRun, ReleaseRunStatus } from '../../src/types.js';

it('正式变更只接受已登记的生产目标，保留回滚且不写入原始日志', async () => {
  const dir = mkdtempSync(join(tmpdir(),'perception-'));
  const lookup = (id: string) => ({ id, projectId: 'prd-agent', environment: id === 'prod' ? 'production' as const : 'staging' as const });
  const data = { releaseId:'private-id',projectId:'prd-agent',targetId:'prod',operator:'private-name',errorMessage:'private-error' };
  try {
    expect(productionChange({type:'release.failed',data},()=>undefined,4)).toBeUndefined();
    const journal = attachProductionChanges(lookup,dir)!;
    cdsEventsBus.publish('release.started',{...data,targetId:'stage'});
    cdsEventsBus.publish('release.started',{...data,projectId:'other'});
    cdsEventsBus.publish('release.succeeded',{...data,status:'failed'});
    cdsEventsBus.publish('release.started',{...data,status:'healthchecking'});
    cdsEventsBus.publish('release.started',{...data,status:'queued'});
    cdsEventsBus.publish('release.failed',data);
    cdsEventsBus.publish('release.started',{...data,rollbackOf:'private-release'});
    cdsEventsBus.publish('release.rolled-back',{...data,status:'rollback_success'});
    expect(await journal.close()).toBe(true);
    const file = readFileSync(join(dir,'cds-changes.jsonl'),'utf8');
    expect(file).not.toContain('private');
    const records = file.trim().split('\n').map(line=>JSON.parse(line));
    expect(records.map(r=>r.kind)).toEqual(['release.start','release.fail','rollback.start','rollback.success']);
    expect(records[0].run).toMatch(/^[a-f0-9]{64}$/);
    expect(records[0].run).toEqual(records[1].run);
  } finally { rmSync(dir,{recursive:true,force:true}); }
});

it('发布单恢复时挂载尚未就绪，按原顺序保留开始和终态，关机前写完', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'perception-'));
  const folder = join(dir, 'later');
  const journal = attachProductionChanges(id => ({ id, projectId: 'prd-agent', environment: 'production' }), folder)!;
  const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
  const emit = (releaseId: string, status: ReleaseRunStatus, rollbackOf?: string) => {
    const run = { releaseId, status, projectId: 'prd-agent', targetId: 'prod', rollbackOf, logs: [] } as ReleaseRun;
    releaseEvents.emitEvent({ type: 'release.status', payload: { releaseId, run } });
  };
  try {
    expect(await journal.healthy()).toBe(false);
    for (const status of ['queued', 'running', 'running', 'healthchecking', 'success', 'success'] as const) {
      emit('private-release', status);
    }
    emit('private-rollback', 'rollback_running', 'private-release');
    emit('private-rollback', 'rollback_failed', 'private-release');
    await vi.waitFor(() => expect(warn).toHaveBeenCalled());
    mkdirSync(folder, { mode: 0o750 });
    expect(await journal.healthy()).toBe(false);
    expect(await journal.close()).toBe(true);
    const file = readFileSync(join(folder, 'cds-changes.jsonl'), 'utf8');
    const rows = file.trim().split('\n').map(line => JSON.parse(line));
    expect(rows.map(r => r.kind)).toEqual(['release.start', 'release.success', 'rollback.start', 'rollback.fail']);
    expect(file).not.toContain('private');
    expect(rows[0].run).toBe(rows[1].run);
    expect(rows[0].run).not.toBe(rows[2].run);
    expect(rows[2].run).toBe(rows[3].run);
    expect(await journal.healthy()).toBe(true);
  } finally {
    warn.mockRestore();
    await journal.close();
    rmSync(dir, {recursive:true, force:true});
  }
});

it('旧记录仍可读时也能报告日志路径失效，无挂载配置时不产生探针', async () => {
  expect(attachProductionChanges(() => undefined, '')).toBeUndefined();
  const dir = mkdtempSync(join(tmpdir(), 'perception-'));
  const journal = attachProductionChanges(id => ({ id, projectId: 'prd-agent', environment: 'production' }), dir)!;
  try {
    expect(await journal.healthy()).toBe(true);
    symlinkSync(join(dir, 'other'), join(dir, 'cds-changes.jsonl'));
    expect(await journal.healthy()).toBe(false);
    cdsEventsBus.publish('release.started', { projectId: 'prd-agent', targetId: 'prod', releaseId: 'id' });
    expect(await journal.close()).toBe(false);
  } finally {
    await journal.close();
    rmSync(dir, {recursive:true, force:true});
  }
});

it('日志目录重新挂载后自动补写，积压中的同一阶段重放仍只记一次', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'perception-'));
  const folder = join(dir, 'later');
  const journal = attachProductionChanges(id => ({ id, projectId: 'prd-agent', environment: 'production' }), folder)!;
  const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
  const event = { projectId: 'prd-agent', targetId: 'prod', releaseId: 'test-retry' };
  try {
    cdsEventsBus.publish('release.started', event);
    await vi.waitFor(() => expect(warn).toHaveBeenCalled(), { timeout: 3000 });
    mkdirSync(folder, { mode: 0o750 });
    cdsEventsBus.publish('release.started', event);
    cdsEventsBus.publish('release.succeeded', event);
    await vi.waitFor(async () => expect(await journal.healthy()).toBe(true), { timeout: 15000, interval: 100 });
    const records = readFileSync(join(folder, 'cds-changes.jsonl'), 'utf8').trim().split('\n').map(line => JSON.parse(line));
    expect(records.map(r => r.kind)).toEqual(['release.start', 'release.success']);
    expect(records[0].at).toBeLessThanOrEqual(records[1].at);
    expect(records[0].run).toBe(records[1].run);
  } finally {
    warn.mockRestore();
    await journal.close();
    rmSync(dir, {recursive:true, force:true});
  }
}, 20_000);

const startJournal = (dir: string) => attachProductionChanges(id => ({ id, projectId: 'prd-agent', environment: 'production' }), dir)!;
const emitProduction = (releaseId: string) => cdsEventsBus.publish('release.started', { projectId: 'prd-agent', targetId: 'prod', releaseId });
const line = JSON.stringify({ project: 'prd-agent', run: 'a'.repeat(64), kind: 'release.success', at: 123 });

it('半行中断后保留完整历史、继续写入，同一缺口跨重启保留到人工对账', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'perception-'));
  const file = join(dir, 'cds-changes.jsonl');
  const tail = '{"project":"private';
  writeFileSync(file, line + '\n' + tail);
  writeFileSync(file + '.1', line + '\n{"run":');
  const journal = startJournal(dir);
  const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
  try {
    expect(await journal.healthy()).toBe(false);
    emitProduction('next');
    expect(await journal.close()).toBe(true);
    expect(readFileSync(file + '.1', 'utf8')).toBe(line + '\n');
    const records = readFileSync(file, 'utf8').trim().split('\n').map(s => JSON.parse(s));
    expect(records.map(r => r.kind)).toEqual(['release.success','release.start']);
    expect(await journal.healthy()).toBe(false);
    const proof = readFileSync(file + '.incomplete', 'utf8');
    expect(proof).toContain(createHash('sha256').update(tail).digest('hex'));
    expect(proof).not.toContain('private');
    expect(statSync(file + '.incomplete').mode & 0o077).toBe(0);
    const restarted = startJournal(dir);
    try {
      expect(await restarted.healthy()).toBe(false);
      emitProduction('later');
      expect(await restarted.close()).toBe(true);
      expect(readFileSync(file, 'utf8').trim().split('\n')).toHaveLength(3);
      expect(await restarted.healthy()).toBe(false);
      rmSync(file + '.incomplete');
      expect(await restarted.healthy()).toBe(true);
    } finally { await restarted.close(); }
  } finally { warn.mockRestore(); await journal.close(); rmSync(dir, {recursive:true, force:true}); }
});

it('仅丢换行符时保留末条完整发布，不误报变更丢失', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'perception-'));
  const file = join(dir, 'cds-changes.jsonl');
  writeFileSync(file, line);
  const journal = startJournal(dir);
  try {
    emitProduction('after-lf');
    expect(await journal.close()).toBe(true);
    const rows = readFileSync(file, 'utf8').trim().split('\n').map(s => JSON.parse(s));
    expect(rows.map(r => r.kind)).toEqual(['release.success', 'release.start']);
    expect(await journal.healthy()).toBe(true);
  } finally { await journal.close(); rmSync(dir, {recursive:true, force:true}); }
});

it('先处理残行再轮换，历史和当前文件均可逐行读取', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'perception-'));
  const file = join(dir, 'cds-changes.jsonl');
  const full = (line + '\n').repeat(Math.ceil(512 * 1024 / (line.length + 1)));
  writeFileSync(file, full + '{"project":');
  const journal = startJournal(dir);
  const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
  try {
    emitProduction('after-rotation');
    expect(await journal.close()).toBe(true);
    expect(readFileSync(file + '.1', 'utf8')).toBe(full);
    expect(JSON.parse(readFileSync(file, 'utf8')).kind).toBe('release.start');
    expect(await journal.healthy()).toBe(false);
  } finally { warn.mockRestore(); await journal.close(); rmSync(dir, {recursive:true, force:true}); }
});

it('缺口凭据路径不可用时先保留原始残行，拒绝跟随符号链接', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'perception-'));
  const file = join(dir, 'cds-changes.jsonl');
  writeFileSync(file, '{"project":');
  writeFileSync(join(dir, 'other'), 'untouched');
  symlinkSync(join(dir, 'other'), file + '.incomplete');
  const journal = startJournal(dir);
  const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
  try {
    emitProduction('no-follow');
    expect(await journal.close()).toBe(false);
    expect(readFileSync(file, 'utf8')).toBe('{"project":');
    expect(readFileSync(join(dir, 'other'), 'utf8')).toBe('untouched');
    expect(await journal.healthy()).toBe(false);
  } finally { warn.mockRestore(); await journal.close(); rmSync(dir, {recursive:true, force:true}); }
});

it('旧版本已经粘连的历史行继续告警，不因新发布写入成功而清除', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'perception-'));
  const file = join(dir, 'cds-changes.jsonl');
  const glued = '{"project":' + line + '\n' + line + '\n';
  writeFileSync(file + '.1', glued);
  const journal = startJournal(dir);
  try {
    emitProduction('next');
    expect(await journal.close()).toBe(true);
    expect(JSON.parse(readFileSync(file, 'utf8')).kind).toBe('release.start');
    expect(await journal.healthy()).toBe(false);
    expect(readFileSync(file + '.1', 'utf8')).toBe(glued);
  } finally { await journal.close(); rmSync(dir, {recursive:true, force:true}); }
});
