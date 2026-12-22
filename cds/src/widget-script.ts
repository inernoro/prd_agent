import type { IncomingMessage } from 'node:http';
import { readFileSync } from 'node:fs';
import { cdsHoleImage } from './shared/cds-hole.js';
import { previewSetupScript } from './widget-setup.js';
import { portalLoginScript } from './widget-portal-login.js';

const dialogSource = readFileSync(new URL('./shared/cds-dialog.js', import.meta.url), 'utf8');
const dialogStyles = readFileSync(new URL('./shared/cds-dialog.css', import.meta.url), 'utf8');
const v13PanelSource = readFileSync(new URL('./widget-v13/cds-panel.js', import.meta.url), 'utf8');
const v13HoleSource = readFileSync(new URL('./widget-v13/cds-hole.js', import.meta.url), 'utf8');
const v13Styles = readFileSync(new URL('./widget-v13/cds-panel.css', import.meta.url), 'utf8');
const loginProgressStyles = (selector: string) => `
${selector}[aria-busy="true"] {
  position:relative; overflow:hidden; cursor:progress; opacity:1; font-variant-numeric:tabular-nums;
}
${selector}[aria-busy="true"]::after {
  content:""; position:absolute; left:12%; bottom:2px; width:32%; height:2px; border-radius:2px;
  background:currentColor; opacity:.65; animation:cds-login-sweep .85s ease-in-out infinite alternate;
}
@keyframes cds-login-sweep { to { transform:translateX(138%) } }
@media (prefers-reduced-motion:reduce) {
  ${selector}[aria-busy="true"]::after { animation:none; left:34%; }
}
`;
const v13IntegrationStyles = `
${loginProgressStyles('.cds :is(.cds-login,[data-recover-login])')}
.cds .cds-login[aria-busy="true"] { width:calc(6em + 2px); padding-inline:0; }
.cds[data-runtime] :is(.cds-rail,.cds-ci,.cds-fresh,.cds-time,.cds-refresh,.cds-login,[data-recover-login],.cds-account,.cds-account-tip,.cds-setup-tip,[data-cds-receipt]),
.cds[data-stale] :is(.cds-links,.cds-foot,.cds-acts,.cds-mark svg),
.cds[data-runtime] [data-act], .cds[data-runtime] .cds-foot details:has([data-act]) { display:none!important; }
.cds:is([data-runtime="stopped"],[data-runtime="paused"],[data-runtime="sleeping"]) { --tone:var(--dim); }
.cds:is([data-runtime="stopped"],[data-runtime="paused"],[data-runtime="sleeping"]) .cds-entry { animation:none; }
.cds[data-runtime="stopped"] :is(.cds-alert,.cds-mark svg),
.cds[data-runtime="paused"] :is(.cds-alert,.cds-mark svg),
.cds[data-runtime="sleeping"] :is(.cds-alert,.cds-mark svg) { display:none!important; }
.cds[data-runtime] .cds-sub { grid-column:2/-1; }
.cds .cds-alternate { display:inline-flex; align-items:center; text-decoration:none; }
.cds .cds-alternate[hidden] { display:none; }
.cds-bar { max-width:calc(100vw - 24px); flex-wrap:wrap; }
.cds[data-h="right"] .cds-bar { justify-content:flex-end; }
:is(.cds-account-tip,.cds-setup-tip) {
  position:absolute; left:0; bottom:calc(100% + 10px); width:min(300px,calc(100vw - 24px));
  max-height:calc(100dvh - 80px); overflow-y:auto;
}
.cds[data-h="right"] :is(.cds-account-tip,.cds-setup-tip) { left:auto; right:0; }
.cds[data-v="top"] :is(.cds-account-tip,.cds-setup-tip) { bottom:auto; top:calc(100% + 10px); }
.cds.open :is(.cds-account-tip,.cds-setup-tip) { display:none; }
.cds-setup { font-size:13px; }
.cds-setup p { color:var(--ink2); line-height:1.55; margin:4px 0 10px; }
.cds-setup footer { display:flex; gap:12px; flex-wrap:wrap; align-items:center; }
.cds-setup a { color:var(--ink); text-decoration:underline; text-underline-offset:3px; }
.cds-setup textarea { width:100%; min-height:6em; font:inherit; color:inherit; background:transparent; }
.cds-setup-tip a { text-decoration:none; }
.cds[data-stale] .cds-setup-tip,.cds[data-runtime] .cds-setup { display:none!important; }
.cds-account p { color:var(--ink2); font-size:12.5px; padding:2px 0 6px; overflow-wrap:anywhere; }
.cds-account .cds-acts { flex-wrap:wrap; }
.cds-feedback {
  position:absolute; bottom:calc(100% + 10px); left:0; width:max-content; max-width:min(290px,calc(100vw - 24px));
  padding:.62em .91em; background:var(--bg); color:var(--ink); border:1px solid var(--line); border-radius:.57em;
  font:460 13.6px/1.5 system-ui,sans-serif; box-shadow:0 .3em 1em -.25em rgb(0 0 0 / .15); pointer-events:none;
}
.cds-feedback:empty { display:none; }
.cds[data-h="right"] .cds-feedback { left:auto; right:0; }
.cds[data-v="top"] .cds-feedback { bottom:auto; top:calc(100% + 10px); }
.cds.open .cds-feedback { position:static; margin:6px 0; box-shadow:none; }
.cds-feedback[data-result="failed"] { color:var(--bad,var(--ink)); }
.cds-feedback svg { width:16px; height:16px; vertical-align:-3px; margin-right:6px; }
.cds-panel { overflow-y: auto; overscroll-behavior: contain; }
.cds-log-source { max-width: 100%; padding: 4px 8px; margin: 2px 0; color: var(--ink); background: var(--bg);
  border: 1px solid var(--line); border-radius: 6px; font: inherit; }
`;

/** API HTML 是应用产物，fetch 正文也可能进入 srcDoc 或离线文件，均保持原字节。 */
export function isPreviewWidgetNavigation(req: Pick<IncomingMessage, 'method' | 'headers' | 'url'>): boolean {
  const method = (req.method || 'GET').toUpperCase();
  if (method !== 'GET' && method !== 'HEAD') return false;
  // 工作台把 API 预览文件直接放进 iframe；仅判断 Fetch Metadata 不足以区分它和应用入口。
  if (/^\/api(?:\/|[?#]|$)/i.test(req.url || '')) return false;
  const destination = String(req.headers['sec-fetch-dest'] || '').trim().toLowerCase();
  // 不带 Fetch Metadata 的旧浏览器和命令行保持既有行为。
  return !destination || destination === 'document' || destination === 'iframe';
}

/**
 * CDS Auto-Update Widget — injected into proxied HTML responses.
 *
 * Returns the widget script as a self-contained IIFE string.
 * The proxy injects `<script data-cds-widget>...</script>` before </body>.
 *
 * Parameters embedded at injection time:
 * - __CDS_BRANCH_ID__: the slugified branch ID
 * - __CDS_BRANCH_NAME__: the original branch name
 */
export function buildWidgetScript(
  branchId: string,
  branchName: string,
  // 2026-06-24：版本信息并入本 widget（不再单开角标）。服务端预填 sha + 部署模式标签
  // （极速/源码），保证首屏即可见；下面的 /api/branches 拉取会再刷新一次。
  initialSha = '',
  initialModeLabel = '',
  /**
   * 托管态（2026-09-16）：这条分支起的是一个 CDS 预览实例（CDS 托管 CDS）。
   * 徽章改深绿严肃配色，首段固定写「CDS 托管 CDS」，末尾提示部署 / docker 已禁用；
   * 展开面板不再给「更新 / 全量更新」按钮——那是对父实例发的部署命令，子实例由父实例
   * 按分支部署，推新 commit 即重建。原先这句话由子实例自己在页面底部画一条橙 pill，
   * 与本徽章并排两条（用户 2026-09-16：「这两个可以结合一下」）；合并后子实例侦测到
   * 本徽章存在就不再画自己的那条。
   */
  hostedCds = false,
): string {
  // Escape for safe embedding in <script> tag
  const safeId = branchId.replace(/['"<>&]/g, '');
  const safeName = branchName.replace(/['"<>&]/g, '');
  const safeSha = String(initialSha || '').replace(/[^a-fA-F0-9]/g, '').slice(0, 40);
  const safeMode = String(initialModeLabel || '').replace(/[^一-龥A-Za-z]/g, '').slice(0, 8);
  const bridgeEnabled = process.env.CDS_BRIDGE_ENABLED === '1';
  const quoted = (value: string) => "'" + JSON.stringify(value).slice(1, -1) + "'";
  return '\n<script data-cds-widget>' + widgetJavaScript({
    id: quoted(safeId), name: quoted(safeName), sha: quoted(safeSha), mode: quoted(safeMode),
    bridge: String(bridgeEnabled), hosted: String(hostedCds),
  }) + '</script>';
}

/** This source is identical for all branches. The HTML supplies its own context. */
export function sharedWidgetJavaScript(): string {
  return widgetJavaScript({
    id: 'document.currentScript.dataset.branchId', name: 'document.currentScript.dataset.branchName',
    sha: "document.currentScript.dataset.sha||''", mode: "document.currentScript.dataset.mode||''",
    bridge: "document.currentScript.hasAttribute('data-bridge')", hosted: "document.currentScript.hasAttribute('data-hosted')",
  });
}

function widgetJavaScript(context: { id: string; name: string; sha: string; mode: string; bridge: string; hosted: string }): string {
  const mobileIdleBadge = '#cds-widget .cds-badge:not(:is(.cds-badge--compact,.is-expanded,.is-syncing,.is-sync-success,.is-sync-error,.has-delivery))';

  return `
(function(){
  if(document.querySelector('[data-cds-widget-root]'))return;

  var BRANCH_ID=${context.id};
  var BRANCH_NAME=${context.name};
  var API='/_cds/api';
  var BRIDGE_ENABLED=${context.bridge};
  var DEPLOY_MODE_LABEL=${context.mode};
  var HOSTED_CDS=${context.hosted};
  var loginIssuer=document.currentScript?.dataset?.cdsLoginIssuer;

${v13HoleSource}
${v13PanelSource}
${dialogSource}
  var dialogCss=${JSON.stringify(dialogStyles)};
  var cdsDialogs=createCdsDialogs(${JSON.stringify(cdsHoleImage)},true);

  // ── Styles ──
  var css=document.createElement('style');
  css.textContent=\`
    ${loginProgressStyles('#cds-widget .cds-login-button')}
    @keyframes cds-spin{to{transform:rotate(360deg)}}
    @keyframes cds-ai-border-glow{0%,100%{box-shadow:inset 0 0 12px 4px rgba(96,165,250,0.5),inset 0 0 36px 2px rgba(167,139,250,0.15)}50%{box-shadow:inset 0 0 20px 6px rgba(96,165,250,0.7),inset 0 0 50px 4px rgba(167,139,250,0.25)}}
    @keyframes cds-highlight-pulse{0%,100%{box-shadow:0 0 0 3px rgba(96,165,250,0.6),0 0 12px 4px rgba(96,165,250,0.3)}50%{box-shadow:0 0 0 5px rgba(96,165,250,0.8),0 0 20px 8px rgba(96,165,250,0.4)}}
    @keyframes cds-step-in{from{opacity:0;transform:translateY(6px)}to{opacity:1;transform:translateY(0)}}
    @keyframes cds-scroll-bounce{0%{opacity:0;transform:translateY(-8px) scale(0.8)}40%{opacity:1;transform:translateY(0) scale(1.1)}100%{opacity:1;transform:translateY(12px) scale(1)}}
    @keyframes cds-sync-sweep{0%{transform:translateX(-130%);opacity:0}25%{opacity:0.55}100%{transform:translateX(220%);opacity:0}}
    .cds-ai-active{position:fixed;inset:0;z-index:99998;pointer-events:none;border:none;background:none;animation:cds-ai-border-glow 2.5s ease-in-out infinite}
    .cds-ai-badge{position:fixed;top:10px;left:50%;transform:translateX(-50%);z-index:99999;display:flex;align-items:center;gap:8px;padding:4px 6px 4px 12px;border-radius:20px;background:rgba(22,27,34,0.9);backdrop-filter:blur(8px);border:1px solid rgba(96,165,250,0.4);box-shadow:0 2px 12px rgba(96,165,250,0.3);font-family:ui-monospace,SFMono-Regular,"SF Mono",Menlo,monospace;font-size:11px;color:#e2e8f0;white-space:nowrap;pointer-events:auto}
    .cds-ai-badge-stop{display:inline-flex;align-items:center;gap:3px;padding:2px 8px;border-radius:14px;border:1px solid rgba(248,81,73,0.5);background:rgba(248,81,73,0.15);color:#ff8888;cursor:pointer;font:inherit;font-size:10px;line-height:1;transition:all 0.15s}
    .cds-ai-badge-stop:hover{background:rgba(248,81,73,0.3);border-color:#f85149;color:#fff}
    .cds-ai-badge-stop:disabled{opacity:0.5;cursor:wait}
    .cds-ai-badge-dot{width:6px;height:6px;border-radius:50%;background:#60a5fa;box-shadow:0 0 6px #60a5fa;animation:cds-blink 1.5s ease-in-out infinite}
    #cds-widget{--cds-safe-top:env(safe-area-inset-top,0px);--cds-safe-right:env(safe-area-inset-right,0px);--cds-safe-bottom:env(safe-area-inset-bottom,0px);--cds-safe-left:env(safe-area-inset-left,0px);--cds-control-size:44px;--cds-ring-size:28px;
      --cds-surface:#1c1c1c;--cds-control:#292929;--cds-control-hover:#363636;--cds-border:#484848;--cds-text:#f4f4f2;--cds-muted:#b6b6b0;--cds-accent:#deded9;--cds-danger:#ffb4a7;--cds-warn:#f2c38f;--cds-ring-edge:#f5f5f1;--cds-ring-shade:#a1a19a;--cds-ring-halo:rgba(245,245,241,.22);
      position:fixed;left:12px;bottom:12px;z-index:99999;font-family:ui-monospace,SFMono-Regular,"SF Mono",Menlo,monospace;color:var(--cds-text);user-select:none;font-size:12px}
    #cds-widget *{box-sizing:border-box}
    [data-theme="light"] #cds-widget{--cds-surface:#faf9f6;--cds-control:#efeee9;--cds-control-hover:#e5e3dd;--cds-border:#cac8c0;--cds-text:#20201d;--cds-muted:#5d5b53;--cds-accent:#34332e;--cds-danger:#9f3028;--cds-warn:#80501f;--cds-ring-edge:#474641;--cds-ring-shade:#77756b;--cds-ring-halo:rgba(45,44,39,.22)}
    #cds-widget .cds-badge{position:relative;display:inline-flex;height:var(--cds-control-size);flex-direction:column;align-items:stretch;justify-content:center;padding:0 10px;border-radius:10px;background:var(--cds-control);box-shadow:inset 0 0 0 1px var(--cds-border),0 2px 8px rgba(0,0,0,.20);cursor:grab;line-height:1;overflow:hidden;transition:background .22s ease,box-shadow .22s ease}
    #cds-widget .cds-badge:active{cursor:grabbing}
    #cds-widget .cds-badge::before{content:'';position:absolute;inset:0;pointer-events:none;opacity:0}
    #cds-widget .cds-badge.is-syncing::before{opacity:1;background:linear-gradient(120deg,transparent 0%,rgba(255,255,255,0.1) 42%,transparent 72%);animation:cds-sync-sweep 1.7s ease-in-out infinite}
    #cds-widget .cds-badge.is-sync-error{box-shadow:inset 0 0 0 1px color-mix(in srgb,var(--cds-border),var(--cds-danger) 50%)}
    #cds-widget .cds-hosted-label{font-size:10px;font-weight:700;padding:3px 6px;border-radius:4px;background:var(--cds-surface);color:var(--cds-accent);white-space:nowrap}
    #cds-widget .cds-hosted-note{font-size:10px;color:var(--cds-muted);white-space:nowrap}
    #cds-widget .cds-hosted-panel-note{margin:8px 0;font-size:11px;line-height:1.5;color:var(--cds-muted)}
    #cds-widget .cds-badge-main{position:relative;z-index:1;display:flex;align-items:center;gap:6px}
    #cds-widget .cds-badge.cds-badge--compact{width:var(--cds-control-size);padding:0;border-radius:50%;overflow:visible;background:transparent;box-shadow:none}
    #cds-widget .cds-badge--compact .cds-ring-button{position:relative;width:var(--cds-control-size);height:var(--cds-control-size);border-radius:50%;padding:0;opacity:1}
    #cds-widget .cds-ring-outline{position:absolute;inset:0;margin:auto;width:var(--cds-ring-size);height:var(--cds-ring-size);pointer-events:none}
    #cds-widget .cds-ring-outline::before,#cds-widget .cds-ring-outline::after{content:'';position:absolute;inset:0;border-radius:50%}
    #cds-widget .cds-ring-outline::before{background:linear-gradient(145deg,var(--cds-ring-edge) 15%,var(--cds-ring-shade) 85%);mask:radial-gradient(farthest-side,transparent calc(100% - 3px),#000 calc(100% - 2px))}
    #cds-widget .cds-ring-outline::after{box-shadow:0 0 5px var(--cds-ring-halo);transition:box-shadow .18s ease}
    #cds-widget .cds-ring-button:hover .cds-ring-outline::after{box-shadow:0 0 8px var(--cds-ring-halo)}
    #cds-widget .cds-collapse-ghost{position:fixed;pointer-events:none;transform-origin:bottom left}
    @media (prefers-reduced-motion:reduce){#cds-widget .cds-ring-outline::after{transition:none}}
    #cds-widget .cds-badge-icon{display:inline-flex;align-items:center;justify-content:center;flex-shrink:0}
    #cds-widget .cds-badge.is-syncing .cds-badge-icon svg{animation:cds-spin .95s linear infinite}
    #cds-widget .cds-branch{max-width:200px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
    #cds-widget .cds-tag{font-size:10px;padding:1px 5px;border-radius:4px;background:rgba(255,255,255,0.15);margin-left:2px}
    #cds-widget .cds-sha{font-size:11px;font-weight:600;padding:3px 6px;border-radius:5px;background:var(--cds-surface);color:var(--cds-accent);letter-spacing:.35px}
    #cds-widget .cds-mode{font-size:10.5px;font-weight:600;padding:3px 6px;border-radius:5px;background:var(--cds-surface);color:var(--cds-muted)}
    #cds-widget .cds-sync-chip{display:inline-flex;align-items:center;gap:5px;padding:1px 7px;border-radius:999px;border:1px solid var(--cds-border);background:var(--cds-surface);font-size:9px;color:var(--cds-accent);letter-spacing:.2px}
    #cds-widget .cds-sync-chip.error{color:var(--cds-danger)}
    #cds-widget .cds-sync-chip .cds-spinner{width:8px;height:8px;border-width:1.5px}
    #cds-widget .cds-sync-rail{position:absolute;left:0;right:0;bottom:0;height:2px;background:rgba(255,255,255,0.08);overflow:hidden}
    #cds-widget .cds-sync-rail span{display:block;height:100%;width:0;background:var(--cds-accent);transition:width .24s ease}
    #cds-widget .cds-badge.is-sync-error .cds-sync-rail span{background:linear-gradient(90deg,#fecaca 0%,#f87171 100%);box-shadow:0 0 10px rgba(248,81,73,0.45)}
    #cds-widget .cds-status-dot{width:7px;height:7px;border-radius:50%;flex-shrink:0}
    #cds-widget .cds-commit-msg{font-size:10px;color:#8b949e;margin-bottom:6px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;max-width:100%}
    #cds-widget button{display:flex;align-items:center;justify-content:center;padding:2px;border-radius:4px;border:none;background:transparent;color:inherit;cursor:pointer;opacity:0.6}
    #cds-widget button:hover{opacity:1}
    #cds-widget button:focus-visible{outline:2px solid var(--cds-accent);outline-offset:2px;opacity:1}
    #cds-widget .cds-panel{margin-bottom:6px;padding:12px;border-radius:14px;background:var(--cds-surface);border:1px solid var(--cds-border);box-shadow:0 8px 30px rgba(0,0,0,.21);min-width:260px;width:330px;max-width:calc(100vw - 24px);max-height:calc(100vh - 76px);overflow-x:hidden;overflow-y:auto;overscroll-behavior:contain;font:12px/1.45 system-ui,sans-serif}
    #cds-widget .cds-panel-header{position:sticky;top:-12px;z-index:2;display:flex;align-items:center;justify-content:space-between;gap:12px;margin:-6px -6px 9px;padding:4px 4px 6px 6px;background:var(--cds-surface)}
    #cds-widget .cds-panel-title{font-size:14px;font-weight:650;color:var(--cds-text)}
    #cds-widget .cds-panel-close{width:36px;height:36px;flex-shrink:0;background:var(--cds-control);opacity:1}
    #cds-widget .cds-shortcuts{display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:8px;margin-bottom:10px}
    #cds-widget .cds-shortcut{display:flex;align-items:center;gap:7px;min-height:44px;padding:5px 9px;border:1px solid var(--cds-border);border-radius:9px;background:var(--cds-control);color:var(--cds-text);font-weight:600;text-decoration:none}
    #cds-widget .cds-shortcut:hover{background:var(--cds-control-hover)}
    #cds-widget .cds-shortcut:focus-visible{outline:2px solid var(--cds-accent);outline-offset:2px}
    #cds-widget .cds-shortcut .cds-icon{width:15px;height:15px;flex-shrink:0;color:var(--cds-accent)}
    #cds-widget .cds-shortcut .cds-icon:last-child{width:11px;height:11px;margin-left:auto;color:var(--cds-muted)}
    #cds-widget .cds-overview{margin-bottom:8px;padding:9px 10px;border:1px solid var(--cds-border);border-radius:9px;background:var(--cds-control)}
    #cds-widget .cds-overview-top{display:flex;align-items:center;justify-content:space-between;gap:8px}
    #cds-widget .cds-overview-status{display:flex;align-items:center;gap:6px;font-weight:600;color:var(--cds-accent)}
    #cds-widget .cds-overview-status[data-status="error"]{color:var(--cds-danger)}
    #cds-widget .cds-overview-status .cds-status-dot{background:currentColor}
    #cds-widget .cds-overview .cds-commit-msg{font-size:11px;color:var(--cds-muted);margin:4px 0 0}
    #cds-widget .cds-delivery{padding:8px 9px;margin-bottom:8px;border:1px solid var(--cds-border);border-radius:9px}
    #cds-widget .cds-delivery-top{display:flex;align-items:baseline;justify-content:space-between;gap:8px}
    #cds-widget .cds-delivery-top strong{font-size:12px}
    #cds-widget .cds-delivery-version{color:var(--cds-muted);font-size:11px;white-space:nowrap}
    #cds-widget .cds-version-label{color:var(--cds-muted)}
    #cds-widget .cds-delivery p{margin:4px 0 0;color:var(--cds-muted);font-size:11px}
    #cds-widget .cds-delivery a{display:inline-block;margin-top:5px;color:var(--cds-accent)}
    #cds-widget .cds-delivery,#cds-widget .cds-pipeline-chip{color:var(--cds-accent)}
    #cds-widget [data-delivery-tone="failed"]{color:var(--cds-danger);border-color:color-mix(in srgb,var(--cds-danger),var(--cds-border) 55%)}
    #cds-widget .cds-pipeline-chip{display:inline-flex;align-items:center;gap:5px;padding:4px 6px;border:1px solid var(--cds-border);border-radius:6px;background:var(--cds-surface);white-space:nowrap;font-size:10px;line-height:1}
    #cds-widget .is-compact .cds-pipeline-chip{min-height:var(--cds-ring-size);padding:4px 9px;border-radius:8px;font:600 12px/1.25 system-ui,sans-serif}
    #cds-widget .cds-copy-btn,#cds-widget .cds-retry-btn{min-height:28px;gap:5px;padding:3px 7px;border-radius:6px;color:var(--cds-accent);font-size:11px;opacity:1}
    #cds-widget .cds-copy-btn:hover,#cds-widget .cds-retry-btn:hover,#cds-widget .cds-panel-close:hover{background:var(--cds-control-hover)}
    #cds-widget .cds-notice{display:flex;align-items:center;justify-content:space-between;gap:8px;margin-bottom:8px;color:var(--cds-warn)}
    #cds-widget .cds-entry{display:flex;align-items:center;gap:6px;min-height:44px;border-bottom:1px solid var(--cds-border)}
    #cds-widget .cds-entry:last-child{border-bottom:0}
    #cds-widget .cds-entry-link{display:flex;align-items:center;gap:8px;min-width:0;min-height:44px;flex:1;color:var(--cds-text);text-decoration:none;border-radius:6px}
    #cds-widget .cds-entry-link:hover{color:var(--cds-accent)}
    #cds-widget .cds-entry-link>span{display:grid;min-width:0}
    #cds-widget .cds-entry-link strong,#cds-widget .cds-entry-link small{overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
    #cds-widget .cds-entry-link strong{font-weight:600}
    #cds-widget .cds-entry-link small,#cds-widget .cds-entry-empty{color:var(--cds-muted);font-size:11px}
    #cds-widget .cds-entry-link>svg{flex-shrink:0;color:var(--cds-muted)}
    #cds-widget .cds-panel-fold{border-top:1px solid var(--cds-border)}
    #cds-widget .cds-panel-fold>summary{padding:8px 0;cursor:pointer;color:var(--cds-text);font-weight:550}
    #cds-widget .cds-panel-fold>summary:hover{color:var(--cds-accent)}
    #cds-widget .cds-tool-list{display:grid;gap:4px;margin:2px 0 8px}
    #cds-widget .cds-tool-list .cds-log-btn{width:100%;min-height:32px;justify-content:flex-start;gap:6px;padding:4px 8px;opacity:1}
    #cds-widget .cds-panel-feedback{font-size:11px;color:var(--cds-accent)}
    #cds-widget .cds-badge-actions{display:flex;align-items:stretch;width:max-content}
    #cds-widget .cds-badge-actions.is-compact{align-items:center;gap:4px}
    #cds-widget .cds-badge-actions.has-site-login{--cds-badge-radius:10px;border-radius:var(--cds-badge-radius);box-shadow:0 2px 8px rgba(0,0,0,.20)}
    #cds-widget .cds-badge-actions.has-site-login .cds-badge:not(.cds-badge--compact){border-radius:var(--cds-badge-radius) 0 0 var(--cds-badge-radius);box-shadow:inset 0 0 0 1px var(--cds-border)}
    #cds-widget .cds-login-button{min-height:var(--cds-control-size);flex-shrink:0;gap:5px;padding:0 11px;border:1px solid var(--cds-border);border-left:0;border-radius:0 var(--cds-badge-radius) var(--cds-badge-radius) 0;background:var(--cds-surface);color:var(--cds-text);font:600 12px system-ui,sans-serif;white-space:nowrap;opacity:1}
    #cds-widget .cds-login-button:hover{background:var(--cds-control-hover)}
    #cds-widget .cds-login-button svg{width:16px;height:16px;flex-shrink:0;color:var(--cds-accent)}
    #cds-widget .cds-badge-actions.has-site-login.is-compact{box-shadow:none}
    #cds-widget .is-compact .cds-login-button{border:1px solid var(--cds-border);border-radius:var(--cds-badge-radius)}
    #cds-widget .cds-sync-panel{margin-bottom:8px;padding:7px 8px 8px;border-radius:7px;background:rgba(255,255,255,0.03);border:1px solid rgba(148,163,184,0.16)}
    #cds-widget .cds-sync-panel.done{background:rgba(63,185,80,0.06);border-color:rgba(63,185,80,0.26)}
    #cds-widget .cds-sync-panel.error{background:rgba(248,81,73,0.06);border-color:rgba(248,81,73,0.26)}
    #cds-widget .cds-sync-panel-head{display:flex;align-items:center;gap:6px;margin-bottom:6px;font-size:10px;color:var(--cds-muted)}
    #cds-widget .cds-sync-panel-head strong{color:var(--cds-text);font-weight:600}
    #cds-widget .cds-sync-percent{margin-left:auto;color:var(--cds-accent)}
    #cds-widget .cds-sync-panel .cds-sync-rail{position:static;height:4px;border-radius:999px;background:rgba(255,255,255,0.06)}
    #cds-widget .cds-sync-panel .cds-sync-rail span{border-radius:999px}
    #cds-widget .cds-deploy-btn{display:flex;align-items:center;gap:6px;padding:5px 8px;border-radius:6px;border:1px solid #30363d;background:#21262d;color:#c9d1d9;font-size:11px;cursor:pointer;flex:1;min-width:0;opacity:1;white-space:nowrap}
    #cds-widget .cds-deploy-btn:hover{border-color:#58a6ff}
    #cds-widget .cds-deploy-btn:disabled{cursor:wait;opacity:0.5}
    #cds-widget .cds-deploy-btn.full{background:#161b22;width:100%}
    #cds-widget .cds-deploy-row{display:flex;gap:3px;align-items:stretch}
    #cds-widget .cds-log-btn{display:flex;align-items:center;justify-content:center;width:28px;flex-shrink:0;border-radius:6px;border:1px solid #30363d;background:#161b22;color:#8b949e;cursor:pointer;font-size:10px;padding:0}
    #cds-widget .cds-log-btn:hover{border-color:#58a6ff;color:#c9d1d9}
    #cds-widget .cds-log-panel{margin-top:6px;padding:6px 8px;border-radius:6px;background:#0d1117;border:1px solid #30363d;max-height:200px;overflow-y:auto;font-size:10px;line-height:1.5;white-space:pre-wrap;word-break:break-all;color:#8b949e;font-family:ui-monospace,SFMono-Regular,monospace}
    #cds-widget .cds-log-header{display:flex;align-items:center;justify-content:space-between;margin-top:6px;margin-bottom:2px;font-size:10px;color:#8b949e}
    #cds-widget .cds-mode-row{display:flex;align-items:center;gap:4px;margin-bottom:6px}
    #cds-widget .cds-mode-label{font-size:10px;color:#8b949e;flex-shrink:0}
    #cds-widget .cds-mode-select{font-size:10px;padding:2px 4px;border-radius:4px;border:1px solid #30363d;background:#161b22;color:#c9d1d9;cursor:pointer;flex:1;min-width:0}
    #cds-widget .cds-mode-select:hover{border-color:#58a6ff}
    #cds-widget .cds-mode-select:focus{outline:none;border-color:#58a6ff}
    #cds-widget .cds-panel .cds-deploy-btn,#cds-widget .cds-panel .cds-log-btn,#cds-widget .cds-panel .cds-mode-select,#cds-widget .cds-panel .cds-log-panel{background:var(--cds-control);border-color:var(--cds-border);color:var(--cds-text)}
    #cds-widget .cds-panel .cds-deploy-btn:hover,#cds-widget .cds-panel .cds-log-btn:hover,#cds-widget .cds-panel .cds-mode-select:hover{background:var(--cds-control-hover)}
    #cds-widget .cds-panel .cds-mode-select:focus-visible{outline:2px solid var(--cds-accent);outline-offset:2px}
    @media (max-width:640px){
      #cds-widget{width:max-content;max-width:calc(100vw - 24px)}
      #cds-widget .cds-badge{max-width:calc(100vw - 24px);padding:0 6px}
      #cds-widget .cds-badge-actions.has-site-login{--cds-badge-radius:12px}
      #cds-widget .is-compact .cds-login-button{min-height:44px}
      ${mobileIdleBadge}{width:44px;height:44px;min-width:44px;max-width:44px;padding:0;border-radius:12px}
      ${mobileIdleBadge} .cds-badge-main{width:100%;height:100%;justify-content:center;gap:0}
      ${mobileIdleBadge} .cds-badge-main>:not(button[data-action="toggle"]){display:none}
      ${mobileIdleBadge} button[data-action="toggle"]{width:44px;height:44px;padding:0;opacity:1}
      #cds-widget .cds-branch,#cds-widget .cds-mode,#cds-widget .cds-tag{display:none}
      #cds-widget .cds-hosted-label,#cds-widget .cds-hosted-note{display:none}
      #cds-widget .has-site-login .has-delivery .cds-sha{display:none}
      #cds-widget .cds-panel{width:calc(100vw - 24px);min-width:min(260px,calc(100vw - 24px));max-width:calc(100vw - 24px);max-height:calc(100vh - 176px);overflow-x:hidden;overflow-y:auto;overscroll-behavior:contain}
      #cds-widget .cds-panel-close{width:44px;height:44px}
      #cds-widget button{min-width:44px;min-height:44px}
      #cds-widget .cds-panel .cds-copy-btn,#cds-widget .cds-panel .cds-retry-btn{min-height:44px}
      #cds-widget .cds-panel-fold>summary{min-height:44px;padding-block:12px}
      #cds-widget .cds-tool-list .cds-log-btn{min-height:44px}
      #cds-widget .cds-deploy-btn{min-width:0}
      #cds-widget .cds-mode-select{min-height:44px}
    }
    #cds-widget .cds-spinner{display:inline-block;width:11px;height:11px;border:2px solid #30363d;border-top-color:#58a6ff;border-radius:50%;animation:cds-spin .8s linear infinite;flex-shrink:0}
    #cds-widget .cds-step{display:flex;align-items:center;gap:4px;font-size:10px;color:#8b949e}
    #cds-widget .cds-step.done{color:var(--cds-accent)}
    #cds-widget .cds-step.error{color:#f85149}
    #cds-widget .cds-icon{flex-shrink:0;width:13px;height:13px}
    #cds-bridge-ops{position:fixed;z-index:99999;min-width:280px;max-width:380px;padding:0;border-radius:10px;background:rgba(22,27,34,0.95);backdrop-filter:blur(12px);border:1px solid rgba(96,165,250,0.3);box-shadow:0 4px 20px rgba(0,0,0,0.4);font-family:ui-monospace,SFMono-Regular,"SF Mono",Menlo,monospace;font-size:12px;color:#e2e8f0;overflow:hidden;transition:opacity 0.3s,transform 0.3s}
    #cds-bridge-ops .ops-header{display:flex;align-items:center;gap:6px;padding:8px 12px;border-bottom:1px solid rgba(96,165,250,0.15);background:rgba(96,165,250,0.08)}
    #cds-bridge-ops .ops-header-dot{width:7px;height:7px;border-radius:50%;background:#60a5fa;box-shadow:0 0 8px #60a5fa;animation:cds-blink 1.5s ease-in-out infinite;flex-shrink:0}
    #cds-bridge-ops .ops-header-text{font-size:11px;font-weight:600;color:#93c5fd}
    #cds-bridge-ops .ops-body{padding:8px 12px;max-height:240px;overflow-y:auto}
    #cds-bridge-ops .ops-step{display:flex;align-items:flex-start;gap:8px;padding:5px 0;animation:cds-step-in 0.3s ease-out}
    #cds-bridge-ops .ops-step+.ops-step{border-top:1px solid rgba(255,255,255,0.04)}
    #cds-bridge-ops .ops-step-icon{width:16px;height:16px;border-radius:50%;flex-shrink:0;display:flex;align-items:center;justify-content:center;font-size:9px;margin-top:1px}
    #cds-bridge-ops .ops-step-icon.pending{border:1.5px solid #484f58;color:#484f58}
    #cds-bridge-ops .ops-step-icon.running{border:1.5px solid #60a5fa;color:#60a5fa;animation:cds-blink 1s ease-in-out infinite}
    #cds-bridge-ops .ops-step-icon.done{background:#238636;border:none;color:#fff}
    #cds-bridge-ops .ops-step-icon.error{background:#da3633;border:none;color:#fff}
    #cds-bridge-ops .ops-step-text{font-size:11px;color:#c9d1d9;line-height:1.4}
    #cds-bridge-ops .ops-step-text.running{color:#93c5fd}
    #cds-bridge-ops .ops-step-text.done{color:#8b949e}
    #cds-bridge-ops .ops-step-text.error{color:#f85149}
    #cds-bridge-ops .ops-step-detail{font-size:10px;color:#6e7681;margin-top:1px}
    .cds-el-highlight{outline:3px solid rgba(96,165,250,0.7)!important;outline-offset:2px!important;animation:cds-highlight-pulse 1s ease-in-out infinite!important;position:relative;z-index:99990!important;border-radius:4px!important}
    .cds-el-highlight-fade{animation:cds-highlight-fade 3s ease-out forwards!important;outline:3px solid rgba(96,165,250,0.7)!important;outline-offset:2px!important;position:relative;z-index:99990!important;border-radius:4px!important}
    @keyframes cds-cursor-glow{0%,100%{filter:drop-shadow(0 0 6px rgba(96,165,250,0.8)) drop-shadow(0 0 12px rgba(56,189,248,0.4))}50%{filter:drop-shadow(0 0 10px rgba(96,165,250,1)) drop-shadow(0 0 20px rgba(56,189,248,0.6))}}
    @keyframes cds-ring-rotate{to{transform:rotate(360deg)}}
    @keyframes cds-highlight-fade{0%{opacity:1}70%{opacity:1}100%{opacity:0}}
    #cds-ai-cursor{position:fixed;z-index:100001;pointer-events:none;transition:left 0.4s cubic-bezier(.4,0,.2,1),top 0.4s cubic-bezier(.4,0,.2,1),opacity 0.25s;opacity:0;animation:cds-cursor-glow 2s ease-in-out infinite}
    #cds-ai-cursor.visible{opacity:1}
    #cds-ai-cursor .cursor-ring{position:absolute;left:-16px;top:-16px;width:32px;height:32px;border-radius:50%;border:2px solid transparent;border-top-color:#60a5fa;border-right-color:#38bdf8;animation:cds-ring-rotate 1.5s linear infinite;opacity:0.7}
    #cds-ai-cursor .cursor-ring2{position:absolute;left:-10px;top:-10px;width:20px;height:20px;border-radius:50%;background:radial-gradient(circle,rgba(96,165,250,0.3) 0%,transparent 70%)}
  \`;
  css.textContent+=dialogCss;
  document.head.appendChild(css);

  // ── SVG icons ──
  var ICON_BRANCH='<svg class="cds-icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><line x1="6" y1="3" x2="6" y2="15"/><circle cx="18" cy="6" r="3"/><circle cx="6" cy="18" r="3"/><path d="M18 9a9 9 0 0 1-9 9"/></svg>';
  var ICON_REFRESH='<svg class="cds-icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" style="width:11px;height:11px"><polyline points="23 4 23 10 17 10"/><polyline points="1 20 1 14 7 14"/><path d="M3.51 9a9 9 0 0 1 14.85-3.36L23 10M1 14l4.64 4.36A9 9 0 0 0 20.49 15"/></svg>';
  var ICON_X='<svg class="cds-icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" style="width:12px;height:12px"><line x1="18" y1="6" x2="6" y2="18"/><line x1="6" y1="6" x2="18" y2="18"/></svg>';
  var ICON_UP='<svg class="cds-icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" style="width:12px;height:12px"><polyline points="18 15 12 9 6 15"/></svg>';
  var ICON_DOWN='<svg class="cds-icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" style="width:12px;height:12px"><polyline points="6 9 12 15 18 9"/></svg>';
  var ICON_LOG='<svg viewBox="0 0 16 16" fill="currentColor" style="width:12px;height:12px"><path d="M1 2.75C1 1.784 1.784 1 2.75 1h10.5c.966 0 1.75.784 1.75 1.75v7.5A1.75 1.75 0 0113.25 12H9.06l-2.573 2.573A1.458 1.458 0 014 13.543V12H2.75A1.75 1.75 0 011 10.25v-7.5zm1.5 0a.25.25 0 01.25-.25h10.5a.25.25 0 01.25.25v7.5a.25.25 0 01-.25.25h-4.5a.75.75 0 00-.75.75v2.19l-2.72-2.72a.75.75 0 00-.53-.22H2.75a.25.25 0 01-.25-.25v-7.5z"/></svg>';
  var ICON_COPY='<svg viewBox="0 0 16 16" fill="currentColor" style="width:12px;height:12px"><path d="M0 6.75C0 5.784.784 5 1.75 5h1.5a.75.75 0 010 1.5h-1.5a.25.25 0 00-.25.25v7.5c0 .138.112.25.25.25h7.5a.25.25 0 00.25-.25v-1.5a.75.75 0 011.5 0v1.5A1.75 1.75 0 019.25 16h-7.5A1.75 1.75 0 010 14.25v-7.5z"/><path d="M5 1.75C5 .784 5.784 0 6.75 0h7.5C15.216 0 16 .784 16 1.75v7.5A1.75 1.75 0 0114.25 11h-7.5A1.75 1.75 0 015 9.25v-7.5zm1.75-.25a.25.25 0 00-.25.25v7.5c0 .138.112.25.25.25h7.5a.25.25 0 00.25-.25v-7.5a.25.25 0 00-.25-.25h-7.5z"/></svg>';
  var ICON_EXPAND='<svg viewBox="0 0 16 16" fill="currentColor" style="width:12px;height:12px"><path d="M3.25 1A2.25 2.25 0 001 3.25v2a.75.75 0 001.5 0v-2a.75.75 0 01.75-.75h2a.75.75 0 000-1.5h-2zm9.5 0a.75.75 0 000 1.5h2a.75.75 0 01.75.75v2a.75.75 0 001.5 0v-2A2.25 2.25 0 0014.75 1h-2zM2.5 10.75a.75.75 0 00-1.5 0v2A2.25 2.25 0 003.25 15h2a.75.75 0 000-1.5h-2a.75.75 0 01-.75-.75v-2zm13 0a.75.75 0 00-1.5 0v2a.75.75 0 01-.75.75h-2a.75.75 0 000 1.5h2A2.25 2.25 0 0015.5 12.75v-2z"/></svg>';

  var ICON_LOGIN='<svg aria-hidden="true" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M15 3h4a2 2 0 0 1 2 2v14a2 2 0 0 1-2 2h-4M3 12h12m-5-5 5 5-5 5"/></svg>';
  var ICON_OPEN_ENTRY='<svg aria-hidden="true" class="cds-icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M14 3h7v7m0-7-10 10m7 0v7H4V6h7"/></svg>';

  // ── State ──
  var expanded=false;
  var siteLoginEntry;
  var siteSignInEnabled=false;
  var siteAccountAction='';
  var siteAccountLogin='';
  var accountTip='';
  var offeredAccounts=new Set();
  var offerTimer;
  var siteSignInCheck=0;
  var siteSignInPending=false;
  var siteSignInRefresh=false;
  var loginNavigation=null;
  var projectAccount={state:'hidden',account:'',notice:'',cdsAccount:''};
  var accountConsent=null;
  // 手机上整条徽章压在业务内容上（2026-09-14 稳定冒烟：移动首页底部被分支状态条遮挡）。
  // 窄屏闲置后自动收起，桌面端由用户主动收起。
  var compact=false;
  var compactTimer=null;
  var deploying=false;
  var deployProfileId=null;
  var profiles=[];
  var previewEntries=[];
  var consoleOrigin='';
  var projectId='';
  var v13Host=null;
  var v13Panel=null;
  var v13Root=null;
  var previewSetup=null;
  var v13Layout=null;
  var v13Log='';
  var v13DeployNotice='';
  var v13RollbackPending=false;
  var v13Payload='';
  var v13VisibleDelivery=null;
  var v13StageShownAt=0;
  var v13StageTimer=null;
  var v13LastPush='';
  var v13PushNotice='';
  var v13PushTimer=null;
  var v13RetryTarget='',v13RetryRun='';
  var alternateConsole=null,peerController=null,peerTimer=null,peerStatus='';
  var v13LogSequence=0;
  var v13LogKey='';
  var v13LastFrame=null;
  var deliveryFacts={};
  var liveDeliverySnapshot=null;
  var activeDeliveryTarget='';
  var deliveryNoticeTimer=null;
  var completedDeliveryTarget='';
  var panelFolds={preview:false,logs:false,deployment:false,account:false};
  var branchStatus='';
  var branchConnectionState='connecting';
  var branchStreamInterrupted=false;
  // Transport, login and status events may all render before the branch lookup settles.
  var initialBranchPending=true;
  var commitSha=${context.sha};
  var commitMsg='';
  var branchTags=[];
  var steps=[];
  var resultMsg='';
  var resultOk=true;
  var logProfileId=null;
  var logReadSequence=0;
  var logContent='';
  var logLoading=false;
  var logModalOpen=false;
  var logModalProfileName='';
  var logModalContent='';
  var titlePrefix='';
  var titleObserver=null;
  var branchEventSource=null;
  var branchStreamRetryTimer=null;
  var branchInfoFetchTimer=null;
  var branchInfoFetchSequence=0;
  var syncClearTimer=null;
  var syncState={
    visible:false,
    phase:'idle',
    progress:0,
    label:'',
    targetSha:'',
    stepCount:0,
    stepsSeen:{},
  };

  // ── AI occupation state ──
  var aiOccupant=null;
  var aiLastSeen=0;
  var AI_TTL=30000;
  var aiOverlay=null;
  var aiBadgeEl=null,stopDecision=null,endingBadge=null;

  function endAiSession(){
    var current=aiBadgeEl;
    if(!current||current===endingBadge)return;
    endingBadge=current;
    updateAiOverlay();
    fetch(API+'/bridge/end-session',{
      method:'POST',
      headers:{'Content-Type':'application/json'},
      credentials:'same-origin',
      body:JSON.stringify({branchId:BRANCH_ID,summary:'用户在预览页手动结束 AI 操控'}),
    }).then(function(res){
      if(!res.ok)throw Error('End session failed');
      if(current!==aiBadgeEl||endingBadge!==current)return;
      endingBadge=null;
      // 立刻隐藏，不等 SSE 推送 ttl 过期
      aiLastSeen=0;aiOccupant=null;
      updateAiOverlay();
    }).catch(function(err){
      if(current!==aiBadgeEl||endingBadge!==current)return;
      endingBadge=null;
      updateAiOverlay();
      showHandshakeToast('未能确认操控已结束，请核对状态后重试。','#ff8a80');
    });
  }

  function updateAiOverlay(){
    var isActive=aiOccupant&&(Date.now()-aiLastSeen<AI_TTL);
    if(isActive){
      if(!aiOverlay){
        aiOverlay=document.createElement('div');
        aiOverlay.className='cds-ai-active';
        document.body.appendChild(aiOverlay);
      }
      if(!aiBadgeEl){
        aiBadgeEl=document.createElement('div');
        aiBadgeEl.className='cds-ai-badge';
        document.body.appendChild(aiBadgeEl);
        // 用 addEventListener 委托给 stop 按钮（badge.innerHTML 会被刷新但这里只挂一次）
        aiBadgeEl.addEventListener('click',function(e){
          if(!e.target.closest('.cds-ai-badge-stop')||stopDecision)return;
          e.preventDefault();e.stopPropagation();
          var badge=aiBadgeEl,agent=aiOccupant;
          stopDecision=cdsDialogs.open({
            title:'结束 AI 操控？',danger:true,accept:'结束操控',
            description:'连接会立即断开，AI 将无法查看或操作此页面。'
          },function(answer){
            stopDecision=null;
            if(answer!==null&&badge===aiBadgeEl&&agent===aiOccupant&&Date.now()-aiLastSeen<AI_TTL)endAiSession();
          });
        });
      }
      var label='AI 操控中'+(aiOccupant!=='AI'?' · '+aiOccupant:'');
      aiBadgeEl.innerHTML='<span class="cds-ai-badge-dot"></span><span></span><button class="cds-ai-badge-stop" title="结束 AI 对本页的操控">'+ICON_X+' 结束</button>';
      aiBadgeEl.children[1].textContent=label;
      if(endingBadge===aiBadgeEl){
        var pending=aiBadgeEl.querySelector('.cds-ai-badge-stop');
        pending.disabled=true;pending.textContent='结束中…';
      }
    }else{
      endingBadge=null;
      if(stopDecision){stopDecision.close();stopDecision.remove();stopDecision=null;}
      if(aiOverlay){aiOverlay.remove();aiOverlay=null;}
      if(aiBadgeEl){aiBadgeEl.remove();aiBadgeEl=null;}
      aiOccupant=null;
    }
  }

  // Connect to activity stream for AI occupation detection
  function initAiStream(){
    if(!BRIDGE_ENABLED)return;
    var es;
    try{es=new EventSource(API+'/activity-stream');}catch(e){return;}
    es.onmessage=function(msg){
      try{
        var evt=JSON.parse(msg.data);
        if(evt.source==='ai'&&evt.branchId===BRANCH_ID){
          // Only trigger AI occupation for actual operations, not queries
          // Also ignore stale events from history buffer (>30s old)
          var p=evt.path||'';
          var evtAge=evt.ts?Date.now()-new Date(evt.ts).getTime():0;
          if(evtAge>30000){}  // skip stale history events
          else if(p.indexOf('end-session')>=0||p.indexOf('Bridge 已断开')>=0){
            aiOccupant=null;
            updateAiOverlay();
          }
          else if(p.indexOf('start-session')>=0||p.indexOf('command/')>=0||p.indexOf('Bridge 已连接')>=0){
            if(p.indexOf('start-session')>=0||p.indexOf('Bridge 已连接')>=0||aiOccupant!==(evt.agent||'AI')){
              endingBadge=null;
              if(stopDecision){stopDecision.close();stopDecision.remove();stopDecision=null;}
            }
            aiOccupant=evt.agent||'AI';
            aiLastSeen=Date.now();
            updateAiOverlay();
          }
        }
      }catch(e){}
    };
    es.onerror=function(){
      es.close();
      setTimeout(initAiStream,5000);
    };
  }

  // Periodic TTL check for AI occupation expiry
  setInterval(function(){
    if(aiOccupant&&Date.now()-aiLastSeen>=AI_TTL){
      updateAiOverlay();
    }
  },5000);

  // ── Widget root ──
  function shortSha(sha){
    if(!sha)return '';
    return String(sha).trim().slice(0,7);
  }

  function syncLabelText(){
    var base=syncState.label||'预览刷新中';
    if(syncState.targetSha&&syncState.phase==='syncing')return base+' · '+syncState.targetSha;
    return base;
  }

  function clearSyncResetTimer(){
    if(syncClearTimer){
      clearTimeout(syncClearTimer);
      syncClearTimer=null;
    }
  }

  function scheduleSyncReset(delay){
    clearSyncResetTimer();
    syncClearTimer=setTimeout(function(){
      syncState.visible=false;
      syncState.phase='idle';
      syncState.progress=0;
      syncState.label='';
      syncState.targetSha='';
      syncState.stepCount=0;
      syncState.stepsSeen={};
      render();
    },delay);
  }

  function invalidateBranchInfoRefresh(){
    // During bootstrap, the independent authorized GET may be the only usable source.
    // Ordinary stream reconnects must not starve it. Explicit denial still invalidates it.
    if(!initialBranchPending)branchInfoFetchSequence++;
    if(branchInfoFetchTimer){clearTimeout(branchInfoFetchTimer);branchInfoFetchTimer=null;}
  }

  function queueBranchInfoRefresh(delay,watchdog){
    if(branchInfoFetchTimer)clearTimeout(branchInfoFetchTimer);
    branchInfoFetchTimer=setTimeout(function(){
      branchInfoFetchTimer=null;
      if(!watchdog||!document.hidden)fetchBranchInfo(watchdog);
    },Math.max(0,delay||0));
  }

  function activateSync(progress,label,targetSha){
    clearSyncResetTimer();
    if(syncState.phase!=='syncing'){
      syncState.stepCount=0;
      syncState.stepsSeen={};
    }
    syncState.visible=true;
    syncState.phase='syncing';
    syncState.progress=Math.max(syncState.progress||0,Math.min(progress||12,99));
    if(label)syncState.label=label;
    if(targetSha)syncState.targetSha=shortSha(targetSha);
    render();
  }

  function finishSync(ok,label){
    clearSyncResetTimer();
    syncState.visible=true;
    syncState.phase=ok?'done':'error';
    syncState.progress=100;
    syncState.label=label||(ok?'预览已同步':'预览刷新失败');
    syncState.stepCount=0;
    syncState.stepsSeen={};
    render();
    queueBranchInfoRefresh(ok?220:0);
    scheduleSyncReset(ok?1600:3200);
  }

  function syncFromBranchStatus(status,previousStatus){
    branchStatus=status||branchStatus;
    if(status==='building'){
      activateSync(34,'正在构建最新预览');
      return;
    }
    if(status==='starting'||status==='restarting'){
      activateSync(72,'服务启动中，等待预览就绪');
      return;
    }
    if(status==='running'){
      if(syncState.visible&&syncState.phase==='syncing'){
        finishSync(true,'预览已同步');
      }else{
        render();
      }
      return;
    }
    if(status==='error'){
      if(syncState.visible||previousStatus==='building'||previousStatus==='starting'||previousStatus==='restarting'){
        finishSync(false,'预览刷新失败');
      }else{
        render();
      }
      return;
    }
    if(status==='stopped'){
      if(syncState.visible){
        finishSync(false,'预览已停止');
      }else{
        render();
      }
      return;
    }
    render();
  }

  function syncFromDeployStep(stepId,status,title){
    var label=title||'预览刷新中';
    if(status==='error'){
      finishSync(false,label);
      return;
    }
    if(!syncState.visible||syncState.phase!=='syncing'){
      activateSync(22,label);
    }
    var key=(stepId||label||'step')+'::'+status;
    if(!syncState.stepsSeen[key]){
      syncState.stepsSeen[key]=1;
      syncState.stepCount++;
      syncState.progress=Math.max(syncState.progress,Math.min(92,22+syncState.stepCount*11+(status==='done'?4:0)));
    }else if(status==='done'){
      syncState.progress=Math.min(96,Math.max(syncState.progress,syncState.progress+2));
    }
    syncState.label=label;
    render();
  }

  function initBranchStream(){
    invalidateBranchInfoRefresh();
    liveDeliverySnapshot=null;
    if(branchStreamRetryTimer){clearTimeout(branchStreamRetryTimer);branchStreamRetryTimer=null;}
    if(branchEventSource)branchEventSource.close();
    var source;
    try{source=new EventSource(API+'/branches/stream?branch='+encodeURIComponent(BRANCH_ID));}catch(e){branchEventSource=null;return;}
    branchEventSource=source;
    var hasTransport=false;
    source.addEventListener('cds.transport',function(msg){
      if(branchEventSource!==source)return;
      try{
        var transport=JSON.parse(msg.data);
        hasTransport=true;
        branchStreamInterrupted=transport.state!=='connected';
        if(branchStreamInterrupted){
          if(transport.state==='forbidden')initialBranchPending=false;
          invalidateBranchInfoRefresh();
          liveDeliverySnapshot=null;
        }
        if(transport.state==='connected'){
          if(branchConnectionState!=='connecting'&&branchConnectionState!=='connected')branchConnectionState='refreshing';
        }
        else if(transport.state==='forbidden'||transport.state==='unavailable')branchConnectionState=transport.state;
        else if(branchConnectionState!=='forbidden'&&branchConnectionState!=='unavailable')branchConnectionState='reconnecting';
        render();
      }catch(e){}
    });
    // 快照只作为重连提示；业务终态仍由受权限约束的GET补读，不把全分支快照当列表权威。
    source.addEventListener('snapshot',function(){
      if(branchEventSource!==source)return;
      // Direct streams start with snapshot instead of cds.transport. Only a
      // fresh, authorized branch read may confirm recovery on the new stream.
      if(branchStreamInterrupted){
        if(hasTransport)return;
        branchStreamInterrupted=false;
        branchConnectionState='refreshing';
      }
      queueBranchInfoRefresh(0);
    });

    source.addEventListener('branch.created',function(msg){
      if(branchEventSource!==source)return;
      try{
        var evt=JSON.parse(msg.data);
        var branch=evt&&evt.branch;
        if(!branch||branch.id!==BRANCH_ID)return;
        branchStatus=branch.status||branchStatus;
        branchTags=branch.tags||branchTags;
        if(evt.source==='github-webhook')queueBranchInfoRefresh(120);
        render();
      }catch(e){}
    });

    source.addEventListener('branch.updated',function(msg){
      if(branchEventSource!==source)return;
      try{
        var evt=JSON.parse(msg.data);
        if(!evt||evt.branchId!==BRANCH_ID)return;
        var patch=evt.patch||{};
        if(patch.tags)branchTags=patch.tags;
        if(evt.branch&&evt.branch.id===BRANCH_ID&&'runningCommitSha' in evt.branch){
          liveDeliverySnapshot=evt.branch;
          render();
        }else if(!Object.keys(patch).length||'githubCommitSha' in patch||'ciImageStatus' in patch||'ciDiagnosis' in patch||'ciTargetSha' in patch||'lastDeployDispatchStatus' in patch||'status' in patch||'services' in patch){
          liveDeliverySnapshot=null;
          queueBranchInfoRefresh(1100);
        }else{
          render();
        }
      }catch(e){}
    });

    source.addEventListener('branch.status',function(msg){
      if(branchEventSource!==source)return;
      try{
        var evt=JSON.parse(msg.data);
        if(!evt||evt.branchId!==BRANCH_ID)return;
        if(evt.branch&&evt.branch.id===BRANCH_ID&&'runningCommitSha' in evt.branch)liveDeliverySnapshot=evt.branch;
        syncFromBranchStatus(evt.status,evt.previousStatus||'');
        if(evt.status==='running'||evt.status==='error'||evt.status==='starting'||evt.status==='building'){
          queueBranchInfoRefresh(evt.status==='running'?180:700);
        }
      }catch(e){}
    });

    source.addEventListener('branch.deploy-step',function(msg){
      if(branchEventSource!==source)return;
      try{
        var evt=JSON.parse(msg.data);
        if(!evt||evt.branchId!==BRANCH_ID)return;
        syncFromDeployStep(evt.step||'',evt.status||'info',evt.title||'预览刷新中');
      }catch(e){}
    });

    source.addEventListener('branch.removed',function(msg){
      if(branchEventSource!==source)return;
      try{
        var evt=JSON.parse(msg.data);
        if(!evt||evt.branchId!==BRANCH_ID)return;
        liveDeliverySnapshot=null;deliveryFacts={};commitSha='';branchStatus='';
        finishSync(false,'分支已被移除');
      }catch(e){}
    });

    source.onerror=function(){
      if(branchEventSource!==source)return;
      liveDeliverySnapshot=null;
      branchStreamInterrupted=true;
      if(branchConnectionState!=='forbidden'&&branchConnectionState!=='unavailable')branchConnectionState='reconnecting';
      render();
      invalidateBranchInfoRefresh();
      source.close();
      if(branchStreamRetryTimer)return;
      branchStreamRetryTimer=setTimeout(function(){
        branchStreamRetryTimer=null;
        if(branchEventSource===source)initBranchStream();
      },3000);
    };
  }

  var root=document.createElement('div');
  root.id='cds-widget';
  root.setAttribute('data-cds-widget-root','');
  var widgetContent=document.createElement('div');
  root.appendChild(widgetContent);
  document.body.appendChild(root);

  // ── Drag support ──
  function defaultWidgetBottom(){
    return window.innerWidth<=640?88:12;
  }

  function defaultWidgetLeft(){
    // Desktop sidebars vary between collapsed and expanded widths. Anchor the
    // preview controls in the right-side safe area instead of guessing a left rail.
    return window.innerWidth<=640?12:Math.max(12,window.innerWidth-492);
  }

  function isMobileViewport(){
    return window.innerWidth<=640;
  }
  function scheduleMobileCompact(delayMs){
    if(compactTimer){clearTimeout(compactTimer);compactTimer=null;}
    if(!isMobileViewport()||expanded||compact||v13Panel)return;
    compactTimer=setTimeout(function(){
      compactTimer=null;
      if(!isMobileViewport()||expanded||compact||v13Panel)return;
      if(root.contains(document.activeElement)){scheduleMobileCompact(delayMs);return;}
      compact=true;
      renderCollapsed();
    },delayMs);
  }

  var pos={x:defaultWidgetLeft(),y:defaultWidgetBottom()};
  var panelOrigin=null;
  function setPanelExpanded(value){
    if(value&&!expanded)panelOrigin={x:pos.x,y:pos.y};
    expanded=value;
    if(!value&&panelOrigin){pos.x=panelOrigin.x;pos.y=panelOrigin.y;panelOrigin=null;}
  }

  function onLoginPage(){
    // Only the opted-in gateway can extend detection beyond the standard login route.
    return window.top===window&&(/^\\/login\\/?$/.test(location.pathname)||
      (/^\\/llmgw\\/login\\/?$/.test(location.pathname)&&!!gatewayLoginForm()));
  }
  function loginEntry(loginPage){
    if(!(loginPage??onLoginPage()))return;
    var form=gatewayLoginForm();
    if(form){registeredLogin=null;return form;}
    var link=document.querySelector('a[data-cds-login-entry]');
    if(link){
      registeredLogin=null;
      if(link.hasAttribute('href')&&link.origin===location.origin)return link.href;
    }
    if(registeredLogin?.page===location.href&&!document.hidden&&!document.querySelector('[data-cds-authenticated]')){
      return registeredLogin.href;
    }
  }
  function gatewayLoginForm(){
    return !HOSTED_CDS&&location.protocol==='https:'&&
      document.querySelector('form[hidden][data-cds-portal-login="map.gateway.cds"]');
  }

  function authEntry(loginPage){
    return loginEntry(loginPage)||(window.top===window&&projectAccount.state!=='hidden'?'bind':'');
  }

  async function readSiteSignInStatus(url,credentials,field,isCurrent,once){
    var delays=once?[0]:[0,300,900];
    for(var attempt=0;attempt<delays.length&&isCurrent();attempt++){
      if(delays[attempt])await new Promise(function(resolve){setTimeout(resolve,delays[attempt]);});
      if(!isCurrent())return null;
      var timer=null;
      try{
        var signal=AbortSignal.timeout?.(5000);
        if(!signal){
          const controller=new AbortController();
          timer=setTimeout(function(){controller.abort();},5000);
          signal=controller.signal;
        }
        var response=await fetch(url,{credentials:credentials,cache:'no-store',redirect:'error',signal:signal,
          priority:credentials==='include'&&onLoginPage()?'high':'auto'});
        if(response.ok){
          var data=await response.json();
          if(data&&typeof data[field]==='boolean')return data;
        }else if(response.status<500&&response.status!==408){
          return null;
        }
      }catch(_error){}finally{
        if(timer!==null)clearTimeout(timer);
      }
    }
    return null;
  }

${portalLoginScript}

  // An injected public origin can start one read during bootstrap. It cannot
  // replace the page's own opt-in, the current session or the live binding.
  var loginDiscovery=null,loginPageActive=false,loginChecking=false,loginHintTimer;
  var registeredLogin=null;
  function loginDestination(){
    var page=new URL(location.href);
    if(page.hash||Array.from(page.searchParams).some(function(pair){return pair[0]!=='returnUrl';})||
      page.searchParams.getAll('returnUrl').length>1)return null;
    var back=page.searchParams.get('returnUrl')||'/';
    if(!back.startsWith('/')||back.startsWith('//')||back.includes('\\\\')||/%5c|[\\x00-\\x1f]/i.test(back))return null;
    var dest=new URL(back,page.origin);
    if(dest.origin!==page.origin||dest.pathname.startsWith('/_cds/')||dest.pathname.startsWith('/api/'))return null;
    return back;
  }
  function liveAuthority(){
    if(typeof loginIssuer!=='string'||HOSTED_CDS||!onLoginPage()||document.hidden||
      navigator.connection?.saveData||location.protocol!=='https:'||rejectedLoginReturn||loginDestination()===null)return null;
    var url=loginAuthority({enabled:true,sessionCheckUrl:loginIssuer+'/api/hosted-sso/panel/session'});
    if(!url||url.origin!==loginIssuer||url.origin===location.origin)return null;
    url.searchParams.set('bindingCheck','live');
    return url;
  }
  function standardEntry(entry,path){
    if(!entry||entry==='bind'||path!=='/api/v1/auth/cds/binding/status')return false;
    var link=new URL(entry);
    return link.origin===location.origin&&link.pathname==='/api/v1/auth/cds/start'&&!link.username&&!link.password;
  }
  function loginAuthority(status){
    if(!status?.enabled||typeof status.sessionCheckUrl!=='string')return null;
    try{
      var endpoint=new URL(status.sessionCheckUrl);
      if(endpoint.protocol==='https:'&&!endpoint.username&&!endpoint.password&&endpoint.pathname==='/api/hosted-sso/panel/session')return endpoint;
    }catch(_invalid){}
    return null;
  }
  function warmLoginConnection(){
    var work=loginDiscovery;
    if(!work?.authority||work.link||work.authority.origin!==consoleOrigin||consoleOrigin===location.origin||
      !root.isConnected||!onLoginPage()||!document.head||document.hidden||navigator.connection?.saveData)return;
    // Match the connection pool of the eventual credentialed fetch. Only the
    // origin goes into the hint, never the session URL or any login data.
    var link=document.createElement('link');
    link.rel='preconnect';
    link.crossOrigin='use-credentials';
    link.href=work.authority.origin;
    document.head.appendChild(link);
    work.link=link;
  }
  function takeDiscovery(){
    var work=loginDiscovery;
    if(work){
      loginDiscovery=null;
      clearTimeout(work.expire);
      work.link?.remove();
    }
    return work;
  }
  function clearLoginHint(){
    clearTimeout(loginHintTimer);
    var shown=loginChecking;
    loginChecking=false;
    return shown;
  }
  function scheduleLoginHint(current,delay){
    loginHintTimer=setTimeout(function(){
      if(!current()||siteSignInEnabled||siteAccountAction)return;
      loginChecking=true;
      render();
    },Math.max(0,delay));
  }
  function dropDiscovery(){
    if(!takeDiscovery())return;
    if(clearLoginHint()&&root.isConnected)render();
  }
  function prepareLogin(){
    var work=loginDiscovery={started:performance.now()};
    function current(){return loginDiscovery===work&&root.isConnected&&onLoginPage();}
    work.expire=setTimeout(dropDiscovery,5000);
    var live=liveAuthority();
    if(live){
      var page=location.href;
      work.live=readSiteSignInStatus(live.href,'include','ready',current,true);
      // The authority returns a registered relative path only after this
      // deployment has redeemed the challenge and confirmed its local user.
      // Never synthesize an action from remembered state or an arbitrary URL.
      work.live.then(function(result){
        if(!current()||!work.live||!liveAuthority()||location.href!==page||result?.ready!==true||
          result.binding!=='linked'||result.loginPath!=='/api/v1/auth/cds/start'||result.unsupported||
          authEntry()||document.querySelector('a[data-cds-login-entry],[data-cds-authenticated]'))return;
        var start=new URL(result.loginPath,location.origin);
        start.searchParams.set('returnUrl',loginDestination());
        registeredLogin={page:page,href:start.href};
        checkSiteSignIn();
      });
      scheduleLoginHint(current,300);
      return;
    }
    work.status=readSiteSignInStatus(API+'/hosted-sso/panel/status','omit','enabled',current,true);
    work.status.then(function(status){
      if(current()&&status?.enabled===true&&status.panelBinding===true){
        if(work.status)scheduleLoginHint(current,300-(performance.now()-work.started));
        work.authority=loginAuthority(status);
        warmLoginConnection();
      }
    });
  }

  // Older apps strip the callback error with replaceState right after mount.
  // A rejected callback may suppress a retry, but can never grant access.
  var rejectedLoginReturn=typeof location!=='undefined'&&location.pathname==='/login'&&
    ['unbound','denied'].includes(new URL(location.href).searchParams.get('cdsSso'));
  function bindingCheckPath(entry){
    if(typeof entry!=='string'||entry==='bind'||typeof document==='undefined')return '';
    var link=document.querySelector('a[data-cds-login-entry][href]');
    if(!link&&registeredLogin&&entry===registeredLogin.href&&location.href===registeredLogin.page)return '/api/v1/auth/cds/binding/status';
    if(!link||link.href!==entry||!link.hasAttribute('data-cds-binding-check'))return '';
    var path=link.getAttribute('data-cds-binding-check');
    // Only a relative, same-origin check. Never follow redirects with a ticket.
    return path&&/^\\/[a-zA-Z0-9_-][a-zA-Z0-9_/-]*$/.test(path)?path:null;
  }
  async function checkBinding(path,ticket){
    if(!path||typeof ticket!=='string'||!/^[A-Za-z0-9_-]{43}$/.test(ticket))return 'retry';
    try{
      var response=await fetch(new URL(path,location.origin).href,{
        method:'POST',credentials:'omit',redirect:'error',cache:'no-store',priority:'high',signal:AbortSignal.timeout(7000),
        headers:{'Content-Type':'application/json'},body:JSON.stringify({ticket:ticket})
      });
      if(response.ok){
        var result=await response.json();
        if(result&&['linked','unbound','denied'].includes(result.state))return result.state;
      }
    }catch(_error){}
    return 'retry';
  }

  async function checkSiteSignIn(force){
    if(!root.isConnected)return;
    var login=onLoginPage();
    if(registeredLogin&&(force||!login||registeredLogin.page!==location.href)){
      registeredLogin=null;
      loginPageActive=false;
    }
    var entry=authEntry(login);
    if(loginDiscovery&&(!login||force&&entry||entry==='bind'||performance.now()-loginDiscovery.started>=5000))dropDiscovery();
    if(force&&loginDiscovery){
      // A background tab may become visible before the app provides its entry.
      // Keep only the connection hint. Login must discover the current policy again.
      loginDiscovery.status=null;
      loginDiscovery.live=null;
      if(clearLoginHint())render();
      warmLoginConnection();
    }
    if(login&&!loginPageActive&&!entry&&!HOSTED_CDS)prepareLogin();
    loginPageActive=login;
    if((!entry&&location.pathname!=='/login')||entry==='bind')rejectedLoginReturn=false;
    var changed=entry!==siteLoginEntry;
    if(changed&&cancelPortalProbe)cancelPortalProbe();
    if(changed&&portalNoticeShown){
      portalNoticeShown=null;
      v13Root?.querySelector('[data-result="login-retry"]')?.replaceChildren();
    }
    if(!changed){
      if(!force||!entry)return;
      // Coalesce focus/pageshow while checking. The session may have changed in another tab.
      if(siteSignInPending){siteSignInRefresh=true;return;}
    }
    siteSignInRefresh=false;
    portalLogin=null;
    siteLoginEntry=entry;
    var check=++siteSignInCheck;
    siteSignInPending=Boolean(entry);
    var work=entry&&takeDiscovery();
    var wasChecking=clearLoginHint();
    if((changed||login&&force)&&(siteSignInEnabled||siteAccountAction||wasChecking&&!work)){
      siteSignInEnabled=false;
      siteAccountAction=siteAccountLogin=accountTip='';
      render();
    }
    if(!entry)return;
    function isCurrent(){return root.isConnected&&check===siteSignInCheck&&authEntry()===entry;}
    if(login&&entry!=='bind'&&!siteSignInEnabled&&!siteAccountAction){
      if(work&&wasChecking)loginChecking=true;
      else scheduleLoginHint(isCurrent,work?300-(performance.now()-work.started):300);
    }
    var path=bindingCheckPath(entry);
    var verify=path!=='';
    var authority=login&&standardEntry(entry,path)?liveAuthority():null;
    var session,binding='',status,portal;
    var secondary=typeof entry==='object';
    if(authority){
      session=await (work?.live||readSiteSignInStatus(authority.href,'include','ready',isCurrent,true));
      if(session?.unsupported===true)authority=null;
      else if(session?.ready===true||session?.binding==='retry'){
        binding=['linked','unbound','denied'].includes(session.binding)?session.binding:'retry';
      }
    }
    if(secondary){
      status=work?await work.status:null;
      if(!status)status=await readSiteSignInStatus(API+'/hosted-sso/panel/status','omit','enabled',isCurrent);
      portal=await checkPortalLogin(entry,status,isCurrent);
    }else if(!authority){
      status=work?await work.status:null;
      if(!status?.enabled)status=await readSiteSignInStatus(API+'/hosted-sso/panel/status','omit','enabled',isCurrent);
      authority=loginAuthority(status);
      if(authority&&verify)authority.searchParams.set('bindingCheck','1');
      session=authority?await readSiteSignInStatus(authority.href,'include','ready',isCurrent):null;
      binding=verify&&session&&session.ready===true&&isCurrent()&&!siteSignInRefresh?await checkBinding(path,session.ticket):'';
    }
    if(!root.isConnected||check!==siteSignInCheck)return;
    siteSignInPending=false;
    if(authEntry()!==entry||bindingCheckPath(entry)!==path)return checkSiteSignIn(true);
    if(siteSignInRefresh)return checkSiteSignIn(true);
    var hideHint=clearLoginHint();
    if(secondary){
      portalLogin=portal;
      siteSignInEnabled=portal?.linked===true;
      siteAccountAction=portal?.action||(!status?'retry':'');
      siteAccountLogin=siteAccountAction==='portal-bind'?portal.origin+'/':'';
      render();
      return;
    }
    if(entry==='bind')previewSetup?.acceptStatus(status);
    var enabled=Boolean(session&&session.ready===true&&(verify?binding==='linked':!rejectedLoginReturn));
    if(verify)document.dispatchEvent(new CustomEvent('cds:binding-status',{detail:binding}));
    // A recovery action never enables login or account binding.
    var action=binding==='unbound'||binding==='denied'||(!verify&&rejectedLoginReturn&&session?.ready)?'':binding==='retry'?'retry':
      !authority||enabled?'':!session?'retry':session.switchAccount===true?'switch':'login';
    siteAccountLogin=authority?authority.origin+'/login?choose_account=1':'';
    if(!hideHint&&enabled===siteSignInEnabled&&action===siteAccountAction)return;
    siteAccountAction=action;
    accountTip='';
    siteSignInEnabled=enabled;
    render();
  }
  function probeProjectAccount(){document.dispatchEvent(new Event('cds:account-link-probe'));}
  function closeAccountConsent(){
    if(accountConsent){accountConsent.close();accountConsent.remove();accountConsent=null;}
  }
  // The closure is a per-click receipt, never an identity or a login grant.
  var pendingSave=null;
  var feedback=null,feedbackTimer;
  function endSave(outcome){
    clearTimeout(pendingSave.timer);
    pendingSave=null;
    if(outcome)feedback={outcome:outcome,shown:false};
  }
  function beginSave(){
    var attempt={account:projectAccount.account,cdsAccount:projectAccount.cdsAccount};
    pendingSave=attempt;
    function complete(result){
      if(pendingSave!==attempt)return;
      var saved=result?.saved;
      endSave(saved===true?'saved':saved===false?'failed':'unknown');
      if(projectAccount.state==='confirm'){
        closeAccountConsent();
        projectAccount=attempt.snapshot||{state:'hidden',account:'',notice:'',cdsAccount:'',linked:false};
        checkSiteSignIn();
      }
      render();
      // Refresh current state separately, including any old link after a failed rebind.
      queueMicrotask(function(){if(root.isConnected&&projectAccount.state==='hidden')probeProjectAccount();});
    }
    attempt.timer=setTimeout(function(){complete(null);},15000);
    return {complete:complete};
  }
  function pulseEntry(saved){
    var entry=v13Root&&v13Root.querySelector('.cds-entry');
    if(!entry||!entry.animate||matchMedia('(prefers-reduced-motion: reduce)').matches)return;
    entry.animate(saved?[
      {scale:1,boxShadow:'0 0 0 0 rgba(132,160,255,.55)'},
      {scale:1.07,offset:.32},
      {scale:1,boxShadow:'0 0 0 12px rgba(132,160,255,0)'}
    ]:[{scale:1},{scale:.94},{scale:1}],{duration:saved?540:180,easing:'ease-out'});
  }
  function showSaveResult(){
    if(!v13Root||!feedback||feedback.shown)return;
    feedback.shown=true;
    var box=v13Root.querySelector('.cds-feedback');
    var saved=feedback.outcome==='saved';
    box.dataset.result=feedback.outcome;
    if(saved)box.innerHTML='<svg aria-hidden="true" viewBox="0 0 20 20" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="m4 10 4 4 8-9"/></svg>';
    else box.replaceChildren();
    box.append(document.createTextNode(saved?'已保存，下次可一键登录':
      feedback.outcome==='failed'?'绑定未保存，请从「快捷登录」重试':'暂时无法确认保存结果，请在「快捷登录」中核对'));
    if(saved)pulseEntry(true);
    clearTimeout(feedbackTimer);
    feedbackTimer=setTimeout(function(){box.replaceChildren();feedback=null;},saved?3400:5000);
  }
  function updateAccountConsent(){
    closeAccountConsent();
    if(projectAccount.state!=='confirm'||!projectAccount.account||!projectAccount.cdsAccount)return;
    clearTimeout(feedbackTimer);
    feedback=null;
    v13Root?.querySelector('.cds-feedback')?.replaceChildren();
    accountConsent=cdsDialogs.open({
      id:'cds-account-confirmation',title:'确认账号绑定',accept:'确认绑定',busy:'正在保存…',
      description:'绑定后，可用此 CDS 账号一键登录当前项目。',
      accounts:[['项目账号',projectAccount.account],['CDS 账号',projectAccount.cdsAccount]]
    },function(answer){
      document.dispatchEvent(answer!==null
        ?new CustomEvent('cds:account-link-confirm',{detail:beginSave()})
        :new Event('cds:account-link-cancel'));
    });
  }
  function projectAccountChanged(event){
    var next=event.detail;
    if(!next||!['ready','reauth','linked','busy','confirm','hidden','ineligible'].includes(next.state))return;
    var account=typeof next.account==='string'?next.account.slice(0,120):'';
    var notice=typeof next.notice==='string'?next.notice.slice(0,160):'';
    var cdsAccount=typeof next.cdsAccount==='string'?next.cdsAccount.slice(0,120):'';
    var linked=next.state==='linked'||next.linked===true;
    if(pendingSave){
      var same=account===pendingSave.account&&(!cdsAccount||cdsAccount===pendingSave.cdsAccount);
      if(next.state==='busy'&&(!account||same))return;
      if(next.state==='confirm'&&same&&cdsAccount)return;
      // A probe can finish during a write. Keep the disabled dialog until the
      // receipt arrives, even if that probe is followed by another confirm.
      if(same&&(next.state==='ready'||next.state==='linked')){
        pendingSave.snapshot={state:next.state,account:account,notice:notice,cdsAccount:cdsAccount,linked:linked};
        return;
      }
      endSave();
    }
    if(projectAccount.linked===linked&&projectAccount.state===next.state&&projectAccount.account===account&&projectAccount.notice===notice&&projectAccount.cdsAccount===cdsAccount)return;
    accountTip='';
    projectAccount={state:next.state,account:account,notice:notice,cdsAccount:cdsAccount,linked:linked};
    updateAccountConsent();
    checkSiteSignIn();
    render();
  }

  function recheckSiteSignIn(){checkSiteSignIn(true);probeProjectAccount();}
  function restoreSiteSignIn(event){
    // Initial pageshow follows the boot check. A bfcache restore needs fresh identity.
    if(event.persisted||!onLoginPage())recheckSiteSignIn();
  }

  function resumePreview(){
    if(document.visibilityState!=='visible')return;
    recheckSiteSignIn();
    if(v13VisibleDelivery&&branchConnectionState!=='forbidden')queueBranchInfoRefresh(0);
  }

  function siteActionLabel(){
    var binding=siteLoginEntry==='bind';
    if(binding&&projectAccount.state==='ineligible')return '需使用个人项目账号';
    if(siteAccountAction==='retry')return '重新检查 CDS 登录';
    if(siteAccountAction==='portal-bind')return '去 MAP 绑定';
    if(siteAccountAction==='switch')return binding?'切换个人账号绑定':'切换个人账号';
    if(siteAccountAction==='login')return binding?'登录 CDS 后绑定':'登录 CDS';
    if(siteLoginEntry!=='bind')return '一键登录';
    if(projectAccount.state==='busy')return '正在绑定…';
    if(projectAccount.linked)return projectAccount.state==='reauth'?'验证后重新绑定':'重新绑定';
    if(projectAccount.state==='reauth')return '验证身份后绑定';
    return '绑定当前账号';
  }

  function canChooseProjectAccount(){
    if(!siteSignInEnabled||!loginEntry())return false;
    return Boolean(document.querySelector('a[data-cds-login-entry][data-cds-project-account-selector][href]'));
  }

  function openPersonalLogin(){
    if(siteAccountLogin)window.open(siteAccountLogin,'_blank','noopener,noreferrer');
  }

  function dismissOffer(){
    clearTimeout(offerTimer);
    accountTip='';
    if(v13Root)v13Root.querySelector('.cds-account-tip').hidden=true;
  }

  // Remember just the invitation, never a grant. The server remains authoritative for every action.
  async function offerBinding(tip,account){
    var scope=JSON.stringify([consoleOrigin,projectId,account]);
    if(offeredAccounts.has(scope))return;
    offeredAccounts.add(scope);
    var key;
    try{
      var hash=await crypto.subtle.digest('SHA-256',new TextEncoder().encode(scope));
      key='cds:binding-offered:'+Array.from(new Uint8Array(hash),function(b){return b.toString(16).padStart(2,'0');}).join('');
    }catch(_unavailable){return;}
    if(!tip.isConnected||!canOfferBinding()||projectAccount.account!==account){
      offeredAccounts.delete(scope);
      return;
    }
    try{
      if(localStorage.getItem(key))return;
      localStorage.setItem(key,'1');
    }catch(_unavailable){return;} // No durable marker: keep manual binding in the panel instead of nagging.
    accountTip='offer';
    tip.querySelector('p').textContent='将项目账号「'+account+'」绑定到当前 CDS 账号？';
    tip.hidden=false;
    function expire(){
      if(tip.matches(':focus-within, :hover'))offerTimer=setTimeout(expire,2000);
      else dismissOffer();
    }
    offerTimer=setTimeout(expire,12000);
  }

  function canOfferBinding(){
    return siteSignInEnabled&&siteLoginEntry==='bind'&&projectAccount.state==='ready'&&
      !projectAccount.linked&&!projectAccount.notice&&projectAccount.account&&!v13Root.classList.contains('open');
  }

  function accountSummary(){
    var status=projectAccount.notice||(projectAccount.linked?'已绑定':'');
    return [projectAccount.account,status].filter(Boolean).join(' · ');
  }

  function syncAccountPanel(){
    var section=v13Root.querySelector('.cds-account');
    var bind=siteLoginEntry==='bind'&&(siteSignInEnabled||siteAccountAction)&&projectAccount.state!=='confirm';
    var blocked=projectAccount.state==='ineligible';
    var choose=canChooseProjectAccount();
    syncLoginAction();
    var canRequest=siteAccountAction==='switch'&&!blocked;
    section.hidden=!bind&&!choose&&!canRequest;
    section.querySelector('[data-project-access]').hidden=!canRequest;
    if(section.hidden)section.open=false;
    var info=section.querySelector('p');
    info.textContent=canRequest?'请使用 CDS 个人账号。已有个人账号但缺少项目权限，可到 CDS 申请访问。':
      !bind?'':blocked?'此项目账号不支持绑定。请退出项目，使用个人账号登录。没有个人账号，请联系项目管理员开通。':
      accountSummary();
    info.hidden=!info.textContent;
    var button=section.querySelector('[data-cds-project-account="bind"]');
    button.hidden=!bind||blocked;
    button.disabled=projectAccount.state==='busy';
    button.textContent=siteActionLabel();
    section.querySelector('[data-switch]').hidden=!(bind&&siteSignInEnabled&&projectAccount.linked);
    section.querySelector('[data-cds-project-account="choose"]').hidden=!choose;
    var eligible=canOfferBinding();
    if(!eligible||!accountTip)dismissOffer();
    if(eligible)offerBinding(v13Root.querySelector('.cds-account-tip'),projectAccount.account);
  }

  // Assignment and native POST both return before the first redirect.
  // V13 must keep the same pending promise across badge updates.
  function syncLoginNavigation(){
    if(!loginNavigation)return;
    if(!root.isConnected||!siteSignInEnabled||authEntry()!==loginNavigation.entry){
      loginNavigation.finish();
      return;
    }
    setLoginProgress(Math.floor((performance.now()-loginNavigation.started)/1000));
  }

  function setLoginProgress(seconds){
    var busy=seconds!==null;
    var host=v13Root||widgetContent;
    var button=host.querySelector('.cds-login,.cds-login-button');
    if(button){
      button.disabled=busy;
      if(busy){
        button.setAttribute('aria-busy','true');
        button.setAttribute('aria-label',seconds<2?'正在登录':'正在登录，已等待 '+seconds+' 秒');
        button.lastChild.nodeValue=seconds<2?'正在登录':'登录中 '+seconds+'s';
      }else{
        button.removeAttribute('aria-busy');
        button.removeAttribute('aria-label');
        button.lastChild.nodeValue=v13Root?'一键登录':siteActionLabel();
      }
    }
    var choose=host.querySelector('[data-cds-project-account="choose"],[data-action="site-switch-account"]');
    if(choose)choose.disabled=busy;
  }

  function navigateToLogin(entry,start){
    return new Promise(function(resolve){
      var tick,timeout;
      function finish(retry){
        clearInterval(tick);
        clearTimeout(timeout);
        window.removeEventListener('pagehide',leave);
        loginNavigation=null;
        setLoginProgress(null);
        if(retry&&v13Root){
          var box=v13Root.querySelector('.cds-feedback');
          clearTimeout(feedbackTimer);
          box.dataset.result='login-retry';
          box.textContent='页面尚未跳转，请重试一键登录';
          feedbackTimer=setTimeout(function(){box.replaceChildren();},5000);
        }
        resolve();
      }
      function leave(){finish(false);}
      loginNavigation={entry:entry,started:performance.now(),finish:finish};
      var previous=v13Root&&v13Root.querySelector('[data-result="login-retry"]');
      if(previous)previous.replaceChildren();
      setLoginProgress(0);
      window.addEventListener('pagehide',leave);
      tick=setInterval(syncLoginNavigation,1000);
      // A stopped or blocked document navigation may never fire pagehide.
      // Restore the control without automatically resubmitting the login.
      timeout=setTimeout(function(){finish(true);},15000);
      try{start();}catch(_error){finish(true);}
    });
  }

  function signInToPreview(choose){
    if(loginNavigation||branchConnectionState==='forbidden'||branchConnectionState==='unavailable'||branchStreamInterrupted)return;
    var entry=authEntry();
    if(!entry||entry!==siteLoginEntry)return;
    if(entry==='bind'&&projectAccount.state==='ineligible')return;
    if(siteAccountAction==='retry'){recheckSiteSignIn();return;}
    if(typeof entry==='object'){
      if(portalLogin?.form!==entry||!matchesPortalForm(entry,portalLogin.origin)){recheckSiteSignIn();return;}
      if(siteAccountAction){openPersonalLogin();return;}
      if(siteSignInEnabled&&portalLogin.linked)return navigateToLogin(entry,function(){entry.requestSubmit();});
      return;
    }
    if(siteAccountAction){openPersonalLogin();return;}
    if(!siteSignInEnabled)return;
    if(entry==='bind'){
      if(projectAccount.state==='busy'||projectAccount.state==='confirm')return;
      dismissOffer();
      pulseEntry(false);
      document.dispatchEvent(new Event('cds:account-link-start'));
      return;
    }
    var login=new URL(entry);
    login.searchParams.set('useCurrentAccount','true');
    if(choose===true)login.searchParams.set('chooseProjectAccount','true');
    return navigateToLogin(entry,function(){location.assign(login.href);});
  }
  var dragState=null;
  var widgetWasDragged=false;
  var avoidanceFrame=null;

  function visibleObstacle(el){
    if(root.contains(el)||el.closest('#cds-handshake-request,#cds-nav-request'))return null;
    var r=el.getBoundingClientRect();
    var rect={left:Math.max(0,r.left),top:Math.max(0,r.top),right:Math.min(window.innerWidth,r.right),bottom:Math.min(window.innerHeight,r.bottom)};
    for(var node=el;node;node=node.parentElement){
      var style=window.getComputedStyle(node);
      if(style.display==='none'||style.visibility==='hidden'||style.contentVisibility==='hidden'||Number(style.opacity)===0)return null;
      if(node!==el){
        var clip=node.getBoundingClientRect();
        if(/auto|scroll|hidden|clip/.test(style.overflowX)){rect.left=Math.max(rect.left,clip.left);rect.right=Math.min(rect.right,clip.right);}
        if(/auto|scroll|hidden|clip/.test(style.overflowY)){rect.top=Math.max(rect.top,clip.top);rect.bottom=Math.min(rect.bottom,clip.bottom);}
      }
    }
    return rect.right>rect.left&&rect.bottom>rect.top?rect:null;
  }

  function avoidSemanticOverlays(){
    if(!root.isConnected)return;
    if(v13Layout){v13Layout.fit();return;}
    if(!isMobileViewport()||expanded){root.removeAttribute('data-cds-placement');return;}
    if(dragState)return;
    var obstacles=[],seen=[];
    function add(el){
      if(seen.indexOf(el)!==-1)return;
      seen.push(el);
      var rect=visibleObstacle(el);
      if(rect)obstacles.push(rect);
    }
    document.querySelectorAll('[role="status"],[role="alert"],[aria-live="polite"],[aria-live="assertive"]').forEach(function(el){
      if(!visibleObstacle(el))return;
      for(var node=el;node;node=node.parentElement){
        var position=window.getComputedStyle(node).position;
        if(position==='fixed'||position==='sticky'){
          var appFrame=node===document.body||node===document.documentElement||node.matches('main,[role="main"],[role="application"]');
          // 应用布局外壳提供定位上下文，语义节点自身才是本次浮层；普通浮层包装仍整体保留。
          add(node!==el&&appFrame?el:node);break;
        }
      }
    });
    // 固定页头和标题同样是业务内容。只认语义元素，不扫描任意文本节点，避免把整页都判成障碍。
    document.querySelectorAll('button,a[href],input:not([type="hidden"]),textarea,select,[role="button"],[role="tab"],h1,h2,h3,[role="heading"],header,[role="banner"]').forEach(add);
    var view=window.visualViewport,style=window.getComputedStyle(root),r=root.getBoundingClientRect();
    function inset(side){return Math.max(0,parseFloat(style.getPropertyValue('--cds-safe-'+side))||0)+12;}
    var left=(view?view.offsetLeft:0)+inset('left'),top=(view?view.offsetTop:0)+inset('top');
    var right=(view?view.offsetLeft+view.width:window.innerWidth)-inset('right');
    var bottom=(view?view.offsetTop+view.height:window.innerHeight)-inset('bottom');
    var maxX=right-r.width,maxY=bottom-r.height,midX=(left+maxX)/2,midY=(top+maxY)/2;
    // 有限候选：先保留原位与四角，再按44px触控步长扫描两侧安全轨，最后才尝试上下中点。
    // 手机页头标题通常位于顶部正中，不能因为它不是 h1 就优先把徽标塞到标题上。
    var candidates=[[r.left,r.top],[left,r.top],[maxX,r.top],[left,top],[maxX,top],[left,maxY],[maxX,maxY],[left,midY],[maxX,midY]];
    for(var railY=top;railY<=maxY;railY+=44){candidates.push([left,railY],[maxX,railY]);}
    candidates.push([midX,top],[midX,maxY]);
    var previous={x:pos.x,y:pos.y,left:root.style.left,bottom:root.style.bottom};
    root.setAttribute('data-cds-placement','blocked');
    for(var i=0;i<candidates.length;i++){
      var x=candidates[i][0],y=candidates[i][1];
      if(x<left||y<top||x>maxX||y>maxY)continue;
      var hit=obstacles.some(function(o){return x<o.right+8&&x+r.width>o.left-8&&y<o.bottom+8&&y+r.height>o.top-8;});
      if(hit)continue;
      pos.x=x;pos.y=window.innerHeight-y-r.height;
      root.style.left=pos.x+'px';root.style.bottom=pos.y+'px';
      // fixed 元素落位后仍可能受页面 CSS 影响；只按真实边界承认安全，不以预估尺寸宣称成功。
      var placed=root.getBoundingClientRect();
      if(placed.left<left||placed.top<top||placed.right>right||placed.bottom>bottom)continue;
      if(obstacles.some(function(o){return placed.left<o.right+8&&placed.right>o.left-8&&placed.top<o.bottom+8&&placed.bottom>o.top-8;}))continue;
      root.setAttribute('data-cds-placement','clear');
      return;
    }
    pos.x=previous.x;pos.y=previous.y;
    root.style.left=previous.left;root.style.bottom=previous.bottom;
  }

${previewSetupScript}

  function scheduleWidgetAvoidance(){
    if(avoidanceFrame||!root.isConnected)return;
    avoidanceFrame=requestAnimationFrame(function(){avoidanceFrame=null;avoidSemanticOverlays();});
  }
  var avoidanceObserver=new MutationObserver(function(records){
    if(records.some(function(record){return !root.contains(record.target);})){
      scheduleWidgetAvoidance();
      checkSiteSignIn();
      previewSetup?.schedule();
    }
  });
  avoidanceObserver.observe(document.body,{subtree:true,childList:true,characterData:true,attributes:true,attributeFilter:['style','class','hidden','role','aria-label','aria-live','aria-haspopup','href','data-cds-login-entry','data-cds-portal-login','data-cds-authenticated']});
  document.addEventListener('scroll',scheduleWidgetAvoidance,true);
  document.addEventListener('cds:account-link-client-ready',probeProjectAccount);
  document.addEventListener('cds:account-link-state',projectAccountChanged);
  probeProjectAccount();
  window.addEventListener('focus',recheckSiteSignIn);
  window.addEventListener('pageshow',restoreSiteSignIn);
  document.addEventListener('visibilitychange',resumePreview);
  checkSiteSignIn();
  if(window.visualViewport){
    var refreshVisualViewport=function(){if(expanded)setWidgetPosition(pos.x,pos.y);else scheduleWidgetAvoidance();};
    window.visualViewport.addEventListener('resize',refreshVisualViewport);
    window.visualViewport.addEventListener('scroll',refreshVisualViewport);
  }

  function setWidgetPosition(x,y){
    var compactMobile=window.innerWidth<=640&&!expanded;
    var panel=root.querySelector('.cds-panel');
    if(isMobileViewport()&&expanded&&panel){
      var viewport=window.visualViewport,rootStyle=window.getComputedStyle(root);
      var safeHeight=(viewport?viewport.height:window.innerHeight)-24
        -Math.max(0,parseFloat(rootStyle.getPropertyValue('--cds-safe-top'))||0)
        -Math.max(0,parseFloat(rootStyle.getPropertyValue('--cds-safe-bottom'))||0);
      var otherHeight=Math.max(0,root.offsetHeight-panel.offsetHeight);
      panel.style.maxHeight=Math.max(0,safeHeight-otherHeight)+'px';
    }
    var widgetWidth=Math.max(compactMobile?44:180,root.offsetWidth||0);
    var widgetHeight=Math.max(compactMobile?44:50,Math.ceil(root.getBoundingClientRect().height));
    var maxX=Math.max(0,window.innerWidth-widgetWidth);
    var maxY=Math.max(0,window.innerHeight-widgetHeight);
    var minY=0;
    if(isMobileViewport()&&expanded){
      var view=window.visualViewport,style=window.getComputedStyle(root);
      var top=(view?view.offsetTop:0)+Math.max(0,parseFloat(style.getPropertyValue('--cds-safe-top'))||0)+12;
      var bottom=(view?view.offsetTop+view.height:window.innerHeight)-Math.max(0,parseFloat(style.getPropertyValue('--cds-safe-bottom'))||0)-12;
      minY=Math.max(0,window.innerHeight-bottom);
      maxY=Math.max(minY,window.innerHeight-top-widgetHeight);
    }
    pos.x=Math.max(0,Math.min(maxX,x));
    pos.y=Math.max(minY,Math.min(maxY,y));
    root.style.left=pos.x+'px';
    root.style.bottom=pos.y+'px';
    scheduleWidgetAvoidance();
  }

  function onMouseDown(e){
    if(e.target.closest('button'))return;
    widgetWasDragged=true;
    dragState={mx:e.clientX,my:e.clientY,px:pos.x,py:pos.y};
    e.preventDefault();
  }
  document.addEventListener('mousemove',function(e){
    if(!dragState)return;
    if(expanded)panelOrigin=null;
    setWidgetPosition(
      dragState.px+(e.clientX-dragState.mx),
      dragState.py-(e.clientY-dragState.my));
  });
  document.addEventListener('mouseup',function(){dragState=null;scheduleWidgetAvoidance();});
  window.addEventListener('resize',function(){
    if(panelOrigin&&!widgetWasDragged)panelOrigin={x:defaultWidgetLeft(),y:defaultWidgetBottom()};
    if(isMobileViewport()&&!compact&&!compactTimer)scheduleMobileCompact(4000);
    if(widgetWasDragged){
      setWidgetPosition(pos.x,pos.y);
      return;
    }
    setWidgetPosition(defaultWidgetLeft(),defaultWidgetBottom());
  });

  function renderCollapsed(){
    var restoreFocus=widgetContent.contains(document.activeElement);
    var animate=(!syncState.visible||getPreviewDelivery(liveDeliverySnapshot||deliveryFacts,commitSha,branchStatus))&&typeof widgetContent.animate==='function'
      &&!window.matchMedia('(prefers-reduced-motion: reduce)').matches;
    var before=animate&&widgetContent.getBoundingClientRect();
    var ghost=before&&before.width>0?widgetContent.cloneNode(true):null;
    render();
    var ring=widgetContent.querySelector('.cds-ring-button');
    if(restoreFocus)(ring||widgetContent.querySelector('[data-action="toggle"]'))?.focus({preventScroll:true});
    if(!ghost||!ring)return;

    // Keep the outgoing panel inert and out of layout while it contracts into the real ring.
    ghost.className='cds-collapse-ghost';
    ghost.inert=true;
    ghost.setAttribute('aria-hidden','true');
    ghost.querySelectorAll('[id]').forEach(function(el){el.removeAttribute('id');});
    Object.assign(ghost.style,{left:before.left+'px',top:before.top+'px',width:before.width+'px',height:before.height+'px'});
    root.appendChild(ghost);
    var outline=ring.firstElementChild;
    var after=outline.getBoundingClientRect();
    var intoRing='translate('+(after.left-before.left)+'px,'+(after.bottom-before.bottom)+'px) scale('+(after.width/before.width)+','+(after.height/before.height)+')';
    var shrink=ghost.animate([
      {transform:'none',opacity:1},
      {transform:intoRing,opacity:0}
    ],{duration:260,easing:'cubic-bezier(.3,.72,.32,1)'});
    shrink.onfinish=function(){ghost.remove();};
    outline.animate([{transform:'scale(.76)',opacity:0},{transform:'scale(1)',opacity:1}],
      {duration:205,delay:55,fill:'backwards',easing:'cubic-bezier(.2,.75,.3,1)'});
  }

  function escapeWidgetHtml(value){
    return String(value).replace(/[&<>"']/g,function(char){return {'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[char];});
  }

  async function copyWidgetText(value){
    if(navigator.clipboard&&navigator.clipboard.writeText){
      await navigator.clipboard.writeText(value);
      return;
    }
    var previous=document.activeElement;
    var input=document.createElement('textarea');
    input.value=value;
    input.style.cssText='position:fixed;left:-9999px';
    document.body.appendChild(input);
    input.select();
    try{
      if(!document.execCommand('copy'))throw new Error('clipboard unavailable');
    }finally{
      input.remove();
      if(previous&&previous.isConnected)previous.focus({preventScroll:true});
    }
  }

  function renderShortcuts(){
    if(!consoleOrigin||!projectId)return '';
    var base;
    try{base=new URL(consoleOrigin);}catch(_error){return '';}
    if(base.protocol!=='https:'||base.username||base.password)return '';
    var monitor=new URL('/status/'+encodeURIComponent(projectId),base);
    var reports=new URL('/reports',base);
    reports.searchParams.set('project',projectId);
    [monitor,reports].forEach(function(url){
      if(BRANCH_ID)url.searchParams.set('branchId',BRANCH_ID);
      var branch=deliveryFacts.branch||BRANCH_NAME;
      if(branch)url.searchParams.set('branch',branch);
    });
    var pulse='<svg aria-hidden="true" class="cds-icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round"><path d="M2 12h5l3-7 4 14 3-7h5"/></svg>';
    var report='<svg aria-hidden="true" class="cds-icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round"><path d="M6 3h9l4 4v14H6zM14 3v5h5M9 15l2 2 4-5"/></svg>';
    return '<nav class="cds-shortcuts" aria-label="项目快捷入口">'+shortcut(monitor,pulse,'监控')+shortcut(reports,report,'验收报告')+'</nav>';
    function shortcut(url,icon,label){
      return '<a class="cds-shortcut" href="'+escapeWidgetHtml(url.href)+'" target="_blank" rel="noopener noreferrer">'+icon+'<span>'+label+'</span>'+ICON_OPEN_ENTRY+'</a>';
    }
  }

  function renderPreviewEntries(){
    var rows='';
    previewEntries.forEach(function(entry){
      if(!entry||typeof entry.url!=='string')return;
      var url;
      try{url=new URL(entry.url);}catch(_error){return;}
      if((url.protocol!=='http:'&&url.protocol!=='https:')||url.username||url.password)return;
      var name=escapeWidgetHtml(entry.name||url.hostname);
      var href=escapeWidgetHtml(url.href);
      var destination=escapeWidgetHtml(url.host+(url.pathname==='/'?'':url.pathname));
      rows+='<div class="cds-entry"><a class="cds-entry-link" href="'+href+'" target="_blank" rel="noopener noreferrer">'+ICON_OPEN_ENTRY+'<span><strong>'+name+'</strong><small>'+destination+'</small></span></a><button type="button" class="cds-copy-btn" data-action="copy-preview" data-copy="'+href+'" aria-label="复制 '+name+' 的地址">'+ICON_COPY+'复制</button></div>';
    });
    return '<details class="cds-panel-fold" data-panel-fold="preview"'+(panelFolds.preview?' open':'')+'><summary>预览入口</summary><div class="cds-tool-list">'+(rows||'<span class="cds-entry-empty">暂无已发布入口</span>')+'</div></details>';
  }

  function getPreviewDelivery(facts,runningSha,runtimeStatus){
    var runTarget=facts.previewDeployment?.commitSha;
    var target=runTarget&&runTarget===facts.githubCommitSha?runTarget:facts.targetCommitSha||facts.ciTargetSha||facts.githubCommitSha;
    var runtime=facts.previewRuntime;
    // A stopped runtime cannot be inferred from a missing commit, and a
    // successful build is never proof that a service is still available.
    var run=facts.previewDeployment;
    if(!runtime&&runtimeStatus==='stopping')runtime='stopping';
    if(!runtime&&runtimeStatus==='idle'&&facts.lastStopSource)runtime='stopped';
    if(!runtime&&runtimeStatus==='error'&&run?.status==='running')runtime='down';
    var active=run&&run.commitSha===target&&['pending','queued','preparing','building','starting','verifying'].includes(run.status);
    var runtimeLabels={
      paused:['项目已暂停','项目恢复后再启动预览。'],
      stopped:['服务已停止','需要使用时，请在 CDS 分支页启动预览。'],
      stopping:['正在停止','等待服务停止，不会自动重新部署。'],
      sleeping:['已休眠','再次访问时由 CDS 核实能否唤醒。'],
      missing:['未找到服务','原容器不在当前主机，请在分支页核对运行记录。'],
      unknown:['运行状态待确认','暂时无法核实服务，正在自动复查。'],
      recovering:['正在恢复','正在核对原服务和就绪状态，无需重复部署。'],
      failed:['自动恢复未成功','自动重试已停止，请查看服务日志。'],
      partial:['部分服务异常','请展开服务日志查看异常服务。'],
      down:['运行异常','服务未正常运行，正在核对停止原因。']
    };
    var critical=['paused','stopping','sleeping','recovering','failed','unknown'].includes(runtime)
      ||(runtime==='stopped'&&(runtimeStatus==='idle'||runtimeStatus==='stopped'));
    if(Object.prototype.hasOwnProperty.call(runtimeLabels,runtime)&&(critical||
        (!active&&run?.status!=='failed'&&run?.status!=='cancelled'&&runtimeStatus!=='building'&&runtimeStatus!=='starting'))){
      var words=runtimeLabels[runtime];
      return {phase:'runtime_'+runtime,label:words[0],chip:words[0],tone:'failed',target:target||runningSha||'待确认',message:words[1]};
    }
    if(!target)return null;
    var ci=facts.ciTargetSha===target?facts.ciImageStatus:'';
    var diagnosis=facts.ciDiagnosis&&facts.ciDiagnosis.targetSha===target?facts.ciDiagnosis:null;
    var deployment=facts.previewDeployment&&facts.previewDeployment.commitSha===target?facts.previewDeployment.status:'';
    var dispatch=facts.lastDeployDispatchCommitSha===target?facts.lastDeployDispatchStatus:'';
    var ciReceipt=facts.ciRunTiming?.targetSha===target?facts.ciRunTiming.receivedAt:'';
    var deploymentStartedAfterCiFailure=deployment&&Date.parse(facts.previewDeployment.phases?.[0]?.at)>=Date.parse(ciReceipt||diagnosis?.checkedAt);
    var ciLink=ci?(facts.ciWorkflowRunUrl||(diagnosis&&diagnosis.actionUrl))||'':'';
    function stage(phase,label,chip,tone,message){return {phase:phase,label:label,chip:chip,tone:tone,target:target,message:message||'',ciLink:ciLink};}

    if(runtimeStatus==='restarting')return stage('restarting','正在重启预览','正在重启','active');
    if(ci==='failed'&&!deploymentStartedAfterCiFailure){
      var failureLabel=diagnosis&&diagnosis.title;
      if(!failureLabel){
        if(facts.ciWorkflowConclusion==='cancelled')failureLabel='CI 构建已取消';
        else if(facts.ciWorkflowConclusion==='timed_out')failureLabel='CI 构建超时';
        else if(facts.ciWorkflowConclusion==='timed_out_no_run'||facts.ciWorkflowConclusion==='status_unknown')failureLabel='未确认 CI 构建结果';
        else if(!facts.ciWorkflowConclusion)failureLabel='CI 镜像未就绪';
        else failureLabel='CI 构建失败';
      }
      return stage('build_failed',failureLabel,failureLabel,'failed',diagnosis?.message||facts.ciImageError||'');
    }
    if(ci==='waiting'){
      if(diagnosis?.code==='building')return stage('building','CI 正在构建','CI 构建中','active');
      if(diagnosis?.code==='queued')return stage('ci_wait','CI 等待执行','CI 排队中','active');
      if(diagnosis?.code==='result_unsynced')return stage('building',diagnosis.title,'等待构建产物','active',diagnosis.message);
      return stage('ci_wait','已推送，等待 CI','等待 CI','active');
    }
    if(deployment==='failed'||(!deployment&&(dispatch==='failed'||dispatch==='interrupted'))){
      var failure=deployment?facts.lastDeploymentCiFailure:null;
      var ownership=deployment?facts.previewDeployment.failure:null;
      if(failure?.actionUrl)ciLink=failure.actionUrl;
      var result=stage(failure?'build_failed':'deploy_failed',failure?.title||'部署失败',failure?'CI 失败':'部署失败','failed',failure?.message||'可展开服务日志查看原因。');
      if(ownership?.owner==='code'){
        result.phase=ownership.code.startsWith('build.compile.')?'compile_failed':'code_failed';
        result.label=result.phase==='compile_failed'?'开发代码编译失败':'开发代码执行失败';
        result.message=ownership.suggestedAction||result.message;
      }else if(ownership?.owner==='cds'||dispatch==='interrupted'){
        result.phase=ownership?.code?.startsWith('cds.run.interrupted')||dispatch==='interrupted'?'cds_interrupted':'cds_failed';
        result.label=result.phase==='cds_interrupted'?'CDS 中断了部署':'CDS 部署失败';
        result.message=ownership?.suggestedAction||result.message;
        result.retry=Boolean(ownership?.retryable||dispatch==='interrupted');
      }
      return result;
    }
    if(deployment==='cancelled')return stage('deploy_cancelled','部署已取消','部署已取消','failed');
    if(deployment==='pending'||deployment==='queued')return stage('await_deploy','部署排队中','部署排队中','active');
    if(deployment==='building'&&!ci)return stage('local_building','CDS 本地构建中','本地构建中','active');
    if(deployment==='preparing'||deployment==='building'||deployment==='starting'||deployment==='verifying'
      ||(dispatch&&['building','starting','restarting'].includes(runtimeStatus)))return stage('deploying','正在部署','正在部署','active');
    if(runtimeStatus==='running'&&runningSha===target)return stage('deployed','部署完成','部署完成','done');
    var serving=facts.previewDeployment
      ?(deployment==='running'&&facts.previewDeployment.servingVersionVerified===true?facts.previewDeployment:null)
      :facts.verifiedServingManifest;
    if(serving&&serving.commitSha===target&&runtimeStatus==='running'&&(!runningSha||serving.verifiedImageSha===runningSha)){
      var verified=stage('deployed','部署完成','部署完成','done','服务镜像与本次部署清单一致，未改动的服务沿用已有镜像。');
      verified.servingVersion=target;
      return verified;
    }
    if(deployment==='running'&&runtimeStatus==='error')return stage('deploy_failed','预览运行异常','运行异常','failed','可展开服务日志查看原因。');
    if(deployment==='running')return stage('confirming','部署完成，运行版本待确认','版本待确认','active');
    if(ci==='ready')return stage('await_deploy','CI 构建完成，等待部署','等待部署','active');
    return stage('pushed','已推送','已推送','active');
  }

  function showV13Delivery(candidate){
    var now=performance.now();
    var changed=v13VisibleDelivery?.phase!==candidate.phase;
    var remaining=3000-(now-v13StageShownAt);
    // A stop, cancellation or failure must interrupt a held, less urgent stage.
    var urgent=candidate.tone==='failed'||candidate.phase.startsWith('runtime_')||candidate.phase==='deploy_cancelled';
    if(v13VisibleDelivery&&changed&&remaining>0&&!urgent){
      // 只在截止时重新读取最新的 CDS 状态。中间回执不排队补播。
      if(!v13StageTimer)v13StageTimer=setTimeout(function(){v13StageTimer=null;render();},Math.ceil(remaining)+16);
      return v13VisibleDelivery;
    }
    clearTimeout(v13StageTimer);
    v13StageTimer=null;
    v13VisibleDelivery=candidate;
    return candidate;
  }

  function readV13Log(runId,profileId){
    var sequence=++v13LogSequence;
    v13Log=runId?'正在读取部署记录…':'正在读取容器日志…';
    var request=runId?fetch(API+'/deployment-runs/'+encodeURIComponent(runId)):fetch(API+'/branches/'+encodeURIComponent(BRANCH_ID)+'/container-logs',{
      method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(profileId?{profileId:profileId}:{})
    });
    request.then(function(response){
      if(!response.ok)throw new Error('log unavailable');
      return response.json();
    }).then(function(data){
      if(sequence!==v13LogSequence)return;
      var events=data.run?.branchId===BRANCH_ID&&data.run?.id===runId?data.run.events:null;
      v13Log=Array.isArray(events)?events.slice(-60).map(function(event){return new Date(event.at).toLocaleTimeString()+' '+event.message;}).join('\\n')
        :typeof data.logs==='string'?data.logs:'';
    }).catch(function(){if(sequence===v13LogSequence)v13Log='无法读取日志，重新展开可重试。';})
      .finally(function(){if(sequence===v13LogSequence)render();});
  }

  function syncV13Log(visible,facts){
    var select=v13Root.querySelector('.cds-log-source');
    var details=select.closest('details');
    if(!details.open)return;
    var serviceIds=Object.keys(facts.services||{});
    if(!serviceIds.length)serviceIds=profiles.map(function(profile){return profile.id;});
    var sources=serviceIds.map(function(id){
      var name=profiles.find(function(profile){return profile.id===id;})?.name||id;
      return ['service:'+id,'容器日志 · '+name];
    });
    if(!sources.length)sources.push(['service:','容器日志']);
    if(visible.runId)sources.push(['run','部署记录']);
    var source=select.dataset.selected;
    if(!sources.some(function(option){return option[0]===source;})){
      source=visible.runId&&visible.phase!=='deployed'?'run':sources[0][0];
    }
    var optionsKey=JSON.stringify(sources);
    if(select.dataset.options!==optionsKey){
      select.replaceChildren(...sources.map(function(option){return new Option(option[1],option[0]);}));
      select.dataset.options=optionsKey;
    }
    select.value=source;
    select.hidden=sources.length===1;
    var key=source==='run'?'run:'+visible.runId:source+':'+visible.running;
    if(key===v13LogKey)return;
    v13LogKey=key;
    readV13Log(source==='run'?visible.runId:'',source==='run'?'':source.slice(8));
  }

  function fitV13Panel(root){
    var panel=root.querySelector('.cds-panel');
    var viewport=window.visualViewport;
    var dx=0,dy=0;
    function avoidAccountControls(bounds,top,bottom){
      // Keep the saved anchor intact when avoiding sign-in and account menus.
      var left=(viewport?.offsetLeft||0)+8,right=left+(viewport?.width||window.innerWidth)-16;
      var x=bounds.left-dx,y=bounds.top-dy,w=bounds.width,h=bounds.height;
      var tip=root.querySelector(':is(.cds-account-tip,.cds-setup-tip):not([hidden])');
      if(tip&&!tip.hidden&&tip.offsetWidth){
        var rect=tip.getBoundingClientRect();
        x=Math.min(x,rect.left-dx);y=Math.min(y,rect.top-dy);
        w=Math.max(bounds.right,rect.right)-dx-x;h=Math.max(bounds.bottom,rect.bottom)-dy-y;
      }
      var nx=Math.max(left,Math.min(x,right-w));
      var ny=Math.max(top+8,Math.min(y,bottom-h-8));
      if(accountTip&&root.classList.contains('open'))dismissOffer();
      // The app's menu remains usable even while the binding probe has no result.
      var selector='[role="menu"],[aria-haspopup="menu"]';
      if(siteLoginEntry)selector+=',button[type="submit"],input[type="submit"]';
      var controls=document.querySelectorAll(selector);
      if(controls.length){
        var obstacles=Array.from(controls).map(visibleObstacle).filter(Boolean);
        var positions=[[nx,ny]];
        // Prefer a small horizontal adjustment beside the user's menu trigger.
        obstacles.forEach(function(r){
          if(nx+w<=r.left||nx>=r.right||ny+h<=r.top||ny>=r.bottom)return;
          if(r.right+12+w<=right)positions.push([r.right+12,ny]);
          if(r.left-12-w>=left)positions.push([r.left-12-w,ny]);
        });
        positions.push([left,bottom-h-8],[right-w,bottom-h-8],[left,top+8],[right-w,top+8]);
        var pos=positions.find(function(point){
          return obstacles.every(function(r){
            return point[0]+w+6<=r.left||point[0]>=r.right+6||point[1]+h+6<=r.top||point[1]>=r.bottom+6;
          });
        });
        if(pos){nx=pos[0];ny=pos[1];}
      }
      var nextX=Math.round(nx-x),nextY=Math.round(ny-y);
      if(nextX===dx&&nextY===dy)return bounds;
      dx=nextX;dy=nextY;
      root.style.translate=dx||dy?dx+'px '+dy+'px':'';
      return root.getBoundingClientRect();
    }
    function fit(){
      var bounds=root.getBoundingClientRect();
      var previous=parseFloat(root.style.marginBottom)||0;
      var clearance=0;
      if(isMobileViewport()&&root.dataset.v!=='top'){
        var naturalBottom=bounds.bottom+previous;
        // Respect the host's fixed bottom navigation without changing the V13 template or its saved drag position.
        document.querySelectorAll('nav,[role="navigation"]').forEach(function(nav){
          if(getComputedStyle(nav).position!=='fixed')return;
          var rect=visibleObstacle(nav);
          if(!rect||rect.left>12||rect.right<window.innerWidth-12||rect.bottom<window.innerHeight-2)return;
          clearance=Math.max(clearance,Math.ceil(naturalBottom-rect.top+8));
        });
      }
      if(clearance!==previous){
        root.style.marginBottom=clearance?clearance+'px':'';
        bounds=root.getBoundingClientRect();
      }
      var top=viewport?.offsetTop||0;
      var bottom=top+(viewport?.height||window.innerHeight);
      bounds=avoidAccountControls(bounds,top,bottom);
      // On narrow screens the bar can move beside an avatar while the wider panel stays on screen.
      if(root.classList.contains('open')){
        var left=(viewport?.offsetLeft||0)+8,right=left+(viewport?.width||window.innerWidth)-16;
        var panelWidth=panel.offsetWidth;
        var panelX=root.dataset.h==='right'?bounds.right-panelWidth:bounds.left;
        var shift=Math.max(left-panelX,Math.min(0,right-panelX-panelWidth));
        panel.style.translate=shift?shift+'px':'';
      }
      var space=root.dataset.v==='top'?bottom-bounds.bottom:bounds.top-top;
      panel.style.maxHeight=Math.max(0,Math.floor(space-18))+'px';
    }
    var resize=new ResizeObserver(fit);
    var wasOpen=root.classList.contains('open');
    var move=new MutationObserver(function(){
      var open=root.classList.contains('open');
      if(open!==wasOpen)previewSetup?.schedule();
      if(wasOpen&&!open){
        root.querySelector('.cds-account').open=false;
        // The session may have become ready while the open panel suppressed the first invitation.
        syncAccountPanel();
      }
      wasOpen=open;
      fit();
    });
    var cleanup=new AbortController();
    resize.observe(root);
    root.querySelectorAll(':is(.cds-account-tip,.cds-setup-tip)').forEach(function(tip){resize.observe(tip);});
    move.observe(root,{attributes:true,attributeFilter:['style','data-v','class']});
    window.addEventListener('resize',fit,{signal:cleanup.signal});
    viewport?.addEventListener('resize',fit,{signal:cleanup.signal});
    viewport?.addEventListener('scroll',fit,{signal:cleanup.signal});
    fit();
    return {fit:fit,dispose:function(){cleanup.abort();resize.disconnect();move.disconnect();}};
  }

  function v13PhaseTiming(facts,visible){
    var stages=visible.runId&&facts.previewDeployment?.id===visible.runId?facts.previewDeployment.phases||[]:[];
    var lookup={pending:'部署受理',queued:'部署排队',preparing:'部署准备',building:'构建或准备产物',starting:'启动服务',verifying:'验证服务'};
    var ci=facts.ciRunTiming?.targetSha===visible.target?facts.ciRunTiming:null;
    var parts=[];
    function elapsed(from,to){
      var millis=Date.parse(to)-Date.parse(from);
      if(!Number.isFinite(millis)||millis<0)return '';
      return (millis/1000).toFixed(1)+' 秒';
    }
    if(ci){
      var queue=elapsed(ci.queuedAt,ci.startedAt);
      var build=elapsed(ci.startedAt,ci.receivedAt);
      if(queue)parts.push('等待 GitHub CI '+queue);
      if(build)parts.push('GitHub 构建开始至 CDS 收到结果 '+build);
    }
    stages.forEach(function(phase,index){
      var duration=elapsed(phase.at,stages[index+1]?.at);
      if(duration&&lookup[phase.status])parts.push(lookup[phase.status]+' '+duration);
    });
    var phaseStatuses={await_deploy:['pending','queued'],local_building:['building'],deploying:['preparing','building','starting','verifying'],restarting:['starting'],confirming:['verifying','running']}[visible.phase]||[];
    var current=stages.filter(function(phase){return phaseStatuses.includes(phase.status);}).at(-1);
    var since=visible.phase==='restarting'?Date.parse(facts.lastDeployStartedAt):current?Date.parse(current.at)
      :visible.phase==='building'?Date.parse(ci?.startedAt):undefined;
    return {summary:parts.join('\\n'),since:since};
  }

  function deployFromV13(action){
    if(HOSTED_CDS||deploying||v13RollbackPending||branchConnectionState!=='connected'||v13Root.hasAttribute('data-runtime'))return;
    if(action==='redeploy'||action==='recover'){
      if(action==='recover'&&(!v13RetryTarget||!v13RetryRun))return;
      v13DeployNotice='正在提交部署请求…';
      doDeploy(undefined,action==='recover'?v13RetryTarget:undefined,action==='recover'?v13RetryRun:undefined);return;
    }
    if(action!=='rollback')return;
    v13RollbackPending=true;
    v13DeployNotice='正在提交回滚请求…';render();
    fetch(API+'/branches/'+encodeURIComponent(BRANCH_ID)+'/rollback',{method:'POST'}).then(function(response){
      v13DeployNotice=response.ok?'回滚请求已受理，等待 CDS 部署。':'CDS 未接受回滚，请在分支详情核对可回滚版本。';
      if(response.ok)fetchBranchInfo();
    }).catch(function(){v13DeployNotice='回滚结果尚未确认，请先核对 CDS 部署记录。';})
      .finally(function(){v13RollbackPending=false;render();});
  }

  function setV13Links(){
    var branchOnly=v13Root.querySelector('.cds-seg [data-all=""]').getAttribute('aria-pressed')==='true';
    var monitor=v13Root.querySelector('.cds-monitor');
    var report=v13Root.querySelector('.cds-report');
    try{
      var origin=new URL(consoleOrigin);
      if(origin.protocol!=='https:'||origin.username||origin.password||!projectId)throw new Error('no console');
      var monitorUrl=new URL('/status/'+encodeURIComponent(projectId),origin);
      var reportUrl=new URL('/reports',origin);
      reportUrl.searchParams.set('project',projectId);
      if(branchOnly){
        [monitorUrl,reportUrl].forEach(function(url){
          url.searchParams.set('branchId',BRANCH_ID);
          url.searchParams.set('branch',deliveryFacts.branch||BRANCH_NAME);
        });
      }
      monitor.href=monitorUrl.href;
      report.href=reportUrl.href;
    }catch(_error){monitor.removeAttribute('href');report.removeAttribute('href');}
  }

  function stopPeerCheck(){
    if(peerController)peerController.abort();
    if(peerTimer)clearTimeout(peerTimer);
    peerController=peerTimer=null;peerStatus='';
  }

  // The alternate is a public console address projected from CDS's instance
  // catalog. Never forward this page's URL, cookies, branch IDs or requests.
  function updateAlternate(stale){
    var link=v13Root.querySelector('.cds-alternate');
    var peer=alternateConsole;
    var lost=stale&&branchConnectionState!=='forbidden'&&branchConnectionState!=='refreshing';
    // A private network may still reach CDS when the OS reports offline.
    if(!lost||!peer){
      stopPeerCheck();link.hidden=true;link.removeAttribute('href');return;
    }
    var url;
    try{
      url=new URL(peer.url);
      if((url.protocol!=='https:'&&!(url.protocol==='http:'&&url.hostname==='127.0.0.1'&&location.hostname==='127.0.0.1'))
        ||url.username||url.password||url.pathname!=='/project-list'||url.search||url.hash||url.origin===consoleOrigin
        ||!['primary','standby'].includes(peer.role))throw new Error('invalid peer');
    }catch(_){stopPeerCheck();link.hidden=true;link.removeAttribute('href');return;}
    link.hidden=peerStatus!=='available';
    link.textContent=peer.role==='standby'?'打开备用 CDS':'打开主用 CDS';
    if(link.hidden)link.removeAttribute('href');else link.href=url.href;
    if(peerController||peerTimer||document.hidden)return;
    var controller=new AbortController();
    peerController=controller;
    var deadline=setTimeout(function(){controller.abort();},4000);
    fetch(new URL('/healthz?probe=preview',url),{credentials:'omit',referrerPolicy:'no-referrer',cache:'no-store',
      redirect:'error',signal:controller.signal})
    .then(function(res){return res.ok?res.json():null;}).catch(function(){return null;})
    .then(function(data){
      clearTimeout(deadline);
      if(controller!==peerController)return;
      peerController=null;
      peerStatus=data?.ok===true?'available':'unreachable';
      peerTimer=setTimeout(function(){peerTimer=null;render();},10000);
      render();
    });
  }

  function ensureV13Panel(){
    if(!v13Panel){
      // 原样加载模板到隔离的样式树，业务页面和已有挂件的 CSS 均不参与模板渲染。
      v13Host=document.createElement('div');
      v13Host.id='cds-v13-widget';
      var shadow=v13Host.attachShadow({mode:'open'});
      var style=document.createElement('style');
      style.setAttribute('data-cds-v13-template','');
      style.textContent=${JSON.stringify(v13Styles)};
      var integrationStyle=document.createElement('style');
      integrationStyle.textContent=${JSON.stringify(v13IntegrationStyles)}+dialogCss;
      var mount=document.createElement('div');
      shadow.append(style,integrationStyle,mount);
      shadow.addEventListener('pointerdown',function(event){event.stopPropagation();});
      document.body.appendChild(v13Host);
      v13Panel=mountCdsPanel(mount,{hole:mountCdsHole,login:signInToPreview,action:deployFromV13});
      v13Root=mount.firstElementChild;
      // Keep V13's login button in the bar. Secondary actions use the panel's native disclosure.
      var recoveryLogin=document.createElement('button');
      recoveryLogin.type='button';recoveryLogin.className='cds-cta';recoveryLogin.hidden=true;
      recoveryLogin.setAttribute('data-recover-login','');
      recoveryLogin.onclick=function(){signInToPreview(false);};
      v13Root.querySelector('.cds-bar').append(recoveryLogin);
      var peerLink=document.createElement('a');
      peerLink.className='cds-cta cds-alternate';peerLink.hidden=true;peerLink.rel='noopener noreferrer';peerLink.target='_blank';
      v13Root.querySelector('.cds-bar').append(peerLink);
      var section=document.createElement('details');
      section.className='cds-account';
      section.innerHTML='<summary class="cds-row">'+ICON_LOGIN+'<span>快捷登录</span></summary>'+
        '<p></p><div class="cds-acts"><button type="button" data-cds-project-account="bind"></button>'+
        '<button type="button" data-switch>切换 CDS 账号</button><button type="button" data-cds-project-account="choose">切换项目账号</button></div>';
      var summary=section.querySelector('summary');
      summary.querySelector('svg').classList.add('cds-ico');
      summary.append(v13Root.querySelector('.cds-foot .cds-chev').cloneNode(true));
      section.querySelector('[data-switch]').onclick=openPersonalLogin;
      var access=document.createElement('button');
      access.type='button';access.hidden=true;access.textContent='申请项目访问';
      access.setAttribute('data-project-access','');
      access.onclick=function(){
        if(!siteAccountLogin||siteAccountAction!=='switch')return;
        var url=new URL('/preview-access',siteAccountLogin);
        url.searchParams.set('client','hosted:'+location.hostname);
        window.open(url.href,'_blank','noopener,noreferrer');
      };
      section.querySelector('.cds-acts').append(access);
      section.querySelectorAll('[data-cds-project-account]').forEach(function(button){
        button.onclick=function(){signInToPreview(button.dataset.cdsProjectAccount==='choose');};
      });
      v13Root.querySelector('.cds-foot').prepend(section);
      var tip=document.createElement('aside');
      tip.className='cds-account-tip cds-decision cds-decision-compact';
      tip.dataset.preview='';
      tip.setAttribute('aria-label','快捷登录设置');
      tip.setAttribute('aria-live','polite');
      tip.hidden=true;
      tip.innerHTML='<h2 class="dd-title">下次一键登录</h2><p class="dd-copy"></p><footer class="dd-actions"><button type="button" class="dd-btn" data-dismiss>暂不绑定</button><button type="button" class="dd-btn" data-primary data-accept>绑定账号</button></footer>';
      tip.querySelector('[data-dismiss]').onclick=dismissOffer;
      tip.querySelector('[data-accept]').onclick=function(){signInToPreview(false);};
      v13Root.appendChild(tip);
      var feedbackBox=document.createElement('div');
      feedbackBox.className='cds-feedback';
      feedbackBox.setAttribute('role','status');
      feedbackBox.setAttribute('aria-atomic','true');
      v13Root.querySelector('.cds-bar').before(feedbackBox);
      previewSetup=installPreviewSetup(v13Root,function(){return loginDiscovery?.status;});
      v13Layout=fitV13Panel(v13Root);
      v13Root.querySelector('.cds-seg').addEventListener('click',setV13Links);
      var log=v13Root.querySelector('.cds-log');
      var logDetails=log.closest('details');
      var logSource=document.createElement('select');
      logSource.className='cds-log-source';logSource.hidden=true;
      logSource.setAttribute('aria-label','日志来源');
      log.before(logSource);
      logSource.addEventListener('change',function(){logSource.dataset.selected=logSource.value;render();});
      logDetails.addEventListener('toggle',function(){
        if(!logDetails.open){delete logSource.dataset.selected;v13LogKey=v13Log='';v13LogSequence++;}
        render();
      });
      var recover=document.createElement('button');
      recover.type='button';recover.className='cds-act';recover.textContent='手动恢复部署';
      recover.setAttribute('data-cds-recovery','');recover.hidden=true;
      recover.addEventListener('click',function(){deployFromV13('recover');});
      v13Root.querySelector('.cds-now').appendChild(recover);
      var branchLink=document.createElement('a');
      branchLink.className='cds-act cds-branch-link';branchLink.target='_blank';branchLink.rel='noopener noreferrer';
      branchLink.textContent='打开分支页';branchLink.hidden=true;
      v13Root.querySelector('.cds-now').appendChild(branchLink);
      var receipt=document.createElement('button');
      receipt.type='button';receipt.className='cds-cta';receipt.textContent='已收到新提交';
      receipt.setAttribute('data-cds-receipt','');receipt.hidden=true;
      receipt.addEventListener('click',function(){
        if(v13Root.classList.contains('open'))return;
        v13Root.querySelector(v13Root.classList.contains('x')?'.cds-open':'.cds-fold').click();
      });
      v13Root.querySelector('.cds-bar').appendChild(receipt);
      root.hidden=true;
    }
  }
  function syncLoginAction(){
    if(loginDiscovery)warmLoginConnection();
    if(portalLogin)syncPortalAction();
    var recovery=v13Root.querySelector('.cds-bar [data-recover-login]');
    var readyAction=siteAccountAction==='retry'||siteAccountLogin;
    recovery.hidden=!loginChecking&&!(siteAccountAction&&readyAction&&loginEntry());
    recovery.disabled=loginChecking;
    if(loginChecking)recovery.setAttribute('aria-busy','true');
    else recovery.removeAttribute('aria-busy');
    recovery.textContent=loginChecking?'检测登录中':siteActionLabel();
  }
  function renderV13(delivery,facts,runningSha){
    if(!v13Panel)ensureV13Panel();
    if(facts.githubCommitSha&&facts.githubCommitSha!==v13LastPush){
      if(v13LastPush){
        v13DeployNotice='';
        v13PushNotice='已收到提交 '+shortSha(facts.githubCommitSha)+'，等待 CDS 确认更新。';
        clearTimeout(v13PushTimer);
        v13PushTimer=setTimeout(function(){v13PushNotice='';v13PushTimer=null;render();},3100);
      }
      v13LastPush=facts.githubCommitSha;
    }
    var stale=branchConnectionState!=='connected'&&branchConnectionState!=='connecting';
    // Keep both identities in the same frame, including while a previous stage is held.
    var visible=stale&&v13VisibleDelivery?v13VisibleDelivery:showV13Delivery({phase:delivery.phase,target:delivery.target,tone:delivery.tone,
      running:runningSha||delivery.servingVersion,servingVersion:delivery.servingVersion,
      label:delivery.label,ciLink:delivery.ciLink,message:delivery.servingVersion&&runningSha
        ?'部署清单已核实，复用镜像 '+shortSha(runningSha)+'。'
        :delivery.message||(facts.githubCommitSha===delivery.target?facts.subject:'')||'',
      runId:facts.previewDeployment?.commitSha===delivery.target?facts.previewDeployment.id:'',
      fast:facts.ciTargetSha===delivery.target&&Boolean(facts.ciImageStatus),
      since:delivery.phase==='pushed'?Date.parse(facts.lastPushAt):delivery.phase==='ci_wait'?Date.parse(facts.ciWaitingSince):undefined});
    if(!stale)syncV13Log(visible,facts);
    var phase=visible.phase;
    var ciUrl='';
    if(visible.ciLink){
      try{
        var url=new URL(visible.ciLink);
        if(url.protocol==='https:'&&url.hostname==='github.com'&&!url.username&&!url.password)ciUrl=url.href;
      }catch(_error){}
    }
    var failedPhase=['deploy_failed','deploy_cancelled','compile_failed','code_failed','cds_interrupted','cds_failed'].includes(phase);
    var runtime=phase.startsWith('runtime_')?phase.slice(8):'';
    var stage=stale?'ci_wait':runtime?(['recovering','unknown','stopping'].includes(runtime)?'deploying':'build_failed')
      :phase==='confirming'?'deployed':failedPhase?'build_failed'
      :phase==='await_deploy'||phase==='restarting'?'deploying':phase==='local_building'?'building':phase;
    var length=7;
    if(visible.running&&visible.running!==visible.target){
      while(visible.running.slice(0,length)===visible.target.slice(0,length))length++;
    }
    var timing=v13PhaseTiming(facts,visible);
    var connectionNotice=stale?'CDS 状态暂未同步，以下是上次确认的进度。':'';
    var details=[connectionNotice||v13DeployNotice||v13PushNotice,visible.fast?'极速版 · GitHub Actions':'',visible.message].filter(Boolean).join(' · ');
    var payload={project:projectId,branch:deliveryFacts.branch||BRANCH_NAME,stage:stage,since:visible.since||timing.since,
      target:{sha:visible.target.slice(0,length),msg:details},
      running:{sha:(visible.servingVersion||visible.running)?.slice(0,length)||'待确认',revision:visible.running},
      ciUrl:ciUrl,links:{monitor:'',report:''},log:[timing.summary,v13Log].filter(Boolean).join('\\n\\n'),onLoginPage:Boolean(loginEntry()),sessionValid:siteSignInEnabled};
    var key=JSON.stringify([phase,stale,payload]);
    if(key!==v13Payload){
      v13Panel.update(payload);
      v13Payload=key;
    }
    syncAccountPanel();
    v13Root.querySelector('.cds-entry').hidden=false;
    syncLoginNavigation();
    showSaveResult();
    scheduleWidgetAvoidance();
    if(failedPhase){
      v13Root.querySelector('.cds-head').textContent=visible.label;
      v13Root.querySelector('.cds-status').textContent=visible.label;
      if(phase!=='compile_failed'){
        var buildStep=v13Root.querySelector('.cds-segs li:nth-child(2)');
        var deployStep=v13Root.querySelector('.cds-segs li:nth-child(3)');
        buildStep.className='done';buildStep.textContent='构建';
        deployStep.className='now';deployStep.textContent=phase==='cds_interrupted'?'部署中断':phase==='deploy_cancelled'?'部署取消':'部署失败';
      }
    }else if(phase==='confirming'){
      v13Root.querySelector('.cds-head').textContent=visible.label;
      v13Root.querySelector('.cds-status').textContent='版本待确认';
      v13Root.querySelector('.cds-sub').textContent='部署已结束，尚未核实全部服务的运行版本。';
    }else if(phase==='await_deploy'){
      v13Root.querySelector('.cds-head').textContent='等待部署';
      v13Root.querySelector('.cds-status').textContent='等待部署';
      v13Root.querySelector('.cds-sub').textContent=visible.label;
    }else if(phase==='pushed'||phase==='local_building'||phase==='restarting'){
      var title=phase==='pushed'?'已收到新提交':visible.label;
      v13Root.querySelector('.cds-head').textContent=title;
      v13Root.querySelector('.cds-status').textContent=title;
      if(phase==='pushed')v13Root.querySelector('.cds-sub').textContent='提交 '+payload.target.sha+' 已送达 CDS，正在确认更新。';
    }
    v13Root.querySelector('.cds-msg').title=details;
    if(stale||runtime)v13Root.setAttribute('data-runtime',stale?'disconnected':runtime);
    else v13Root.removeAttribute('data-runtime');
    v13Root.toggleAttribute('data-stale',stale);
    updateAlternate(stale);
    var branchLink=v13Root.querySelector('.cds-branch-link');
    branchLink.hidden=true;branchLink.removeAttribute('href');
    if(!stale&&['stopped','failed','missing','partial','down','sleeping'].includes(runtime)&&projectId&&consoleOrigin){
      try{
        var origin=new URL(consoleOrigin);
        if(origin.protocol==='https:'&&!origin.username&&!origin.password){
          var manage=new URL('/branches/'+encodeURIComponent(projectId),origin);
          manage.searchParams.set('branch',BRANCH_ID);
          branchLink.href=manage.href;
          branchLink.hidden=false;
        }
      }catch(_){}
    }
    if(stale||runtime){
      var denied=branchConnectionState==='forbidden';
      var label=!stale?visible.label:denied?'无权读取状态':!alternateConsole&&!navigator.onLine?'网络已断开':
        peerStatus==='unreachable'?'主备暂不可达':peerStatus==='available'?'当前站失联':
        branchConnectionState==='refreshing'?'正在核对状态':'正在重连';
      var hint=!stale?visible.message:denied?'请在 CDS 核对账号权限。':
        peerStatus==='available'?'可打开另一站核对项目，当前页会继续重连。':'尚无法确认服务是否停止，连接恢复后自动核对。';
      v13Root.querySelector('.cds-status').textContent=label;
      var fold=v13Root.querySelector('.cds-fold');
      if(!v13Root.classList.contains('x')){
        fold.title='CDS，'+label+'。点击打开，按住可拖动';
        fold.setAttribute('aria-label',fold.title);
      }
      v13Root.querySelector('.cds-head').textContent=label;
      v13Root.querySelector('.cds-sub').textContent=hint;
      v13Root.querySelector('.cds-msg').textContent='';
      v13Root.querySelector('.cds-msg').title='';
    }
    var latestTarget=!facts.githubCommitSha||facts.githubCommitSha===delivery.target;
    v13RetryRun=!stale&&!runtime&&!HOSTED_CDS&&latestTarget&&delivery.retry&&delivery.target===visible.target&&phase===delivery.phase
      &&facts.previewDeployment?.failure?.owner==='cds'&&visible.runId===facts.previewDeployment.id?visible.runId:'';
    v13RetryTarget=v13RetryRun?delivery.target:'';
    var recovery=v13Root.querySelector('[data-cds-recovery]');
    recovery.hidden=!v13RetryTarget;
    recovery.disabled=deploying||v13RollbackPending;
    var pushReceipt=v13Root.querySelector('[data-cds-receipt]');
    pushReceipt.hidden=!v13PushNotice||phase==='pushed'&&facts.githubCommitSha===visible.target;
    pushReceipt.title=v13PushNotice;
    setV13Links();
    v13Root.querySelectorAll('[data-act]').forEach(function(button){button.disabled=stale||Boolean(runtime)||HOSTED_CDS||deploying||v13RollbackPending;});
    var displayedPhase=stale?'disconnected':phase;
    if(v13Host.getAttribute('data-cds-stage')!==displayedPhase){
      v13Host.setAttribute('data-cds-stage',displayedPhase);
      if(!stale)v13StageShownAt=performance.now();
    }
    v13Host.setAttribute('data-cds-connection',branchConnectionState);
    if(stale||runtime)previewSetup?.hide();
    else previewSetup?.refresh(false);
  }

  function renderDelivery(delivery,facts){
    var h='<div class="cds-delivery" data-delivery-tone="'+delivery.tone+'"><div class="cds-delivery-top"><strong>'+escapeWidgetHtml(delivery.label)+'</strong><span class="cds-delivery-version">目标 <code>'+escapeWidgetHtml(shortSha(delivery.target))+'</code></span></div>';
    if(facts.githubCommitSha&&facts.githubCommitSha!==delivery.target){
      h+='<p>最新推送 '+escapeWidgetHtml(shortSha(facts.githubCommitSha))+'</p>';
    }
    if(delivery.message)h+='<p>'+escapeWidgetHtml(delivery.message)+'</p>';
    if(delivery.ciLink){
      try{
        var url=new URL(delivery.ciLink);
        if(url.protocol==='https:'&&url.hostname==='github.com'&&!url.username&&!url.password){
          h+='<a href="'+escapeWidgetHtml(url.href)+'" target="_blank" rel="noopener noreferrer">查看 GitHub 构建</a>';
        }
      }catch(_error){}
    }
    return h+'</div>';
  }

  function noteDeliveryCompletion(delivery){
    if(delivery?.tone==='done'&&activeDeliveryTarget===delivery.target){
      completedDeliveryTarget=delivery.target;
      activeDeliveryTarget='';
      clearTimeout(deliveryNoticeTimer);
      deliveryNoticeTimer=setTimeout(function(){completedDeliveryTarget='';deliveryNoticeTimer=null;render();},6000);
    }else if(delivery?.tone!=='done'){
      activeDeliveryTarget=delivery?.tone==='active'?delivery.target:'';
      if(deliveryNoticeTimer)clearTimeout(deliveryNoticeTimer);
      deliveryNoticeTimer=null;
      completedDeliveryTarget='';
    }
  }

  // ── Render ──
  function render(){
    // Select one renderer from real branch facts; never paint the legacy badge as a loading skeleton.
    if(initialBranchPending){
      // Use the real V13 action while awaiting branch facts. No invented delivery state.
      var available=!branchStreamInterrupted&&branchConnectionState==='connecting';
      var linked=available&&siteSignInEnabled&&loginEntry()===siteLoginEntry&&(portalLogin?.linked||bindingCheckPath(siteLoginEntry));
      if(!v13Panel&&!(available&&loginChecking||linked))return;
      ensureV13Panel();
      v13Root.querySelector('.cds-entry').hidden=true;
      v13Root.querySelector('.cds-login').hidden=!linked;
      syncLoginAction();
      if(!available)v13Root.querySelector('[data-recover-login]').hidden=true;
      syncLoginNavigation();
      return;
    }
    var h='';
    var showSiteAction=siteSignInEnabled||siteAccountAction||loginChecking;
    var primary=showSiteAction&&siteLoginEntry!=='bind';
    var badgeActionsClass='cds-badge-actions'+(primary?' has-site-login':'');
    var loginButton=primary?'<button class="cds-login-button" type="button" data-action="site-sign-in">'+ICON_LOGIN+escapeWidgetHtml(siteActionLabel())+'</button>':'';
    if(loginChecking)loginButton='<button class="cds-login-button" type="button" disabled aria-busy="true">检测登录中</button>';
    // 同步（自动更新）进行中或失败时不许缩成圆钮：缩了就看不见转圈、进度轨和失败态，
    // 用户会以为什么都没发生；同步结束（visible 归位）后下一次渲染自然回到紧凑态。
    var facts=liveDeliverySnapshot||deliveryFacts;
    var runningSha=liveDeliverySnapshot?liveDeliverySnapshot.runningCommitSha:commitSha;
    var currentStatus=liveDeliverySnapshot?.status||branchStatus;
    var delivery=getPreviewDelivery(facts,runningSha,currentStatus);
    if(v13Panel&&branchConnectionState!=='connected'&&v13LastFrame){
      renderV13(v13LastFrame.delivery,v13LastFrame.facts,v13LastFrame.runningSha);return;
    }
    if(delivery&&projectId){
      // Missing terminal event or a silent connection. Refresh only while visible.
      if(branchConnectionState==='connected'&&!document.hidden&&!branchInfoFetchTimer){
        queueBranchInfoRefresh(['deploying','local_building','restarting','confirming','runtime_recovering','runtime_unknown'].includes(delivery.phase)?12000:45000,true);
      }
      v13LastFrame={delivery:delivery,facts:facts,runningSha:runningSha};
      renderV13(delivery,facts,runningSha);return;
    }
    if(v13Panel){
      previewSetup?.dispose();previewSetup=null;
      v13Layout.dispose();
      dismissOffer();
      v13Panel.destroy();v13Host.remove();
      clearTimeout(v13StageTimer);
      clearTimeout(v13PushTimer);
      v13Panel=v13Host=v13Root=v13VisibleDelivery=v13StageTimer=v13LastFrame=v13Layout=null;
      v13Payload=v13LastPush=v13PushNotice=v13RetryTarget=v13RetryRun='';
      stopPeerCheck();
      v13LogKey=v13Log='';v13LogSequence++;
      root.hidden=false;
    }
    var showSync=syncState.visible&&!delivery;
    var compactNow=compact&&!expanded&&!showSync;
    noteDeliveryCompletion(delivery);
    var showCompleted=delivery&&delivery.target===completedDeliveryTarget;
    var deliveryChip=delivery?'<span class="cds-pipeline-chip" data-delivery-tone="'+delivery.tone+'">'+escapeWidgetHtml(delivery.chip+(compactNow&&showCompleted?' · '+shortSha(runningSha):''))+'</span>':'';
    root.setAttribute('data-cds-layout',compactNow?'compact':'full');
    root.setAttribute('data-cds-connection',branchConnectionState);
    var connectionLabel=branchConnectionState==='connected'||branchConnectionState==='connecting'?'':branchConnectionState==='forbidden'?'状态读取无权限':branchConnectionState==='unavailable'?'状态暂不可用':branchConnectionState==='refreshing'?'正在核对状态':'状态重连中';
    if(connectionLabel&&!compactNow&&!expanded)h+='<div role="status" style="color:var(--cds-warn);font-size:11px;padding:3px 0">'+connectionLabel+'，当前信息可能过期</div>';

    if(compactNow){
      h+='<div class="'+badgeActionsClass+' is-compact"><div class="cds-badge cds-badge--compact">';
      h+='<button class="cds-ring-button" type="button" data-action="expand-compact" aria-label="展开 CDS 操纵面板" aria-expanded="false" aria-controls="cds-widget-panel" title="'+BRANCH_NAME+(runningSha?' @ '+escapeWidgetHtml(shortSha(runningSha)):'')+'"><span class="cds-ring-outline" aria-hidden="true"></span></button>';
      h+='</div>'+(delivery&&(delivery.tone!=='done'||showCompleted)?deliveryChip:'')+loginButton+'</div>';
      widgetContent.innerHTML=h;
      syncLoginNavigation();
      root.style.left=pos.x+'px';
      root.style.bottom=pos.y+'px';
      scheduleWidgetAvoidance();
      renderLogModal();
      return;
    }

    // Panel
    if(expanded){
      h+='<div class="cds-panel" id="cds-widget-panel" role="region" aria-label="CDS 操纵面板">';
      h+='<div class="cds-panel-header"><span class="cds-panel-title">CDS 操纵面板</span><button class="cds-panel-close" data-action="close-panel" title="关闭 CDS 操纵面板" aria-label="关闭 CDS 操纵面板">'+ICON_X+'</button></div>';
      if(connectionLabel){
        h+='<div class="cds-notice" role="status">'+connectionLabel+'<button type="button" class="cds-retry-btn" data-action="retry-status"'+(branchConnectionState==='refreshing'?' disabled':'')+'>重新读取</button></div>';
      }
      if(!currentStatus){
        if(branchConnectionState==='connecting')h+='<div class="cds-entry-empty" role="status">正在读取分支状态</div>';
        else if(branchConnectionState==='connected')h+='<div class="cds-entry-empty">当前分支未在 CDS 注册</div>';
      }else{
        h+=renderShortcuts();
        if(showSiteAction&&(!primary||canChooseProjectAccount())){
          h+='<details class="cds-panel-fold" data-panel-fold="account"'+(panelFolds.account?' open':'')+'><summary>快捷登录</summary><div class="cds-tool-list">';
          if(primary)h+='<button type="button" data-action="site-switch-account">切换项目账号</button>';
          else if(projectAccount.state==='ineligible')h+='<span class="cds-entry-empty">请使用个人项目账号绑定</span>';
          else if(projectAccount.state!=='confirm'){
            h+='<span class="cds-entry-empty">'+escapeWidgetHtml(accountSummary())+'</span>';
            h+='<button type="button" data-action="site-sign-in">'+escapeWidgetHtml(siteActionLabel())+'</button>';
          }
          h+='</div></details>';
        }
        if(delivery)h+=renderDelivery(delivery,facts);
        if(showSync){
          var syncPanelClass='cds-sync-panel'+(syncState.phase==='done'?' done':syncState.phase==='error'?' error':'');
          h+='<div class="'+syncPanelClass+'" title="'+syncLabelText().replace(/"/g,'&quot;')+'">';
          h+='<div class="cds-sync-panel-head">';
          if(syncState.phase==='syncing')h+='<span class="cds-spinner" style="width:9px;height:9px;border-width:1.5px"></span>';
          else if(syncState.phase==='done')h+='<span>完成</span>';
          else h+='<span style="color:#f85149">!</span>';
          h+='<strong>'+syncLabelText()+'</strong>';
          h+='<span class="cds-sync-percent">'+Math.round(syncState.progress)+'%</span>';
          h+='</div>';
          h+='<span class="cds-sync-rail"><span style="width:'+Math.max(0,Math.min(100,Math.round(syncState.progress)))+'%"></span></span>';
          h+='</div>';
        }
        var captions={running:'运行中',building:'构建中',starting:'启动中',restarting:'重启中',stopping:'停止中',stopped:'已停止',idle:'未运行',error:'运行异常'};
        var statusLabel=Object.prototype.hasOwnProperty.call(captions,currentStatus)?captions[currentStatus]:'状态未知';
        h+='<div class="cds-overview"><div class="cds-overview-top"><span class="cds-overview-status"'+(currentStatus==='error'?' data-status="error"':'')+'><span class="cds-status-dot"></span>'+(connectionLabel?'上次状态 · ':'')+statusLabel+'</span>';
        if(runningSha)h+='<button type="button" class="cds-copy-btn" data-action="copy-version" data-copy="'+escapeWidgetHtml(runningSha)+'" title="复制运行版本 '+escapeWidgetHtml(runningSha)+'" aria-label="复制运行版本"><span class="cds-version-label">运行版本</span><code>'+escapeWidgetHtml(shortSha(runningSha))+'</code>'+ICON_COPY+'</button>';
        else h+='<span class="cds-entry-empty">运行版本未知</span>';
        h+='</div>';
        if(commitMsg&&runningSha===commitSha)h+='<div class="cds-commit-msg" title="'+escapeWidgetHtml(commitMsg)+'">'+escapeWidgetHtml(commitMsg)+'</div>';
        h+='</div>'+renderPreviewEntries()+'<div class="cds-panel-feedback" role="status"></div>';
        if(HOSTED_CDS)h+='<div class="cds-hosted-panel-note">此预览由父实例部署，更新时请从父实例操作。</div>';
        if(profiles.length){
          h+='<details class="cds-panel-fold" data-panel-fold="logs"'+(panelFolds.logs?' open':'')+'><summary>服务日志</summary><div class="cds-tool-list">';
          for(var li=0;li<profiles.length;li++){
            h+='<button class="cds-log-btn" data-log-profile="'+escapeWidgetHtml(profiles[li].id)+'">'+ICON_LOG+' 查看 '+escapeWidgetHtml(profiles[li].name)+' 日志</button>';
          }
          h+='</div>';
          if(logProfileId){
            var activeLog=profiles.find(function(profile){return profile.id===logProfileId;});
            h+='<div class="cds-log-header"><span>'+escapeWidgetHtml(activeLog?activeLog.name:logProfileId)+' 日志</span><div style="display:flex;gap:4px"><button data-action="open-log-modal" title="弹窗查看" aria-label="弹窗查看日志">'+ICON_EXPAND+'</button><button data-action="close-log" title="关闭日志" aria-label="关闭日志">'+ICON_X+'</button></div></div>';
            h+='<div class="cds-log-panel">'+(logLoading?'<span class="cds-spinner"></span> 正在读取日志':escapeWidgetHtml(logContent||'暂无日志'))+'</div>';
          }
          h+='</details>';
        }
        if(profiles.length&&!HOSTED_CDS)h+='<details class="cds-panel-fold" data-panel-fold="deployment"'+(panelFolds.deployment?' open':'')+'><summary>部署操作</summary>';
        // Deploy mode selectors
        for(var mi=0;mi<profiles.length&&!HOSTED_CDS;mi++){
          var mp=profiles[mi];
          if(mp.deployModes&&Object.keys(mp.deployModes).length>0){
            var modes=mp.deployModes;
            var activeMode=mp.activeDeployMode||'';
            h+='<div class="cds-mode-row">';
            h+='<span class="cds-mode-label">'+escapeWidgetHtml(mp.name)+'</span>';
            h+='<select class="cds-mode-select" data-mode-profile="'+escapeWidgetHtml(mp.id)+'" aria-label="'+escapeWidgetHtml(mp.name)+' 部署模式">';
            var modeKeys=Object.keys(modes);
            for(var mk=0;mk<modeKeys.length;mk++){
              var mKey=modeKeys[mk];
              var mLabel=modes[mKey].label||mKey;
              var sel=activeMode===mKey?' selected':'';
              h+='<option value="'+escapeWidgetHtml(mKey)+'"'+sel+'>'+escapeWidgetHtml(mLabel)+'</option>';
            }
            h+='</select></div>';
          }
        }
        if(profiles.length&&!HOSTED_CDS)h+='<div class="cds-tool-list">';
        for(var i=0;i<profiles.length&&!HOSTED_CDS;i++){
          var p=profiles[i];
          var modeTag='';
          if(p.activeDeployMode&&p.deployModes&&p.deployModes[p.activeDeployMode]){
            modeTag=' ('+p.deployModes[p.activeDeployMode].label+')';
          }
          var isThis=deploying&&deployProfileId===p.id;
          h+='<div class="cds-deploy-row">';
          h+='<button class="cds-deploy-btn" data-profile="'+escapeWidgetHtml(p.id)+'"'+(deploying?' disabled':'')+' style="opacity:'+(deploying&&!isThis?'0.5':'1')+'">';
          h+=(isThis?'<span class="cds-spinner"></span>':ICON_REFRESH);
          h+=' 更新 '+escapeWidgetHtml(p.name+modeTag)+'</button>';
          h+='</div>';
        }
        if(profiles.length>1&&!HOSTED_CDS){
          var isAll=deploying&&deployProfileId===null;
          h+='<button class="cds-deploy-btn full" data-profile="__all__"'+(deploying?' disabled':'')+' style="opacity:'+(deploying&&deployProfileId!==null?'0.5':'1')+'">';
          h+=(isAll?'<span class="cds-spinner"></span>':ICON_REFRESH);
          h+=' 全量更新</button>';
        }
        if(profiles.length&&!HOSTED_CDS)h+='</div></details>';

        // Steps
        if(steps.length){
          h+='<div style="margin-top:8px;display:flex;flex-direction:column;gap:2px">';
          for(var j=0;j<steps.length;j++){
            var s=steps[j];
            var sc=s.status==='done'?'done':s.status==='error'?'error':'';
            h+='<div class="cds-step '+sc+'">';
            if(s.status==='running')h+='<span class="cds-spinner" style="width:9px;height:9px;border-width:1.5px"></span>';
            else if(s.status==='done')h+='<span>完成</span>';
            else if(s.status==='error')h+='<span>错误</span>';
            h+='<span style="overflow:hidden;text-overflow:ellipsis;white-space:nowrap">'+s.title+'</span></div>';
          }
          h+='</div>';
        }

        // Result
        if(resultMsg){
          h+='<div style="margin-top:6px;font-size:10px;color:'+(resultOk?'var(--cds-accent)':'var(--cds-danger)')+'">'+resultMsg+'</div>';
        }
      }
      h+='</div>';
    }

    // Badge
    var badgeClass='cds-badge';
    if(expanded)badgeClass+=' is-expanded';
    if(HOSTED_CDS)badgeClass+=' is-hosted-cds';
    if(deliveryChip)badgeClass+=' has-delivery';
    if(showSync){
      if(syncState.phase==='syncing')badgeClass+=' is-syncing';
      else if(syncState.phase==='done')badgeClass+=' is-sync-success';
      else if(syncState.phase==='error')badgeClass+=' is-sync-error';
    }
    h+='<div class="'+badgeActionsClass+'"><div class="'+badgeClass+'" onmousedown="return false">';
    h+='<div class="cds-badge-main">';
    h+='<span class="cds-badge-icon">'+(showSync&&syncState.phase==='syncing'?ICON_REFRESH:ICON_BRANCH)+'</span>';
    if(HOSTED_CDS)h+='<span class="cds-hosted-label">CDS 托管 CDS</span>';
    // 版本信息放最前（紧跟图标），避免被很长的分支名挤到看不见；sha / 模式各自配色。
    if(runningSha)h+='<span class="cds-sha" title="'+escapeWidgetHtml(runningSha)+'">'+escapeWidgetHtml(shortSha(runningSha))+'</span>';
    if(DEPLOY_MODE_LABEL)h+='<span class="cds-mode'+(DEPLOY_MODE_LABEL==='极速'?' fast':' source')+'">'+DEPLOY_MODE_LABEL+'</span>';
    h+='<span class="cds-branch">'+BRANCH_NAME+'</span>';
    if(HOSTED_CDS)h+='<span class="cds-hosted-note">部署 / docker 已禁用</span>';
    if(deliveryChip)h+=deliveryChip;
    else if(showSync){
      var syncChipClass='cds-sync-chip'+(syncState.phase==='done'?' done':syncState.phase==='error'?' error':'');
      h+='<span class="'+syncChipClass+'" title="'+syncLabelText().replace(/"/g,'&quot;')+'">';
      if(syncState.phase==='syncing')h+='<span class="cds-spinner"></span>';
      else if(syncState.phase==='done')h+='OK';
      else h+='!';
      h+='<span>'+(syncState.phase==='done'?'完成':syncState.phase==='error'?'失败':'刷新')+' '+Math.round(syncState.progress)+'%</span>';
      h+='</span>';
    }
    // 分支自定义标签照常显示；不再显示默认的「CDS」泛标签——部署类型已由前面的
    // 极速/发布 chip 表达（用户 2026-06-24：分支标改为极速或发布标）。
    if(branchTags.length){for(var ti=0;ti<branchTags.length;ti++){h+='<span class="cds-tag">'+branchTags[ti]+'</span>';}}
    h+='<button data-action="toggle" aria-expanded="'+expanded+'" aria-controls="cds-widget-panel" aria-label="'+(expanded?'收起 CDS 操纵面板':'展开 CDS 操纵面板')+'" title="'+(expanded?'收起操纵面板':'展开操纵面板')+'">'+(expanded?ICON_DOWN:ICON_UP)+'</button>';
    h+='<button data-action="dismiss" aria-label="关闭 CDS 调试工具" title="关闭 CDS 调试工具">'+ICON_X+'</button>';
    h+='</div>';
    if(showSync)h+='<span class="cds-sync-rail"><span style="width:'+Math.max(0,Math.min(100,Math.round(syncState.progress)))+'%"></span></span>';
    h+='</div>'+loginButton+'</div>';

    var scrollTop=expanded?(widgetContent.querySelector('.cds-panel')?.scrollTop||0):0;
    widgetContent.innerHTML=h;
    syncLoginNavigation();
    setWidgetPosition(pos.x,pos.y);
    if(scrollTop)widgetContent.querySelector('.cds-panel').scrollTop=scrollTop;

    // Attach drag to badge bar
    var badge=root.querySelector('.cds-badge');
    if(badge)badge.addEventListener('mousedown',onMouseDown);

    // Render log modal
    renderLogModal();
  }

  function renderLogModal(){
    if(!logModalOpen)return;
    var dialog=document.getElementById('cds-log-modal');
    if(!dialog){
      dialog=cdsDialogs.open({id:'cds-log-modal',title:logModalProfileName+' 日志',
        detail:logModalContent||'暂无日志',notice:true,accept:'关闭'
      },function(){logModalOpen=false;});
      dialog.classList.add('dd-wide');
      var copy=document.createElement('button');
      copy.type='button';
      copy.className='dd-btn';
      copy.innerHTML=ICON_COPY+' 复制全部';
      copy.onclick=async function(){
        copy.disabled=true;
        try{await copyWidgetText(logModalContent||'');copy.textContent='已复制';}
        catch(err){copy.textContent='复制失败，请重试';}
        setTimeout(function(){copy.disabled=false;copy.innerHTML=ICON_COPY+' 复制全部';},1500);
      };
      dialog.querySelector('.dd-actions').prepend(copy);
      dialog.addEventListener('click',function(event){
        if(event.target!==dialog)return;
        var rect=dialog.getBoundingClientRect();
        if(event.clientX<rect.left||event.clientX>rect.right||event.clientY<rect.top||event.clientY>rect.bottom){
          dialog.querySelector('.dd-close').click();
        }
      });
    }
    var body=dialog.querySelector('.dd-detail');
    var follow=body.scrollHeight-body.scrollTop<=body.clientHeight+8;
    var text=logModalContent||'暂无日志';
    if(body.textContent!==text)body.textContent=text;
    if(follow||!body.hasAttribute('tabindex'))body.scrollTop=body.scrollHeight;
    body.tabIndex=0;
  }

  // ── Event delegation ──
  root.addEventListener('click',function(e){
    var btn=e.target.closest('button');
    if(!btn)return;
    var action=btn.getAttribute('data-action');
    if(action==='copy-version'||action==='copy-preview'){
      var copiedMessage=action==='copy-version'?'已复制运行版本':'已复制预览地址';
      copyWidgetText(btn.getAttribute('data-copy')||'').then(function(){return copiedMessage;}).catch(function(){return '复制失败，请重试';}).then(function(message){
        var feedback=widgetContent.querySelector('.cds-panel-feedback');
        if(feedback)feedback.textContent=message;
      });
      return;
    }
    if(action==='retry-status'){
      branchConnectionState='refreshing';
      render();
      fetchBranchInfo();
      return;
    }
    if(action==='site-sign-in'||action==='site-switch-account'){
      signInToPreview(action==='site-switch-account');
      return;
    }
    if(action==='dismiss'){
      if(cancelPortalProbe)cancelPortalProbe();
      if(loginNavigation)loginNavigation.finish();
      avoidanceObserver.disconnect();
      if(deliveryNoticeTimer)clearTimeout(deliveryNoticeTimer);
      document.removeEventListener('cds:account-link-client-ready',probeProjectAccount);
      document.removeEventListener('cds:account-link-state',projectAccountChanged);
      if(pendingSave)endSave();
      clearTimeout(feedbackTimer);
      closeAccountConsent();
      window.removeEventListener('focus',recheckSiteSignIn);
      window.removeEventListener('pageshow',restoreSiteSignIn);
      clearLoginHint();dropDiscovery();
      document.removeEventListener('visibilitychange',resumePreview);
      if(avoidanceFrame)cancelAnimationFrame(avoidanceFrame);
      document.removeEventListener('scroll',scheduleWidgetAvoidance,true);
      if(window.visualViewport){window.visualViewport.removeEventListener('resize',refreshVisualViewport);window.visualViewport.removeEventListener('scroll',refreshVisualViewport);}
      stopPeerCheck();
      if(branchEventSource)branchEventSource.close();
      clearTimeout(branchStreamRetryTimer);invalidateBranchInfoRefresh();
      previewSetup?.dispose();previewSetup=null;
      root.remove();return;
    }
    if(action==='close-panel'||action==='toggle'||action==='expand-compact'){
      root.querySelector('.cds-collapse-ghost')?.remove();
      if(action==='close-panel'||expanded){
        setPanelExpanded(false);
        compact=true;
        renderCollapsed();
      }else{
        var restoreFocus=widgetContent.contains(document.activeElement);
        compact=false;
        setPanelExpanded(true);
        render();
        if(restoreFocus)widgetContent.querySelector('[data-action="close-panel"]')?.focus({preventScroll:true});
        fetchBranchInfo();
      }
      return;
    }
    if(action==='close-log'){logProfileId=null;logContent='';render();return;}
    if(action==='open-log-modal'){
      var _pName=logProfileId||'';
      for(var _i=0;_i<profiles.length;_i++){if(profiles[_i].id===logProfileId)_pName=profiles[_i].name;}
      logModalProfileName=_pName;
      logModalContent=logContent;
      logModalOpen=true;
      renderLogModal();
      return;
    }
    var logPid=btn.getAttribute('data-log-profile');
    if(logPid){fetchContainerLog(logPid);return;}
    var profileId=btn.getAttribute('data-profile');
    if(profileId&&!deploying){
      doDeploy(profileId==='__all__'?undefined:profileId);
    }
  });

  root.addEventListener('toggle',function(e){
    var details=e.target;
    var fold=details.getAttribute('data-panel-fold');
    if(Object.prototype.hasOwnProperty.call(panelFolds,fold)&&widgetContent.contains(details)){
      panelFolds[fold]=details.open;
      setWidgetPosition(pos.x,pos.y);
    }
  },true);

  // Deploy mode change handler
  root.addEventListener('change',function(e){
    var sel=e.target;
    if(!sel||!sel.getAttribute)return;
    var profileId=sel.getAttribute('data-mode-profile');
    if(!profileId)return;
    var mode=sel.value;
    fetch(API+'/build-profiles/'+profileId+'/deploy-mode',{
      method:'PUT',
      headers:{'Content-Type':'application/json'},
      body:JSON.stringify({mode:mode})
    }).then(function(r){
      if(r.ok){
        // Update local state
        for(var i=0;i<profiles.length;i++){
          if(profiles[i].id===profileId){
            profiles[i].activeDeployMode=mode;
            break;
          }
        }
        render();
      }
    }).catch(function(){});
  });

  // ── CDS API calls ──
  function fetchBranchInfo(){
    var watchdog=arguments[0]===true;
    var refreshSequence=++branchInfoFetchSequence;
    var snapshotAtStart=liveDeliverySnapshot;
    // AbortController also works on browsers without AbortSignal.timeout.
    async function readBranchJson(url){
      var controller=new AbortController();
      var timer=setTimeout(function(){controller.abort();},15000);
      try{
        var response=await fetch(url,{signal:controller.signal});
        if(!response.ok)throw Object.assign(new Error('branch resource unavailable'),{denied:response.status===403||response.status===401});
        return await response.json();
      }finally{clearTimeout(timer);}
    }
    readBranchJson(API+'/branches?branch='+encodeURIComponent(BRANCH_ID)).then(function(branchRes){
      if(refreshSequence===branchInfoFetchSequence)alternateConsole=branchRes.alternateConsole||null;
      var branchList=(branchRes&&branchRes.branches)||[];
      var found=null;
      for(var i=0;i<branchList.length;i++){
        if(branchList[i].id===BRANCH_ID){found=branchList[i];break;}
      }
      // Profiles only affect manual actions. Don't wait for them to show the current build.
      if(initialBranchPending&&refreshSequence===branchInfoFetchSequence&&found?.projectId&&
          getPreviewDelivery(found,found.runningCommitSha,found.status)){
        initialBranchPending=false;
        projectId=found.projectId;
        deliveryFacts=found;
        branchStatus=found.status;
        commitSha=found.runningCommitSha||'';
        consoleOrigin=branchRes.consoleOrigin||'';
        render();
      }
      if(watchdog&&found&&found.projectId===projectId&&profiles.length){
        return {branchRes:branchRes,profileRes:{profiles:profiles},found:found};
      }
      var profileUrl=API+'/build-profiles';
      if(found&&found.projectId)profileUrl+='?project='+encodeURIComponent(found.projectId);
      return readBranchJson(profileUrl)
        .catch(function(){return null;})
        .then(function(profileRes){
          // Profile actions can disappear without changing the authoritative branch connection.
          return {branchRes:branchRes,profileRes:profileRes,found:found};
        });
    }).then(function(res){
      if(refreshSequence!==branchInfoFetchSequence)return;
      initialBranchPending=false;
      // An HTTP read (including finishSync's follow-up) cannot reconnect a lost stream.
      if(!branchStreamInterrupted||branchConnectionState==='refreshing'){
        branchConnectionState='connected';
      }
      var branchRes=res.branchRes||{};
      var profileRes=res.profileRes||{};
      var found=res.found||null;
      // Retire only the event this read supersedes. A push received while
      // the read was in flight must remain visible.
      if(liveDeliverySnapshot===snapshotAtStart)liveDeliverySnapshot=null;
      consoleOrigin=branchRes.consoleOrigin||'';
      projectId=found?.projectId||'';
      branchStatus=found?found.status:'';
      deliveryFacts=found||{};
      previewEntries=found&&Array.isArray(found.previewEntries)?found.previewEntries:[];
      // 每次刷新采用最新运行事实；缺证据时清空，不能保留注入的旧版本。
      commitSha=(found&&found.runningCommitSha)||'';
      commitMsg=found&&found.githubCommitSha===commitSha&&found.subject?found.subject:'';
      branchTags=(found&&found.tags)||[];
      var sourceProfiles=Array.isArray(profileRes.profiles)?profileRes.profiles.filter(Boolean):[];
      profiles=found&&found.projectId
        ? sourceProfiles.filter(function(p){return (p.projectId||'default')===found.projectId;})
        : sourceProfiles;

      // Update page title with tags or branch short name for easy tab identification
      var tabTitleEnabled=branchRes&&branchRes.tabTitleEnabled!==false;
      if(tabTitleEnabled){
        if(branchTags.length){
          titlePrefix=branchTags.join(' · ');
        }else{
          titlePrefix=BRANCH_NAME.indexOf('/')>=0?BRANCH_NAME.substring(BRANCH_NAME.indexOf('/')+1):BRANCH_NAME;
        }
        applyTitlePrefix();
        watchTitle();
      }else{
        titlePrefix='';
        unwatchTitle();
      }

      if(liveDeliverySnapshot){
        // A stale terminal response must not finish the newer event's sync or
        // start another read based on the previous deployment's result.
        render();
      }else if(found&&(branchStatus==='building'||branchStatus==='starting'||branchStatus==='restarting')){
        syncFromBranchStatus(branchStatus,'');
      }else if(syncState.visible&&syncState.phase==='syncing'&&branchStatus==='running'){
        finishSync(true,'预览已同步');
      }else if(syncState.visible&&syncState.phase==='syncing'&&branchStatus==='error'){
        finishSync(false,'预览刷新失败');
      }else{
        render();
      }
    }).catch(function(error){
      if(refreshSequence!==branchInfoFetchSequence)return;
      initialBranchPending=false;
      branchConnectionState=error?.denied?'forbidden':'unavailable';
      render();
      if(!error?.denied&&!branchStreamInterrupted&&!branchInfoFetchTimer)queueBranchInfoRefresh(12000);
    });
  }

  function fetchContainerLog(pid){
    if(logProfileId===pid){logProfileId=null;logContent='';render();return;}
    var readSequence=++logReadSequence;
    logProfileId=pid;logContent='';logLoading=true;render();
    fetch(API+'/branches/'+BRANCH_ID+'/container-logs',{
      method:'POST',
      headers:{'Content-Type':'application/json'},
      body:JSON.stringify({profileId:pid})
    }).then(function(r){if(!r.ok)throw new Error('log read unavailable');return r.json();}).then(function(d){
      if(readSequence!==logReadSequence||logProfileId!==pid)return;
      logContent=typeof d.logs==='string'?d.logs:'';
      // Keep last 80 lines for inline panel
      var lines=logContent.split('\\n');
      if(lines.length>80)logContent=lines.slice(-80).join('\\n');
      logLoading=false;
      // Sync to modal if open
      if(logModalOpen){logModalContent=logContent;renderLogModal();}
      render();
      // Scroll log panel to bottom
      var lp=root.querySelector('.cds-log-panel');
      if(lp)lp.scrollTop=lp.scrollHeight;
    }).catch(function(){
      if(readSequence!==logReadSequence||logProfileId!==pid)return;
      logContent='无法读取服务日志，请关闭后重试。';logLoading=false;render();
    });
  }

  function doDeploy(profileId,commitSha,recoveryRunId){
    if(deploying||branchConnectionState!=='connected')return;
    deploying=true;
    deployProfileId=profileId||null;
    steps=[];
    resultMsg='';
    activateSync(18,'正在刷新预览');
    render();

    var url=profileId
      ?API+'/branches/'+BRANCH_ID+'/deploy/'+profileId
      :API+'/branches/'+BRANCH_ID+'/deploy';

    var options=commitSha?{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({commitSha:commitSha,recoveryRunId:recoveryRunId})}:{method:'POST'};
    fetch(url,options).then(function(res){
      if(!res.ok||!res.body){
        deploying=false;
        if(v13Panel)v13DeployNotice='CDS 未接受部署请求，请核对当前分支状态。';
        resultMsg='HTTP '+res.status;
        resultOk=false;
        finishSync(false,'预览刷新失败');
        render();
        return;
      }
      if(v13Panel){v13DeployNotice='CDS 已接受部署请求。';render();}
      var reader=res.body.getReader();
      var decoder=new TextDecoder();
      var buffer='';

      function read(){
        reader.read().then(function(result){
          if(result.done){
            if(deploying){deploying=false;render();}
            return;
          }
          buffer+=decoder.decode(result.value,{stream:true});
          var lines=buffer.split('\\n');
          buffer=lines.pop()||'';
          var evt='';
          for(var i=0;i<lines.length;i++){
            var line=lines[i];
            if(line.indexOf('event: ')===0)evt=line.slice(7).trim();
            else if(line.indexOf('data: ')===0){
              try{
                var d=JSON.parse(line.slice(6));
                if(evt==='step'){
                  var found=false;
                  for(var j=0;j<steps.length;j++){
                    if(steps[j].step===d.step){steps[j]=d;found=true;break;}
                  }
                  if(!found)steps.push(d);
                  syncFromDeployStep(d.step||'',d.status||'running',d.title||'预览刷新中');
                  render();
                }else if(evt==='complete'){
                  deploying=false;
                  if(v13Panel)v13DeployNotice='';
                  resultMsg=d.message||'完成';
                  resultOk=true;
                  finishSync(true,d.message||'预览已同步');
                  render();
                  setTimeout(function(){resultMsg='';render();},3000);
                }else if(evt==='error'){
                  deploying=false;
                  if(v13Panel)v13DeployNotice='部署遇到错误，请查看服务日志。';
                  resultMsg=d.message||'错误';
                  resultOk=false;
                  finishSync(false,d.message||'预览刷新失败');
                  render();
                }
              }catch(ex){}
            }
          }
          read();
        }).catch(function(err){
          deploying=false;
          if(v13Panel)v13DeployNotice='部署回执已断开，请先核对 CDS 状态。';
          resultMsg=err.message||'流读取错误';
          resultOk=false;
          finishSync(false,err.message||'预览刷新失败');
          render();
        });
      }
      read();
    }).catch(function(err){
      deploying=false;
      if(v13Panel)v13DeployNotice='部署结果尚未确认，请先核对 CDS 状态。';
      resultMsg=err.message;
      resultOk=false;
      finishSync(false,err.message||'预览刷新失败');
      render();
    });
  }

  // ── Title guard: MutationObserver keeps title prefix even when SPA overwrites it ──
  function applyTitlePrefix(){
    if(!titlePrefix)return;
    // The title getter collapses ASCII whitespace and drops trailing spaces.
    // Rewriting "[branch] " on an untitled page starves timers and SSE forever.
    var prefix='['+titlePrefix.replace(/[\\t\\n\\f\\r ]+/g,' ')+']';
    var current=document.title;
    if(current===prefix||current.startsWith(prefix+' '))return;
    var raw=current.replace(/^\\[.*?\\]\\s*/,'');
    document.title=raw?prefix+' '+raw:prefix;
  }
  function watchTitle(){
    if(titleObserver)return;
    var el=document.querySelector('title');
    if(!el)return;
    titleObserver=new MutationObserver(function(){applyTitlePrefix();});
    titleObserver.observe(el,{childList:true,characterData:true,subtree:true});
  }
  function unwatchTitle(){
    if(titleObserver){titleObserver.disconnect();titleObserver=null;}
  }

  // ══════════════════════════════════════════════════════════════
  // ── Page Agent Bridge Client (HTTP Polling) ──
  // Provides DOM extraction, action execution, and HTTP polling
  // communication so external agents can read and operate the page.
  // Uses /_cds/api/ HTTP channel (proven reliable) instead of WebSocket.
  // ══════════════════════════════════════════════════════════════

  var bridgeConsoleErrors=[];
  var bridgeNetworkErrors=[];
  var bridgeInteractiveElements=[];
  var bridgeNavRequest=null;
  var bridgeNavPollTimer=null;
  var bridgeConnected=false;

  // ── AI Operation Panel state ──
  var opsSteps=[];        // [{id, action, description, status:'pending'|'running'|'done'|'error', detail:''}]
  var opsVisible=false;
  var opsAutoHideTimer=null;
  var highlightedEl=null;

  function addOpsStep(id,action,description){
    opsSteps.push({id:id,action:action,description:description||actionLabel(action),status:'running',detail:''});
    // Keep last 8 steps
    if(opsSteps.length>8)opsSteps.shift();
    opsVisible=true;
    clearOpsAutoHide();
    renderOpsPanel();
  }

  function updateOpsStep(id,status,detail){
    for(var i=opsSteps.length-1;i>=0;i--){
      if(opsSteps[i].id===id){
        opsSteps[i].status=status;
        if(detail)opsSteps[i].detail=detail;
        break;
      }
    }
    renderOpsPanel();
    if(status==='done'||status==='error'){
      scheduleOpsAutoHide();
    }
  }

  function actionLabel(action){
    var labels={click:'点击元素',type:'输入文本',scroll:'滚动页面',navigate:'页面导航','spa-navigate':'SPA 页面跳转',evaluate:'执行脚本',snapshot:'读取页面'};
    return labels[action]||action;
  }

  function scheduleOpsAutoHide(){
    clearOpsAutoHide();
    opsAutoHideTimer=setTimeout(function(){/* 15s auto-hide */
      // Only hide if all steps are done/error
      var allDone=true;
      for(var i=0;i<opsSteps.length;i++){
        if(opsSteps[i].status==='running'||opsSteps[i].status==='pending'){allDone=false;break;}
      }
      if(allDone){opsVisible=false;renderOpsPanel();}
    },15000);
  }

  function clearOpsAutoHide(){
    if(opsAutoHideTimer){clearTimeout(opsAutoHideTimer);opsAutoHideTimer=null;}
  }

  function renderOpsPanel(){
    var panel=document.getElementById('cds-bridge-ops');
    if(!opsVisible||opsSteps.length===0){
      if(panel)panel.remove();
      return;
    }
    if(!panel){
      panel=document.createElement('div');
      panel.id='cds-bridge-ops';
      panel.setAttribute('data-page-agent-ignore','');
      document.body.appendChild(panel);
    }
    panel.style.left=pos.x+'px';
    panel.style.bottom=(pos.y+42)+'px';

    var h='<div class="ops-header">';
    h+='<span class="ops-header-dot"></span>';
    h+='<span class="ops-header-text">AI 正在操作</span>';
    h+='</div>';
    h+='<div class="ops-body">';
    for(var i=0;i<opsSteps.length;i++){
      var s=opsSteps[i];
      var iconCls='ops-step-icon '+s.status;
      var textCls='ops-step-text '+s.status;
      var icon='';
      if(s.status==='pending')icon='待';
      else if(s.status==='running')icon='中';
      else if(s.status==='done')icon='成';
      else if(s.status==='error')icon='错';
      h+='<div class="ops-step">';
      h+='<span class="'+iconCls+'">'+icon+'</span>';
      h+='<div><div class="'+textCls+'">'+s.description+'</div>';
      if(s.detail)h+='<div class="ops-step-detail">'+s.detail+'</div>';
      h+='</div></div>';
    }
    h+='</div>';
    panel.innerHTML=h;
    // Scroll to bottom
    var body=panel.querySelector('.ops-body');
    if(body)body.scrollTop=body.scrollHeight;
  }

  // ── Element highlight ──
  function highlightElement(el){
    removeHighlight();
    if(!el)return;
    highlightedEl=el;
    el.classList.add('cds-el-highlight');
    el.scrollIntoView({block:'center',behavior:'smooth'});
  }

  function removeHighlight(){
    if(highlightedEl){
      highlightedEl.classList.remove('cds-el-highlight');
      highlightedEl=null;
    }
  }

  // ── AI Cursor (SVG pointer + trajectory animation) ──
  var aiCursorEl=null;
  var aiCursorPos={x:-40,y:-40};

  function ensureCursor(){
    if(aiCursorEl)return aiCursorEl;
    var el=document.createElement('div');
    el.id='cds-ai-cursor';
    el.setAttribute('data-page-agent-ignore','');
    el.innerHTML='<svg width="18" height="22" viewBox="0 0 18 22" fill="none" style="position:relative;z-index:2"><defs><linearGradient id="cds-cg" x1="0" y1="0" x2="18" y2="22"><stop offset="0%" stop-color="#60a5fa"/><stop offset="100%" stop-color="#38bdf8"/></linearGradient></defs><path d="M1.5 1v17.5l4.5-4.5 3 7 2.5-1-3-7h6.5L1.5 1z" fill="url(#cds-cg)" stroke="#1e3a5f" stroke-width="0.8" stroke-linejoin="round"/><path d="M4 14.5l1 2" stroke="#fff" stroke-width="0.5" opacity="0.5"/></svg><div class="cursor-ring"></div><div class="cursor-ring2"></div>';
    el.style.left=aiCursorPos.x+'px';
    el.style.top=aiCursorPos.y+'px';
    document.body.appendChild(el);
    aiCursorEl=el;
    return el;
  }

  function moveCursorTo(x,y,callback){
    var cursor=ensureCursor();
    cursor.classList.add('visible');
    // Start from current position
    cursor.style.left=aiCursorPos.x+'px';
    cursor.style.top=aiCursorPos.y+'px';
    // Trigger reflow for transition
    cursor.offsetHeight;
    // Animate to target
    aiCursorPos.x=x;
    aiCursorPos.y=y;
    cursor.style.left=x+'px';
    cursor.style.top=y+'px';
    // Wait for transition to complete (400ms) + dwell (300ms)
    setTimeout(function(){
      if(callback)callback();
    },700);
  }

  function hideCursor(){
    if(aiCursorEl){
      aiCursorEl.classList.remove('visible');
    }
  }

  // ── Animated action execution (cursor → highlight → execute) ──
  // Cursor and highlight STAY visible after execution — they persist until the
  // next command arrives, so the user can always see where AI last operated.
  function executeWithAnimation(el,action,params,callback){
    if(!el){
      // No element to animate (snapshot, scroll, navigate, evaluate)
      if(action!=='snapshot'){removeHighlight();}
      // 特殊处理：scroll 显示鼠标到视口中央 + 上下箭头指示
      if(action==='scroll'){
        var cx=window.innerWidth/2;
        var cy=window.innerHeight/2;
        moveCursorTo(cx,cy,function(){
          // 显示滚动方向指示（上下箭头小标签）
          var dir=(params&&params.direction)||'down';
          var indicator=document.createElement('div');
          indicator.setAttribute('data-page-agent-ignore','');
          indicator.style.cssText='position:fixed;left:'+(cx-18)+'px;top:'+(cy-60)+'px;z-index:100002;width:36px;height:36px;border-radius:50%;background:rgba(96,165,250,0.2);border:2px solid rgba(96,165,250,0.8);backdrop-filter:blur(6px);display:flex;align-items:center;justify-content:center;font-size:18px;color:#93c5fd;box-shadow:0 0 16px rgba(96,165,250,0.5);pointer-events:none;animation:cds-scroll-bounce 0.6s ease-in-out';
          indicator.innerHTML=dir==='up'?'↑':'↓';
          document.body.appendChild(indicator);
          setTimeout(function(){
            var result=executeAction(action,params);
            setTimeout(function(){
              indicator.remove();
              if(callback)callback(result);
            },400);
          },150);
        });
        return;
      }
      var result=executeAction(action,params);
      if(callback)callback(result);
      return;
    }
    // Clear previous highlight
    removeHighlight();
    // Step 1: Move cursor to element center
    var rect=el.getBoundingClientRect();
    var cx=rect.left+rect.width/2;
    var cy=rect.top+rect.height/2;
    moveCursorTo(cx,cy,function(){
      // Step 2: Highlight element (pulsing ring)
      highlightElement(el);
      // Step 3: Execute after brief highlight display
      setTimeout(function(){
        var result=executeAction(action,params);
        // Step 4: After click, switch highlight to fade-out (3s)
        // Cursor STAYS at position — user sees where AI clicked
        if(highlightedEl){
          highlightedEl.classList.remove('cds-el-highlight');
          highlightedEl.classList.add('cds-el-highlight-fade');
          var fadeEl=highlightedEl;
          setTimeout(function(){
            fadeEl.classList.remove('cds-el-highlight-fade');
          },3000);
          highlightedEl=null;
        }
        if(callback)callback(result);
      },200);
    });
  }

  // ── Console / Network interceptors ──
  var origConsoleError=console.error;
  console.error=function(){
    var msg=Array.prototype.slice.call(arguments).join(' ');
    bridgeConsoleErrors.push(msg.slice(0,500));
    if(bridgeConsoleErrors.length>20)bridgeConsoleErrors.shift();
    origConsoleError.apply(console,arguments);
  };

  var origFetch=window.fetch;
  window.fetch=function(){
    return origFetch.apply(this,arguments).then(function(res){
      if(!res.ok){
        bridgeNetworkErrors.push(res.status+' '+res.url.slice(0,200));
        if(bridgeNetworkErrors.length>10)bridgeNetworkErrors.shift();
      }
      return res;
    });
  };

  // ── DOM Tree Extractor ──
  // Produces a simplified text representation of the page DOM
  // with indexed interactive elements for agent consumption.

  var INTERACTIVE_TAGS={'A':1,'BUTTON':1,'INPUT':1,'TEXTAREA':1,'SELECT':1,'DETAILS':1,'SUMMARY':1};
  var INTERACTIVE_ROLES={'button':1,'link':1,'tab':1,'menuitem':1,'checkbox':1,'radio':1,'switch':1,'slider':1,'textbox':1,'combobox':1,'listbox':1,'option':1};
  var STATE_CLASSES=['active','disabled','selected','checked','open','closed','expanded','collapsed','current','error','loading','hidden'];
  var SKIP_TAGS={'SCRIPT':1,'STYLE':1,'NOSCRIPT':1,'SVG':1,'PATH':1,'META':1,'LINK':1,'BR':1,'HR':1};
  var KEEP_ATTRS=['href','type','placeholder','value','name','role','aria-label','aria-expanded','data-state','title','for','target','checked','disabled','readonly','contenteditable'];
  var MAX_DEPTH=15;
  var MAX_NODES=500;

  function isVisible(el){
    if(!el.offsetParent&&el.tagName!=='BODY'&&el.tagName!=='HTML'){
      var s=window.getComputedStyle(el);
      if(s.display==='none'||s.visibility==='hidden')return false;
      if(s.position!=='fixed'&&s.position!=='sticky')return false;
    }
    var r=el.getBoundingClientRect();
    return r.width>0||r.height>0;
  }

  function isInteractive(el){
    if(INTERACTIVE_TAGS[el.tagName])return true;
    var role=el.getAttribute('role');
    if(role&&INTERACTIVE_ROLES[role])return true;
    if(el.getAttribute('onclick')||el.getAttribute('tabindex'))return true;
    if(el.contentEditable==='true')return true;
    return false;
  }

  function getStateClasses(el){
    var result=[];
    var cls=el.className;
    if(typeof cls==='string'){
      for(var i=0;i<STATE_CLASSES.length;i++){
        if(cls.indexOf(STATE_CLASSES[i])>=0)result.push(STATE_CLASSES[i]);
      }
    }
    return result;
  }

  function extractDomTree(){
    bridgeInteractiveElements=[];
    var nodeCount={v:0};
    var lines=[];
    walkNode(document.body,0,lines,nodeCount);
    return lines.join('\\n');
  }

  function walkNode(node,depth,lines,nodeCount){
    if(nodeCount.v>=MAX_NODES||depth>MAX_DEPTH)return;
    if(node.nodeType===3){
      var txt=node.textContent.trim();
      if(txt){
        var indent='';for(var d=0;d<depth;d++)indent+='  ';
        lines.push(indent+txt.slice(0,200));
        nodeCount.v++;
      }
      return;
    }
    if(node.nodeType!==1)return;
    var el=node;
    if(SKIP_TAGS[el.tagName])return;
    if(el.getAttribute('data-cds-widget-root')!==null)return;
    if(el.getAttribute('data-page-agent-ignore')!==null)return;
    if(!isVisible(el))return;

    var indent='';for(var d=0;d<depth;d++)indent+='  ';
    var tag=el.tagName.toLowerCase();
    var interactive=isInteractive(el);
    var prefix='';

    if(interactive){
      var idx=bridgeInteractiveElements.length;
      bridgeInteractiveElements.push(el);
      prefix='['+idx+']';
    }

    // Build attribute string
    var attrs='';
    for(var a=0;a<KEEP_ATTRS.length;a++){
      var val=el.getAttribute(KEEP_ATTRS[a]);
      if(val!==null&&val!==''){
        // Truncate long values
        if(val.length>100)val=val.slice(0,100)+'…';
        attrs+=' '+KEEP_ATTRS[a]+'="'+val.replace(/"/g,'&quot;')+'"';
      }
    }

    // Add state classes
    var sc=getStateClasses(el);
    if(sc.length)attrs+=' class="'+sc.join(' ')+'"';

    // Check for input value
    if((el.tagName==='INPUT'||el.tagName==='TEXTAREA')&&el.value){
      attrs+=' value="'+el.value.slice(0,100).replace(/"/g,'&quot;')+'"';
    }

    // Get direct text content (not from children)
    var directText='';
    for(var c=el.childNodes,ci=0;ci<c.length;ci++){
      if(c[ci].nodeType===3){
        var t=c[ci].textContent.trim();
        if(t)directText+=(directText?' ':'')+t;
      }
    }
    if(directText.length>200)directText=directText.slice(0,200)+'…';

    // If leaf element with only text content
    var hasChildElements=false;
    for(var ch=el.children,chi=0;chi<ch.length;chi++){
      if(!SKIP_TAGS[ch[chi].tagName]&&isVisible(ch[chi])){hasChildElements=true;break;}
    }

    if(!hasChildElements&&directText){
      lines.push(indent+prefix+'<'+tag+attrs+'> '+directText+' />');
      nodeCount.v++;
    }else if(hasChildElements){
      lines.push(indent+prefix+'<'+tag+attrs+'>');
      nodeCount.v++;
      for(var k=0;k<el.children.length;k++){
        walkNode(el.children[k],depth+1,lines,nodeCount);
      }
      lines.push(indent+'/>');
    }else if(interactive||tag==='img'){
      lines.push(indent+prefix+'<'+tag+attrs+' />');
      nodeCount.v++;
    }
    // else: skip non-interactive empty elements
  }

  // ── Page State Collector ──
  function collectPageState(){
    return {
      url:location.href,
      title:document.title,
      domTree:extractDomTree(),
      viewport:{width:window.innerWidth,height:window.innerHeight},
      scrollPosition:{x:window.scrollX,y:window.scrollY},
      consoleErrors:bridgeConsoleErrors.slice(),
      networkErrors:bridgeNetworkErrors.slice(),
      timestamp:Date.now()
    };
  }

  // ── Action Executor ──
  function executeAction(action,params){
    try{
      if(action==='snapshot'){
        return {success:true};
      }
      if(action==='click'){
        var clickEl=bridgeInteractiveElements[params.index];
        if(!clickEl)return {success:false,error:'element index '+params.index+' not found'};
        // Highlight target element
        highlightElement(clickEl);
        // Scroll into view
        clickEl.scrollIntoView({block:'center',behavior:'instant'});
        // Full click simulation
        var rect=clickEl.getBoundingClientRect();
        var cx=rect.left+rect.width/2;
        var cy=rect.top+rect.height/2;
        var evtOpts={bubbles:true,cancelable:true,clientX:cx,clientY:cy,button:0};
        clickEl.dispatchEvent(new PointerEvent('pointerdown',evtOpts));
        clickEl.dispatchEvent(new MouseEvent('mousedown',evtOpts));
        if(clickEl.focus)clickEl.focus();
        clickEl.dispatchEvent(new PointerEvent('pointerup',evtOpts));
        clickEl.dispatchEvent(new MouseEvent('mouseup',evtOpts));
        clickEl.dispatchEvent(new MouseEvent('click',evtOpts));
        return {success:true};
      }
      if(action==='type'){
        var typeEl=bridgeInteractiveElements[params.index];
        if(!typeEl)return {success:false,error:'element index '+params.index+' not found'};
        highlightElement(typeEl);
        typeEl.focus();
        if(params.clear){
          // Use native setter for React compatibility
          var nativeSet=Object.getOwnPropertyDescriptor(
            typeEl.tagName==='TEXTAREA'?HTMLTextAreaElement.prototype:HTMLInputElement.prototype,'value'
          );
          if(nativeSet&&nativeSet.set){
            nativeSet.set.call(typeEl,'');
          }else{
            typeEl.value='';
          }
          typeEl.dispatchEvent(new Event('input',{bubbles:true}));
        }
        // Type each character via InputEvent for framework compatibility
        var text=params.text||'';
        for(var ti=0;ti<text.length;ti++){
          typeEl.dispatchEvent(new InputEvent('beforeinput',{bubbles:true,cancelable:true,inputType:'insertText',data:text[ti]}));
          // For React: use native setter
          var ns2=Object.getOwnPropertyDescriptor(
            typeEl.tagName==='TEXTAREA'?HTMLTextAreaElement.prototype:HTMLInputElement.prototype,'value'
          );
          if(ns2&&ns2.set){
            ns2.set.call(typeEl,typeEl.value+text[ti]);
          }else{
            typeEl.value+=text[ti];
          }
          typeEl.dispatchEvent(new InputEvent('input',{bubbles:true,inputType:'insertText',data:text[ti]}));
        }
        typeEl.dispatchEvent(new Event('change',{bubbles:true}));
        return {success:true};
      }
      if(action==='scroll'){
        var px=params.pixels||300;
        var dir=params.direction==='up'?-1:1;
        window.scrollBy(0,dir*px);
        return {success:true};
      }
      if(action==='navigate'){
        var navUrl=params.url;
        // Same-origin check
        if(navUrl.indexOf('http')===0){
          try{
            var nu=new URL(navUrl);
            if(nu.origin!==location.origin)return {success:false,error:'cross-origin navigation not allowed'};
          }catch(e){return {success:false,error:'invalid url'};}
        }
        window.location.href=navUrl;
        return {success:true};
      }
      if(action==='spa-navigate'){
        // SPA navigation without page reload — preserves sessionStorage token.
        // Uses CustomEvent dispatched to window, caught by React's NavigationBridge
        // component which calls useNavigate() internally.
        var spaUrl=params.url;
        if(!spaUrl)return {success:false,error:'url is required'};
        window.dispatchEvent(new CustomEvent('bridge:navigate',{detail:{path:spaUrl}}));
        return {success:true,data:'bridge:navigate dispatched'};
      }
      if(action==='evaluate'){
        var result;
        try{result=eval(params.script);}catch(e){return {success:false,error:e.message};}
        var resultStr;
        try{resultStr=JSON.stringify(result);}catch(e2){resultStr=String(result);}
        if(resultStr&&resultStr.length>10240)resultStr=resultStr.slice(0,10240)+'…(truncated)';
        return {success:true,data:resultStr};
      }
      return {success:false,error:'unknown action: '+action};
    }catch(e){
      return {success:false,error:e.message||String(e)};
    }
  }

  // ── On-Demand Bridge Connection ──
  // Widget does NOT poll by default. It periodically checks a lightweight
  // activation endpoint. Only when an Agent starts a session does the
  // full heartbeat loop begin. This avoids "Bridge 已连接" noise when
  // no Agent is operating.

  var bridgeActive=false;   // true = Agent started a session, poll heartbeat
  var bridgeCheckTimer=null; // lightweight activation check
  var bridgeActiveTimer=null; // full heartbeat poll

  // Lightweight check: is there an active session for this branch? (no body, no state)
  function bridgeCheckActivation(){
    if(!BRIDGE_ENABLED)return;
    fetch(API+'/bridge/check/'+BRANCH_ID)
      .then(function(r){
        if(!r.ok){console.warn('[CDS Bridge] Check returned '+r.status);return null;}
        return r.json();
      })
      .then(function(d){
        if(!d)return;
        if(d.active&&!bridgeActive){
          bridgeActive=true;
          bridgeConnected=true;
          console.log('[CDS Bridge] Activated by Agent');
          renderBridgeIndicator();
          // Start fast polling (500ms interval for quick command delivery)
          bridgePoll();
          bridgeActiveTimer=setInterval(bridgePoll,500);
        }
      })
      .catch(function(e){console.error('[CDS Bridge] Check error:',e);});
  }

  // Fast polling heartbeat (500ms interval via setInterval).
  function bridgePoll(){
    if(!BRIDGE_ENABLED)return;
    if(!bridgeActive)return;
    var state=collectPageState();
    fetch(API+'/bridge/heartbeat',{
      method:'POST',
      headers:{'Content-Type':'application/json'},
      body:JSON.stringify({branchId:BRANCH_ID,state:state})
    })
    .then(function(r){return r.ok?r.json():null;})
    .then(function(d){
      if(!d)return;
      var cmd=d.command;
      if(cmd&&cmd.id&&cmd.action){
        var desc=cmd.description||actionLabel(cmd.action);
        console.log('[CDS Bridge] Executing: '+cmd.action+' — '+desc);
        addOpsStep(cmd.id,cmd.action,desc);
        var targetEl=null;
        if((cmd.action==='click'||cmd.action==='type')&&cmd.params&&cmd.params.index!==undefined){
          targetEl=bridgeInteractiveElements[cmd.params.index]||null;
        }
        // Check for end-session signal
        if(cmd.params&&cmd.params.__end_session){
          updateOpsStep(cmd.id,'done',cmd.params.summary||'');
          addOpsStep('end','snapshot','AI 操作完成');
          updateOpsStep('end','done','');
          // Fully clean up cursor and highlight
          if(aiCursorEl){aiCursorEl.remove();aiCursorEl=null;}
          removeHighlight();
          // Stop active polling
          bridgeActive=false;
          bridgeConnected=false;
          if(bridgeActiveTimer){clearInterval(bridgeActiveTimer);bridgeActiveTimer=null;}
          renderBridgeIndicator();
          // Hide panel after 5s
          setTimeout(function(){opsVisible=false;renderOpsPanel();},5000);
          var endState=collectPageState();
          fetch(API+'/bridge/result',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({branchId:BRANCH_ID,id:cmd.id,success:true,state:endState})}).catch(function(){});
          return;
        }
        // For navigate: send result BEFORE executing (page reload will destroy Widget)
        if(cmd.action==='navigate'){
          var preState=collectPageState();
          updateOpsStep(cmd.id,'done','');
          fetch(API+'/bridge/result',{
            method:'POST',
            headers:{'Content-Type':'application/json'},
            body:JSON.stringify({branchId:BRANCH_ID,id:cmd.id,success:true,state:preState})
          }).then(function(){
            executeAction('navigate',cmd.params||{});
          }).catch(function(){
            executeAction('navigate',cmd.params||{});
          });
          return;
        }
        // For all other actions: animate cursor → highlight → execute
        executeWithAnimation(targetEl,cmd.action,cmd.params||{},function(result){
          if(!result.success){
            updateOpsStep(cmd.id,'error',result.error||'');
          }
          var delay=(cmd.action==='spa-navigate')?1500:300;
          setTimeout(function(){
            if(result.success)updateOpsStep(cmd.id,'done','');
            var newState=collectPageState();
            fetch(API+'/bridge/result',{
              method:'POST',
              headers:{'Content-Type':'application/json'},
              body:JSON.stringify({branchId:BRANCH_ID,id:cmd.id,success:result.success,error:result.error||undefined,data:result.data||undefined,state:newState})
            }).catch(function(){});
          },delay);
        });
      }
    })
    .catch(function(){
      if(bridgeConnected){
        bridgeConnected=false;
        renderBridgeIndicator();
      }
    });
  }

  // Start lightweight activation check every 10s (very low overhead, no body).
  // Disabled by default: Bridge HTTP polling is retained but opt-in only.
  try{
    if(BRIDGE_ENABLED){
    bridgeCheckTimer=setInterval(bridgeCheckActivation,10000);
    // First check after 2s (give page time to settle)
    setTimeout(bridgeCheckActivation,2000);
    // Also try immediately (in case 2s is too early and an error suppresses it)
    setTimeout(function(){
      try{bridgeCheckActivation();}catch(e){console.error('[CDS Bridge] Activation check error:',e);}
    },5000);
    console.log('[CDS Bridge] Initialization complete, check interval started');
    }
  }catch(e){
    console.error('[CDS Bridge] Failed to initialize:',e);
  }

  // ── Page change detection ──
  // When URL changes (SPA navigation), trigger an immediate poll to update server
  var bridgeLastUrl=location.href;
  function checkUrlChange(){
    if(location.href!==bridgeLastUrl){
      bridgeLastUrl=location.href;
      checkSiteSignIn();
      // Re-extract DOM for new page and send heartbeat immediately
      if(bridgeActive){
        setTimeout(bridgePoll,500);
      }
    }
  }
  setInterval(checkUrlChange,1000);
  window.addEventListener('popstate',function(){
    setTimeout(checkUrlChange,300);
  });

  // ── Bridge status indicator ──
  // Small dot on the CDS badge showing bridge connection status
  function renderBridgeIndicator(){
    var existing=document.getElementById('cds-bridge-indicator');
    if(existing)existing.remove();
    if(!bridgeConnected)return;
    var dot=document.createElement('span');
    dot.id='cds-bridge-indicator';
    dot.title='Page Agent Bridge 已连接';
    dot.style.cssText='width:6px;height:6px;border-radius:50%;background:#60a5fa;box-shadow:0 0 6px #60a5fa;flex-shrink:0;animation:cds-blink 2s ease-in-out infinite';
    var badge=root.querySelector('.cds-badge');
    if(badge)badge.insertBefore(dot,badge.firstChild);
  }

  // ── Navigate Request Polling ──
  // Widget polls CDS for pending navigation requests from agents
  function pollNavigateRequests(){
    if(!BRIDGE_ENABLED)return;
    fetch(API+'/bridge/navigate-requests/'+BRANCH_ID)
      .then(function(r){return r.ok?r.json():{};})
      .then(function(d){
        var reqs=(d&&d.requests)||[];
        if(reqs.length>0&&!bridgeNavRequest&&!bridgeHandshakeRequest){
          bridgeNavRequest=reqs[0];
          renderNavRequest();
        }
      })
      .catch(function(){});
  }
  if(BRIDGE_ENABLED){
    bridgeNavPollTimer=setInterval(pollNavigateRequests,10000);
  }

  // ── Handshake Request Polling ──
  // Widget polls CDS for pending handshake requests from AI.
  // User must click "同意" to approve and auto-activate Bridge session.
  var bridgeHandshakeRequest=null;
  function pollHandshakeRequests(){
    if(!BRIDGE_ENABLED)return;
    fetch(API+'/bridge/handshake-requests/'+BRANCH_ID)
      .then(function(r){return r.ok?r.json():{};})
      .then(function(d){
        var reqs=(d&&d.requests)||[];
        if(reqs.length>0&&!bridgeHandshakeRequest&&!bridgeNavRequest){
          bridgeHandshakeRequest=reqs[0];
          renderHandshakeRequest();
        }
      })
      .catch(function(){});
  }
  // Poll every 3s (faster than nav because user expects quick response to their chat)
  if(BRIDGE_ENABLED){
    setInterval(pollHandshakeRequests,3000);
    setTimeout(pollHandshakeRequests,500);
  }

  function requestCard(spec){
    var card=cdsDialogs.card(spec);
    var panel=card.box;
    panel.setAttribute('role','dialog');
    panel.style.cssText='position:fixed;z-index:99999;width:24.8em;max-height:calc(100dvh - 24px);overflow:auto';
    document.body.appendChild(panel);
    var rect=panel.getBoundingClientRect();
    panel.style.left=Math.max(12,Math.min(pos.x,innerWidth-rect.width-12))+'px';
    var bottom=pos.y+46;
    panel.style.bottom=Math.max(12,Math.min(bottom,innerHeight-rect.height-12))+'px';
    return card;
  }

  function renderHandshakeRequest(){
    var existing=document.getElementById('cds-handshake-request');
    if(existing)existing.remove();
    if(!bridgeHandshakeRequest)return;

    var r=bridgeHandshakeRequest;
    var card=requestCard({id:'cds-handshake-request',title:(r.agentName||'AI')+' 请求操作此页面',
      description:'同意后，AI 可以查看和操作当前页面。',detail:r.reason,accept:'同意',cancel:'拒绝'});
    var panel=card.box,approveBtn=card.accept,rejectBtn=card.cancel;
    approveBtn.id='cds-handshake-approve';
    rejectBtn.id='cds-handshake-reject';
    function respond(allow){
      if(bridgeHandshakeRequest!==r||approveBtn.disabled)return;
      var action=allow?approveBtn:rejectBtn;
      var original=action.textContent;
      action.textContent=allow?'连接中…':'拒绝中…';
      action.setAttribute('aria-busy','true');
      approveBtn.disabled=rejectBtn.disabled=true;
      fetch(API+'/bridge/handshake-requests/'+r.id+(allow?'/approve':'/reject'),{method:'POST'})
        .then(function(res){
          if(!res.ok)throw Error('request failed');
          return allow?res.json():{success:true};
        })
        .then(function(d){
          if(bridgeHandshakeRequest!==r)return;
          if(!d||!d.success)throw Error('request expired');
          bridgeHandshakeRequest=null;
          panel.remove();
          if(allow){
            showHandshakeToast('已授权 AI 操作此页面','#60a5fa');
            setTimeout(bridgeCheckActivation,300);
          }else{
            showHandshakeToast('已拒绝 AI 操作请求','#8b949e');
          }
        })
        .catch(function(){
          if(bridgeHandshakeRequest!==r)return;
          action.textContent=original;
          action.removeAttribute('aria-busy');
          approveBtn.disabled=rejectBtn.disabled=false;
          showHandshakeToast('未能确认操作结果，请检查连接后重试。','#ff8a80');
        });
    }
    approveBtn.onclick=function(){respond(true);};
    rejectBtn.onclick=function(){respond(false);};

    // Auto-dismiss after 2min
    setTimeout(function(){
      if(bridgeHandshakeRequest&&bridgeHandshakeRequest.id===r.id){
        bridgeHandshakeRequest=null;
        panel.remove();
      }
    },120000);
  }

  function showHandshakeToast(text,color){
    var t=document.createElement('div');
    t.setAttribute('data-page-agent-ignore','');
    t.style.cssText='position:fixed;left:'+pos.x+'px;bottom:'+(pos.y+42)+'px;z-index:99999;padding:8px 12px;border-radius:8px;background:rgba(22,27,34,0.95);backdrop-filter:blur(12px);border:1px solid '+color+';box-shadow:0 4px 20px rgba(0,0,0,0.4);font-family:ui-monospace,SFMono-Regular,"SF Mono",Menlo,monospace;font-size:11px;font-weight:600;color:'+color+'';
    t.innerText=text;
    document.body.appendChild(t);
    setTimeout(function(){t.style.opacity='0';t.style.transition='opacity 0.3s';setTimeout(function(){t.remove();},300);},2500);
  }

  function renderNavRequest(){
    var existing=document.getElementById('cds-nav-request');
    if(existing)existing.remove();
    if(!bridgeNavRequest)return;

    var r=bridgeNavRequest;
    var card=requestCard({id:'cds-nav-request',title:'AI 请求打开页面',description:r.reason,
      detail:r.url,accept:'打开页面',cancel:'拒绝'});
    card.accept.id='cds-nav-open';
    card.cancel.id='cds-nav-dismiss';
    function dismiss(){
      if(bridgeNavRequest!==r)return false;
      bridgeNavRequest=null;
      card.box.remove();
      fetch(API+'/bridge/navigate-requests/'+r.id+'/dismiss',{method:'POST'}).catch(function(){});
      return true;
    }
    card.accept.onclick=function(){
      if(dismiss())window.location.href=r.url;
    };
    card.cancel.onclick=dismiss;
    setTimeout(dismiss,30000);
  }

  // ── 每分支不同 favicon：同一应用的多个分支预览开多标签时，靠彩色字母图标一眼区分
  //    （原 favicon 全一样分不清）。颜色由分支名 hash 出 hue，字母取分支尾巴前两位。
  //    SPA 可能后续覆写 favicon，故定时轻量重申。──
  function setBranchFavicon(){
    try{
      var s=(BRANCH_NAME&&BRANCH_NAME.indexOf('/')>=0?BRANCH_NAME.slice(BRANCH_NAME.lastIndexOf('/')+1):BRANCH_NAME)||'cds';
      var h=0; for(var i=0;i<s.length;i++){h=(h*31+s.charCodeAt(i))>>>0;}
      var hue=h%360;
      var initials=(s.replace(/[^a-zA-Z0-9]/g,'').slice(0,2)||'cd').toUpperCase();
      var svg='<svg xmlns="http://www.w3.org/2000/svg" width="32" height="32">'
        +'<rect width="32" height="32" rx="7" fill="hsl('+hue+',62%,46%)"/>'
        +'<text x="16" y="22" font-family="ui-monospace,Menlo,monospace" font-size="15" font-weight="700" text-anchor="middle" fill="#fff">'+initials+'</text></svg>';
      var uri='data:image/svg+xml,'+encodeURIComponent(svg);
      var head=document.head||document.getElementsByTagName('head')[0];
      if(!head)return;
      var existing=head.querySelectorAll('link[rel~="icon"]');
      for(var j=0;j<existing.length;j++){ if(existing[j].getAttribute('data-cds-favicon')===null) existing[j].parentNode.removeChild(existing[j]); }
      var link=head.querySelector('link[data-cds-favicon]');
      if(!link){ link=document.createElement('link'); link.setAttribute('rel','icon'); link.setAttribute('type','image/svg+xml'); link.setAttribute('data-cds-favicon',''); head.appendChild(link); }
      if(link.getAttribute('href')!==uri) link.setAttribute('href',uri);
    }catch(e){}
  }
  setBranchFavicon();
  setInterval(setBranchFavicon, 3000);

  // ── Initial: defer badge paint until the first branch read selects the renderer ──
  render();
  scheduleMobileCompact(4000);
  initBranchStream();
  fetchBranchInfo();
  initAiStream();
})();
`;
}
