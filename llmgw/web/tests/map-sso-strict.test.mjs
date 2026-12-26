import test from 'node:test';
import assert from 'node:assert/strict';
import {fileURLToPath} from 'node:url';
import {JSDOM} from 'jsdom';
import {createServer} from 'vite';
import React,{act} from 'react';

test('StrictMode合法一次性链接只发一次exchange，fragment清除后保留明确拒绝恢复',async()=>{
 const fakeCode='a'.repeat(43);const dom=new JSDOM('<div id="root"></div>',{url:'http://localhost/auth/map#code='+fakeCode,pretendToBeVisual:true});const names=['window','document','HTMLElement','Event','CustomEvent','localStorage','sessionStorage','BroadcastChannel','fetch','Image','requestAnimationFrame','cancelAnimationFrame'];const previous=Object.fromEntries(names.map(n=>[n,globalThis[n]]));for(const n of names.filter(n=>!['fetch','BroadcastChannel'].includes(n)))globalThis[n]=dom.window[n];globalThis.BroadcastChannel=undefined;globalThis.IS_REACT_ACT_ENVIRONMENT=true;const calls=[];
 // This case proves one-time authorization, not media playback (covered in cloud browsers).
 dom.window.matchMedia=()=>({matches:true,addEventListener(){},removeEventListener(){}});
 dom.window.HTMLMediaElement.prototype.load=()=>{};
 dom.window.HTMLMediaElement.prototype.pause=()=>{};
 dom.window.HTMLMediaElement.prototype.play=()=>Promise.resolve();
 globalThis.fetch=async(input,init)=>{const path=String(input);if(path.endsWith('/auth/map-sso')){calls.push(JSON.parse(init.body));return new Response(JSON.stringify({success:false,data:null,error:{code:'INVALID_MAP_SSO',message:'fixture rejected one-time authorization'}}),{status:401,headers:{'Content-Type':'application/json'}});}return new Response(JSON.stringify({success:true,data:{status:'ok',mapHomeUrl:'https://example.test/'},error:null}),{status:200,headers:{'Content-Type':'application/json'}});};
 const router=await import('react-router-dom');globalThis.__ssoRouter={...router.default,...router};const server=await createServer({root:process.env.W2_TEST_ROOT||fileURLToPath(new URL('../',import.meta.url)),server:{middlewareMode:true},appType:'custom',logLevel:'silent',optimizeDeps:{noDiscovery:true},ssr:{noExternal:['react-router-dom']},plugins:[{name:'strict-sso-router',enforce:'pre',resolveId(id){if(id==='react-router-dom')return '\0strict-sso-router';},load(id){if(id==='\0strict-sso-router')return Object.keys(globalThis.__ssoRouter).filter(n=>n!=='default').map(n=>`export const ${n}=globalThis.__ssoRouter.${n};`).join('\n');}}]});let root;
 try{const {createRoot}=await import('react-dom/client');const {AuthProvider}=await server.ssrLoadModule('/src/lib/auth.tsx');const {MapSsoPage}=await server.ssrLoadModule('/src/pages/MapSsoPage.tsx');const api=await server.ssrLoadModule('/src/lib/api.ts');root=createRoot(document.getElementById('root'));await act(async()=>root.render(React.createElement(React.StrictMode,{},React.createElement(AuthProvider,{},React.createElement(globalThis.__ssoRouter.MemoryRouter,{},React.createElement(MapSsoPage))))));assert.equal(calls.length,1,'strict render must neither consume a valid link before exchange nor exchange it twice');assert.equal(calls[0].code,fakeCode);assert.equal(window.location.hash,'');assert.match(document.querySelector('[role="alert"]').textContent,/安全登录未完成/);assert.equal([...document.querySelectorAll('a')].find(n=>n.textContent.includes('返回 MAP')).getAttribute('href'),'https://example.test/');
  api.setSession({token:'preview-jwt-token',username:'alice',displayName:'Alice',identityProvider:'map',expiresAt:new Date(Date.now()+3600_000).toISOString(),tenant:{id:'t1',name:'T1',role:'admin',teamIds:[]}});
  let probeHits=0;
  globalThis.fetch=async()=>{probeHits++;if(probeHits===1)return new Response(JSON.stringify({success:false,data:null,error:{code:'PREVIEW_SESSION_CHECK_UNAVAILABLE',message:'预览登录状态核验暂时不可用'}}),{status:503,headers:{'Content-Type':'application/json'}});return new Response(JSON.stringify({success:true,data:{items:[],total:0},error:null}),{status:200,headers:{'Content-Type':'application/json'}});};
  const recovered=await api.getPlatforms();
  assert.equal(recovered.success,true,'瞬时 503 自动退避重试 1 次后恢复');
  assert.equal(probeHits,2);
  assert.equal(api.getToken(),'preview-jwt-token','瞬时 503 不得清空本地 token');
  globalThis.fetch=async()=>new Response(JSON.stringify({success:false,data:null,error:{code:'PREVIEW_SESSION_CHECK_UNAVAILABLE',message:'预览登录状态核验暂时不可用'}}),{status:503,headers:{'Content-Type':'application/json'}});
  const stillDown=await api.getPlatforms();
  assert.equal(stillDown.success,false);
  assert.equal(api.getToken(),'preview-jwt-token','源站持续滚动重启返回 503 时仍保留本地登录态');
  globalThis.fetch=async()=>new Response(JSON.stringify({success:false,data:null,error:{code:'UNAUTHORIZED',message:'已失效'}}),{status:401,headers:{'Content-Type':'application/json'}});
  await api.getPlatforms();
  assert.equal(api.getToken(),null,'明确 401 吊销或过期时立即清除本地 token');
  assert.equal(dom.window.sessionStorage.getItem('llmgw.mapExpired'),'1','MAP 联合会话被动过期时记录单次自动续签标记');
  api.clearSession();
  assert.equal(dom.window.sessionStorage.getItem('llmgw.mapExpired'),null,'主动退出登录时清除自动续签标记');
 }finally{if(root)await act(async()=>root.unmount());await server.close();dom.window.close();for(const n of names)globalThis[n]=previous[n];delete globalThis.IS_REACT_ACT_ENVIRONMENT;delete globalThis.__ssoRouter;}
});
