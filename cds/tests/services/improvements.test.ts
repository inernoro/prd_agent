import { createHash } from 'node:crypto';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ImprovementsService, type ImprovementCommit } from '../../src/services/improvements.js';
import { FileProjectRevisionStore } from '../../src/services/project-revision-store.js';
import { readImprovement } from '../../src/shared/improvements.js';

const authorize = async () => {};
const input = (n: number, to = n + 3) => ({
  scenario: 'design', schema: 1, change: 'baseline',
  after: {
    from: 1, to, source: 'chromium', cards: 3, release: null, completed: 1, failed: 0, timedOut: 0,
    missingStart: 0, pending: 0, hidden: 0, abandoned: 0, stopped: false, httpErrors: 0,
    script: 'a'.repeat(64), evidence: n.toString(16).padStart(64, '0'), profile: 'c'.repeat(64),
    measures: [{ n: 1, metric: 'design', value: 1500, over5s: 0 }],
  },
});

describe('持续优化报告存储', () => {
  let root: string;
  const directory = () => join(root, 'improvements');
  const store = () => new FileProjectRevisionStore<ImprovementCommit>(directory());
  beforeEach(() => { root = mkdtempSync(join(tmpdir(), 'improvements-')); });
  afterEach(() => { rmSync(root, { recursive: true, force: true }); });

  it('空读、非模板内容和授权失效均不建目录', async () => {
    const service = new ImprovementsService(store());
    expect(await service.page()).toEqual({ revision: 0, nextBefore: null, latest: [], records: [] });
    expect(await service.publish({ ...input(1), projectId: 'p' }, authorize)).toBeNull();
    expect(await service.publish({ ...input(1), after: { ...input(1).after, events: [] } }, authorize)).toBeNull();
    await expect(service.publish(input(1), async () => { throw new Error('expired'); })).rejects.toThrow('expired');
    expect(existsSync(directory())).toBe(false);
  });

  it('不同写者并发提交相同和不同内容，重启与字段重排仍复用原记录', async () => {
    const services = Array.from({ length: 3 }, () => new ImprovementsService(store()));
    const results = await Promise.all(Array.from({ length: 12 }, (_, n) => services[n % 3].publish(input(n % 4), authorize)));
    expect(results.filter(x => x && !x.reused)).toHaveLength(4);
    for (let i = 0; i < 4; i++) {
      const normalized = readImprovement(input(i))!;
      const receipt = await new ImprovementsService(store()).publish(normalized, authorize);
      expect(receipt?.reused).toBe(true);
      expect(receipt?.record).toEqual(results[i]?.record);
      expect(receipt?.record.digest).toBe(createHash('sha256').update(JSON.stringify(normalized)).digest('hex'));
      expect(receipt?.record).not.toHaveProperty('projectId');
    }
  });

  it('按测量结束、版本号取各场景最新值，翻页期间追加不改变排他边界，热读不回放历史', async () => {
    const writer = new ImprovementsService(store());
    for (let i = 1; i <= 49; i++) await writer.publish(input(i, i === 4 || i === 8 ? 1000 : i + 1), authorize);
    await writer.publish({ ...input(50), scenario: 'designCold' }, authorize);
    const backing = store();
    const read = vi.spyOn(backing, 'readWindow');
    const service = new ImprovementsService(backing);
    const first = await service.page();
    expect(first.revision).toBe(50);
    expect(first.latest.map(r => r.revision)).toEqual([8, 50]);
    expect(first.records.map(r => r.revision)).toEqual(Array.from({ length: 24 }, (_, i) => 50 - i));
    expect(first.nextBefore).toBe(27);
    expect(read.mock.calls.every(([, , count]) => count <= 32)).toBe(true);
    first.latest[0].scenario = 'host';
    read.mockClear();
    expect((await service.page()).latest[0].scenario).toBe('design');
    expect(read.mock.calls).toEqual([['cds', 49, 2]]);
    await writer.publish(input(51), authorize);
    const older = await service.page(27);
    expect(older.revision).toBe(51);
    expect(older.records.map(r => r.revision)).toEqual(Array.from({ length: 24 }, (_, i) => 26 - i));
    expect(older.latest).toEqual([]);
    expect(older.nextBefore).toBe(3);
    expect((await service.page(3)).records.map(r => r.revision)).toEqual([2, 1]);
    expect((await service.page(1)).nextBefore).toBeNull();
    expect((await service.page(1)).records).toEqual([]);
  });

  it('读取失败不转为空数据，不忽略断号、损坏或混入的私有字段', async () => {
    const backing = store();
    const writer = new ImprovementsService(backing);
    await writer.publish(input(1), authorize);
    await writer.publish(input(2), authorize);
    const service = new ImprovementsService(backing);
    const rows = await backing.read('cds', 0);
    const read = vi.spyOn(backing, 'readWindow');
    read.mockRejectedValueOnce(new Error('storage failure'));
    await expect(service.page()).rejects.toThrow('storage failure');
    const corrupt = { ...rows[1], input: { ...rows[1].input, actor: 'private' } };
    for (const bad of [[rows[1]], [rows[0], corrupt], [{ ...rows[0], digest: '0'.repeat(64) }]]) {
      read.mockResolvedValueOnce(bad);
      await expect(new ImprovementsService(backing).page()).rejects.toThrow();
    }
    read.mockResolvedValueOnce(rows.map(row => ({ ...row, _id: 'internal', actor: 'private' })));
    const output = JSON.stringify(await service.page());
    expect(output).not.toMatch(/internal|private|projectId/);
    read.mockResolvedValueOnce([]);
    await expect(service.page()).rejects.toThrow();
  });

  it('部分扫描中断后仍先续读，不把中间结果当成完整页面', async () => {
    const backing = store();
    const writer = new ImprovementsService(backing);
    for (let i = 1; i <= 34; i++) await writer.publish(input(i), authorize);
    const read = backing.readWindow.bind(backing);
    vi.spyOn(backing, 'readWindow').mockImplementationOnce(read).mockRejectedValueOnce(new Error('scan failed'));
    const reader = new ImprovementsService(backing);
    await expect(reader.page()).rejects.toThrow('scan failed');
    const page = await reader.page();
    expect(page.revision).toBe(34);
    expect(page.latest[0].revision).toBe(34);
  });

  it('写入已生效但确认失败时不盲重试，下一次显式提交返回原收据', async () => {
    const backing = store();
    const append = backing.append.bind(backing);
    const save = vi.spyOn(backing, 'append').mockImplementationOnce(async row => {
      await append(row);
      throw new Error('write unconfirmed');
    });
    const service = new ImprovementsService(backing);
    await expect(service.publish(input(1), authorize)).rejects.toThrow('write unconfirmed');
    expect((await service.publish(input(1), authorize))?.reused).toBe(true);
    expect(save).toHaveBeenCalledOnce();
  });
});
