// 页面骨架（SSOT）——「一个页面长什么样」由这里规定，页面不再各搭各的。
//
// 此前控制台里同时存在至少三套页头（.lg-page-heading / .lg-logs-heading / 各页自写的
// icon+标题 flex 行），四个页面还各自用了不同的居中宽度（1040 / 1060 / 1080 / 1180）。
// 同一层级的东西长得不一样，就是「手工拼凑感」的来源。
//
// 规则见 doc/rule.platform.llm-gateway.console-design-tonality.md 原则 6 / 7：
//   - 容器一律贴边全宽；可读宽度作用在**段落**（--measure）与**表单列**（.lg-form-grid）上，
//     而不是把整个页面居中。
//   - 每页副标题 1 句、正文段落 ≤2 段；超出的解释走四个出口：
//     HelpPopover（字段旁的 ?）/ 空状态 / DetailsBlock（默认收起）/ TutorialLink（外链教程）。
//
// 重要不变量（改这里之前先读）：
//   PageShell / PageBody / PageHeader 必须**透明、无边框**。
//   e2e/llmgw-layout-drift.mjs 的 headingBoxed 会从 h1 向上走 4 层，命中任何边框或非透明
//   底色就判定「标题被卡片包住」——给这几个容器加一句 background 会让 8 条被测路由同时漂移。
import { useRef, useState } from 'react';
import type { CSSProperties, ReactNode } from 'react';
import { Link, useLocation } from 'react-router-dom';
import { useAuth } from '@/lib/auth';
import { canOpenTutorials, resolveTutorialHref, usePlatformMapHome } from '@/lib/mapNavigation';
import { BODY_TEXT, HINT_TEXT } from '@/lib/typography';

const cx = (...parts: (string | undefined | false)[]) => parts.filter(Boolean).join(' ');

/** 页面根：占满内容区、自己不滚动，滚动交给 PageBody。 */
export function PageShell({ children, className }: { children: ReactNode; className?: string }) {
  return <div className={cx('lg-page-shell', className)}>{children}</div>;
}

/**
 * 页头：复用既有的 .lg-page-heading（theme.css 已把 h1 与 p 绑到字阶 SSOT，
 * 且该类无边框无底色，正合上面的 headingBoxed 不变量）。
 *
 * 刻意**不提供 eyebrow**——风格调性规则原则 1 明令「没有副标题层，没有 eyebrow 小标签」。
 * 页面要交代的身份信息请放进 summary（标题下一排小字），而不是标题上方再加一层。
 */
export function PageHeader({ title, subtitle, summary, actions }: {
  title: ReactNode;
  /** 一句话。多于一句请挪进 DetailsBlock 或 HelpPopover。 */
  subtitle?: ReactNode;
  /** 标题下的一排汇总小字，例如「团队 3 · 成员 12 · 密钥 5」。 */
  summary?: ReactNode;
  actions?: ReactNode;
}) {
  return (
    <header className="lg-page-heading">
      <div>
        <h1>{title}</h1>
        {subtitle ? <p>{subtitle}</p> : null}
        {summary ? <p className="lg-summary-strip">{summary}</p> : null}
      </div>
      {actions ? <div className="lg-page-actions">{actions}</div> : null}
    </header>
  );
}

/** 独立的汇总指标条（页头之外也要用一排小字时）。 */
export function SummaryStrip({ children }: { children: ReactNode }) {
  return <p className="lg-summary-strip">{children}</p>;
}

/** 内容区：唯一的滚动容器。 */
export function PageBody({ children, className }: { children: ReactNode; className?: string }) {
  return <div className={cx('lg-page-body', className)}>{children}</div>;
}

/** 正文段落：宽度受 --measure 约束，不随屏幕一起变宽。 */
export function Prose({ children, style }: { children: ReactNode; style?: CSSProperties }) {
  return <p className="lg-prose" style={style}>{children}</p>;
}

/**
 * 表单栅格：列宽固定在 260~320px 且左对齐。
 * 用它替代 `repeat(auto-fit, minmax(N, 1fr))` —— 后者会让输入框跟着屏幕一起变宽，
 * 宽屏下一个 10 字段的表单会被拉成横贯全屏的长条。
 */
export function FormGrid({ children, style }: { children: ReactNode; style?: CSSProperties }) {
  return <div className="lg-form-grid" style={style}>{children}</div>;
}

/**
 * 最近的滚动/裁剪框：气泡是 absolute 定位，真正裁掉它的是最近的 overflow 祖先
 * （`.lg-page-shell` / `.lg-page-body` / `.lg-side-drawer-body`）以及视口边缘。
 * 纵横两向均与视口求交集，确保气泡无论贴右、贴左或贴底都不会被裁切。
 */
function nearestClipRect(node: HTMLElement): { top: number; bottom: number; left: number; right: number } {
  let top = 0;
  let bottom = window.innerHeight;
  let left = 0;
  let right = window.innerWidth;
  for (let el = node.parentElement; el; el = el.parentElement) {
    const cs = getComputedStyle(el);
    const clipsY = cs.overflowY === 'auto' || cs.overflowY === 'scroll' || cs.overflowY === 'hidden' || cs.overflowY === 'clip';
    const clipsX = cs.overflowX === 'auto' || cs.overflowX === 'scroll' || cs.overflowX === 'hidden' || cs.overflowX === 'clip';
    if (clipsY || clipsX) {
      const r = el.getBoundingClientRect();
      if (clipsY) {
        top = Math.max(top, r.top);
        bottom = Math.min(bottom, r.bottom);
      }
      if (clipsX) {
        left = Math.max(left, r.left);
        right = Math.min(right, r.right);
      }
    }
  }
  return { top, bottom, left, right };
}

/**
 * 向下展开会被裁掉、且向上更宽裕时才翻转。纯判定，无副作用。
 * 抽出来是为了让「什么时候翻」这件事有个能一眼读懂的地方，而不是散在事件处理里。
 */
export function shouldFlipHelpUp(opts: {
  triggerTop: number; triggerBottom: number;
  clipTop: number; clipBottom: number;
  panelHeight: number; gap?: number;
}): boolean {
  const need = opts.panelHeight + (opts.gap ?? 12);
  const below = opts.clipBottom - opts.triggerBottom;
  const above = opts.triggerTop - opts.clipTop;
  return below < need && above > below;
}

/**
 * 横向贴边保护：优先遵循 preferred，但若该侧会越过裁剪框或视口边界且另一侧更宽裕，
 * 自动翻转（桌面右上角 ? 向左展开防右侧裁切，移动端折行到左上角时自动向右展开防左侧裁切）。
 */
export function resolveHelpAlign(opts: {
  preferred: 'start' | 'end';
  triggerLeft: number; triggerRight: number;
  clipLeft: number; clipRight: number;
  panelWidth: number; offset?: number;
}): 'start' | 'end' {
  const pad = opts.offset ?? 8;
  const startFits = opts.triggerLeft - pad >= opts.clipLeft && opts.triggerLeft - pad + opts.panelWidth <= opts.clipRight;
  const endFits = opts.triggerRight + pad <= opts.clipRight && opts.triggerRight + pad - opts.panelWidth >= opts.clipLeft;
  if (opts.preferred === 'end') {
    if (endFits) return 'end';
    if (startFits) return 'start';
    return (opts.triggerRight - opts.clipLeft) >= (opts.clipRight - opts.triggerLeft) ? 'end' : 'start';
  }
  if (startFits) return 'start';
  if (endFits) return 'end';
  return (opts.clipRight - opts.triggerLeft) >= (opts.triggerRight - opts.clipLeft) ? 'start' : 'end';
}

/**
 * 出口一：字段旁的 ?。用来收纳「这个字段怎么填 / 这几个选项什么区别」。
 *
 * `align` 指定优先展开方向；打开时按触发点与容器/视口边界自动翻转纵横方向，
 * 避免在桌面右上角被右边缘裁切，或在移动端折行贴左时被左边缘裁切。
 */
export function HelpPopover({ label, align = 'start', children }: {
  label: string;
  align?: 'start' | 'end';
  children: ReactNode;
}) {
  const ref = useRef<HTMLDetailsElement>(null);
  const [up, setUp] = useState(false);
  const [resolvedAlign, setResolvedAlign] = useState<'start' | 'end'>(align);
  const onToggle = () => {
    const el = ref.current;
    if (!el?.open) {
      setUp(false);
      setResolvedAlign(align);
      return;
    }
    const trigger = el.querySelector('summary');
    const panel = el.querySelector('div');
    if (!trigger || !panel) return;
    const t = trigger.getBoundingClientRect();
    const clip = nearestClipRect(el);
    const panelEl = panel as HTMLElement;
    setUp(shouldFlipHelpUp({
      triggerTop: t.top, triggerBottom: t.bottom,
      clipTop: clip.top, clipBottom: clip.bottom,
      panelHeight: panelEl.offsetHeight,
    }));
    setResolvedAlign(resolveHelpAlign({
      preferred: align,
      triggerLeft: t.left, triggerRight: t.right,
      clipLeft: clip.left, clipRight: clip.right,
      panelWidth: panelEl.offsetWidth || 288,
    }));
  };
  return (
    <details
      ref={ref}
      onToggle={onToggle}
      className={cx(
        'lg-help-popover',
        resolvedAlign === 'end' && 'lg-help-popover--end',
        up && 'lg-help-popover--up',
      )}
    >
      <summary aria-label={`${label}说明`}>?</summary>
      <div role="note">{children}</div>
    </details>
  );
}

/** 出口三：默认收起的「工作原理」。内容区透明无边框，不进「卡片内边距种类」计数。 */
export function DetailsBlock({ title = '工作原理', children }: { title?: string; children: ReactNode }) {
  return (
    <details className="lg-explainer">
      <summary>
        <svg className="lg-explainer-caret" width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><path d="m9 18 6-6-6-6" /></svg>
        {title}
      </summary>
      <div>{children}</div>
    </details>
  );
}

/**
 * 出口四：深链到《模型网关权威教程》对应章节。
 *
 * 只有 MAP 身份且角色够的用户才能打开知识库；其余用户回落到站内学习中心。
 * **绝不渲染死链，也绝不渲染成什么都没有**——否则「想深读的人」在这一档直接断掉。
 */
export function TutorialLink({ chapter, children = '查看教程' }: { chapter?: string; children?: ReactNode }) {
  const { user, tenant } = useAuth();
  const location = useLocation();
  // 订阅权威 MAP 地址：它到达时这条深链要跟着重算（兜底在长预览域名下算不对）。
  usePlatformMapHome();
  const arrow = (
    <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><path d="M7 17 17 7" /><path d="M7 7h10v10" /></svg>
  );
  // 回落到站内学习中心时必须走 router Link：同源部署下 basename 是 `/llmgw`，
  // 裸 <a href="/learn"> 会跳到 MAP 应用的 /learn 而不是控制台的（Codex P2）。
  if (!canOpenTutorials(user, tenant)) {
    // 已经站在 /learn 上时**不能**再渲染指向 /learn 的链接：点了什么都不会发生，
    // 而这一页的详细解释在 v1.2 迁移里已经收进深链教程，用户就此断在死链上（Codex P2）。
    // 死链和空白都比一句实话差 —— 直接说清为什么拿不到，以及需要什么身份。
    if (location.pathname.replace(/\/+$/, '') === '/learn') {
      return <span style={HINT_TEXT}>完整教程需 MAP 管理员身份</span>;
    }
    return (
      <Link className="lg-tutorial-link" to="/learn" style={BODY_TEXT}>
        {children}
        {arrow}
      </Link>
    );
  }
  // 用 router 的 location（已按 basename 削过）而不是 window.location.pathname，
  // 两个调用方从此同一口径；resolveTutorialHref 内部的 stripConsoleBase 是幂等的。
  const href = resolveTutorialHref(location.pathname, { chapter });
  return (
    <a className="lg-tutorial-link" href={href} style={BODY_TEXT}>
      {children}
      {arrow}
    </a>
  );
}
