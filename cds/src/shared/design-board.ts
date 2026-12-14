/* CDS 设计自由画板（类 FigJam 多 HTML 2D 画布）共享契约、高保真沙箱画面模板与国际开放标准转换器
 * 对齐开放标准：
 * 1. JSON Canvas Spec 1.0 (https://jsoncanvas.org) — 空间节点 (x, y, width, height) 与 file 引用
 * 2. Claude Design Portable .dc.html — 单文件自包含多画框离线可交互 HTML 包（双向无损导入导出）
 * 3. W3C Design Tokens Community Group (DTCG 2025.10) — $type / $value 标准设计令牌导出
 */
import type { DesignEntry, DesignScope } from './design-workspace.js';

export type DesignBoardTemplateKind =
  | 'mob-1a'
  | 'mob-1b'
  | 'mob-1c'
  | 'mob-1d'
  | 'mob-1e'
  | 'gw-split'
  | 'gw-matrix'
  | 'cds-tree'
  | 'cds-table'
  | 'cds-lanes';

export interface DesignBoardFrame {
  id: string;
  code: string;
  title: string;
  file: string;
  x: number;
  y: number;
  width: number;
  height: number;
  template?: DesignBoardTemplateKind;
  /** 独立 HTML 源码（在 <iframe sandbox="allow-scripts"> 中硬隔离渲染） */
  html?: string;
  /** 列表摘要投影省去大体积 HTML 时的字节数与省略标记 */
  htmlBytes?: number;
  htmlOmitted?: boolean;
}

export type DesignBoardLayoutMode = 'row' | 'grid' | 'freeform';

export interface DesignBoardEntry {
  id: string;
  projectId: string;
  title: string;
  scope?: DesignScope;
  group?: string;
  createdAt: string;
  updatedAt: string;
  author: { id: string; label: string };
  defaultLayout: DesignBoardLayoutMode;
  deviceHint: string;
  referencedByDesignId?: string;
  referencedByDesignIds?: string[];
  frames: DesignBoardFrame[];
}

export interface DesignBoardListResponse {
  projectId: string;
  boards: DesignBoardEntry[];
}

export interface JsonCanvasFileNode {
  id: string;
  type: 'file';
  file: string;
  label: string;
  x: number;
  y: number;
  width: number;
  height: number;
  x_cds: {
    boardId: string;
    code: string;
    sandbox: string;
  };
}

export interface JsonCanvasEdge {
  id: string;
  fromNode: string;
  toNode: string;
  label?: string;
}

export interface JsonCanvasDocument {
  nodes: JsonCanvasFileNode[];
  edges: JsonCanvasEdge[];
}

export function toJsonCanvasDocument(board: DesignBoardEntry): JsonCanvasDocument {
  return {
    nodes: board.frames.map(frame => ({
      id: frame.id,
      type: 'file',
      file: `frames/${frame.file}`,
      label: `${frame.code} · ${frame.title}`,
      x: Math.round(frame.x),
      y: Math.round(frame.y),
      width: Math.round(frame.width),
      height: Math.round(frame.height),
      x_cds: {
        boardId: board.id,
        code: frame.code,
        sandbox: 'allow-scripts',
      },
    })),
    edges: [],
  };
}

export function applyJsonCanvasDocument(
  board: DesignBoardEntry,
  canvas: Partial<JsonCanvasDocument>,
): DesignBoardEntry {
  const nodes = Array.isArray(canvas.nodes) ? canvas.nodes : [];
  if (!nodes.length) return board;
  const byId = new Map(board.frames.map(frame => [frame.id, frame]));
  const byFile = new Map(board.frames.map(frame => [`frames/${frame.file}`, frame]));
  const nextFrames: DesignBoardFrame[] = [];
  const usedIds = new Set<string>();

  nodes.forEach((node, idx) => {
    if (!node || typeof node !== 'object') return;
    const rawId = typeof node.id === 'string' && node.id.trim() ? node.id.trim() : `frame-${idx + 1}`;
    const rawFile = typeof node.file === 'string' ? node.file.trim() : '';
    const existing = byId.get(rawId) ?? (rawFile ? byFile.get(rawFile) : undefined);
    const code =
      (typeof node.x_cds?.code === 'string' && node.x_cds.code.trim()) ||
      existing?.code ||
      `1${String.fromCharCode(97 + (idx % 26))}`;
    const labelText = typeof node.label === 'string' ? node.label.trim() : '';
    const cleanedTitle = labelText.includes('·')
      ? labelText.split('·').slice(1).join('·').trim()
      : labelText || existing?.title || `画面 ${idx + 1}`;
    const fileBase = rawFile ? rawFile.replace(/^frames\//, '') : existing?.file || `${code}.html`;
    const x = Number.isFinite(node.x) ? Math.round(node.x) : existing?.x ?? 40 + idx * 420;
    const y = Number.isFinite(node.y) ? Math.round(node.y) : existing?.y ?? 28;
    const width = Number.isFinite(node.width)
      ? Math.min(2560, Math.max(220, Math.round(node.width)))
      : existing?.width ?? 375;
    const height = Number.isFinite(node.height)
      ? Math.min(2400, Math.max(220, Math.round(node.height)))
      : existing?.height ?? 660;

    const frameId = existing?.id ?? rawId;
    usedIds.add(frameId);
    nextFrames.push({
      ...existing,
      id: frameId,
      code,
      title: cleanedTitle,
      file: fileBase,
      x,
      y,
      width,
      height,
    });
  });

  for (const leftover of board.frames) {
    if (!usedIds.has(leftover.id)) nextFrames.push(leftover);
  }
  return { ...board, frames: nextFrames };
}

export function buildW3cDesignTokensJson(board: DesignBoardEntry): Record<string, unknown> {
  return {
    $schema: 'https://tr.designtokens.org/format/',
    meta: {
      boardId: board.id,
      title: board.title,
      exportedAt: board.updatedAt,
    },
    color: {
      canvas: {
        surfaceLight: { $type: 'color', $value: '#eeeff3' },
        surfaceDark: { $type: 'color', $value: '#101218' },
        boardAccent: { $type: 'color', $value: '#7c3aed' },
        designAccent: { $type: 'color', $value: '#2563eb' },
      },
    },
    dimension: {
      gridStep: { $type: 'dimension', $value: '24px' },
      frameRadius: { $type: 'dimension', $value: '16px' },
    },
  };
}

function escapeHtmlAttr(raw: string): string {
  return raw
    .replace(/&/g, '&amp;')
    .replace(/"/g, '&quot;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');
}

function unescapeHtmlAttr(raw: string): string {
  return raw
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&amp;/g, '&');
}

function encodeBase64Utf8(text: string): string {
  if (typeof Buffer !== 'undefined') {
    return Buffer.from(text, 'utf8').toString('base64');
  }
  const bytes = new TextEncoder().encode(text);
  let binary = '';
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary);
}

function decodeBase64Utf8(b64: string): string {
  if (typeof Buffer !== 'undefined') {
    return Buffer.from(b64, 'base64').toString('utf8');
  }
  const binary = atob(b64);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
  return new TextDecoder('utf8').decode(bytes);
}

export function buildDefaultFrameHtml(frame: Pick<DesignBoardFrame, 'code' | 'title' | 'file' | 'width' | 'height'>): string {
  return `<!doctype html>
<html lang="zh-CN">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>${escapeHtmlAttr(frame.code)} · ${escapeHtmlAttr(frame.title)}</title>
</head>
<body style="margin:0;padding:18px;background:#ffffff;color:#0f172a;font:14px/1.5 Inter,system-ui,sans-serif;">
  <header style="display:flex;justify-content:space-between;align-items:center;margin-bottom:12px;">
    <strong>${escapeHtmlAttr(frame.code)} · ${escapeHtmlAttr(frame.title)}</strong>
    <code style="font-size:12px;color:#6d28d9;">${Math.round(frame.width)}x${Math.round(frame.height)}</code>
  </header>
  <div style="padding:14px;border-radius:10px;background:#f7f8fb;border:1px solid rgba(15,23,42,0.12);">
    <p style="margin:0;color:#334155;">便携画框文件：${escapeHtmlAttr(frame.file)}</p>
  </div>
</body>
</html>`;
}

const FRAME_BASE_CSS = `
*{box-sizing:border-box;margin:0;padding:0}
html,body{width:100%;height:100%;overflow-x:hidden;overflow-y:auto;font-family:'Inter',-apple-system,BlinkMacSystemFont,'PingFang SC','Microsoft YaHei',sans-serif;-webkit-font-smoothing:antialiased}
button{font-family:inherit;cursor:pointer;border:none;background:none;color:inherit}
.mono{font-family:'JetBrains Mono',ui-monospace,SFMono-Regular,Menlo,Consolas,monospace;font-variant-numeric:tabular-nums}
.shell{width:100%;min-height:100%;padding:16px;display:flex;flex-direction:column;justify-content:space-between;gap:12px;position:relative}
.row{display:flex;align-items:center;justify-content:space-between;gap:8px}
.toast{position:fixed;left:12px;right:12px;bottom:12px;padding:7px 11px;border-radius:9px;background:rgba(124,58,237,0.94);color:#fff;font-size:12px;font-weight:600;box-shadow:0 8px 20px rgba(0,0,0,0.35);opacity:0;pointer-events:none;transform:translateY(6px);transition:all .18s ease;z-index:50;text-align:center}
.toast.on{opacity:1;transform:translateY(0)}
`;

const FRAME_TOAST_JS = `
var __t;
function ping(msg){
  var el=document.getElementById('toast');
  if(!el)return;
  el.textContent=msg;
  el.classList.add('on');
  clearTimeout(__t);
  __t=setTimeout(function(){el.classList.remove('on');},1900);
}
`;

function wrapStandaloneDoc(title: string, extraCss: string, bodyHtml: string, extraJs = ''): string {
  return `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"/><meta name="viewport" content="width=device-width,initial-scale=1"/><title>${escapeHtmlAttr(title)}</title><style>${FRAME_BASE_CSS}${extraCss}</style></head><body>${bodyHtml}<div id="toast" class="toast" role="status"></div><script>${FRAME_TOAST_JS}${extraJs}</script></body></html>`;
}

export function resolveBoardFrameSrcDoc(frame: DesignBoardFrame): string {
  const custom = frame.html?.trim();
  if (custom) {
    if (/^(?:<!doctype\s+html|<html[\s>])/i.test(custom)) {
      return custom;
    }
    return wrapStandaloneDoc(
      `${frame.code} · ${frame.title}`,
      `body{background:#ffffff;color:#0f172a}`,
      `<div class="shell">${custom}</div>`,
    );
  }

  if (!frame.template) {
    return buildDefaultFrameHtml(frame);
  }

  const kind = frame.template;

  if (kind === 'mob-1a') {
    const apps: Array<[string, string, string]> = [
      ['知识库', '#eab308', '128 篇'],
      ['周报', '#22c55e', '第 35 周'],
      ['生图', '#6366f1', '4 张新'],
      ['缺陷', '#ef4444', '3 待确认'],
      ['市场', '#06b6d4', '19 技能'],
      ['早报', '#f97316', '今日已更'],
      ['更新', '#a855f7', 'V2.4'],
      ['评审', '#3b82f6', '2 进行中'],
    ];
    const tiles = apps
      .map(
        ([name, col, sub]) =>
          `<button type="button" class="tile" onclick="ping('1a 宫格点击：进入「${name}」')"><span class="ico" style="background:${col}24;color:${col};border:1px solid ${col}4a">${name.slice(0, 1)}</span><span class="t-name">${name}</span><span class="t-sub">${sub}</span></button>`,
      )
      .join('');
    return wrapStandaloneDoc(
      frame.title,
      `
      body{background:#0d0f14;color:#f1f5f9}
      .pill{padding:2px 8px;border-radius:6px;background:rgba(255,255,255,0.07);color:#cbd5e1;font-size:11px}
      .sec-lbl{font-size:12px;font-weight:600;color:#94a3b8;margin-bottom:8px}
      .card{border-radius:14px;padding:13px;background:#171b24;border:1px solid rgba(255,255,255,0.08);margin-bottom:16px}
      .btn-cont{padding:5px 11px;border-radius:8px;background:rgba(255,255,255,0.11);color:#fff;font-size:12px;font-weight:600}
      .btn-cont:hover{background:rgba(255,255,255,0.19)}
      .subline{margin-top:10px;padding-top:9px;border-top:1px solid rgba(255,255,255,0.06);font-size:11px;color:#64748b}
      .grid4{display:grid;grid-template-columns:repeat(4,minmax(0,1fr));gap:8px}
      .tile{border-radius:12px;padding:10px 4px;background:#161a23;border:1px solid rgba(255,255,255,0.06);display:flex;flex-direction:column;align-items:center;gap:6px;transition:background .15s}
      .tile:hover{background:#1e2431}
      .ico{width:34px;height:34px;border-radius:9px;display:flex;align-items:center;justify-content:center;font-weight:700;font-size:13px}
      .t-name{font-size:12px;font-weight:600;color:#e2e8f0}
      .t-sub{font-size:10.5px;color:#64748b;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;max-width:100%}
      .foot{border-radius:13px;padding:12px 14px;background:#151922;border:1px solid rgba(255,255,255,0.07)}
      `,
      `<div class="shell">
        <div>
          <div class="row" style="font-size:12px;color:#94a3b8;margin-bottom:14px">
            <span class="mono">09:41 · MAP Mobile</span>
            <span class="pill">现状 1:1 基准</span>
          </div>
          <div class="sec-lbl">继续上次</div>
          <div class="card">
            <div class="row">
              <div style="min-width:0">
                <div style="font-size:13px;font-weight:700;white-space:nowrap;overflow:hidden;text-overflow:ellipsis">支付回调重试机制 PRD</div>
                <div style="font-size:12px;color:#94a3b8;margin-top:3px">缺陷智能体 · 3/5 已确认</div>
              </div>
              <button type="button" class="btn-cont" onclick="ping('1a 画面交互：继续上次未完成需求')">继续</button>
            </div>
            <div class="row subline">
              <span>登录页视觉走查配图</span><span>2 小时前</span>
            </div>
          </div>
          <div class="row" style="margin-bottom:9px;font-size:12px">
            <span style="font-weight:600;color:#cbd5e1">常用应用</span>
            <span style="color:#fbbf24;font-weight:600">全部 8</span>
          </div>
          <div class="grid4">${tiles}</div>
        </div>
        <div class="foot row">
          <div>
            <div style="font-size:11.5px;color:#94a3b8">本周团队调用</div>
            <div class="mono" style="font-size:15px;font-weight:700;color:#fff;margin-top:2px">1,420 次</div>
          </div>
          <div style="text-align:right">
            <div style="font-size:12.5px;font-weight:700;color:#34d399">+18.4%</div>
            <div style="font-size:11px;color:#64748b;margin-top:2px">每个成员都有 AI 团队</div>
          </div>
        </div>
      </div>`,
    );
  }

  if (kind === 'mob-1b') {
    return wrapStandaloneDoc(
      frame.title,
      `
      body{background:#111013;color:#f5f5f4}
      .tag{padding:2px 8px;border-radius:6px;background:rgba(234,88,12,0.2);color:#fdba74;font-size:11px;font-weight:600}
      .hero{border-radius:16px;padding:14px;background:linear-gradient(160deg,#241815,#171417);border:1px solid rgba(251,146,60,0.44);margin-bottom:15px}
      .dot{width:8px;height:8px;border-radius:50%;background:#fb923c;display:inline-block;margin-right:6px}
      .bar{width:100%;height:6px;border-radius:99px;background:rgba(255,255,255,0.1);overflow:hidden;margin:11px 0 12px}
      .bar-in{height:100%;border-radius:99px;background:#ea580c;transition:width .25s ease}
      .cta{width:100%;height:36px;border-radius:11px;background:#c2410c;color:#fff;font-size:12.5px;font-weight:600}
      .cta:hover{background:#ea580c}
      .q-item{border-radius:12px;padding:11px 12px;background:#19181d;border:1px solid rgba(255,255,255,0.07);margin-bottom:8px;cursor:pointer}
      .q-item:hover{background:#212027}
      .dock4{display:grid;grid-template-columns:repeat(4,minmax(0,1fr));gap:6px}
      .mini{height:33px;border-radius:9px;background:rgba(255,255,255,0.05);border:1px solid rgba(255,255,255,0.07);font-size:12px;font-weight:500;color:#e7e5e4}
      .mini:hover{background:rgba(255,255,255,0.11)}
      `,
      `<div class="shell">
        <div>
          <div class="row" style="font-size:12px;color:#a8a29e;margin-bottom:10px">
            <span class="mono">星期二 · 09:42</span>
            <span class="tag">工作队列优先</span>
          </div>
          <div style="font-size:19px;font-weight:700;letter-spacing:-0.01em;margin-bottom:13px">今天有 <span style="color:#fb923c">3</span> 件事在等你</div>
          <div class="hero">
            <div class="row" style="font-size:12px;margin-bottom:7px">
              <span style="color:#fb923c;font-weight:600;display:inline-flex;align-items:center"><span class="dot"></span>正在进行</span>
              <span class="mono" style="color:#a8a29e">已跑 12m</span>
            </div>
            <div style="font-size:14px;font-weight:700;margin-bottom:4px">支付回调重试机制 PRD</div>
            <div id="q-sub" style="font-size:12px;color:#d6d3d1">缺陷智能体 · 5 条待确认中已处理 3 条</div>
            <div class="bar"><div id="q-bar" class="bar-in" style="width:68%"></div></div>
            <button id="q-btn" type="button" class="cta" onclick="stepQueue()">继续处理第 4 条确认项 -></button>
          </div>
          <div style="font-size:12px;font-weight:600;color:#a8a29e;margin-bottom:8px">在等你 · 2</div>
          <div class="q-item row" onclick="ping('1b 队列项：打开 V2.4 缺陷收效拍板')">
            <div>
              <div style="font-size:12.5px;font-weight:600">V2.4 缺陷收效核对</div>
              <div style="font-size:11.5px;color:#a8a29e;margin-top:2px">3 条待你拍板 · 1 小时前</div>
            </div>
            <span style="font-size:12px;color:#fdba74;font-weight:600">去拍板 -></span>
          </div>
          <div class="q-item row" onclick="ping('1b 队列项：审阅第 35 周周报草稿')">
            <div>
              <div style="font-size:12.5px;font-weight:600">第 35 周周报草稿已生成</div>
              <div style="font-size:11.5px;color:#a8a29e;margin-top:2px">周报秘书 · 昨天 18:40</div>
            </div>
            <span style="font-size:12px;color:#a8a29e">审阅 -></span>
          </div>
        </div>
        <div>
          <div style="font-size:11.5px;color:#78716c;margin-bottom:7px">快捷应用横滑条</div>
          <div class="dock4">
            <button type="button" class="mini" onclick="ping('1b 快捷启动：知识库')">知识库</button>
            <button type="button" class="mini" onclick="ping('1b 快捷启动：周报')">周报</button>
            <button type="button" class="mini" onclick="ping('1b 快捷启动：生图')">生图</button>
            <button type="button" class="mini" onclick="ping('1b 快捷启动：缺陷')">缺陷</button>
          </div>
        </div>
      </div>`,
      `
      var adv=false;
      function stepQueue(){
        adv=!adv;
        document.getElementById('q-bar').style.width=adv?'84%':'68%';
        document.getElementById('q-sub').textContent=adv?'缺陷智能体 · 5 条待确认中已处理 4 条':'缺陷智能体 · 5 条待确认中已处理 3 条';
        document.getElementById('q-btn').textContent=adv?'已推进至 84% · 点击回看':'继续处理第 4 条确认项 ->';
        ping(adv?'1b 交互：已推进至 84%':'1b 交互：已切回 68% 队列视图');
      }
      `,
    );
  }

  if (kind === 'mob-1c') {
    const agents: Array<[string, string, string, string]> = [
      ['质检员', '3 待确认', '今日收敛 5 条缺陷', '#eab308'],
      ['周报秘书', '草稿就绪', '第 35 周 · 昨天 18:40', '#38bdf8'],
      ['知识馆长', '在岗', '归档 4 份评审纪要', '#34d399'],
      ['架构侦探', '在岗', '完成 2 次调用链追踪', '#a78bfa'],
    ];
    const cards = agents
      .map(
        ([role, badge, desc, col]) =>
          `<button type="button" class="ag-card" data-role="${role}" data-col="${col}" onclick="pickAgent('${role}','${desc}','${col}')"><div class="row" style="margin-bottom:8px"><span style="width:9px;height:9px;border-radius:50%;background:${col}"></span><span style="font-size:11px;padding:2px 6px;border-radius:5px;background:${col}22;color:${col};font-weight:600">${badge}</span></div><div style="font-size:13px;font-weight:700;color:#f1f5f9;margin-bottom:3px">${role}</div><div style="font-size:11.5px;color:#94a3b8;white-space:nowrap;overflow:hidden;text-overflow:ellipsis">${desc}</div></button>`,
      )
      .join('');
    return wrapStandaloneDoc(
      frame.title,
      `
      body{background:#0f131c;color:#f1f5f9}
      .stage{border-radius:16px;padding:14px;background:linear-gradient(145deg,#1d2233,#151926);border:1px solid rgba(167,139,250,0.44);margin-bottom:13px}
      .ava{width:34px;height:34px;border-radius:10px;background:rgba(244,114,182,0.2);color:#f472b6;display:flex;align-items:center;justify-content:center;font-weight:700;font-size:13px;flex:none}
      .bar{width:100%;height:6px;border-radius:99px;background:rgba(255,255,255,0.1);overflow:hidden;margin-top:11px}
      .bar-in{width:75%;height:100%;border-radius:99px;background:#a78bfa}
      .grid2{display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:9px}
      .ag-card{border-radius:13px;padding:11px;text-align:left;background:#161c28;border:1px solid rgba(255,255,255,0.08);transition:border-color .15s,background .15s}
      .ag-card:hover{background:#1d2535}
      .foot{border-radius:12px;padding:10px 13px;background:#161b27;border:1px solid rgba(255,255,255,0.07);font-size:12px}
      `,
      `<div class="shell">
        <div>
          <div style="font-size:12px;font-weight:600;color:#fb923c;margin-bottom:4px">每个成员，都有一支 AI 团队</div>
          <div class="row" style="margin-bottom:13px">
            <span style="font-size:19px;font-weight:700">你的团队</span>
            <span class="mono" style="font-size:12px;color:#34d399;font-weight:600">8 位在岗 · 1 位干活中</span>
          </div>
          <div class="stage">
            <div class="row">
              <div style="display:flex;align-items:center;gap:10px;min-width:0">
                <span id="ag-ava" class="ava">视</span>
                <div style="min-width:0">
                  <div id="ag-name" style="font-size:13px;font-weight:700">视觉设计师</div>
                  <div id="ag-desc" style="font-size:11.5px;color:#94a3b8;margin-top:2px;white-space:nowrap;overflow:hidden;text-overflow:ellipsis">正在出图：百宝箱深浅双主题卡 3/4</div>
                </div>
              </div>
              <span class="mono" style="font-size:12px;color:#c4b5fd;flex:none">约 40s</span>
            </div>
            <div class="bar"><div class="bar-in"></div></div>
          </div>
          <div class="grid2">${cards}</div>
        </div>
        <div class="foot row">
          <span style="color:#94a3b8">点选任意工位可切换主舞台值守预览</span>
          <span class="mono" style="color:#c4b5fd;font-weight:600">在岗 8/8</span>
        </div>
      </div>`,
      `
      function pickAgent(role,desc,col){
        document.getElementById('ag-name').textContent=role;
        document.getElementById('ag-desc').textContent='当前值守：'+desc;
        var ava=document.getElementById('ag-ava');
        ava.textContent=role.slice(0,1);
        ava.style.color=col;
        ava.style.background=col+'28';
        document.querySelectorAll('.ag-card').forEach(function(b){
          b.style.borderColor=b.dataset.role===role?col:'rgba(255,255,255,0.08)';
        });
        ping('1c 工位切换：已聚焦「'+role+'」');
      }
      `,
    );
  }

  if (kind === 'mob-1d') {
    const chips: Array<[string, string]> = [
      ['周报整理', '把 V2.4 本周已修复的 14 个缺陷整理成客户可懂的周报摘要'],
      ['缺陷排查', '拉取分享链接里的阻塞缺陷并按模块列出修复优先级'],
      ['生图补齐', '扫描百宝箱里缺少深色模式的卡片并生成对应配图'],
      ['知识归档', '将今天的设计评审结论同步到产品知识库目录'],
    ];
    const chipHtml = chips
      .map(
        ([lbl, txt]) =>
          `<button type="button" class="chip" onclick="setPrompt('${txt}')">${lbl}</button>`,
      )
      .join('');
    return wrapStandaloneDoc(
      frame.title,
      `
      body{background:#f7f4ee;color:#1c1917;transition:background .2s,color .2s}
      body.dark{background:#101218;color:#f1f5f9}
      .t-btn{padding:5px 10px;border-radius:8px;background:#ffffff;border:1px solid rgba(28,25,23,0.15);font-size:11.5px;font-weight:600;color:#1c1917}
      body.dark .t-btn{background:#181c26;border-color:rgba(255,255,255,0.14);color:#f1f5f9}
      .box{border-radius:16px;padding:14px;background:#ffffff;border:1px solid rgba(28,25,23,0.14);box-shadow:0 4px 14px rgba(28,25,23,0.05);margin-bottom:14px}
      body.dark .box{background:#181c26;border-color:rgba(255,255,255,0.12);box-shadow:none}
      .sub{color:#57534e;font-size:12px}
      body.dark .sub{color:#94a3b8}
      .line{border-top:1px solid rgba(28,25,23,0.12)}
      body.dark .line{border-top-color:rgba(255,255,255,0.11)}
      .send{padding:6px 13px;border-radius:9px;background:#c2410c;color:#fff;font-size:12px;font-weight:600}
      .send:hover{background:#ea580c}
      .chips{display:flex;flex-wrap:wrap;gap:7px}
      .chip{padding:6px 11px;border-radius:9px;background:#ffffff;border:1px solid rgba(28,25,23,0.14);font-size:12px;font-weight:500}
      body.dark .chip{background:#181c26;border-color:rgba(255,255,255,0.13);color:#e2e8f0}
      `,
      `<div class="shell">
        <div>
          <div class="row" style="margin-bottom:20px">
            <span class="mono" style="font-size:12px;font-weight:700;letter-spacing:0.05em">MAP · PROMPT</span>
            <button id="theme-btn" type="button" class="t-btn" onclick="flipPaper()">暖纸浅色 · 切深墨</button>
          </div>
          <div style="font-size:12px;font-weight:600;color:#d97706;margin-bottom:5px">每个成员，都有一支 AI 团队</div>
          <div style="font-size:22px;font-weight:700;letter-spacing:-0.015em;margin-bottom:16px">今天要做什么？</div>
          <div class="box">
            <div id="p-txt" style="font-size:13px;line-height:1.55;min-height:56px;font-weight:500;margin-bottom:10px">把 V2.4 本周已修复的 14 个缺陷整理成客户可懂的周报摘要</div>
            <div class="row line" style="padding-top:10px">
              <span class="sub">说一句话，自动路由对应智能体</span>
              <button type="button" class="send" onclick="ping('1d 派活发送：已路由给周报秘书与缺陷智能体')">立即派活</button>
            </div>
          </div>
          <div class="sub" style="font-weight:500;margin-bottom:8px">或者点胶囊一键填词：</div>
          <div class="chips">${chipHtml}</div>
        </div>
        <div class="row line sub" style="padding-top:12px">
          <span>最近派活：V2.3 缺陷收效</span>
          <span class="mono">12 分钟前</span>
        </div>
      </div>`,
      `
      function setPrompt(t){
        document.getElementById('p-txt').textContent=t;
        ping('1d 胶囊填词已更新');
      }
      function flipPaper(){
        var d=document.body.classList.toggle('dark');
        document.getElementById('theme-btn').textContent=d?'深墨暗色 · 切暖纸':'暖纸浅色 · 切深墨';
        ping(d?'1d 已切换为深墨暗色态':'1d 已切换为暖纸浅色态');
      }
      `,
    );
  }

  if (kind === 'mob-1e') {
    const bars = [44, 62, 54, 82, 72, 104, 94];
    const days = ['一', '二', '三', '四', '五', '六', '日'];
    const cols = bars
      .map(
        (h, i) =>
          `<div style="flex:1;display:flex;flex-direction:column;align-items:center;gap:7px"><div style="width:100%;height:${h}px;border-radius:6px 6px 2px 2px;background:${i === 5 ? '#38bdf8' : 'rgba(56,189,248,0.32)'}"></div><span class="mono" style="font-size:11px;color:#94a3b8">${days[i]}</span></div>`,
      )
      .join('');
    return wrapStandaloneDoc(
      frame.title,
      `body{background:#101520;color:#f1f5f9}`,
      `<div class="shell">
        <div>
          <div class="row" style="font-size:12px;color:#67e8f9;margin-bottom:14px">
            <span class="mono">导入自 .dc.html · 1e</span>
            <span style="padding:2px 8px;border-radius:6px;background:rgba(6,182,212,0.16);border:1px solid rgba(34,211,238,0.32)">七日产能读数</span>
          </div>
          <div style="font-size:12px;color:#94a3b8">近 7 日 AI 团队交付闭环</div>
          <div class="mono" style="font-size:24px;font-weight:700;margin:6px 0 16px">148 <span style="font-size:12.5px;font-weight:500;color:#34d399">件已完成 (+24%)</span></div>
          <div style="border-radius:16px;padding:16px;background:#171f2e;border:1px solid rgba(56,189,248,0.26);margin-bottom:14px">
            <div style="display:flex;align-items:flex-end;justify-content:space-between;gap:9px;height:136px;padding-top:12px">${cols}</div>
          </div>
          <div style="border-radius:12px;padding:12px;background:#161d2b;border:1px solid rgba(255,255,255,0.07);font-size:12px;color:#cbd5e1;line-height:1.5">
            缺陷一次闭环率 <strong style="color:#34d399">94.2%</strong> · 设计交接通过率 <strong style="color:#38bdf8">88.5%</strong>
          </div>
        </div>
        <div style="border-radius:12px;padding:11px 13px;background:#161d2b;border:1px solid rgba(255,255,255,0.07);font-size:12px;color:#cbd5e1">
          兼容外部导入的 <code class="mono" style="color:#67e8f9">.html / .dc.html</code>，独立沙箱隔离渲染。
        </div>
      </div>`,
    );
  }

  if (kind === 'gw-split') {
    const rows: Array<[string, string, string, string, string, number]> = [
      ['req_98f2a1', 'claude-opus-4-6', '200 OK', '1.42s', '3,840 tok', 340],
      ['req_98f29c', 'gemini-2.5-pro', '200 OK', '0.89s', '1,920 tok', 210],
      ['req_98f290', 'deepseek-r1', '429 Retry->OK', '2.31s', '4,110 tok', 460],
      ['req_98f284', 'claude-sonnet-4-5', '200 OK', '0.64s', '1,280 tok', 175],
    ];
    const listHtml = rows
      .map(
        (r, idx) =>
          `<button type="button" class="tr-row${idx === 0 ? ' active' : ''}" data-idx="${idx}" onclick="pickTrace(${idx},'${r[0]}','${r[1]}',${r[5]})"><div class="row" style="margin-bottom:5px"><code class="mono" style="color:#7dd3fc;font-weight:600;font-size:12.5px">${r[0]}</code><span class="mono" style="font-size:12px;font-weight:600;color:${r[2].includes('429') ? '#fcd34d' : '#34d399'}">${r[2]}</span></div><div class="row" style="font-size:12px;color:#94a3b8"><span>模型：${r[1]}</span><span class="mono">${r[3]} · ${r[4]}</span></div></button>`,
      )
      .join('');
    return wrapStandaloneDoc(
      frame.title,
      `
      body{background:#0d121c;color:#f1f5f9}
      .hdr{padding-bottom:12px;margin-bottom:12px;border-bottom:1px solid rgba(255,255,255,0.1)}
      .badge{padding:3px 8px;border-radius:6px;background:rgba(14,165,233,0.2);color:#7dd3fc;font-size:12px;font-weight:600}
      .cols{display:grid;grid-template-columns:7fr 5fr;gap:12px;flex:1;min-height:0}
      .list{display:flex;flex-direction:column;gap:8px}
      .tr-row{border-radius:12px;padding:12px;text-align:left;background:#131a28;border:1px solid rgba(255,255,255,0.08);transition:all .14s}
      .tr-row:hover{background:#172033}
      .tr-row.active{background:#172236;border-color:#38bdf8}
      .audit{border-radius:12px;padding:14px;background:#090d14;border:1px solid rgba(255,255,255,0.11);display:flex;flex-direction:column;justify-content:space-between;font-size:12.5px;line-height:1.7}
      `,
      `<div class="shell" style="justify-content:flex-start">
        <div class="row hdr">
          <div style="display:flex;align-items:center;gap:9px">
            <span class="badge">LLMGW · 方案 A</span>
            <span style="font-size:14px;font-weight:700">双栏流式调用链与上游原始回执审计台</span>
          </div>
          <span class="mono" style="font-size:12px;color:#34d399;font-weight:600">RPM 412 · P95 1.38s</span>
        </div>
        <div class="cols">
          <div class="list">${listHtml}</div>
          <div class="audit mono">
            <div>
              <div style="color:#c4b5fd;font-weight:600;margin-bottom:8px">// 上游脱敏响应审计证据</div>
              <div id="audit-body" style="color:#cbd5e1">
                traceId: "req_98f2a1"<br/>
                upstreamModel: "claude-opus-4-6"<br/>
                ttftMs: 340<br/>
                streamChunks: 94<br/>
                auditStored: true
              </div>
            </div>
            <div style="color:#34d399;padding-top:10px;border-top:1px solid rgba(255,255,255,0.1);font-size:11.5px">点左侧任意请求行实时切换回执</div>
          </div>
        </div>
      </div>`,
      `
      function pickTrace(idx,id,model,ttft){
        document.querySelectorAll('.tr-row').forEach(function(b){
          b.classList.toggle('active',Number(b.dataset.idx)===idx);
        });
        document.getElementById('audit-body').innerHTML='traceId: "'+id+'"<br/>upstreamModel: "'+model+'"<br/>ttftMs: '+ttft+'<br/>streamChunks: 94<br/>auditStored: true';
        ping('方案 A：已切换至 '+id+' 上游审计证据');
      }
      `,
    );
  }

  if (kind === 'gw-matrix') {
    const kpis: Array<[string, string, string]> = [
      ['总吞吐 RPM', '412 / min', '+14% 峰值'],
      ['全局首字 P95', '248 ms', '较昨日 -32ms'],
      ['自动故障转移', '2 次无感接管', '429 零透出'],
      ['缓存命中节省', '18.6%', '今日省 142k tok'],
    ];
    const channels: Array<[string, string, string, string]> = [
      ['Anthropic 主通道', '99.94%', '310ms TTFT · 权重 60%', '#34d399'],
      ['Vertex Gemini 通道', '99.88%', '205ms TTFT · 权重 30%', '#38bdf8'],
      ['备用故障转移池', '待命热备', '自动接管 429 · 权重 10%', '#fbbf24'],
    ];
    const kpiHtml = kpis
      .map(
        ([k, v, sub]) =>
          `<div style="border-radius:12px;padding:11px;background:rgba(255,255,255,0.04);border:1px solid rgba(255,255,255,0.1)"><div style="font-size:11.5px;color:#94a3b8">${k}</div><div class="mono" style="font-size:15px;font-weight:700;color:#fff;margin-top:4px">${v}</div><div style="font-size:11px;color:#34d399;margin-top:3px">${sub}</div></div>`,
      )
      .join('');
    const chHtml = channels
      .map(
        ([name, sla, lat, col]) =>
          `<div style="border-radius:13px;padding:14px;background:#171c2b;border:1px solid ${col}48;display:flex;flex-direction:column;gap:8px;cursor:pointer" onclick="ping('方案 B：查看「${name}」实时熔断阈值')"><div class="row"><span style="width:10px;height:10px;border-radius:50%;background:${col}"></span><span class="mono" style="font-size:12.5px;font-weight:700;color:${col}">${sla}</span></div><div style="font-size:13px;font-weight:700">${name}</div><div class="mono" style="font-size:11.5px;color:#94a3b8">${lat}</div><div style="height:48px;border-radius:8px;background:rgba(0,0,0,0.28);padding:6px;display:flex;align-items:flex-end;gap:6px"><span style="flex:1;height:16px;border-radius:3px;background:${col}55"></span><span style="flex:1;height:26px;border-radius:3px;background:${col}77"></span><span style="flex:1;height:21px;border-radius:3px;background:${col}66"></span><span style="flex:1;height:34px;border-radius:3px;background:${col}aa"></span><span style="flex:1;height:30px;border-radius:3px;background:${col}"></span></div></div>`,
      )
      .join('');
    return wrapStandaloneDoc(
      frame.title,
      `body{background:#10131e;color:#f1f5f9}`,
      `<div class="shell">
        <div class="row" style="padding-bottom:12px;border-bottom:1px solid rgba(255,255,255,0.1)">
          <div style="display:flex;align-items:center;gap:9px">
            <span style="padding:3px 8px;border-radius:6px;background:rgba(139,92,246,0.22);color:#c4b5fd;font-size:12px;font-weight:600">LLMGW · 方案 B</span>
            <span style="font-size:14px;font-weight:700">供应商拓扑路由矩阵与自动降级热力台</span>
          </div>
          <span class="mono" style="font-size:12px;color:#34d399;font-weight:600">3 通道健康 · 0 阻断</span>
        </div>
        <div style="display:grid;grid-template-columns:repeat(4,minmax(0,1fr));gap:10px">${kpiHtml}</div>
        <div style="display:grid;grid-template-columns:repeat(3,minmax(0,1fr));gap:12px">${chHtml}</div>
        <div class="row" style="border-radius:11px;padding:10px 14px;background:rgba(255,255,255,0.05);border:1px solid rgba(255,255,255,0.07);font-size:12px">
          <span style="color:#cbd5e1">对比焦点：方案 A 强于单次流式排障，方案 B 强于全局路由权重与熔断态势</span>
          <span class="mono" style="color:#c4b5fd;font-weight:600">宽屏 HTML 画框</span>
        </div>
      </div>`,
    );
  }

  if (kind === 'cds-table') {
    return wrapStandaloneDoc(
      frame.title,
      `body{background:#111622;color:#f1f5f9}table{width:100%;border-collapse:collapse;font-size:12px}th,td{padding:10px 8px;text-align:left;border-bottom:1px solid rgba(255,255,255,0.08)}th{color:#94a3b8;font-weight:600}`,
      `<div class="shell">
        <div class="row" style="padding-bottom:10px;border-bottom:1px solid rgba(255,255,255,0.1)">
          <span style="font-size:13px;font-weight:700">${escapeHtmlAttr(frame.code)} · ${escapeHtmlAttr(frame.title)}</span>
          <span class="mono" style="font-size:12px;color:#c4b5fd">${escapeHtmlAttr(frame.file)}</span>
        </div>
        <table>
          <thead><tr><th>分支</th><th>运行 SHA</th><th>容器</th><th>状态</th></tr></thead>
          <tbody>
            <tr><td class="mono" style="color:#6ee7b7">main</td><td class="mono">d5610b7</td><td>3/3</td><td style="color:#34d399">基线健康</td></tr>
            <tr><td class="mono" style="color:#7dd3fc">feat/figjam-board</td><td class="mono">0598cce</td><td>2/2</td><td style="color:#38bdf8">预览就绪</td></tr>
            <tr><td class="mono" style="color:#cbd5e1">fix/loading-skeleton</td><td class="mono">98a41c2</td><td>0/2</td><td style="color:#94a3b8">已合并 #2283</td></tr>
          </tbody>
        </table>
        <div class="row" style="padding-top:10px;border-top:1px solid rgba(255,255,255,0.1);font-size:12px;color:#94a3b8">
          <span>早期高密表格方案永久独立留存</span>
          <span style="color:#c4b5fd">已被 DSN-88B310 引用</span>
        </div>
      </div>`,
    );
  }

  if (kind === 'cds-lanes') {
    return wrapStandaloneDoc(
      frame.title,
      `body{background:#111622;color:#f1f5f9}.lane{border-radius:11px;padding:10px;background:rgba(255,255,255,0.04);border:1px solid rgba(255,255,255,0.08);display:flex;flex-direction:column;gap:8px}`,
      `<div class="shell">
        <div class="row" style="padding-bottom:10px;border-bottom:1px solid rgba(255,255,255,0.1)">
          <span style="font-size:13px;font-weight:700">${escapeHtmlAttr(frame.code)} · ${escapeHtmlAttr(frame.title)}</span>
          <span class="mono" style="font-size:12px;color:#c4b5fd">${escapeHtmlAttr(frame.file)}</span>
        </div>
        <div style="display:grid;grid-template-columns:repeat(3,minmax(0,1fr));gap:9px;flex:1;align-items:stretch;padding:4px 0">
          <div class="lane"><div style="font-size:11.5px;color:#fcd34d;font-weight:700">构建部署中 · 1</div><div style="border-radius:8px;padding:9px;background:#1a2030;font-size:11.5px">chore/token-sync<div class="mono" style="color:#94a3b8;margin-top:4px">镜像打包 42s</div></div></div>
          <div class="lane"><div style="font-size:11.5px;color:#38bdf8;font-weight:700">预览就绪 · 2</div><div style="border-radius:8px;padding:9px;background:#162436;border:1px solid rgba(56,189,248,0.3);font-size:11.5px">feat/figjam-board<div class="mono" style="color:#7dd3fc;margin-top:4px">2 容器绿灯</div></div></div>
          <div class="lane"><div style="font-size:11.5px;color:#34d399;font-weight:700">主干基线 · 1</div><div style="border-radius:8px;padding:9px;background:#132822;border:1px solid rgba(52,211,153,0.3);font-size:11.5px">main<div class="mono" style="color:#6ee7b7;margin-top:4px">d5610b7 稳定</div></div></div>
        </div>
        <div class="row" style="padding-top:10px;border-top:1px solid rgba(255,255,255,0.1);font-size:12px;color:#94a3b8">
          <span>三泳道阶段看板探索草图独立留存</span>
          <span style="color:#c4b5fd">已被 DSN-88B310 引用</span>
        </div>
      </div>`,
    );
  }

  return wrapStandaloneDoc(
    frame.title,
    `body{background:#111622;color:#f1f5f9}`,
    `<div class="shell">
      <div class="row" style="padding-bottom:10px;border-bottom:1px solid rgba(255,255,255,0.1)">
        <span style="font-size:13px;font-weight:700">${escapeHtmlAttr(frame.code)} · ${escapeHtmlAttr(frame.title)}</span>
        <span class="mono" style="font-size:12px;color:#c4b5fd">${escapeHtmlAttr(frame.file)}</span>
      </div>
      <div style="display:flex;flex-direction:column;gap:10px;margin:auto 0;padding:8px 0">
        <div class="row" style="border-radius:12px;padding:13px;background:rgba(16,185,129,0.12);border:1px solid rgba(52,211,153,0.32);font-size:12.5px">
          <span style="font-weight:700;color:#6ee7b7">main (基线运行中)</span>
          <span class="mono">d5610b7 · 绿灯</span>
        </div>
        <div class="row" style="border-radius:12px;padding:13px;margin-left:22px;background:rgba(14,165,233,0.12);border:1px solid rgba(56,189,248,0.34);font-size:12.5px">
          <span style="font-weight:700;color:#7dd3fc">feat/figjam-board-canvas</span>
          <span class="mono">预览就绪 · 2 容器</span>
        </div>
        <div class="row" style="border-radius:12px;padding:13px;margin-left:22px;background:rgba(255,255,255,0.05);border:1px solid rgba(255,255,255,0.1);font-size:12.5px">
          <span style="color:#cbd5e1">fix/loading-skeleton</span>
          <span class="mono" style="color:#94a3b8">已合并 #2283</span>
        </div>
      </div>
      <div class="row" style="padding-top:10px;border-top:1px solid rgba(255,255,255,0.1);font-size:12px;color:#94a3b8">
        <span>早期探索草图永久独立留存在本画板</span>
        <span style="color:#c4b5fd">已被 DSN-88B310 引用</span>
      </div>
    </div>`,
  );
}

export function toPortableDcHtml(
  board: DesignBoardEntry,
  options?: { singleFrameSelector?: string },
): string {
  const selector = options?.singleFrameSelector?.trim().toLowerCase();
  const targetFrames = selector
    ? board.frames.filter(
        f => f.id.toLowerCase() === selector || f.code.toLowerCase() === selector || f.file.toLowerCase() === selector,
      )
    : board.frames;
  const effectiveFrames = targetFrames.length ? targetFrames : board.frames;

  if (selector && effectiveFrames.length === 1) {
    return effectiveFrames[0].html?.trim()
      ? effectiveFrames[0].html
      : resolveBoardFrameSrcDoc(effectiveFrames[0]);
  }

  const scopedBoard: DesignBoardEntry = { ...board, frames: effectiveFrames };
  const manifestJson = JSON.stringify(toJsonCanvasDocument(scopedBoard), null, 2).replace(/<\//g, '<\\/');
  const framesHtml = effectiveFrames
    .map(frame => {
      const htmlBody = resolveBoardFrameSrcDoc(frame);
      const encodedPayload = encodeBase64Utf8(htmlBody);
      const srcDocAttr = escapeHtmlAttr(htmlBody);
      return `    <section data-artboard-id="${escapeHtmlAttr(frame.code)}" data-frame-id="${escapeHtmlAttr(frame.id)}" data-file="${escapeHtmlAttr(frame.file)}" data-title="${escapeHtmlAttr(frame.title)}" data-x="${Math.round(frame.x)}" data-y="${Math.round(frame.y)}" data-width="${Math.round(frame.width)}" data-height="${Math.round(frame.height)}"${frame.template ? ` data-template="${escapeHtmlAttr(frame.template)}"` : ''} style="width:${Math.round(frame.width)}px;flex:none;">
      <header style="font:600 13px/1.4 Inter,system-ui,sans-serif;margin-bottom:8px;color:#5b21b6;">${escapeHtmlAttr(frame.code)} · ${escapeHtmlAttr(frame.title)} (${Math.round(frame.width)}x${Math.round(frame.height)})</header>
      <iframe sandbox="allow-scripts" referrerpolicy="no-referrer" title="${escapeHtmlAttr(frame.title)}" srcdoc="${srcDocAttr}" style="width:${Math.round(frame.width)}px;height:${Math.round(frame.height)}px;border-radius:16px;border:1px solid rgba(15,23,42,0.16);background:#111319;display:block;"></iframe>
      <script type="text/plain" data-cds-frame-b64="${escapeHtmlAttr(frame.id)}">${encodedPayload}</script>
    </section>`;
    })
    .join('\n');

  return `<!doctype html>
<html lang="zh-CN">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <meta name="cds-board-format" content="dc-html-1.0" />
  <meta name="cds-board-id" content="${escapeHtmlAttr(board.id)}" />
  <meta name="cds-board-title" content="${escapeHtmlAttr(board.title)}" />
  <title>${escapeHtmlAttr(board.id)} · ${escapeHtmlAttr(board.title)}</title>
</head>
<body style="margin:0;padding:28px;background:#eeeff3;color:#0f172a;font-family:Inter,system-ui,sans-serif;">
  <h1 style="font-size:16px;margin:0 0 20px;">${escapeHtmlAttr(board.id)} · ${escapeHtmlAttr(board.title)}</h1>
  <div style="display:flex;gap:28px;align-items:flex-start;overflow-x:auto;padding-bottom:16px;">
${framesHtml}
  </div>
  <script type="application/json" id="json-canvas-manifest">${manifestJson}</script>
</body>
</html>`;
}

export interface ParsedPortableBoard {
  title?: string;
  isDcHtml: boolean;
  frames: DesignBoardFrame[];
}

function readAttr(attrs: string, name: string): string | undefined {
  const regex = new RegExp(`\\b${name}\\s*=\\s*"([^"]*)"`, 'i');
  const match = regex.exec(attrs);
  return match ? unescapeHtmlAttr(match[1]) : undefined;
}

export function parsePortableDcHtml(
  rawHtml: string,
  fallbackFileName = 'frame.html',
  startIndex = 0,
): ParsedPortableBoard {
  const html = String(rawHtml ?? '').trim();
  if (!html) return { isDcHtml: false, frames: [] };

  const boardTitleMeta = /<meta\s+name="cds-board-title"\s+content="([^"]*)"/i.exec(html);
  const docTitleMatch = /<title[^>]*>([\s\S]*?)<\/title>/i.exec(html);
  const docTitle = boardTitleMeta
    ? unescapeHtmlAttr(boardTitleMeta[1]).trim()
    : docTitleMatch
      ? unescapeHtmlAttr(docTitleMatch[1].replace(/\s+/g, ' ').trim())
      : undefined;

  const sectionRegex = /<section\b([^>]*\bdata-artboard-id\s*=\s*"[^"]*"[^>]*)>([\s\S]*?)<\/section>/gi;
  const b64Map = new Map<string, string>();
  const b64Regex = /<script\s+type="text\/plain"\s+data-cds-frame-b64="([^"]+)"[^>]*>([\s\S]*?)<\/script>/gi;
  let b64Match: RegExpExecArray | null;
  while ((b64Match = b64Regex.exec(html)) !== null) {
    try {
      b64Map.set(unescapeHtmlAttr(b64Match[1]), decodeBase64Utf8(b64Match[2].trim()));
    } catch {
      /* ignore malformed b64 block */
    }
  }

  const parsedFrames: DesignBoardFrame[] = [];
  let secMatch: RegExpExecArray | null;
  while ((secMatch = sectionRegex.exec(html)) !== null) {
    const attrs = secMatch[1];
    const inner = secMatch[2];
    const idx = startIndex + parsedFrames.length;
    const code = readAttr(attrs, 'data-artboard-id') || `1${String.fromCharCode(97 + (idx % 26))}`;
    const id = readAttr(attrs, 'data-frame-id') || `frame-${idx + 1}-${code.replace(/[^a-z0-9_-]/gi, '') || idx}`;
    const file = readAttr(attrs, 'data-file') || `${code}.html`;
    const title = readAttr(attrs, 'data-title') || `${code} 画面`;
    const x = Number(readAttr(attrs, 'data-x'));
    const y = Number(readAttr(attrs, 'data-y'));
    const width = Number(readAttr(attrs, 'data-width'));
    const height = Number(readAttr(attrs, 'data-height'));
    const template = readAttr(attrs, 'data-template') as DesignBoardTemplateKind | undefined;

    let frameHtml = b64Map.get(id);
    if (!frameHtml) {
      const iframeSrcDoc = /<iframe\b[^>]*\bsrcdoc="([^"]*)"/i.exec(inner);
      if (iframeSrcDoc) {
        frameHtml = unescapeHtmlAttr(iframeSrcDoc[1]);
      } else {
        const cleanedInner = inner
          .replace(/^\s*<header[\s\S]*?<\/header>\s*/i, '')
          .replace(/<script\s+type="text\/plain"\s+data-cds-frame-b64="[^"]*"[\s\S]*?<\/script>/gi, '')
          .trim();
        frameHtml = cleanedInner.startsWith('<!doctype') || cleanedInner.startsWith('<html')
          ? cleanedInner
          : `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8" /><title>${escapeHtmlAttr(title)}</title></head><body style="margin:0;background:#ffffff;color:#0f172a;font-family:Inter,system-ui,sans-serif;">${cleanedInner}</body></html>`;
      }
    }

    parsedFrames.push({
      id,
      code,
      title,
      file,
      x: Number.isFinite(x) ? Math.round(x) : 40 + idx * 410,
      y: Number.isFinite(y) ? Math.round(y) : 28,
      width: Number.isFinite(width) && width >= 200 ? Math.round(width) : 375,
      height: Number.isFinite(height) && height >= 200 ? Math.round(height) : 660,
      ...(template ? { template } : {}),
      html: frameHtml,
    });
  }

  if (parsedFrames.length > 0) {
    return {
      title: docTitle,
      isDcHtml: true,
      frames: parsedFrames,
    };
  }

  const cleanFile = fallbackFileName.replace(/^.*[/\\]/, '').trim() || 'imported-frame.html';
  const baseStem = cleanFile.replace(/\.(?:dc\.)?html?$/i, '');
  const code = `1${String.fromCharCode(97 + (startIndex % 26))}`;
  const isMobileHint = /width\s*=\s*375|max-width\s*:\s*(?:375|390|414|430)px|mobile|phone|移动端/i.test(html);
  const width = isMobileHint ? 375 : 560;
  const height = isMobileHint ? 660 : 430;
  const wrappedHtml = /<html[\s>]/i.test(html)
    ? html
    : `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8" /><meta name="viewport" content="width=device-width, initial-scale=1" /><title>${escapeHtmlAttr(docTitle || baseStem)}</title></head><body style="margin:0;padding:16px;background:#ffffff;color:#0f172a;font-family:Inter,system-ui,sans-serif;">${html}</body></html>`;

  return {
    title: docTitle || baseStem,
    isDcHtml: false,
    frames: [
      {
        id: `frame-${startIndex + 1}-${baseStem.replace(/[^a-z0-9_-]/gi, '').slice(0, 24) || startIndex + 1}`,
        code,
        title: docTitle || baseStem || '导入 HTML 画面',
        file: cleanFile.endsWith('.html') || cleanFile.endsWith('.htm') ? cleanFile : `${cleanFile}.html`,
        x: 40 + startIndex * (width + 28),
        y: 28,
        width,
        height,
        html: wrappedHtml,
      },
    ],
  };
}

export function arrangeBoardFrames(
  frames: DesignBoardFrame[],
  mode: DesignBoardLayoutMode,
): DesignBoardFrame[] {
  const gapX = 28;
  const gapY = 42;
  if (mode === 'row') {
    let cursorX = 40;
    return frames.map(frame => {
      const next = { ...frame, x: cursorX, y: 28 };
      cursorX += frame.width + gapX;
      return next;
    });
  }
  if (mode === 'grid') {
    const cols = frames.length <= 2 ? 2 : Math.ceil(frames.length / 2);
    return frames.map((frame, index) => {
      const col = index % cols;
      const row = Math.floor(index / cols);
      return {
        ...frame,
        x: 40 + col * (frame.width + gapX),
        y: 28 + row * (frame.height + 44 + gapY),
      };
    });
  }
  const offsets = [0, 52, -14, 58, 24];
  let cursorX = 40;
  return frames.map((frame, index) => {
    const next = {
      ...frame,
      x: cursorX,
      y: 36 + offsets[index % offsets.length],
    };
    cursorX += frame.width + 34;
    return next;
  });
}

export function summarizeBoardDeviceHint(frames: readonly Pick<DesignBoardFrame, 'width' | 'height'>[]): string {
  if (!frames.length) return '空白画板';
  const mobileCount = frames.filter(f => f.width <= 440).length;
  const wideCount = frames.length - mobileCount;
  const first = frames[0];
  const dim = first && 'height' in first && first.height ? ` · ${first.width}×${first.height}` : '';
  if (mobileCount > 0 && wideCount === 0) return `${frames.length} 张移动端 HTML${dim}`;
  if (wideCount > 0 && mobileCount === 0) return `${frames.length} 张桌面宽屏 HTML${dim}`;
  return `${frames.length} 张跨端 HTML`;
}

export function sourceBoardIdOfVersion(note?: string, tags?: string[]): string | undefined {
  for (const tag of tags ?? []) {
    const match = /^board:(BRD-[A-Z0-9-]+)$/i.exec(tag.trim());
    if (match) return match[1].toUpperCase();
  }
  const inNote = /(?:关联画板|引自画板)[:：\s]*(BRD-[A-Z0-9-]+)/i.exec(note ?? '');
  return inNote ? inNote[1].toUpperCase() : undefined;
}

export function attachBoardDesignReferences(
  boards: readonly DesignBoardEntry[],
  designs: readonly DesignEntry[],
): DesignBoardEntry[] {
  if (!boards.length) return [];
  const refsByBoard = new Map<string, string[]>();
  for (const entry of designs) {
    const seenForEntry = new Set<string>();
    for (const ver of entry.versions) {
      const boardId = sourceBoardIdOfVersion(ver.note, ver.tags);
      if (boardId) seenForEntry.add(boardId);
    }
    for (const boardId of seenForEntry) {
      const list = refsByBoard.get(boardId) ?? [];
      list.push(entry.id);
      refsByBoard.set(boardId, list);
    }
  }
  return boards.map(board => {
    const dynamicRefs = refsByBoard.get(board.id.toUpperCase()) ?? [];
    const merged = [
      ...(board.referencedByDesignId ? [board.referencedByDesignId] : []),
      ...(board.referencedByDesignIds ?? []),
      ...dynamicRefs,
    ].filter((value, index, arr) => Boolean(value) && arr.indexOf(value) === index);
    return {
      ...board,
      ...(merged[0] ? { referencedByDesignId: merged[0], referencedByDesignIds: merged } : {}),
    };
  });
}
