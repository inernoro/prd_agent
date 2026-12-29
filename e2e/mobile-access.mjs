import assert from 'node:assert/strict';
import { chromium, devices } from '@playwright/test';
const { ACCESS_TARGET:target, ACCESS_COMMIT:commit } = process.env;
assert.equal(target, 'preview');
const origin='https://mobile-report-works-access-codex-prd-agent.miduo.org';
assert.match(commit,/^[a-f0-9]{40}$/);
const results = { target, origin, commit, cases:[], measurements:[] };
const mark = name => { results.cases.push(name); console.log(name); };
async function login(page, engine) {
  page.setDefaultTimeout(21000);
  const html = await page.request.get(origin+'/',{maxRedirects:0});
  assert.equal(html.status(),200);
  const entry = (await html.text()).match(/src="(\/assets\/index-[\w-]+\.js)"/)?.[1];
  assert.ok(entry);
  {
    assert.equal(entry,process.env.ACCESS_ENTRY);
    assert.equal(html.headers()['x-cds-branch'], 'prd-agent-codex-mobile-report-works-access');
  }
  results.entry=entry;
  {    await page.goto(origin+'/',{waitUntil:'domcontentloaded',timeout:30000});mark(engine+' preview loaded');
    const user = page.locator('input[autocomplete="username"]').first();
    const form = page.getByRole('button',{name:'登录 / 注册',exact:true});
    await user.or(form).first().waitFor();
    if (!await user.isVisible()) await form.click();
    assert.equal(new URL(page.url()).origin,origin);
    await user.fill(process.env.E2E_USER);
    await page.locator('input[autocomplete="current-password"]').first().fill(process.env.E2E_PASSWORD);
    const [resp] = await Promise.all([page.waitForResponse(r=>new URL(r.url()).pathname==='/api/v1/auth/login' && r.request().method()==='POST'),page.getByRole('button',{name:'开始身份确认',exact:true}).click({noWaitAfter:true,timeout:12500})]);
    assert.equal(resp.status(),200);
    mark(engine+' login responded');
  }
  await page.locator('.mobile-home .mh-grid').first().waitFor({timeout:28000});
  assert.equal(new URL(page.url()).origin,origin);
  assert.ok(await page.locator('script[src="'+entry+'"]').count());
  mark(engine+' verified frontend '+commit);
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

import {readFileSync} from 'node:fs';
const tasks=[
 {categoryKey:'build',statusKey:'open',content:'周次切换后还显示上周的问题'},
 {categoryKey:'build',statusKey:'closed',content:'手机横屏的标题在返回后被截断'},
 {categoryKey:'policy',statusKey:'open',content:'团队周报的提交范围需要再次确认'}
];
const cats=[{key:'build',label:'研发与交付'},{key:'policy',label:'流程问题'}],states=[{key:'open',label:'待处理'},{key:'closed',label:'已解决'}];
const issuePath=/\/report-agent\/teams\/[^/]+\/issues(?:\?|$)/;
let record=[],failNext=false;
async function examples(p){
  await p.route(issuePath,async route=>{
    const req=route.request(),u=new URL(req.url());if(req.method()!=='GET'||u.origin!==origin)return route.continue();
    const q=u.searchParams,team=u.pathname.split('/').at(-2);
    stage('sample-issue',true); const items=tasks.map((v,i)=>({...v,userName:i===1?'孟遥':'李青',userId:'member-'+(i===1?1:2),sectionTitle:'本周问题',itemIndex:i,sectionIndex:0,reportId:'demo-'+i,updatedAt:'2026-12-28T08:00:00Z',imageUrls:[]}))
      .filter(v=>(!q.get('categoryKey')||v.categoryKey===q.get('categoryKey'))&&(!q.get('statusKey')||v.statusKey===q.get('statusKey')));
    record.push([!!q.get('categoryKey'),!!q.get('statusKey'),items.length]);
    if(failNext){failNext=false;return route.fulfill({json:{success:false,data:null,error:{code:'SERVICE_UNAVAILABLE',message:'test'}}})}
    return route.fulfill({json:{success:true,error:null,data:{weekYear:Number(q.get('weekYear')),weekNumber:Number(q.get('weekNumber')),team:{id:team,name:'研发'},categories:cats,statuses:states,items,totalCount:items.length,visibilityScope:'full_team'}}});
  });
  const films=['landscape','portrait'].map((aspect,i)=>{const id=(i?'a':'b').repeat(32);return {aspect,id,runId:id,title:(i?'竖屏影片':'横屏影片')+' · 本周项目进展与下周安排，供团队回看',kind:'video',templateId:'sketchnote',templateName:'视觉笔记',ownerName:'设计组与研发团队',mine:false,durationSec:19,updatedAt:'2026-12-27T01:00:00Z',publishStatus:'done'}});
  await p.route(/\/quick-creation\/(?:assets\?|runs\/(?:a{32}|b{32}))/,async route=>{
    const u=new URL(route.request().url());if(u.origin!==origin||route.request().method()!=='GET')return route.continue();
    stage('sample-video',u.pathname.endsWith('/assets')?'list':u.pathname.endsWith('/film-bundle')?'film':'run');if(u.pathname.endsWith('/assets')&&u.searchParams.get('kind')==='video')return route.fulfill({json:{success:true,error:null,data:{items:films,total:films.length}}});
    const app=films.find(e=>u.pathname.includes('/'+e.id));if(!app)return route.continue();
    if(u.pathname.endsWith('/'+app.id))return route.fulfill({json:{success:true,error:null,data:{...app,status:'done',isOwner:false,bundleUrl:u.pathname+'/film-bundle',publish:{status:'none'}}}});
    if(u.pathname.endsWith('/film-bundle')){
      const source=app.aspect==='portrait'?'e2e/fixtures/media/portrait-motion-baseline.mp4':'cds/web/public/tutorials/starter-lab/media/account-grant-recovery.mp4';
      const clip=readFileSync(source).toString('base64');
      return route.fulfill({contentType:'text/html',body:'<!doctype html><style>html,body,video{display:block;width:100%;height:100%;background:black;margin:0}button{position:absolute;top:40%;left:40%;height:44px;min-width:44px}</style><video muted playsinline preload="auto" src="data:video/mp4;base64,'+clip+'"></video><button onclick="const v=document.querySelector(\'video\');if(v.paused){v.play();this.innerText=\'暂停\'}else{v.pause();this.innerText=\'播放\'}">播放</button>'});
    }
    return route.continue()
  });
}
const size=async p=>p.evaluate(()=>[innerWidth,innerHeight,document.body.scrollWidth]);
async function demoIssues(p,strict){
  await view(p,'/report-agent?tab=team');const tab=btn(p,'问题');await tab.waitFor();await pause(p,650);await tab.tap();
  const first=p.getByText(tasks[0].content,{exact:true}).first();await first.waitFor();
  const count=async()=>{await pause(p,470);let v=[];for (const t of tasks)v.push(await p.getByText(t.content,{exact:true}).first().isVisible());return v};
  const cat=btn(p,'选择问题分类'),status=btn(p,'选择问题状态');stage('choices',[await bounds(cat),await bounds(status),await size(p)]);
  assert.deepEqual(await count(),[true,true,true]);
  await choose(p,'选择问题分类',cats[0].label);
  assert.deepEqual(await count(),[true,true,false]);
  await choose(p,'选择问题状态',states[1].label);
  assert.deepEqual(await count(),[false,true,false]);
  const last=p.getByText(tasks[1].content,{exact:true}).first();await last.scrollIntoViewIfNeeded();await pause(p,450);stage('filtered',[await bounds(last),record.slice(-3)]);
  await choose(p,'选择问题分类','全部分类');await choose(p,'选择问题状态','全部状态');
  assert.deepEqual(await count(),[true,true,true]);
  await choose(p,'选择问题状态',states[0].label);
  const idx=record.length;
  await btn(p,'团队周次').tap();const pane=dialog(p,'团队周次');await pane.waitFor();await pause(p,400);const w=pane.getByLabel('周次',{exact:true});const box=await bounds(w);
  await w.selectOption(String(Number(await w.inputValue())-1));await pane.waitFor({state:'hidden'});await pause(p,690);
  stage('period',[box,record.slice(idx),await count()]);
  if(strict){assert.ok(box[1]>=44);assert.deepEqual(record.slice(idx),[[false,false,3]])}
  await choose(p,'选择问题分类',cats[1].label);
  const index=record.length;await btn(p,'选择团队').tap();const teams=dialog(p,'选择团队');await teams.waitFor();await pause(p,410);
  const alt=teams.locator('button[aria-pressed=false]').first();await alt.tap();await teams.waitFor({state:'hidden'});await pause(p,900);
  const keep=(await tab.getAttribute('aria-pressed'))==='true';stage('changed-team',[keep,record.slice(index)]);
  if(strict){assert.ok(keep);assert.deepEqual(record.slice(index),[[false,false,3]])}
  if(!keep)await tab.tap();
  assert.deepEqual(await count(),[true,true,true]);
  failNext=true;await choose(p,'选择问题分类',cats[0].label);await pause(p,600);
  const tryAgain=btn(p,'重新加载问题');
  stage('read-error',[await tryAgain.isVisible(),await p.getByText(/本周暂无符合筛选条件/).isVisible()]);
  if(strict){await tryAgain.tap();assert.deepEqual(await count(),[true,true,false]);}
}
async function videoCase(p,route,aspect,strict){
  const card=p.locator('[data-video-shelf="'+(route.includes('showcase')?'showcase':'team')+'"] [data-video-card]').nth(aspect==='portrait'?1:0);
  await view(p,route);await card.waitFor();await card.scrollIntoViewIfNeeded();await pause(p,600);await card.tap();
  const modal=p.locator('[data-video-preview]'),frame=modal.locator('iframe'),close=btn(modal,'关闭预览');
  await frame.waitFor({timeout:17000});await pause(p,690);
  const frameBox=await bounds(frame),panel=await bounds(modal),exit=await bounds(close);
  const clip=frame.contentFrame().locator('video'),play=frame.contentFrame().getByRole('button');
  stage('geometry',{aspect,window:await size(p),frameBox,panel,exit,inside:await modal.evaluate(e=>[e.scrollHeight-e.clientHeight,e.scrollWidth-e.clientWidth])});
  await play.tap();await pause(p,980);
  const a=await clip.evaluate(v=>[v.currentTime>0,!v.paused,v.readyState,v.videoWidth,v.videoHeight,v.error?.code]);
  await play.tap();const time=await clip.evaluate(v=>v.currentTime);await pause(p,540);const halt=await clip.evaluate((v,t)=>v.paused&&Math.abs(v.currentTime-t)<.08,time);
  await play.tap();await pause(p,680);const resume=await clip.evaluate((v,t)=>v.currentTime>t+.08,time);
  stage('playback',[aspect,a,halt,resume]);
  if(aspect==='portrait')await p.goBack();else await close.tap();
  await modal.waitFor({state:'hidden'});await card.waitFor();
  stage('exit',[await card.isVisible(),!new URL(p.url()).searchParams.has('filmPreview')&&!new URL(p.url()).searchParams.has('watch')]);
  assert.ok(a[0]&&a[1]&&halt&&resume);
  if(strict){assert.ok(exit[2]&&exit[0]>=44&&exit[1]>=44&&frameBox[3]&&frameBox[4]);assert.ok(panel[1]-frameBox[1]<126);assert.ok(Math.abs(frameBox[0]/frameBox[1]-(aspect==='portrait'?9/16:16/9))<.04)}
}

const strict=false;
const browser=await chromium.launch({channel:'chrome'});
const mode=process.env.MAP_THEME==='chromium'?'dark':'light';
try{
 const ctx=await browser.newContext({...devices['iPhone 13'],viewport:{width:375,height:812},isMobile:true,hasTouch:true,deviceScaleFactor:3,locale:'zh-CN'});
 const p=await ctx.newPage();
 await job('login',async()=>{await login(p,mode);await pause(p,1200);await theme(p,mode)});
 p.setDefaultTimeout(8500);
 if(!process.exitCode){
   stage("source","in-memory example issues and repository MP4 on live preview, no server writes");
   await examples(p);
   await job('issues',()=>demoIssues(p,strict));
   await job('landscape',()=>videoCase(p,'/showcase?type=video','landscape',strict));
   await job('portrait',()=>videoCase(p,'/showcase?type=video','portrait',strict));
   await p.setViewportSize({width:320,height:568});
   await job('small',()=>videoCase(p,'/videos#team','portrait',strict));
 }
}finally{await browser.close()}
