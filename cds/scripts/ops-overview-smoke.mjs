/** Isolated fixtures only. Never connects to a real controller or submits an operation. */
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import fs from 'node:fs/promises';
import { resolveFixture, isEventStream } from './fixtures/mobile-layout-fixtures.mjs';
const { chromium } = createRequire(import.meta.url)('playwright');
const base=process.argv[2], out=process.env.CDS_OPS_SCREENSHOTS;
assert.match(base,/^http:\/\/127\.0\.0\.1:\d+$/);
if (out) await fs.mkdir(out,{recursive:true});
const browser=await chromium.launch({executablePath:process.env.CDS_LOCAL_CHROMIUM,headless:true});
const now=Math.floor(Date.now()/60000)*60000;
const errors=[],requests=[];
const before='a'.repeat(40),after='b'.repeat(40);
const deployed=now-1100000;
const events=['update','deploy','build','release','deploy','deploy','build'].map((kind,i)=>({
  id:'test-'+i,kind,status:i===4?'failed':'ok',project:i?'fixture-project':undefined,
  at:now-[1150000,1540000,1500000,2500000,1900000,630000,590000][i],
  sha:after,from:before,effective:i===0?deployed:undefined,
}));
const points=Array.from({length:60},(_,i)=>({at:now-(60-i)*60000,count:2,
  context:{at:now-(60-i)*60000,spanMs:30000,actions:[
    {name:'分支部署进度流',active:1,completed:4,failed:0,aborted:0,busyMs:26104},
    {name:'项目分支列表',active:2,completed:36,failed:0,aborted:0,busyMs:9820},
    {name:'分支指标',active:0,completed:9,failed:0,aborted:0,busyMs:1570}],
    containers:{at:now-(60-i)*60000-8500,
      cpu:{project:'fixture-project',branchId:'b1',service:'service-api',cpuPercent:88+i,memUsedMB:220},
      memory:{project:'fixture-project',branchId:'b2',service:'analytics-worker',cpuPercent:5,memUsedMB:1440}}},
  load:Math.round(89+Math.sin(i*.36)*23+Math.cos(i*.7)*5-(i>42?30:0)),
  peak:Math.round(96+Math.sin(i*.36)*23+Math.cos(i*.7)*5-(i>42?30:0)),
  ...(i>8?{cpuPressure:10+5*Math.sin(i/5),ioPressure:i%9,memoryPressure:i%7,
    diskFree:103872-153*i,freeRam:17360+Math.cos(i/3)*2300,rxRate:55120+i%5*93200,txRate:551585+62532*Math.sin(i/4),
    buffers:96,backupTransfers:2,
    processCpu:72+Math.cos(i/3)*25,rss:420+2*i,heap:270+i%7*12,serverErrors:i%10===9?2:0,requestRate:42+i%4*5,streams:23+i%5,requests:i%7,
    diskUsed:76+i*.05,readRate:21333+i%4*10022,writeRate:103833+i%8*10033,aborts:i%14===3?2:0}:{}),
  cpu:62,memory:70+i/10,lag:90+i,queued:i%9}));
const data={
  'perf-health':{generatedAt:new Date(now).toISOString(),host:{loadPercent:125,loadAvg1:22.43,cores:18,memPercent:76,totalMB:96200,freeMB:22000,uptimeSeconds:1879234},
    containers:{running:176},scheduler:{enabled:true,hotCount:46,idleTTLSeconds:86400,memoryCapacity:{limitMB:80960,usedMB:66000}},
    buildGate:{active:0,queued:2,max:5,load:{saturated:true}},eventLoop:{current:{samples:100,p99Ms:212}},
    warnings:[{code:'load-critical',level:'critical',message:'主机负载 22.43 已超过可用核数 18，构建可能变慢。'},
      {code:'build-throttled-by-load',level:'warning',message:'当前仅允许一个构建运行，另有 2 项排队。'},
      {code:'slow-build',level:'warning',message:'本项目发布版构建中位耗时 7.9 分钟。'}],
    build:[{name:'示例项目',projectId:'fixture-project',sourceMedianMs:38000,sourceSamples:5,releaseSamples:8,releaseMedianMs:472000}]},
  'ops-trend':{from:now-3600000,to:now,points,latest:points.at(-1),persistence:'stored',bucketMs:60000},
  'ops-events':{from:now-3600000,to:now,events,persisted:true},
  'ops-visits':{from:now-3600000,to:now,rows:Array.from({length:8},(_,i)=>({route:'branches',origin:'navigation',phase:'ready',at:deployed+(i-3.5)*20000,ms:i<4?600:300,sha:i<4?before:after}))},
};
try {
  const context=await browser.newContext({viewport:{width:1440,height:960}});
  let release, requested, failHistory=false;
  const historyRequested=new Promise(resolve=>{requested=resolve;});
  const gate=new Promise(r=>{release=r;});
  await context.route('**/*',async route=>{
    const url=new URL(route.request().url());
    if(url.origin!==base)return route.abort();
    const path=url.pathname.replace(/^\/_cds/,'');
    if(/\/OpsOverview(?:-[\w-]+)?\.(js|tsx)$/.test(path)){
      requested();
      if(failHistory)return route.fulfill({status:503,contentType:'application/javascript',body:''});
      await gate;
    }
    if(!path.startsWith('/api/'))return route.continue();
    if(isEventStream(path))return route.fulfill({contentType:'text/event-stream',body:': fixture\n\n'});
    const key=path.split('/').at(-1);requests.push(key);
    if(key==='ops-trend')await gate;
    return route.fulfill({json:data[key] ?? resolveFixture(path) ?? {}});
  });
  const page=await context.newPage(); page.setDefaultTimeout(7500);
  page.on('pageerror',e=>{errors.push(e.message);console.error(e.message)});
  await page.goto(base+'/branches/fixture-project',{waitUntil:'domcontentloaded'});
  await page.getByRole('button',{name:'运维',exact:true}).click();
  const dialog=page.getByRole('dialog',{name:'运维面板'});
  const click=(role,name)=>dialog.getByRole(role,{name,exact:true}).click();
  await Promise.race([historyRequested,page.waitForTimeout(3500).then(()=>{throw Error('history chunk was not requested')})]);
  const snapshot=dialog.locator('[data-ops-current]');
  await snapshot.waitFor();
  assert.match(await snapshot.innerText(),/125%/);
  const assertBudget=async panel=>{
    const budget=panel.getByText(/按内存准入.*64\.5.*79\.1 GiB/);
    await budget.waitFor();
    assert.equal(await budget.count(),1);
  };
  await assertBudget(dialog);
  const queue=snapshot.getByRole('button',{name:/构建队列/});
  await queue.click();
  assert.equal(await queue.getAttribute('aria-pressed'),'true');
  assert.equal(await dialog.locator('.ops-plot-card').count(),0);
  assert.equal(requests.filter(k=>k==='perf-health').length,1);
  await Promise.all([page.waitForResponse(r=>r.url().includes('/perf-health')),click('button','刷新')]);
  assert.equal(requests.filter(k=>k==='perf-health').length,2);
  assert(!requests.includes('ops-visits'));
  release();
  await dialog.locator('.ops-lane button').first().waitFor();
  await assertBudget(dialog);
  assert.match(await dialog.locator('.ops-plot-card h3').innerText(),/构建队列/);
  await snapshot.getByRole('button',{name:/主机负载比/}).click();
  const snap=async(name,theme='light')=>{
    await page.evaluate(t=>document.documentElement.dataset.theme=t,theme);
    await page.waitForTimeout(350);
    assert.deepEqual(await dialog.locator('.ops-body,.ops-card,.ops-tile,.ops-event').evaluateAll(els=>els.filter(e=>e.scrollWidth>e.clientWidth+1).map(e=>e.className)),[]);
    if(out)await page.screenshot({path:out+'/'+name+'.png'});
  };
  await snap('performance');
  await click('button','系统监控');
  const board=dialog.locator('[data-ops-signals]');
  await board.waitFor();
  assert.equal(await board.locator('.ops-signal').count(),12);
  assert.match(await board.locator('[data-signal=serverErrors]').innerText(),/2 次/);
  const evidence=board.locator('[data-ops-attribution]');
  assert.match(await evidence.innerText(),/147%/);
  assert.equal(await evidence.locator('.ops-cost-row').count(),3);
  const widths=await evidence.locator('.ops-cost-bar i').evaluateAll(bars=>bars.map(bar=>{
    const r=bar.getBoundingClientRect(), parent=bar.parentElement.getBoundingClientRect();
    return r.top>=parent.top && r.bottom<=parent.bottom ? r.width/parent.width : 0;
  }));
  assert(widths[0]===1 && widths[1]>0 && widths[1]<1 && widths[2]<widths[1]);
  assert.equal(await evidence.locator('a').first().getAttribute('href'),'/branch-panel/b1');
  await snap('signals');
  const graph=board.getByRole('button',{name:'等待 CPU时间曲线'});
  await graph.click();
  assert.match(await evidence.innerText(),/负载峰值现场/);
  assert.doesNotMatch(await evidence.innerText(),/147%/);
  await graph.press('ArrowLeft');
  assert.equal(await board.locator('.ops-trace i').count(),12);
  await click('button','返回实时');
  await click('button','展开全部指标');
  const keys=await board.locator('.ops-signal').evaluateAll(els=>els.map(e=>e.dataset.signal));
  assert.deepEqual(keys.sort(),[
    'cpuPressure','ioPressure','memoryPressure','freeRam','swapUsed','diskFree','rxRate','txRate','diskUsed','readRate','writeRate',
    'processCpu','rss','heap','buffers','backupTransfers','requestRate','serverErrors','streams','requests','aborts',
  ].sort());
  assert.match(await board.locator('[data-signal=buffers] b').innerText(),/96 MiB/);
  assert.match(await board.locator('[data-signal=backupTransfers] b').innerText(),/2 个/);
  assert.match(await board.locator('[data-signal=swapUsed]').innerText(),/暂无样本/);
  await snap('signals-dark','dark');
  await click('button','收起指标');
  await dialog.locator('[data-ops-current]').scrollIntoViewIfNeeded();
  await snap('dark','dark');
  await dialog.locator('[data-kind=update] button[aria-label]').first().click();
  await click('button','查看对比');
  await dialog.getByText('快 2.00 倍',{exact:true}).waitFor();
  await snap('compare');
  await page.setViewportSize({width:390,height:844});
  await snap('compare-mobile');
  await click('tab','性能');
  await dialog.locator('.ops-lane button').first().waitFor();
  await snap('mobile');
  await click('button','系统监控');
  await snap('signals-mobile');
  await dialog.locator('.ops-pulse button[data-attention]').last().click();
  assert.equal(await dialog.locator('.ops-event').count(),1);
  await click('button','清除事件选择');
  await click('tab','执行器');
  await dialog.getByText('执行器节点',{exact:true}).waitFor();
  await click('button','关闭');
  await dialog.waitFor({state:'hidden'});
  assert.deepEqual(errors,[]);
  failHistory=true;
  const degraded=await context.newPage();
  degraded.setDefaultTimeout(7500);
  await degraded.goto(base+'/branches/fixture-project',{waitUntil:'domcontentloaded'});
  await degraded.getByRole('button',{name:'运维',exact:true}).click();
  const panel=degraded.getByRole('dialog',{name:'运维面板'});
  await panel.getByText('历史与操作未能加载，请刷新浏览器重试。').waitFor();
  assert.match(await panel.locator('[data-ops-current]').innerText(),/125%/);
  await assertBudget(panel);
  await panel.getByRole('button',{name:'关闭',exact:true}).click();
  await panel.waitFor({state:'hidden'});
  console.log('PASS pending and failed history chunk, slow history isolation, event markers, lazy version comparison, light/dark, mobile, nodes, close');
} finally {await browser.close()}
