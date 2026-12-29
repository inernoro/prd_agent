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
const btn=(p,name)=>p.getByRole('button',{name,exact:true}).first();
async function theme(p,key){
  if(await p.evaluate(()=>(document.documentElement.dataset.theme||'dark'))!==key){
    await p.getByRole('switch',{name:'夜间模式'}).first().tap();
    await p.waitForFunction(x=>(document.documentElement.dataset.theme||'dark')===x,key);await pause(p)
  }
}



import {createHash} from "node:crypto";
const stage=(k,o)=>console.log('STAT',k,JSON.stringify(o));
const pathname=r=>new URL(r.url()).pathname;
const view=async(p,url)=>{await p.goto(origin+url,{waitUntil:'domcontentloaded'});await pause(p,650)};

import {readFileSync} from 'node:fs';
import {execFileSync} from 'node:child_process';

// Read only public stock footage. No page context, credentials, referrer or cookies.
const candidates=[
  ['5855899','30']
];
async function source(browser){
  for(const [id,fps] of candidates){
    const url='https://videos.pexels.com/video-files/'+id+'/'+id+'-hd_1080_1920_'+fps+'fps.mp4';
    const clipPage=await browser.newPage();
    try{
      const resp=await fetch(url,{credentials:'omit',redirect:'error',signal:AbortSignal.timeout(37000)});
      const n=Number(resp.headers.get('content-length'));
      stage('stock',[id,resp.status,n,resp.headers.get('content-type')==='video/mp4']);
      if(!resp.ok||n>56*1024*1024||!resp.headers.get('content-type')?.startsWith('video/mp4')){await resp.body?.cancel();continue}
      let bytes=Buffer.from(await resp.arrayBuffer());assert.equal(bytes.toString('ascii',4,8),'ftyp');assert.ok(bytes.length<=56*1024*1024);
      const base64=bytes.toString('base64');
      const metrics=await clipPage.evaluate(async payload=>{
        const v=document.createElement('video');v.playsInline=true;v.muted=true;v.preload='auto';
        v.src=URL.createObjectURL(new Blob([Uint8Array.from(atob(payload),c=>c.charCodeAt(0))],{type:'video/mp4'}));
        await v.play();await new Promise(r=>setTimeout(r,880));v.pause();
        const q=v.getVideoPlaybackQuality();
        return [v.videoWidth,v.videoHeight,Math.round(v.duration*100)/100,v.currentTime>.2,q.totalVideoFrames,q.droppedVideoFrames,v.error?.code??0];
      },base64);
      const fingerprint=createHash('sha256').update(bytes).digest('hex');
      stage('native',[id,metrics,fingerprint]);
      assert.equal(fingerprint,'6dd7c2f69e0beb5acaa519f14122aa2a8a40de731d0b4986043ba88e86466f1b');
      if(metrics[0]===1080&&metrics[1]===1920&&metrics[2]>=9&&metrics[3]&&metrics[4]>5&&metrics[6]===0)return {id,bytes,base64,metrics,fingerprint};
    }catch(e){stage('unavailable',[id,e.name,e.cause?.code||'']);}
    finally{await clipPage.close()}
  }
  throw Error('No usable native 1080x1920 portrait footage');
}
const strict=true;
const mode=process.env.MAP_THEME==='chromium'?'dark':'light';
const runID='a'.repeat(32);
const title='河岸 · 瀑布与山林里的彩虹，一场夏日的旅行';
const file='prd-api/src/PrdAgent.Api/Services/QuickCreationBrowserPlayback.cs';
const shellSource=readFileSync('product/'+file,'utf8');
const shell=shellSource.split('private const string Sandbox = """\n')[1].split('\n        """;')[0].replace(/^        /gm,'')
  .replace('__MAP_FILM_COVER__','hidden').replace('__MAP_CAPTURE_ONLY__','false').replace('__MAP_USE_SELECTED_COVER__','false').replace('__MAP_SUPPRESS_CAPTION_OVERLAY__','false');
assert.ok(shell.includes('id="playback-toggle"')&&shell.includes('__MAP_FILM_DATA__'));
const systemSilent=()=>execFileSync(process.env.FFMPEG,['-v','error','-nostdin','-f','lavfi','-i','anullsrc=r=44100:cl=mono','-t','14.4','-c:a','aac','-b:a','32k','-movflags','frag_keyframe+empty_moov','-f','mp4','pipe:1'],{env:{PATH:process.env.PATH}}).toString('base64');
function scene(time){
  return Buffer.from(`
  export async function prepare(canvas){
    if(window.sourceFilm)return;
    const v=document.createElement('video');
    v.preload='auto';v.playsInline=true;v.muted=true;
    const data=JSON.parse(document.querySelector('#film').textContent).testFootage;
    const loaded=new Promise((resolve,reject)=>{v.onloadeddata=resolve;v.onerror=reject});
    v.src=URL.createObjectURL(new Blob([Uint8Array.from(atob(data),s=>s.charCodeAt(0))],{type:'video/mp4'}));
    await loaded;
    if(v.videoWidth!==1080||v.videoHeight!==1920||v.videoWidth!==canvas.width||v.videoHeight!==canvas.height)throw Error('bad frame');
    window.sourceFilm=v;window.framesPresented=0;
  }
  export async function renderFrame(canvas,t){
    const v=window.sourceFilm, seconds=t+${time};
    if(Math.abs(v.currentTime-seconds)>.008){
      const seeked=new Promise(r=>v.addEventListener('seeked',r,{once:true}));
      v.currentTime=seconds;
      await seeked;
    }
    canvas.getContext('2d').drawImage(v,0,0);
    window.framesPresented++;
  }`).toString('base64');
}
function makeFilm(footage){
  const film={version:1,width:1080,height:1920,durationSec:14.4,captionSource:'overlay',fps:24,defaultCaptions:true,aac:systemSilent(),opus:'',testFootage:footage.base64,
    captions:[{fromSec:0,toSec:4.8,text:'水雾越过石壁，阳光下浮起一道彩虹。'},{fromSec:4.8,toSec:9.6,text:'水声从树影深处传来。'},{fromSec:9.6,toSec:14.4,text:'沿着溪流走向山脚。'}],
    scenes:[0,4.8,9.6].map(at=>({durationSec:4.8,code:scene(at)}))};
  return shell.replace('__MAP_FILM_DATA__',()=>JSON.stringify(film).replace(/</g,'\\u003c'));
}
const aspect='portrait';
async function sample(p,html,owner){
  const asset={aspect,id:runID,runId:runID,title,kind:'video',templateId:'sketchnote',templateName:'视觉笔记',ownerName:'设计组',mine:owner,durationSec:14.4,updatedAt:'2026-12-27T01:00:00Z',publishStatus:'done'};
  await p.route(/\/quick-creation\/(?:assets\?|runs\/a{32})/,async route=>{
    const u=new URL(route.request().url());if(u.origin!==origin||route.request().method()!=='GET')return route.continue();
    if(u.pathname.endsWith('/assets')&&u.searchParams.get('kind')==='video'){
      const scope=u.searchParams.get('scope');const list=scope==='showcase'||scope===(owner?'mine':'team')?[asset]:[];
      return route.fulfill({json:{success:true,error:null,data:{items:list,total:list.length}}});
    }
    if(u.pathname.endsWith('/'+asset.id))return route.fulfill({json:{success:true,error:null,data:{...asset,status:'done',isOwner:owner,bundleUrl:u.pathname+'/film-bundle',publish:{status:'none'}}}});
    if(u.pathname.endsWith('/'+asset.id+'/film-bundle'))return route.fulfill({contentType:'text/html',body:html});
    return route.continue()
  });
}

function geometry(){
  const q=s=>document.querySelector(s),bound=e=>e.getBoundingClientRect(),r=Math.round;
  const root=document.documentElement, can=q('canvas'), box=bound(can), picture=q('figure'), bar=q('.control-row');
  const buttons=[...bar.querySelectorAll('button:not([hidden])')];
  const dims=buttons.map(e=>{const rect=bound(e);return [r(rect.width),r(rect.height)]});
  const edges=buttons.filter(e=>{const b=bound(e);return b.left<-.51||b.top<-.51||b.right>innerWidth+1||b.bottom>innerHeight+1||!e.contains(document.elementFromPoint(b.left+b.width/2,b.top+b.height/2))}).map(e=>e.id);
  const text=q('figcaption span'),cap=bound(text),seek=bound(q('.controls input'));
  const elapsed=bound(q('#elapsed')),row=bound(bar),v=window.sourceFilm;
  return {size:[innerWidth,innerHeight],native:[v?.videoWidth,v?.videoHeight],canvas:[can.width,can.height],render:[r(box.width),r(box.height)],outside:[r(box.left),r(box.top),r(innerWidth-box.right),r(innerHeight-box.bottom)],
    overflow:[root.scrollWidth-root.clientWidth,root.scrollHeight-root.clientHeight],dims,edges,wrapped:buttons.filter(e=>{const range=document.createRange();range.selectNodeContents(e);return range.getClientRects().length>1}).map(e=>e.id),
    seconds:[r(elapsed.width),r(elapsed.height)],caption:[r(cap.top),r(cap.left),r(innerWidth-cap.right),r(seek.top-cap.bottom)],row:[r(row.width),r(row.height)],progress:r(seek.height),draws:window.framesPresented,problem:!!q('#status').textContent,canFullscreen:!q('#fullscreen-toggle').hidden};
}
const rect=async l=>l.evaluate(e=>{const b=e.getBoundingClientRect();return [Math.round(b.width),Math.round(b.height),b.left>=-1&&b.top>=-1&&b.right<=innerWidth+1&&b.bottom<=innerHeight+1,e.contains(document.elementFromPoint(b.left+b.width/2,b.top+b.height/2)),e.scrollHeight-e.clientHeight,e.scrollWidth-e.clientWidth]});
const failures=[];
function expect(ok,key){if(!ok)failures.push(key)}
async function exercise(p,route,owner,label,sizes,html){
  const pc=label==='desktop';
  const tap=async l=>pc?l.click({timeout:5900}):l.tap({timeout:5900});
  await sample(p,html,owner);
  await p.setViewportSize(sizes[0]);
  await view(p,route);
  const card=p.locator('[data-video-card="'+runID+'"]').first();
  await card.waitFor();await card.scrollIntoViewIfNeeded();await pause(p,480);
  const modal=p.locator('[data-video-preview]'),iframe=modal.locator('iframe'),close=btn(modal,'关闭预览');
  await tap(card);await iframe.waitFor({timeout:25500});
  const frame=await (await iframe.elementHandle()).contentFrame();
  await frame.locator('#play-film').waitFor();
  const audio=await frame.locator('audio').elementHandle(),canvas=frame.locator('canvas');
  const cdp=pc?null:await p.context().newCDPSession(p);
  const setInsets=async(left,right,bottom,top=0)=>{
    await cdp.send('Emulation.setSafeAreaInsetsOverride',{insets:{left,right,bottom,top}});
    await pause(p,310);
  };
  const boundary=async(name)=>{
    const metrics=await modal.evaluate(e=>{
      const probe=document.createElement('i');
      probe.style.cssText='display:block;position:fixed;pointer-events:none;visibility:hidden;padding:env(safe-area-inset-top) env(safe-area-inset-right) env(safe-area-inset-bottom) env(safe-area-inset-left)';
      e.appendChild(probe);
      const cs=getComputedStyle(probe);
      const bounds=['Left','Right','Top','Bottom'].map(x=>parseFloat(cs['padding'+x]));
      probe.remove();
      const r=e.getBoundingClientRect(),button=e.querySelector('header button').getBoundingClientRect();
      const gap=[r.left,innerWidth-r.right,r.top,innerHeight-r.bottom].map((n,i)=>Math.round(n-bounds[i]));
      const widget=document.querySelector('body > #cds-widget[data-cds-widget-root]');
      const s=widget?getComputedStyle(widget):null;
      return {bounds,gap,right:Math.round(innerWidth-button.right-bounds[1]),widget:s?[s.opacity,s.visibility,s.pointerEvents,s.display]:null};
    });
    stage('safe-area',[name,metrics]);
    expect(metrics.gap.every(x=>x>=0)&&metrics.right>=0&&metrics.bounds[0]+metrics.bounds[1]>=46,name+'-insets');
    if(metrics.widget)expect(metrics.widget[0]==='0'&&metrics.widget[1]==='hidden'&&metrics.widget[2]==='none'&&metrics.widget[3]==='block',name+'-widget');
  };
  const inspect=async name=>{
    const data=await canvas.evaluate(geometry),pane=await rect(modal),port=await rect(iframe),exit=await rect(close);
    if(pc)stage('pointer',[name,await p.evaluate(()=>matchMedia('(pointer:fine)').matches)]);
    stage('screen',{name,pane,port,exit:exit.slice(0,4)});
    stage('image',[name,data.size,data.native,data.canvas,data.render,data.outside,data.overflow,data.draws,data.problem]);
    stage('controls',[name,data.dims,data.wrapped,data.edges,data.seconds,data.caption,data.progress]);
    expect(!data.problem&&data.draws>=2&&data.native[0]===1080&&data.native[1]===1920&&data.canvas[0]===1080&&data.canvas[1]===1920,name+'-source');
    expect(data.outside.every(x=>x>=-1)&&Math.abs(data.render[0]/data.render[1]-9/16)<.008,name+'-clip');
    expect(data.overflow.every(x=>x<=1)&&pane[2]&&pane[4]<=1&&pane[5]<=1&&port[2]&&exit[0]>=(pc?36:44)&&exit[1]>=(pc?36:44)&&exit[2]&&exit[3],name+'-viewport');
    expect(data.edges.length===0&&data.wrapped.length===0&&data.seconds[1]<=23&&data.dims.every(([w,h])=>w>=(pc?32:44)&&h>=44)&&data.progress>=(pc?16:44),name+'-controls');
    expect(Math.abs(data.outside[0]-data.outside[2])<=2&&Math.abs(data.outside[1]-data.outside[3])<=2,name+'-axis');
    if(owner) {
      const record=await rect(modal.getByRole('link',{name:'打开创作记录'}));
      expect(record[1]>=44&&record[2]&&record[3],name+'-author-link');
    }
    expect(data.caption.every(x=>x>=0)&&data.caption[0]>0,name+'-caption');
    return data;
  };
  await tap(frame.locator('#play-film'));await pause(p,1760);
  const started=await audio.evaluate(a=>[!a.paused,a.currentTime>.15,window.framesPresented||0,window.sourceFilm?.currentTime>.10,a.error?.code||0]);
  stage('playing',[label,...started]);expect(started[0]&&started[1]&&started[2]>=2&&started[3],label+'-started');
  await tap(frame.locator('#playback-toggle'));await pause(p,580);
  const time=await audio.evaluate(a=>a.currentTime);await pause(p,460);
  expect(await audio.evaluate((a,t)=>a.paused&&Math.abs(a.currentTime-t)<.05,time),label+'-pause');
  let sizesRead;
  for(const size of sizes){
    await p.setViewportSize(size);await pause(p,610);
    sizesRead=await inspect(label+'-'+size.width);
    if(!pc&&size.width>size.height){
      await setInsets(size.width===667?47:0, size.width===667?47:59,21);
      await boundary(label+'-'+size.width);
      await inspect(label+'-'+size.width+'-insets');
      const subtitle=frame.locator('#caption-toggle'),mute=frame.locator('#mute-toggle'),full=frame.locator('#fullscreen-toggle');
      const off=async()=>{await tap(subtitle);await pause(p,230);const hidden=await frame.locator('figcaption span').isHidden();await tap(subtitle);await pause(p,340);return hidden&&await frame.locator('figcaption span').isVisible()};
      const cap=await off();await tap(mute);const quiet=await audio.evaluate(a=>a.muted);await tap(mute);
      await tap(full);await pause(p,450);const active=await full.evaluate(e=>!!e.ownerDocument.fullscreenElement);
      if(active){await tap(full);await pause(p,580)}
      const returned=await full.evaluate(e=>!e.ownerDocument.fullscreenElement);
      const still=await audio.evaluate((a,t)=>a.paused&&Math.abs(a.currentTime-t)<.06,time);
      stage('rotate',[label,size.width,cap,quiet,active,returned,still]);
      expect(cap&&quiet&&active&&returned&&still,label+'-'+size.width+'-turn');
      await setInsets(0,0,0);
    }
  }
  await p.setViewportSize(sizes[0]);await pause(p,540);
  const action=async(key,fn)=>{try{const ok=await fn();expect(ok,label+'-'+key);return !!ok}catch(e){failures.push(label+'-'+key);return false}};
  const controls={};
  controls.caption=await action('caption-toggle',async()=>{
    const toggle=frame.locator('#caption-toggle');await tap(toggle);await pause(p,240);
    const off=await frame.locator('figcaption span').isHidden();
    await tap(toggle);await pause(p,310);return off&&await frame.locator('figcaption span').isVisible();
  });
  controls.mute=await action('mute',async()=>{
    const b=frame.locator('#mute-toggle');await tap(b);const m=await audio.evaluate(a=>a.muted);await tap(b);return m&&await audio.evaluate(a=>!a.muted);
  });
  // Establish the first scene by touching the seek bar. Wall time in CI is not a scene index.
  const cueFirst=async()=>{
    const r=frame.locator('.controls input'),b=await r.boundingBox();
    await r[pc?'click':'tap']({position:{x:Math.floor(b.width*.12),y:Math.floor(b.height/2)},timeout:4800});
    await pause(p,540);
    return audio.evaluate(a=>a.currentTime>0&&a.currentTime<4.6&&a.paused);
  };
  const stamp=async n=>stage('time',[label,n,...await audio.evaluate(a=>[+a.currentTime.toFixed(3),a.paused,a.ended,window.framesPresented])]);
  await stamp('paused');controls.first=await action('first',cueFirst);await stamp('first');
  controls.next=await action('next',async()=>{await tap(frame.locator('#next-scene'));await pause(p,430);return await audio.evaluate(a=>a.currentTime>=4.8&&a.currentTime<5.0&&a.paused)});
  await stamp('next');
  controls.prev=await action('previous',async()=>{await tap(frame.locator('#previous-scene'));await pause(p,430);return await audio.evaluate(a=>a.currentTime<.1&&a.paused)});
  await stamp('prev');
  controls.seek=await action('seek',async()=>{
    const range=frame.locator('.controls input');const b=await range.boundingBox();
    await range[pc?'click':'tap']({position:{x:Math.floor(b.width*.67),y:Math.floor(b.height/2)},timeout:3400});await pause(p,560);
    return await audio.evaluate(a=>a.currentTime>7&&a.currentTime<11&&a.paused);
  });
  if(await frame.locator('#fullscreen-toggle').isVisible()){
    controls.full=await action('full',async()=>{
      const full=frame.locator('#fullscreen-toggle');await tap(full);await pause(p,490);
      const on=await full.evaluate(e=>!!e.ownerDocument.fullscreenElement);
      if(on){await tap(full);await pause(p,520)}
      return on&&await full.evaluate(e=>!e.ownerDocument.fullscreenElement);
    });
  }
  await stamp('seek');controls.rewind=await action('rewind',cueFirst);
  controls.resume=await action('resume',async()=>{
    const t=await audio.evaluate(a=>[a.currentTime,window.framesPresented]);await tap(frame.locator('#playback-toggle'));await pause(p,1050);
    return audio.evaluate((a,x)=>a.currentTime>x[0]+.12&&!a.paused&&window.framesPresented>x[1]&&!a.error,t);
  });
  stage('actions',[label,controls]);
  if(!pc){
    const landscape=owner?sizeFor(844,390):sizeFor(667,375);
    function sizeFor(width,height){return {width,height}}
    const before=await audio.evaluate(a=>[a.currentTime,window.framesPresented]);
    await p.setViewportSize(landscape);await pause(p,1100);
    stage('turn-progress',[label,...before,...await audio.evaluate(a=>[a.currentTime,window.framesPresented,a.ended])]);
    const continued=await audio.evaluate((a,b)=>!a.paused&&a.currentTime>b[0]+.25&&window.framesPresented>b[1]&&!a.error,before);
    stage('while-playing',[label,continued]);expect(continued,label+'-rotate-during-playback');
    await p.setViewportSize(sizes[0]);await pause(p,430)
  }
  if(cdp)await cdp.detach();
  if(owner||pc)await tap(close);else await p.goBack({timeout:8000});
  await modal.waitFor({state:'hidden'});await card.waitFor();
  await pause(p,470);
  if(!pc){
    const widgetState=await p.evaluate(()=>{const root=document.querySelector('body > #cds-widget[data-cds-widget-root]');return !root||getComputedStyle(root).opacity!=='0'});
    stage('widget-return',[label,widgetState]);expect(widgetState,label+'-widget-return');
  }
  const back=[await card.isVisible(),!new URL(p.url()).searchParams.has(owner?'watch':'filmPreview')];
  stage('back',[label,...back]);expect(back.every(Boolean),label+'-back');
  await p.unrouteAll({behavior:'wait'});
}

const browser=await chromium.launch({channel:'chrome'});
try{
  const film=await source(browser);
  // Read the video sample description and its track matrix, separately from HTMLVideoElement.
  function atoms(buf,offset=8){
    const list=[];
    for(let i=offset;i+8<=buf.length;){
      const n=buf.readUInt32BE(i);if(n<8||i+n>buf.length)break;
      list.push({name:buf.toString('ascii',i+4,i+8),box:buf.subarray(i,i+n)});i+=n;
    }return list;
  }
  const get=(buf,key,from=8)=>atoms(buf,from).find(o=>o.name===key)?.box;
  const track=atoms(get(film.bytes,'moov',0)).filter(o=>o.name==='trak')
    .map(o=>o.box).find(b=>get(get(b,'mdia'),'hdlr').toString('ascii',16,20)==='vide');
  const header=get(track,'tkhd'),matrix=Array.from({length:9},(_,i)=>header.readInt32BE((header[8]===1?60:48)+i*4));
  const stsd=get(get(get(get(track,'mdia'),'minf'),'stbl'),'stsd');
  const entry=atoms(stsd,16).find(e=>['avc1','avc3','hvc1','hev1'].includes(e.name));
  const width=entry.box.readUInt16BE(32),height=entry.box.readUInt16BE(34);
  stage('encoded',[entry.name,width,height,matrix]);
  assert.deepEqual([width,height],[1080,1920]);assert.deepEqual(matrix,[65536,0,0,0,65536,0,0,0,1073741824]);
  const html=makeFilm(film);
  const ctx=await browser.newContext({...devices['iPhone 13'],viewport:{width:390,height:844},colorScheme:mode,isMobile:true,hasTouch:true,deviceScaleFactor:3,locale:'zh-CN'});
  const p=await ctx.newPage();await login(p,mode);await pause(p,1050);await theme(p,mode);p.setDefaultTimeout(11400);
  stage('theme',await p.evaluate(()=>[document.documentElement.dataset.theme||'dark',devicePixelRatio]));
  const size=(width,height)=>({width,height});
  for (const [name,route,self,sizes] of [
    ['viewer','/showcase?type=video',false,[size(390,844),size(375,812),size(320,568),size(430,932),size(667,375),size(844,390)]],
    ['author','/videos#mine',true,[size(320,568),size(375,812),size(667,375),size(844,390)]]
  ]){
    try{await exercise(p,route,self,name,sizes,html)}
    catch(e){stage('stop',[name,e.name,e.stack?.split('\n').find(l=>l.includes('mobile-access.mjs'))?.match(/mjs:\d+:\d+/)?.[0]]);failures.push(name+'-operation');await p.unrouteAll({behavior:'wait'});await p.goto(origin+'/');process.exitCode=1;}
  }
  const desk=await browser.newContext({viewport:{width:1280,height:800},storageState:await ctx.storageState(),colorScheme:mode,locale:'zh-CN'});
  try{
    const d=await desk.newPage();d.setDefaultTimeout(12000);
    await exercise(d,'/showcase?type=video',false,'desktop',[size(667,375),size(740,430),size(390,844),size(1280,800)],html);
  }catch(e){stage('stop',['desktop',e.name,e.stack?.split('\n').find(l=>l.includes('mobile-access.mjs'))?.match(/mjs:\d+:\d+/)?.[0]]);failures.push('desktop-operation')}finally{await desk.close()}
  stage('defects',failures);if(strict&&failures.length)process.exitCode=1;
}finally{await browser.close()}
