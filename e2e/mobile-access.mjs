import assert from 'node:assert/strict';
import { readFileSync, unlinkSync, mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { chromium, webkit, devices } from '@playwright/test';
import { shot, box, clearBoxes, createMobileContext, writeManifest } from '../.claude/skills/create-visual-test-to-kb/scripts/harness.mjs';
const { ACCESS_TARGET:target, ACCESS_COMMIT:commit, RUNNER_TEMP:tmp } = process.env;
const origin = { production:'https://map.ebcone.net', preview:'https://mobile-report-works-access-codex-prd-agent.miduo.org' }[target];
const prod = target === 'production';
assert.ok(origin && tmp && /^[\da-f]{40}$/.test(commit));
const out = join(tmp, 'access');
mkdirSync(out,{recursive:true});
const results = { target, origin, commit, cases:[], measurements:[] };
const mark = name => { results.cases.push(name); console.log(name); };
async function login(page, engine) {
  const html = await page.request.get(origin+'/',{maxRedirects:0});
  assert.equal(html.status(),200);
  const entry = (await html.text()).match(/src="(\/assets\/index-[\w-]+\.js)"/)?.[1];
  assert.ok(entry);
  if (prod) assert.ok(entry.endsWith('-'+commit+'.js'),'entry bundle SHA mismatch');
  else {
    assert.equal(entry,process.env.ACCESS_ENTRY);
    assert.equal(html.headers()['x-cds-branch'], 'prd-agent-codex-mobile-report-works-access');
  }
  results.entry=entry;
  if (prod) {
    const v = await (await page.request.get(origin+'/api/version')).json();
    assert.equal(v.actualCommit,commit);
    const file = join(tmp, 'mobile-'+engine);
    const url = readFileSync(file,'utf8').match(/登录地址:\s*(https:\/\/\S+)/)?.[1];
    unlinkSync(file);
    assert.ok(url && new URL(url).origin===origin);
    await page.goto(url,{waitUntil:'domcontentloaded'}).catch(()=>{throw new Error('smoke sign-in unavailable')});
  } else {
    await page.goto(origin+'/',{waitUntil:'domcontentloaded'});
    const user = page.locator('input[autocomplete="username"]').first();
    const form = page.getByRole('button',{name:'登录 / 注册',exact:true});
    await user.or(form).first().waitFor();
    if (!await user.isVisible()) await form.click();
    assert.equal(new URL(page.url()).origin,origin);
    await user.fill(process.env.E2E_USER);
    await page.locator('input[autocomplete="current-password"]').first().fill(process.env.E2E_PASSWORD);
    const [resp] = await Promise.all([page.waitForResponse(r=>new URL(r.url()).pathname==='/api/v1/auth/login' && r.request().method()==='POST'),page.getByRole('button',{name:'开始身份确认',exact:true}).click()]);
    assert.equal(resp.status(),200);
    assert.ok((await resp.json()).success);
  }
  await page.locator('.mobile-home .mh-grid').first().waitFor({timeout:45000});
  assert.equal(new URL(page.url()).origin,origin);
  assert.ok(await page.locator('script[src="'+entry+'"]').count());
  mark(engine+' verified frontend '+commit);
}

import {createHash} from 'node:crypto';
function watch(page,engine) {
  const record={engine,avatars:[],errors:[],events:[]};
  (results.network??=[]).push(record);
  page.on('response',r=>{
    const url=new URL(r.url());
    if(url.pathname.includes('/icon/backups/head/')) {
      const same=createHash('sha256').update(url.pathname).digest('hex')==='a009eede276936ae5a9dca33e3c06408d5e313d46debb5438f1985b8e97789c3';
      record.avatars.push({status:r.status(),match:same,source:url.hostname==='cfi.miduo.org'?'current':'alternate'});
    }
    if(!prod && r.request().resourceType()==='image' && url.protocol==='https:'){
      const shape=url.pathname.split('/').slice(1,4).map(word=>/^(data|icon|visual-agent|literary-agent|image-master|backups|img|images|image|assets|uploads|public|files|api|v1|v2|head|generated|media|prd-agent|upload)$/.test(word)?word:'*').join('/');
      const host=/\.(?:miduo\.org|ebcone\.net)$/.test(url.hostname)?url.hostname:url.origin===origin?'preview':url.hostname.endsWith('myqcloud.com')?'cos':'external';
      const key=[host,shape,url.pathname.match(/\.(jpg|jpeg|gif|webp|png|svg|avif)$/i)?.[1]??'-',!!url.search,r.status()].join(' ');
      record.images??={};record.images[key]=(record.images[key]??0)+1;
    }
    if(!prod && url.pathname.includes('authz/me')&&r.ok())r.json().then(j=>{record.config=[!!j.data?.cdnBaseUrl,!!j.data?.legacyCdnBaseUrl]}).catch(()=>{});
    if(!prod&&r.status()>=400 && url.pathname.startsWith('/api/')) record.errors.push([url.pathname.split('/').slice(0,4).join('/'),r.status()]);
  });
  page.on('requestfailed',r=>{if(r.resourceType()==='image'&&!prod)(record.missed??=[]).push(r.failure()?.errorText?.split(' ')[0].slice(0,35))});
  page.on('pageerror',e=>record.events.push(e.name));
}
const pause=(p,n=650)=>p.waitForTimeout(n);
const works=p=>p.locator('.mobile-home .person-line');
const nav=p=>p.getByRole('navigation',{name:'主导航'});
const group=p=>p.locator('.surface-nav-tabs').first();
const tab=(p,name)=>group(p).getByRole('button',{name,exact:true});
const btn=(p,name)=>p.getByRole('button',{name,exact:true}).first();
const dialog=(p,name)=>p.getByRole('dialog',{name,exact:true});
const section=p=>p.getByRole('button',{name:/切换报告栏目/}).first();
async function choose(p,name,label,snapshot) {
  await btn(p,name).tap();
  const sheet=dialog(p,name);await sheet.waitFor();
  if(snapshot)await snapshot();
  await btn(sheet,label).tap();
  await sheet.waitFor({state:'hidden'});await pause(p,300);
}
const modal=p=>p.locator('[aria-label="作品详情"][role=dialog],body > .fixed.inset-0.z-\\[200\\]').last();
const home=async p=>{await nav(p).getByRole('button',{name:/首页/}).first().tap();await p.locator('.mobile-home .mh-grid').first().waitFor();await pause(p)};
async function readHome(p,engine){
  await pause(p,1700);
  const rows=works(p);
  if(await rows.count()) await rows.first().scrollIntoViewIfNeeded();
  await pause(p,1800);
  const state=await p.evaluate(()=>{
    const measure=el=>({loaded:!!el?.naturalWidth,legacy:el?.dataset.legacyApplied==='1',fallback:el?.dataset.fallbackApplied==='1',initial:!el});
    return {works:[...document.querySelectorAll('.mobile-home .person-line')].map(e=>measure(e.querySelector('img'))),
      images:[...document.querySelectorAll('img')].filter(i=>i.currentSrc.includes('/icon/backups/head/')).map(measure),
      broken:[...document.images].filter(i=>i.currentSrc&&i.complete&&!i.naturalWidth).length};
  });
  results.measurements.push({engine,home:state});
}
async function save(p,name,delay=950){
  await pause(p,delay); await p.evaluate(()=>document.fonts.ready);
  const info=await p.evaluate(()=>{
    const clipped=[];
    const main=document.querySelector('.mh-sheet[data-state=open]')??document.querySelector('[aria-label="作品详情"]')??document.querySelector('main')??document.body;
    for (const el of main.querySelectorAll('button,input,select,textarea,[role=button]')) {
      const rect=el.getBoundingClientRect();
      if(!rect.width||rect.bottom<0||rect.top>=innerHeight) continue;
      if(rect.left<-1 || rect.right>innerWidth+1)clipped.push([el.tagName,Math.round(rect.x),Math.round(rect.width),el.closest('.surface-nav-tabs')?'tab':'']);
    }
    const area=Array.from(main.querySelectorAll('[data-work-content], [data-tour-id=report-overview] section, [data-testid=monthly-report-list] h3,textarea')).find(el=>el.getBoundingClientRect().height>0);
    const taps=[...document.querySelectorAll('button[aria-label="报告快捷操作"],button[aria-label="作品更多"],button[aria-label="周次范围"],button[aria-label="选择月份"],button[aria-label="月报范围"],button[aria-label="周报更多"],button[aria-label^="切换报告栏目"],button[aria-label="选择团队"],button[aria-label="团队周次"]')].map(el=>{const r=el.getBoundingClientRect();return [el.getAttribute("aria-label"),r.width,r.height]});
    const root=document.querySelector('[data-cds-widget-root]');
    const guard=main.matches('.mh-sheet')&&root?[root.getAttribute('aria-hidden'),getComputedStyle(root).isolation,getComputedStyle(root).display]:null;
    return {guard,taps,contentTop:area?.getBoundingClientRect().y,width:innerWidth,height:innerHeight,theme:document.documentElement.dataset.theme,clipped:clipped.slice(0,16),body:document.body.scrollWidth,route:location.pathname.split('/')[1],visible:!!document.body.innerText.trim(),broken:[...document.images].filter(i=>i.complete&&i.currentSrc&&!i.naturalWidth).length};
  });
  results.measurements.push({name,...info});
  await p.screenshot({path:join(out,name+'.png'),scale:'css',animations:'disabled'});
  mark(name);
  assert.ok(info.taps.every(([,w,h])=>w>=44&&h>=44),name+' phone touch size');
  assert.ok(info.body<=info.width+1,name+' page overflow');
  if(info.guard) assert.deepEqual(info.guard,['true','isolate','block'],name+' preview overlay');
}
async function theme(p,key){
  if(await p.evaluate(()=>(document.documentElement.dataset.theme||'dark'))!==key){
    await p.getByRole('switch',{name:'夜间模式'}).first().tap();
    await p.waitForFunction(x=>(document.documentElement.dataset.theme||'dark')===x,key);await pause(p)
  }
}

const evidence=async(p,engine,el,name,title,expectText,stage,id='report')=>{
  if(engine==='webkit')name='1'+name.slice(1);
  await box(p,el,name.endsWith('-month') ? '写月报' : title.split(/[，。]/)[0].slice(0,8));
  try{
    await shot(p,out,name,title,{theme:await p.evaluate(()=>document.documentElement.dataset.theme||'dark'),expectText,environment:target,commit,mobilePathId:id+'-'+engine,mobileStage:stage,breadcrumb:'MAP / 手机首页 / '+(id==='report'?'周报':'大家最近做的'),module:id==='report'?'周报':'作品',allowBlockingOverlay:id==='work'});
  }finally{await clearBoxes(p)}
};
async function check(p,engine){
  p.setDefaultTimeout(12000);
  await readHome(p,engine);
  if(prod) return;
  const small=engine==='webkit';
  await p.setViewportSize(small?{width:360,height:667}:{width:390,height:844});
  await theme(p,small?'light':'dark');
  const snap=(key,delay)=>save(p,engine+'-'+key,delay);

  await p.locator('.mobile-home [data-mobile-entry="report-agent"]').first().tap();
  await p.waitForURL(url=>url.pathname==='/report-agent');
  await p.locator('[data-tour-id=report-overview] section button').first().waitFor({timeout:28000});
  await section(p).tap();const menu=dialog(p,'报告栏目');await menu.waitFor();
  await btn(menu,'月报').tap();await menu.waitFor({state:'hidden'});
  const scope=p.locator('[data-testid=monthly-report-list]');
  const primary=scope.getByRole('button',{name:/写.*月报|继续|查看/}).first();
  await primary.waitFor({timeout:26000});await scope.locator('h3').first().waitFor();
  assert.ok(await primary.isEnabled());
  await snap('monthly',1250);
  await section(p).tap();await menu.waitFor();await btn(menu,'团队').tap();await menu.waitFor({state:'hidden'});
  await btn(p,'问题').tap();
  await p.getByText('正在加载团队问题...').waitFor({state:'hidden'});
  await p.getByText(/本周暂无符合筛选条件的问题|本周暂无.*问题/).first().waitFor({timeout:25000});
  await snap('team-issues',950);
  await home(p);
  await p.getByRole('button',{name:'作品广场',exact:true}).first().tap();
  await p.waitForURL(url=>url.pathname==='/showcase');await pause(p,2000);
  await p.locator('[data-tour-id=showcase-tabs]').getByText('视频',{exact:true}).tap();
  const shelf=p.locator('[data-video-shelf=showcase]').first();await shelf.waitFor();
  await shelf.getByText('正在读取视频').waitFor({state:'hidden'});
  await pause(p,2500);await shelf.locator('.animate-spin').first().waitFor({state:'hidden',timeout:28000});
  await snap('videos',1200);
  mark(engine+' settled reshoot');
}
for(const [engine,client,device] of [['webkit',webkit,'iPhone 13'],['chromium',chromium,'Pixel 5']]){
  const browser=await client.launch();
  let page;
  if (target==='preview') {
    ({page}=await createMobileContext(browser,{}, {deviceName:'iPhone 13',environment:target,mobilePathId:'home'}));
  } else {
    const ctx=await browser.newContext({...devices[device],viewport:{width:390,height:844},deviceScaleFactor:3,isMobile:true,hasTouch:true});
    page=await ctx.newPage();
  }
  watch(page,engine);
  page.on('framenavigated', f=>{ if(f===page.mainFrame() && !prod) console.log('route',new URL(page.url()).pathname.split('/').slice(0,2).join('/')); });
  try { await login(page,engine); await check(page,engine); }
  catch(e){
    const info=String(e.message).split('\n')[0].replace(/https?:\/\/[^ ]+/g,'[origin]').slice(0,160);
    console.error(engine,'home state',await page.locator('.mobile-home').count(),await page.locator('.mh-grid').count(),await page.locator('.daylight-switch').count());
    console.error(engine,info,e.stack?.split('\n').find(s=>s.includes('mobile-access.mjs'))?.trim());
    process.exitCode=1;
  } finally {
    await browser.close();
    writeFileSync(join(out,'metrics.json'),JSON.stringify(results,null,2));
  }
}
