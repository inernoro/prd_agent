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
    const main=document.querySelector('[aria-label="作品详情"],main')??document.body;
    for (const el of main.querySelectorAll('button,input,select,textarea,[role=button]')) {
      const rect=el.getBoundingClientRect();
      if(!rect.width||rect.bottom<0||rect.top>=innerHeight) continue;
      if(rect.left<-1 || rect.right>innerWidth+1)clipped.push([el.tagName,Math.round(rect.x),Math.round(rect.width),el.closest('.surface-nav-tabs')?'tab':'']);
    }
    return {width:innerWidth,height:innerHeight,theme:document.documentElement.dataset.theme,clipped:clipped.slice(0,16),body:document.body.scrollWidth,route:location.pathname.split('/')[1],visible:!!document.body.innerText.trim(),broken:[...document.images].filter(i=>i.complete&&i.currentSrc&&!i.naturalWidth).length};
  });
  results.measurements.push({name,...info});
  await p.screenshot({path:join(out,name+'.png'),scale:'css',animations:'disabled'});
  mark(name);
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
  const work=modal(p),content=work.locator('[data-work-content]');
  async function part(name,fn) {
    try {await fn();mark(engine+' '+name+' passed')}
    catch(e){
      (results.failures??=[]).push([engine,name,e.name,(e.stack||'').split('\n').find(v=>v.includes('mobile-access.mjs'))?.replace(/.*mjs:/,'').slice(0,16)]);
      await snap('error-'+name,100).catch(()=>{});process.exitCode=1;
      await p.goto(origin+'/');await p.locator('.mobile-home .mh-grid').first().waitFor();await pause(p,1300)
    }
  }
  const rowCount=await works(p).count();
  assert.ok(rowCount>0);
  await works(p).first().scrollIntoViewIfNeeded();await snap('home');
  await part('avatar',async()=>{
    const avatar=works(p).first().locator('img');await avatar.waitFor();
    await p.waitForFunction(()=>document.querySelector('.mobile-home .person-line img')?.naturalWidth>0);
    assert.equal(await avatar.getAttribute('data-fallback-applied'),null);
  });
  await evidence(p,engine,works(p).first(),'01-home','首页第一条作品读到作者头像，未设置照片的作者显示名字首字','大家最近做的','entry','work');
  for(let i=0;i<rowCount;i++)await part('work-'+i,async()=>{
    const item=works(p).nth(i);
    const type=await item.locator('.person-line-text').evaluate(el=>el.textContent.includes('写了')?'article':'image');
    await item.scrollIntoViewIfNeeded();
    const old=await p.locator('.mobile-home').evaluate(el=>el.scrollTop);
    const resp=p.waitForResponse(r=>new URL(r.url()).pathname.match(/^\/api\/submissions\/[^/]+$/)&&!r.url().endsWith('/public'));
    await item.tap(); await content.waitFor();
    const detail=(await (await resp).json()).data;
    const view=await content.getAttribute('data-work-content');
    assert.equal(view,type);
    await snap('work-'+i+'-'+type,1900);
    if(type==='article') {
      assert.ok(await content.locator('.arena-markdown').evaluate(el=>el.innerText.trim().length>30));
      if(!i)await evidence(p,engine,work.getByRole('button',{name:'正文',exact:true}),'02-article','打开文章直接阅读正文','正文','operation','work');
      const scroll=await content.evaluate(el=>{el.scrollTop=el.scrollHeight;return [el.scrollHeight,el.clientHeight,el.scrollTop]});
      assert.ok(scroll[0]<=scroll[1]+1||scroll[2]>0);
      await work.getByRole('button',{name:'配图',exact:true}).tap();
      await content.locator('img').first().waitFor({state:'attached'});
    }
    const stage=content.locator('button[aria-label="放大查看作品"] img').first();
    await pause(p,2600);
    let primary=await stage.count()&&await stage.evaluate(el=>el.complete&&el.naturalWidth>0);
    if(!primary){await pause(p,3200);primary=await stage.count()&&await stage.evaluate(el=>el.complete&&el.naturalWidth>0)}
    const focus=detail.relatedAssets.findIndex(a=>a.id===detail.submission.imageAssetId);
    const want=type==='article'?detail.relatedAssets[0]?.url:(detail.relatedAssets[focus]?.url||detail.submission.coverUrl);
    const same=primary && !!want && new URL(await stage.getAttribute('src'),origin).pathname===new URL(want,origin).pathname;
    const count=await work.locator('[aria-label="图片暂不可用"]').count();
    (results.selected??=[]).push([engine,i,view,detail.relatedAssets.length,focus,!!primary,!!same,count,await content.getByText(/图片未加载/).count()]);
    await snap('gallery-'+i,250);
    if(i===3 && primary)await evidence(p,engine,stage,'05-visual','点图片作品优先显示投稿原图，可切换和放大','提示词','result','work');
    if(!i)await evidence(p,engine,work.getByRole('button',{name:'配图',exact:true}),'03-photos','正文切换配图，点击可放大','配图','result','work');
    if(primary){
      if(want)assert.ok(same);
      if(!i||type==='image'){
        await stage.tap();await p.getByRole('button',{name:'放大',exact:true}).last().tap();await pause(p,400);
        if(!i)await p.goBack();else await p.getByRole('button',{name:'关闭',exact:true}).last().tap();
        await content.waitFor();
        await p.getByRole('button',{name:'放大',exact:true}).last().waitFor({state:'hidden'});
      }
    } else {
      const retry=content.getByText(/图片未加载/);
      assert.equal(await retry.count(),1);
      assert.ok(await content.locator('[data-work-image=unavailable]').count());
      const failures=await p.evaluate(()=>JSON.parse(sessionStorage.getItem('map.client-errors.v1')||'[]').filter(e=>e.kind==='window-error'&&e.message?.startsWith('Resource load failed: img')).length);
      (results.unavailable??=[]).push([engine,i,failures,await content.getByText('创作提示词',{exact:true}).count()]);
      if(engine==='chromium'&&i===2){
        const reason='这组作品的 9 张历史图片返回 404，能重试和读提示词，仍然看不到原图。';
        await box(p,retry,'原图不可用，重试入口可见',{color:'#ff3b30'});
        try{await shot(p,out,'04-missing','首页第三件作品的旧图片无法加载',{expectText:'图片未加载',mobilePathId:'work-chromium',mobileStage:'result',module:'作品',environment:target,commit,breadcrumb:'MAP / 手机首页 / 大家最近做的 / 第三件作品',allowBlockingOverlay:true,failureEvidence:true,failureReason:reason,failureSeverity:'P1',status:'不通过'})}finally{await clearBoxes(p)}
      }
      await retry.tap();await pause(p,1900);
      assert.ok(await stage.count()||await retry.count());
    }
    const next=work.getByRole('button',{name:'下一张',exact:true});
    if(await next.count()){
      await next.tap();await pause(p,400);
      assert.equal(await work.getByRole('button',{name:'查看第 2 张',exact:true}).getAttribute('aria-pressed'),'true')
    }
    for (const label of ['提示词','参考图','水印']){await work.getByRole('button',{name:label,exact:true}).tap();await pause(p,180)}
    if(i===0)await p.goBack();else await work.getByRole('button',{name:'关闭作品'}).tap();
    await work.waitFor({state:'hidden'});await pause(p);
    assert.equal(new URL(p.url()).pathname,'/');
    const after=await p.locator('.mobile-home').evaluate(el=>el.scrollTop);
    (results.returnScroll??=[]).push([engine,i,old,after]);
    assert.ok(Math.abs(after-old)<24);
  });
  const openWeek=async()=>{
    await p.locator('.mobile-home [data-mobile-entry="report-agent"]').first().tap();
    await p.waitForURL(url=>url.pathname==='/report-agent');
    await p.locator('[data-tour-id=report-overview]').waitFor();await pause(p,1400)
  };
  await part('reports',async()=>{
    await p.locator('.mobile-home [data-mobile-entry="report-agent"]').first().scrollIntoViewIfNeeded();
    await evidence(p,engine,p.locator('.mobile-home [data-mobile-entry="report-agent"]').first(),'06-report-entry','手机首页周报入口','常用应用','entry');
    await openWeek();
    assert.equal(await tab(p,'周报').getAttribute('aria-pressed'),'true');
    await snap('week');
    await p.setViewportSize({width:320,height:568});await snap('week-320',400);await p.setViewportSize(small?{width:360,height:667}:{width:390,height:844});
    assert.ok(!await p.getByText('overdue',{exact:true}).count());
    const overview=p.locator('[data-tour-id=report-overview]');
    const card=overview.locator('section button').first();
    await card.waitFor();
    await evidence(p,engine,card,'07-weeks','同一周的报告按团队区分，可按周筛选或写新周报','写周报','operation');
    const picker=p.getByLabel('周次范围',{exact:true});
    await picker.selectOption({index:1});await pause(p,350);await picker.selectOption('all');await card.waitFor();
    await card.tap();
    const back=p.getByRole('button',{name:'返回周报列表'}).first();
    await back.waitFor();await snap('editor');
    const fields=p.locator('textarea[aria-label^="第 1 行"]');
    assert.ok(await fields.count()>=2);
    await evidence(p,engine,fields.first(),'08-fields','周报字段纵向排列，内容完整换行，点入可以聚焦','保存','result');
    const data=await fields.evaluateAll(els=>els.map(el=>{const r=el.getBoundingClientRect();return [r.left,r.right,el.scrollWidth-el.clientWidth,el.scrollHeight-el.clientHeight]}));
    assert.ok(data.every(([x,y,w,h])=>x>=0&&y<=p.viewportSize().width+1&&w<=2&&h<=3));
    const startSize=p.viewportSize();
    await p.setViewportSize({width:320,height:650});await pause(p,420);
    const at320=await fields.evaluateAll(els=>els.every(el=>el.scrollHeight-el.clientHeight<=3&&el.getBoundingClientRect().right<=innerWidth+1));
    await snap('editor-320',120);await p.setViewportSize(startSize);await pause(p,440);assert.ok(at320);
    await fields.last().tap();await pause(p,260);await fields.last().blur();
    await p.getByText('编辑列',{exact:true}).last().scrollIntoViewIfNeeded();
    await p.goBack();await card.waitFor();
    const write=p.locator('[data-tour-id=report-template-picker]');
    await write.tap();await p.getByLabel('所属团队',{exact:true}).first().waitFor();await snap('write');
    assert.ok(await p.getByRole('button',{name:'手动填写'}).isVisible());
    await back.tap();await card.waitFor();
    // 加载提示位于滚动容器外。两次测量都在加载结束后进行，同时检查末条记录的屏幕坐标。
    const waitForList = () => p.getByText('加载中...', {exact:true}).first().waitFor({state:'hidden'});
    await waitForList();
    await overview.evaluate(el=>el.scrollTop=el.scrollHeight);
    await pause(p,400);
    const last=await overview.locator('section button').last().boundingBox();
    assert.ok(last&&last.y+last.height<=p.viewportSize().height-58);await snap('last',100);
    await waitForList();
    const lastRow=overview.locator('section button').last();
    const lastLabel=await lastRow.innerText();
    const before=await lastRow.boundingBox();
    const bottom=await overview.evaluate(el=>el.scrollTop);
    await overview.locator('section button').last().tap();await back.waitFor();await pause(p,900);
    await p.goBack();await card.waitFor();await pause(p,1400);
    await waitForList();
    const returned=await overview.evaluate(el=>el.scrollTop);
    const after=await lastRow.boundingBox();
    assert.equal(await lastRow.innerText(),lastLabel);
    (results.lastPosition??=[]).push([engine,before?.y,after?.y]);
    assert.ok(before&&after&&Math.abs(before.y-after.y)<3);
    (results.weekReturn??=[]).push([engine,bottom,returned]);
    assert.ok(bottom>100&&Math.abs(bottom-returned)<25);
    const middle=await overview.evaluate(el=>el.scrollTop=Math.round(el.scrollTop/2));
    await pause(p,360);await p.goForward();await back.waitFor();await pause(p,750);
    await p.goBack();await card.waitFor();await pause(p,980);
    await waitForList();
    const restored=await overview.evaluate(el=>el.scrollTop);
    (results.weekHistory??=[]).push([engine,middle,restored]);assert.ok(Math.abs(middle-restored)<25);
    await snap('history',230);
    await home(p);
  });
  await part('tabs',async()=>{
    await openWeek();
    for (const [key,label] of [['monthly','月报'],['team','团队'],['settings','设置'],['day','日常记录']]){
      await tab(p,label).tap();await snap(key,1300);
      if(key==='monthly'){
        await evidence(p,engine,p.locator('[data-testid=monthly-report-list]').getByRole('button',{name:/写.*月报|继续|查看/}).first(),'09-month','月报的月份选择和写月报按钮不再超出屏幕','我的月报','result');
        const box=await p.locator('[data-testid=monthly-report-list]').getByRole('button',{name:/写.*月报|继续|查看/}).first().boundingBox();
        assert.ok(box&&box.x+box.width<=p.viewportSize().width);
      }
      if(key==='monthly'){
        const scope=p.locator('[data-testid=monthly-report-list]');
        const size=p.viewportSize();await p.setViewportSize({width:320,height:568});await snap('monthly-320',440);await p.setViewportSize(size);
        await scope.getByRole('button',{name:'团队月报',exact:true}).tap();await snap('month-team',1650);
        await scope.getByRole('button',{name:'我的月报',exact:true}).tap();
      }
      if(key==='day'){
        await p.getByLabel('前一天',{exact:true}).first().tap();await pause(p);await p.getByLabel('后一天',{exact:true}).first().tap();
        await p.getByRole('button',{name:'我的记录',exact:true}).first().tap();await snap('records')
      }
    }
    await home(p);
  });
  await part('showcase',async()=>{
    await p.getByRole('button',{name:'作品广场',exact:true}).first().tap();
    await p.waitForURL(url=>url.pathname==='/showcase');await snap('showcase',1900);
    const item=p.locator('.work-card-open').first();await item.tap();await content.waitFor();
    await snap('public',2600);
    await p.goBack();await work.waitFor({state:'hidden'});await item.waitFor();assert.equal(new URL(p.url()).pathname,'/showcase');
    await p.locator('[data-tour-id=showcase-tabs]').getByText('视频',{exact:true}).tap();
    const shelf=p.locator('[data-video-shelf=showcase]').first();await shelf.waitFor();
    await shelf.getByText('正在读取视频').waitFor({state:'hidden'});await snap('videos',950);
    const video=shelf.locator('li button').first();const listed=await video.count();
    (results.videos??=[]).push([engine,listed]);
    if(listed){
      await video.tap();const overlay=p.locator('[data-video-preview]');await overlay.waitFor();
      await pause(p,1800);const rect=await overlay.boundingBox();
      assert.ok(rect&&rect.y>=0&&rect.y+rect.height<=p.viewportSize().height+1);
      await snap('film',400);await p.goBack();await overlay.waitFor({state:'hidden'});
    }else assert.ok(await shelf.getByText(/发布到你可见范围/).count());
    await home(p);
  });
  await part('reload',async()=>{
    await works(p).first().tap();await content.waitFor();await pause(p);
    const oldId=new URL(p.url()).searchParams.get('submission');assert.ok(oldId);
    await p.reload();await content.waitFor({timeout:22000});await pause(p,900);
    assert.equal(new URL(p.url()).searchParams.get('submission'),oldId);
    assert.equal(await content.getAttribute('data-work-content'),'article');
    await work.getByRole('button',{name:'关闭作品'}).tap();await work.waitFor({state:'hidden'});await pause(p);
    assert.ok(!new URL(p.url()).searchParams.get('submission'));
  });
  await part('quick',async()=>{
    await nav(p).getByRole('button',{name:'新建'}).tap();
    const sheet=p.getByRole('dialog',{name:'快速创建'});await sheet.waitFor();
    await sheet.getByRole('button',{name:/记日报/}).first().tap();
    await p.waitForURL(url=>url.pathname==='/report-agent');await group(p).waitFor();await snap('quick-day',1800);
    assert.equal(await tab(p,'日常记录').getAttribute('aria-pressed'),'true');await home(p);
  });
  if(!small)await part('desktop',async()=>{
    const ctx=await p.context().browser().newContext({viewport:{width:1440,height:940},storageState:await p.context().storageState(),locale:'zh-CN'});
    try{
      const desk=await ctx.newPage();desk.setDefaultTimeout(16000);
      await desk.goto(origin+'/report-agent?tab=report');
      const card=desk.locator('[data-tour-id=report-overview] [title][class*=cursor-pointer]').first();
      await card.waitFor();await save(desk,'desktop-list');
      await card.click();await desk.locator('table textarea').first().waitFor();await save(desk,'desktop-editor');
      await desk.goto(origin+'/report-agent?tab=report');await card.waitFor();
      await tab(desk,'月报').click();await save(desk,'desktop-monthly',1600);
      await tab(desk,'团队').click();await save(desk,'desktop-team',2100);
      await tab(desk,'日常记录').click();await save(desk,'desktop-day',1600);
      await desk.goto(origin+'/showcase');await desk.locator('.work-card-open').first().click();
      await modal(desk).locator('[data-work-content=prompts]').waitFor();await save(desk,'desktop-showcase',2700);
    }finally{await ctx.close()}
  })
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
if (target==='preview') writeManifest(out,{target:'手机首页作品与周报',branch:'codex/mobile-report-works-access',commit});
