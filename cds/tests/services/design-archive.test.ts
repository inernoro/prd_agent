import { describe, expect, it } from 'vitest';
import { archiveReceipt, designArchive } from '../../src/shared/design-archive.js';
import type { DesignEntry, DesignFeedback, DesignVersion } from '../../src/shared/design-workspace.js';

function fixture() {
  const version: DesignVersion = {
    version: 4, title: '双主题', sourceCommit: 'source', sha256: 'digest', prototypeId: 'prototype', createdAt: '2026-01-01',
    publisher: { id: 'a', label: '设计' }, rationale: '保留原路由', tags: [], decisionIds: ['ADR-1'], resolves: {},
    spec: { rules: '### R-01 导航\n\n保留原顺序\n\n### R-02 主题\n\n深浅色都要核对', components: '## 侧栏\n\n可折叠' },
    framework: 'FW-1', frameworkVersion: 2,
    screens: ['home', 'details'].map(id => ({ id, name: id, viewport: 'phone', themes: ['light', 'dark'], route: '/' + id, impl: '/' + id })),
    acceptance: [{ id: 'A-1', priority: 'high', rule: '保留键盘操作', how: 'human', slots: ['phone-light'], screenId: 'home' }],
    renders: { home: { light: { id: 'draft', sha256: 'digest' } } },
  };
  const entry: DesignEntry = { id: 'DSN-1', projectId: 'sample', versions: [version, { ...version, version: 5 }],
    comments: [], frozen: 4, runs: [{ id: 'R-1', version: 4, commit: 'commit', target: 'installed', previewUrl: '/', verdict: 'failed',
      cells: [{ itemId: 'A-1', slot: 'phone-light', status: 'failed', actual: '焦点消失' }], issues: {}, createdAt: '2026-01-01',
      visual: { 'home/phone-light': { checks: {}, by: 'robot', at: '2026-01-01', imageId: 'real', commit: 'commit' } } }],
    recordDeployment: { version: 4, target: 'installed', commit: 'commit', runId: 'R-1', status: 'verified', items: [] } };
  return { version, entry };
}
describe('设计延续档案', () => {
  it('同版缺证时不默认通过，原规则、设计图、实拍、失败项与其他画面分开', () => {
    const { entry, version } = fixture();
    const archive = archiveReceipt(entry, version, 'home');
    expect(archive).toMatchObject({ version: 4, latestVersion: 5, targetVersion: 4, signed: false,
      rules: [{ title: 'R-01 导航', text: '保留原顺序' }, { title: 'R-02 主题', text: '深浅色都要核对' }],
      screen: { status: '功能异常', failed: ['A-1'] } });
    expect(archive.screen?.views[0]).toMatchObject({ reference: 'draft', image: 'real', status: 'missing' });
    expect(archive.screens[1].status).toBe('待核对');
    expect(archive.screens[0]).not.toHaveProperty('checks');
  });

  it('部署、目标、提交、轮次或数据不符时不沿用实拍和判定，设计图可回查', () => {
    for (const change of [
      (e: DesignEntry) => { e.recordDeployment!.status = 'changed'; },
      (e: DesignEntry) => { e.frozen = 5; },
      (e: DesignEntry) => { e.runs[0].commit = 'other'; },
      (e: DesignEntry) => { e.recordDeployment!.runId = 'R-2'; },
      (e: DesignEntry) => { e.versions[0].demoData = { files: [], sha256: 'other' }; },
    ]) {
      const { entry, version } = fixture();
      change(entry);
      const archive = designArchive(entry, version);
      expect(archive.runId).toBeUndefined();
      expect(archive.screens[0].status).toBe('待核对');
      expect(archive.screens[0].views[0]).toMatchObject({ reference: 'draft', image: undefined, status: 'unverified' });
    }
  });

  it('同一区域按版本保留最新决定、起点和历史，其他区域仍可待核对', () => {
    const { entry, version } = fixture();
    const author = { id: 'b', label: '实现' };
    const note = (revision: number, region: string, outcome: 'pending' | 'kept', at: string) => ({
      revision, author, at, body: '保持焦点', message: { kind: 'coedit' as const, screenId: 'home', region,
        lead: '键盘', baseVersion: 3, outcome, sources: [], attachmentIds: [] },
    });
    const thread: DesignFeedback = { id: 'F', title: '导航', version: 3, screenId: 'home', category: 'implementation',
      createdAt: '01', author, status: 'open', evidence: [], decisions: [], body: '问题',
      replies: [note(4,'按钮','pending','01'), note(4,'按钮','kept','02'), note(4,'侧栏','pending','03'), note(5,'侧栏','kept','04')] };
    entry.feedback = [thread];
    entry.runs = [];
    const snapshot = JSON.stringify(entry);
    const archive = archiveReceipt(entry, version, 'home');
    expect(archive.pending).toBe(1);
    expect(archive.screen).toMatchObject({ status: '多人修改中', feedback: [{ id: 'F', from: 3 }],
      regions: [{ region: '侧栏', decision: '待核对' }, { region: '按钮', decision: '保留', history: 1, reason: '保持焦点' }] });
    expect(archive.screens[1].pending).toBe(0);
    expect(JSON.stringify(entry)).toBe(snapshot);
  });
});
