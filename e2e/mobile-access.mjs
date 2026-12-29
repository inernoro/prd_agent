import assert from 'node:assert/strict';
import { chromium, devices } from '@playwright/test';
const { ACCESS_TARGET:target, ACCESS_COMMIT:commit } = process.env;
assert.equal(target, 'preview');
const origin='https://mobile-report-works-access-codex-prd-agent.miduo.org';
assert.match(commit,/^[a-f0-9]{40}$/);
const results = { target, origin, commit, cases:[], measurements:[] };
const mark = name => { results.cases.push(name); console.log(name); };
const pause=(p,n=600)=>p.waitForTimeout(n);
import {createHash} from "node:crypto";
const stage=(k,o)=>console.log('STAT',k,JSON.stringify(o));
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
const failures=[];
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

  const p=await ctx.newPage();
  await p.setViewportSize({width:352,height:625});
  await p.setContent(html);p.setDefaultTimeout(5600);
  const tap=async sel=>p.locator(sel).tap();
  await tap('#play-film');await pause(p,1530);
  const audio=p.locator('audio');
  await tap('#playback-toggle');await pause(p,550);
  const t=await audio.evaluate(a=>a.currentTime);
  assert.ok(t>.22&&await audio.evaluate(a=>a.paused));
  for(const [width,height] of [[352,626],[351,624],[296,444],[296,496],[352,251],[352,318],[352,196]]){
    await p.setViewportSize({width,height});await pause(p,500);
    const d=await p.locator('canvas').evaluate(geometry);
    stage('frame',[width,height,d.native,d.render,d.outside,d.overflow,d.caption,d.wrapped,d.edges,d.seconds,d.progress,d.dims]);
    if(d.outside.some(x=>x< -1)||d.overflow.some(x=>x>1)||d.caption.some(x=>x<0)||d.caption[0]<=0||d.wrapped.length||d.edges.length||d.problem||d.seconds[1]>23||d.dims.some(([w,h])=>w<44||h<44)||d.progress<44||Math.abs(d.render[0]/d.render[1]-9/16)>.008)failures.push([width,height]);
    await tap('#caption-toggle');await pause(p,180);assert.ok(await p.locator('figcaption span').isHidden());await tap('#caption-toggle');await pause(p,180);
    await tap('#mute-toggle');assert.ok(await audio.evaluate(a=>a.muted));await tap('#mute-toggle');
    if(width===352&&height===251){
      await tap('#fullscreen-toggle');await pause(p,450);assert.ok(await p.evaluate(()=>!!document.fullscreenElement));
      await tap('#fullscreen-toggle');await pause(p,540);assert.ok(await p.evaluate(()=>!document.fullscreenElement));stage('native-fullscreen',true);
    }
  }
  await tap('#next-scene');await pause(p,560);assert.ok(await audio.evaluate(a=>a.currentTime>=4.8));
  await tap('#previous-scene');await pause(p,560);assert.ok(await audio.evaluate(a=>a.currentTime<.05));
  await tap('#playback-toggle');await pause(p,650);const before=await audio.evaluate(a=>[a.currentTime,window.framesPresented]);await p.setViewportSize({width:351,height:624});await pause(p,920);const continued=await audio.evaluate((a,b)=>a.currentTime>b[0]+.3&&window.framesPresented>b[1]&&!a.error,before);
  stage('player-controls',{continued,failures});assert.ok(continued);assert.equal(failures.length,0);
}finally{await browser.close()}
