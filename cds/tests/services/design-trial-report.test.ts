import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { reserveTrialDirectory, trialScreenResult } from '../../scripts/design-trial-report.js';
import { compareDesignObservations } from '../../src/services/design-acceptance-observations.js';
import { designVisualStandard } from '../../src/shared/design-visual.js';

describe('本机试查沿用正式取证的视觉规则', () => {
  it('原型缺页签且页面无溢出时，保留 V-01 的判定和依据', () => {
    const layout = {
      layers: [null, null], tabControls: [], headerAlignment: null, width: 375, content: 375, vertical: 1,
      clippedControls: 0, textControls: 5, height: 812, scrollHeight: 812, raw: { markdown: 0, html: 0, json: 0, credential: 0 },
    };
    const checks = compareDesignObservations(layout, { ...layout, tabControls: [[10, 0, 32, 40], [52, 0, 32, 40]] }, 76.5);
    const row = trialScreenResult({ checks, layoutIssues: [] });
    expect(row.ok).toBe(false);
    expect(row.note).toContain('V-01 位置');
    expect(row.note).toContain(checks['V-01']!.evidence);
    expect(row.pending).toContain('V-03');
    expect(row.pending).not.toContain('V-01');
  });

  it('待核对或缺省的规则保留为待核对，不虚报通过或判作失败', () => {
    const row = trialScreenResult({ checks: { 'V-01': { status: 'missing', evidence: '需复核' } } });
    expect(row.ok).toBe(true);
    expect(row.pending).toEqual(designVisualStandard.map(([id]) => id));
    expect(row.note).toContain('待核对');
    expect(row.note).not.toContain('通过');
  });

  it('视觉检查通过也不吞掉布局、页面报错和本机耗时提示', () => {
    const checks = Object.fromEntries(designVisualStandard.map(([id]) => [id, { status: 'passed', evidence: '已核对' }]));
    expect(trialScreenResult({ checks })).toMatchObject({ ok: true, pending: [] });
    const row = trialScreenResult({ checks, layoutIssues: ['标题裁切'], smokeFailure: 'script', readyMs: 120000 });
    expect(row.ok).toBe(false);
    expect(row.note).toContain('标题裁切');
    expect(row.note).toContain('脚本错误');
    expect(row.note).toContain('本机仅供参考');
  });

  it('同一输出路径并发试查，保留旧报告，两个写入方各有目录', async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), 'trial-test-'));
    try {
      const target = path.join(root, 'reports', 'latest');
      expect(await reserveTrialDirectory(target)).toBe(target);
      await writeFile(path.join(target, 'result.json'), '旧报告');
      const dirs = await Promise.all([reserveTrialDirectory(target), reserveTrialDirectory(target)]);
      expect(new Set([target, ...dirs]).size).toBe(3);
      await Promise.all(dirs.map((dir, index) => writeFile(path.join(dir, 'result.json'), String(index))));
      expect(await Promise.all([target, ...dirs].map(dir => readFile(path.join(dir, 'result.json'), 'utf8'))))
        .toEqual(['旧报告', '0', '1']);
    } finally { await rm(root, { recursive: true, force: true }); }
  });
});
