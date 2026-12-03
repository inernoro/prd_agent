import type { IncomingMessage } from 'node:http';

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
  const mobileIdleBadge = '#cds-widget .cds-badge:not(:is(.cds-badge--compact,.is-expanded,.is-syncing,.is-sync-success,.is-sync-error))';

  return `
<script data-cds-widget>
(function(){
  if(document.querySelector('[data-cds-widget-root]'))return;

  var BRANCH_ID='${safeId}';
  var BRANCH_NAME='${safeName}';
  var API='/_cds/api';
  var BRIDGE_ENABLED=${bridgeEnabled ? 'true' : 'false'};
  var DEPLOY_MODE_LABEL='${safeMode}';
  var HOSTED_CDS=${hostedCds ? 'true' : 'false'};

  // ── Styles ──
  var css=document.createElement('style');
  css.textContent=\`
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
    #cds-widget{--cds-safe-top:env(safe-area-inset-top,0px);--cds-safe-right:env(safe-area-inset-right,0px);--cds-safe-bottom:env(safe-area-inset-bottom,0px);--cds-safe-left:env(safe-area-inset-left,0px);position:fixed;left:12px;bottom:12px;z-index:99999;font-family:ui-monospace,SFMono-Regular,"SF Mono",Menlo,monospace;color:#e2e8f0;user-select:none;font-size:12px}
    #cds-widget *{box-sizing:border-box}
    #cds-widget:not([data-cds-connection="connected"]) .cds-badge{background:rgba(130,95,25,.9);border-color:rgba(240,136,62,.5)}
    #cds-widget .cds-badge{position:relative;display:inline-flex;flex-direction:column;align-items:stretch;padding:5px 10px;border-radius:8px;background:rgba(35,134,54,0.85);backdrop-filter:blur(8px);border:1px solid rgba(63,185,80,0.3);box-shadow:0 2px 8px rgba(0,0,0,0.25);cursor:grab;line-height:1;overflow:hidden;transition:background .22s ease,border-color .22s ease,box-shadow .22s ease}
    #cds-widget .cds-badge:active{cursor:grabbing}
    #cds-widget .cds-badge::before{content:'';position:absolute;inset:0;pointer-events:none;opacity:0}
    #cds-widget .cds-badge.is-syncing{background:rgba(17,24,39,0.94);border-color:rgba(148,163,184,0.4);box-shadow:0 8px 24px rgba(15,23,42,0.35),inset 0 1px 0 rgba(255,255,255,0.05)}
    #cds-widget .cds-badge.is-syncing::before{opacity:1;background:linear-gradient(120deg,transparent 0%,rgba(255,255,255,0.1) 42%,transparent 72%);animation:cds-sync-sweep 1.7s ease-in-out infinite}
    #cds-widget .cds-badge.is-sync-success{background:rgba(19,41,28,0.95);border-color:rgba(63,185,80,0.45)}
    #cds-widget .cds-badge.is-sync-error{background:rgba(52,23,27,0.95);border-color:rgba(248,81,73,0.45)}
    #cds-widget .cds-badge.is-hosted-cds{background:rgba(12,46,30,0.96);border-color:rgba(74,222,128,0.34);box-shadow:0 2px 10px rgba(0,0,0,0.35),inset 0 1px 0 rgba(255,255,255,0.05)}
    #cds-widget .cds-badge.is-hosted-cds .cds-sha{background:rgba(74,222,128,0.14);border-color:rgba(74,222,128,0.32);color:#dcfce7}
    #cds-widget .cds-hosted-label{font-size:10px;font-weight:700;letter-spacing:0.06em;padding:2px 6px;border-radius:4px;background:rgba(74,222,128,0.16);border:1px solid rgba(74,222,128,0.34);color:#bbf7d0;white-space:nowrap}
    #cds-widget .cds-hosted-note{font-size:10px;color:#86efac;opacity:0.85;white-space:nowrap}
    #cds-widget .cds-hosted-panel-note{margin-top:2px;padding:6px 8px;border-radius:6px;background:rgba(74,222,128,0.08);border:1px solid rgba(74,222,128,0.22);font-size:10px;line-height:1.5;color:#bbf7d0}
    #cds-widget .cds-badge-main{position:relative;z-index:1;display:flex;align-items:center;gap:6px}
    #cds-widget .cds-badge.cds-badge--compact{--cds-ring-edge:#f0fbff;--cds-ring-blue:#8cb9ff;--cds-ring-violet:#b5a6fb;--cds-ring-halo:rgba(100,165,255,0.28);width:44px;height:44px;padding:0;border:0;border-radius:50%;overflow:visible;background:transparent;backdrop-filter:none;box-shadow:none}
    [data-theme="light"] #cds-widget .cds-badge.cds-badge--compact{--cds-ring-edge:#46629f;--cds-ring-blue:#286cbb;--cds-ring-violet:#6560a9;--cds-ring-halo:rgba(66,109,180,0.20)}
    #cds-widget .cds-badge--compact .cds-ring-button{position:relative;width:44px;height:44px;border-radius:50%;padding:0;opacity:1}
    #cds-widget .cds-ring-outline{position:absolute;inset:0;pointer-events:none}
    #cds-widget .cds-ring-outline::before,#cds-widget .cds-ring-outline::after{content:'';position:absolute;inset:4px;border-radius:50%}
    #cds-widget .cds-ring-outline::before{background:conic-gradient(from 195deg,var(--cds-ring-blue),var(--cds-ring-edge) 34%,var(--cds-ring-edge) 58%,var(--cds-ring-violet) 82%,var(--cds-ring-blue));mask:radial-gradient(farthest-side,transparent calc(100% - 5px),#000 calc(100% - 4px))}
    #cds-widget .cds-ring-outline::after{box-shadow:0 0 0 3px color-mix(in srgb,var(--cds-ring-halo) 48%,transparent),0 0 12px var(--cds-ring-halo);transition:box-shadow .18s ease}
    #cds-widget .cds-ring-button:hover .cds-ring-outline::after{box-shadow:0 0 0 4px var(--cds-ring-halo),0 0 16px var(--cds-ring-halo)}
    #cds-widget .cds-collapse-ghost{position:fixed;pointer-events:none;transform-origin:bottom left}
    @media (prefers-reduced-motion:reduce){#cds-widget .cds-ring-outline::after{transition:none}}
    #cds-widget .cds-badge-icon{display:inline-flex;align-items:center;justify-content:center;flex-shrink:0}
    #cds-widget .cds-badge.is-syncing .cds-badge-icon svg{animation:cds-spin .95s linear infinite}
    #cds-widget .cds-branch{max-width:200px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
    #cds-widget .cds-tag{font-size:10px;padding:1px 5px;border-radius:4px;background:rgba(255,255,255,0.15);margin-left:2px}
    #cds-widget .cds-sha{font-size:11.5px;font-weight:600;padding:2px 8px;border-radius:5px;background:rgba(56,139,253,0.18);color:#dbeafe;font-family:ui-monospace,SFMono-Regular,monospace;letter-spacing:0.6px;border:1px solid rgba(56,139,253,0.32)}
    #cds-widget .cds-mode{font-size:10.5px;font-weight:600;padding:1px 6px;border-radius:5px;letter-spacing:0.3px;background:rgba(255,255,255,0.12);color:#e6edf3}
    #cds-widget .cds-mode.fast{background:rgba(34,197,94,0.20);color:#86efac;border:1px solid rgba(34,197,94,0.36)}
    #cds-widget .cds-mode.source{background:rgba(245,158,11,0.20);color:#fcd34d;border:1px solid rgba(245,158,11,0.36)}
    #cds-widget .cds-sync-chip{display:inline-flex;align-items:center;gap:5px;padding:1px 7px;border-radius:999px;border:1px solid rgba(255,255,255,0.12);background:rgba(255,255,255,0.12);font-size:9px;color:#f8fafc;letter-spacing:0.2px}
    #cds-widget .cds-sync-chip.done{background:rgba(63,185,80,0.16);border-color:rgba(63,185,80,0.34);color:#bef3c0}
    #cds-widget .cds-sync-chip.error{background:rgba(248,81,73,0.18);border-color:rgba(248,81,73,0.34);color:#ffb4ae}
    #cds-widget .cds-sync-chip .cds-spinner{width:8px;height:8px;border-width:1.5px}
    #cds-widget .cds-sync-rail{position:absolute;left:0;right:0;bottom:0;height:2px;background:rgba(255,255,255,0.08);overflow:hidden}
    #cds-widget .cds-sync-rail span{display:block;height:100%;width:0;background:linear-gradient(90deg,#e5e7eb 0%,#93c5fd 45%,#3fb950 100%);box-shadow:0 0 10px rgba(147,197,253,0.5);transition:width .24s ease}
    #cds-widget .cds-badge.is-sync-error .cds-sync-rail span{background:linear-gradient(90deg,#fecaca 0%,#f87171 100%);box-shadow:0 0 10px rgba(248,81,73,0.45)}
    #cds-widget .cds-status-row{display:flex;align-items:center;gap:6px;margin-bottom:4px}
    #cds-widget .cds-status-dot{width:7px;height:7px;border-radius:50%;flex-shrink:0}
    #cds-widget .cds-status-dot.cds-status-blink{animation:cds-blink 1.5s ease-in-out infinite;box-shadow:0 0 6px currentColor}
    @keyframes cds-blink{0%,100%{opacity:1}50%{opacity:0.3}}
    #cds-widget .cds-commit-sha{font-size:12px;font-weight:600;padding:2px 8px;border-radius:5px;background:rgba(56,139,253,0.18);color:#dbeafe;font-family:ui-monospace,SFMono-Regular,monospace;letter-spacing:0.6px;border:1px solid rgba(56,139,253,0.32);margin-left:auto;flex-shrink:0}
    #cds-widget .cds-commit-msg{font-size:10px;color:#8b949e;margin-bottom:6px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;max-width:100%}
    #cds-widget button{display:flex;align-items:center;justify-content:center;padding:2px;border-radius:4px;border:none;background:transparent;color:inherit;cursor:pointer;opacity:0.6}
    #cds-widget button:hover{opacity:1}
    #cds-widget button:focus-visible{outline:2px solid #93c5fd;outline-offset:2px;opacity:1}
    #cds-widget .cds-panel{margin-bottom:4px;padding:10px 12px;border-radius:8px;background:rgba(22,27,34,0.95);backdrop-filter:blur(12px);border:1px solid rgba(63,185,80,0.3);box-shadow:0 4px 16px rgba(0,0,0,0.4);min-width:260px;width:max-content;max-width:min(480px,calc(100vw - 40px));overflow:hidden}
    #cds-widget .cds-panel-header{display:flex;min-height:36px;align-items:center;justify-content:space-between;gap:12px;margin:-6px -6px 8px;padding:2px 2px 8px 6px;border-bottom:1px solid rgba(148,163,184,0.16)}
    #cds-widget .cds-panel-title{font-size:11px;font-weight:600;color:#f8fafc}
    #cds-widget .cds-panel-close{width:36px;height:36px;flex-shrink:0;border:1px solid rgba(148,163,184,0.22);background:rgba(255,255,255,0.04)}
    #cds-widget .cds-badge-actions{display:flex;align-items:stretch;width:max-content}
    #cds-widget .cds-badge-actions.has-site-login{--cds-badge-radius:8px;--cds-login-surface:#1c2925;--cds-login-hover:#263a31;--cds-login-border:#3c5348;--cds-login-text:#eef5f1;--cds-login-icon:#a9d8be;border-radius:var(--cds-badge-radius);box-shadow:0 2px 8px rgba(0,0,0,0.25)}
    [data-theme="light"] #cds-widget .cds-badge-actions.has-site-login{--cds-login-surface:#f2f7f4;--cds-login-hover:#e3efe7;--cds-login-border:#b9cfc0;--cds-login-text:#203e2e;--cds-login-icon:#397651}
    #cds-widget .cds-badge-actions.has-site-login .cds-badge:not(.cds-badge--compact){min-height:36px;justify-content:center;border-radius:var(--cds-badge-radius) 0 0 var(--cds-badge-radius);box-shadow:none;border-right:0}
    #cds-widget .cds-login-button{flex-shrink:0;gap:5px;padding:0 11px;border:1px solid var(--cds-login-border);border-radius:0 var(--cds-badge-radius) var(--cds-badge-radius) 0;background:var(--cds-login-surface);color:var(--cds-login-text);font:600 12px system-ui,sans-serif;white-space:nowrap;opacity:1}
    #cds-widget .cds-login-button:hover{background:var(--cds-login-hover)}
    #cds-widget .cds-login-button svg{width:16px;height:16px;flex-shrink:0;color:var(--cds-login-icon)}
    #cds-widget .cds-badge-actions.has-site-login.is-compact{align-items:center;gap:8px;box-shadow:none}
    #cds-widget .is-compact .cds-login-button{min-height:36px;border-radius:var(--cds-badge-radius)}
    #cds-widget .cds-sync-panel{margin-bottom:8px;padding:7px 8px 8px;border-radius:7px;background:rgba(255,255,255,0.03);border:1px solid rgba(148,163,184,0.16)}
    #cds-widget .cds-sync-panel.done{background:rgba(63,185,80,0.06);border-color:rgba(63,185,80,0.26)}
    #cds-widget .cds-sync-panel.error{background:rgba(248,81,73,0.06);border-color:rgba(248,81,73,0.26)}
    #cds-widget .cds-sync-panel-head{display:flex;align-items:center;gap:6px;margin-bottom:6px;font-size:10px;color:#cbd5e1}
    #cds-widget .cds-sync-panel-head strong{color:#f8fafc;font-weight:600}
    #cds-widget .cds-sync-percent{margin-left:auto;color:#e2e8f0}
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
    #cds-log-modal-overlay{position:fixed;inset:0;z-index:100000;background:rgba(0,0,0,0.6);backdrop-filter:blur(4px);display:flex;align-items:center;justify-content:center;font-family:ui-monospace,SFMono-Regular,"SF Mono",Menlo,monospace}
    #cds-log-modal{width:min(720px,calc(100vw - 48px));max-height:calc(100vh - 80px);border-radius:12px;background:#161b22;border:1px solid #30363d;box-shadow:0 8px 32px rgba(0,0,0,0.5);display:flex;flex-direction:column;overflow:hidden;color:#e2e8f0;font-size:12px}
    #cds-log-modal .cds-log-modal-header{display:flex;align-items:center;justify-content:space-between;padding:10px 14px;border-bottom:1px solid #30363d;flex-shrink:0}
    #cds-log-modal .cds-log-modal-title{font-size:13px;font-weight:600;color:#e2e8f0}
    #cds-log-modal .cds-log-modal-actions{display:flex;align-items:center;gap:6px}
    #cds-log-modal .cds-log-modal-btn{display:flex;align-items:center;gap:4px;padding:4px 10px;border-radius:6px;border:1px solid #30363d;background:#21262d;color:#c9d1d9;font-size:11px;cursor:pointer;font-family:inherit;white-space:nowrap}
    #cds-log-modal .cds-log-modal-btn:hover{border-color:#58a6ff;color:#58a6ff}
    #cds-log-modal .cds-log-modal-btn.copied{border-color:#3fb950;color:#3fb950}
    #cds-log-modal .cds-log-modal-body{flex:1;overflow-y:auto;padding:10px 14px;font-size:11px;line-height:1.6;white-space:pre-wrap;word-break:break-all;color:#8b949e;user-select:text;-webkit-user-select:text}
    #cds-widget .cds-mode-row{display:flex;align-items:center;gap:4px;margin-bottom:6px}
    #cds-widget .cds-mode-label{font-size:10px;color:#8b949e;flex-shrink:0}
    #cds-widget .cds-mode-select{font-size:10px;padding:2px 4px;border-radius:4px;border:1px solid #30363d;background:#161b22;color:#c9d1d9;cursor:pointer;flex:1;min-width:0}
    #cds-widget .cds-mode-select:hover{border-color:#58a6ff}
    #cds-widget .cds-mode-select:focus{outline:none;border-color:#58a6ff}
    @media (max-width:640px){
      #cds-widget{width:max-content;max-width:calc(100vw - 24px)}
      #cds-widget .cds-badge{max-width:calc(100vw - 24px);padding:4px 6px}
      #cds-widget .cds-badge-actions.has-site-login{--cds-badge-radius:12px}
      #cds-widget .is-compact .cds-login-button{min-height:44px}
      ${mobileIdleBadge}{width:44px;height:44px;min-width:44px;max-width:44px;padding:0;border-radius:12px}
      ${mobileIdleBadge} .cds-badge-main{width:100%;height:100%;justify-content:center;gap:0}
      ${mobileIdleBadge} .cds-badge-main>:not(button[data-action="toggle"]){display:none}
      ${mobileIdleBadge} button[data-action="toggle"]{width:44px;height:44px;padding:0;opacity:1}
      #cds-widget .cds-branch,#cds-widget .cds-mode,#cds-widget .cds-tag{display:none}
      #cds-widget .cds-hosted-label,#cds-widget .cds-hosted-note{display:none}
      #cds-widget .cds-panel{width:calc(100vw - 24px);min-width:min(260px,calc(100vw - 24px));max-width:calc(100vw - 24px);max-height:calc(100vh - 176px);overflow-x:hidden;overflow-y:auto;overscroll-behavior:contain}
      #cds-widget .cds-panel-header{position:sticky;top:-10px;z-index:2;background:rgba(22,27,34,0.98)}
      #cds-widget .cds-panel-close{width:44px;height:44px}
      #cds-widget button{min-width:44px;min-height:44px}
      #cds-widget .cds-deploy-btn{min-width:0}
      #cds-widget .cds-mode-select{min-height:44px}
    }
    #cds-widget .cds-spinner{display:inline-block;width:11px;height:11px;border:2px solid #30363d;border-top-color:#58a6ff;border-radius:50%;animation:cds-spin .8s linear infinite;flex-shrink:0}
    #cds-widget .cds-step{display:flex;align-items:center;gap:4px;font-size:10px;color:#8b949e}
    #cds-widget .cds-step.done{color:#3fb950}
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

  // ── State ──
  var expanded=false;
  var siteLoginEntry;
  var siteSignInEnabled=false;
  var siteSignInCheck=0;
  // 手机上整条徽章压在业务内容上（2026-09-14 稳定冒烟：移动首页底部被分支状态条遮挡）。
  // 窄屏闲置后自动收起，桌面端由用户主动收起。
  var compact=false;
  var compactTimer=null;
  var deploying=false;
  var deployProfileId=null;
  var profiles=[];
  var branchStatus='';
  var branchConnectionState='connecting';
  var commitSha='${safeSha}';
  var commitMsg='';
  var branchTags=[];
  var steps=[];
  var resultMsg='';
  var resultOk=true;
  var logProfileId=null;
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
  var aiBadgeEl=null;

  function endAiSession(){
    var btn=aiBadgeEl&&aiBadgeEl.querySelector('.cds-ai-badge-stop');
    if(btn){btn.disabled=true;btn.textContent='结束中…';}
    fetch(API+'/bridge/end-session',{
      method:'POST',
      headers:{'Content-Type':'application/json'},
      credentials:'same-origin',
      body:JSON.stringify({branchId:BRANCH_ID,summary:'用户在预览页手动结束 AI 操控'}),
    }).then(function(){
      // 立刻隐藏，不等 SSE 推送 ttl 过期
      aiLastSeen=0;aiOccupant=null;
      updateAiOverlay();
    }).catch(function(err){
      if(btn){btn.disabled=false;btn.innerHTML=ICON_X+' 结束';}
      console.error('[cds-widget] end-session failed:',err);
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
          var t=e.target;
          if(t&&t.classList&&t.classList.contains('cds-ai-badge-stop')){
            e.preventDefault();e.stopPropagation();
            if(confirm('确定要结束 AI 操控？\\n\\n这会立刻关闭 Bridge session，正在执行的 AI 命令将无法再操作本页。')){
              endAiSession();
            }
          }
        });
      }
      var label='AI 操控中'+(aiOccupant!=='AI'?' · '+aiOccupant:'');
      aiBadgeEl.innerHTML='<span class="cds-ai-badge-dot"></span><span>'+label+'</span><button class="cds-ai-badge-stop" title="结束 AI 对本页的操控">'+ICON_X+' 结束</button>';
    }else{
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
    branchInfoFetchSequence++;
    if(branchInfoFetchTimer){clearTimeout(branchInfoFetchTimer);branchInfoFetchTimer=null;}
  }

  function queueBranchInfoRefresh(delay){
    if(branchInfoFetchTimer)clearTimeout(branchInfoFetchTimer);
    branchInfoFetchTimer=setTimeout(function(){
      branchInfoFetchTimer=null;
      fetchBranchInfo();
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
    if(branchStreamRetryTimer){clearTimeout(branchStreamRetryTimer);branchStreamRetryTimer=null;}
    if(branchEventSource)branchEventSource.close();
    var source;
    try{source=new EventSource(API+'/branches/stream');}catch(e){branchEventSource=null;return;}
    branchEventSource=source;
    source.addEventListener('cds.transport',function(msg){
      if(branchEventSource!==source)return;
      try{
        var transport=JSON.parse(msg.data);
        if(transport.state!=='connected')invalidateBranchInfoRefresh();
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
        if(evt.source==='github-webhook'){
          activateSync(14,'收到 GitHub 更新，正在刷新预览',branch.githubCommitSha||'');
          queueBranchInfoRefresh(900);
        }else{
          render();
        }
      }catch(e){}
    });

    source.addEventListener('branch.updated',function(msg){
      if(branchEventSource!==source)return;
      try{
        var evt=JSON.parse(msg.data);
        if(!evt||evt.branchId!==BRANCH_ID)return;
        var patch=evt.patch||{};
        if(patch.tags)branchTags=patch.tags;
        if(patch.githubCommitSha||patch.githubRepoFullName){
          activateSync(16,'收到 GitHub 更新，正在刷新预览',patch.githubCommitSha||'');
          queueBranchInfoRefresh(900);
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
        finishSync(false,'分支已被移除');
      }catch(e){}
    });

    source.onerror=function(){
      if(branchEventSource!==source)return;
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
    if(!isMobileViewport()||expanded||compact)return;
    compactTimer=setTimeout(function(){
      compactTimer=null;
      if(!isMobileViewport()||expanded||compact)return;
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

  function loginEntry(){
    if(window.top!==window||!/^\\/login\\/?$/.test(location.pathname))return;
    var link=document.querySelector('a[data-cds-login-entry][href]');
    if(link&&link.origin===location.origin)return link.href;
  }

  function checkSiteSignIn(force){
    if(!root.isConnected)return;
    var entry=loginEntry();
    if(entry===siteLoginEntry&&(!force||!entry))return;
    if(entry!==siteLoginEntry&&siteSignInEnabled){
      siteSignInEnabled=false;
      render();
    }
    siteLoginEntry=entry;
    var check=++siteSignInCheck;
    if(!entry)return;
    var signal=AbortSignal.timeout(5000);
    fetch(API+'/hosted-sso/panel/status',{credentials:'omit',cache:'no-store',signal:signal}).then(function(response){
      return response.ok?response.json():null;
    }).then(function(status){
      if(!status||status.enabled!==true||typeof status.sessionCheckUrl!=='string')return null;
      return fetch(status.sessionCheckUrl,{credentials:'include',cache:'no-store',redirect:'error',signal:signal});
    }).then(function(response){
      return response&&response.ok?response.json():null;
    }).catch(function(){return null;}).then(function(status){
      if(!root.isConnected||check!==siteSignInCheck||loginEntry()!==entry)return;
      var enabled=Boolean(status&&status.ready===true);
      if(enabled===siteSignInEnabled)return;
      siteSignInEnabled=enabled;
      render();
    });
  }
  function recheckSiteSignIn(){checkSiteSignIn(true);}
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

  function scheduleWidgetAvoidance(){
    if(avoidanceFrame||!root.isConnected)return;
    avoidanceFrame=requestAnimationFrame(function(){avoidanceFrame=null;avoidSemanticOverlays();});
  }
  var avoidanceObserver=new MutationObserver(function(records){
    if(records.some(function(record){return !root.contains(record.target);})){
      scheduleWidgetAvoidance();
      checkSiteSignIn();
    }
  });
  avoidanceObserver.observe(document.body,{subtree:true,childList:true,characterData:true,attributes:true,attributeFilter:['style','class','hidden','role','aria-live','href','data-cds-login-entry']});
  document.addEventListener('scroll',scheduleWidgetAvoidance,true);
  window.addEventListener('focus',recheckSiteSignIn);
  window.addEventListener('pageshow',recheckSiteSignIn);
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
    var widgetHeight=Math.max(compactMobile?44:50,root.offsetHeight||0);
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
    var animate=!syncState.visible&&typeof widgetContent.animate==='function'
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
    var after=ring.getBoundingClientRect();
    var intoRing='translate('+(after.left-before.left)+'px,'+(after.bottom-before.bottom)+'px) scale('+(after.width/before.width)+','+(after.height/before.height)+')';
    var shrink=ghost.animate([
      {transform:'none',opacity:1},
      {transform:intoRing,opacity:0}
    ],{duration:260,easing:'cubic-bezier(.3,.72,.32,1)'});
    shrink.onfinish=function(){ghost.remove();};
    ring.firstElementChild.animate([{transform:'scale(.76)',opacity:0},{transform:'scale(1)',opacity:1}],
      {duration:205,delay:55,fill:'backwards',easing:'cubic-bezier(.2,.75,.3,1)'});
  }

  // ── Render ──
  function render(){
    var h='';
    var badgeActionsClass='cds-badge-actions'+(siteSignInEnabled?' has-site-login':'');
    var loginButton=siteSignInEnabled?'<button class="cds-login-button" type="button" data-action="site-sign-in">'+ICON_LOGIN+'一键登录</button>':'';
    // 同步（自动更新）进行中或失败时不许缩成圆钮：缩了就看不见转圈、进度轨和失败态，
    // 用户会以为什么都没发生；同步结束（visible 归位）后下一次渲染自然回到紧凑态。
    var compactNow=compact&&!expanded&&!syncState.visible;
    root.setAttribute('data-cds-layout',compactNow?'compact':'full');
    root.setAttribute('data-cds-connection',branchConnectionState);
    var connectionLabel=branchConnectionState==='connected'||branchConnectionState==='connecting'?'':branchConnectionState==='forbidden'?'状态读取无权限':branchConnectionState==='unavailable'?'状态暂不可用':branchConnectionState==='refreshing'?'正在核对状态':'状态重连中';
    if(connectionLabel&&!compactNow)h+='<div role="status" style="color:#f0883e;font-size:11px;padding:3px 0">'+connectionLabel+'，当前信息可能过期</div>';

    if(compactNow){
      h+='<div class="'+badgeActionsClass+' is-compact"><div class="cds-badge cds-badge--compact">';
      h+='<button class="cds-ring-button" type="button" data-action="expand-compact" aria-label="展开 CDS 操纵面板" aria-expanded="false" aria-controls="cds-widget-panel" title="'+BRANCH_NAME+(commitSha?' @ '+shortSha(commitSha):'')+'"><span class="cds-ring-outline" aria-hidden="true"></span></button>';
      h+='</div>'+loginButton+'</div>';
      widgetContent.innerHTML=h;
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
      if(!profiles.length && !branchStatus){
        h+='<div style="color:#8b949e;font-size:11px;padding:4px 0"><span class="cds-spinner"></span> 加载中...</div>';
      }else if(!branchStatus){
        h+='<div style="color:#8b949e;font-size:11px;padding:4px 0">分支 "'+BRANCH_ID+'" 未在 CDS 中注册</div>';
      }else{
        if(syncState.visible){
          var syncPanelClass='cds-sync-panel'+(syncState.phase==='done'?' done':syncState.phase==='error'?' error':'');
          h+='<div class="'+syncPanelClass+'" title="'+syncLabelText().replace(/"/g,'&quot;')+'">';
          h+='<div class="cds-sync-panel-head">';
          if(syncState.phase==='syncing')h+='<span class="cds-spinner" style="width:9px;height:9px;border-width:1.5px"></span>';
          else if(syncState.phase==='done')h+='<span style="color:#3fb950">OK</span>';
          else h+='<span style="color:#f85149">!</span>';
          h+='<strong>'+syncLabelText()+'</strong>';
          h+='<span class="cds-sync-percent">'+Math.round(syncState.progress)+'%</span>';
          h+='</div>';
          h+='<span class="cds-sync-rail"><span style="width:'+Math.max(0,Math.min(100,Math.round(syncState.progress)))+'%"></span></span>';
          h+='</div>';
        }
        var statusColor=connectionLabel?'#8b949e':branchStatus==='running'?'#3fb950':branchStatus==='error'||branchStatus==='stopped'?'#f85149':'#f0883e';
        var statusBlink=!connectionLabel&&branchStatus==='running'?' cds-status-blink':'';
        h+='<div class="cds-status-row">';
        h+='<span style="font-size:11px;color:#8b949e">'+(connectionLabel?'上次状态: ':'状态: ')+'</span>';
        h+='<span class="cds-status-dot'+statusBlink+'" style="background:'+statusColor+'"></span>';
        h+='<span style="font-size:11px;color:'+statusColor+';font-style:italic;font-weight:600">'+branchStatus+'</span>';
        if(commitSha)h+='<span class="cds-commit-sha" title="'+commitSha+'">'+shortSha(commitSha)+'</span>';
        h+='</div>';
        if(commitMsg)h+='<div class="cds-commit-msg" title="'+commitMsg.replace(/"/g,'&quot;')+'">'+commitMsg+'</div>';
        if(HOSTED_CDS){
          h+='<div class="cds-hosted-panel-note">这是 CDS 托管的 CDS 预览实例：由父实例按分支部署，推送新 commit 即自动重建；实例内的部署 / docker 操作已禁用。</div>';
          h+='<div style="display:flex;flex-direction:column;gap:4px;margin-top:6px">';
          for(var hi=0;hi<profiles.length;hi++){
            h+='<div class="cds-deploy-row"><button class="cds-log-btn" data-log-profile="'+profiles[hi].id+'" title="查看 '+profiles[hi].name+' 日志" style="width:auto;padding:0 8px;gap:6px">'+ICON_LOG+' '+profiles[hi].name+' 日志</button></div>';
          }
          h+='</div>';
        }
        // Deploy mode selectors
        for(var mi=0;mi<profiles.length&&!HOSTED_CDS;mi++){
          var mp=profiles[mi];
          if(mp.deployModes&&Object.keys(mp.deployModes).length>0){
            var modes=mp.deployModes;
            var activeMode=mp.activeDeployMode||'';
            h+='<div class="cds-mode-row">';
            h+='<span class="cds-mode-label">'+mp.name+':</span>';
            h+='<select class="cds-mode-select" data-mode-profile="'+mp.id+'">';
            var modeKeys=Object.keys(modes);
            for(var mk=0;mk<modeKeys.length;mk++){
              var mKey=modeKeys[mk];
              var mLabel=modes[mKey].label||mKey;
              var sel=activeMode===mKey?' selected':'';
              h+='<option value="'+mKey+'"'+sel+'>'+mLabel+'</option>';
            }
            h+='</select></div>';
          }
        }
        h+='<div style="display:flex;flex-direction:column;gap:4px">';
        for(var i=0;i<profiles.length&&!HOSTED_CDS;i++){
          var p=profiles[i];
          var modeTag='';
          if(p.activeDeployMode&&p.deployModes&&p.deployModes[p.activeDeployMode]){
            modeTag=' ('+p.deployModes[p.activeDeployMode].label+')';
          }
          var isThis=deploying&&deployProfileId===p.id;
          h+='<div class="cds-deploy-row">';
          h+='<button class="cds-deploy-btn" data-profile="'+p.id+'"'+(deploying?' disabled':'')+' style="opacity:'+(deploying&&!isThis?'0.5':'1')+'">';
          h+=(isThis?'<span class="cds-spinner"></span>':ICON_REFRESH);
          h+=' 更新 '+p.name+modeTag+'</button>';
          h+='<button class="cds-log-btn" data-log-profile="'+p.id+'" title="查看 '+p.name+' 日志">'+ICON_LOG+'</button>';
          h+='</div>';
        }
        if(profiles.length>1&&!HOSTED_CDS){
          var isAll=deploying&&deployProfileId===null;
          h+='<button class="cds-deploy-btn full" data-profile="__all__"'+(deploying?' disabled':'')+' style="opacity:'+(deploying&&deployProfileId!==null?'0.5':'1')+'">';
          h+=(isAll?'<span class="cds-spinner"></span>':ICON_REFRESH);
          h+=' 全量更新</button>';
        }
        h+='</div>';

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

        // Log panel (inline preview + open modal button)
        if(logProfileId){
          var _logPName=logProfileId;
          for(var lpi=0;lpi<profiles.length;lpi++){if(profiles[lpi].id===logProfileId)_logPName=profiles[lpi].name;}
          h+='<div class="cds-log-header"><span>'+_logPName+' 日志</span><div style="display:flex;gap:4px"><button data-action="open-log-modal" title="弹窗查看" style="background:none;border:none;color:#8b949e;cursor:pointer;font-size:12px;padding:2px 4px">'+ICON_EXPAND+'</button><button data-action="close-log" style="background:none;border:none;color:#8b949e;cursor:pointer;font-size:12px;padding:2px 4px">'+ICON_X+'</button></div></div>';
          h+='<div class="cds-log-panel">'+(logLoading?'<span class="cds-spinner"></span> 加载中...':logContent||'(空)')+'</div>';
        }

        // Result
        if(resultMsg){
          h+='<div style="margin-top:6px;font-size:10px;color:'+(resultOk?'#3fb950':'#f85149')+'">'+resultMsg+'</div>';
        }
      }
      h+='</div>';
    }

    // Badge
    var badgeClass='cds-badge';
    if(expanded)badgeClass+=' is-expanded';
    if(HOSTED_CDS)badgeClass+=' is-hosted-cds';
    if(syncState.visible){
      if(syncState.phase==='syncing')badgeClass+=' is-syncing';
      else if(syncState.phase==='done')badgeClass+=' is-sync-success';
      else if(syncState.phase==='error')badgeClass+=' is-sync-error';
    }
    h+='<div class="'+badgeActionsClass+'"><div class="'+badgeClass+'" onmousedown="return false">';
    h+='<div class="cds-badge-main">';
    h+='<span class="cds-badge-icon">'+(syncState.visible&&syncState.phase==='syncing'?ICON_REFRESH:ICON_BRANCH)+'</span>';
    if(HOSTED_CDS)h+='<span class="cds-hosted-label">CDS 托管 CDS</span>';
    // 版本信息放最前（紧跟图标），避免被很长的分支名挤到看不见；sha / 模式各自配色。
    if(commitSha)h+='<span class="cds-sha" title="'+commitSha+'">'+shortSha(commitSha)+'</span>';
    if(DEPLOY_MODE_LABEL)h+='<span class="cds-mode'+(DEPLOY_MODE_LABEL==='极速'?' fast':' source')+'">'+DEPLOY_MODE_LABEL+'</span>';
    h+='<span class="cds-branch">'+BRANCH_NAME+'</span>';
    if(HOSTED_CDS)h+='<span class="cds-hosted-note">部署 / docker 已禁用</span>';
    if(syncState.visible){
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
    if(syncState.visible)h+='<span class="cds-sync-rail"><span style="width:'+Math.max(0,Math.min(100,Math.round(syncState.progress)))+'%"></span></span>';
    h+='</div>'+loginButton+'</div>';

    widgetContent.innerHTML=h;
    setWidgetPosition(pos.x,pos.y);

    // Attach drag to badge bar
    var badge=root.querySelector('.cds-badge');
    if(badge)badge.addEventListener('mousedown',onMouseDown);

    // Render log modal
    renderLogModal();
  }

  function renderLogModal(){
    var existing=document.getElementById('cds-log-modal-overlay');
    if(!logModalOpen){
      if(existing)existing.remove();
      return;
    }
    var overlay=existing||document.createElement('div');
    overlay.id='cds-log-modal-overlay';
    var mh='<div id="cds-log-modal">';
    mh+='<div class="cds-log-modal-header">';
    mh+='<span class="cds-log-modal-title">'+logModalProfileName+' 日志</span>';
    mh+='<div class="cds-log-modal-actions">';
    mh+='<button class="cds-log-modal-btn" data-action="copy-log">'+ICON_COPY+' 复制全部</button>';
    mh+='<button class="cds-log-modal-btn" data-action="close-log-modal">'+ICON_X+'</button>';
    mh+='</div></div>';
    mh+='<div class="cds-log-modal-body">'+(logModalContent||'(空)')+'</div>';
    mh+='</div>';
    overlay.innerHTML=mh;
    if(!existing){
      overlay.addEventListener('click',function(e){
        if(e.target===overlay){logModalOpen=false;renderLogModal();}
        var btn=e.target.closest('button');
        if(!btn)return;
        var act=btn.getAttribute('data-action');
        if(act==='close-log-modal'){logModalOpen=false;renderLogModal();}
        if(act==='copy-log'){
          var text=logModalContent||'';
          if(navigator.clipboard&&navigator.clipboard.writeText){
            navigator.clipboard.writeText(text).then(function(){
              btn.classList.add('copied');
              btn.innerHTML=ICON_COPY+' 已复制';
              setTimeout(function(){btn.classList.remove('copied');btn.innerHTML=ICON_COPY+' 复制全部';},1500);
            });
          }else{
            var ta=document.createElement('textarea');
            ta.value=text;ta.style.cssText='position:fixed;left:-9999px';
            document.body.appendChild(ta);ta.select();document.execCommand('copy');document.body.removeChild(ta);
            btn.classList.add('copied');
            btn.innerHTML=ICON_COPY+' 已复制';
            setTimeout(function(){btn.classList.remove('copied');btn.innerHTML=ICON_COPY+' 复制全部';},1500);
          }
        }
      });
      // ESC to close
      overlay.addEventListener('keydown',function(e){if(e.key==='Escape'){logModalOpen=false;renderLogModal();}});
      document.body.appendChild(overlay);
    }
    // Scroll to bottom
    var body=overlay.querySelector('.cds-log-modal-body');
    if(body)body.scrollTop=body.scrollHeight;
  }

  // ── Event delegation ──
  root.addEventListener('click',function(e){
    var btn=e.target.closest('button');
    if(!btn)return;
    var action=btn.getAttribute('data-action');
    if(action==='site-sign-in'){
      var entry=loginEntry();
      if(!siteSignInEnabled||!entry||entry!==siteLoginEntry)return;
      var login=new URL(entry);
      login.searchParams.set('useCurrentAccount','true');
      location.assign(login.href);
      return;
    }
    if(action==='dismiss'){
      avoidanceObserver.disconnect();
      window.removeEventListener('focus',recheckSiteSignIn);
      window.removeEventListener('pageshow',recheckSiteSignIn);
      if(avoidanceFrame)cancelAnimationFrame(avoidanceFrame);
      document.removeEventListener('scroll',scheduleWidgetAvoidance,true);
      if(window.visualViewport){window.visualViewport.removeEventListener('resize',refreshVisualViewport);window.visualViewport.removeEventListener('scroll',refreshVisualViewport);}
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
    var refreshSequence=++branchInfoFetchSequence;
    fetch(API+'/branches').then(function(r){if(!r.ok)throw new Error('branch read unavailable');return r.json();}).then(function(branchRes){
      var branchList=(branchRes&&branchRes.branches)||[];
      var found=null;
      for(var i=0;i<branchList.length;i++){
        if(branchList[i].id===BRANCH_ID){found=branchList[i];break;}
      }
      var profileUrl=API+'/build-profiles';
      if(found&&found.projectId)profileUrl+='?project='+encodeURIComponent(found.projectId);
      return fetch(profileUrl).then(function(r){if(!r.ok)throw new Error('profile read unavailable');return r.json();}).then(function(profileRes){
        return {branchRes:branchRes,profileRes:profileRes,found:found};
      });
    }).then(function(res){
      if(refreshSequence!==branchInfoFetchSequence)return;
      branchConnectionState='connected';
      var branchRes=res.branchRes||{};
      var profileRes=res.profileRes||{};
      var found=res.found||null;
      branchStatus=found?found.status:'';
      // 每次刷新采用最新运行事实；缺证据时清空，不能保留注入的旧版本。
      commitSha=(found&&found.runningCommitSha)||'';
      commitMsg=found&&found.githubCommitSha===commitSha&&found.subject?found.subject:'';
      branchTags=(found&&found.tags)||[];
      var sourceProfiles=(profileRes&&profileRes.profiles)||[];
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

      if(found&&(branchStatus==='building'||branchStatus==='starting'||branchStatus==='restarting')){
        syncFromBranchStatus(branchStatus,'');
      }else if(syncState.visible&&syncState.phase==='syncing'&&branchStatus==='running'){
        finishSync(true,'预览已同步');
      }else if(syncState.visible&&syncState.phase==='syncing'&&branchStatus==='error'){
        finishSync(false,'预览刷新失败');
      }else{
        render();
      }
    }).catch(function(){
      if(refreshSequence!==branchInfoFetchSequence)return;
      branchConnectionState='unavailable';
      render();
    });
  }

  function fetchContainerLog(pid){
    if(logProfileId===pid){logProfileId=null;logContent='';render();return;}
    logProfileId=pid;logContent='';logLoading=true;render();
    fetch(API+'/branches/'+BRANCH_ID+'/container-logs',{
      method:'POST',
      headers:{'Content-Type':'application/json'},
      body:JSON.stringify({profileId:pid})
    }).then(function(r){return r.json();}).then(function(d){
      logContent=d.logs||d.error||'(空)';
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
    }).catch(function(e){logContent='Error: '+e.message;logLoading=false;render();});
  }

  function doDeploy(profileId){
    deploying=true;
    deployProfileId=profileId||null;
    steps=[];
    resultMsg='';
    activateSync(18,'正在刷新预览');
    render();

    var url=profileId
      ?API+'/branches/'+BRANCH_ID+'/deploy/'+profileId
      :API+'/branches/'+BRANCH_ID+'/deploy';

    fetch(url,{method:'POST'}).then(function(res){
      if(!res.ok||!res.body){
        deploying=false;
        resultMsg='HTTP '+res.status;
        resultOk=false;
        finishSync(false,'预览刷新失败');
        render();
        return;
      }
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
                  resultMsg=d.message||'完成';
                  resultOk=true;
                  finishSync(true,d.message||'预览已同步');
                  render();
                  setTimeout(function(){resultMsg='';render();},3000);
                }else if(evt==='error'){
                  deploying=false;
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
          resultMsg=err.message||'流读取错误';
          resultOk=false;
          finishSync(false,err.message||'预览刷新失败');
          render();
        });
      }
      read();
    }).catch(function(err){
      deploying=false;
      resultMsg=err.message;
      resultOk=false;
      finishSync(false,err.message||'预览刷新失败');
      render();
    });
  }

  // ── Title guard: MutationObserver keeps title prefix even when SPA overwrites it ──
  function applyTitlePrefix(){
    if(!titlePrefix)return;
    var raw=document.title.replace(/\\[.*?\\]\\s*/,'');
    var want='['+titlePrefix+'] '+raw;
    if(document.title!==want)document.title=want;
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
        if(reqs.length>0&&!bridgeNavRequest){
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
        if(reqs.length>0&&!bridgeHandshakeRequest){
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

  function renderHandshakeRequest(){
    var existing=document.getElementById('cds-handshake-request');
    if(existing)existing.remove();
    if(!bridgeHandshakeRequest)return;

    var r=bridgeHandshakeRequest;
    var panel=document.createElement('div');
    panel.id='cds-handshake-request';
    panel.setAttribute('data-page-agent-ignore','');
    // 保持与 cds-nav-request 一致的深色科技风
    panel.style.cssText='position:fixed;left:'+pos.x+'px;bottom:'+(pos.y+42)+'px;z-index:99999;min-width:280px;max-width:400px;padding:12px 14px;border-radius:10px;background:rgba(22,27,34,0.95);backdrop-filter:blur(12px);border:1px solid rgba(96,165,250,0.4);box-shadow:0 4px 20px rgba(96,165,250,0.25);font-family:ui-monospace,SFMono-Regular,"SF Mono",Menlo,monospace;font-size:12px;color:#e2e8f0;animation:cds-ai-border-glow 2.5s ease-in-out infinite';

    var h='<div style="display:flex;align-items:center;gap:6px;margin-bottom:8px">';
    h+='<span style="width:8px;height:8px;border-radius:50%;background:#60a5fa;box-shadow:0 0 8px #60a5fa;animation:cds-blink 1.5s ease-in-out infinite"></span>';
    h+='<span style="font-weight:600;color:#60a5fa">'+(r.agentName||'AI')+' 请求操作此页面</span>';
    h+='</div>';
    if(r.reason){
      h+='<div style="background:rgba(96,165,250,0.08);padding:8px 10px;border-radius:6px;margin-bottom:8px;font-size:11px;color:#c9d1d9;line-height:1.5;border:1px solid rgba(96,165,250,0.12)">'+r.reason+'</div>';
    }
    h+='<div style="font-size:10px;color:#8b949e;margin-bottom:8px">同意后 AI 可以查看和操作当前页面</div>';
    h+='<div style="display:flex;gap:6px">';
    h+='<button id="cds-handshake-approve" style="flex:1;padding:6px 12px;border-radius:6px;border:1px solid rgba(96,165,250,0.5);background:rgba(96,165,250,0.2);color:#93c5fd;font-size:12px;font-weight:600;cursor:pointer;font-family:inherit">同意</button>';
    h+='<button id="cds-handshake-reject" style="padding:6px 12px;border-radius:6px;border:1px solid #30363d;background:#21262d;color:#8b949e;font-size:11px;cursor:pointer;font-family:inherit">拒绝</button>';
    h+='</div>';

    panel.innerHTML=h;
    document.body.appendChild(panel);

    var approveBtn=document.getElementById('cds-handshake-approve');
    var rejectBtn=document.getElementById('cds-handshake-reject');

    approveBtn.onclick=function(){
      var reqId=bridgeHandshakeRequest.id;
      approveBtn.innerText='连接中...';
      approveBtn.disabled=true;
      fetch(API+'/bridge/handshake-requests/'+reqId+'/approve',{method:'POST'})
        .then(function(r){return r.ok?r.json():null;})
        .then(function(d){
          bridgeHandshakeRequest=null;
          panel.remove();
          if(d&&d.success){
            showHandshakeToast('已授权 AI 操作此页面','#60a5fa');
            setTimeout(bridgeCheckActivation,300);
          }
        })
        .catch(function(){
          approveBtn.innerText='同意';
          approveBtn.disabled=false;
        });
    };

    rejectBtn.onclick=function(){
      var reqId=bridgeHandshakeRequest.id;
      bridgeHandshakeRequest=null;
      panel.remove();
      fetch(API+'/bridge/handshake-requests/'+reqId+'/reject',{method:'POST'}).catch(function(){});
      showHandshakeToast('已拒绝 AI 操作请求','#8b949e');
    };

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

    var panel=document.createElement('div');
    panel.id='cds-nav-request';
    panel.setAttribute('data-page-agent-ignore','');
    panel.style.cssText='position:fixed;left:'+pos.x+'px;bottom:'+(pos.y+42)+'px;z-index:99999;min-width:260px;max-width:380px;padding:12px 14px;border-radius:10px;background:rgba(22,27,34,0.95);backdrop-filter:blur(12px);border:1px solid rgba(96,165,250,0.4);box-shadow:0 4px 20px rgba(96,165,250,0.25);font-family:ui-monospace,SFMono-Regular,"SF Mono",Menlo,monospace;font-size:12px;color:#e2e8f0;animation:cds-ai-border-glow 2.5s ease-in-out infinite';

    var h='<div style="display:flex;align-items:center;gap:6px;margin-bottom:8px">';
    h+='<span style="width:8px;height:8px;border-radius:50%;background:#60a5fa;box-shadow:0 0 8px #60a5fa;animation:cds-blink 1.5s ease-in-out infinite"></span>';
    h+='<span style="font-weight:600;color:#60a5fa">AI 请求打开页面</span>';
    h+='</div>';
    h+='<div style="background:rgba(96,165,250,0.1);padding:6px 8px;border-radius:6px;margin-bottom:6px;font-family:ui-monospace,monospace;font-size:11px;color:#93c5fd;word-break:break-all">'+bridgeNavRequest.url+'</div>';
    if(bridgeNavRequest.reason){
      h+='<div style="font-size:11px;color:#8b949e;margin-bottom:8px">'+bridgeNavRequest.reason+'</div>';
    }
    h+='<div style="display:flex;gap:6px">';
    h+='<button id="cds-nav-open" style="flex:1;padding:5px 10px;border-radius:6px;border:1px solid rgba(96,165,250,0.4);background:rgba(96,165,250,0.15);color:#93c5fd;font-size:11px;cursor:pointer;font-family:inherit">打开页面</button>';
    h+='<button id="cds-nav-dismiss" style="padding:5px 10px;border-radius:6px;border:1px solid #30363d;background:#21262d;color:#8b949e;font-size:11px;cursor:pointer;font-family:inherit">忽略</button>';
    h+='</div>';

    panel.innerHTML=h;
    document.body.appendChild(panel);

    document.getElementById('cds-nav-open').onclick=function(){
      var url=bridgeNavRequest.url;
      var reqId=bridgeNavRequest.id;
      bridgeNavRequest=null;
      panel.remove();
      // Dismiss on server
      fetch(API+'/bridge/navigate-requests/'+reqId+'/dismiss',{method:'POST'}).catch(function(){});
      // Navigate
      window.location.href=url;
    };

    document.getElementById('cds-nav-dismiss').onclick=function(){
      var reqId=bridgeNavRequest.id;
      bridgeNavRequest=null;
      panel.remove();
      fetch(API+'/bridge/navigate-requests/'+reqId+'/dismiss',{method:'POST'}).catch(function(){});
    };

    // Auto-dismiss after 30s
    setTimeout(function(){
      if(bridgeNavRequest&&bridgeNavRequest.id===panel.getAttribute('data-req-id')){
        bridgeNavRequest=null;
        panel.remove();
      }
    },30000);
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

  // ── Initial: render badge + fetch branch info to update tab title immediately ──
  render();
  scheduleMobileCompact(4000);
  initBranchStream();
  fetchBranchInfo();
  initAiStream();
})();
</script>`;
}
