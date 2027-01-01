#!/usr/bin/env python3
"""CDS《设计》验收账本视图生成器（1:1 像素级对齐 DesignQuestionView.tsx 与 design-question-view.css）。

核心目标：
1. 顶部视频以下区域完全对齐 CDS《设计》模块的验收页签（DSN-0E5D8912 V41）：
   「一个总数、分类、条目；每一类上面原理下面条目」，消灭九段八股表格与底部重复大图墙。
2. 支持验收方式子标签（总览 / 冒烟 / 对照图 / 历史易错 / 流程）、四步状态栏（列检查项 / 查 / 判定 / 易错清单）、
   结果筛选胶囊（全部 / 没通过 / 还没查 / 通过）、分组切换（按方式 / 按画面 / 按目标）、
   行内缩略图与点击展开左右双栏证据对照（含 0..1 归一化圈注框与跳至视频对应秒数）。
3. 零字重跳变、零合成层抗锯齿闪烁，原生支持 CDS 深色碳黑与浅色暖纸双主题。
"""

from __future__ import annotations

import html
import json
from pathlib import Path
import re
from urllib.parse import urlparse

_SVG_CHECK = (
    '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" '
    'stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">'
    '<polyline points="20 6 9 17 4 12"/></svg>'
)
_SVG_CHEVRON_DOWN = (
    '<svg class="dc-flip" viewBox="0 0 24 24" fill="none" stroke="currentColor" '
    'stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">'
    '<polyline points="6 9 12 15 18 9"/></svg>'
)
_SVG_CHEVRON_RIGHT = (
    '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" '
    'stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">'
    '<polyline points="9 18 15 12 9 6"/></svg>'
)

WAY_SPECS = [
    {
        "id": "smoke",
        "name": "冒烟",
        "ask": "打不打得开",
        "what": "打开目标页面与核心导航入口，不白屏、无 5xx 或未捕获异常，主要内容在合理时间内出现。",
        "how": [
            "按真实用户入口打开目标页面",
            "核对主框架、关键数据区与交互入口完整出现",
            "自动捕获控制台与同源接口零阻断报错",
        ],
        "pass": "隔离或线上环境正常打开，主要内容完整呈现且无阻断异常。",
        "who": "智能体实走取证 + 自动门禁核对",
    },
    {
        "id": "compare",
        "name": "对照图",
        "ask": "和设计稿长得一样吗",
        "what": "核对桌面端、独立触控移动端与深浅主题下的真实画面布局、对齐间距、层级与设计规范是否一致。",
        "how": [
            "在标准桌面与独立移动端视口分别实拍真实页面",
            "框出核心视觉区块与响应式排布重点",
            "先查布局与可读性，核对无截断、错位、闪烁或横向溢出",
        ],
        "pass": "版式与设计规范一致，关键视觉元素清晰可读，无溢出或遮挡。",
        "who": "智能体实拍比对 + 验收人复核",
    },
    {
        "id": "regress",
        "name": "历史易错",
        "ask": "以前出过错的地方",
        "what": "针对历史缺陷、边界条件与无编码器等环境降级场景逐项复测，防止修一处坏一处。",
        "how": [
            "复现历史问题或受限环境对应的触发条件",
            "核对修复后的行为与轻量降级提示符合预期",
        ],
        "pass": "历史缺陷不再复发，边界与降级态行为稳定可预测。",
        "who": "智能体回归取证",
    },
    {
        "id": "flow",
        "name": "流程",
        "ask": "一件事能不能从头做完",
        "what": "像真实用户一样，一步一步把整条业务链路走完，每一步对照预期与真实画面。",
        "how": [
            "写清角色与要完成的业务目标",
            "从入口开始一步一步点击操作（跨系统切换时跟踪上下文）",
            "每一步核对结果是否正确，圈注截图与实走录屏互证",
        ],
        "pass": "每一步看到的结果都与预期一致，有一处不符即判未通过。",
        "who": "智能体走第一遍并留存实走视频，人工与机器共同判定",
    },
]
WAY_BY_ID = {w["id"]: w for w in WAY_SPECS}

DESIGN_LEDGER_CSS = """
/* ── CDS《设计》验收账本统一设计语言（1:1 对齐 design-question-view.css）── */
:root{
  --bg:#f4f2ec;--surface:#fcfbf8;--soft:rgba(28,25,23,.055);--soft-2:rgba(28,25,23,.095);
  --ink:#18181b;--ink-2:#3f3f46;--ink-3:#71717a;--line:rgba(28,25,23,.10);
  --accent:#ea580c;--pass:#10b981;--warn:#d97706;--fail:#dc2626;
  --pass-soft:rgba(16,185,129,.12);--warn-soft:rgba(217,119,6,.12);--fail-soft:rgba(220,38,38,.11);
  --shade:0 12px 32px rgba(24,24,27,.12);
  --dw-pane:#fcfbf8;--dw-sunken:#ece9e0;--dw-line:rgba(28,25,23,.10);
  --dw-ink:#18181b;--dw-muted:#71717a;--dw-primary:#ea580c;--dw-ok:#10b981;--dw-ok-ink:#059669;--dw-bad:#dc2626;
  --dw-stage-bg:#0d1016;--rail-w:252px;--vw-pinned-offset:0px;
}
@media(prefers-color-scheme:dark){:root:not([data-theme="light"]){
  --bg:#0d0f12;--surface:#14161a;--soft:rgba(255,255,255,.055);--soft-2:rgba(255,255,255,.095);
  --ink:#f3f4f6;--ink-2:#d1d5db;--ink-3:#9ca3af;--line:rgba(255,255,255,.085);
  --accent:#f97316;--pass:#10b981;--warn:#f59e0b;--fail:#ef4444;
  --pass-soft:rgba(16,185,129,.15);--warn-soft:rgba(245,158,11,.15);--fail-soft:rgba(239,68,68,.15);
  --shade:0 14px 36px rgba(0,0,0,.55);
  --dw-pane:#14161a;--dw-sunken:#1b1e25;--dw-line:rgba(255,255,255,.085);
  --dw-ink:#f3f4f6;--dw-muted:#9ca3af;--dw-primary:#f97316;--dw-ok:#10b981;--dw-ok-ink:#34d399;--dw-bad:#f87171;
}}
:root[data-theme="dark"]{
  color-scheme:dark;
  --bg:#0d0f12;--surface:#14161a;--soft:rgba(255,255,255,.055);--soft-2:rgba(255,255,255,.095);
  --ink:#f3f4f6;--ink-2:#d1d5db;--ink-3:#9ca3af;--line:rgba(255,255,255,.085);
  --accent:#f97316;--pass:#10b981;--warn:#f59e0b;--fail:#ef4444;
  --pass-soft:rgba(16,185,129,.15);--warn-soft:rgba(245,158,11,.15);--fail-soft:rgba(239,68,68,.15);
  --shade:0 14px 36px rgba(0,0,0,.55);
  --dw-pane:#14161a;--dw-sunken:#1b1e25;--dw-line:rgba(255,255,255,.085);
  --dw-ink:#f3f4f6;--dw-muted:#9ca3af;--dw-primary:#f97316;--dw-ok:#10b981;--dw-ok-ink:#34d399;--dw-bad:#f87171;
}
:root[data-theme="light"]{color-scheme:light}
html,body{-webkit-font-smoothing:antialiased;-moz-osx-font-smoothing:grayscale;text-rendering:optimizeLegibility}
@media(min-width:781px){
  .layout{display:grid;grid-template-columns:minmax(0,1fr) var(--rail-w);max-width:1680px;min-height:100vh;margin:0 auto}
  html[data-rail-collapsed="true"] .layout{grid-template-columns:minmax(0,1fr)}
  main{padding:0 16px 72px 18px}
  html[data-rail-collapsed="true"] main{padding:0 14px 72px 14px}
  body.video-is-pinned main{padding-bottom:180px}
  aside#report-navigation{display:block;position:sticky;top:0;height:100vh;overflow-y:auto;scrollbar-width:none;padding:12px 12px 24px 10px;border-left:1px solid var(--dw-line);background:color-mix(in srgb,var(--dw-pane) 76%,var(--bg))}
  html[data-rail-collapsed="true"] #report-navigation{display:none}
  aside#report-navigation::-webkit-scrollbar{width:0;height:0}
  .to-top{right:calc(var(--rail-w) + 18px);bottom:20px}
  html[data-rail-collapsed="true"] .to-top{right:18px}
}
@media(min-width:1160px){
  :root{--rail-w:272px}
  .layout{grid-template-columns:minmax(0,1fr) var(--rail-w)}
  main{padding:0 20px 72px 22px}
  html[data-rail-collapsed="true"] main{padding:0 18px 72px 18px}
  aside#report-navigation{padding:14px 16px 24px 12px}
}
.side-tabs{position:sticky;top:0;z-index:6;background:var(--dw-sunken);border:1px solid var(--dw-line);padding:3px;border-radius:9px;margin:0 0 8px}
.side-tab{font-size:12.5px;font-weight:500;padding:5px 10px;border-radius:6px;color:var(--dw-muted)}
.side-tab.active{background:var(--dw-pane);color:var(--dw-ink);font-weight:600}
.side-rail-hint{margin:0 0 8px;padding:0 4px;font-size:11.5px;line-height:1.45;color:var(--dw-muted)}
.evidence-nav{gap:6px}
.evidence-nav a{grid-template-columns:92px minmax(0,1fr);gap:10px;padding:7px 8px;border-radius:9px;border:1px solid transparent;background:color-mix(in srgb,var(--dw-pane) 55%,transparent);transition:background .12s ease,border-color .12s ease}
.evidence-nav a:hover{background:var(--dw-pane);border-color:var(--dw-line)}
.evidence-nav a.is-current{background:color-mix(in srgb,var(--dw-primary) 12%,var(--dw-pane));border-color:color-mix(in srgb,var(--dw-primary) 46%,transparent);color:var(--dw-ink)}
body:not([data-stage-view="image"]) .evidence-nav a.is-video-sync:not(.is-current){background:var(--pass-soft);border-color:color-mix(in srgb,var(--dw-ok) 40%,transparent);color:var(--dw-ink)}
.evidence-nav .nav-thumb{width:92px;height:58px;border-radius:6px;border:1px solid var(--dw-line);background:var(--dw-sunken)}
.nav-copy span{display:flex;align-items:center;gap:6px;font-size:11.5px;font-weight:600;color:var(--dw-muted)}
.nav-copy span b.nav-time{padding:0 5px;border-radius:4px;background:var(--soft-2);color:var(--dw-primary);font-family:var(--mono);font-size:10.5px;font-weight:600}
body:not([data-stage-view="image"]) .evidence-nav a.is-video-sync .nav-copy span b.nav-time{background:var(--pass-soft);color:var(--dw-ok-ink)}
.nav-copy small{margin-top:2px;font-size:12px;line-height:1.42;color:var(--dw-ink)}
.section-nav{gap:10px}
.nav-group{display:grid;gap:4px}
.nav-group-head{display:flex;align-items:center;justify-content:space-between;padding:2px 6px 2px;font-size:11px;font-weight:600;letter-spacing:.03em;color:var(--dw-muted)}
.nav-group-head small{font-weight:500;font-variant-numeric:tabular-nums;color:var(--dw-muted)}
.section-nav-item{display:flex;align-items:center;justify-content:space-between;gap:8px;padding:7px 9px;border-radius:8px;border:1px solid transparent;background:color-mix(in srgb,var(--dw-pane) 58%,transparent);color:var(--dw-ink);font-size:12.5px;line-height:1.42;text-decoration:none;transition:background .12s ease,border-color .12s ease}
.section-nav-item:hover{background:var(--dw-pane);border-color:var(--dw-line)}
.section-nav-item.is-current{background:color-mix(in srgb,var(--dw-primary) 12%,var(--dw-pane));border-color:color-mix(in srgb,var(--dw-primary) 44%,transparent);color:var(--dw-ink);font-weight:600}
.section-nav-item.is-sub{margin-left:12px;padding:5px 9px;font-size:12px;border-left:2px solid var(--dw-line);border-top-left-radius:3px;border-bottom-left-radius:3px}
.section-nav-item>span{display:flex;align-items:baseline;gap:7px;min-width:0;flex:1}
.section-nav-item>span>b.nav-title-text{font-weight:500;color:var(--dw-ink);overflow:hidden;display:-webkit-box;-webkit-box-orient:vertical;-webkit-line-clamp:2}
.section-nav-item.is-current>span>b.nav-title-text{font-weight:600}
.section-nav-item>span small{display:inline-flex;align-items:center;justify-content:center;flex-shrink:0;min-width:24px;padding:1px 5px;border-radius:5px;background:var(--soft-2);color:var(--dw-muted);font-family:var(--mono);font-size:10.5px;font-weight:600;line-height:1.35}
.section-nav-item.is-current>span small{background:color-mix(in srgb,var(--dw-primary) 20%,transparent);color:var(--dw-primary)}
.section-nav-badge{flex-shrink:0;padding:1px 7px;border-radius:999px;background:var(--soft-2);color:var(--dw-muted);font-size:11px;font-style:normal;font-weight:600;font-variant-numeric:tabular-nums}
.section-nav-badge.fail{background:var(--fail-soft);color:var(--dw-bad)}
.section-nav-badge.risk{background:var(--warn-soft);color:var(--warn)}
.section-nav-badge.gap{background:var(--soft-2);color:var(--dw-muted)}
.section-nav-badge.ok{background:var(--pass-soft);color:var(--dw-ok-ink)}
.nav-appendix{border:1px solid var(--dw-line);border-radius:9px;background:color-mix(in srgb,var(--dw-pane) 42%,transparent);overflow:hidden}
.nav-appendix>summary{display:flex;align-items:center;justify-content:space-between;padding:8px 10px;cursor:pointer;font-size:12px;font-weight:600;color:var(--dw-muted);list-style:none;user-select:none}
.nav-appendix>summary::-webkit-details-marker{display:none}
.nav-appendix>summary small{font-size:11px;font-weight:500;color:var(--dw-muted)}
.nav-appendix>summary:hover{color:var(--dw-ink);background:var(--soft)}
.nav-appendix[open]>summary{border-bottom:1px solid var(--dw-line);color:var(--dw-ink)}
.nav-appendix-body{display:grid;gap:4px;padding:6px}
@media(max-width:780px){
  aside#report-navigation{max-height:none;border-bottom:1px solid var(--dw-line);background:var(--dw-pane)}
  #report-navigation .side-panel{max-height:none}
}
/* 沙箱外链兜底浮层（严格遵循浅深双主题令牌，白天浅底深字、夜间深底亮字） */
.dc-ext-popover{position:fixed;right:20px;bottom:20px;z-index:260;display:grid;gap:8px;width:min(440px,calc(100vw - 32px));padding:13px 15px;border:1px solid var(--dw-line);border-radius:11px;background:var(--dw-pane);color:var(--dw-ink);box-shadow:var(--shade)}
.dc-ext-popover[hidden]{display:none}
.dc-ext-head{display:flex;align-items:center;justify-content:space-between;gap:8px}
.dc-ext-pill{display:inline-flex;align-items:center;padding:2px 8px;border-radius:6px;background:var(--pass-soft);color:var(--dw-ok-ink);font-size:11.5px;font-weight:600}
.dc-ext-close{padding:2px 8px;border-radius:6px;background:var(--soft);color:var(--dw-muted);font-size:12px}
.dc-ext-tip{margin:0;font-size:12.5px;line-height:1.5;color:var(--dw-muted)}
.dc-ext-row{display:flex;gap:6px;align-items:center}
.dc-ext-input{flex:1;min-width:0;padding:6px 9px;border:1px solid var(--dw-line);border-radius:7px;background:var(--dw-sunken);color:var(--dw-ink);font:12px/1.4 var(--mono)}
.dc-ext-copy{flex-shrink:0;padding:6px 11px;border:1px solid color-mix(in srgb,var(--dw-primary) 42%,var(--dw-line));border-radius:7px;background:color-mix(in srgb,var(--dw-primary) 12%,var(--dw-pane));color:var(--dw-primary);font-size:12px;font-weight:600}
/* 首屏极限单行 38px 紧凑顶栏：结论/指标/待拍板/视图/侧栏开关一行收口，把最大面积留给视频舞台 */
.hero{padding:6px 0 6px}
.hero-top{position:relative;display:flex;flex-wrap:wrap;gap:5px 7px;align-items:center;min-height:36px;padding:4px 8px;border-radius:10px;border:1px solid var(--dw-line);background:var(--dw-pane)}
.badge{display:inline-flex;align-items:center;height:24px;padding:0 9px;border-radius:6px;font-size:12px;font-weight:700;line-height:1;white-space:nowrap;flex-shrink:0}
.hero-top .metric-grid{display:flex;flex-wrap:wrap;gap:4px;margin:0;align-items:center;flex:0 1 auto;min-width:0;max-width:100%}
.metric{display:inline-flex;align-items:center;gap:4px;height:24px;padding:0 7px;border-radius:6px;border:0;background:var(--dw-sunken);color:var(--dw-muted);font-size:11.5px;line-height:1;text-decoration:none;white-space:nowrap;transition:background .12s ease,color .12s ease}
.metric:hover{background:var(--soft-2);color:var(--dw-ink)}
.metric strong{font-size:12.5px;font-weight:700;font-variant-numeric:tabular-nums;color:var(--dw-ink)}
.metric.is-pass strong{color:var(--dw-ok-ink)}
.metric.is-fail{background:var(--fail-soft)}
.metric.is-fail strong{color:var(--dw-bad)}
.metric.is-risk{background:var(--warn-soft)}
.metric.is-risk strong{color:var(--warn)}
.hero-top .lead{flex:1 1 180px;min-width:0;margin:0;font-size:13px;line-height:1.35;color:var(--dw-ink);font-weight:500;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.hero-pending{position:static;flex-shrink:0}
.hero-pending>summary{list-style:none;display:inline-flex;align-items:center;gap:4px;height:24px;padding:0 8px;border-radius:999px;background:var(--warn-soft);color:var(--warn);font-size:11.5px;font-weight:600;line-height:1;white-space:nowrap;cursor:pointer;user-select:none}
.hero-pending>summary::-webkit-details-marker{display:none}
.hero-pending>summary:hover,.hero-pending[open]>summary{background:color-mix(in srgb,var(--warn) 22%,transparent)}
.hero-pending-pop{position:absolute;right:8px;top:calc(100% + 6px);z-index:92;width:min(380px,calc(100% - 16px));padding:10px 12px;border:1px solid color-mix(in srgb,var(--warn) 38%,var(--dw-line));border-radius:10px;background:var(--dw-pane);color:var(--dw-ink);box-shadow:var(--shade);display:grid;gap:6px}
.hero-pending-pop .lead.is-secondary{margin:0;font-size:12.5px;line-height:1.5;color:var(--dw-ink);white-space:normal;overflow:visible}
.hero-controls{display:inline-flex;flex-wrap:wrap;align-items:center;gap:5px;margin-left:auto;flex:0 1 auto;min-width:0;max-width:100%}
.hero-ctrl-btn{display:inline-flex;align-items:center;justify-content:center;gap:4px;height:26px;padding:0 8px;border:0;border-radius:6px;background:var(--dw-sunken);color:var(--dw-muted);font-size:12px;font-weight:500;line-height:1;white-space:nowrap;cursor:pointer;user-select:none;transition:background .12s ease,color .12s ease}
.hero-ctrl-btn:hover{color:var(--dw-ink);background:var(--soft-2)}
.hero-ctrl-btn[aria-pressed="true"]{background:color-mix(in srgb,var(--dw-primary) 16%,var(--dw-sunken));color:var(--dw-ink)}
@media(max-width:780px){[data-rail-toggle]{display:none}}
.hero-more{position:static}
.hero-more>summary{list-style:none}
.hero-more>summary::-webkit-details-marker{display:none}
.hero-more[open]>summary{background:var(--soft-2);color:var(--dw-ink)}
.hero-more-pop{position:absolute;right:8px;top:calc(100% + 6px);z-index:92;display:grid;gap:8px;width:max-content;min-width:252px;max-width:min(380px,calc(100% - 16px));padding:11px 13px;border:1px solid var(--dw-line);border-radius:10px;background:var(--dw-pane);color:var(--dw-ink);box-shadow:var(--shade)}
.hero-more-meta{display:flex;flex-wrap:wrap;align-items:center;gap:6px 10px;font-size:12px;color:var(--dw-muted)}
.hero-more-meta time{font-size:11.5px;color:var(--dw-muted);font-variant-numeric:tabular-nums}
.hero-more-pop .vw-vnote{white-space:normal;overflow:visible;text-overflow:clip;font-size:12px;line-height:1.45;color:var(--dw-muted);padding:6px 8px;border-radius:7px;background:var(--dw-sunken)}
.hero-more-lead{margin:0;padding:8px 10px;border-radius:7px;background:var(--dw-sunken);font-size:12.5px;line-height:1.5;color:var(--dw-ink)}
.hero-more-lead b{margin-right:6px;color:var(--dw-primary)}
.hero-more-actions{display:flex;flex-wrap:wrap;align-items:center;gap:6px;padding-top:8px;border-top:1px solid var(--dw-line)}
.hero-title-wrap{margin:6px 0 0}
html[data-title-masked="true"] .hero-title-wrap{position:absolute;width:1px;height:1px;margin:0;padding:0;overflow:hidden;clip-path:inset(50%);white-space:nowrap}
.title{margin:0;font-size:17px;font-weight:700;line-height:1.35;letter-spacing:-.01em}
.lead{margin:5px 0 0;font-size:13.5px;line-height:1.45;color:var(--dw-ink);font-weight:500}
.lead.is-secondary{margin-top:3px;font-size:12.5px;font-weight:400;color:var(--dw-muted)}
.lead b{margin-right:6px;color:var(--dw-primary)}
.lead-tag{display:inline-flex;align-items:center;margin-right:6px;padding:1px 5px;border-radius:4px;background:var(--dw-sunken);color:var(--dw-muted);font-style:normal;font-size:10.5px;font-weight:600;vertical-align:1px}
.dc-defect-pills{display:flex;flex-wrap:wrap;gap:6px;margin:0}
.dc-dpill{display:inline-flex;align-items:baseline;gap:5px;padding:2px 9px;border-radius:6px;border:1px solid var(--dw-line);background:var(--dw-sunken);color:var(--dw-muted);font-size:12px;font-variant-numeric:tabular-nums}
.dc-dpill b{font-size:13px;font-weight:700;color:var(--dw-ink)}
.dc-dpill.is-bad{border-color:color-mix(in srgb,var(--dw-bad) 38%,var(--dw-line));background:var(--fail-soft);color:var(--dw-bad)}
.dc-dpill.is-bad b{color:var(--dw-bad)}
.dc-dpill.is-warn{border-color:color-mix(in srgb,var(--warn) 38%,var(--dw-line));background:var(--warn-soft);color:var(--warn)}
.dc-dpill.is-warn b{color:var(--warn)}
.dc-dpill.is-gap b{color:var(--dw-ink)}
.dc-risk-pill{display:inline-flex;align-items:center;margin-inline-start:6px;padding:1px 6px;border-radius:5px;background:var(--warn-soft);color:var(--warn);font-size:11px;font-weight:600;vertical-align:middle}
.dc-shot.is-no-img{font-size:11px;font-weight:600;color:var(--dw-muted);text-align:center;line-height:1.2;padding:2px}
.theme-toggle{margin-left:0}
.hero-controls .view-switch,.hero-more-actions .view-switch{margin-left:0;display:inline-flex;align-items:center;gap:2px;height:26px;padding:2px;border-radius:6px;background:var(--dw-sunken);border:0;flex-shrink:0}
.hero-controls .view-switch button,.hero-more-actions .view-switch button{height:22px;padding:0 8px;border-radius:4px;border:0;background:transparent;color:var(--dw-muted);font-size:12px;font-weight:500;line-height:1;white-space:nowrap}
.hero-controls .view-switch button:hover,.hero-more-actions .view-switch button:hover{color:var(--dw-ink)}
.hero-controls .view-switch button.active,.hero-more-actions .view-switch button.active{background:var(--dw-pane);color:var(--dw-ink);box-shadow:0 1px 2px rgba(0,0,0,.08)}
/* 视频与大图同位双模满幅舞台：零多余顶栏、深色影院舞台底、底部唯一单轨控制条（消灭原生 controls 双条冲突） */
.viewer{margin:0 0 14px}
.vw-video-shell{position:relative;background:var(--dw-pane);border:1px solid var(--dw-line);border-radius:12px;overflow:visible}
.vw-vhead{display:none;flex-wrap:nowrap;align-items:center;gap:8px;height:36px;border-bottom:1px solid var(--dw-line);padding:0 10px;border-radius:12px 12px 0 0;background:var(--dw-pane)}
.vw-mode-tabs,.vw-rate-group{display:inline-flex;align-items:center;gap:2px;height:26px;padding:2px;border-radius:6px;background:var(--dw-sunken);border:0;flex-shrink:0}
.vw-mode-btn,.vw-rate-group button{display:inline-flex;align-items:center;justify-content:center;gap:4px;height:22px;padding:0 8px;border-radius:4px;border:0;background:transparent;color:var(--dw-muted);font-size:12px;font-weight:500;line-height:1;white-space:nowrap}
.vw-mode-btn:hover,.vw-rate-group button:hover{color:var(--dw-ink);background:transparent}
.vw-mode-btn.active,.vw-rate-group button.active{background:var(--dw-pane);color:var(--dw-ink);box-shadow:0 1px 2px rgba(0,0,0,.1)}
.vw-mode-btn small{font-size:11px;font-variant-numeric:tabular-nums;color:var(--dw-muted)}
.vw-vnote{color:var(--dw-muted);font-size:12px;min-width:0;flex:1;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.vw-vtools{display:inline-flex;flex-wrap:wrap;align-items:center;gap:5px;margin-left:auto;flex:0 1 auto;min-width:0;max-width:100%}
.vw-vtools>button{display:inline-flex;align-items:center;justify-content:center;height:26px;padding:0 8px;border-radius:6px;border:0;background:var(--dw-sunken);color:var(--dw-muted);font-size:12px;font-weight:500;line-height:1;white-space:nowrap}
.vw-vtools>button:hover{color:var(--dw-ink);background:var(--soft-2)}
.vw-vtools>button.active{background:color-mix(in srgb,var(--dw-primary) 16%,var(--dw-sunken));color:var(--dw-ink)}
.viewer[data-stage-mode="image"] [data-vw-video-only]{display:none}
.viewer:not([data-stage-mode="image"]) [data-vw-image-only]{display:none}
.vw-stage-deck{position:relative;height:clamp(280px,calc(100vh - 172px),740px);background:var(--dw-stage-bg);border-radius:11px 11px 0 0;overflow:hidden}
html[data-title-masked="true"] .vw-stage-deck{height:clamp(300px,calc(100vh - 138px),780px)}
.vw-vmedia{position:relative;width:100%;height:100%;background:var(--dw-stage-bg);transform:translateZ(0)}
.vw-vmedia video{width:100%;height:100%;max-height:none;background:var(--dw-stage-bg);object-fit:contain}
/* 全画面可点击播放/暂停（已移除原生 controls，底部零死区遮挡） */
.vw-video-hit{position:absolute;inset:0;z-index:4;display:flex;align-items:center;justify-content:center;width:100%;padding:0;border:0;background:transparent;cursor:pointer;outline:none}
.vw-video-hit:focus-visible{box-shadow:inset 0 0 0 2px var(--dw-primary)}
.vw-play-icon{display:inline-flex;align-items:center;justify-content:center;width:54px;height:54px;border-radius:999px;background:rgba(15,23,42,.72);border:1px solid rgba(255,255,255,.24);color:#f8fafc;box-shadow:0 8px 24px rgba(0,0,0,.42);opacity:0;transform:scale(.92);transition:opacity .18s ease,transform .18s ease,background .15s ease;pointer-events:none}
.vw-video-hit.is-paused .vw-play-icon{opacity:1;transform:scale(1)}
.vw-video-hit.is-paused:hover .vw-play-icon{background:rgba(15,23,42,.88);transform:scale(1.06)}
.vw-play-icon svg{width:22px;height:22px;margin-left:3px}
.vw-video-shell.is-pinned .vw-video-hit{inset:0}
.vw-video-shell.is-pinned .vw-play-icon{width:30px;height:30px}
.vw-video-shell.is-pinned .vw-play-icon svg{width:13px;height:13px;margin-left:2px}
/* 闲置段快进提示（柔和毛玻璃淡入淡出，禁止频繁闪烁抢视线） */
.vw-accel-badge{position:absolute;top:12px;right:12px;z-index:8;display:inline-flex;align-items:center;gap:6px;padding:4px 10px;border-radius:999px;background:rgba(15,23,42,.78);border:1px solid rgba(255,255,255,.16);color:#f1f5f9;font-size:12px;font-weight:500;line-height:1.2;pointer-events:none;box-shadow:0 4px 14px rgba(0,0,0,.26);opacity:0;transition:opacity .22s ease}
.vw-accel-badge.is-visible{opacity:1}
.vw-accel-badge svg{width:13px;height:13px;color:#cbd5e1;flex-shrink:0}
.vw-accel-badge strong{color:#f8fafc;font-weight:600;font-variant-numeric:tabular-nums}
.vw-accel-badge span{color:#cbd5e1;font-weight:400;font-size:11.5px}
.vw-image-layer{position:absolute;inset:0;z-index:8;display:flex;flex-direction:column;background:var(--dw-pane);opacity:0;pointer-events:none;transition:opacity .12s ease}
.viewer[data-stage-mode="image"] .vw-image-layer{opacity:1;pointer-events:auto}
.viewer[data-stage-mode="image"] .vw-vmedia{pointer-events:none}
.vw-image-layer .vw-stage{flex:1;min-height:0;height:auto;background:var(--dw-stage-bg)}
.vw-image-layer .vw-bar{flex-shrink:0;min-height:38px;padding:5px 12px;border-top:1px solid var(--dw-line);background:var(--dw-pane)}
.vw-image-layer .vw-cap{font-size:13px}
.vw-jump-video{display:inline-flex;align-items:center;height:26px;padding:0 10px;border:1px solid color-mix(in srgb,var(--dw-primary) 42%,var(--dw-line));border-radius:6px;background:color-mix(in srgb,var(--dw-primary) 10%,transparent);color:var(--dw-primary);font-size:12px;font-weight:500}
.vw-jump-video:hover{background:color-mix(in srgb,var(--dw-primary) 18%,transparent);color:var(--dw-primary)}
/* 视频双态同步讲解字幕坞（方案 A 默认：贴底轻浮半透明胶囊，不吃画幅，可一键开关） */
.vw-subtitle-dock{position:absolute;left:50%;bottom:14px;z-index:7;display:inline-flex;align-items:center;gap:9px;width:max-content;max-width:min(92%,820px);padding:6px 13px;border-radius:10px;background:rgba(11,14,20,.86);border:1px solid rgba(255,255,255,.16);box-shadow:0 8px 24px rgba(0,0,0,.44);backdrop-filter:blur(8px);color:#f8fafc;pointer-events:none;transform:translate3d(-50%,0,0);transition:opacity .12s ease}
.vw-subtitle-dock[hidden],.viewer.cc-off .vw-subtitle-dock{display:none}
.vw-sub-badge{flex-shrink:0;padding:2px 8px;border-radius:5px;font-size:11.5px;font-weight:600;line-height:1.35;white-space:nowrap;background:rgba(14,165,233,.24);color:#7dd3fc;border:1px solid rgba(56,189,248,.35)}
.vw-subtitle-dock[data-phase="verify"] .vw-sub-badge{background:rgba(16,185,129,.24);color:#6ee7b7;border-color:rgba(52,211,153,.38)}
.vw-subtitle-dock[data-status="fail"] .vw-sub-badge{background:rgba(239,68,68,.26);color:#fca5a5;border-color:rgba(248,113,113,.42)}
.vw-sub-text{font-size:13.5px;font-weight:500;line-height:1.45;color:#f8fafc;overflow:hidden;display:-webkit-box;-webkit-box-orient:vertical;-webkit-line-clamp:2}
/* 视频画面归一化标记框叠加层（当处于 verify 阶段且存在 marks 时辅助聚焦） */
.vw-marker-layer{position:absolute;inset:0;z-index:5;pointer-events:none;overflow:hidden}
.viewer.cc-off .vw-marker-layer{display:none}
.vw-marker-spot{position:absolute;border:2px dashed rgba(52,211,153,.72);border-radius:8px;box-shadow:0 0 0 2px rgba(16,185,129,.18);transition:all .14s ease}
.vw-marker-spot[data-status="fail"]{border-color:rgba(248,113,113,.85);box-shadow:0 0 0 2px rgba(239,68,68,.22)}
.vw-pinned-sub{display:none;align-items:center;gap:8px;padding:2px 0;font-size:12px;color:var(--dw-ink);min-width:0}
.vw-pinned-sub span{white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
/* 唯一单轨底部控制条（彩色分段进度条在上，播放/步进/时间/模式/倍速/字幕/常驻/全屏在一行收口） */
.vw-scrubber{position:relative;display:flex;flex-direction:column;gap:6px;padding:7px 10px 8px;background:var(--dw-pane);border-top:1px solid var(--dw-line);border-radius:0 0 11px 11px;flex-shrink:0}
.vw-scrubber-head{display:flex;align-items:center;justify-content:space-between;gap:8px;margin:0;font-size:12px;line-height:1.25;order:2;flex-wrap:wrap}
.vw-scrubber-nav{display:inline-flex;align-items:center;gap:5px;min-width:0;flex:1 1 200px}
.vw-play-btn{display:inline-flex;align-items:center;justify-content:center;width:28px;height:28px;padding:0;border:0;border-radius:999px;background:var(--dw-primary);color:#0f131a;flex-shrink:0;cursor:pointer;transition:transform .1s ease,filter .12s ease}
.vw-play-btn:hover{filter:brightness(1.08)}
.vw-play-btn:active{transform:scale(.95)}
.vw-play-btn svg{width:13px;height:13px;display:block}
.vw-play-btn svg[hidden]{display:none}
.vw-step-arrow{display:inline-flex;align-items:center;justify-content:center;width:22px;height:22px;padding:0;border:0;border-radius:5px;background:var(--dw-sunken);color:var(--dw-muted);font-size:14px;line-height:1;flex-shrink:0;cursor:pointer}
.vw-step-arrow:hover:not(:disabled){background:var(--soft-2);color:var(--dw-ink)}
.vw-step-arrow:disabled{opacity:.38;cursor:default}
.vw-scrubber-now{display:inline-flex;align-items:center;gap:6px;min-width:0;color:var(--dw-ink);font-weight:500}
.vw-scrubber-now b{display:inline-flex;align-items:center;justify-content:center;padding:1px 6px;border-radius:4px;background:color-mix(in srgb,var(--dw-primary) 14%,transparent);color:var(--dw-primary);font-family:var(--mono);font-size:11px;font-weight:700;flex-shrink:0}
.vw-scrubber-now span{overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.vw-scrubber-meta{display:inline-flex;align-items:center;gap:5px;flex:0 1 auto;min-width:0;max-width:100%;flex-wrap:wrap;justify-content:flex-end}
.vw-scrubber-fast-pill{display:inline-flex;align-items:center;gap:4px;padding:1px 7px;border-radius:999px;background:var(--dw-sunken);color:var(--dw-muted);font-size:11px;font-weight:500;white-space:nowrap}
.vw-scrubber-time{font-family:var(--mono);font-size:11.5px;color:var(--dw-muted);font-variant-numeric:tabular-nums;white-space:nowrap;margin-right:2px}
.vw-steps-menu{position:static;flex-shrink:0}
.vw-steps-trigger{list-style:none;display:inline-flex;align-items:center;gap:4px;height:26px;padding:0 8px;border:0;border-radius:6px;background:var(--dw-sunken);color:var(--dw-ink);font-size:12px;font-weight:500;cursor:pointer;user-select:none;white-space:nowrap}
.vw-steps-trigger::-webkit-details-marker{display:none}
.vw-steps-trigger:hover,.vw-steps-menu[open]>.vw-steps-trigger{background:var(--soft-2)}
.vw-steps-pop{position:absolute;right:8px;left:auto;bottom:calc(100% + 8px);z-index:95;width:min(340px,calc(100% - 16px));max-height:280px;overflow-y:auto;padding:6px;border:1px solid var(--dw-line);border-radius:10px;background:var(--dw-pane);box-shadow:var(--shade);display:grid;gap:3px}
.vw-step-pick{display:flex;align-items:center;gap:8px;width:100%;padding:6px 8px;border:1px solid transparent;border-radius:7px;background:transparent;color:var(--dw-ink);font-size:12px;text-align:left;cursor:pointer}
.vw-step-pick:hover{background:var(--dw-sunken)}
.vw-step-pick.is-active{background:color-mix(in srgb,var(--dw-primary) 12%,var(--dw-pane));border-color:color-mix(in srgb,var(--dw-primary) 40%,transparent)}
.vw-step-pick-no{flex-shrink:0;width:22px;font-family:var(--mono);font-size:11px;font-weight:700;color:var(--dw-muted)}
.vw-step-pick.is-active .vw-step-pick-no{color:var(--dw-primary)}
.vw-step-pick.is-fail .vw-step-pick-no{color:var(--dw-bad)}
.vw-step-pick-thumb{width:40px;height:26px;border-radius:4px;object-fit:cover;object-position:top;border:1px solid var(--dw-line);flex-shrink:0;background:var(--dw-sunken)}
.vw-step-pick-lbl{flex:1;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.vw-step-pick-time{flex-shrink:0;font-family:var(--mono);font-size:11px;color:var(--dw-muted);font-variant-numeric:tabular-nums}
.vw-step-pick-flag{flex-shrink:0;padding:1px 5px;border-radius:4px;font-size:10px;font-weight:600}
.vw-step-pick-flag.is-fail{background:var(--fail-soft);color:var(--dw-bad)}
.vw-step-pick-flag.is-risk{background:var(--warn-soft);color:var(--warn)}
.vw-chapters.vw-scrubber-bar,.vw-progress-bar.vw-scrubber-bar{display:flex;flex-wrap:nowrap;align-items:stretch;gap:3px;width:100%;padding:0;border-top:0;background:transparent;overflow:visible;order:1}
.vw-progress-fallback{display:flex;align-items:center;width:100%;padding:4px 0;border:0;border-radius:0;background:transparent;cursor:pointer}
.vw-progress-fallback:hover .vw-seg-track{height:8px}
.vw-chapter.vw-seg{position:relative;display:flex;flex-direction:column;align-items:stretch;gap:4px;flex:1 1 0;min-width:0;max-width:none;overflow:hidden;padding:3px 0 0;border:0;border-radius:0;background:transparent;color:var(--dw-muted);text-align:left;cursor:pointer}
.vw-scrubber.is-dense .vw-chapter.vw-seg{min-width:4px;padding:4px 0 3px;gap:0}
.vw-scrubber.is-dense .vw-seg-cap{position:absolute;width:1px;height:1px;margin:0;padding:0;overflow:hidden;clip-path:inset(50%);white-space:nowrap}
.vw-chapter.vw-seg:hover{background:transparent;color:var(--dw-ink)}
.vw-seg-track{position:relative;display:block;width:100%;height:5px;border-radius:999px;background:var(--soft-2);overflow:hidden;transition:height .12s ease}
.vw-scrubber.is-dense .vw-seg-track{height:6px}
.vw-chapter.vw-seg:hover .vw-seg-track,.vw-chapter.vw-seg.is-active .vw-seg-track{height:8px}
.vw-seg-fill{position:absolute;left:0;top:0;bottom:0;width:0%;border-radius:999px;background:var(--dw-primary);transition:width .08s linear}
.vw-chapter.vw-seg.is-done .vw-seg-fill{width:100%;background:color-mix(in srgb,var(--dw-ok) 82%,var(--dw-primary))}
.vw-chapter.vw-seg.is-fail .vw-seg-track{background:var(--fail-soft)}
.vw-chapter.vw-seg.is-fail .vw-seg-fill{background:var(--dw-bad)}
.vw-chapter.vw-seg.is-risk .vw-seg-fill{background:var(--warn)}
.vw-seg-fast{position:absolute;top:0;bottom:0;z-index:2;background:repeating-linear-gradient(-45deg,rgba(245,158,11,.55),rgba(245,158,11,.55) 3px,rgba(245,158,11,.14) 3px,rgba(245,158,11,.14) 6px);pointer-events:none}
.vw-seg-cap{display:flex;align-items:center;gap:4px;width:100%;max-width:100%;min-width:0;overflow:hidden;font-size:11.5px;line-height:1.25}
.vw-seg-cap b{flex-shrink:0;font-family:var(--mono);font-size:10.5px;font-weight:700;color:var(--dw-muted)}
.vw-seg-cap span{flex:1;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.vw-chapter.vw-seg.is-active{background:transparent;color:var(--dw-ink);font-weight:600}
.vw-chapter.vw-seg.is-active .vw-seg-cap b{color:var(--dw-primary)}
.vw-chapter.vw-seg.is-fail .vw-seg-cap b{color:var(--dw-bad)}
.vw-seg-tooltip{position:absolute;bottom:calc(100% + 8px);left:0;z-index:80;display:flex;align-items:center;gap:9px;max-width:290px;padding:6px 9px;border-radius:9px;border:1px solid var(--dw-line);background:var(--dw-pane);color:var(--dw-ink);box-shadow:var(--shade);pointer-events:none;transform:translateX(-50%)}
.vw-seg-tooltip[hidden]{display:none}
.vw-seg-tooltip img{width:68px;height:44px;border-radius:5px;object-fit:cover;object-position:top;border:1px solid var(--dw-line);flex-shrink:0;background:var(--dw-sunken)}
.vw-seg-tooltip img[hidden]{display:none}
.vw-seg-tip-copy{display:grid;gap:2px;min-width:0}
.vw-seg-tip-copy b{font-family:var(--mono);font-size:11px;font-weight:700;color:var(--dw-primary)}
.vw-seg-tip-copy span{font-size:12px;line-height:1.35;color:var(--dw-ink);display:-webkit-box;-webkit-box-orient:vertical;-webkit-line-clamp:2;overflow:hidden}
/* 紧凑无遮挡顶部常驻小窗（高 80px；下方的账本页签按 --vw-pinned-offset 自动让位，零覆盖） */
.vw-video-shell.is-pinned{grid-template-columns:128px minmax(0,1fr);grid-template-rows:auto auto;gap:4px 12px;padding:6px 10px;overflow:visible;background:var(--dw-pane);backdrop-filter:none;border-color:var(--dw-line);box-shadow:var(--shade);transform:translateZ(0)}
.vw-video-shell.is-pinned .vw-steps-pop,.vw-video-shell.is-pinned .vw-seg-tooltip{top:calc(100% + 8px);bottom:auto}
.vw-video-shell.is-pinned .vw-vhead{display:none}
.vw-video-shell.is-pinned .vw-stage-deck{grid-column:1;grid-row:1 / 3;height:72px;border-radius:7px;overflow:hidden}
.vw-video-shell.is-pinned .vw-vmedia,.vw-video-shell.is-pinned .vw-vmedia video{height:72px;max-height:72px}
.vw-video-shell.is-pinned .vw-subtitle-dock,.vw-video-shell.is-pinned .vw-marker-layer,.vw-video-shell.is-pinned .vw-accel-badge{display:none}
.vw-video-shell.is-pinned .vw-pinned-sub{display:flex;grid-column:2;grid-row:1}
.vw-video-shell.is-pinned .vw-pinned-sub[hidden],.viewer.cc-off .vw-pinned-sub{display:none}
.vw-pinned-sub .vw-sub-badge{background:rgba(14,165,233,.15);color:#0369a1;border-color:rgba(14,165,233,.32)}
.vw-pinned-sub[data-phase="verify"] .vw-sub-badge{background:var(--pass-soft);color:var(--dw-ok-ink);border-color:color-mix(in srgb,var(--dw-ok) 38%,transparent)}
.vw-pinned-sub[data-status="fail"] .vw-sub-badge{background:var(--fail-soft);color:var(--dw-bad);border-color:color-mix(in srgb,var(--dw-bad) 38%,transparent)}
:root[data-theme="dark"] .vw-pinned-sub:not([data-phase="verify"]):not([data-status="fail"]) .vw-sub-badge{background:rgba(14,165,233,.22);color:#7dd3fc;border-color:rgba(56,189,248,.35)}
@media(prefers-color-scheme:dark){:root:not([data-theme="light"]) .vw-pinned-sub:not([data-phase="verify"]):not([data-status="fail"]) .vw-sub-badge{background:rgba(14,165,233,.22);color:#7dd3fc;border-color:rgba(56,189,248,.35)}}
.vw-video-shell.is-pinned .vw-scrubber{grid-column:2;grid-row:2;padding:2px 0 0;border-top:0;background:transparent;border-radius:0;gap:4px}
.vw-video-shell.is-pinned .vw-scrubber-head{display:flex;gap:6px}
.vw-video-shell.is-pinned .vw-seg-cap{display:none}
.vw-video-shell.is-pinned .vw-vtools [data-vw-top],.vw-video-shell.is-pinned .vw-vtools [data-vw-collapse]{display:inline-flex}
@media print{html[data-title-masked="true"] .hero-title-wrap{position:static;width:auto;height:auto;overflow:visible;clip-path:none;white-space:normal}}
.vw-video-shell.is-pinned.is-collapsed{grid-template-columns:minmax(0,1fr);grid-template-rows:auto;padding:5px 10px}
.vw-video-shell.is-pinned.is-collapsed .vw-stage-deck,.vw-video-shell.is-pinned.is-collapsed .vw-pinned-sub,.vw-video-shell.is-pinned.is-collapsed .vw-scrubber-bar{display:none}
.vw-video-shell.is-pinned.is-collapsed .vw-scrubber{grid-column:1;grid-row:1;padding:0}
:is(h1,h2,h3,.figure-anchor,#evidence-gallery,#design-acceptance-ledger,[id^="dc-way-card-"]){scroll-margin-top:calc(var(--vw-pinned-offset,0px) + 52px)}
/* ~500ms 跨系统 / 场景切换顶部悬浮提示（纯 GPU opacity+transform，零重排） */
.vw-scene-toast{position:absolute;top:14px;left:50%;z-index:6;display:inline-flex;align-items:center;gap:8px;max-width:min(90%,560px);padding:6px 14px;border-radius:999px;background:rgba(13,15,18,.88);border:1px solid rgba(255,255,255,.16);box-shadow:0 8px 24px rgba(0,0,0,.36);color:#f9fafb;font-size:12.5px;font-weight:500;line-height:1.35;pointer-events:none;opacity:0;transform:translate3d(-50%,-6px,0);transition:opacity .11s ease,transform .11s ease;will-change:opacity,transform}
.vw-scene-toast.is-visible{opacity:1;transform:translate3d(-50%,0,0)}
.vw-scene-kind{padding:1px 8px;border-radius:999px;background:rgba(249,115,22,.24);color:#fdba74;font-size:11.5px;font-weight:600;white-space:nowrap}
.vw-scene-toast[data-cross="false"] .vw-scene-kind{background:rgba(56,189,248,.22);color:#7dd3fc}
.vw-scene-toast strong{color:#fff;font-weight:600;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.vw-video-shell.is-pinned .vw-scene-toast{top:6px;padding:3px 9px;font-size:11px;gap:5px}
.vw-video-shell.is-pinned .vw-scene-kind{font-size:10px;padding:0 5px}
html.video-expanded,html.video-expanded body{overflow:hidden}
/* 放大/真全屏：完整保留底部彩色分段进度条与全部播放控件，严禁隐藏 .vw-chapters */
.vw-video-shell.is-expanded{display:flex;flex-direction:column;position:fixed;inset:0;z-index:1000;width:100%;height:100%;border:0;border-radius:0;background:var(--dw-stage-bg)}
.vw-video-shell.is-expanded .vw-stage-deck{flex:1;min-height:0;height:auto;border-radius:0}
.vw-video-shell.is-expanded .vw-vmedia,.vw-video-shell.is-expanded .vw-vmedia video{height:100%;max-height:none}
.vw-video-shell.is-expanded :is(.vw-mode-tabs,.vw-vnote,[data-vw-pin]){display:none}
.vw-video-shell.is-expanded .vw-scrubber{flex:none;border-radius:0}
.vw-video-shell.is-expanded .vw-vhead{display:none}
.vw-video-shell:not(.is-expanded) [data-vw-natural]{display:none}
.vw-video-shell.is-natural .vw-stage-deck{overflow:auto;overscroll-behavior:contain}
.vw-video-shell.is-natural .vw-vmedia{width:var(--recording-width);height:var(--recording-height);margin:auto}
.vw-video-shell.is-natural .vw-stage-deck{display:grid;grid-template-columns:100%;grid-template-rows:100%}
.vw-vtools button[data-vw-expand],.vw-vtools button[data-vw-natural]{font-weight:600;color:var(--dw-ink)}
@media(max-width:640px) and (orientation:portrait){
  /* 手机报告嵌在有标题栏的阅读页里。保留结论与工具，将时间和视图切换并排。 */
  .hero:has(+ .viewer [data-walkthrough]){padding:5px 0}
  .hero:has(+ .viewer [data-walkthrough]) .hero-top{gap:3px 4px}
  .hero:has(+ .viewer [data-walkthrough]) .badge{padding:2px 6px}
  .hero:has(+ .viewer [data-walkthrough]) time{order:1}
  .hero:has(+ .viewer [data-walkthrough]) .view-switch{order:1;margin-left:auto}
  .hero:has(+ .viewer [data-walkthrough]) .view-switch button{padding:5px 3px}
  .hero:has(+ .viewer [data-walkthrough]) .title{font-size:17px;line-height:1.3;margin-top:4px}
  .hero:has(+ .viewer [data-walkthrough]) .lead{margin-top:2px;line-height:1.4}
  .hero:has(+ .viewer [data-walkthrough]) .metric-grid{gap:3px;margin-top:4px}
  .hero:has(+ .viewer [data-walkthrough]) .metric{gap:3px;padding:3px 5px}
  /* 兼容旧版硬字幕实录在窄屏竖屏下保留动作与放大入口 */
  .viewer[data-stage-mode="video"] [data-walkthrough]:not(.is-expanded) .vw-vhead{
    display:grid;grid-template-columns:auto auto auto 1fr auto;column-gap:6px
  }
  .viewer[data-stage-mode="video"] [data-walkthrough]:not(.is-expanded) :is(.vw-mode-tabs,.vw-vbadge){
    grid-column:1/5;justify-self:start
  }
  .viewer[data-stage-mode="video"] [data-walkthrough]:not(.is-expanded) .vw-vnote{display:none}
  .viewer[data-stage-mode="video"] [data-walkthrough]:not(.is-expanded) .vw-vtools{display:contents}
  .viewer[data-stage-mode="video"] [data-walkthrough]:not(.is-expanded) [data-vw-pin]{grid-column:4/6;justify-self:end}
  .viewer[data-stage-mode="video"] [data-walkthrough]:not(.is-expanded) [data-vw-expand]{grid-area:1/5;background:var(--dw-sunken)}
  .viewer[data-stage-mode="video"] .vw-video-shell[data-walkthrough]:not(.is-expanded):not(.is-pinned){
    display:flex;flex-direction:column
  }
  .viewer[data-stage-mode="video"] .vw-video-shell[data-walkthrough]:not(.is-expanded):not(.is-pinned) .vw-pinned-sub{
    order:-1;border-bottom:1px solid var(--dw-line)
  }
  .viewer[data-stage-mode="video"] .vw-video-shell[data-walkthrough]:not(.is-expanded):not(.is-pinned) .vw-stage-deck{
    height:clamp(220px,calc(100dvh - 280px),clamp(285px,44dvh,460px));aspect-ratio:auto
  }
  .viewer[data-stage-mode="video"] .vw-video-shell[data-walkthrough]:not(.is-pinned) .vw-pinned-sub[data-burned-in]:not([hidden]){
    height:calc(6.2em + 16px);padding:7px 10px
  }
}
/* 仅在手机竖屏下为历史硬烧 4:3 实录去左右补边；桌面端全面移除 -16% 黑带缩画 */
@supports(object-view-box:inset(16.666667% 0 0)){
  @media(max-width:640px) and (orientation:portrait){
    .viewer[data-stage-mode="video"] [data-walkthrough]:not(.is-pinned):not(.is-natural) video[data-footage]:not(:fullscreen){
      object-view-box:inset(16.666667% var(--vw-edge) 0);object-position:50% 0
    }
    @supports (width:1cqw){
      .vw-video-shell[data-walkthrough]:not(.is-pinned):not(.is-natural) .vw-vmedia{container-type:inline-size}
      .viewer[data-stage-mode="video"] [data-walkthrough]:not(.is-pinned):not(.is-natural) video[data-footage]:not(:fullscreen){
        object-position:50% 50%;clip-path:inset(max(0px,50% - 31.25cqw / var(--vw-visible-width)) 0 0)
      }
    }
    [data-walkthrough]:not(.is-pinned):not(.is-natural) .vw-pinned-sub[data-frame-label]::after{
      content:attr(data-frame-label);display:block;margin-top:4px;color:var(--dw-muted);font-size:12px
    }
  }
}
@media(max-width:640px){
  .vw-scrubber-meta,.vw-vtools{flex:1 1 100%;width:100%;max-width:100%;min-width:0;margin-left:0;flex-wrap:wrap;justify-content:flex-start}
  .vw-steps-pop{left:8px;right:8px;width:auto;max-width:none}
  .viewer[data-stage-mode="video"] .vw-video-shell:not(.is-expanded):not(.is-pinned) .vw-stage-deck{
    height:auto;min-height:200px;max-height:min(460px,52dvh);aspect-ratio:var(--recording-ratio,16/10)
  }
  .vw-vtools button:is([data-vw-expand],[data-vw-natural]){min-width:44px;min-height:36px}
  .viewer[data-stage-mode="video"] .vw-video-shell:not(.is-pinned) .vw-pinned-sub[data-burned-in]:not([hidden]){
    display:block;flex:none;box-sizing:border-box;height:calc(7.75em + 20px);overflow:auto;
    border-top:1px solid var(--dw-line);padding:9px 14px;font-size:15px;line-height:1.55;overflow-wrap:anywhere
  }
  .vw-pinned-sub[data-burned-in] span{white-space:normal;overflow:visible}
  .vw-pinned-sub[data-burned-in] .vw-sub-badge{display:inline;margin-right:7px;font-size:13px;line-height:inherit}
}


/* ── 1:1 像素级复刻 DesignQuestionView (.dc-workspace) ── */
.dc-workspace{display:grid;gap:16px;min-width:0;margin:0 0 18px;color:var(--dw-ink)}
.dc-workspace ul,.dc-workspace ol{list-style:none;margin:0;padding:0}
.dc-tabbar{display:flex;align-items:center;gap:12px;border-bottom:1px solid var(--dw-line);background:var(--bg);padding-top:6px}
@media(min-width:781px){.dc-tabbar{position:sticky;top:var(--vw-pinned-offset,0px);z-index:40}}
.dc-tabs{display:flex;flex-wrap:wrap;gap:0 4px;flex:1 1 auto;min-width:0}
.dc-tabs button{position:relative;display:inline-flex;align-items:center;gap:6px;min-height:40px;padding:0 12px;border:0;border-bottom:2px solid transparent;margin-bottom:-1px;border-radius:0;background:none;color:var(--dw-muted);font-size:14px;font-weight:500;cursor:pointer}
.dc-tabs button:hover{color:var(--dw-ink);background:none}
.dc-tabs button[aria-selected="true"]{color:var(--dw-ink);border-bottom-color:var(--dw-primary);text-shadow:0 0 .35px currentColor}
.dc-tabs small{font-size:12.5px;font-weight:400;font-variant-numeric:tabular-nums;color:var(--dw-muted)}
.dc-target-link{flex:none;font-size:13px;color:var(--dw-primary);text-decoration:none;white-space:nowrap}
.dc-target-link:hover{text-decoration:underline}
.dc-mark{display:inline-flex;align-items:center;gap:6px;flex:none;font-size:13px;white-space:nowrap}
.dc-mark i{display:inline-grid;place-items:center;width:18px;height:18px;border-radius:50%;font-style:normal;font-size:12px;font-weight:800;line-height:1}
.dc-mark svg{width:12.5px;height:12.5px;stroke-width:3.4}
.dc-mark b{font-weight:600;color:var(--dw-muted)}
.dc-mark[data-state="passed"] i{background:var(--dw-ok-ink);color:var(--bg)}
.dc-mark[data-state="passed"] b{color:var(--dw-ok-ink)}
.dc-mark[data-state="failed"] i{background:var(--dw-bad);color:var(--bg)}
.dc-mark[data-state="failed"] b{color:var(--dw-bad)}
.dc-mark[data-state="idle"] i{border:2px solid color-mix(in srgb,var(--dw-muted) 60%,transparent)}
.dc-bar{display:flex;height:6px;border-radius:3px;overflow:hidden;background:color-mix(in srgb,var(--dw-ink) 10%,transparent)}
.dc-bar i{display:block;height:100%}
.dc-bar i[data-state="passed"]{background:var(--dw-ok)}
.dc-bar i[data-state="failed"]{background:var(--dw-bad)}
.dc-top{display:grid;grid-template-columns:minmax(0,1fr) minmax(240px,320px);gap:20px 24px;padding:18px 20px;border:1px solid var(--dw-line);border-radius:12px;background:var(--dw-pane)}
.dc-total{display:grid;gap:10px;align-content:start}
.dc-total h3{margin:0;font-size:20px;font-weight:700;color:var(--dw-ink);line-height:1.35}
.dc-total p{margin:0;display:flex;flex-wrap:wrap;align-items:center;gap:4px 8px;font-size:14px}
.dc-total p>span{display:inline-flex;align-items:center;gap:8px;margin-inline-end:14px}
.dc-total p>span>b{font-size:18px;font-weight:700;font-variant-numeric:tabular-nums;color:var(--dw-ink)}
.dc-total .dc-bar{height:10px;border-radius:5px}
.dc-round{font-size:13px;color:var(--dw-muted);line-height:1.5}
.dc-go{display:grid;gap:8px;align-content:start;justify-items:start}
.dc-go>strong{font-size:15px;font-weight:700;color:var(--dw-ink)}
.dc-go>strong.is-pass{color:var(--dw-ok-ink)}
.dc-go>strong.is-fail{color:var(--dw-bad)}
.dc-left{display:grid;gap:4px;font-size:13.5px;line-height:1.55;color:var(--dw-muted)}
.dc-left li{margin:0}
.dc-left li::before{content:"· "}
.dc-steps{grid-column:1 / -1;display:grid;grid-template-columns:repeat(4,minmax(0,1fr));gap:12px;padding-top:16px;border-top:1px solid var(--dw-line)}
.dc-steps>li{display:flex;gap:10px;align-items:flex-start;margin:0}
.dc-steps>li>b{display:grid;place-items:center;flex:none;width:24px;height:24px;border-radius:50%;border:1px solid var(--dw-line);font-size:12.5px;color:var(--dw-muted)}
.dc-steps>li[data-done]>b{background:var(--dw-ok-ink);border-color:transparent;color:var(--bg)}
.dc-steps>li>b svg{width:14px;height:14px;stroke-width:3}
.dc-steps span{display:grid;gap:1px}
.dc-steps strong{font-size:14px;font-weight:600;color:var(--dw-ink);line-height:1.35}
.dc-steps small{font-size:13px;color:var(--dw-muted);font-variant-numeric:tabular-nums;line-height:1.35}
.dc-tools{display:flex;flex-wrap:wrap;align-items:center;justify-content:space-between;gap:8px 16px}
.dc-filter{display:flex;flex-wrap:wrap;gap:6px}
.dc-filter button{display:inline-flex;align-items:center;gap:6px;min-height:32px;padding:0 12px;border:1px solid var(--dw-line);border-radius:16px;background:var(--dw-pane);color:var(--dw-ink);font-size:13px;font-weight:500}
.dc-filter button:hover{background:var(--dw-sunken)}
.dc-filter button[aria-pressed="true"]{border-color:var(--dw-primary);background:color-mix(in srgb,var(--dw-primary) 13%,transparent);color:var(--dw-ink)}
.dc-filter small{font-size:12px;color:var(--dw-muted);font-variant-numeric:tabular-nums}
.dc-by{display:inline-flex;padding:3px;border-radius:8px;background:var(--dw-sunken);gap:2px}
.dc-by button{min-height:28px;padding:0 12px;border:0;border-radius:6px;background:none;color:var(--dw-muted);font-size:13px;font-weight:500}
.dc-by button:hover{color:var(--dw-ink)}
.dc-by button[aria-pressed="true"]{background:var(--dw-pane);color:var(--dw-ink)}
.dc-why{border:1px solid var(--dw-line);border-radius:12px;background:var(--dw-pane);overflow:hidden}
.dc-why[hidden]{display:none}
.dc-why>header{display:flex;align-items:center;justify-content:space-between;gap:12px;padding:12px 16px;border-bottom:1px solid var(--dw-line);background:var(--dw-sunken)}
.dc-why h3{margin:0;font-size:15px;font-weight:700;color:var(--dw-ink)}
.dc-why-close{padding:3px 9px;border-radius:6px;background:transparent;color:var(--dw-muted);font-size:12.5px}
.dc-why-body{padding:14px 16px}
.dc-why-body dl{margin:0;display:grid;grid-template-columns:84px minmax(0,1fr);gap:10px 14px;font-size:13.5px;line-height:1.6}
.dc-why-body dt{color:var(--dw-muted)}
.dc-why-body dd{margin:0;color:var(--dw-ink)}
.dc-why-body ol{counter-reset:dcstep}
.dc-why-body li{counter-increment:dcstep;margin:2px 0}
.dc-why-body li::before{content:counter(dcstep) ". ";color:var(--dw-muted)}
.dc-group{border:1px solid var(--dw-line);border-radius:12px;background:var(--dw-pane);overflow:hidden}
.dc-group[hidden]{display:none}
.dc-group>header{display:grid;grid-template-columns:minmax(0,1fr) auto 120px auto;align-items:center;gap:4px 16px;padding:12px 16px;background:var(--dw-sunken)}
.dc-group h4{margin:0;font-size:15px;font-weight:700;color:var(--dw-ink)}
.dc-group h4 small{margin-inline-start:10px;font-size:13px;font-weight:400;color:var(--dw-muted)}
.dc-count{font-size:13px;color:var(--dw-muted);font-variant-numeric:tabular-nums}
.dc-count b{color:var(--dw-ink)}
.dc-count em{margin-inline-start:10px;font-style:normal;font-weight:600;color:var(--dw-bad)}
.dc-way-btn{display:inline-flex;align-items:center;gap:2px;padding:2px 6px;background:transparent;color:color-mix(in srgb,var(--dw-primary) 75%,var(--dw-ink));font-size:13px;font-weight:500}
.dc-way-btn:hover{background:var(--soft);color:var(--dw-primary)}
.dc-way-btn svg{width:14px;height:14px}
.dc-row{border-top:1px solid var(--dw-line);margin:0}
.dc-row[hidden]{display:none}
.dc-row[data-open="true"]{background:color-mix(in srgb,var(--dw-ink) 2.5%,transparent)}
.dc-row-head{display:grid;grid-template-columns:78px minmax(0,1fr) auto 64px 16px;align-items:center;gap:12px;width:100%;min-height:56px;padding:8px 16px;border:0;border-radius:0;background:none;color:var(--dw-ink);text-align:left;cursor:pointer}
.dc-row-head:hover{background:color-mix(in srgb,var(--dw-ink) 3.8%,transparent)}
.dc-what{display:grid;gap:2px;min-width:0}
.dc-what strong{font-size:14px;font-weight:600;color:var(--dw-ink);line-height:1.4}
.dc-what small{display:flex;flex-wrap:wrap;gap:0 10px;font-size:13px;color:var(--dw-muted);line-height:1.45}
.dc-what .dc-slot{color:var(--dw-ink-2,var(--ink-2))}
.dc-what em{font-style:normal;color:var(--dw-bad)}
.dc-when{display:grid;justify-items:end;gap:2px;font-size:12.5px;color:var(--dw-muted);white-space:nowrap}
.dc-when small{font-size:12.5px}
.dc-when b{padding:1px 6px;border-radius:4px;background:var(--soft-2);font-size:11.5px;font-weight:600;color:var(--dw-primary);font-family:var(--mono)}
.dc-shot{display:grid;place-items:center;width:64px;height:40px;border-radius:5px;overflow:hidden;border:1px solid var(--dw-line);background:var(--dw-sunken)}
.dc-shot img{width:100%;height:100%;object-fit:cover;object-position:top}
.dc-row-head[aria-expanded="true"] .dc-shot{visibility:hidden}
.dc-flip{width:16px;height:16px;color:var(--dw-muted);transition:transform .14s ease}
.dc-row-head[aria-expanded="true"] .dc-flip{transform:rotate(180deg)}
.dc-detail{display:grid;grid-template-columns:minmax(0,1.12fr) minmax(0,1fr);align-items:start;gap:20px;padding:4px 16px 18px}
.dc-detail[hidden]{display:none}
.dc-pair{display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:12px;align-content:start}
.dc-pair.is-single{grid-template-columns:minmax(0,1fr)}
.dc-pair[data-viewport="phone"].is-single figure{max-width:240px}
.dc-pair figure{margin:0;display:grid;gap:6px}
.dc-img-box{position:relative;display:block;padding:0;border:1px solid var(--dw-line);border-radius:6px;overflow:hidden;background:var(--dw-sunken);cursor:zoom-in}
.dc-img-box img{display:block;width:100%;height:auto;object-fit:contain;object-position:top}
.dc-pair figcaption{font-size:12.5px;color:var(--dw-muted)}
.dc-ring{position:absolute;border:2px solid var(--dw-ok);border-radius:4px;box-shadow:0 0 0 2px rgba(16,185,129,.22);pointer-events:none}
.dc-row[data-state="failed"] .dc-ring{border-color:var(--dw-bad);box-shadow:0 0 0 2px rgba(239,68,68,.22)}
.dc-detail-info{display:grid;min-width:0;gap:12px;align-content:start}
.dc-path{display:flex;flex-wrap:wrap;align-items:center;gap:4px 6px;margin:0;font-size:13px;font-weight:600;color:var(--dw-primary)}
.dc-path span{display:inline-flex;align-items:center;gap:5px}
.dc-path svg{width:13px;height:13px;color:var(--dw-muted)}
.dc-facts{margin:0;display:grid;grid-template-columns:72px minmax(0,1fr);gap:8px 12px;font-size:13.5px;line-height:1.6}
.dc-facts dt{color:var(--dw-muted)}
.dc-facts dd{margin:0;color:var(--dw-ink);overflow-wrap:anywhere}
.dc-detail-actions{display:flex;flex-wrap:wrap;gap:8px;padding-top:4px}
.dc-detail-actions button{padding:5px 11px;border:1px solid var(--dw-line);border-radius:7px;background:var(--dw-sunken);color:var(--dw-ink);font-size:12.5px;font-weight:500}
.dc-detail-actions button:hover{border-color:var(--dw-primary);color:var(--dw-primary)}
.dc-more{display:flex;align-items:center;justify-content:center;gap:6px;width:100%;min-height:40px;border:0;border-top:1px solid var(--dw-line);border-radius:0;background:none;color:color-mix(in srgb,var(--dw-primary) 80%,var(--dw-ink));font-size:13.5px;font-weight:500}
.dc-more:hover{background:color-mix(in srgb,var(--dw-ink) 3.5%,transparent)}
.dc-empty{margin:0;padding:18px;border:1px dashed var(--dw-line);border-radius:12px;text-align:center;font-size:13.5px;color:var(--dw-muted)}
/* 底部折叠栏：1:1 对应《设计》页底部「部署、重跑与签收」 */
.dc-rest{margin:0 0 24px;border:1px solid var(--dw-line);border-radius:10px;background:var(--dw-pane);overflow:hidden}
.dc-rest>summary{padding:11px 16px;cursor:pointer;font-size:13.5px;font-weight:500;color:var(--dw-muted);user-select:none}
.dc-rest>summary:hover{color:var(--dw-ink);background:color-mix(in srgb,var(--dw-ink) 2.5%,transparent)}
.dc-rest[open]>summary{border-bottom:1px solid var(--dw-line);color:var(--dw-ink)}
.dc-rest-body{padding:18px 20px}
@media(max-width:760px){
  .dc-top,.dc-detail{grid-template-columns:minmax(0,1fr)}
  .dc-steps{grid-template-columns:repeat(2,minmax(0,1fr))}
  .dc-group>header{grid-template-columns:minmax(0,1fr) auto}
  .dc-group>header .dc-bar{display:none}
  .dc-row-head{grid-template-columns:64px minmax(0,1fr) 52px 16px;gap:8px}
  .dc-when{display:none}
}
"""


def _strip_md(text: str) -> str:
    s = re.sub(r"<[^>]+>", " ", text or "")
    s = re.sub(r"\{\{IMG:[^}]+\}\}", "", s)
    s = re.sub(r"!\[[^\]]*\]\([^)]*\)", "", s)
    s = re.sub(r"\[([^\]]+)\]\([^)]*\)", r"\1", s)
    # 严禁删除标识符内部下划线（如 ERR_ARCHIVE_500 / report_id），仅清理 Markdown 语法字符与词首词尾强调下划线
    s = re.sub(r"[`*>#]", "", s)
    s = re.sub(r"(?<!\w)_+|_+(?!\w)", "", s)
    s = re.sub(r"\s+", " ", s).strip()
    return s


def _infer_system_and_page(url_or_origin: str, path_str: str = "") -> tuple[str, str]:
    raw = (url_or_origin or "").strip()
    try:
        parsed = urlparse(raw if "://" in raw else f"https://{raw}")
        host = (parsed.netloc or "").lower()
        p = path_str or parsed.path or ""
    except Exception:
        host, p = "", path_str or ""
    seg = (p.strip("/").split("/")[0] if p.strip("/") else "home").lower()
    if host.startswith("cds.") or p.startswith("/_cds"):
        system = "CDS 控制台"
    elif "llmgw" in host or "gateway" in host:
        system = "模型网关"
    elif "github.com" in host:
        system = "GitHub"
    elif host.endswith(".miduo.org"):
        system = "MAP 平台"
    else:
        system = host or "被测系统"
    route_names = {
        "design": "设计工作区",
        "reports": "验收中心",
        "branches": "分支预览",
        "projects": "项目总览",
        "planning": "工程规划",
        "reviews": "代码审查",
        "code-reviews": "代码审查",
        "library": "知识库",
        "defects": "缺陷管理",
        "login": "登录页",
        "home": "首页",
    }
    return system, route_names.get(seg, f"/{seg}" if seg else "主页面")


def build_scene_switches(
    manifest: list[dict] | None,
    video_chapters: list[dict] | None,
    explicit_switches: list[dict] | None = None,
) -> list[dict]:
    """合并录屏期记录的跨系统/场景切换事件，并从章节关联截图中自动补齐跨源/跨模块切换提示。"""
    switches: list[dict] = []
    for sw in explicit_switches or []:
        title = str(sw.get("pageTitle") or sw.get("title") or "").strip()
        if not title:
            continue
        switches.append(
            {
                "timeSec": round(float(sw.get("timeSec") or 0.0), 2),
                "system": str(sw.get("system") or "").strip(),
                "pageTitle": title,
                "crossSystem": bool(sw.get("crossSystem", False)),
            }
        )

    shots_by_name = {str(s.get("name") or "").strip(): s for s in (manifest or []) if s.get("name")}
    prev_origin = ""
    prev_path = ""
    prev_mobile: bool | None = None
    for idx, ch in enumerate(video_chapters or []):
        name = str(ch.get("name") or "").strip()
        shot = shots_by_name.get(name)
        if not shot:
            continue
        origin = str(shot.get("pageOrigin") or "").strip()
        page_path = str(shot.get("pagePath") or "").strip()
        shot_is_mobile = bool(
            shot.get("isMobile")
            or shot.get("viewportClass") == "mobile"
            or re.search(r"mobile|phone|窄屏|触控|手机", f"{name} {shot.get('caption') or ''}", re.I)
        )
        if idx > 0 and (origin or page_path or (prev_mobile is not None and shot_is_mobile != prev_mobile)):
            cross_origin = bool(origin and prev_origin and origin != prev_origin)
            cross_path = bool(page_path and prev_path and page_path != prev_path)
            cross_viewport = prev_mobile is not None and shot_is_mobile != prev_mobile
            if cross_origin or cross_path or cross_viewport:
                t_sec = max(0.0, round(float(ch.get("timeSec") or 0.0) - 0.35, 2))
                if not any(abs(existing["timeSec"] - t_sec) < 1.2 for existing in switches):
                    if cross_viewport and not cross_origin and not cross_path:
                        sys_name = "触控移动端" if shot_is_mobile else "桌面端"
                        page_name = "切换至手机触控视口" if shot_is_mobile else "切换至桌面视口"
                    else:
                        sys_name, page_name = _infer_system_and_page(origin, page_path)
                    switches.append(
                        {
                            "timeSec": t_sec,
                            "system": sys_name,
                            "pageTitle": page_name,
                            "crossSystem": cross_origin,
                        }
                    )
        if origin:
            prev_origin = origin
        if page_path:
            prev_path = page_path
        prev_mobile = shot_is_mobile

    switches.sort(key=lambda item: item["timeSec"])
    return switches


def _extract_step_notes(markdown_content: str) -> dict[str, str]:
    """按截图 name 提取 Markdown 正文中紧邻的步骤说明，用于填充「应该看到 / 实际看到」。"""
    notes: dict[str, str] = {}
    if not markdown_content:
        return notes
    blocks = re.split(r"^##\s+", markdown_content, flags=re.M)
    for blk in blocks[1:]:
        lines = blk.splitlines()
        if not lines:
            continue
        body = "\n".join(lines[1:])
        cleaned = _strip_md(body)
        if not cleaned:
            continue
        for m in re.finditer(r'id="fig-([a-z0-9-]+)"', blk):
            notes[m.group(1)] = cleaned[:220]
    return notes


def _classify_way(idx: int, shot: dict, caption: str) -> str:
    """按步骤实际验证语义归类（冒烟 / 对照图 / 历史易错 / 流程），不再因移动端视口一刀切归为对照图。"""
    case_id = str(shot.get("caseId") or "").lower()
    test_type = str(shot.get("testType") or "").strip()
    name_str = str(shot.get("name") or "")
    text = f"{name_str} {caption} {test_type} {case_id}".lower()
    if case_id.startswith("smoke") or test_type == "冒烟":
        return "smoke"
    if case_id.startswith(("visual", "compare")) or test_type == "视觉":
        return "compare"
    if case_id.startswith("regress") or test_type == "回归":
        return "regress"
    if case_id.startswith("flow") or test_type == "流程":
        return "flow"
    if str(shot.get("referenceSrc") or "").strip():
        return "compare"

    has_pure_visual = any(
        k in text for k in ("对照", "双主题", "深色主题", "浅色主题", "视觉回归", "像素", "版式", "响应式", "溢出", "截断", "遮挡", "对齐")
    )
    has_flow_action = bool(
        re.search(
            r"点击|点开|展开|收起|收回|输入|提问|提交|保存|暂停|继续|恢复|断网|重连|"
            r"切换|撤回|改字|修改|播放|回放|下载|返回|搜索|检索|追问|重试|草稿|"
            r"(?:^|[^a-z])(?:open|close|back|state|draft|offline|online|submit|click|retry|flow)(?:[^a-z]|$)",
            text,
            re.I,
        )
    )
    if has_pure_visual and not has_flow_action:
        return "compare"
    if any(k in text for k in ("回归", "历史", "易错", "降级", "兜底")):
        return "regress"
    if idx == 0 and any(k in text for k in ("打开", "入口", "首页", "登录", "检索", "打得开")):
        return "smoke"
    if has_flow_action:
        return "flow"
    if shot.get("isMobile") or shot.get("viewportClass") == "mobile":
        return "compare"
    if any(k in text for k in ("深色", "浅色", "移动端", "窄屏", "布局")):
        return "compare"
    return "flow"


def _fmt_mmss(sec: float) -> str:
    total_s = max(0, int(round(float(sec or 0.0))))
    return f"{total_s // 60}:{total_s % 60:02d}"


def _extract_target_links(markdown_content: str) -> tuple[str, str]:
    text = markdown_content or ""
    urls = re.findall(r"https?://[^\s<>)\]`\"']+", text)
    target_url = next((u for u in urls if "/api/reports/assets/" not in u), "")

    # 优先从结构化 acceptance-meta 注释读取权威 branch，杜绝正文标题中的「双分支 V13」被误抓为分支名，
    # 且严格使用行内空白 [ \t]*，防止空的 `branch:` 跨换行吞掉下一行的 `commit: ...`
    branch = ""
    meta_m = re.search(r"<!--\s*acceptance-meta(.*?)-->", text, re.S)
    if meta_m:
        bm = re.search(r"^branch:[ \t]*([^\r\n]*)", meta_m.group(1), re.M)
        if bm:
            branch = bm.group(1).strip()
    if not branch:
        line_bm = re.search(
            r"^(?:[-*][ \t]*|\|[ \t]*)?(?:\*\*)?(?:分支|branch)(?:\*\*)?[ \t]*(?:\||[：:])[ \t]*`?([A-Za-z0-9._/-]+)`?",
            text,
            re.M | re.I,
        )
        if line_bm:
            cand = line_bm.group(1).strip()
            if cand not in {"无", "-", "—", "none", "null"} and not re.fullmatch(r"V\d+(?:\.\d+)?", cand, re.I):
                branch = cand
    return target_url, branch


def _assert_ssot_invariants(ssot: dict) -> None:
    """硬算术守卫：严防出现『一共 3 个 bug，大 bug 2 个、小 bug 3 个』或『不通过但 0 项失败』等自相矛盾数字。"""
    total = ssot["total"]
    p_cnt = ssot["passed_cnt"]
    f_cnt = ssot["failed_cnt"]
    i_cnt = ssot["idle_cnt"]
    if total != p_cnt + f_cnt + i_cnt:
        raise RuntimeError(f"SSOT 算术校验失败：总检查项 {total} != 通过 {p_cnt} + 未通过 {f_cnt} + 未查 {i_cnt}")
    way_total = sum(w["total"] for w in ssot["active_ways"])
    way_pass = sum(w["passed"] for w in ssot["active_ways"])
    if way_total != total or way_pass != p_cnt:
        raise RuntimeError(f"SSOT 分组求和不一致：按方式合计 {way_pass}/{way_total} != 总计 {p_cnt}/{total}")
    d_tot = ssot["defect_total"]
    d_sum = ssot["p0_count"] + ssot["p1_count"] + ssot["p2_count"]
    if d_tot != d_sum:
        raise RuntimeError(f"SSOT 缺陷分级求和不一致：缺陷总数 {d_tot} != P0({ssot['p0_count']})+P1({ssot['p1_count']})+P2({ssot['p2_count']})")
    if ssot["verdict"] == "fail" and total > 0 and f_cnt < 1:
        raise RuntimeError("SSOT 结论矛盾：报告总结论为 fail（不通过），但未通过检查项数为 0")


def compute_report_ssot(
    *,
    verdict: str,
    markdown_content: str,
    manifest: list[dict] | None,
    figure_srcs: dict[str, str] | None,
    video_chapters: list[dict] | None,
    problem_items: list[dict] | None,
    row_gap_count: int,
    figure_key_fn,
    figure_anchor_fn,
    evidence_caption_fn,
) -> dict:
    """全报告唯一数值与状态真源（SSOT）：顶栏指标、右侧目录、结构化账本与签收结论全部由此单一对象派生。"""
    manifest = list(manifest or [])
    figure_srcs = dict(figure_srcs or {})
    problem_items = list(problem_items or [])

    p0_items = [it for it in problem_items if str(it.get("severity") or "").upper() == "P0"]
    p1_items = [it for it in problem_items if str(it.get("severity") or "").upper() == "P1"]
    p2_items = [it for it in problem_items if str(it.get("severity") or "").upper() == "P2"]
    p3_items = [it for it in problem_items if str(it.get("severity") or "").upper() == "P3"]
    p0_count = len(p0_items)
    p1_count = len(p1_items)
    p2_count = len(p2_items)
    defect_total = p0_count + p1_count + p2_count
    gap_count = int(row_gap_count) if (row_gap_count is not None and int(row_gap_count) > 0) else len(p3_items)

    step_notes = _extract_step_notes(markdown_content)
    chapters_by_name = {
        str(ch.get("name") or "").strip(): float(ch.get("timeSec") or 0.0)
        for ch in (video_chapters or [])
        if ch.get("name") is not None
    }
    sev_rank = {"P0": 0, "P1": 1, "P2": 2, "P3": 3}
    problems_by_anchor: dict[str, list[dict]] = {}
    for p_it in problem_items:
        anc = str(p_it.get("anchor") or "").strip()
        if anc:
            problems_by_anchor.setdefault(anc, []).append(p_it)
    for anc_list in problems_by_anchor.values():
        anc_list.sort(key=lambda x: sev_rank.get(str(x.get("severity") or "").upper(), 9))

    matched_anchors: set[str] = set()
    items: list[dict] = []
    for idx, shot in enumerate(manifest):
        raw_name = str(shot.get("name") or "").strip()
        key = figure_key_fn(raw_name)
        anchor = figure_anchor_fn(key)
        if not anchor:
            continue
        matched_anchors.add(anchor)
        src = figure_srcs.get(anchor, "")
        caption = evidence_caption_fn(shot, f"检查项 {idx + 1}")
        way_id = _classify_way(idx, shot, caption)
        way = WAY_BY_ID[way_id]

        linked_probs = problems_by_anchor.get(anchor) or []
        top_prob = linked_probs[0] if linked_probs else None
        sev = str((top_prob or {}).get("severity") or "").upper()
        raw_status = str(shot.get("status") or "").strip().lower()
        manual_status = str(shot.get("manualStatus") or "").strip().lower()
        auto_status = str(shot.get("automatedStatus") or "").strip()
        fail_sev = str(shot.get("failureSeverity") or "").strip().upper()
        warn_texts = " ".join(str(w) for w in (shot.get("warnings") or []))
        has_blocking_warn = bool(re.search(r"\bP[01]\b|阻断|500|未捕获", warn_texts, re.I))
        idle_tokens = {"未执行", "not-run", "idle", "pending"}
        fail_tokens = {"不通过", "fail", "failed"}
        non_blocking_fe = bool(
            shot.get("failureEvidence")
            and (fail_sev in {"P2", "P3"} or (not fail_sev and sev in {"P2", "P3"}))
            and sev not in {"P0", "P1"}
            and raw_status not in fail_tokens
            and manual_status not in fail_tokens
        )

        if raw_status in idle_tokens or manual_status in idle_tokens:
            state = "idle"
        elif (
            sev in {"P0", "P1"}
            or (
                not non_blocking_fe
                and (
                    shot.get("failureEvidence")
                    or raw_status in fail_tokens
                    or manual_status in fail_tokens
                    or auto_status == "不通过"
                    or has_blocking_warn
                )
            )
        ):
            state = "failed"
        else:
            state = "passed"

        risk_badge = "P2 风险" if (state == "passed" and (sev == "P2" or fail_sev == "P2" or (shot.get("warnings") and not has_blocking_warn))) else ""

        is_mobile = bool(shot.get("isMobile") or shot.get("viewportClass") == "mobile")
        vp_obj = shot.get("viewport") or {}
        vp_tag = (
            f"{vp_obj.get('width')}x{vp_obj.get('height')}"
            if isinstance(vp_obj, dict) and vp_obj.get("width") and vp_obj.get("height")
            else ("390x844" if is_mobile else "1440x900")
        )
        theme_val = str(shot.get("theme") or "light").lower()
        slot_label = (
            (f"手机深色 · {vp_tag}" if theme_val == "dark" else f"手机浅色 · {vp_tag}")
            if is_mobile
            else (f"桌面深色 · {vp_tag}" if theme_val == "dark" else f"桌面浅色 · {vp_tag}")
        )
        screen_group = "移动端触控画面" if is_mobile else "桌面端主画面"
        goal_group = str(shot.get("module") or shot.get("evidenceState") or way["name"]).strip() or way["name"]

        clean_title = re.sub(r"^(?:步骤\s*\d+\s*[·:：.\-—]\s*)+", "", caption).strip() or caption
        raw_note = step_notes.get(key) or ""
        # 提炼正向业务预期，绝不把「本步判定：未通过 / HTTP 500 报错」反塞进「应该看到（Expected）」
        explicit_expect = str(shot.get("expectedText") or "").strip()
        if explicit_expect:
            expect_text = explicit_expect
        elif state == "failed":
            action_stem = re.split(r"[，,；;（(]?\s*(?:但|结果|却|接口返回\s*HTTP\s*[45]\d\d|报错|出现白屏|未恢复|P[0-3]\s*(?:阻断|功能|严重|视觉|缺陷))", clean_title)[0].strip()
            expect_text = (
                f"执行「{action_stem}」后，界面状态与后端接口应正常响应并达成预期业务结果（无报错或状态卡死）。"
                if action_stem
                else way["pass"]
            )
        else:
            cleaned_note = re.sub(r"^-\s*画面规格[：:][^-\n]*-\s*(?:核验说明|预期与核验)[：:]\s*", "", raw_note).strip()
            cleaned_note = re.sub(r"^(?:步骤\s*\d+\s*[·:：.\-—]\s*)+", "", cleaned_note).strip()
            expect_text = cleaned_note if (cleaned_note and cleaned_note != clean_title) else way["pass"]
        failure_reason = str(shot.get("failureReason") or (top_prob or {}).get("detail") or warn_texts or "").strip()
        if state == "failed":
            actual_text = str(shot.get("actualText") or failure_reason or "没通过，详见圈注位置与问题说明。")
        elif state == "idle":
            actual_text = str(shot.get("actualText") or "待跑。")
        elif risk_badge:
            actual_text = str(shot.get("actualText") or f"能用，有小问题：{failure_reason or '详见风险项'}")
        else:
            actual_text = str(shot.get("actualText") or "和预期一致。")

        breadcrumb_raw = str(shot.get("breadcrumb") or "").strip()
        if breadcrumb_raw:
            crumbs = [c.strip() for c in re.split(r"\s*(?:->|›|>|/)\s*", breadcrumb_raw) if c.strip()]
        else:
            sys_lbl, page_lbl = _infer_system_and_page(str(shot.get("pageOrigin") or ""), str(shot.get("pagePath") or ""))
            crumbs = [sys_lbl, page_lbl, f"#{idx + 1:02d}"]

        captured_at = str(shot.get("capturedAt") or "").strip()
        short_date = captured_at[5:10] if len(captured_at) >= 10 else ""

        items.append(
            {
                "idx": len(items),
                "shotIdx": idx,
                "id": raw_name or f"item-{idx + 1}",
                "anchor": anchor,
                "wayId": way_id,
                "wayName": way["name"],
                "screenGroup": screen_group,
                "goalGroup": goal_group,
                "state": state,
                "riskBadge": risk_badge,
                "title": clean_title,
                "slotLabel": slot_label,
                "viewportKind": "phone" if is_mobile else "desktop",
                "expect": expect_text,
                "actual": actual_text,
                "standard": way["pass"],
                "src": src,
                "referenceSrc": str(shot.get("referenceSrc") or "").strip(),
                "annotated": bool(shot.get("annotated", True)),
                "marks": shot.get("marks") if isinstance(shot.get("marks"), list) else [],
                "crumbs": crumbs[:4],
                "actor": "智能体实走",
                "shortDate": short_date,
                "seekSec": chapters_by_name.get(raw_name),
            }
        )

    # 将无关联截图的接口/后端 P0/P1 缺陷实体化进检查账本，杜绝「顶部有阻断缺陷但账本显示 0 项未通过」
    unanchored_blockers = [
        p for p in (p0_items + p1_items)
        if not p.get("anchor") or str(p.get("anchor")) not in matched_anchors
    ]
    for b_idx, prob in enumerate(unanchored_blockers, start=1):
        sev = str(prob.get("severity") or "P1").upper()
        way = WAY_BY_ID["regress"]
        p_title = _strip_md(str(prob.get("title") or f"{sev} 运行态/接口缺陷"))
        p_detail = _strip_md(str(prob.get("detail") or "详见下方缺陷清单日志与接口证据。"))
        items.append(
            {
                "idx": len(items),
                "shotIdx": None,
                "id": f"non-visual-defect-{b_idx}",
                "anchor": "",
                "wayId": "regress",
                "wayName": way["name"],
                "screenGroup": "桌面端主画面",
                "goalGroup": "接口与运行态断言",
                "state": "failed",
                "riskBadge": "",
                "title": f"[{sev}] {p_title}",
                "slotLabel": f"{sev} 接口/日志证据",
                "viewportKind": "desktop",
                "expect": "接口返回正常状态码且无未捕获运行时错误。",
                "actual": p_detail,
                "standard": way["pass"],
                "src": "",
                "referenceSrc": "",
                "annotated": True,
                "marks": [],
                "crumbs": ["运行态门禁", "接口与日志核验", f"缺陷 {b_idx:02d}"],
                "actor": "自动门禁捕获",
                "shortDate": "本轮",
                "seekSec": None,
            }
        )

    if verdict == "fail" and items and not any(it["state"] == "failed" for it in items):
        way = WAY_BY_ID["regress"]
        items.append(
            {
                "idx": len(items),
                "shotIdx": None,
                "id": "verdict-blocker-guard",
                "anchor": "",
                "wayId": "regress",
                "wayName": way["name"],
                "screenGroup": "桌面端主画面",
                "goalGroup": "总判定阻断项",
                "state": "failed",
                "riskBadge": "",
                "title": "报告总判定为不通过（存在阻断放行条件）",
                "slotLabel": "阻断结论",
                "viewportKind": "desktop",
                "expect": "全部放行门禁与核心断言通过。",
                "actual": "本轮总判定为不通过，请结合下方失败焦点与书面台账逐项排查修复后复测。",
                "standard": way["pass"],
                "src": "",
                "referenceSrc": "",
                "annotated": True,
                "marks": [],
                "crumbs": ["总判定", "放行门禁"],
                "actor": "归档守卫",
                "shortDate": "本轮",
                "seekSec": None,
            }
        )

    total = len(items)
    passed_cnt = sum(1 for it in items if it["state"] == "passed")
    failed_cnt = sum(1 for it in items if it["state"] == "failed")
    idle_cnt = sum(1 for it in items if it["state"] == "idle")

    active_ways = []
    for w in WAY_SPECS:
        w_items = [it for it in items if it["wayId"] == w["id"]]
        if w_items:
            active_ways.append(
                {
                    **w,
                    "passed": sum(1 for it in w_items if it["state"] == "passed"),
                    "failed": sum(1 for it in w_items if it["state"] == "failed"),
                    "idle": sum(1 for it in w_items if it["state"] == "idle"),
                    "total": len(w_items),
                }
            )

    # 首屏一句话只说人话（能不能用、下一步干嘛）；所有数字交给紧随其后的结构化指标条表达，绝不文字复读数字，
    # 且绝不把程序兜底占位项（verdict-blocker-guard）的套话标题拼进首屏导语。
    first_fail = next(
        (it["title"] for it in items if it["state"] == "failed" and it.get("id") != "verdict-blocker-guard"),
        "",
    )
    if not first_fail:
        first_fail = next(
            (
                _strip_md(str(p.get("title") or ""))
                for p in problem_items
                if str(p.get("severity") or "").upper() in {"P0", "P1", "P2"} and str(p.get("title") or "").strip()
            ),
            "",
        )
    short_fail = (first_fail[:22] + "...") if len(first_fail) > 24 else first_fail
    if verdict == "fail" or failed_cnt > 0:
        plain_lead = (
            f"「{short_fail}」没通过，修好复测后再放行。"
            if short_fail
            else "本轮存在阻断放行问题，修好复测后再放行。"
        )
    elif verdict == "conditional":
        if idle_cnt > 0:
            plain_lead = "已测功能正常，还有待测项没跑完，补测后再定。"
        elif p2_count > 0 and gap_count > 0:
            plain_lead = "主流程能正常用，有小问题和未测边界待确认。"
        elif p2_count > 0:
            plain_lead = "主流程能正常用，有非阻断小问题待确认。"
        else:
            plain_lead = "已测功能都能正常用，有未测边界待确认。"
    else:
        if idle_cnt > 0:
            plain_lead = "已测部分正常，剩余待测项跑完即可放行。"
        elif gap_count > 0:
            plain_lead = "走了一遍没发现问题，可以放行（未测边界见缺口）。"
        else:
            plain_lead = "走了一遍没发现问题，可以放行。"

    ssot = {
        "verdict": verdict,
        "items": items,
        "total": total,
        "passed_cnt": passed_cnt,
        "failed_cnt": failed_cnt,
        "idle_cnt": idle_cnt,
        "shot_count": len(manifest),
        "p0_count": p0_count,
        "p1_count": p1_count,
        "p2_count": p2_count,
        "defect_total": defect_total,
        "gap_count": gap_count,
        "active_ways": active_ways,
        "plain_lead": plain_lead,
    }
    _assert_ssot_invariants(ssot)
    return ssot


def build_design_ledger_html(
    *,
    title: str,
    verdict: str,
    markdown_content: str,
    manifest: list[dict],
    figure_srcs: dict[str, str],
    video_chapters: list[dict] | None,
    report_time: str,
    problem_items: list[dict] | None,
    figure_key_fn,
    figure_anchor_fn,
    evidence_caption_fn,
    ssot: dict | None = None,
    row_gap_count: int = 0,
    generator_meta: dict | None = None,
) -> str:
    if not manifest:
        return ""

    if ssot is None:
        ssot = compute_report_ssot(
            verdict=verdict,
            markdown_content=markdown_content,
            manifest=manifest,
            figure_srcs=figure_srcs,
            video_chapters=video_chapters,
            problem_items=problem_items,
            row_gap_count=row_gap_count,
            figure_key_fn=figure_key_fn,
            figure_anchor_fn=figure_anchor_fn,
            evidence_caption_fn=evidence_caption_fn,
        )

    items = ssot["items"]
    total = ssot["total"]
    passed_cnt = ssot["passed_cnt"]
    failed_cnt = ssot["failed_cnt"]
    idle_cnt = ssot["idle_cnt"]
    active_ways = ssot["active_ways"]
    p0_count = ssot["p0_count"]
    p1_count = ssot["p1_count"]
    p2_count = ssot["p2_count"]
    defect_total = ssot["defect_total"]
    gap_count = ssot["gap_count"]
    target_url, branch_name = _extract_target_links(markdown_content)

    # 1. 子标签栏（总览 + 各验收方式）
    tab_btns = [
        f'<button type="button" role="tab" aria-selected="true" data-dc-way="overview">'
        f'总览<small>{passed_cnt}/{total}</small></button>'
    ]
    for w in active_ways:
        tab_btns.append(
            f'<button type="button" role="tab" aria-selected="false" data-dc-way="{w["id"]}">'
            f'{html.escape(w["name"])}<small>{w["passed"]}/{w["total"]}</small></button>'
        )
    is_local_target = bool(re.search(r"://(?:127\.0\.0\.1|localhost)(?:[:/]|$)", target_url, re.I))
    target_link_label = "本地演练地址（仅取证本机可开）" if is_local_target else "打开被测页面"
    target_link_html = (
        f'<a class="dc-target-link" data-external-link href="{html.escape(target_url, quote=True)}" target="_blank" rel="noopener noreferrer" title="{html.escape(target_url, quote=True)}">{target_link_label} &nearr;</a>'
        if target_url
        else ""
    )

    # 2. 顶部总览卡（一共 N 项检查 + 右侧签收结论与精确缺陷分级算式 + 底部四步流水线）
    pass_pct = (passed_cnt / total * 100.0) if total else 0.0
    fail_pct = (failed_cnt / total * 100.0) if total else 0.0
    bar_Segs = []
    if pass_pct > 0:
        bar_Segs.append(f'<i data-state="passed" style="width:{pass_pct:.2f}%"></i>')
    if fail_pct > 0:
        bar_Segs.append(f'<i data-state="failed" style="width:{fail_pct:.2f}%"></i>')

    round_meta_parts = ["实走新测"]
    if branch_name:
        round_meta_parts.append(f"分支 {branch_name}")
    if report_time:
        round_meta_parts.append(report_time)
    round_meta_html = html.escape(" · ".join(round_meta_parts))

    if verdict == "fail" or failed_cnt > 0:
        go_class = "is-fail"
        go_title = "先别签收"
    elif verdict == "conditional":
        go_class = ""
        go_title = "确认后可签收"
    else:
        go_class = "is-pass"
        go_title = "可以签收"

    defect_pills_html = (
        '<div class="dc-defect-pills" aria-label="问题分级计数">'
        f'<span class="dc-dpill{" is-bad" if p0_count else ""}">P0 <b>{p0_count}</b></span>'
        f'<span class="dc-dpill{" is-bad" if p1_count else ""}">P1 <b>{p1_count}</b></span>'
        f'<span class="dc-dpill{" is-warn" if p2_count else ""}">P2 <b>{p2_count}</b></span>'
        f'<span class="dc-dpill{" is-gap" if gap_count else ""}">缺口 <b>{gap_count}</b></span>'
        '</div>'
    )

    notes_bullets = []
    non_gap_probs = [p for p in (problem_items or []) if str(p.get("severity") or "").upper() != "P3"]
    gap_probs = [p for p in (problem_items or []) if str(p.get("severity") or "").upper() == "P3"]
    picked_probs = non_gap_probs[:3] + gap_probs[:2]
    for p_it in picked_probs:
        t_str = _strip_md(str(p_it.get("title") or "")).rstrip(")）")
        d_str = _strip_md(str(p_it.get("detail") or "")).rstrip(")）")
        sev_b = str(p_it.get("badge") or p_it.get("severity") or "").strip()
        prefix = f"[{sev_b}] " if (sev_b and not t_str.upper().startswith(sev_b.upper())) else ""
        if t_str:
            short_d = (d_str[:38].rstrip(" ，,、；;/") + "...") if len(d_str) > 40 else d_str
            notes_bullets.append(f"{prefix}{t_str}" if not short_d else f"{prefix}{t_str}（{short_d}）")
    go_list_block = (
        '<ul class="dc-left">' + "".join(f"<li>{html.escape(line)}</li>" for line in notes_bullets) + "</ul>"
        if notes_bullets
        else ""
    )

    wrong_detail = f"{failed_cnt} 项没过" if failed_cnt else (f"P2 {p2_count}" if p2_count else "0")
    wrong_done = " data-done" if failed_cnt == 0 else ""

    # 3. 原理抽屉（点击某个验收方式 Tab 或「怎么查的 >」展开）
    why_cards = []
    for w in active_ways:
        how_lis = "".join(f"<li>{html.escape(step)}</li>" for step in w["how"])
        why_cards.append(
            f'<section class="dc-why" data-dc-why="{w["id"]}" hidden>'
            f'<header><h3>{html.escape(w["name"])}：{html.escape(w["ask"])}</h3>'
            f'<button type="button" class="dc-why-close" data-dc-why-close>收起原理</button></header>'
            f'<div class="dc-why-body"><dl>'
            f'<dt>查什么</dt><dd>{html.escape(w["what"])}</dd>'
            f'<dt>怎么做</dt><dd><ol>{how_lis}</ol></dd>'
            f'<dt>怎么算通过</dt><dd>{html.escape(w["pass"])}</dd>'
            f'<dt>谁查谁判定</dt><dd>{html.escape(w["who"])}</dd>'
            f'</dl></div></section>'
        )

    # 4. 构造单行 HTML（默认自动展开首条失败项，若全通过则全部保持折叠干净列表、点击即就地展开双栏证据）
    first_open_idx = next((i for i, it in enumerate(items) if it["state"] == "failed"), -1)

    def _render_item_row(it: dict) -> str:
        is_open = it["idx"] == first_open_idx
        exp_str = "true" if is_open else "false"
        detail_hidden = "" if is_open else " hidden"
        open_attr = ' data-open="true"' if is_open else ""
        st = it["state"]
        mark_inner = _SVG_CHECK if st == "passed" else ("!" if st == "failed" else "")
        mark_text = {"passed": "通过", "failed": "没通过", "idle": "待执行"}.get(st, "通过")

        has_custom_expect = (
            it["expect"]
            and it["expect"] != it["title"]
            and it["expect"] != it["standard"]
        )
        summary_line = (
            f'<em>实际：{html.escape(it["actual"][:68])}</em>'
            if st == "failed"
            else (
                f'<span>{html.escape(it["actual"][:68])}</span>'
                if it.get("riskBadge")
                else (
                    f'<span>{html.escape(it["expect"][:68])}</span>'
                    if has_custom_expect
                    else ""
                )
            )
        )
        seek_pill = (
            f'<b>{_fmt_mmss(it["seekSec"])}</b>'
            if it["seekSec"] is not None
            else ""
        )
        src_esc = html.escape(it["src"], quote=True)
        has_img = bool(it["src"])
        zoom_idx = it.get("shotIdx")
        rings_html = ""
        if has_img and it["marks"] and not it["annotated"]:
            rings = []
            for mk in it["marks"][:12]:
                x = float(mk.get("x") or 0) * 100
                y = float(mk.get("y") or 0) * 100
                w = float(mk.get("w") or 0) * 100
                h = float(mk.get("h") or 0) * 100
                rings.append(f'<i class="dc-ring" style="left:{x:.2f}%;top:{y:.2f}%;width:{w:.2f}%;height:{h:.2f}%"></i>')
            rings_html = "".join(rings)

        if has_img and it["referenceSrc"]:
            ref_esc = html.escape(it["referenceSrc"], quote=True)
            pair_cls = "dc-pair"
            figures_pair = (
                f'<figure><button type="button" class="dc-img-box" data-dc-zoom="{zoom_idx}">'
                f'<img src="{ref_esc}" alt="设计稿" loading="lazy"/></button><figcaption>设计稿</figcaption></figure>'
                f'<figure><button type="button" class="dc-img-box" data-dc-zoom="{zoom_idx}">'
                f'<img src="{src_esc}" alt="真实页面" loading="lazy"/>{rings_html}</button>'
                f'<figcaption>真实页面 · 圈出的是核对位置</figcaption></figure>'
            )
        elif has_img:
            pair_cls = "dc-pair is-single"
            figures_pair = (
                f'<figure><button type="button" class="dc-img-box" data-dc-zoom="{zoom_idx}">'
                f'<img src="{src_esc}" alt="真实页面" loading="lazy"/>{rings_html}</button>'
                f'<figcaption>真实页面 · 点击放大核查原图</figcaption></figure>'
            )
        else:
            pair_cls = "dc-pair is-single"
            figures_pair = (
                '<div class="dc-empty" style="text-align:left">'
                '<strong>运行态 / 接口证据（无单独截图）</strong>'
                '<p style="margin:6px 0 0;font-size:12.5px">本项来自接口返回码、控制台异常或书面缺陷台账，详见右侧实际结果与下方书面台账。</p>'
                '</div>'
            )

        crumbs_spans = []
        for c_i, c_txt in enumerate(it["crumbs"]):
            sep = _SVG_CHEVRON_RIGHT if c_i > 0 else ""
            crumbs_spans.append(f"<span>{sep}{html.escape(c_txt)}</span>")

        seek_btn = (
            f'<button type="button" data-dc-seek="{it["seekSec"]:.2f}">跳至实走视频 ({_fmt_mmss(it["seekSec"])})</button>'
            if it["seekSec"] is not None
            else ""
        )
        zoom_btn = (
            f'<button type="button" data-dc-zoom="{zoom_idx}">放大查看标注原图</button>'
            if has_img and zoom_idx is not None
            else ""
        )
        shot_thumb = (
            f'<span class="dc-shot"><img src="{src_esc}" alt="" loading="lazy"/></span>'
            if has_img
            else '<span class="dc-shot is-no-img">接口/日志</span>'
        )
        risk_pill = (
            f'<em class="dc-risk-pill">{html.escape(it["riskBadge"])}</em>'
            if it.get("riskBadge")
            else ""
        )

        date_sub = f'<small>{html.escape(it["shortDate"])}</small>' if it["shortDate"] else ""
        return (
            f'<li class="dc-row" data-dc-row data-state="{st}" data-way="{it["wayId"]}" '
            f'data-screen="{html.escape(it["screenGroup"], quote=True)}" '
            f'data-goal="{html.escape(it["goalGroup"], quote=True)}"{open_attr}>'
            f'<button type="button" class="dc-row-head" aria-expanded="{exp_str}" data-dc-row-toggle>'
            f'<span class="dc-mark" data-state="{st}"><i>{mark_inner}</i><b>{mark_text}</b></span>'
            f'<span class="dc-what"><strong>{html.escape(it["title"])}{risk_pill}</strong>'
            f'<small><span class="dc-slot">{html.escape(it["slotLabel"])}</span>{summary_line}</small></span>'
            f'<span class="dc-when">{seek_pill}{date_sub}</span>'
            f'{shot_thumb}'
            f'{_SVG_CHEVRON_DOWN}</button>'
            f'<div class="dc-detail"{detail_hidden}>'
            f'<div class="{pair_cls}" data-viewport="{it["viewportKind"]}">{figures_pair}</div>'
            f'<div class="dc-detail-info">'
            f'<p class="dc-path">{"".join(crumbs_spans)}</p>'
            f'<dl class="dc-facts">'
            f'<dt>应该看到</dt><dd>{html.escape(it["expect"])}</dd>'
            f'<dt>实际看到</dt><dd>{html.escape(it["actual"])}</dd>'
            f'<dt>怎么判</dt><dd>{html.escape(it["standard"])}</dd>'
            f'</dl>'
            f'<div class="dc-detail-actions">{seek_btn}{zoom_btn}</div>'
            f'</div></div></li>'
        )

    def _render_group_card(mode_name: str, gid: str, gname: str, ghint: str, gitems: list[dict], way_id_for_link: str = "") -> str:
        gp = sum(1 for it in gitems if it["state"] == "passed")
        gf = sum(1 for it in gitems if it["state"] == "failed")
        gt = len(gitems)
        gp_pct = (gp / gt * 100.0) if gt else 0.0
        gf_pct = (gf / gt * 100.0) if gt else 0.0
        fail_em = f'<em data-dc-gfail>{gf} 项没通过</em>' if gf > 0 else '<em data-dc-gfail hidden></em>'
        way_btn = (
            f'<button type="button" class="dc-way-btn" data-dc-open-why="{way_id_for_link}">怎么查的{_SVG_CHEVRON_RIGHT}</button>'
            if way_id_for_link
            else '<span></span>'
        )
        rows_html = "".join(_render_item_row(it) for it in gitems)
        hidden_attr = "" if mode_name == "way" else " hidden"
        id_attr = f' id="dc-way-card-{html.escape(gid, quote=True)}"' if mode_name == "way" else ""
        hint_html = f"<small>{html.escape(ghint)}</small>" if ghint else ""
        return (
            f'<section class="dc-group"{id_attr} data-dc-group-mode="{mode_name}" data-dc-group-id="{html.escape(gid, quote=True)}"{hidden_attr}>'
            f'<header><h4>{html.escape(gname)}{hint_html}</h4>'
            f'<span class="dc-count"><b data-dc-gpass>{gp}</b>/<span data-dc-gtotal>{gt}</span> 通过{fail_em}</span>'
            f'<div class="dc-bar" data-dc-gbar>'
            f'<i data-state="passed" data-dc-gbar-pass style="width:{gp_pct:.2f}%"></i>'
            f'<i data-state="failed" data-dc-gbar-fail style="width:{gf_pct:.2f}%"></i>'
            f'</div>{way_btn}</header>'
            f'<ul class="dc-list">{rows_html}</ul></section>'
        )

    group_cards = []
    # 按方式分组（默认展示）
    for w in active_ways:
        w_items = [it for it in items if it["wayId"] == w["id"]]
        group_cards.append(_render_group_card("way", w["id"], w["name"], w["ask"], w_items, way_id_for_link=w["id"]))
    # 按画面分组
    for s_name, s_hint in (("桌面端主画面", "1440x900 桌面视口"), ("移动端触控画面", "390x844 独立触控视口")):
        s_items = [it for it in items if it["screenGroup"] == s_name]
        if s_items:
            group_cards.append(_render_group_card("screen", s_name, s_name, s_hint, s_items))
    # 按目标分组（仅当存在独立于验收方式之外的真实模块/目标分组时才展示「按目标」按钮，避免与「按方式」100% 雷同）
    has_distinct_goals = any(it["goalGroup"] != it["wayName"] for it in items)
    seen_goals: list[str] = []
    if has_distinct_goals:
        for it in items:
            if it["goalGroup"] not in seen_goals:
                seen_goals.append(it["goalGroup"])
        for g_name in seen_goals:
            g_items = [it for it in items if it["goalGroup"] == g_name]
            group_cards.append(_render_group_card("goal", g_name, g_name, "业务验收目标", g_items))

    ssot_payload = {
        "verdict": verdict,
        "totalChecks": total,
        "passedChecks": passed_cnt,
        "failedChecks": failed_cnt,
        "idleChecks": idle_cnt,
        "screenshots": ssot["shot_count"],
        "defects": {
            "total": defect_total,
            "P0": p0_count,
            "P1": p1_count,
            "P2": p2_count,
        },
        "scopeGaps": gap_count,
    }
    if isinstance(generator_meta, dict) and generator_meta:
        ssot_payload["generator"] = generator_meta
    ssot_json = json.dumps(ssot_payload, ensure_ascii=False).replace("</", "<\\/")
    check_done = ' data-done' if idle_cnt == 0 else ''

    return (
        '<section class="dw-acceptance dc-workspace" id="design-acceptance-ledger" data-design-ledger aria-label="结构化验收账本">'
        f'<script type="application/json" id="report-ssot-summary">{ssot_json}</script>'
        f'<div class="dc-tabbar"><div class="dc-tabs" role="tablist" aria-label="验收方式">{"".join(tab_btns)}</div>{target_link_html}</div>'
        '<div class="dc-top">'
        f'<div class="dc-total"><h3>一共 {total} 项检查</h3>'
        '<p>'
        f'<span><span class="dc-mark" data-state="passed"><i>{_SVG_CHECK}</i><b>通过</b></span> <b>{passed_cnt}</b></span>'
        f'<span><span class="dc-mark" data-state="failed"><i>!</i><b>没通过</b></span> <b>{failed_cnt}</b></span>'
        f'<span><span class="dc-mark" data-state="idle"><i></i><b>待执行</b></span> <b>{idle_cnt}</b></span>'
        '</p>'
        f'<div class="dc-bar" role="progressbar" aria-valuemin="0" aria-valuemax="{max(total, 1)}" aria-valuenow="{passed_cnt + failed_cnt}">{"".join(bar_Segs)}</div>'
        f'<small class="dc-round">{round_meta_html}</small></div>'
        f'<div class="dc-go"><strong class="{go_class}">{html.escape(go_title)}</strong>'
        f'{defect_pills_html}'
        f'{go_list_block}</div>'
        '<ol class="dc-steps" aria-label="走到哪一步">'
        f'<li data-done><b>{_SVG_CHECK}</b><span><strong>列检查项</strong><small>{total}</small></span></li>'
        f'<li{check_done}><b>{_SVG_CHECK if idle_cnt == 0 else "!"}</b><span><strong>查</strong><small>{total - idle_cnt}/{total}</small></span></li>'
        f'<li{check_done}><b>{_SVG_CHECK if idle_cnt == 0 else "!"}</b><span><strong>判定</strong><small>{passed_cnt + failed_cnt}/{total}</small></span></li>'
        f'<li{wrong_done}><b>{_SVG_CHECK if failed_cnt == 0 else "!"}</b><span><strong>易错清单</strong><small>{html.escape(wrong_detail)}</small></span></li>'
        '</ol></div>'
        f'{"".join(why_cards)}'
        '<div class="dc-tools">'
        '<div class="dc-filter" role="group" aria-label="按结果筛选">'
        f'<button type="button" data-dc-filter="all" aria-pressed="true">全部 <small>{total}</small></button>'
        f'<button type="button" data-dc-filter="failed" aria-pressed="false">没通过 <small>{failed_cnt}</small></button>'
        f'<button type="button" data-dc-filter="idle" aria-pressed="false">待执行 <small>{idle_cnt}</small></button>'
        f'<button type="button" data-dc-filter="passed" aria-pressed="false">通过 <small>{passed_cnt}</small></button>'
        '</div>'
        '<div class="dc-by" role="group" aria-label="分组">'
        '<button type="button" data-dc-by="way" aria-pressed="true">按方式</button>'
        '<button type="button" data-dc-by="screen" aria-pressed="false">按画面</button>'
        f'{"<button type=\"button\" data-dc-by=\"goal\" aria-pressed=\"false\">按目标</button>" if has_distinct_goals else ""}'
        '</div></div>'
        f'{"".join(group_cards)}'
        '<p class="dc-empty" data-dc-empty hidden>当前筛选条件下没有检查项。</p>'
        '</section>'
    )


def summarize_ledger_navigation(ssot: dict) -> dict:
    """直接从唯一真源 SSOT 提取目录摘要，零重复分类判据、零数值漂移。"""
    if not ssot or not ssot.get("total"):
        return {"total": 0, "passed": 0, "failed": 0, "ways": []}
    return {
        "total": ssot["total"],
        "passed": ssot["passed_cnt"],
        "failed": ssot["failed_cnt"],
        "ways": [
            {
                "id": w["id"],
                "name": w["name"],
                "ask": w["ask"],
                "passed": w["passed"],
                "total": w["total"],
            }
            for w in (ssot.get("active_ways") or [])
        ],
    }


DESIGN_LEDGER_JS = """
  // ── 主题切换与 CDS《设计》验收账本交互 ──
  var themeToggleBtn=document.querySelector('[data-theme-toggle]');
  if(themeToggleBtn){
    themeToggleBtn.addEventListener('click',function(){
      var root=document.documentElement;
      var cur=root.getAttribute('data-theme');
      var sysDark=window.matchMedia&&window.matchMedia('(prefers-color-scheme: dark)').matches;
      var isDark=cur==='dark'||(!cur&&sysDark);
      var next=isDark?'light':'dark';
      root.setAttribute('data-theme',next);
      themeToggleBtn.textContent=next==='dark'?'浅色主题':'深色主题';
    });
  }
  var ledger=document.querySelector('[data-design-ledger]');
  if(ledger){
    var dcWay='overview';
    var dcState='all';
    var dcGroupBy='way';
    var wayTabs=Array.prototype.slice.call(ledger.querySelectorAll('[data-dc-way]'));
    var stateBtns=Array.prototype.slice.call(ledger.querySelectorAll('[data-dc-filter]'));
    var byBtns=Array.prototype.slice.call(ledger.querySelectorAll('[data-dc-by]'));
    var whyCards=Array.prototype.slice.call(ledger.querySelectorAll('[data-dc-why]'));
    var groupCards=Array.prototype.slice.call(ledger.querySelectorAll('[data-dc-group-mode]'));
    var emptyHint=ledger.querySelector('[data-dc-empty]');
    function showWhyCard(wayId){
      whyCards.forEach(function(card){
        card.hidden=(card.getAttribute('data-dc-why')!==wayId);
      });
    }
    function syncLedger(){
      var activeMode=(dcWay!=='overview')?'way':dcGroupBy;
      var totalVisible=0;
      groupCards.forEach(function(card){
        if(card.getAttribute('data-dc-group-mode')!==activeMode){
          card.hidden=true;
          return;
        }
        if(dcWay!=='overview'&&card.getAttribute('data-dc-group-id')!==dcWay){
          card.hidden=true;
          return;
        }
        var rows=Array.prototype.slice.call(card.querySelectorAll('[data-dc-row]'));
        var visRows=0,visPass=0,visFail=0;
        rows.forEach(function(row){
          var rowState=row.getAttribute('data-state');
          var rowWay=row.getAttribute('data-way');
          var ok=(dcWay==='overview'||rowWay===dcWay)&&(dcState==='all'||rowState===dcState);
          row.hidden=!ok;
          if(ok){
            visRows+=1;
            if(rowState==='passed') visPass+=1;
            else if(rowState==='failed') visFail+=1;
          }
        });
        card.hidden=(visRows===0);
        var gp=card.querySelector('[data-dc-gpass]');
        var gt=card.querySelector('[data-dc-gtotal]');
        var gfEl=card.querySelector('[data-dc-gfail]');
        var gbarPass=card.querySelector('[data-dc-gbar-pass]');
        var gbarFail=card.querySelector('[data-dc-gbar-fail]');
        if(gp) gp.textContent=String(visPass);
        if(gt) gt.textContent=String(visRows);
        if(gfEl){
          gfEl.hidden=(visFail===0);
          gfEl.textContent=visFail>0?(visFail+' 项没通过'):'';
        }
        if(gbarPass) gbarPass.style.width=(visRows>0?(visPass/visRows*100).toFixed(2):'0')+'%';
        if(gbarFail) gbarFail.style.width=(visRows>0?(visFail/visRows*100).toFixed(2):'0')+'%';
        totalVisible+=visRows;
      });
      if(emptyHint) emptyHint.hidden=(totalVisible>0);
    }
    wayTabs.forEach(function(tab){
      tab.addEventListener('click',function(){
        dcWay=tab.getAttribute('data-dc-way')||'overview';
        if(dcWay!=='overview'){
          dcGroupBy='way';
          byBtns.forEach(function(b){b.setAttribute('aria-pressed',b.getAttribute('data-dc-by')==='way'?'true':'false');});
        }
        wayTabs.forEach(function(t){t.setAttribute('aria-selected',t===tab?'true':'false');});
        showWhyCard(dcWay==='overview'?'':dcWay);
        syncLedger();
      });
    });
    stateBtns.forEach(function(btn){
      btn.addEventListener('click',function(){
        dcState=btn.getAttribute('data-dc-filter')||'all';
        stateBtns.forEach(function(b){b.setAttribute('aria-pressed',b===btn?'true':'false');});
        syncLedger();
      });
    });
    byBtns.forEach(function(btn){
      btn.addEventListener('click',function(){
        dcGroupBy=btn.getAttribute('data-dc-by')||'way';
        dcWay='overview';
        wayTabs.forEach(function(t){t.setAttribute('aria-selected',t.getAttribute('data-dc-way')==='overview'?'true':'false');});
        byBtns.forEach(function(b){b.setAttribute('aria-pressed',b===btn?'true':'false');});
        showWhyCard('');
        syncLedger();
      });
    });
    window.__ensureLedgerWayCardsVisible=function(){
      dcWay='overview';
      dcGroupBy='way';
      dcState='all';
      wayTabs.forEach(function(t){t.setAttribute('aria-selected',t.getAttribute('data-dc-way')==='overview'?'true':'false');});
      byBtns.forEach(function(b){b.setAttribute('aria-pressed',b.getAttribute('data-dc-by')==='way'?'true':'false');});
      stateBtns.forEach(function(b){b.setAttribute('aria-pressed',b.getAttribute('data-dc-filter')==='all'?'true':'false');});
      syncLedger();
    };
    ledger.addEventListener('click',function(ev){
      var openWhy=ev.target.closest&&ev.target.closest('[data-dc-open-why]');
      if(openWhy){
        var wid=openWhy.getAttribute('data-dc-open-why')||'';
        var targetCard=ledger.querySelector('[data-dc-why="'+wid+'"]');
        if(targetCard) targetCard.hidden=!targetCard.hidden;
        return;
      }
      if(ev.target.closest&&ev.target.closest('[data-dc-why-close]')){
        showWhyCard('');
        return;
      }
      var zoomBtn=ev.target.closest&&ev.target.closest('[data-dc-zoom]');
      if(zoomBtn){
        var zIdx=parseInt(zoomBtn.getAttribute('data-dc-zoom')||'0',10)||0;
        openLightbox(zIdx);
        return;
      }
      var seekBtn=ev.target.closest&&ev.target.closest('[data-dc-seek]');
      if(seekBtn){
        var sec=parseFloat(seekBtn.getAttribute('data-dc-seek')||'0')||0;
        if(window.__revealAndSeekVideo){
          window.__revealAndSeekVideo(sec);
        }else{
          var modeVideoBtn=viewer&&viewer.querySelector('[data-vw-mode="video"]');
          if(modeVideoBtn) modeVideoBtn.click();
          var vEl=viewer&&viewer.querySelector('video');
          if(vEl){
            try{vEl.currentTime=sec;}catch(e){}
            var p=vEl.play();
            if(p&&p.catch) p.catch(function(){});
          }
        }
        return;
      }
      var rowBtn=ev.target.closest&&ev.target.closest('[data-dc-row-toggle]');
      if(rowBtn){
        var row=rowBtn.closest('[data-dc-row]');
        var detail=row&&row.querySelector('.dc-detail');
        if(!row||!detail) return;
        var nextOpen=rowBtn.getAttribute('aria-expanded')!=='true';
        rowBtn.setAttribute('aria-expanded',nextOpen?'true':'false');
        row.setAttribute('data-open',nextOpen?'true':'false');
        detail.hidden=!nextOpen;
      }
    });
  }
  // ── 外链打开双保险：宿主沙箱支持 allow-popups 时直接新开标签页；旧版严格沙箱拦截时自动复制地址并给出浅深自适应提示框 ──
  function copyTextSyncFallback(text){
    var ok=false;
    try{
      var ta=document.createElement('textarea');
      ta.value=text;
      ta.setAttribute('readonly','readonly');
      ta.style.position='fixed';
      ta.style.top='-9999px';
      ta.style.opacity='0';
      document.body.appendChild(ta);
      ta.select();
      ok=Boolean(document.execCommand&&document.execCommand('copy'));
      document.body.removeChild(ta);
    }catch(err){ok=false;}
    if(navigator.clipboard&&navigator.clipboard.writeText){
      navigator.clipboard.writeText(text).catch(function(){});
    }
    return ok;
  }
  var extPopover=null;
  function showExternalUrlFallback(url){
    copyTextSyncFallback(url);
    if(!extPopover){
      extPopover=document.createElement('div');
      extPopover.className='dc-ext-popover';
      extPopover.setAttribute('data-ext-popover','true');
      extPopover.innerHTML='<div class="dc-ext-head"><span class="dc-ext-pill" data-ext-pill>已复制被测页面地址</span><button type="button" class="dc-ext-close" data-ext-close>关闭</button></div>'
        +'<p class="dc-ext-tip">当前嵌入容器沙箱限制直接弹出新窗口，已为您自动复制地址，新建浏览器标签页粘贴即可直达：</p>'
        +'<div class="dc-ext-row"><input class="dc-ext-input" type="text" readonly data-ext-input/><button type="button" class="dc-ext-copy" data-ext-copy>再次复制</button></div>';
      document.body.appendChild(extPopover);
      extPopover.querySelector('[data-ext-close]').addEventListener('click',function(){extPopover.hidden=true;});
      extPopover.querySelector('[data-ext-copy]').addEventListener('click',function(){
        var inp=extPopover.querySelector('[data-ext-input]');
        copyTextSyncFallback(inp.value);
        inp.focus({preventScroll:true});
        inp.select();
        extPopover.querySelector('[data-ext-pill]').textContent='已重新复制地址';
      });
    }
    var inputEl=extPopover.querySelector('[data-ext-input]');
    inputEl.value=url;
    extPopover.querySelector('[data-ext-pill]').textContent='已复制被测页面地址';
    extPopover.hidden=false;
    try{inputEl.focus({preventScroll:true});inputEl.select();}catch(err){}
  }
  document.addEventListener('click',function(ev){
    var ext=ev.target.closest&&ev.target.closest('a[href^="http://"],a[href^="https://"]');
    if(!ext) return;
    var url=ext.getAttribute('href')||'';
    if(!url) return;
    ev.preventDefault();
    var opened=null;
    try{opened=window.open(url,'_blank','noopener,noreferrer');}catch(err){opened=null;}
    if(!opened) showExternalUrlFallback(url);
  });
"""
