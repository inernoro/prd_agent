/** Preview-only guidance. Nothing on the business page is proof of identity.
 * Never put page content, account names, URLs or credentials into an agent prompt. */
export const projectSetupPrompt = [
  '请在当前仓库为项目预览接入 CDS 托管登录。先检查已有的登录服务和 OIDC 实现，复用已有入口，不改正式环境，不修改其他项目或已有授权。',
  '用项目主入口同源 GET /api/v1/auth/cds/start 与 /api/v1/auth/cds/callback，使用授权码和 PKCE S256、一次性 state 和 nonce。后端只信任部署下发的 CdsSso__Enabled、CdsSso__Issuer、CdsSso__ClientId、CdsSso__RedirectUri，严格校验签名、签发者、受众、时效和回调，回跳只允许站内路径。缺配置时保持原登录，不显示接入入口。',
  '核对主入口的反向代理把上述路径交给被授权的后端。校验请求主机与回调地址一致，只在部署明确启用 CDS_PREVIEW_SSO_TRUST_GATEWAY 且对端是受信网关时采信 X-CDS-Forwarded-Host。不要把配置复制到前端或正式环境。',
  '将 /.well-known/openid-configuration 追加到完整 Issuer 路径发现端点。登录用 openid，绑定用 openid profile。分开保存两种流程，回调校验 userinfo.sub 和 ID Token 的 sub 一致。登录只为已绑定且可用的项目账号创建正常会话并回到原页面。绑定回调只生成短期、一次性、限当前项目会话的待确认记录。',
  '仅在同源 /login 页提供 a[data-cds-login-entry]，href 指向登录入口并保留本地 returnUrl。给它设置 data-cds-binding-check="/api/v1/auth/cds/binding/status"。该同源 POST 端点接收 JSON {ticket}，不依赖登录 Cookie。仅在受信任的 CDS 预览配置下启用，校验来源，用后端向签发站点的 /api/hosted-sso/panel/check 提交一次性 ticket、配置的 clientId 和 redirectUri。核对返回的 projectId 与 CDS_PROJECT_ID 一致，按 sub 查绑定，只返回 JSON，state 为 linked、unbound 或 denied，不返回账号详情。校验失败不授予登录，也不能把查询当成登录。',
  '在 document 监听 cds:account-link-probe（读取当前状态）、cds:account-link-start（从当前项目会话启动绑定）、cds:account-link-confirm（本人确认）、cds:account-link-cancel（作废待确认记录）。注册后发送 cds:account-link-client-ready。未接入时可在登录后的页面标记 data-cds-authenticated="true" 供浮窗展示接入引导，退出时移除。',
  '用 document.dispatchEvent(new CustomEvent("cds:account-link-state",{detail:{state,account,cdsAccount,linked}})) 发布快照。未登录 hidden，可绑定 ready，需重新验证 reauth，不可绑定 ineligible，处理中 busy，待确认 confirm，已绑定 linked。confirm 必须包含服务端返回的项目账号 account 和 CDS 账号 cdsAccount。可选 notice 仅供展示，文案不限。事件不带票据。',
  '把下面的函数注册为 cds:account-link-confirm 监听器。实现 savePendingBindingOnce()，仅处理当前待确认请求，防重复提交。本次保存接口确认持久化后返回 true，明确拒绝返回 false，网络异常或结果不明返回 null 或抛错。不要把已有绑定 linked、HTTP 200 或提示文字当作本次保存成功。',
  'async function onCdsConfirm(event) { let saved; try { saved = await savePendingBindingOnce(); } catch { saved = null; } event.detail?.complete?.({ saved }); await refreshAccountState(); }',
  'complete 是 CDS 为这一次确认提供的回调，在刷新状态或站内跳转前调用。refreshAccountState() 重新查询并发布快照。取消只清理并刷新。等待或超时不重复写入，切换账号后丢弃旧响应。',
  '事件只触发界面操作。服务端对变更做防跨站请求校验，验证两边会话、一次性绑定请求和本人确认后才绑定。按签发者、受信任项目、账号库和稳定主体标识隔离绑定，同项目同账号库内复用，支持多账号选择和撤销，禁止按用户名或邮箱自动合并。无效、过期或取消都保留原登录方式。',
  '告诉我承接回调的服务和路径，等系统所有者在 CDS 批准后，仅在指定预览部署验证。实测无提示文案的首次绑定、退出后一键登录回跳、重绑被拒仍保留旧绑定、取消、超时和未授权场景。不要索要或输出任何密钥、令牌和密码。'
].join('\n');

export const previewSetupScript = String.raw`
  function installPreviewSetup(panel,discovery){
    var promptText=${JSON.stringify(projectSetupPrompt)};
    var tip=document.createElement('aside');
    tip.className='cds-setup-tip cds-decision cds-decision-compact';
    tip.dataset.preview='';
    tip.hidden=true;
    tip.setAttribute('role','status');
    tip.innerHTML='<h2 class="dd-title">接入一键登录</h2><p class="dd-copy"></p><footer class="dd-actions"><button type="button" class="dd-btn" data-later>不再提醒</button><button type="button" class="dd-btn" data-primary data-copy>复制接入提示词</button><a class="dd-btn" data-primary target="_blank" rel="noopener noreferrer"></a></footer>';
    panel.append(tip);
    var section=document.createElement('details');
    section.className='cds-setup';
    section.hidden=true;
    section.innerHTML='<summary class="cds-row"><span>一键登录接入</span></summary><p></p><footer><button type="button" class="cds-cta" data-copy>复制接入提示词</button><a target="_blank" rel="noopener noreferrer"></a></footer><textarea readonly hidden aria-label="手动复制接入提示词"></textarea>';
    var icon=panel.querySelector('.cds-account summary .cds-ico');
    if(icon)section.querySelector('summary').prepend(icon.cloneNode(true));
    section.querySelector('summary').append(panel.querySelector('.cds-foot .cds-chev').cloneNode(true));
    panel.querySelector('.cds-foot').prepend(section);
    var pending=0,delay=0,expiry=0,offer=null,seen=false,scope='',lastRead=0;
    var shown=new Set();
    var recentLogin=0,checkFrame=0;
    var loginMarker='cds:preview-login-page:v1';
    try{recentLogin=Number(sessionStorage.getItem(loginMarker))||0;}catch(_error){}
    function loginPage(){
      return /\/(?:login|sign-?in)(?:\/|$)/i.test(location.pathname)||!!document.querySelector('input[type="password"]');
    }
    function loggedInView(){
      // A UI hint only. Never inspect input values, cookies, storage belonging to the application or text.
      if(loginPage()){
        if(Date.now()-recentLogin>60000){
          recentLogin=Date.now();
          try{sessionStorage.setItem(loginMarker,String(recentLogin));}catch(_error){}
        }
        return false;
      }
      if(document.querySelector('[data-cds-authenticated="false"]'))return false;
      return !!document.querySelector('[data-cds-authenticated="true"],a[href="/logout"],form[action="/logout"],[aria-label="退出登录"],[aria-label="打开用户菜单"]')
        ||(Date.now()-recentLogin<300000&&!!document.querySelector('nav, [role="navigation"]'));
    }
    function hide(){
      clearTimeout(delay);delay=0;
      clearTimeout(expiry);expiry=0;
      tip.hidden=true;
    }
    function remember(){
      seen=true;
      shown.add(scope);
      try{localStorage.setItem(scope,'1');}catch(_error){}
    }
    function dismiss(){remember();hide();}
    tip.querySelector('[data-later]').onclick=dismiss;
    // A project can install its adapter before the owner enables preview login.
    // Only the server can tell us whether setup is still available.
    function blocksSetup(candidate=offer){
      var entry=authEntry();
      return (entry&&entry!=='bind')||(candidate?.mode==='portal'&&!!document.querySelector('.lg-console-shell[data-cds-portal-login="map.gateway.cds"]'));
    }
    function eligible(){
      return offer&&panel.isConnected&&!panel.hasAttribute('data-runtime')&&!panel.hasAttribute('data-stale')
        &&!panel.classList.contains('open')&&!document.hidden&&!blocksSetup()&&loggedInView()
        &&(authEntry()!=='bind'||!['busy','confirm'].includes(projectAccount.state));
    }
    function checkView(){
      checkFrame=0;
      if(!offer)return;
      if(blocksSetup()){populate(null);return;}
      if(seen&&tip.hidden)return;
      if(!eligible()){hide();return;}
      if(!seen&&offer.mode==='portal'&&document.querySelector('.lg-console-shell')){
        var gatewayHelp='模型网关使用独立账号。请在 MAP 预览绑定 CDS，再从 MAP 的「模型网关」入口进入。';
        if(tip.querySelector('p').textContent!==gatewayHelp){
          tip.querySelector('p').textContent=section.querySelector('p').textContent=gatewayHelp;
        }
      }
      if(seen||delay||!tip.hidden)return;
      delay=setTimeout(function(){
        delay=0;
        if(!eligible())return;
        remember();
        tip.hidden=false;
        expiry=setTimeout(hide,15000);
      },2500);
    }
    function schedule(){
      if(offer&&!checkFrame)checkFrame=requestAnimationFrame(checkView);
    }
    function populate(info){
      offer=null;hide();section.hidden=true;section.open=false;
      // On the first response there is no previous offer. Check the incoming
      // mode before exposing the section, even for a single animation frame.
      if(!info||!['project','portal'].includes(info.mode)||blocksSetup(info))return;
      var url;
      try{url=new URL(info.url);}catch(_error){return;}
      var portal=info.mode==='portal';
      if(url.protocol!=='https:'||url.username||url.password||url.origin===location.origin)return;
      if(portal?(url.href!==url.origin+'/'):(url.origin!==consoleOrigin||url.pathname!=='/cds-settings'||url.searchParams.get('setupProject')!==projectId||url.hash!=='#auth'))return;
      offer=info;
      scope='cds:preview-setup:v1:'+projectId+':'+info.mode;
      seen=shown.has(scope);
      try{seen=seen||localStorage.getItem(scope)==='1';}catch(_error){}
      var text=portal?'本入口使用独立登录。请先到项目主入口绑定 CDS 账号，再从主入口打开本服务。'
        :'这个项目还没接入一键登录。把提示词交给开发助手，完成接入后由 CDS 系统所有者确认。';
      [tip,section].forEach(function(box){
        box.querySelector('p').textContent=text;
        var link=box.querySelector('a');
        link.href=url.href;
        link.textContent=portal?'打开主入口':'去 CDS 确认';
        link.hidden=!portal&&box===tip;
        link.onclick=dismiss;
        var copy=box.querySelector('[data-copy]');
        copy.hidden=portal&&box===tip;
        copy.disabled=false;
        copy.textContent='复制接入提示词';
        copy.onclick=async function(){
          if(offer!==info||copy.disabled)return;
          var content=portal?'当前预览是已接入 CDS 的项目下的独立入口。请先检查项目主入口现有的单点登录和本服务的跳转能力，优先复用本人明确绑定后的主入口登录。独立身份域须单独登记，绝不替换已有项目授权、复用其他入口的回调或按同名账号自动绑定。不要改正式环境。':promptText;
          remember();clearTimeout(expiry);
          copy.disabled=true;
          try{
            await navigator.clipboard.writeText(content);
            if(offer!==info)return;
            copy.textContent='已复制';
            box.querySelector('p').textContent=portal?'已复制。请让开发助手核对主入口与当前服务的登录路径。':'粘贴给开发助手。登录服务就绪后，再到 CDS 确认。';
            if(box===tip){copy.hidden=true;link.hidden=false;expiry=setTimeout(hide,15000);}
          }catch(_error){
            if(offer!==info)return;
            hide();
            if(!panel.classList.contains('open'))panel.querySelector(panel.classList.contains('x')?'.cds-open':'.cds-fold').click();
            section.open=true;
            var field=section.querySelector('textarea');
            field.hidden=false;field.value=content;field.focus();field.select();
            section.querySelector('p').textContent='浏览器未允许复制，请手动复制下方提示词。';
          }finally{copy.disabled=false;}
        };
      });
      section.querySelector('textarea').hidden=true;
      section.hidden=false;
      schedule();
    }
    function inScope(){
      return !HOSTED_CDS&&window.top===window&&projectId&&consoleOrigin&&panel.isConnected;
    }
    function acceptStatus(result){
      if(!inScope()||blocksSetup())return;
      pending++;
      lastRead=Date.now();
      var next=result&&result.enabled===false?result.setup:null;
      if(offer&&offer.mode===next?.mode&&offer.url===next.url){schedule();return;}
      populate(next);
    }
    async function refresh(force){
      if(!inScope())return;
      if(blocksSetup()){pending++;populate(null);lastRead=0;return;}
      if(authEntry()==='bind'&&siteSignInPending)return;
      if(lastRead&&Date.now()-lastRead<(force?2000:60000)){schedule();return;}
      lastRead=Date.now();
      var request=++pending;
      function current(){return request===pending&&panel.isConnected&&!blocksSetup();}
      var shared=discovery?.();
      var result=shared?await shared:null;
      // Speculative discovery has no retries. Preserve setup's normal recovery
      // while this view still owns the request, including after a cancelled read.
      if(!result&&current())result=await readSiteSignInStatus(API+'/hosted-sso/panel/status','omit','enabled',current);
      if(current())acceptStatus(result);
    }
    function focus(){refresh(true);}
    window.addEventListener('focus',focus);
    document.addEventListener('visibilitychange',schedule);
    return {refresh:refresh,acceptStatus:acceptStatus,schedule:schedule,hide:hide,dispose:function(){
      pending++;hide();cancelAnimationFrame(checkFrame);
      window.removeEventListener('focus',focus);
      document.removeEventListener('visibilitychange',schedule);
    }};
  }
`;
