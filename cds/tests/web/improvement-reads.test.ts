import { createHash } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { readImprovement, type ImprovementPage, type ImprovementRecord } from '../../src/shared/improvements.js';
import { mergeImprovementPage } from '../../web/src/components/improvements/useImprovementData';
import { confirmMeasurement, parseMeasurements } from '../../web/src/components/improvements/PublishMeasurements';

function summary(n: number, branch = false) {
  return readImprovement({
    schema: 1, scenario: branch ? 'designCold' : 'design', change: 'baseline',
    after: {
      source: 'chromium', from: n, to: n + 1, release: 'b'.repeat(40), cards: 5, completed: 1,
      evidence: n.toString(16).padStart(64, '0'), profile: 'c'.repeat(64), script: '7'.repeat(64),
      failed: 0, timedOut: 0, abandoned: 0, hidden: 0, missingStart: 0, pending: 0, stopped: false, httpErrors: 0,
      measures: [{ metric: 'design', value: 700, n: 1, over5s: 0 }],
    },
  })!;
}

function record(revision: number): ImprovementRecord {
  const input = summary(revision, revision === 2 || revision === 51);
  const digest = createHash('sha256').update(JSON.stringify(input)).digest('hex');
  return { ...input, digest, revision, publishedAt: revision + 2 };
}

function page(revision: number, before?: number): ImprovementPage {
  const end = before ? before - 1 : revision;
  return { revision, latest: before ? [] : [record(revision), record(revision > 51 ? 51 : 2)],
    records: Array.from({ length: Math.min(24, end) }, (_, i) => record(end - i)),
    nextBefore: end > 24 ? end - 23 : null };
}

describe('持续优化浏览器收发', () => {
  it('翻页间隔新增超过一页，保留已选旧证据，填补中间空缺且不重复', () => {
    let view = mergeImprovementPage(undefined, page(50), 'first', 88);
    expect(view.latest.map(v => v.revision)).toEqual([50, 2]);
    view = mergeImprovementPage(view, page(85), 'first', 93);
    expect(view.records.at(-1)?.revision).toBe(2);
    expect(view.nextBefore).toBe(62);
    view = mergeImprovementPage(view, page(86, 62), 'more', 94);
    expect(view.nextBefore).toBe(27);
    expect(view.revision).toBe(85);
    expect(view.at).toBe(93);
    view = mergeImprovementPage(view, page(86, 27), 'more', 95);
    expect(view.nextBefore).toBe(2);
    view = mergeImprovementPage(view, page(86, 2), 'more', 96);
    expect(view.nextBefore).toBeNull();
    expect(view.records.map(v => v.revision)).toEqual(Array.from({ length: 85 }, (_, i) => 85 - i));
    expect(view.latest.map(v => v.revision)).toEqual([85, 51]);
  });

  it('拒绝回退的头版本、列缺失、重复和同编号内容冲突，保留上次完整结果', () => {
    const current = mergeImprovementPage(undefined, page(50), 'first', 300);
    const skipped = page(50);
    skipped.records.splice(4, 1);
    const changed = page(50);
    changed.records[2].after.cards = 100;
    for (const invalid of [page(49), skipped, changed, { ...page(50), nextBefore: 8 },
      { ...page(50), latest: [record(2), record(34)] }, { ...page(50), latest: [record(50), record(50)] }]) {
      expect(() => mergeImprovementPage(current, invalid, 'first', 350)).toThrow();
    }
    expect(current.records[2].after.cards).toBe(5);
    expect(current.at).toBe(300);
    expect(() => mergeImprovementPage(current, page(50, 22), 'more', 500)).toThrow();
  });

  it('逐条预检，整批拒绝混入的额外字段或超量记录', () => {
    const row = summary(4);
    expect(parseMeasurements(JSON.stringify(row))).toEqual([row]);
    expect(parseMeasurements(JSON.stringify(Array.from({ length: 24 }, () => row)))).toHaveLength(24);
    for (const invalid of ['[', '{}', '[]', JSON.stringify(Array.from({ length: 25 }, () => row)),
      JSON.stringify([row, { ...row, after: { ...row.after, log: 'private' } }]),
      JSON.stringify([{ ...row, projectId: 'fixture' }])]) {
      expect(parseMeasurements(invalid)).toBeNull();
    }
  });

  it('发布回执逐个核对，复用与新增都不能串错版本或摘要', async () => {
    const saved = record(7);
    for (const reused of [false, true]) {
      expect(await confirmMeasurement(summary(7), { record: saved, reused })).toBe(true);
      expect(await confirmMeasurement(summary(8), { record: saved, reused })).toBe(false);
      expect(await confirmMeasurement(summary(7), { record: { ...saved, revision: 0 }, reused })).toBe(false);
      expect(await confirmMeasurement(summary(7), { record: { ...saved, digest: 'invalid' }, reused })).toBe(false);
      if (globalThis.crypto?.subtle) {
        expect(await confirmMeasurement(summary(7), { record: { ...saved, digest: 'a'.repeat(64) }, reused })).toBe(false);
      }
    }
  });
});
