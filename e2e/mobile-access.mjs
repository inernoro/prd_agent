import assert from 'node:assert/strict';
import { chromium, devices } from '@playwright/test';
const { ACCESS_TARGET:target, ACCESS_COMMIT:commit } = process.env;
assert.equal(target,'production');
const origin='https://map.ebcone.net';
const mark=n=>console.log('STEP',n);
async function login(page){
  page.setDefaultTimeout(15000);
  const v=await (await page.request.get(origin+'/api/version',{maxRedirects:0})).json();
  assert.ok(v.actualCommit===commit);
  const html=await page.request.get(origin+'/',{maxRedirects:0});
  assert.ok(html.status()===200&&(await html.text()).includes('-'+commit+'.js'));
  mark('public version '+commit);
  let s='';for await (const chunk of process.stdin) s+=chunk;
  const u=s.match(/登录地址:\s*(https:\/\/\S+)/)?.[1];
  assert.ok(u&&new URL(u).origin===origin);
  await page.goto(u,{waitUntil:'domcontentloaded',timeout:30000}).catch(()=>{throw Error('sign-in unavailable')});
  await page.locator('.mobile-home').first().waitFor({timeout:26000});
  assert.ok(new URL(page.url()).origin===origin);mark('signed in');
}
const pause=(p,n=650)=>p.waitForTimeout(n);
const works=p=>p.locator('.mobile-home .person-line');
const nav=p=>p.getByRole('navigation',{name:'主导航'});
const group=p=>p.locator('.surface-nav-tabs').first();
const tab=(p,name)=>group(p).getByRole('button',{name,exact:true});
const btn=(p,name)=>p.getByRole('button',{name,exact:true}).first();
const dialog=(p,name)=>p.getByRole('dialog',{name,exact:true});
const section=p=>p.getByRole('button',{name:/切换报告栏目/}).first();
async function choose(p,name,label,inspectOptions) {
  await btn(p,name).tap();
  const sheet=dialog(p,name);await sheet.waitFor();
  if(inspectOptions)await inspectOptions();
  await btn(sheet,label).tap();
  await sheet.waitFor({state:'hidden'});await pause(p,300);
}
const modal=p=>p.locator('[aria-label="作品详情"][role=dialog],body > .fixed.inset-0.z-\\[200\\]').last();
async function theme(p,key){
  if(await p.evaluate(()=>(document.documentElement.dataset.theme||'dark'))!==key){
    await p.getByRole('switch',{name:'夜间模式'}).first().tap();
    await p.waitForFunction(x=>(document.documentElement.dataset.theme||'dark')===x,key);await pause(p)
  }
}



import {createHash} from "node:crypto";
const alias=v=>createHash("sha256").update("public-work/v1/"+v).digest("hex").slice(0,16);
const stage=(k,o)=>console.log('STAT',k,JSON.stringify(o));
const pathname=r=>new URL(r.url()).pathname;
const view=async(p,url)=>{await p.goto(origin+url,{waitUntil:'domcontentloaded'});await pause(p,650)};
const listen=(p,pattern,ms=11000)=>p.waitForResponse(r=>pattern.test(pathname(r))&&r.request().method()==='GET',{timeout:ms}).then(async r=>{if(r.status()!==200)return {code:r.status()};let b=await r.json();return b.success?b.data:{code:'business-error'}}).catch(()=>null);
const bounds=async l=>l.evaluate(e=>{const b=e.getBoundingClientRect(),h=document.elementFromPoint(b.left+b.width/2,b.top+b.height/2);return [Math.round(b.width),Math.round(b.height),e.contains(h),b.left>=-1&&b.right<=innerWidth+1,b.top>=0&&b.bottom<=innerHeight+1]});
const groupBy=values=>{const out={};for(const v of values)out[v]=(out[v]||0)+1;return out};
const classify=href=>{try{const u=new URL(href,origin);return [
u.origin===origin?'origin':/^(?:cfi|cdn|file|cos|img|assets|static|images?)\.(?:miduo\.org|ebcone\.net)$/.test(u.hostname)?u.hostname:u.hostname.endsWith('.myqcloud.com')?'cos':u.hostname.endsWith('.miduo.org')?'miduo':u.hostname.endsWith('.ebcone.net')?'ebcone':'other',
u.protocol.slice(0,-1),u.pathname.match(/\.(png|gif|jpg|avif|webp|jpeg|svg|bmp)$/i)?.[1]||'none',
u.pathname.match(/^\/(api|assets?|public|data|uploads?|images?|visual-agent|literary-agent|image-master|storage|prod|dev|preview|test)\//)?.[1]||'other',
u.search?'query':'plain',u.pathname.match(/[a-f0-9]{64}/i)?'content':'opaque'].join('/')}catch{return 'invalid'}};
const nameOf=(e)=>[e.name,e.stack?.split('\n').find(s=>s.includes('mobile-access.mjs'))?.match(/mjs:\d+:\d+/)?.[0]];
async function job(key,fn) {try{await fn();stage('done',key)}catch(e){stage('stop',[key,...nameOf(e)]);process.exitCode=1}}
async function historyCheck(p){
  const pending=listen(p,/\/quick-creation\/works$/);
  await view(p,'/quick-creation-agent');const data=await pending;
  const videos=(data?.items||[]).filter(x=>x.kind==='video');
  stage('video-history',{available:!!data?.items,status:data?.code,total:data?.total,visible:videos.length,ready:videos.filter(x=>['done','trial-ready','completed','ready'].includes(x.status)).length});
}
async function availableTeams(p){
  const answer=listen(p,/\/report-agent\/teams$/);
  await view(p,'/report-agent?tab=team');const teams=await answer;
  stage('teams',{available:!!teams?.items,code:teams?.code,count:teams?.items?.length});
  if(!teams?.items?.length)return;
  const tab=btn(p,'问题'),team=p.getByLabel('选择团队',{exact:true}),week=p.getByLabel('周次',{exact:true});
  await tab.waitFor();await pause(p,900);
  let checked=0;
  for(let i=0;i<Math.min(3,await team.locator('option').count());i++){
    if(i){await team.selectOption({index:i});await pause(p,950);}
    if(!await tab.isVisible())break;
    const read=async (fn)=>{let got=listen(p,/\/teams\/[^/]+\/issues$/,8000);await fn();let d=await got;await pause(p,670);return d};
    let list=await read(()=>tab.tap());
    if(!list?.items){stage('issue-response',list?.code||0);break}
    const now=Number(await week.inputValue());
    for(let j=0;j<12&&now-j>0;j++){
      if(j)list=await read(()=>week.selectOption(String(now-j)));
      if(!list?.items)break;checked++;
      if(list.items.length>0){
        stage('match',[checked,list.weekYear,list.weekNumber,list.items.length,list.categories?.length,list.statuses?.length]);
        const row=p.getByText(list.items[0].content.slice(0,10),{exact:false}).first();
        if(await row.isVisible()){await row.scrollIntoViewIfNeeded();stage('matched-content',await bounds(row))}
        const cat=list.categories?.find(x=>x.key===list.items[0].categoryKey);
        if(cat&&await btn(p,cat.label).isVisible()){const d=await read(()=>btn(p,cat.label).tap());stage('selected-filter',[!!d?.items,d?.items?.length]);}
        return
      }
    }
  }
  stage('official-team-weeks',checked);
}
const browser=await chromium.launch();
try{
 const ctx=await browser.newContext({...devices['iPhone 13'],viewport:{width:375,height:812},isMobile:true,hasTouch:true,deviceScaleFactor:3,locale:'zh-CN'});
 const p=await ctx.newPage();

 await job('login',async()=>{await login(p,'chromium');await pause(p,1400)});
 p.setDefaultTimeout(9000);
 if(!process.exitCode){
   await job('records',()=>historyCheck(p));await job('team-issues',()=>availableTeams(p));
 }
}finally{await browser.close()}
