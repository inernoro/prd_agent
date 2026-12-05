import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

const source = readFileSync(new URL('./WebPagesPage.tsx', import.meta.url), 'utf8');
const panel = readFileSync(new URL('../components/web-hosting/SiteContextPanel.tsx', import.meta.url), 'utf8');

describe('网页托管原版列表布局回归', () => {
  it('桌面右侧是常驻快捷面板，下层仍按没选中、选中一个、选中多个三态切换', () => {
    expect(source).not.toContain('showDesktopContext');
    expect(source).not.toContain('webpages-context-toggle');
    expect(source).not.toContain('<ShareDock');
    expect(source).toMatch(/<QuickRail[\s\S]*?\{selectedSite \? \(/);
    expect(source).toContain('<SiteSelectionPanel');
    expect(source).toContain('<SiteBatchPanel');
    expect(source).toContain('<SiteContextPanel');
  });

  it('搜索、四档组织、显示、网格列表、生成与上传按原顺序常驻', () => {
    const toolbar = source.slice(source.indexOf('const desktopToolbar ='), source.indexOf('\n  return (', source.indexOf('const desktopToolbar =')));
    expect(toolbar).not.toContain('label="整理"');
    const positions = ['placeholder="搜索标题、描述、标签"', 'data-tour-id="webpages-group-pills"', 'label="显示"', 'data-tour-id="webpages-view-toggle"', '<GenerateSiteMenu', 'data-tour-id="webpages-upload-primary"'].map((marker) => toolbar.indexOf(marker));
    expect(positions.every((position) => position >= 0)).toBe(true);
    expect(positions).toEqual([...positions].sort((a, b) => a - b));
    expect(toolbar).toContain('availableGroupModes(currentSpace.kind).map');
    expect(toolbar).toContain('sortTourId="webpages-sort-pills"');
    expect(toolbar).toContain('cardSizeTourId="webpages-card-size-pills"');
    expect(toolbar).toContain('来源筛选');
    // 设计稿 Main（2026-09-23）：「生成网页」是主操作，「上传网页」退为次操作紧挨着它。
    expect(toolbar).toContain('size="sm" variant="secondary" onClick={openCreateUploadDialog}');
    // 2026-09-24：点「生成网页」直接进工作台，不再先弹来源二选一。
    expect(toolbar).toContain('onGenerate={openQuickCreation}');
    expect(toolbar).not.toContain('帮我修改');
    expect(toolbar).not.toContain('webpages-knowledge-generate');
  });

  it('只在原站点菜单进入修改，移动端生成与上传都可发现且深链保持可用', () => {
    expect(source).not.toContain('webpages-ai-edit-primary');
    expect(source).not.toContain('onVersionHistory');
    expect(source).toContain("label: '帮我修改'");
    const upload = readFileSync(new URL('../components/web-hosting/upload/UploadSiteDialog.tsx', import.meta.url), 'utf8');
    expect(upload).toContain('data-tour-id="webpages-knowledge-generate"');
    expect(upload).toContain('onClick={onGenerate}');
    expect(source).toContain('parseDesignArtifactLaunch(location.search)');
    expect(source).toContain('<MobileFab onClick={openQuickCreation} icon={Sparkles} label="生成" tourId="webpages-mobile-generate" />');
    expect(source).toContain('data-tour-id="webpages-mobile-upload"');
    expect(source).toContain('aria-label="上传网页"');
    expect(source).toContain("gridTemplateColumns: isMobile ? 'repeat(2, minmax(0, 1fr))'");
    // 访客预览作用于右栏正在讲的那个站点，所以按钮在右栏，不在页头
    expect(panel).toContain('data-tour-id="webpages-guest-preview"');
  });
});
