import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import menuIntents from '../../../.claude/skills/cds/reference/menu-intents.json';
import {
  designBuildPrompt,
  DesignDemoOnboardingTutorial,
  DesignSkillsMenu,
  lifecycle,
  SkillGuide,
} from '../../web/src/pages/design-workspace/SkillGuide';
import {
  AgentAssistBar,
  buildCdsAgentAssistPrompt,
} from '../../web/src/pages/design-workspace/AgentAssistBar';
import { computeBoardEdgeRoute } from '../../web/src/pages/design-workspace/DesignBoardCanvas';
import { isBoardOwnedByActor, isBoardVisibleInActorList } from '../../src/shared/design-board';

describe('设计页技能指南与新人全链路教程', () => {
  it('使用同一技能路由表的六个开发环节，并包含免提画板的 Demo 路由说法', () => {
    const examples = new Set(menuIntents.menus.flatMap(menu => menu.intents.flatMap(intent => intent.say)));
    expect(examples.has('设计一个 xx 的 Demo')).toBe(true);
    expect(examples.has('做一个 xx 的原型')).toBe(true);
    expect(lifecycle.map(step => step.stage)).toEqual(['规划', '设计', '实现', '验收', '发布', '监控']);
    for (const step of lifecycle) expect(examples.has(step.say.slice('/cds '.length))).toBe(true);
    expect(lifecycle.find(step => step.key === 'design')?.steps.join(' ')).toContain('G-01 至 G-14');
    expect(lifecycle.find(step => step.key === 'build')?.steps[0]).toBe('确认要实施的稿件版本');
    const html = renderToStaticMarkup(
      createElement(SkillGuide, { projectId: 'fixture-project', onAccess() {}, onOpenTutorial() {} }),
    );
    expect(html.match(/<h5>/g)).toHaveLength(4);
    expect(html).toContain('aria-label="示例结果"');
    expect(html).toContain('接入 Agent');
    expect(html).toContain('data-testid="skill-guide-open-tutorial-btn"');
    expect(html).toContain('新人 Demo 教程');
  });

  it('交接指南使用获准的实现版本，验收和续版仍引用正在查看的版本', () => {
    const designId = 'DSN-FIXTURE';
    const buildPrompt = designBuildPrompt({ id: designId, projectId: 'fixture-project', frozen: 4 });
    const html = renderToStaticMarkup(createElement(SkillGuide, { designId, version: 7, buildPrompt }));
    expect(html).toContain('/cds-build 帮我实现 DSN-FIXTURE V4');
    expect(html).toContain('/cds 跑 DSN-FIXTURE V7 的验收');
    expect(html).toContain('/cds 改 DSN-FIXTURE V7 的设计');
    expect(html.match(/data-action="copy-skill"/g)).toHaveLength(3);
  });

  it('新人三步全链路教程覆盖常规无提权接入、免提画板一句话出 Demo 与上传下载闭环，并显式声明 68rem 宽弹窗防挤压', () => {
    const html = renderToStaticMarkup(
      createElement(DesignDemoOnboardingTutorial, {
        projectId: 'fixture-project',
        open: true,
        onClose() {},
        onOpenNewBoard() {},
      }),
    );
    expect(html).toContain('从接入 Agent 到一句话生成交互 Demo（无需提示「草稿」）');
    expect(html).toContain('target=existing&amp;project=fixture-project&amp;skills=cds%2Ccds-design%2Cpreview-url');
    expect(html).not.toContain('mission=design-publish');
    expect(html).toContain('1. 接入 Agent');
    expect(html).toContain('2. 一句话出 Demo');
    expect(html).toContain('3. 全屏审阅与上传下载');
    expect(html).toContain('width:68rem');
    expect(html).toContain('min(68rem, calc(100vw - 2.5rem))');
  });

  it('顶部主工具栏与画布顶栏不堆放显眼独立教程按钮，统一收敛到「用技能」与个人画板内联引导', () => {
    const workspaceSrc = readFileSync(resolve(__dirname, '../../web/src/pages/DesignWorkspacePage.tsx'), 'utf8');
    const canvasSrc = readFileSync(resolve(__dirname, '../../web/src/pages/design-workspace/DesignBoardCanvas.tsx'), 'utf8');
    const librarySrc = readFileSync(resolve(__dirname, '../../web/src/pages/design-workspace/DesignLibrary.tsx'), 'utf8');
    expect(workspaceSrc).not.toContain('open-demo-tutorial-btn');
    expect(canvasSrc).not.toContain('board-open-tutorial-btn');
    expect(librarySrc).toContain('personal-boards-guide-link');
  });

  it('画板权限默认随 CDS 项目走：项目下任意成员与项目凭据均共享画板可见性，不再按个人账号隔离', () => {
    const projectBoard = {
      author: { id: 'project-key:first-key', label: 'Agent A', kind: 'agent' as const },
      ownerId: 'basic:admin',
      visibility: 'personal' as const,
    };
    expect(isBoardOwnedByActor(projectBoard, 'project-key:second-key', 'basic:admin')).toBe(true);
    expect(isBoardVisibleInActorList(projectBoard, { id: 'project-key:second-key', ownerUserId: 'basic:admin', kind: 'agent' })).toBe(true);
    expect(isBoardVisibleInActorList(projectBoard, { id: 'project-key:other-key', ownerUserId: 'basic:other', kind: 'agent' })).toBe(true);
    expect(isBoardVisibleInActorList(projectBoard, { id: 'github:inernoro', kind: 'human' })).toBe(true);
  });

  it('提供指向性画板绘制技能 /cds-demo（含 /cds-draw、/cds-board、「画一下」别名）、吸顶工具栏、Ctrl+C 快捷键零劫持与右侧答复表单样式对齐', () => {
    const skillMd = readFileSync(resolve(__dirname, '../../../.claude/skills/cds-demo/SKILL.md'), 'utf8');
    expect(skillMd).toMatch(/^name:\s*cds-demo\r?$/m);
    expect(skillMd).toContain('/cds-demo');
    expect(skillMd).toContain('/cds-draw');
    expect(skillMd).toContain('/cds-draft');
    expect(skillMd).toContain('/cds-board');
    expect(skillMd).toContain('画一下');
    expect(skillMd).toContain('cds_draft_replace_frames');
    expect(skillMd).toContain('topicKey');
    expect(skillMd).toContain('9:16');
    expect(/[\u{1F300}-\u{1FAFF}\u{2600}-\u{27BF}]/u.test(skillMd)).toBe(false);

    const examples = new Set(menuIntents.menus.flatMap(menu => menu.intents.flatMap(intent => intent.say)));
    expect(examples.has('画一下 xx')).toBe(true);
    expect(examples.has('用 cds-demo 画 xx')).toBe(true);

    const canvasPageSrc = readFileSync(
      resolve(__dirname, '../../web/src/pages/design-workspace/DesignCanvas.tsx'),
      'utf8',
    );
    expect(canvasPageSrc).toContain('event.ctrlKey || event.metaKey || event.altKey');
    const previewContractSrc = readFileSync(
      resolve(__dirname, '../../src/shared/design-preview-contract.json'),
      'utf8',
    );
    expect(previewContractSrc).toContain('event.ctrlKey || event.metaKey || event.altKey');
    const designCssSrc = readFileSync(
      resolve(__dirname, '../../web/src/pages/design-workspace/design.css'),
      'utf8',
    );
    expect(designCssSrc).toContain(':is(.dw-delivery-form, .dw-fl-compose, .dw-fl-stage-form, .dw-cv-reply)');

    const layoutCss = readFileSync(
      resolve(__dirname, '../../web/src/pages/design-workspace/design-library-layout.css'),
      'utf8',
    );
    expect(layoutCss).toMatch(/\.dw-library-bar\s*\{[^}]*position:\s*sticky;/s);
  });

  it('顶部技能入口收敛为「怎么做？」，且 AgentAssistBar 提供完整 CDS 接入加任务级采集上传提示词', () => {
    const menuHtml = renderToStaticMarkup(
      createElement(DesignSkillsMenu, {
        linked: false,
        dismiss() {},
        projectId: 'prd-agent',
        onAccess() {},
      }),
    );
    expect(menuHtml).toContain('data-testid="design-skills-trigger"');
    expect(menuHtml).toContain('怎么做？');
    expect(menuHtml).not.toContain('用技能');

    const uploadPrompt = buildCdsAgentAssistPrompt({
      projectId: 'prd-agent',
      task: 'upload-design',
      designId: 'DSN-0042',
      origin: 'https://cds.miduo.org',
    });
    expect(uploadPrompt).toContain(
      'https://cds.miduo.org/api/agent/setup.md?target=existing&project=prd-agent&skills=cds%2Ccds-design%2Cpreview-url',
    );
    expect(uploadPrompt).toContain('我正在上传设计稿件（续版目标稿件：DSN-0042）');
    expect(uploadPrompt).toContain('采集本地要上传的 HTML 原型或设计目录');

    const assistHtml = renderToStaticMarkup(
      createElement(AgentAssistBar, {
        projectId: 'prd-agent',
        task: 'upload-design',
      }),
    );
    expect(assistHtml).toContain('data-testid="agent-assist-bar-upload-design"');
    expect(assistHtml).toContain('cds-black-hole');
    expect(assistHtml).toContain('复制提示词交给 Agent');
  });

  it('草稿卡片缩略图强化波点辨识度、列表模式消除单字头像圆圈与重复时间、怎么做流程环消除悬停灰框且跨排连线就近进出', () => {
    const librarySrc = readFileSync(
      resolve(__dirname, '../../web/src/pages/design-workspace/DesignLibrary.tsx'),
      'utf8',
    );
    // 1. 草稿缩略图波点加密加重（10x10 间距、r=1.15、不再叠乘 opacity=0.45 冲淡）
    expect(librarySrc).toContain('width="10" height="10"');
    expect(librarySrc).toContain('r="1.15"');
    expect(librarySrc).not.toContain('opacity="0.45"');
    // 2. 列表模式不再渲染无意义单字首字母圆圈，且 .dw-card-provenance 不再重复打印第二份更新时间
    expect(librarySrc).not.toContain('className="dw-card-person"');
    const provenanceBlocks = librarySrc.match(/<div className="dw-card-provenance">[\s\S]*?<\/div>/g) ?? [];
    expect(provenanceBlocks.length).toBeGreaterThanOrEqual(2);
    for (const block of provenanceBlocks) {
      expect(block).not.toContain('<time');
    }

    // 3. 列表模式按容器实际可用宽度启用四列表格对齐、四列主信息显式同行（grid-row: 1），且消除 .dw-card-framework 残留底部外边距
    const layoutCss = readFileSync(
      resolve(__dirname, '../../web/src/pages/design-workspace/design-library-layout.css'),
      'utf8',
    );
    expect(layoutCss).toContain('container: design-list / inline-size');
    expect(layoutCss).toContain('@container design-list (min-width: 720px)');
    expect(layoutCss).toContain('grid-template-columns: minmax(0, 1.55fr)');
    expect(layoutCss.match(/grid-row:\s*1;/g)?.length ?? 0).toBeGreaterThanOrEqual(4);
    const designCss = readFileSync(
      resolve(__dirname, '../../web/src/pages/design-workspace/design.css'),
      'utf8',
    );
    expect(designCss).toContain('.dw-card-provenance .dw-card-framework');

    // 4. 「怎么做？」流程节点覆盖 .ep-new > div button:hover 矩形灰底，连接线在圆环外留出安全净距并对齐 44px 圆心 (top: 21px)
    const skillsCss = readFileSync(
      resolve(__dirname, '../../web/src/pages/design-workspace/design-skills.css'),
      'utf8',
    );
    expect(skillsCss).toContain('background: transparent !important');
    expect(skillsCss).toContain('top: 21px');
    expect(skillsCss).toContain('left: calc(50% + 28px)');

    // 5. 多排画布跨行流程连线：避开底部拍板条、窄画框端口不越界、交错画框走侧边、跨多排绕外侧走廊
    const fRow2Right = { id: 'f4', x: 1536, y: 1544, width: 1440, height: 900 };
    const fRow3Left = { id: 'f6', x: 40, y: 2832, width: 1440, height: 900 };
    const adjacentRowRoute = computeBoardEdgeRoute(fRow2Right, fRow3Left, 0, [fRow2Right, fRow3Left], 3.2);
    // 起点在 f4 悬浮拍板条下方，终点在 f6 顶栏上方 (2820)
    expect(adjacentRowRoute.d).toMatch(/^M \d+ 2\d{3} C /);
    expect(adjacentRowRoute.d).toMatch(/ 2820$/);

    // 宽桌面屏连向窄手机屏 (320px)：终点 X 严格落在目标窄画框内部 [40, 360]
    const narrowMobile = { id: 'mob', x: 40, y: 2900, width: 320, height: 680 };
    const wideToNarrow = computeBoardEdgeRoute(fRow2Right, narrowMobile, 0, [fRow2Right, narrowMobile], 1);
    const endCoords = wideToNarrow.d.trim().split(/\s+/).slice(-2).map(Number);
    expect(endCoords[0]).toBeGreaterThanOrEqual(narrowMobile.x + 40);
    expect(endCoords[0]).toBeLessThanOrEqual(narrowMobile.x + narrowMobile.width - 40);

    // 纵向交错排布（不满足上下端口净距）：平滑走左右侧边连接而非倒折回环
    const staggeredLeft = { id: 's1', x: 40, y: 200, width: 800, height: 600 };
    const staggeredRight = { id: 's2', x: 960, y: 520, width: 800, height: 600 };
    const staggeredRoute = computeBoardEdgeRoute(staggeredLeft, staggeredRight, 0, [staggeredLeft, staggeredRight], 1);
    expect(staggeredRoute.d.startsWith(`M ${staggeredLeft.x + staggeredLeft.width + 10} `)).toBe(true);

    // 跨多排（第 1 排连第 3 排，中间隔了第 2 排）：走外侧走廊 L/Q 绕行，不穿过中间行画框
    const fRow1Left = { id: 'f1', x: 40, y: 256, width: 1440, height: 900 };
    const fRow2Mid = { id: 'f3', x: 40, y: 1544, width: 1440, height: 900 };
    const skippedRowRoute = computeBoardEdgeRoute(fRow1Left, fRow3Left, 0, [fRow1Left, fRow2Mid, fRow3Left], 2);
    expect(skippedRowRoute.d).toContain(' Q ');
    expect(skippedRowRoute.mx).toBeLessThan(fRow2Mid.x);
  });
});
