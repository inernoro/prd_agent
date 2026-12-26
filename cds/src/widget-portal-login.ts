// A secondary entrypoint cannot use the primary application's ticket or
// callback. Only its registered primary can report the read-only display hint.
export const portalLoginScript = String.raw`
  var portalLogin=null,cancelPortalProbe=null,portalNoticeShown=null,portalAutoRenewed=null;
  function matchesPortalForm(form,origin){
    return form.hidden&&form.method==='post'&&form.target==='_self'&&
      form.getAttribute('data-cds-portal-login')==='map.gateway.cds'&&
      form.getAttribute('action')===origin+'/api/v1/auth/cds/gateway/start'&&
      form.elements.length===1&&form.elements[0].type==='hidden'&&form.elements[0].name==='returnTo';
  }
  async function checkPortalLogin(form,status,current){
    if(!current()||status?.enabled!==false||status.setup?.mode!=='portal')return null;
    var url;
    try{url=new URL(status.setup.url);}catch(_invalid){return null;}
    var origin=url.origin;
    if(url.protocol!=='https:'||origin===location.origin||
      (status.setup.url!==origin&&status.setup.url!==origin+'/')||!matchesPortalForm(form,origin))return null;
    var hint=await new Promise(function(resolve){
      var frame=document.createElement('iframe');
      frame.hidden=true;
      frame.title='检查 CDS 登录状态';
      frame.referrerPolicy='no-referrer';
      frame.setAttribute('sandbox','allow-scripts allow-same-origin');
      frame.src=origin+'/api/v1/auth/cds/gateway/status';
      function finish(state){
        clearTimeout(timer);
        window.removeEventListener('message',receive);
        frame.remove();
        cancelPortalProbe=null;
        resolve(state);
      }
      function receive(event){
        if(event.origin!==origin||!frame.contentWindow||event.source!==frame.contentWindow||
          event.data?.type!=='map.gateway.cds')return;
        var state=event.data.status;
        if(['linked','unbound','switch-account','signed-out','unavailable'].includes(state))finish(state);
      }
      cancelPortalProbe=function(){finish(null);};
      var timer=setTimeout(function(){finish('unavailable');},9000);
      window.addEventListener('message',receive);
      document.body.appendChild(frame);
    });
    if(!hint||!current()||!matchesPortalForm(form,origin))return null;
    var action={unbound:'portal-bind','signed-out':'login','switch-account':'switch',unavailable:'retry'};
    return {form:form,origin:origin,linked:hint==='linked',action:action[hint]||''};
  }
  function syncPortalAction(){
    // The branch snapshot (which supplies the CDS origin) can arrive last.
    if(siteAccountAction==='login'||siteAccountAction==='switch'){
      siteAccountLogin='';
      try{
        var issuer=new URL(consoleOrigin);
        if(issuer.protocol==='https:'&&issuer.origin===consoleOrigin)siteAccountLogin=issuer.origin+'/login?choose_account=1';
      }catch(_invalid){}
    }
    if(portalNoticeShown===portalLogin.form)return;
    var form=portalLogin.form;
    portalNoticeShown=form;
    var message=form.getAttribute('data-cds-login-notice');
    if(!message||portalLogin.action&&portalLogin.action!=='retry')return;
    var box=v13Root.querySelector('.cds-feedback');
    clearTimeout(feedbackTimer);
    box.dataset.result='login-retry';
    box.textContent=message;
    feedbackTimer=setTimeout(function(){box.replaceChildren();},7000);
  }
  function tryAutoRenewPortal(){
    if(document.hidden||!siteSignInEnabled||!portalLogin?.linked||portalAutoRenewed===portalLogin.form||
      portalLogin.form?.getAttribute('data-cds-auto-renew')!=='1'||typeof signInToPreview!=='function')return;
    var started=signInToPreview();
    if(started){
      portalAutoRenewed=portalLogin.form;
      if(typeof portalLogin.form.removeAttribute==='function')portalLogin.form.removeAttribute('data-cds-auto-renew');
    }
  }
`;
