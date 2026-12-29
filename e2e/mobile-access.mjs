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
async function workInfo(p,open){
  const images=new Map(),pending=[];
  const onResponse=r=>{if (r.request().resourceType()!=='image')return;
    const type=r.headers()['content-type']?.split(';')[0]||'unknown';
    const record=[r.status(),/^image\/[a-z0-9+-]+$|^application\/(xml|json|octet-stream)$|^text\/(html|plain|xml)$/i.test(type)?type:'unknown'];
    images.set(r.url(),record);
    if(r.status()>=400&&/xml|json|plain/i.test(type)&&Number(r.headers()['content-length']||2048)<8192)pending.push(r.text().then(x=>{record.push(x.match(/(?:<Code>|"code":\s*")(NoSuchKey|NoSuchBucket|AccessDenied|ExpiredToken|RequestTimeTooSkewed|NotFound|NOT_FOUND|IMAGE_NOT_FOUND|UNAUTHORIZED|Forbidden|SignatureDoesNotMatch|InvalidAccessKeyId|ObjectNotFound)\b/i)?.[1]||'unclassified')}).catch(()=>{}));
  };
  p.on('response',onResponse);
  p.on('requestfailed',r=>{if(r.resourceType()==='image'&&!images.has(r.url()))images.set(r.url(),[r.failure()?.errorText?.match(/net::ERR_[A-Z0-9_]+/)?.[0]||'http-error'])});
  const receipt=listen(p,/\/submissions\/(?!public|mine|check)[a-zA-Z0-9_-]+\/?$/);
  await open();const data=await receipt;
  if(!data?.submission){stage('work-detail',data?.code??'none');return}
  const s=data.submission, urls=data.relatedAssets.map(a=>a.url);
  if(!urls.includes(s.coverUrl)&&s.coverUrl&&s.contentType!=='literary')urls.unshift(s.coverUrl);
  const fingerprint=alias(s.id), records=urls.map(u=>new URL(u,origin).href);
  stage("work-keys",{fingerprint,kind:s.contentType,n:records.length,distinct:new Set(records).size,assetNames:alias(urls.map(u=>new URL(u,origin).pathname.split('/').pop()).sort().join('|')),original:alias(data.relatedAssets.map(x=>x.id).sort().join('|')),delivery:groupBy(urls.map(classify)),cover:classify(s.coverUrl),coverMatches:urls.includes(s.coverUrl)});

  const family=records.map(u=>new URL(u));
  stage('stored-kind',{knownBucket:family.every(u=>u.hostname==='md-private-1251304948.cos.ap-guangzhou.myqcloud.com'),paths:groupBy(family.map(u=>u.pathname.match(/^\/data\/(visual-agent|literary-agent|imagegen|uploads|assets)\/(img|bin)\/[a-z2-7]{26}\.(png|jpeg|jpg|webp)$/)?.slice(1,3).join('/')||'other')),publicBase:[cdn,legacy].map(v=>v?classify(v):'absent'),createdMonth:(s.createdAt||'').match(/^\d{4}-\d{2}/)?.[0]});

  const output=[];
  for(const raw of [...new Set(records)]){
    const u=new URL(raw);
    if(u.protocol!=='https:'||!u.hostname.endsWith('.myqcloud.com')||u.search||u.username||u.password||u.port||!u.pathname.startsWith('/data/'))continue;
    try{
      const r=await fetch(u,{headers:{Range:'bytes=0-1023'},redirect:'manual',credentials:'omit',signal:AbortSignal.timeout(9600)});
      const mime=r.headers.get('content-type')?.split(';')?.[0]??'';
      const bytes=await r.body?.getReader().read();
      const start=Buffer.from(bytes?.value||[]).subarray(0,1024);
      const reason=start.toString().match(/<Code>(NoSuchKey|AccessDenied|NoSuchBucket|RequestTimeTooSkewed|InvalidObjectState|NoSuchObject|InvalidBucketName|SlowDown|InvalidRequest|Forbidden|MissingSecurityHeader|SignatureDoesNotMatch|RequestExpired)<\/Code>/)?.[1];
      const shape=start.subarray(1,4).toString()==='PNG'?'PNG':start[0]===255&&start[1]===216?'JPEG':reason||'other';
      output.push([r.status,/^(application\/xml|text\/(plain|xml|html)|image\/(jpeg|png|webp)|application\/octet-stream)$/.test(mime)?mime:'other',shape,Boolean(r.headers.get('x-cos-request-id'))].join('/'));
    }catch{output.push('no response')}
  }
  stage('storage-response',{checked:output.length,totals:groupBy(output)});

  await pause(p,4300);
  const work=modal(p),controls=p.getByRole('button',{name:/^(图片未加载，点此重试|重新加载图片)$/}).first();
  const summary=async k=>{await Promise.allSettled(pending);
    const hints=await p.locator('img').evaluateAll((arr,us)=>arr.filter(e=>us.includes(e.src)).map(e=>e.naturalWidth>0&&e.naturalHeight>0?'decoded':e.complete?'failed':'waiting'),records);
    stage(k,{requests:groupBy(records.map(u=>(images.get(u)||['none']).join(' '))),ui:groupBy(hints),groupFailed:await p.getByText(/这组.*张图片暂时无法打开/).isVisible(),retry:await controls.isVisible()})
  };await summary('work-image');
  if(await controls.isVisible()){await controls.tap();await pause(p,5400);await summary('second-try')}
}
async function shelves(p){
  for(const [route,scopes] of [['/showcase?type=video',['showcase']],['/videos',['mine','team']]]){
    const receipts=[];
    const onresponse=async r=>{if(/quick-creation\/assets$/.test(pathname(r))) {const u=new URL(r.url());const scope=scopes.find(v=>v===u.searchParams.get('scope'));if(scope){const j=await r.json().catch(()=>({}));receipts.push([scope,r.status(),!!j.success,j.data?.items?.length??-1])}}};
    p.on('response',onresponse);
    await view(p,route);if(scopes.length===1&&!(await p.locator('[data-video-shelf]').count())){const elt=p.locator('[data-tour-id=showcase-tabs]').getByText('视频',{exact:true});if(await elt.isVisible())await elt.tap()}
    await p.locator('[data-video-shelf]').first().waitFor({timeout:6800}).catch(()=>{});await pause(p,2500);
    for(const scope of scopes){const shelf=p.locator('[data-video-shelf="'+scope+'"]'), cards=shelf.locator('[data-video-card]');
      stage('videos',[scope,await shelf.count(),await cards.count(),receipts.filter(x=>x[0]===scope),await p.locator('body').evaluate(e=>e.scrollWidth<=innerWidth+1)]);
      if(await cards.count()){await cards.first().scrollIntoViewIfNeeded();await cards.first().tap();
        const player=p.locator('[data-video-preview]');await player.waitFor();await pause(p,1350);
        const iframe=player.locator('iframe');await iframe.or(player.locator('[role=status] button, a').first()).first().waitFor({timeout:20000}).catch(()=>{});await pause(p,1100);
        stage('player',[scope,await bounds(player),await bounds(btn(player,'关闭预览')),await player.locator('[role=status]').count(),await player.locator('a').count(),await iframe.count()]);
        if(await iframe.count()){
          const app=iframe.contentFrame();stage('play-controls',[await bounds(iframe),await app.locator('button,[role=button]').evaluateAll(xs=>xs.map(el=>(el.getAttribute('aria-label')||el.title||el.innerText||'').match(/播放|暂停|重播|静音|全屏|快进|返回|上一|下一|设置|声音|倍速|开始/)?.[0]||'other').slice(0,12)),await app.locator('video,audio').count()]);}
        await btn(player,'关闭预览').tap();await player.waitFor({state:'hidden'});await pause(p,500)
      }
    }p.off('response',onresponse);
  }
}

let cdn,legacy;

async function issues(p){
  const teams=listen(p,/report-agent\/teams$/);
  await view(p,'/report-agent?tab=team');
  const choices=await teams;
  stage('teams',[choices?.items?.length||0,choices?.code||0]);
  if(!choices?.items?.length)return;
  const issuesButton=btn(p,'问题'),wk=btn(p,'团队周次'),team=btn(p,'选择团队');
  await issuesButton.waitFor();
  const read=()=>listen(p,/teams\/[^/]+\/issues$/,8500);
  const press=async fn=>{const res=read();await fn();const d=await res;await pause(p,330);return d};
  let d=await press(()=>issuesButton.tap());
  const visited=new Set(),found=new Set();
  const processList=async (t,r)=>{
    if(!r?.items){stage('issues-api',r?.code||'missing');return false}
    const size=r.items.length;
    stage('issues-range',[t,r.weekYear,r.weekNumber,size,r.categories?.length,r.statuses?.length]);
    if(size>0){
      const ctrl=btn(p,'选择问题分类'),visible=await ctrl.isVisible();
      stage('issues-match',{year:r.weekYear,week:r.weekNumber,count:size,teamIndex:t,users:new Set(r.items.map(x=>x.userId)).size,category:visible?await bounds(ctrl):false,items:await p.locator('.mobile-report').count(),total:r.totalCount});
      found.add(t);return true
    }
    return false
  };
  const menu=dialog(p,'选择团队');
  await team.tap();await menu.waitFor();await pause(p,370);
  const rows=menu.locator('button[aria-pressed]'),total=await rows.count();
  const first=await rows.evaluateAll(xs=>xs.findIndex(b=>b.getAttribute('aria-pressed')==='true'));
  stage('selectable-teams',[total,first]);
  await btn(menu,'关闭').tap();await menu.waitFor({state:'hidden'});await pause(p,390);
  const start=d?.weekNumber||53,order=[first,...Array.from({length:total},(_,k)=>k).filter(k=>k!==first)].reverse();
  for(const t of order.slice(0,6)){
    if(t!==first||visited.size){
      await team.tap();await menu.waitFor();await pause(p,320);d=await press(()=>rows.nth(t).tap());
      await pause(p,610);const toggle=await issuesButton.getAttribute('aria-pressed');stage('switch-problem-tab',[t,toggle]);if(toggle!=='true')d=await press(()=>issuesButton.tap());
    }
    if(!d?.items||d.code===403)break;
    if(await processList(t,d))return;
    for(let offset=0;offset<=Math.min(start-1,33);offset++){
      if(t===first&&offset<16)continue;
      if(visited.size>55)return;
      const reference=choices?.items?.find(x=>x.id===d.team?.id);const created=reference?.createdAt?new Date(reference.createdAt).valueOf():0;
      if(created>0&&Date.now()-created<(offset-1)*7*86400000)break;
      const week=start-offset;if(week===d?.weekNumber)continue;
      const pane=dialog(p,'团队周次');await wk.tap();await pane.waitFor();await pause(p,240);
      const select=pane.getByLabel('周次',{exact:true});
      if(!visited.size)stage('week-select',await bounds(select));
      const exists=await select.locator('option[value="'+week+'"]').count();
      if(!exists){await btn(pane,'关闭').tap();await pane.waitFor({state:'hidden'});break}
      d=await press(()=>select.selectOption(String(week)));await pane.waitFor({state:'hidden'});visited.add(t+'-'+week);
      if(!d?.items){stage('issue-read-failed',[d?.code||0,await issuesButton.getAttribute('aria-pressed')]);break}
      if(await processList(t,d))return;
    }
  }
  stage('checked-weeks',visited.size)
}

const browser=await chromium.launch();
try{
 const ctx=await browser.newContext({...devices['iPhone 13'],viewport:{width:375,height:812},isMobile:true,hasTouch:true,deviceScaleFactor:3,locale:'zh-CN'});
 const p=await ctx.newPage();

 let observed=0; p.on('response',async r=>{
   if(pathname(r).endsWith('/authz/me')){
     const d=(await r.json().catch(()=>null))?.data;
     if(d){cdn=d.cdnBaseUrl;legacy=d.legacyCdnBaseUrl;}
   }
   if(pathname(r).endsWith('/submissions/public')&&!observed++){
     const h=(await r.json().catch(()=>null))?.data?.items||[];
     stage('work-order',{rank:h.findIndex(s=>alias(s.id)==='6ebb75b411aa4139'),n:h.length,type:groupBy(h.map(s=>classify(s.coverUrl)))});
   }
 });
 await job('login',async()=>{await login(p,'chromium');await pause(p,1400)});
 p.setDefaultTimeout(9000);
 if(!process.exitCode){
   await job('original',async()=>{const row=works(p).nth(2);await row.scrollIntoViewIfNeeded();await workInfo(p,()=>row.tap())});

   await job('team-view',()=>issues(p));
 }
}finally{await browser.close()}
