const fs=require('node:fs'),z=require('node:zlib'),path=require('node:path'),assert=require('node:assert/strict')
const cp=require('node:child_process'),{hash,seal}=require('./envelope.cjs')
const {chromium}=require('playwright-core')
const wait=t=>new Promise(resolve=>setTimeout(resolve,t))
const origin='http://127.0.0.1'
const metrics=async page=>page.evaluate(()=>({dpr:devicePixelRatio,w:innerWidth,h:innerHeight,ow:outerWidth,oh:outerHeight,sw:screen.width,sh:screen.height,zoom:visualViewport.scale}))
async function layout(page,pct) {
 const session=await page.context().newCDPSession(page)
 const win=await session.send('Browser.getWindowForTarget')
 const w=Math.round(1280*100/pct),h=Math.round(800*100/pct)
 let width=w+16,height=h+96
 await session.send('Browser.setContentsSize',{windowId:win.windowId,width:w,height:h}).catch(()=>null)
 await wait(400)
 for(let attempt=0;attempt<12;attempt++){
   const m=await metrics(page)
   console.log('AUDIT inner',attempt,m.w,m.h)
   if(m.w===w&&m.h===h)break
   if(attempt>0){width+=w-m.w;height+=h-m.h}
   await session.send('Browser.setWindowBounds',{windowId:win.windowId,bounds:{left:6,top:6,width,height}})
   await wait(380)
 }
 const m=await metrics(page)
 console.log('AUDIT display',JSON.stringify(m))
 assert.equal(m.dpr,pct/100)
 assert.equal(m.zoom,1)
 assert.ok(Math.abs(m.w-w)<=1&&Math.abs(m.h-h)<=1,'client size')
 assert.ok(Math.abs(m.sw*m.dpr-1920)<2 && Math.abs(m.sh*m.dpr-1080)<2)
 return m
}
async function isolate(ctx,input) {
 const {files,fixtures}=input.source
 const blocked=[]
 await ctx.route('**/*',async route=>{
   const req=route.request(),u=new URL(req.url()),p=u.pathname.replace(/^\/_cds(?=\/api\/)/,'')
   if(u.origin!==origin||req.method()!=='GET'){blocked.push('external');return route.abort()}
   if(p.startsWith('/api/projects/sample/design/artifacts/')){
     const data=files[p.split('/').at(-1)]
     if(data?.startsWith('data:image/svg+xml,'))return route.fulfill({contentType:'image/svg+xml',body:decodeURIComponent(data.slice('data:image/svg+xml,'.length))})
     return route.abort()
   }
   if(Object.hasOwn(fixtures,p))return route.fulfill({json:fixtures[p]})
   if(p.startsWith('/api/'))return route.fulfill({status:404,json:{error:'fixture_only'}})
   const file=req.isNavigationRequest()?'/index.html':p
   if(!Object.hasOwn(input.files,file)){blocked.push(p);return route.abort()}
   const type=({html:'text/html;charset=utf-8',js:'text/javascript;charset=utf-8',css:'text/css;charset=utf-8',svg:'image/svg+xml',woff2:'font/woff2'})[file.split('.').at(-1)]
   return route.fulfill({contentType:type,body:Buffer.from(input.files[file],'base64')})
 })
 return blocked
}
async function observe(page,sc){
 await page.goto(origin+sc.url,{waitUntil:'domcontentloaded'})
 await page.locator('[data-next]').first().waitFor()
 for(const css of sc.clicks)await page.locator(css).first().click({timeout:9000})
 const target=page.locator(sc.ready).first()
 await target.waitFor()
 if(sc.key==='phone-plan')await page.locator('[data-future]').filter({hasText:'回到现在'}).waitFor()
 await page.mouse.move(0,0)
 await page.evaluate(async()=>{await document.fonts.ready;await Promise.all([...document.images].map(v=>v.decode().catch(()=>null)))})
 await wait(600)
 const obs=await target.evaluate(node=>{
   const root=document.documentElement,r=node.getBoundingClientRect()
   const active=document.querySelector('dialog[open]')||document.querySelector('main')||document.body
   const clips=[...active.querySelectorAll('button,a,input,select')].flatMap(b=>{
     const box=b.getBoundingClientRect(),s=getComputedStyle(b)
     if(!box.width||!box.height||s.visibility==='hidden'||box.bottom<=0||box.top>=innerHeight)return []
     if(box.x < -1 || box.right>innerWidth+1)return [{tag:b.tagName,x:box.x,right:box.right}]
     return []
   })
   return {scrollWidth:root.scrollWidth,clientWidth:root.clientWidth,scrollHeight:root.scrollHeight,
     ready:{x:r.x,y:r.y,width:r.width,height:r.height},font:getComputedStyle(active).fontFamily,clips,hasHan:/[\u4e00-\u9fff]/.test(active.innerText),visible:document.visibilityState}
 })
 const png=await page.screenshot({type:'png',scale:'device',fullPage:false})
 return {caseId:sc.caseId,fixture:sc.fixture,at:new Date().toISOString(),obs,metrics:await metrics(page),
  width:png.readUInt32BE(16),height:png.readUInt32BE(20),sha:hash(png),image:png.toString('base64')}
}
let step='start'
async function capture(dir,pct){
 assert.equal(process.platform,'win32')
 const marker='ScaleAudit'+pct
 const inputFile=fs.readFileSync(path.join(dir,'source.gz'))
 const input=JSON.parse(z.gunzipSync(inputFile))
 const desktop=JSON.parse(fs.readFileSync(path.join(dir,'display-'+pct+'.json'),'utf8'))
 assert.equal(desktop.percent,pct)
 step='launch'
 const browser=await chromium.launch({channel:'chrome',headless:false,
  args:['--lang=zh-CN','--no-first-run','--disable-default-apps','--disable-background-networking','--disable-sync','--disable-extensions','--no-proxy-server','--host-resolver-rules=MAP * ~NOTFOUND']})
 try{
  const ctx=await browser.newContext({viewport:null,offline:true,colorScheme:'light',locale:'zh-CN',timezoneId:'Asia/Shanghai',serviceWorkers:'block',reducedMotion:'reduce'})
  const blocked=await isolate(ctx,input)
  const page=await ctx.newPage()
  page.setDefaultTimeout(15000)
  await page.setContent('<title>'+marker+'</title>')
  await page.bringToFront();await wait(450)
  step='native window DPI'
  const dpi=Number(cp.execFileSync('pwsh',['-NoProfile','-File',path.join(__dirname,'window.ps1'),'-Marker',marker],{encoding:'utf8'}).trim())
  console.log('AUDIT native window DPI',dpi)
  assert.equal(dpi,pct*0.96)
  step='viewport'
  const display=await layout(page,pct)
  const rows=[]
  for(const sc of input.scenes){
   step='scene '+(rows.length+1)
   await page.goto('about:blank')
   const row=await observe(page,sc)
   rows.push(row)
   console.log('AUDIT scene',rows.length,row.width,row.height,row.obs.scrollWidth-row.obs.clientWidth,row.obs.clips.length)
   assert.equal(row.metrics.dpr,display.dpr)
   assert.equal(row.metrics.zoom,1)
   assert.equal(row.metrics.w,display.w);assert.equal(row.metrics.h,display.h)
   assert.ok(Math.abs(row.width-1280)<3&&Math.abs(row.height-800)<3)
  }
  step='seal'
  const report={revision:input.revision,build:input.trial,run:input.run,job:process.env.GITHUB_RUN_ID,workflow:process.env.GITHUB_SHA,hash:hash(inputFile),
    win:require('os').release(),browser:browser.version(),desktop,dpi,display,blocked,rows}
  const out=seal(z.gzipSync(Buffer.from(JSON.stringify(report))),Buffer.from(process.env.RETURN_KEY,'base64'))
  fs.writeFileSync(path.join(dir,'evidence-'+pct+'.bin'),out,{flag:'wx'})
  console.log('AUDIT result',pct,rows.length,hash(out))
 }finally{await browser.close()}
}
if(require.main===module)capture(process.argv[2],Number(process.argv[3])).catch(e=>{console.error('AUDIT error',step,e.name,Number.isInteger(e.status)?e.status:'');process.exitCode=1})
module.exports={observe,isolate}
