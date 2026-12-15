/**
 * 库内只有一行头部的接线守卫。
 *
 * 删掉 `unifiedHeader` 或把旧的横条放回来都不会让任何东西变红，正文只会静静地再往下掉
 * 一两百像素——这正是它当初一层层叠上来的方式（predicate-and-wiring-discipline 形状 2）。
 */
import { describe, expect, it } from 'vitest';
import page from '../DocumentStorePage.tsx?raw';
import browser from '@/components/doc-browser/DocBrowser.tsx?raw';

describe('知识库库内单行头部', () => {
  it('桌面把库头交给左栏、文档头交给阅读区', () => {
    expect(page).toMatch(/sidebarHeader=\{isMobile \? undefined : storeHeader\}/);
    expect(page).toMatch(/unifiedHeader=\{isMobile \? undefined : \{/);
  });

  it('桌面和手机共用外露的问答按钮，沿用正文和回调限制，智能生成仍有独立入口', () => {
    expect(browser).toContain('onReprocess && selectedEntryData && canReprocess(selectedEntryData)');
    expect(browser).toContain('onReprocess(selectedEntryData.id)');
    expect(browser.match(/\{askAction\}/g)).toHaveLength(2);
    expect(browser).not.toContain('label="用智能体加工"');
    const actions = page.slice(page.indexOf('const readerActions'), page.indexOf('const indexRevision'));
    expect(actions).toContain('aria-label="智能生成"');
    expect(actions).toContain('setShowDesignLauncher(true)');
  });

  it('正文上方的文档上下文条与索引状态条只留给手机', () => {
    expect(page).toMatch(/\{isMobile && selectedDocEntry && !readerImmersive && <div className="workspace-context/);
    expect(page).toMatch(/\{isMobile && <KnowledgeIndexStatus /);
    // 桌面那一份是行内形态
    expect(page).toMatch(/<KnowledgeIndexStatus inline /);
  });

  it('教程入口、分享、回收站、同步都还在（收的是位置，不是功能）', () => {
    // 菜单项写在库头前面，一起算作库头
    const header = page.slice(page.indexOf('const storeMenuItems'), page.indexOf('const indexRevision'));
    for (const needle of ['返回知识库列表', 'setShowSyncCenter(true)', '/galaxy`', 'setShowTrash(true)', '<TipsEntryButton', 'setShowShareDialog', 'setShowDesignLauncher(true)']) {
      expect(header).toContain(needle);
    }
  });

  it('录音工作台里外层不滚动，底部插槽跟着原文滚', () => {
    expect(browser).toContain("overflowY: recordingWorkbench ? 'hidden' : 'auto'");
    expect(browser).toContain('fillHeight={recordingWorkbench}');
    expect(browser).toContain('inlineCorner={recordingWorkbench}');
  });
});
