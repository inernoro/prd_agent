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
/* Neither the shadow host nor its mount may create a flex/grid item on the preview. */
:host, :host > div { display:contents!important; }
@media(max-width:640px) {
  .cds:not(.x) .cds-fold::after { content:""; position:absolute; width:44px; height:44px; top:50%; left:50%; translate:-50% -50%; }
  .cds { --edge-bottom:env(safe-area-inset-bottom,0px); bottom:max(16px,calc(var(--edge-bottom) + 8px)); }
}
.cds[data-stage="status"] :is(.cds-rail,.cds-mark svg,.cds-time) { display:none!important; }
.cds[data-stage="status"] .cds-sub { grid-column:2/-1; }
.cds:not(.gl):not(.x) .cds-ink { opacity:0; }
.cds:not(.gl):not(.x) .cds-fold,.cds:not(.gl) .cds-mark { background:center/contain no-repeat var(--cds-hole-image); }
${loginProgressStyles('.cds :is(.cds-login,[data-recover-login])')}
.cds .cds-login[aria-busy="true"] { width:calc(6em + 2px); padding-inline:0; }
.cds[data-runtime] :is(.cds-rail,.cds-ci,.cds-fresh,.cds-time,.cds-refresh,.cds-login,[data-recover-login],.cds-account,.cds-account-tip,.cds-setup-tip,[data-cds-receipt]),
.cds:is([data-stale],[data-pending]) :is(.cds-links,.cds-foot,.cds-acts,.cds-mark svg,.cds-account-tip),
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
  // 注入协议保留版本和模式字段，展示以当前分支的授权读取结果为准。
  initialSha = '',
  initialModeLabel = '',
  // CDS 托管自身预览时只提供诊断，不能从子实例操作父实例的部署。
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
  var holeImage=${JSON.stringify(cdsHoleImage)};
  var cdsDialogs=createCdsDialogs(holeImage,true);

  // ── Styles ──
  var css=document.createElement('style');
  css.textContent=\`
    @keyframes cds-spin{to{transform:rotate(360deg)}}
    @keyframes cds-ai-border-glow{0%,100%{box-shadow:inset 0 0 12px 4px rgba(96,165,250,0.5),inset 0 0 36px 2px rgba(167,139,250,0.15)}50%{box-shadow:inset 0 0 20px 6px rgba(96,165,250,0.7),inset 0 0 50px 4px rgba(167,139,250,0.25)}}
    @keyframes cds-highlight-pulse{0%,100%{box-shadow:0 0 0 3px rgba(96,165,250,0.6),0 0 12px 4px rgba(96,165,250,0.3)}50%{box-shadow:0 0 0 5px rgba(96,165,250,0.8),0 0 20px 8px rgba(96,165,250,0.4)}}
    @keyframes cds-step-in{from{opacity:0;transform:translateY(6px)}to{opacity:1;transform:translateY(0)}}
    @keyframes cds-scroll-bounce{0%{opacity:0;transform:translateY(-8px) scale(0.8)}40%{opacity:1;transform:translateY(0) scale(1.1)}100%{opacity:1;transform:translateY(12px) scale(1)}}
    .cds-ai-active{position:fixed;inset:0;z-index:99998;pointer-events:none;border:none;background:none;animation:cds-ai-border-glow 2.5s ease-in-out infinite}
    .cds-ai-badge{position:fixed;top:10px;left:50%;transform:translateX(-50%);z-index:99999;display:flex;align-items:center;gap:8px;padding:4px 6px 4px 12px;border-radius:20px;background:rgba(22,27,34,0.9);backdrop-filter:blur(8px);border:1px solid rgba(96,165,250,0.4);box-shadow:0 2px 12px rgba(96,165,250,0.3);font-family:ui-monospace,SFMono-Regular,"SF Mono",Menlo,monospace;font-size:11px;color:#e2e8f0;white-space:nowrap;pointer-events:auto}
    .cds-ai-badge-stop{display:inline-flex;align-items:center;gap:3px;padding:2px 8px;border-radius:14px;border:1px solid rgba(248,81,73,0.5);background:rgba(248,81,73,0.15);color:#ff8888;cursor:pointer;font:inherit;font-size:10px;line-height:1;transition:all 0.15s}
    .cds-ai-badge-stop:hover{background:rgba(248,81,73,0.3);border-color:#f85149;color:#fff}
    .cds-ai-badge-stop:disabled{opacity:0.5;cursor:wait}
    .cds-ai-badge-dot{width:6px;height:6px;border-radius:50%;background:#60a5fa;box-shadow:0 0 6px #60a5fa;animation:cds-blink 1.5s ease-in-out infinite}
    #cds-widget{display:contents!important}
    @keyframes cds-blink{50%{opacity:.45}}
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
  var ICON_X='<svg class="cds-icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" style="width:12px;height:12px"><line x1="18" y1="6" x2="6" y2="18"/><line x1="6" y1="6" x2="18" y2="18"/></svg>';
  var ICON_LOGIN='<svg aria-hidden="true" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M15 3h4a2 2 0 0 1 2 2v14a2 2 0 0 1-2 2h-4M3 12h12m-5-5 5 5-5 5"/></svg>';

  // ── State ──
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
  var deploying=false;
  var profiles=[];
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
  var deliveryFacts={};
  var liveDeliverySnapshot=null;
  var branchStatus='';
  var branchConnectionState='connecting';
  var branchStreamInterrupted=false;
  // Transport, login and status events may all render before the branch lookup settles.
  var initialBranchPending=true;
  var commitSha=${context.sha};
  var branchTags=[];
  var titlePrefix='';
  var titleObserver=null;
  var branchEventSource=null;
  var branchStreamRetryTimer=null;
  var branchInfoFetchTimer=null;
  var branchWatchdogDelay=0;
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
    branchWatchdogDelay=watchdog?delay:0;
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

  // EventSource.onerror 不提供 HTTP 状态。连续断开时退避，不猜测权限原因。
  var branchStreamFailures=0;
  function initBranchStream(){
    invalidateBranchInfoRefresh();
    liveDeliverySnapshot=null;
    if(branchStreamRetryTimer){clearTimeout(branchStreamRetryTimer);branchStreamRetryTimer=null;}
    if(branchEventSource)branchEventSource.close();
    var source;
    try{source=new EventSource(API+'/branches/stream?branch='+encodeURIComponent(BRANCH_ID));}catch(e){branchEventSource=null;return;}
    branchEventSource=source;
    var hasTransport=false,firstSnapshotAt=null;
    source.addEventListener('cds.transport',function(msg){
      if(branchEventSource!==source)return;
      try{
        var transport=JSON.parse(msg.data);
        hasTransport=true;
        branchStreamInterrupted=transport.state!=='connected';
        if(branchStreamInterrupted){
          firstSnapshotAt=null;
          if(transport.state==='forbidden')initialBranchPending=false;
          invalidateBranchInfoRefresh();
          liveDeliverySnapshot=null;
        }
        if(transport.state==='connected'){
          if(branchConnectionState!=='connecting'&&branchConnectionState!=='connected')branchConnectionState='refreshing';
        }
        else if(transport.state==='forbidden'||transport.state==='unavailable')branchConnectionState=transport.state;
        else if(!['forbidden','unavailable','missing'].includes(branchConnectionState))branchConnectionState='reconnecting';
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
      if(firstSnapshotAt===null)firstSnapshotAt=Date.now();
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
        // Removal is definitive, including while the first HTTP read is pending.
        // Don't let that read or a delayed sync completion repopulate this branch.
        initialBranchPending=false;
        invalidateBranchInfoRefresh();
        clearSyncResetTimer();
        syncState.visible=false;
        syncState.phase='idle';
        liveDeliverySnapshot=null;deliveryFacts={};commitSha='';branchStatus='';
        profiles=[];projectId='';
        branchConnectionState='missing';
        render();
      }catch(e){}
    });

    source.onerror=function(){
      if(branchEventSource!==source)return;
      branchEventSource=null;
      source.close();
      // 短暂握手成功不能重置频率。等快照后稳定运行并通过分支补读。
      if(firstSnapshotAt!==null&&branchConnectionState==='connected'&&Date.now()-firstSnapshotAt>=30000){
        branchStreamFailures=0;
      }
      branchStreamFailures=Math.min(branchStreamFailures+1,7);
      liveDeliverySnapshot=null;
      branchStreamInterrupted=true;
      if(!['forbidden','unavailable','missing'].includes(branchConnectionState)){
        branchConnectionState=branchStreamFailures>2?'unavailable':'reconnecting';
      }
      render();
      invalidateBranchInfoRefresh();
      // 前两次仍然快速重连。后续分散各预览页的请求，最长一分钟，手动重试不等待。
      var delay=3000;
      if(branchStreamFailures>2){
        var ceiling=Math.min(60000,3000*Math.pow(2,branchStreamFailures-2));
        delay=Math.round(ceiling*(0.8+Math.random()*0.2));
      }
      branchStreamRetryTimer=setTimeout(function(){
        branchStreamRetryTimer=null;
        if(!branchEventSource)initBranchStream();
      },delay);
    };
  }

  var root=document.createElement('div');
  root.id='cds-widget';
  root.setAttribute('data-cds-widget-root','');
  document.body.appendChild(root);

  function widgetAnchor(){
    var rect=v13Root?.querySelector('.cds-bar').getBoundingClientRect();
    return rect?{x:rect.left,y:Math.max(12,innerHeight-rect.bottom)}:{x:12,y:12};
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
      tryAutoRenewPortal();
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
    if(v13Panel&&branchConnectionState!=='forbidden')queueBranchInfoRefresh(0);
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
    var host=v13Root;
    if(!host)return;
    var button=host.querySelector('.cds-login');
    if(button){
      button.disabled=busy;
      if(busy){
        button.setAttribute('aria-busy','true');
        button.setAttribute('aria-label',seconds<2?'正在登录':'正在登录，已等待 '+seconds+' 秒');
        button.lastChild.nodeValue=seconds<2?'正在登录':'登录中 '+seconds+'s';
      }else{
        button.removeAttribute('aria-busy');
        button.removeAttribute('aria-label');
        button.lastChild.nodeValue='一键登录';
      }
    }
    var choose=host.querySelector('[data-cds-project-account="choose"]');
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
    if(loginNavigation||branchConnectionState==='forbidden'||branchConnectionState==='unavailable'||branchConnectionState==='missing'||branchStreamInterrupted)return;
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

${previewSetupScript}

  function scheduleWidgetAvoidance(){
    if(avoidanceFrame||!root.isConnected)return;
    avoidanceFrame=requestAnimationFrame(function(){avoidanceFrame=null;v13Layout?.fit();});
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
  function getPreviewDelivery(facts,runningSha,runtimeStatus){
    var runTarget=facts.previewDeployment?.commitSha;
    var target=runTarget&&runTarget===facts.githubCommitSha?runTarget:facts.targetCommitSha||facts.ciTargetSha||facts.githubCommitSha;
    var queued=facts.lastDeployDispatchStatus==='queued'&&facts.lastDeployDispatchCommitSha
      &&facts.lastDeployDispatchCommitSha===(facts.githubCommitSha||target);
    if(queued)target=facts.lastDeployDispatchCommitSha;
    var runtime=facts.previewRuntime;
    // A stopped runtime cannot be inferred from a missing commit, and a
    // successful build is never proof that a service is still available.
    var run=facts.previewDeployment;
    if(!runtime&&runtimeStatus==='stopping')runtime='stopping';
    if(!runtime&&runtimeStatus==='idle'&&facts.lastStopSource)runtime='stopped';
    if(!runtime&&runtimeStatus==='error'&&run?.status==='running')runtime='down';
    var deployment=target&&run?.commitSha===target?run.status:'';
    var active=queued||['pending','queued','preparing','building','starting','verifying'].includes(deployment);
    // A missing runtime observation cannot invalidate an explicit result for
    // this target. It must still block any inference of successful delivery.
    if(runtime==='unknown'&&(active||deployment==='failed'||deployment==='cancelled'))runtime='';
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
    var dispatch=facts.lastDeployDispatchCommitSha===target?facts.lastDeployDispatchStatus:'';
    var ciReceipt=facts.ciRunTiming?.targetSha===target?facts.ciRunTiming.receivedAt:'';
    var deploymentStartedAfterCiFailure=deployment&&Date.parse(facts.previewDeployment.phases?.[0]?.at)>=Date.parse(ciReceipt||diagnosis?.checkedAt);
    var ciLink=ci?(facts.ciWorkflowRunUrl||(diagnosis&&diagnosis.actionUrl))||'':'';
    function stage(phase,label,chip,tone,message){return {phase:phase,label:label,chip:chip,tone:tone,target:target,message:message||'',ciLink:ciLink};}

    if(runtimeStatus==='restarting')return stage('restarting','正在重启预览','正在重启','active');
    if(queued)return stage('await_deploy','CDS 自更新中，结束后自动继续','部署排队中','active','无需重复部署。');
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
        if(ownership?.code==='cds.start.memory_timeout'){
          result.label=result.chip='启动内存不足';
          result.message='等待启动内存超时，请在 CDS 查看启动队列，容量恢复后再部署。';
        }
        result.retry=facts.previewRuntime!=='unknown'&&Boolean(ownership?.retryable||dispatch==='interrupted');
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
    var bar=root.querySelector('.cds-bar');
    var fold=root.querySelector('.cds-fold');
    var viewport=window.visualViewport;
    var dx=0,dy=0,dragging=false,returnMotion=null;
    var nearby=new Set();
    var resize=new ResizeObserver(scheduleWidgetAvoidance);
    // Check only what's under a proposed position. Scanning every input and
    // button on every scroll would force layout across long lists and editors.
    var action='button,input:not([type="hidden"]),textarea,select,[contenteditable]:not([contenteditable="false"]),[role="button"],[role="textbox"],[role="slider"],audio[controls]';
    var toolbar='nav,footer,[role="toolbar"],[role="navigation"],[role="contentinfo"]';
    function controlAt(x,y,cache){
      if(!document.elementsFromPoint)return null;
      var hit=document.elementsFromPoint(x,y).find(function(el){
        return !el.closest('[data-cds-widget-root],#cds-handshake-request,#cds-nav-request');
      });
      if(!hit)return null;
      if(cache.has(hit))return cache.get(hit);
      var control=hit.closest(action+',a[href]');
      // A composer can include tools, a field and a hint in separate rows.
      // Protect the compact group as a whole, even when hitting its padding.
      for(var node=hit;node&&node!==document.body&&node!==document.documentElement;node=node.parentElement){
        var box=node.getBoundingClientRect();
        if(box.height>Math.min(240,window.innerHeight*.48))break;
        if(node.matches(toolbar)){control=node;break;}
        if(box.width<120||box.height<24)continue;
        // A pager or transport can sit flush with the content pane just
        // above the site's bottom navigation, including a non-clickable label.
        var atFoot=box.bottom>=window.innerHeight-32||getComputedStyle(node).position==='fixed';
        if(!atFoot&&box.height<=100&&node.parentElement){
          var pane=node.parentElement.getBoundingClientRect();
          atFoot=pane.height>box.height*2&&Math.abs(pane.bottom-box.bottom)<=12;
        }
        if(atFoot&&node.querySelector(action))control=node;
      }
      cache.set(hit,control);
      return control;
    }
    function localObstacle(px,py,w,h,seen,cache){
      var columns=Math.min(8,Math.max(2,Math.ceil(w/40)));
      for(var i=0;i<=columns;i++)for(var j=0;j<=2;j++){
        var control=controlAt(px-4+(w+8)*i/columns,py-4+(h+8)*j/2,cache);
        if(!control)continue;
        var rect=visibleObstacle(control);
        if(!rect||rect.right<=px-6||rect.left>=px+w+6||rect.bottom<=py-6||rect.top>=py+h+6)continue;
        seen.add(control);
        // A list can fill the entire free area with clickable cards. Only
        // their broad edges can share space, never a field or a dock.
        rect.cardEdge=control.matches('button,a[href],[role="button"]')&&
          rect.right-rect.left>=w*3&&rect.bottom-rect.top>=h*2&&
          (px+w+6<(rect.left+rect.right)/2||px-6>(rect.left+rect.right)/2)&&
          !control.closest(toolbar);
        return rect;
      }
      return null;
    }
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
      // The app's menu and sidebar account block remain usable even while the binding probe has no result.
      var selector='[data-app-sidebar-account],[role="menu"],[aria-haspopup="menu"]';
      if(window.innerWidth<=640)selector+=',[role="alert"],[role="status"],[aria-live="polite"],[aria-live="assertive"]';
      if(siteLoginEntry)selector+=',button[type="submit"],input[type="submit"]';
      var controls=document.querySelectorAll(selector);
      var obstacles=Array.from(controls,function(control){
          if(control.matches('[role="alert"],[role="status"],[aria-live]')){
            var region=visibleObstacle(control);
            if(!region)return null;
            for(var node=control;node;node=node.parentElement){
              var position=getComputedStyle(node).position;
              if(position!=='sticky'&&position!=='fixed')continue;
              var bounds=visibleObstacle(node);
              // A landmark can also be a small floating panel. Only shrink
              // the obstacle to its notice when it covers the entire viewport.
              var fullScreen=bounds&&bounds.left<=1&&bounds.top<=1&&
                bounds.right>=window.innerWidth-1&&bounds.bottom>=window.innerHeight-1;
              return fullScreen||!bounds?region:bounds;
            }
            return null;
          }
          return visibleObstacle(control);
      }).filter(Boolean);
      var seen=new Set(),cache=new Map(),positions=[[nx,ny]];
      var corners=[[left,bottom-h-8],[right-w,bottom-h-8],[left,top+8],[right-w,top+8]];
      // Always start at the user's anchor. A temporary offset must never
      // become the next anchor, even while the bar unfolds or a drawer slides.
      var visited=new Set(),cardEdge=null;
      for(var i=0;i<12+corners.length;i++){
        var point=i<12?positions[i]:corners[i-12];
        if(!point)continue;
        var key=Math.round(point[0])+','+Math.round(point[1]);
        if(visited.has(key))continue;
        visited.add(key);
        var r=obstacles.find(function(rect){
          return point[0]+w+6>rect.left&&point[0]<rect.right+6&&point[1]+h+6>rect.top&&point[1]<rect.bottom+6;
        })||localObstacle(point[0],point[1],w,h,seen,cache);
        if(!r){nx=point[0];ny=point[1];break;}
        if(r.cardEdge&&!cardEdge){cardEdge=point;nx=point[0];ny=point[1];}
        if(r.right+12+w<=right)positions.push([r.right+12,point[1]]);
        if(r.left-12-w>=left)positions.push([r.left-12-w,point[1]]);
        if(r.top-h-8>=top+8)positions.push([point[0],r.top-h-8]);
        if(r.bottom+8+h<=bottom-8)positions.push([point[0],r.bottom+8]);
      }
      nearby.forEach(function(el){if(!seen.has(el))resize.unobserve(el);});
      seen.forEach(function(el){if(!nearby.has(el))resize.observe(el);});
      nearby=seen;
      var nextX=Math.round(nx-x),nextY=Math.round(ny-y);
      if(nextX===dx&&nextY===dy)return bounds;
      returnMotion?.cancel();
      // Animate only the bar on return. Root geometry must be final for the
      // next hit test, and a newly visible control must be usable immediately.
      if(!nextX&&!nextY&&!root.classList.contains('open')&&bar.animate&&
         !window.matchMedia('(prefers-reduced-motion: reduce)').matches){
        returnMotion=bar.animate([{translate:dx+'px '+dy+'px'},{translate:'0px 0px'}],
          {duration:180,easing:'cubic-bezier(.2,0,.2,1)'});
      }
      dx=nextX;dy=nextY;
      root.style.translate=dx||dy?dx+'px '+dy+'px':'';
      return root.getBoundingClientRect();
    }
    function fit(){
      if(dragging)return;
      var bounds=root.getBoundingClientRect();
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
      var above=bounds.top-top,below=bottom-bounds.bottom;
      var down=root.dataset.v==='top';
      // A displaced bar near the opposite edge still needs room to open.
      var flip=(down?below:above)<200&&(down?above>below:below>above);
      panel.style.top=flip?(down?'auto':'calc(100% + 10px)'):'';
      panel.style.bottom=flip?(down?'calc(100% + 10px)':'auto'):'';
      var space=down!==flip?below:above;
      panel.style.maxHeight=Math.max(0,Math.floor(space-18))+'px';
    }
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
    var pointer=null;
    fold.addEventListener('pointerdown',function(e){
      pointer={x:e.clientX,y:e.clientY,id:e.pointerId};
    },{signal:cleanup.signal});
    fold.addEventListener('pointermove',function(e){
      if(!pointer||pointer.id!==e.pointerId||dragging||Math.hypot(e.clientX-pointer.x,e.clientY-pointer.y)<5)return;
      dragging=true;
      returnMotion?.cancel();
      dx=dy=0;
      root.style.translate='';
    },{signal:cleanup.signal});
    fold.addEventListener('lostpointercapture',function(){
      pointer=null;dragging=false;scheduleWidgetAvoidance();
    },{signal:cleanup.signal});
    // ResizeObserver does not report a transform-only drawer entering the viewport.
    ['transitionend','transitioncancel','animationend','focusin','focusout','input'].forEach(function(type){
      document.addEventListener(type,scheduleWidgetAvoidance,{capture:true,signal:cleanup.signal});
    });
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
    var lost=stale&&['unavailable','reconnecting'].includes(branchConnectionState);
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
      root.appendChild(v13Host);
      v13Panel=mountCdsPanel(mount,{hole:mountCdsHole,login:signInToPreview,action:deployFromV13});
      v13Root=mount.firstElementChild;
      if(!v13Root.classList.contains('gl'))v13Root.style.setProperty('--cds-hole-image','url("'+holeImage+'")');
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
      // V13 切换范围会重绘阶段说明，按当前事实恢复等待文案和链接。
      v13Root.querySelector('.cds-seg').addEventListener('click',render);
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
      var retry=document.createElement('button');
      retry.type='button';retry.className='cds-act';retry.textContent='重新读取状态';
      retry.setAttribute('data-retry-status','');retry.hidden=true;
      retry.onclick=function(){
        if(retry.hidden||retry.disabled)return;
        retry.disabled=true;
        if(branchStreamInterrupted||!branchEventSource)initBranchStream();
        fetchBranchInfo();
      };
      v13Root.querySelector('.cds-now').appendChild(retry);
      if(HOSTED_CDS){
        v13Root.querySelector('[data-act]').closest('details').hidden=true;
        var hosted=document.createElement('p');
        hosted.textContent='CDS 托管 CDS · 部署 / docker 已禁用';
        v13Root.querySelector('.cds-foot').append(hosted);
      }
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
    var neutral=delivery.phase==='status';
    var visible=neutral?delivery:showV13Delivery({phase:delivery.phase,target:delivery.target,tone:delivery.tone,
      running:runningSha||delivery.servingVersion,servingVersion:delivery.servingVersion,
      label:delivery.label,chip:delivery.chip,ciLink:delivery.ciLink,message:delivery.servingVersion&&runningSha
        ?'部署清单已核实，复用镜像 '+shortSha(runningSha)+'。'
        :delivery.message||(facts.githubCommitSha===delivery.target?facts.subject:'')||'',
      runId:facts.previewDeployment?.commitSha===delivery.target?facts.previewDeployment.id:'',
      fast:facts.ciTargetSha===delivery.target&&Boolean(facts.ciImageStatus),
      since:delivery.phase==='pushed'?Date.parse(facts.lastPushAt):delivery.phase==='ci_wait'?Date.parse(facts.ciWaitingSince):undefined});
    if(branchConnectionState==='connected')syncV13Log(visible,facts);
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
    var stage=runtime?(['recovering','unknown','stopping'].includes(runtime)?'deploying':'build_failed')
      :phase==='confirming'?'deployed':failedPhase?'build_failed'
      :phase==='await_deploy'||phase==='restarting'?'deploying':phase==='local_building'?'building':phase;
    var length=7;
    if(visible.running&&visible.running!==visible.target){
      while(visible.running.slice(0,length)===visible.target.slice(0,length))length++;
    }
    var timing=neutral?{}:v13PhaseTiming(facts,visible);
    var details=neutral?(stale?'':v13DeployNotice):[v13DeployNotice||v13PushNotice,visible.fast?'极速版 · GitHub Actions':'',visible.message].filter(Boolean).join(' · ');
    var entry=loginEntry();
    var loginReady=!stale&&entry&&(!initialBranchPending||
      (!branchStreamInterrupted&&entry===siteLoginEntry&&(portalLogin?.linked||bindingCheckPath(entry))));
    var payload={project:stale?'':projectId,branch:deliveryFacts.branch||BRANCH_NAME,stage:stage,since:visible.since||timing.since,
      statusLabel:phase==='await_deploy'?visible.chip:neutral||runtime||failedPhase?visible.label:undefined,statusHint:neutral?visible.message:undefined,
      target:{sha:visible.target.slice(0,length),msg:details},
      running:{sha:(visible.servingVersion||visible.running)?.slice(0,length)||'待确认',revision:visible.running},
      ciUrl:ciUrl,links:{monitor:'',report:''},log:[timing.summary,v13Log].filter(Boolean).join('\\n\\n'),
      onLoginPage:Boolean(loginReady),sessionValid:siteSignInEnabled};
    var key=JSON.stringify([phase,stale,payload]);
    if(key!==v13Payload){
      v13Panel.update(payload);
      v13Payload=key;
    }
    v13Root.toggleAttribute('data-pending',branchConnectionState==='connecting');
    if(stale||branchConnectionState==='connecting'){
      dismissOffer();
      syncLoginAction();
      if(stale)v13Root.querySelector('[data-recover-login]').hidden=true;
    }else syncAccountPanel();
    var retry=v13Root.querySelector('[data-retry-status]');
    retry.hidden=!['forbidden','unavailable','missing'].includes(branchConnectionState);
    retry.disabled=false;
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
    if(runtime){
      v13Root.querySelector('.cds-sub').textContent=visible.message;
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
    pushReceipt.hidden=neutral||!v13PushNotice||phase==='pushed'&&facts.githubCommitSha===visible.target;
    pushReceipt.title=v13PushNotice;
    if(stale){
      v13Root.querySelectorAll('.cds-monitor,.cds-report').forEach(function(link){link.removeAttribute('href');});
    }else setV13Links();
    v13Root.querySelectorAll('[data-act]').forEach(function(button){
      button.disabled=branchConnectionState!=='connected'||Boolean(runtime)||HOSTED_CDS||deploying||v13RollbackPending
        ||(button.dataset.act==='redeploy'&&facts.lastDeployDispatchStatus==='queued'&&facts.lastDeployDispatchCommitSha===facts.githubCommitSha);
    });
    var displayedPhase=stale?'disconnected':phase;
    if(v13Host.getAttribute('data-cds-stage')!==displayedPhase){
      v13Host.setAttribute('data-cds-stage',displayedPhase);
      if(!stale)v13StageShownAt=performance.now();
    }
    v13Host.setAttribute('data-cds-connection',branchConnectionState);
    if(branchConnectionState!=='connected'||runtime)previewSetup?.hide();
    else previewSetup?.refresh(false);
  }

  // Connection state is independent of delivery. Never turn a failed read
  // into a build phase, or a missing target into a confirmed deployment.
  function statusOnly(status){
    var label='正在核对状态',hint='正在向 CDS 读取分支状态。';
    if(branchConnectionState==='forbidden'){
      label='无权读取状态';hint='请在 CDS 核对项目权限后重新读取。';
    }else if(branchConnectionState==='missing'){
      label='未找到分支';hint='请在 CDS 核对该预览是否仍然存在。';
    }else if(branchConnectionState==='connected'){
      label=({running:'运行中',starting:'启动中',building:'构建中',restarting:'重启中',error:'运行异常',idle:'空闲'})[status]||'版本待确认';
      hint='暂无可核实的部署版本。';
    }else if(!['connecting','refreshing'].includes(branchConnectionState)){
      label=!alternateConsole&&!navigator.onLine?'网络已断开':peerStatus==='unreachable'?'主备暂不可达':
        peerStatus==='available'?'当前站失联':branchConnectionState==='unavailable'?'状态暂不可用':'正在重连';
      hint=peerStatus==='available'?'可打开另一站核对项目，当前页会继续重连。':'尚无法确认服务是否停止，连接恢复后自动核对。';
    }
    return {phase:'status',target:'',label:label,message:hint};
  }

  function render(){
    var facts=liveDeliverySnapshot||deliveryFacts;
    var runningSha=liveDeliverySnapshot?liveDeliverySnapshot.runningCommitSha:commitSha;
    var currentStatus=liveDeliverySnapshot?.status||branchStatus;
    var ready=!initialBranchPending&&projectId&&['connected','connecting'].includes(branchConnectionState);
    var delivery=ready&&getPreviewDelivery(facts,runningSha,currentStatus);
    if(!delivery){
      clearTimeout(v13StageTimer);
      v13StageTimer=v13VisibleDelivery=null;
      if(!ready){
        v13LogSequence++;
        v13LogKey=v13Log='';
      }
      delivery=statusOnly(currentStatus);
    }
    var delay=['deploying','local_building','restarting','confirming','runtime_recovering','runtime_unknown'].includes(delivery.phase)?12000:45000;
    if(branchConnectionState==='connected'&&!document.hidden&&(!branchInfoFetchTimer||branchWatchdogDelay>delay)){
      queueBranchInfoRefresh(delay,true);
    }
    renderV13(delivery,ready?facts:{},ready?runningSha:'');
    if(typeof tryAutoRenewPortal==='function')tryAutoRenewPortal();
  }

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
      if(initialBranchPending&&refreshSequence===branchInfoFetchSequence&&found?.projectId){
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
      if(!found?.projectId)return {branchRes:branchRes,profileRes:null,found:found};
      var profileUrl=API+'/build-profiles?project='+encodeURIComponent(found.projectId);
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
        branchConnectionState=res.found?.projectId?'connected':'missing';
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
      // 每次刷新采用最新运行事实；缺证据时清空，不能保留注入的旧版本。
      commitSha=(found&&found.runningCommitSha)||'';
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

  function doDeploy(profileId,commitSha,recoveryRunId){
    if(deploying||branchConnectionState!=='connected')return;
    deploying=true;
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
                  syncFromDeployStep(d.step||'',d.status||'running',d.title||'预览刷新中');
                  render();
                }else if(evt==='complete'){
                  deploying=false;
                  if(v13Panel)v13DeployNotice='';
                  finishSync(true,d.message||'预览已同步');
                  render();
                }else if(evt==='error'){
                  deploying=false;
                  if(v13Panel)v13DeployNotice='部署遇到错误，请查看服务日志。';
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
          finishSync(false,err.message||'预览刷新失败');
          render();
        });
      }
      read();
    }).catch(function(err){
      deploying=false;
      if(v13Panel)v13DeployNotice='部署结果尚未确认，请先核对 CDS 状态。';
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
    var pos=widgetAnchor();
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
    var existing=v13Root?.querySelector('#cds-bridge-indicator');
    if(existing)existing.remove();
    if(!bridgeConnected)return;
    var dot=document.createElement('span');
    dot.id='cds-bridge-indicator';
    dot.title='Page Agent Bridge 已连接';
    dot.style.cssText='width:6px;height:6px;border-radius:50%;background:#60a5fa;box-shadow:0 0 6px #60a5fa;flex-shrink:0;animation:cds-blink 2s ease-in-out infinite';
    var badge=v13Root?.querySelector('.cds-branch');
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
    var pos=widgetAnchor();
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
    var pos=widgetAnchor();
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

  // ── 页面打开耗时：每次打开报一次，供「持续优化」判断快慢。只报路径和耗时，不带查询串。──
  (function(){
    try{
      var nav=performance.getEntriesByType('navigation')[0];
      if(!nav||nav.type==='back_forward'||!navigator.sendBeacon||document.visibilityState!=='visible')return;
      var lcp=0,sent=false,hidden=false,path=location.pathname;
      try{ new PerformanceObserver(function(l){ l.getEntries().forEach(function(e){ if(!hidden)lcp=e.startTime; }); }).observe({type:'largest-contentful-paint',buffered:true}); }catch(e){}
      var send=function(){
        if(sent)return; sent=true;
        var ms=lcp||nav.domContentLoadedEventEnd; if(!ms)return;
        var bytes=nav.transferSize||0,reqs=1;
        performance.getEntriesByType('resource').forEach(function(r){ if(r.startTime<=ms){ reqs++; bytes+=r.transferSize||0; } });
        navigator.sendBeacon('/_cds/speed',JSON.stringify({path:path,ms:Math.round(ms),ttfb:Math.round(nav.responseStart),kb:Math.round(bytes/1024),reqs:reqs}));
      };
      document.addEventListener('visibilitychange',function(){ if(document.visibilityState==='hidden'){ hidden=true; send(); } });
      setTimeout(send,8000);
    }catch(e){}
  })();

  // ── Initial: a single V13 instance for the whole preview lifetime ──
  render();
  initBranchStream();
  fetchBranchInfo();
  initAiStream();
})();
`;
}
