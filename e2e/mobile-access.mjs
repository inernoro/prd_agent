import assert from 'node:assert/strict';
import { readFileSync, unlinkSync, mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { chromium, webkit, devices } from '@playwright/test';
import { shot, box, clearBoxes, createMobileContext, writeManifest } from '../.claude/skills/create-visual-test-to-kb/scripts/harness.mjs';
const { ACCESS_TARGET:target, ACCESS_COMMIT:commit, RUNNER_TEMP:tmp } = process.env;
const origin = { preview:'https://mobile-report-works-access-codex-prd-agent.miduo.org' }[target];
const prod = target === 'production';assert.equal(target,'preview');
assert.ok(origin && tmp && /^[\da-f]{40}$/.test(commit));
const out = join(tmp, 'access');
mkdirSync(out,{recursive:true});
const results = { target, origin, commit, cases:[], measurements:[] };
const mark = name => { results.cases.push(name); console.log(name); };
async function login(page, engine) {
  page.setDefaultTimeout(21000);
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
  await pause(p,delay); await p.evaluate(()=>Promise.race([document.fonts.ready.then(()=>true),new Promise(done=>setTimeout(()=>done(false),1500))]));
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
    const guard=document.querySelector('.mh-sheet,[data-mobile-work]')&&root?[getComputedStyle(root).visibility,getComputedStyle(root).pointerEvents,getComputedStyle(root).display]:null;
    return {guard,taps,contentTop:area?.getBoundingClientRect().y,width:innerWidth,height:innerHeight,theme:document.documentElement.dataset.theme,clipped:clipped.slice(0,16),body:document.body.scrollWidth,route:location.pathname.split('/')[1],visible:!!document.body.innerText.trim(),broken:[...document.images].filter(i=>i.complete&&i.currentSrc&&!i.naturalWidth).length};
  });
  results.measurements.push({name,...info});
  console.log('capture',name);await audit(p,name);
  mark(name);
  if(!name.startsWith("desktop-"))assert.ok(info.taps.every(([,w,h])=>w>=44&&h>=44),name+' phone touch size');
  assert.ok(info.body<=info.width+1,name+' page overflow');
  const types=results.type[name];
  if(!name.startsWith("desktop-")&&types?.length) {
    const fields=types.filter(t=>t.key==='placeholder'),min=fields.length?Math.min(...fields.map(i=>i.cr)):null;
    if(min!=null)console.log('input hint',name,min);
  }
  if (/-(team|issues|team-month|weeks|write|grid|typed|editor|day|search-day|setting-detail|article|zoom|manage-tags|missing)$/.test(name)) {
    const metrics = new Set();
    for(const row of types) {
      const kind=['week-team','updated','card-title','card-meta','placeholder','团队周报','问题','必填','查看记录','放大','缩小','复位','已提交','article','所属团队','周报模板','写周报','添加记录','开发','默认打开的栏目'].includes(row.key)?row.key:row.key.startsWith('还有')?'pending':row.key.startsWith('先选')?'hint':row.key.startsWith('已填')?'filled':null;
      if(kind)metrics.add([kind,row.sz,row.wt,row.cr].join('/'));
    }
    console.log('style metrics',name,[...metrics].slice(0,16).join(' '));
  }
  if(info.clipped.length>0) console.log('offscreen controls',name,info.clipped.length);
  if(info.guard) {
    const failure=info.guard[0]!=='hidden'||info.guard[1]!=='none'||info.guard[2]==='none';
    if(failure){process.exitCode=1;(results.previewDefects??=[]).push({name,guard:info.guard});console.warn('preview widget above dialog',name)}
  }
}
async function theme(p,key){
  if(await p.evaluate(()=>(document.documentElement.dataset.theme||'dark'))!==key){
    await p.getByRole('switch',{name:'夜间模式'}).first().tap();
    await p.waitForFunction(x=>(document.documentElement.dataset.theme||'dark')===x,key);await pause(p)
  }
}


async function audit(p,name) {
 const list=await p.evaluate(()=>{
    const cx=document.createElement('canvas').getContext('2d',{willReadFrequently:true});
    const colors=new Map;
    function rgba(c){if(colors.has(c))return colors.get(c);cx.clearRect(0,0,1,1);cx.fillStyle=c;cx.fillRect(0,0,1,1);const [r,g,b,a]=cx.getImageData(0,0,1,1).data,ans=[r,g,b,a/255];colors.set(c,ans);return ans}
    const over=(fg,bg)=>bg.slice(0,3).map((x,i)=>x*(1-fg[3])+fg[i]*fg[3]);
    const lum=col=>col.map(x=>x/255).map(t=>t<=0.04045?t/12.92:((t+.055)/1.055)**2.4).reduce((n,x,i)=>n+x*[.2126,.7152,.0722][i],0);
    const hex=col=>'#'+col.map(x=>Math.round(x).toString(16).padStart(2,'0')).join('');
    const rows=[];
    for(const el of document.querySelectorAll('body *')) {
      if(el.closest('svg,style,script,template,option,[data-cds-widget-root]'))continue;
      const r=el.getBoundingClientRect();
      if(r.width<=1||r.height<=1||r.right<=0||r.left>=innerWidth||r.bottom<0||r.y>=innerHeight)continue;
      const isField=el.matches('textarea,input');
      const text=Array.from(el.childNodes).filter(n=>n.nodeType===3).map(n=>n.textContent.trim()).join('');
      if(!text&&!isField&&!el.matches('select,button[aria-label]')) continue;
      if(getComputedStyle(el).visibility!=='visible')continue;
      const ph=isField&&el.placeholder&&!el.value,style=getComputedStyle(el,ph?'::placeholder':null);
      const path=[];for(let e=el;e;e=e.parentElement)path.unshift(getComputedStyle(e));
      let bg=[255,255,255],img=false,opacity=ph?Number(style.opacity):1;
      for(const c of path){
        const base=rgba(c.backgroundColor);bg=over(base,bg);if(base[3]===1)img=false;
        if(c.backgroundImage!=='none')img=true;
        opacity*=Number(c.opacity)
      }
      if(!opacity)continue;
      const ink=[...rgba(style.color)];ink[3]*=opacity;const fg=over(ink,bg);
      const [a,b]=[lum(fg),lum(bg)].sort((u,v)=>v-u);
      const label=el.getAttribute('aria-label')||'';
      const safe=/^(?:应交|成员|已交|待交|超时|已提交|待提交|团队人数)\s*\d+$|^(?:还有 |本期|这个月|暂时没有|看全部作品|从 |这组 |先选|默认打开|提交前请核对|已填|本周已记录|已选 |团队周报|选择至少|还没有|模型服务|本周任务|您本周|负责人与|本月暂|本周暂|没有匹配|可以直接从|本周完成了|本周暂无|管理设置|个人设置|选择月份|查看记录|自定义登录页面|每次进入周报|设置每次进入周报)|^(?:逾期|草稿|已提交|已审阅|问题|全部周报|保存|提交|必填|内容|完成率|备注|月报|周报|编辑列|添加行|手动填写|周报模板|所属团队|写月报|写周报|日常记录|配图|正文|管理标签|清除筛选|今日打点|我的记录|团队月报|我的月报|开发|文档|文字|视觉|视频|全部|最近 7 天|最近 30 天|AI生成周报草稿|图片未加载，点此重试)$|^\d+\s*月还没有月报/;
      const key=el.matches('button')&&/^(?:查看周报待交|查看月报待交|更多操作|缩小|复位|放大$|关闭$|选择|月报范围|团队周次|周次范围|团队月报月份|返回周报列表|切换报告栏目|报告快捷操作|添加记录|放大查看作品|下一张|上一张|作品更多|关闭作品|搜索和筛选|自定义登录|点赞$|撤下)/.test(label)?label.split('「')[0]:isField?ph?'placeholder':'field':el.matches('select')?'select':el.closest('.arena-markdown')?'article':el.matches('.work-card-title')?'card-title':el.closest('.work-card-meta')?'card-meta':el.closest('[data-tour-id=report-overview] section button')&&el.matches('.truncate')?'week-team':safe.test(text)?text.slice(0,10):/更新$/.test(text)?'updated':el.tagName.toLowerCase();
      const touch=el.closest('button,[role=button],a,textarea,input,select')?.getBoundingClientRect();
      rows.push({key,y:Math.round(r.y),x:Math.round(r.x),w:Math.round(r.width),h:Math.round(r.height),sz:parseFloat(style.fontSize),wt:style.fontWeight,lh:parseFloat(style.lineHeight),fg:hex(fg),bg:hex(bg),cr:+((a+.05)/(b+.05)).toFixed(2),img,opacity,tap:touch&&[Math.round(touch.width),Math.round(touch.height)]});
    }
    return rows;
 });(results.type??={})[name]=list;
}
async function check(p,engine){
  p.setDefaultTimeout(12000);
  await readHome(p,engine);mark(engine+' home ready');
  const small=engine!=='chromium',size={width:375,height:812};
  await p.setViewportSize(size);
  await theme(p,small?'light':'dark');
  const snap=(key,delay=540)=>save(p,engine+'-'+key,delay);
  const work=modal(p),content=work.locator('[data-work-content]');
  const checkstate=(key,value)=>{(results.stories??=[]).push([engine,key,value]);};
  checkstate('viewport',await p.evaluate(()=>[innerWidth,innerHeight,devicePixelRatio,navigator.maxTouchPoints]));
  async function part(name,fn) {
    let watchdog=setTimeout(()=>{console.error('Page unresponsive',engine,name);process.exit(3)},90000);
    try {await fn();mark(engine+' '+name+' recorded');void 0}
    catch(e){
      console.error(engine,name,e.name,e.stack?.split('\n').find(s=>s.includes('mobile-access.mjs'))?.trim());
      (results.failures??=[]).push([engine,name,e.name,(e.stack||'').split('\n').find(v=>v.includes('mobile-access.mjs'))?.replace(/.*mjs:/,'').slice(0,16)]);
      await snap('error-'+name,100).catch(()=>{});process.exitCode=1;
      await p.goto(origin+'/',{waitUntil:'domcontentloaded'});await p.locator('.mobile-home .mh-grid').first().waitFor();await pause(p,1300)
    }
    finally{clearTimeout(watchdog)}
  }

  const overview=p.locator('[data-tour-id=report-overview]');
  const card=overview.locator('section button').first();
  const back=p.getByRole('button',{name:'返回周报列表'}).first();
  const start=async()=>{
    const entry=p.locator('.mobile-home [data-mobile-entry="report-agent"]').first();
    await entry.scrollIntoViewIfNeeded();await entry.tap();await section(p).waitFor();await pause(p,480)
  };
  const change=async(label)=>{
    if((await section(p).getAttribute('aria-label')).includes('当前'+label))return;
    await section(p).tap();const menu=dialog(p,'报告栏目');await menu.waitFor();
    if(label==='月报')await snap('switch',430);
    await btn(menu,label).tap();await menu.waitFor({state:'hidden'});await pause(p,560);
  };
  const label=async(el)=>(await el.innerText()).replace(/\s+/g,'');
  const eqmonth=s=>s.replace(/[^0-9]/g,'');
  const waitSheet=async n=>{console.log('open sheet',n);await btn(p,n).tap();const d=dialog(p,n);await d.waitFor();await pause(p,440);return d};
  const waitSheetByButton=async (n,t)=>{console.log('open sheet',t);await btn(p,n).tap();const d=dialog(p,t);await d.waitFor();await pause(p,430);return d};
  async function pendingList(kind) {
    const bar=p.locator('section[aria-label="'+kind+'提交情况"]');await bar.waitFor();
    const pending=btn(bar,'查看'+kind+'待交名单');
    const tally=(await label(bar)).match(/还有(\d+)人/);
    if(await pending.count()){
      const sheet=await waitSheetByButton('查看'+kind+'待交名单',kind+'待交名单');
      const count=await sheet.getByRole('listitem').count();checkstate(kind+'Tap',[count,Number(tally?.[1]),await pending.getAttribute('aria-expanded')]);
      await snap(kind==='周报'?'pending-week':'pending-month',350);
      await btn(sheet,'关闭').tap();await sheet.waitFor({state:'hidden'});await pause(p,410);assert.ok(count>0);
      assert.equal(count,Number(tally[1]));assert.equal(await pending.getAttribute('aria-expanded'),'false');
    }else{checkstate(kind+'Tap',[0,Number(tally?.[1]||0)]);await snap(kind==='周报'?'pending-week':'pending-month',350)}
  }
  await part('late',async()=>{
    await snap('home');await start();await change('周报');await card.waitFor();await snap('weeks');
    const sheet=await waitSheet('周次范围');await snap('week-menu',300);
    await sheet.getByRole('button',{name:/上周/}).first().tap();await sheet.waitFor({state:'hidden'});
    await card.waitFor();await snap('due');
    const original=await card.innerText();
    checkstate('filtered',[await overview.locator('section').count(),await overview.locator('section button').count(),original.includes('逾期')]);
    await card.tap();await back.waitFor();const fields=p.locator('textarea[aria-label^="第 1 行"]');await fields.first().waitFor();
    await snap('editor');await fields.first().tap();await pause(p,320);
    checkstate('focus',await fields.first().evaluate(e=>e===document.activeElement));await fields.first().blur();
    await p.getByText('编辑列',{exact:true}).last().scrollIntoViewIfNeeded();await snap('editor-bottom');
    await back.tap();await card.waitFor();await pause(p,950);
    checkstate('weekReturn',[(await label(btn(p,'周次范围'))).includes('上周'),(await card.innerText())===original]);
    assert.equal(await overview.locator('section h3').count(),0);
    await snap('week-back',250);await home(p);
  });
  await part('write',async()=>{
    await start();await change('周报');await btn(p,'周次范围').waitFor();
    if(!(await label(btn(p,'周次范围'))).includes('全部周报'))await choose(p,'周次范围','全部周报');
    await card.waitFor();await btn(p,'报告快捷操作').tap();
    const write=btn(p.getByRole('dialog'),'写周报');await write.waitFor();await snap('create');
    await write.tap();const team=p.getByLabel('所属团队',{exact:true}).first(),template=p.getByLabel('周报模板',{exact:true}).first();await team.waitFor();await template.waitFor();
    await snap('write',950);
    const opts=await waitSheet('所属团队'), other=opts.locator('button[aria-pressed=false]').first(),hasOther=await other.count()>0;
    await snap('write-choice');
    if(hasOther)await other.tap();else await btn(opts,'关闭').tap();
    await opts.waitFor({state:'hidden'});await snap('write-other',880);
    checkstate('manual',[hasOther,!!await label(team),!!await label(template),await btn(p,'手动填写').isEnabled()]);
    const templates=await waitSheet('周报模板');await snap('templates');await btn(templates,'关闭').tap();await templates.waitFor({state:'hidden'});
    const extras=await waitSheetByButton('更多','更多创建方式');await extras.getByText('从 Markdown 文件导入').waitFor();
    await btn(extras,'关闭').tap();await extras.waitFor({state:'hidden'});
    await back.tap();await card.waitFor();await pause(p,800);checkstate('write-return',await card.count());await home(p);
  });
  await part('month',async()=>{
    await start();await change('月报');
    const scope=p.locator('[data-testid=monthly-report-list]'),settle=async()=>{await scope.getByText('正在加载月报…').first().waitFor({state:'hidden'});await scope.locator('h3,button:has-text("查看"),button:has-text("继续")').first().waitFor()};
    await settle();await snap('month');
    const months=await waitSheet('选择月份');const dates=months.locator('button[aria-pressed]');await snap('month-options',90);
    const expected=eqmonth(await label(dates.nth(1)));await dates.nth(1).tap();await months.waitFor({state:'hidden'});await settle();await pause(p,460);
    const team=btn(scope,'选择团队');
    if(await team.count()){
      const teams=await waitSheet('选择团队'),alternate=teams.locator('button[aria-pressed=false]').first();
      if(await alternate.count()){await alternate.tap()}else await btn(teams,'关闭').tap();
      await teams.waitFor({state:'hidden'});
    }
    await snap('previous');await p.setViewportSize({width:320,height:568});await snap('short',430);await p.setViewportSize(size);await pause(p,440);
    const wantTeam=await team.count()?await label(team):'',wantMonth=await label(btn(scope,'选择月份'));
    checkstate('monthSelection',[expected,eqmonth(wantMonth),await scope.getByText(/月还没有月报/).count()]);
    if(await btn(p,'报告快捷操作').isEnabled({timeout:2200}).catch(()=>false)){
      await btn(p,'报告快捷操作').tap();
      const d=p.getByRole('dialog').filter({hasText:/写\s*\d+\s*月月报/}).first();await d.waitFor();await snap('month-menu');
      const menu=await label(d);checkstate('monthMenu',[menu.includes(wantTeam),menu.includes(wantMonth)]);await btn(d,'关闭').tap();await d.waitFor({state:'hidden'});
    }
    await choose(p,'月报范围','团队月报');
    const sectionM=p.locator('section[aria-label="月报提交情况"]');await sectionM.waitFor();await snap('team-month',850);
    const curr=await label(btn(p,'团队月报月份'));
    checkstate('monthTap',[curr===wantMonth,eqmonth(curr),expected]);assert.equal(curr,wantMonth);
    await pendingList('月报');
    await choose(p,'月报范围','我的月报');await settle();await snap('month-return');
    checkstate('monthReturn',[!wantTeam||wantTeam===await label(team),wantMonth===await label(btn(scope,'选择月份'))]);await home(p);
  });
  await part('team',async()=>{
    await start();await change('团队');await p.locator('section[aria-label="周报提交情况"]').waitFor();await snap('team',650);
    await pendingList('周报');
    await btn(p,'问题').tap();await snap('issues',1140);assert.equal(await p.locator('section[aria-label="周报提交情况"]').count(),0);await btn(p,'团队周报').tap();
    await btn(p,'团队更多').tap();const more=dialog(p,'团队操作');await more.waitFor();await pause(p,440);await snap('team-menu',60);await btn(more,'团队成员').tap();await more.waitFor({state:'hidden'});
    const members=p.getByText('团队成员',{exact:true}).first();await members.waitFor();await snap('members',750);
    const drawer=members.locator('xpath=ancestor::div[contains(@class,"fixed")][1]');
    checkstate('members',[await drawer.count(),/待交|已交|待提交|已提交/.test(await drawer.innerText()),await drawer.getByText(/成员数/).count()]);
    await members.locator('xpath=../..').locator('button').first().tap();await members.waitFor({state:'hidden'});await pause(p,350);await home(p);
  });

  await part('daily',async()=>{
    await start();await change('日常记录');const field=p.locator('textarea[placeholder*="做了什么"]').first();await field.waitFor();await snap('day',800);
    const tagSheet=await waitSheet('管理标签');const tagInput=tagSheet.getByRole('textbox',{name:'新增自定义标签'});
    await tagInput.waitFor();await snap('manage-tags',550);
    const move=tagSheet.getByRole('button',{name:/^上移/});
    assert.ok(await move.count()>0);assert.equal(await move.first().isDisabled(),true);
    await tagInput.fill('整理资料');assert.equal(await btn(tagSheet,'添加').isEnabled(),true);
    await tagInput.fill('');await tagInput.blur();await btn(tagSheet,'关闭').tap();await tagSheet.waitFor({state:'hidden'});
    checkstate('tag-commands',true);
    const add=btn(p,'添加记录');
    assert.equal(await field.inputValue(),'');
    await field.tap();await field.fill('核对月报模板，整理本周交付记录。');await snap('typed');
    const hint=p.getByText('先选一个标签，再添加记录',{exact:true});await hint.waitFor();
    checkstate('hint-gap',Math.round((await hint.boundingBox()).y-(await field.boundingBox()).y-(await field.boundingBox()).height));
    const locked=await add.isDisabled();const pick=p.getByText('开发',{exact:true}).first();await pick.tap();await pause(p,400);
    checkstate('daily',[locked,await add.isEnabled()]);await snap('tagged',180);
    await pick.tap();assert.equal(await field.inputValue(),'核对月报模板，整理本周交付记录。');await field.fill('');await field.blur();await pause(p,450);
    await btn(p,'我的记录').tap();await btn(p,'搜索和筛选记录').waitFor();await snap('records',1000);
    const d=await waitSheet('搜索和筛选记录');await btn(d,'最近 7 天').tap();await pause(p,670);
    await d.locator('input[placeholder*="工作内容"]').first().fill('月报');
    await snap('search-day',310);await btn(d,'查看记录').tap();await pause(p,950);
    await d.waitFor({state:'hidden'});await snap('found-day',650);
    checkstate('found',[(await label(btn(p,'搜索和筛选记录'))).includes('月报'),(await label(btn(p,'搜索和筛选记录'))).includes('7天'),await btn(p,'清除筛选').isVisible()]);
    assert.ok((await label(btn(p,'搜索和筛选记录'))).includes('月报')&&(await label(btn(p,'搜索和筛选记录'))).includes('7天'));
    if(await btn(p,'清除筛选').isVisible()){await btn(p,'清除筛选').tap();await snap('reset',900);checkstate('reset',[(await label(btn(p,'搜索和筛选记录'))).includes('30天'),!await btn(p,'清除筛选').isVisible()])}
    await btn(p,'今日打点').tap();await field.waitFor();await home(p)
  });
  await part('settings',async()=>{
    await start();await change('设置');const open=p.getByText('默认打开的栏目',{exact:true}).first();await open.waitFor();await snap('settings',720);await open.tap();
    const ret=p.getByRole('button',{name:/返回设置/}).first();await ret.waitFor();await snap('setting-detail',1150);checkstate('default-item',await p.locator('section button[aria-pressed=true]').count());await ret.tap();
    await ret.waitFor({state:'hidden'});await open.waitFor();await home(p);
  });
  await part('read',async()=>{
    await works(p).first().scrollIntoViewIfNeeded();await snap('feed',900);
    const first=works(p).filter({hasText:'写了'}).first();const scroll0=await p.locator('.mobile-home').evaluate(e=>e.scrollTop);
    await first.tap();const doc=content.locator('.arena-markdown');await doc.waitFor();await snap('article',1000);
    if(engine==='chromium'){
      const c=await p.context().newCDPSession(p);
      for(let i=0;i<=12;i++){
        await c.send('Input.dispatchTouchEvent',{type:i?'touchMove':'touchStart',touchPoints:[{x:185,y:630-30*i}]});
        await pause(p,34)
      }
      await pause(p,150);await c.send('Input.dispatchTouchEvent',{type:'touchEnd',touchPoints:[]});await c.detach();
    }else{const lines=doc.locator('p');if(await lines.count()>4)await lines.nth(4).scrollIntoViewIfNeeded();else await doc.locator('*').last().scrollIntoViewIfNeeded()}
    await pause(p,500);const old=await content.evaluate(el=>el.scrollTop);await snap('reading',120);
    await btn(work,'配图').tap();const img=content.locator('button[aria-label="放大查看作品"] img').first();await img.waitFor({timeout:29000});
    await btn(work,'下一张').tap();await img.waitFor({timeout:22000});await snap('picture',800);
    const picked=await btn(work,'查看第 2 张').getAttribute('aria-pressed');await img.tap();
    await p.getByRole('button',{name:'放大',exact:true}).last().tap();await snap('zoom',540);
    const n=await content.locator('button[aria-label^="查看第 "]').count();
    await p.getByText('2 / '+n,{exact:true}).last().waitFor();
    const sizes=await Promise.all(['放大','缩小','复位','关闭'].map(async name=>{let {width,height}=await p.getByRole('button',{name,exact:true}).last().boundingBox();return [width,height]}));
    checkstate('zoom',[n,...sizes]);
    assert.ok(sizes.every(([w,h])=>w>=44&&h>=44));
    await btn(p,'下一张 (→)').tap();await p.getByText('3 / '+n,{exact:true}).last().waitFor();await snap('zoom-next',1150);
    await p.setViewportSize({width:320,height:568});await snap('zoom-short',510);await p.setViewportSize(size);
    await p.goBack();await btn(p,'放大').waitFor({state:'hidden'});await content.waitFor();await pause(p,490);
    assert.equal(await btn(work,'查看第 3 张').getAttribute('aria-pressed'),'true');await snap('photo-back');
    checkstate('zoom-return',true);
    await btn(work,'正文').tap();await doc.waitFor();await snap('return',800);
    const now=await content.evaluate(el=>el.scrollTop);
    const infoPanel=await waitSheetByButton('作品更多','作品信息');await infoPanel.locator('p').first().waitFor();await snap('information',400);
    await btn(infoPanel,'关闭').tap();await infoPanel.waitFor({state:'hidden'});await pause(p,360);
    await btn(work,'关闭作品').tap();await work.waitFor({state:'hidden'});await pause(p,700);
    checkstate('read',[old,now,picked,scroll0,await p.locator('.mobile-home').evaluate(e=>e.scrollTop)]);
  });
  await part('missing',async()=>{
    const row=works(p).nth(2);await row.scrollIntoViewIfNeeded();await row.tap();await content.waitFor();
    const retry=content.getByRole('button',{name:/^(图片未加载，点此重试|重新加载图片)$/}).first(),main=content.locator('button[aria-label="放大查看作品"] img').first();
    await retry.or(main).first().waitFor({timeout:27500});await snap('missing',2700);
    if(await retry.isVisible()){
      await retry.tap();await pause(p,1400);await retry.or(main).first().waitFor({timeout:25000});
      const thumbs=content.locator('button[aria-label^="查看第 "]');
      if(await thumbs.count()){await thumbs.last().scrollIntoViewIfNeeded();await pause(p,2200);await thumbs.first().scrollIntoViewIfNeeded()}
      await snap('retried',1150);
    }
    checkstate('retry',[await retry.isVisible(),await main.isVisible(),await content.locator('[aria-label="图片暂不可用"]').count(),await content.getByText(/这组.*张图片暂时无法打开/).isVisible(),await content.getByText('创作提示词',{exact:true}).first().isVisible()]);
    await btn(work,'关闭作品').tap();await work.waitFor({state:'hidden'});await pause(p,530);
  });
  await part('find',async()=>{
    await btn(p,'作品广场').tap();await p.waitForURL(url=>url.pathname==='/showcase');const item=p.locator('.work-card-open').first();
    await item.waitFor();await snap('grid',1350);
    const menu=p.locator('button[aria-label^="更多操作「"]').first();
    if(await menu.isVisible()){
      await menu.tap();const actions=dialog(p,'作品操作');await actions.waitFor();await snap('work-options');checkstate('options',[await btn(actions,'撤下作品').isVisible(),await p.locator('.work-card-withdraw:visible').count()]);
      await btn(actions,'关闭').tap();await actions.waitFor({state:'hidden'});
    }
    const title=await item.getAttribute('aria-label');const term=title.slice(3,-1).trim().slice(0,4);assert.ok(term);
    await btn(p,'搜作品名或作者').tap();const input=p.getByPlaceholder('搜作品名或作者').first();await input.fill(term);
    await pause(p,1700);const result=btn(p,title);await result.waitFor();await snap('filtered',480);
    await result.tap();await content.waitFor();await snap('public',2700);
    await p.goBack();await work.waitFor({state:'hidden'});await pause(p,800);
    checkstate('find',[await input.isVisible()&&await input.inputValue()===term,await result.isVisible()]);
    await snap('kept',150);
    if(await btn(p,'关闭搜索').isVisible())await btn(p,'关闭搜索').tap();
    await p.locator('[data-tour-id=showcase-tabs]').getByText('视频',{exact:true}).tap();
    const shelf=p.locator('[data-video-shelf=showcase]').first();await shelf.waitFor();await shelf.getByText('正在读取视频').waitFor({state:'hidden'});await snap('videos',1000);
    checkstate('video',await shelf.locator('li button').count());
    if(await btn(shelf,'看全部作品').isVisible()){
      await btn(shelf,'看全部作品').tap();await item.waitFor();await snap('video-back',1000);checkstate('video-back',true);
    }
    await home(p);checkstate('widget-returns',await p.locator('[data-cds-widget-root]').evaluate(el=>[getComputedStyle(el).visibility,getComputedStyle(el).pointerEvents]).catch(()=>null));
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
for(const [engine,client,device] of [['chromium',chromium,'Pixel 5'],['second',chromium,'iPhone 13']].filter(([code])=>code===process.env.MAP_THEME)){
  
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
  let signed=false;
  let timer;
  try { await Promise.race([login(page,engine),new Promise((_,fail)=>{timer=setTimeout(()=>fail(Error('home not ready')),48000)})]); signed=true; clearTimeout(timer); await check(page,engine); }
  catch(e){
    const info=String(e.message).split('\n')[0].replace(/https?:\/\/[^ ]+/g,'[origin]').slice(0,160);
    console.error(engine,'verified home',signed);(results.fatal??=[]).push([engine,signed,e.name]);
    console.error(engine,e.name,e.stack?.split('\n').find(s=>s.includes('mobile-access.mjs'))?.trim());
    process.exitCode=1;
  } finally {
    clearTimeout(timer);await Promise.race([browser.close(),new Promise(r=>setTimeout(r,3000))]);
    console.log('case summaries',JSON.stringify((results.stories||[]).filter(r=>r[0]===engine)));
  }
}
