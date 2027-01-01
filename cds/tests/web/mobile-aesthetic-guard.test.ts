import { describe, expect, it } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { MOBILE_AESTHETIC_FN } from '../../../.claude/skills/cds/scripts/design/states-core.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO = path.resolve(HERE, '../../..');

type Rect = { left: number; top: number; right: number; bottom: number; width: number; height: number };

interface MockNode {
  nodeType: number;
  tagName: string;
  textContent: string;
  hidden: boolean;
  parentElement: MockNode | null;
  childNodes: MockNode[];
  attrs: Record<string, string>;
  style: Record<string, string>;
  rect: Rect;
  getAttribute: (k: string) => string | null;
  hasAttribute: (k: string) => boolean;
  getBoundingClientRect: () => Rect;
  querySelector: (sel: string) => MockNode | null;
  querySelectorAll: (sel: string) => MockNode[];
  closest: (sel: string) => MockNode | null;
  contains: (other: MockNode | null) => boolean;
}

function makeText(text: string, parent: MockNode): MockNode {
  return {
    nodeType: 3,
    tagName: '',
    textContent: text,
    hidden: false,
    parentElement: parent,
    childNodes: [],
    attrs: {},
    style: {},
    rect: { left: 0, top: 0, right: 0, bottom: 0, width: 0, height: 0 },
    getAttribute: () => null,
    hasAttribute: () => false,
    getBoundingClientRect: () => ({ left: 0, top: 0, right: 0, bottom: 0, width: 0, height: 0 }),
    querySelector: () => null,
    querySelectorAll: () => [],
    closest: () => null,
    contains: () => false,
  };
}

function matchesSingle(el: MockNode, sel: string): boolean {
  const s = sel.trim();
  if (!s) return false;
  if (s.startsWith('.')) return (el.attrs.class || '').split(/\s+/).includes(s.slice(1));
  if (s.startsWith('[')) {
    const eq = /^\[([^=\]]+)=["']?([^"'\]]+)["']?\]$/.exec(s);
    if (eq) return el.attrs[eq[1]] === eq[2];
    const has = /^\[([^\]]+)\]$/.exec(s);
    if (has) return Object.prototype.hasOwnProperty.call(el.attrs, has[1]);
    return false;
  }
  return el.tagName.toLowerCase() === s.toLowerCase();
}

function matchesSelector(el: MockNode, sel: string): boolean {
  return sel.split(',').some(part => matchesSingle(el, part));
}

function makeEl(
  tag: string,
  opts: {
    text?: string;
    attrs?: Record<string, string>;
    style?: Record<string, string>;
    rect?: Partial<Rect>;
    children?: MockNode[];
  } = {},
): MockNode {
  const left = opts.rect?.left ?? 12;
  const top = opts.rect?.top ?? 0;
  const width = opts.rect?.width ?? 351;
  const height = opts.rect?.height ?? 32;
  const rect: Rect = { left, top, width, height, right: left + width, bottom: top + height };
  const node: MockNode = {
    nodeType: 1,
    tagName: tag.toUpperCase(),
    textContent: opts.text ?? '',
    hidden: false,
    parentElement: null,
    childNodes: [],
    attrs: opts.attrs ?? {},
    style: { display: 'block', visibility: 'visible', opacity: '1', fontSize: '13px', ...(opts.style ?? {}) },
    rect,
    getAttribute(k: string) {
      return Object.prototype.hasOwnProperty.call(this.attrs, k) ? this.attrs[k] : null;
    },
    hasAttribute(k: string) {
      return Object.prototype.hasOwnProperty.call(this.attrs, k);
    },
    getBoundingClientRect() {
      return this.rect;
    },
    querySelectorAll(sel: string) {
      const out: MockNode[] = [];
      const walk = (n: MockNode) => {
        for (const c of n.childNodes) {
          if (c.nodeType !== 1) continue;
          if (matchesSelector(c, sel)) out.push(c);
          walk(c);
        }
      };
      walk(this);
      return out;
    },
    querySelector(sel: string) {
      return this.querySelectorAll(sel)[0] ?? null;
    },
    closest(sel: string) {
      for (let at: MockNode | null = this; at; at = at.parentElement) {
        if (at.nodeType === 1 && matchesSelector(at, sel)) return at;
      }
      return null;
    },
    contains(other: MockNode | null) {
      for (let at = other; at; at = at.parentElement) {
        if (at === this) return true;
      }
      return false;
    },
  };
  if (opts.text) node.childNodes.push(makeText(opts.text, node));
  for (const child of opts.children ?? []) {
    child.parentElement = node;
    node.childNodes.push(child);
    if (!opts.text && child.textContent) {
      node.textContent += child.textContent;
    }
  }
  return node;
}

function withMockDom<T>(root: MockNode | null, fn: () => T): T {
  const prevDoc = (globalThis as Record<string, unknown>).document;
  const prevGetCS = (globalThis as Record<string, unknown>).getComputedStyle;
  const prevInnerWidth = (globalThis as Record<string, unknown>).innerWidth;
  (globalThis as Record<string, unknown>).document = {
    documentElement: null,
    querySelector: () => root,
  };
  (globalThis as Record<string, unknown>).getComputedStyle = (el: MockNode) => el.style;
  (globalThis as Record<string, unknown>).innerWidth = 375;
  try {
    return fn();
  } finally {
    (globalThis as Record<string, unknown>).document = prevDoc;
    (globalThis as Record<string, unknown>).getComputedStyle = prevGetCS;
    (globalThis as Record<string, unknown>).innerWidth = prevInnerWidth;
  }
}

describe('CDS 移动端七项美学硬公约与机检守卫（FW-CDS-UI R-07）', () => {
  it('MOBILE_AESTHETIC_FN 精准拦截堆叠顶栏、48 肥按钮、字阶倒挂、双刷新图标、原生三角与基线漂移', () => {
    const refreshSvg1 = makeEl('svg', {
      rect: { left: 320, top: 80, width: 16, height: 16 },
      children: [makeEl('path', { attrs: { d: 'M3 12a9 9 0 0 1 9-9' } })],
    });
    const refreshSvg2 = makeEl('svg', {
      rect: { left: 320, top: 130, width: 16, height: 16 },
      children: [makeEl('path', { attrs: { d: 'M3 12a9 9 0 0 1 9-9' } })],
    });

    const badRoot = makeEl('div', {
      rect: { left: 0, top: 0, width: 375, height: 812 },
      children: [
        makeEl('header', {
          attrs: { 'data-mobile-header': '1' },
          rect: { left: 14, top: 0, width: 347, height: 56 },
        }),
        makeEl('div', {
          attrs: { 'data-mobile-toolbar': '1' },
          rect: { left: 8, top: 56, width: 359, height: 112 },
          children: [
            makeEl('button', {
              attrs: { 'aria-label': '刷新库' },
              rect: { left: 320, top: 72, width: 32, height: 32 },
              children: [refreshSvg1],
            }),
            makeEl('button', {
              attrs: { 'aria-label': '刷新内存' },
              rect: { left: 320, top: 124, width: 32, height: 32 },
              children: [refreshSvg2],
            }),
          ],
        }),
        makeEl('section', {
          rect: { left: 24, top: 180, width: 327, height: 220 },
          children: [
            makeEl('h3', { text: 'MongoDB Console', style: { fontSize: '12px' }, rect: { left: 24, top: 188, width: 180, height: 18 } }),
            makeEl('p', { text: '进程 RSS 约 185 MiB', style: { fontSize: '15px' }, rect: { left: 24, top: 214, width: 220, height: 22 } }),
            makeEl('button', { text: '执行', style: { fontSize: '14px' }, rect: { left: 270, top: 184, width: 88, height: 48 } }),
            makeEl('summary', { text: '▶ 结构化写入', style: { fontSize: '12px' }, rect: { left: 24, top: 260, width: 280, height: 32 } }),
          ],
        }),
        makeEl('article', {
          rect: { left: 36, top: 420, width: 310, height: 120 },
        }),
      ],
    });

    const report = withMockDom(badRoot, () => MOBILE_AESTHETIC_FN('body'));
    expect(report.passed).toBe(false);
    expect(report.total).toBe(9);
    expect(report.score).toBe(3);
    const ids = report.issues.map((i: { ruleId: string }) => i.ruleId);
    expect(ids).toContain('M-02-HEADER-BUDGET');
    expect(ids).toContain('M-03-BLOATED-BUTTON');
    expect(ids).toContain('M-04-TYPE-INVERSION');
    expect(ids).toContain('M-02-DUPLICATE-ICON');
    expect(ids).toContain('M-06-RAW-TRIANGLE');
    expect(ids).toContain('M-05-BASELINE-DRIFT');
  });

  it('MOBILE_AESTHETIC_FN 对合规 375 标杆（88 顶栏、34 外观、单调字阶、全宽 44 底部 CTA、单一 12 左基线）全绿通过', () => {
    const refreshSvg = makeEl('svg', {
      rect: { left: 320, top: 120, width: 16, height: 16 },
      children: [makeEl('path', { attrs: { d: 'M3 12a9 9 0 0 1 9-9' } })],
    });
    const goodRoot = makeEl('div', {
      rect: { left: 0, top: 0, width: 375, height: 812 },
      children: [
        makeEl('header', {
          attrs: { class: 'cds-topbar' },
          rect: { left: 12, top: 0, width: 351, height: 48 },
        }),
        makeEl('div', {
          attrs: { role: 'tablist' },
          rect: { left: 12, top: 48, width: 351, height: 40 },
        }),
        makeEl('section', {
          rect: { left: 12, top: 100, width: 351, height: 320 },
          children: [
            makeEl('h3', { text: '命令', style: { fontSize: '14px' }, rect: { left: 12, top: 108, width: 120, height: 20 } }),
            makeEl('p', { text: '支持只读查询，每页 1-100 条', style: { fontSize: '12px' }, rect: { left: 12, top: 140, width: 280, height: 18 } }),
            makeEl('button', { text: '执行', style: { fontSize: '13px' }, rect: { left: 280, top: 104, width: 72, height: 34 } }),
            makeEl('button', {
              attrs: { 'aria-label': '刷新' },
              rect: { left: 320, top: 110, width: 34, height: 34 },
              children: [refreshSvg],
            }),
            // 底部独立全宽 44 主 CTA 例外应被合法放行
            makeEl('button', { text: '确认提交', style: { fontSize: '14px' }, rect: { left: 12, top: 720, width: 351, height: 44 } }),
          ],
        }),
      ],
    });

    const report = withMockDom(goodRoot, () => MOBILE_AESTHETIC_FN('body'));
    expect(report.passed).toBe(true);
    expect(report.total).toBe(9);
    expect(report.score).toBe(9);
    expect(report.issues).toEqual([]);
    expect(report.metrics.headerStackHeight).toBe(88);
  });

  it('MOBILE_AESTHETIC_FN 覆盖边界：拦截顶部宽肥按钮/未标记叠层栏/sr-only 双图标，不误报嵌套 h4 子标题', () => {
    const svg1 = makeEl('svg', {
      rect: { left: 320, top: 20, width: 16, height: 16 },
      children: [makeEl('title', { text: '刷新库' }), makeEl('path', { attrs: { d: 'M3 12a9 9 0 0 1 9-9' } })],
    });
    const svg2 = makeEl('svg', {
      rect: { left: 320, top: 80, width: 16, height: 16 },
      children: [makeEl('path', { attrs: { d: 'M3 12a9 9 0 0 1 9-9' } })],
    });

    const edgeRoot = makeEl('div', {
      rect: { left: 0, top: 0, width: 375, height: 812 },
      children: [
        makeEl('header', {
          rect: { left: 12, top: 0, width: 351, height: 52 },
          children: [
            makeEl('button', { rect: { left: 320, top: 10, width: 32, height: 32 }, children: [svg1] }),
          ],
        }),
        // 未标记 data-mobile-toolbar 的紧邻叠层栏（52 + 68 = 120 > 112）
        makeEl('div', {
          style: { borderBottomWidth: '1px' },
          rect: { left: 12, top: 52, width: 351, height: 68 },
          children: [
            makeEl('button', {
              rect: { left: 320, top: 68, width: 32, height: 32 },
              children: [
                makeEl('span', { attrs: { class: 'sr-only' }, text: '刷新内存', rect: { left: 0, top: 0, width: 1, height: 1 } }),
                svg2,
              ],
            }),
          ],
        }),
        // 顶部宽按钮（351x96）绝不能按底部主 CTA 放行
        makeEl('section', {
          rect: { left: 12, top: 130, width: 351, height: 260 },
          children: [
            makeEl('h3', { text: '主区块', style: { fontSize: '15px' }, rect: { left: 12, top: 136, width: 200, height: 22 } }),
            makeEl('h4', { text: '辅助小标签', style: { fontSize: '11px' }, rect: { left: 12, top: 162, width: 120, height: 16 } }),
            makeEl('button', { text: '顶部异常巨型宽按钮', style: { fontSize: '14px' }, rect: { left: 12, top: 184, width: 351, height: 96 } }),
          ],
        }),
      ],
    });

    const report = withMockDom(edgeRoot, () => MOBILE_AESTHETIC_FN('body'));
    const ids = report.issues.map((i: { ruleId: string }) => i.ruleId);
    expect(ids).toContain('M-02-HEADER-BUDGET');
    expect(ids).toContain('M-03-BLOATED-BUTTON');
    expect(ids).toContain('M-02-DUPLICATE-ICON');
    // 14px 按钮在 15px h3 区块下合规，不能被 11px h4 误判为字阶倒挂
    expect(ids).not.toContain('M-04-TYPE-INVERSION');
  });

  it('MOBILE_AESTHETIC_FN 在目标容器缺失时返回失败而非满分，防止静默放行', () => {
    const report = withMockDom(null, () => MOBILE_AESTHETIC_FN('#missing-mobile-workspace'));
    expect(report.passed).toBe(false);
    expect(report.status).toBe('missing_target');
    expect(report.score).toBe(0);
    expect(report.issues.map((i: { ruleId: string }) => i.ruleId)).toContain('M-00-MISSING-TARGET');
  });

  it('MOBILE_AESTHETIC_FN 排除 section 内局部 header，不误判顶栏预算，且继续检查根容器直属字阶倒挂', () => {
    const rootWithSectionHeader = makeEl('div', {
      rect: { left: 0, top: 0, width: 375, height: 812 },
      children: [
        makeEl('header', {
          attrs: { class: 'cds-topbar' },
          rect: { left: 12, top: 0, width: 351, height: 52 },
        }),
        // 根容器直属字阶倒挂（h1=12px < p=20px），即使下方存在合规 section 也不得放行
        makeEl('h1', { text: '顶层小标题', style: { fontSize: '12px' }, rect: { left: 12, top: 64, width: 200, height: 18 } }),
        makeEl('p', { text: '超大异常正文', style: { fontSize: '20px' }, rect: { left: 12, top: 88, width: 260, height: 28 } }),
        makeEl('section', {
          rect: { left: 12, top: 150, width: 351, height: 200 },
          children: [
            makeEl('header', {
              rect: { left: 12, top: 160, width: 351, height: 32 },
              children: [
                makeEl('h3', { text: '内容区块标题', style: { fontSize: '15px' }, rect: { left: 12, top: 164, width: 180, height: 22 } }),
              ],
            }),
            makeEl('p', { text: '区块正常正文', style: { fontSize: '13px' }, rect: { left: 12, top: 200, width: 300, height: 20 } }),
          ],
        }),
      ],
    });

    const report = withMockDom(rootWithSectionHeader, () => MOBILE_AESTHETIC_FN('body'));
    const ids = report.issues.map((i: { ruleId: string }) => i.ruleId);
    expect(report.metrics.headerStackHeight).toBe(52);
    expect(ids).not.toContain('M-02-HEADER-BUDGET');
    expect(ids).toContain('M-04-TYPE-INVERSION');
  });

  it('MOBILE_AESTHETIC_FN 兼容安全区下移顶栏、长滚动页底部主 CTA 与不同几何 SVG 图标', () => {
    const moreH = makeEl('svg', {
      rect: { left: 280, top: 64, width: 16, height: 16 },
      children: [
        makeEl('circle', { attrs: { cx: '12', cy: '12', r: '1' } }),
        makeEl('circle', { attrs: { cx: '19', cy: '12', r: '1' } }),
        makeEl('circle', { attrs: { cx: '5', cy: '12', r: '1' } }),
      ],
    });
    const moreV = makeEl('svg', {
      rect: { left: 320, top: 64, width: 16, height: 16 },
      children: [
        makeEl('circle', { attrs: { cx: '12', cy: '12', r: '1' } }),
        makeEl('circle', { attrs: { cx: '12', cy: '5', r: '1' } }),
        makeEl('circle', { attrs: { cx: '12', cy: '19', r: '1' } }),
      ],
    });

    const tallInsetRoot = makeEl('div', {
      // 模拟长滚动页（高 2000，可视视口 812）且顶部有 56px 状态栏/安全区偏移
      rect: { left: 0, top: 0, width: 375, height: 2000 },
      children: [
        makeEl('header', {
          attrs: { class: 'cds-topbar' },
          rect: { left: 12, top: 56, width: 351, height: 64 },
          children: [
            makeEl('button', { rect: { left: 276, top: 70, width: 32, height: 32 }, children: [moreH] }),
            makeEl('button', { rect: { left: 316, top: 70, width: 32, height: 32 }, children: [moreV] }),
          ],
        }),
        makeEl('div', {
          attrs: { 'data-mobile-toolbar': '1' },
          rect: { left: 12, top: 120, width: 351, height: 60 },
        }),
        // 固定在 812 可视视口底部（y=720）的全宽 44 主 CTA，不应因 body 高 2000 被误判
        makeEl('button', {
          text: '确认保存',
          style: { fontSize: '14px' },
          rect: { left: 12, top: 720, width: 351, height: 44 },
        }),
      ],
    });

    const report = withMockDom(tallInsetRoot, () => MOBILE_AESTHETIC_FN('body'));
    const ids = report.issues.map((i: { ruleId: string }) => i.ruleId);
    expect(report.metrics.headerStackHeight).toBe(124);
    expect(ids).toContain('M-02-HEADER-BUDGET');
    expect(ids).not.toContain('M-02-DUPLICATE-ICON');
    expect(ids).not.toContain('M-03-BLOATED-BUTTON');
  });

  it('MOBILE_AESTHETIC_FN 精准拦截新增 M-07 双搜索框、M-08 折行页签与 M-09 多实心主 CTA', () => {
    const messyRoot = makeEl('div', {
      rect: { left: 0, top: 0, width: 375, height: 812 },
      children: [
        makeEl('header', {
          attrs: { class: 'cds-topbar' },
          rect: { left: 12, top: 0, width: 351, height: 48 },
        }),
        makeEl('input', {
          attrs: { type: 'search', placeholder: '搜索分支' },
          rect: { left: 12, top: 56, width: 351, height: 34 },
        }),
        makeEl('input', {
          attrs: { type: 'text', placeholder: '过滤名称 / 作者 / SHA' },
          rect: { left: 12, top: 100, width: 351, height: 34 },
        }),
        makeEl('div', {
          attrs: { role: 'tablist' },
          rect: { left: 12, top: 144, width: 351, height: 76 },
          children: [
            makeEl('button', { attrs: { role: 'tab' }, text: '全部环境', rect: { left: 12, top: 144, width: 100, height: 30 } }),
            makeEl('button', { attrs: { role: 'tab' }, text: '发布记录', rect: { left: 120, top: 144, width: 100, height: 30 } }),
            makeEl('button', { attrs: { role: 'tab' }, text: '审批与追溯', rect: { left: 12, top: 184, width: 100, height: 30 } }),
          ],
        }),
        makeEl('button', { attrs: { class: 'bg-primary text-primary-foreground hover:bg-primary-hover' }, text: '发布环境 A', rect: { left: 240, top: 320, width: 110, height: 34 } }),
        makeEl('button', { attrs: { class: 'bg-primary text-primary-foreground' }, text: '发布环境 B', rect: { left: 240, top: 520, width: 110, height: 34 } }),
      ],
    });

    const report = withMockDom(messyRoot, () => MOBILE_AESTHETIC_FN('body'));
    const ids = report.issues.map((i: { ruleId: string }) => i.ruleId);
    expect(report.passed).toBe(false);
    expect(ids).toContain('M-07-DOUBLE-SEARCH');
    expect(ids).toContain('M-08-WRAPPED-TABS');
    expect(ids).toContain('M-09-MULTI-PRIMARY-CTA');

    // 纵向 TabsList（flex-col）与半透明软底按钮（bg-primary/10）不应误报
    const verticalSafeRoot = makeEl('div', {
      rect: { left: 0, top: 0, width: 375, height: 812 },
      children: [
        makeEl('div', {
          attrs: { role: 'tablist' },
          style: { flexDirection: 'column' },
          rect: { left: 12, top: 56, width: 180, height: 120 },
          children: [
            makeEl('button', { attrs: { role: 'tab' }, text: '总览', rect: { left: 12, top: 56, width: 180, height: 34 } }),
            makeEl('button', { attrs: { role: 'tab' }, text: '更新', rect: { left: 12, top: 96, width: 180, height: 34 } }),
          ],
        }),
        makeEl('button', { attrs: { class: 'bg-primary/10 text-primary' }, text: '发布 A（轻底）', rect: { left: 240, top: 240, width: 110, height: 34 } }),
        makeEl('button', { attrs: { class: 'bg-primary/15 text-primary' }, text: '发布 B（轻底）', rect: { left: 240, top: 320, width: 110, height: 34 } }),
        makeEl('button', { attrs: { class: 'bg-primary text-primary-foreground' }, text: '唯一主操作', rect: { left: 240, top: 400, width: 110, height: 34 } }),
      ],
    });
    const safeReport = withMockDom(verticalSafeRoot, () => MOBILE_AESTHETIC_FN('body'));
    const safeIds = safeReport.issues.map((i: { ruleId: string }) => i.ruleId);
    expect(safeIds).not.toContain('M-08-WRAPPED-TABS');
    expect(safeIds).not.toContain('M-09-MULTI-PRIMARY-CTA');
  });

  it('全仓公共移动端底座 SSOT 与 MAP / CDS / LLMGW 三系统规范严格同源', () => {
    const commonRules = fs.readFileSync(path.join(REPO, '.design/mobile-common/rules.md'), 'utf-8');
    expect(commonRules).toContain('M-01');
    expect(commonRules).toContain('M-11');
    expect(commonRules).toContain('BRD-F7D9AE');

    const commonTokens = JSON.parse(fs.readFileSync(path.join(REPO, '.design/mobile-common/tokens.json'), 'utf-8'));
    expect(commonTokens.benchmarkBoard?.boardId).toBe('BRD-F7D9AE');
    expect(commonTokens.benchmarkBoard?.sheetCount).toBe(7);
    expect(commonTokens.automatedGuard?.maxScore).toBe(9);
    expect(commonTokens.appliesTo).toEqual(['FW-CDS-UI', 'FW-MAP-ADMIN', 'FW-LLMGW']);

    const cdsRules = fs.readFileSync(path.join(REPO, '.design/cds-public-v3/rules.md'), 'utf-8');
    expect(cdsRules).toContain('.design/mobile-common/rules.md');
    expect(cdsRules).toContain('.cds-touch-target');

    const mapRules = fs.readFileSync(path.join(REPO, '.design/map-admin/rules.md'), 'utf-8');
    expect(mapRules).toContain('.design/mobile-common/rules.md');

    const llmgwRules = fs.readFileSync(path.join(REPO, '.design/llmgw-console/rules.md'), 'utf-8');
    expect(llmgwRules).toContain('.design/mobile-common/rules.md');
    expect(llmgwRules).toContain('G-11');

    const cdsTokens = JSON.parse(fs.readFileSync(path.join(REPO, '.design/cds-public-v3/tokens.json'), 'utf-8'));
    expect(cdsTokens.mobileCommonRef).toBe('.design/mobile-common/tokens.json');
    const mapTokens = JSON.parse(fs.readFileSync(path.join(REPO, '.design/map-admin/tokens.json'), 'utf-8'));
    expect(mapTokens.mobileCommonRef).toBe('.design/mobile-common/tokens.json');

    const mobileRule = fs.readFileSync(path.join(REPO, '.claude/rules/mobile-first-density.md'), 'utf-8');
    expect(mobileRule).toContain('prd-admin/src/**/*.tsx');
    expect(mobileRule).toContain('cds/web/src/**/*.tsx');
    expect(mobileRule).toContain('llmgw/web/src/**/*.tsx');
    expect(mobileRule).toContain('.design/mobile-common/rules.md');
  });

  it('全仓规范、规则、技能与 CSS 原语保持同步（.cds-touch-target + R-07 + mobile-first-density + DesignFramework 标本）', () => {
    const borderlessCss = fs.readFileSync(path.join(REPO, 'cds/web/src/styles/cds-borderless-surface.css'), 'utf-8');
    expect(borderlessCss).toContain(':where(.cds-touch-target)');
    expect(borderlessCss).toContain('.cds-touch-target::after');
    expect(borderlessCss).toContain(".cds-touch-target:is(:disabled, [aria-disabled='true'])::after");
    expect(borderlessCss).not.toContain('pointer-events: auto');
    expect(borderlessCss).toContain('--cds-touch-min: 3.25rem');
    expect(borderlessCss).toContain('--cds-touch-min: 3.4375rem');
    expect(borderlessCss).toContain('--cds-touch-min: 2.75rem');
    expect(borderlessCss).toContain('min-height: 2.5rem');

    const fwCss = fs.readFileSync(path.join(REPO, 'cds/web/src/pages/design-workspace/design-framework-v2.css'), 'utf-8');
    expect(fwCss).toContain('.fw2-mobile-demo-icon svg');
    expect(fwCss).toContain('width: 1.25rem');

    const rulesMd = fs.readFileSync(path.join(REPO, '.design/cds-public-v3/rules.md'), 'utf-8');
    expect(rulesMd).toContain('R-07 窄屏的可达性与移动端规范');
    expect(rulesMd).toContain('.cds-touch-target');
    expect(rulesMd).toContain('BRD-F7D9AE');

    const tokensJson = JSON.parse(fs.readFileSync(path.join(REPO, '.design/cds-public-v3/tokens.json'), 'utf-8'));
    expect(tokensJson.mobileStandards?.benchmarkBoardId).toBe('BRD-F7D9AE');
    expect(tokensJson.mobileStandards?.spacingLadder).toEqual([4, 8, 12, 16]);

    const mobileRule = fs.readFileSync(path.join(REPO, '.claude/rules/mobile-first-density.md'), 'utf-8');
    expect(mobileRule).toContain('cds/web/src/**/*.tsx');
    expect(mobileRule).toContain('MOBILE_AESTHETIC_FN');

    const contrastSkill = fs.readFileSync(path.join(REPO, '.claude/skills/cds-contrast/SKILL.md'), 'utf-8');
    expect(contrastSkill).toContain('全仓移动端公共公约');
    expect(contrastSkill).toContain('BRD-F7D9AE');

    const fwTsx = fs.readFileSync(path.join(REPO, 'cds/web/src/pages/design-workspace/DesignFramework.tsx'), 'utf-8');
    expect(fwTsx).toContain('fw2-mobile-standards-specimen');
    expect(fwTsx).toContain('fw2-mobile-system-specialties');
    expect(fwTsx).toContain('toggle-mobile-inspect');
    expect(fwTsx).toContain('mobile-benchmark-board-link');
  });
});
