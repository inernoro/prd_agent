import {chromium} from '@playwright/test';
import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
const stage=(k,o)=>console.log('STAT',k,JSON.stringify(o));

// Read only public stock footage. No page context, credentials, referrer or cookies.
const candidates=[
  ['5855899','30'],['13044932','30'],['27117864','30']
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
      if(metrics[0]===1080&&metrics[1]===1920&&metrics[2]>=9&&metrics[3]&&metrics[4]>5&&metrics[6]===0)return {id,bytes,base64,metrics,fingerprint};
    }catch(e){stage('unavailable',[id,e.name,e.cause?.code||'']);}
    finally{await clipPage.close()}
  }
  throw Error('No usable native 1080x1920 portrait footage');
}
const browser=await chromium.launch({channel:'chrome'});try{await source(browser)}finally{await browser.close()}
