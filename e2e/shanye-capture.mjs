import assert from 'node:assert/strict';
import { readFileSync, unlinkSync, mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { chromium, webkit, devices } from '@playwright/test';
import { shot, box, clearBoxes, writeManifest } from '../.claude/skills/create-visual-test-to-kb/scripts/harness.mjs';
const { ICONS_TARGET:target, ICONS_COMMIT:commit, RUNNER_TEMP:tmp } = process.env;
const origin = { production:'https://map.ebcone.net', main:'https://main-prd-agent.miduo.org', preview:'https://map-shanye-home-hidpi-codex-prd-agent.miduo.org' }[target];
const prod = target === 'production';
assert.ok(origin && tmp && /^[\da-f]{40}$/.test(commit));
const out = join(tmp, 'icons');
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
    assert.equal(entry,process.env.ICONS_ENTRY);
    assert.equal(html.headers()['x-cds-branch'], target==='main'?'prd-agent-main':'prd-agent-codex-map-shanye-home-hidpi');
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
async function ready(page,section) {
  await section.waitFor();
  await page.evaluate(()=>document.fonts.ready);
  await section.locator('.mh-icon img').evaluateAll(imgs=>Promise.all(imgs.map(img=>img.decode())));
  await section.scrollIntoViewIfNeeded();
  await page.waitForTimeout(650);
}
async function photo(page,section,name,theme,stage='result') {
  await ready(page,section);
  await section.screenshot({path:join(out,name+'.png'),scale:'device'});
  if (target==='preview' && name.startsWith('webkit-390')) {
    const title = stage==='entry'?'手机首页常用应用':stage==='operation'?'编辑常用应用':'常用应用保存后重新进入';
    await box(page,section.locator('.mh-grid'),'四列应用图标');
    await shot(page,out,'mobile-'+name,title+'，'+(theme==='light'?'浅色':'深色')+'模式。核对四列图标、标题与触控范围。',{expectText:'常用应用',theme, environment:target,commit,mobilePathId:'home',mobileStage:stage,breadcrumb:'MAP / 手机首页 / 常用应用',module:'手机首页',allowBlockingOverlay:stage==='operation'});
    await clearBoxes(page);
  }
}
async function measure(page,section,id) {
  const report = await section.evaluate(el=>{
    const icons=Array.from(el.querySelectorAll('.mh-app')).map(b=>{
      const img=b.querySelector('.mh-icon img'), icon=b.querySelector('.mh-icon');
      const r=(img||icon.firstElementChild).getBoundingClientRect(), hit=b.getBoundingClientRect();
      const style=getComputedStyle(img||icon.firstElementChild);
      const url=img?.currentSrc||'inline';
      const svg=url.startsWith('data:image/svg+xml,')?decodeURIComponent(url.slice(url.indexOf(',')+1)):url.startsWith('data:image/svg+xml;base64,')?atob(url.split(',')[1]):'';
      return { key:b.dataset.mobileEntry, area:[hit.width,hit.height], x:r.left,y:r.top,width:r.width,height:r.height,container:icon.getBoundingClientRect().width,
        source:url.startsWith('data:')?url.split(',')[0]:url.split('/').at(-1).split('?')[0],filter:style.filter,transform:style.transform,natural:img?.naturalWidth,
        shadow:(svg.match(/filter=["']url/g)||[]).length,viewBox:svg.match(/viewBox=["']([^"']+)["']/)?.[1] };
    });
    return {width:innerWidth,height:innerHeight,dpr:devicePixelRatio,scale:visualViewport.scale,overflow:document.documentElement.scrollWidth-innerWidth,icons};
  });
  results.measurements.push({id,...report});
  const {icons, ...screen}=report;
  console.log(id,screen,icons[0]);
  assert.ok(icons.length>=4 && icons.length<=8);
  assert.equal(report.scale,1); assert.ok(report.overflow<=1);
  assert.equal(new Set(icons.slice(0,4).map(i=>i.y)).size,1);
  assert.ok(icons.every(i=>i.width>38 && i.width===i.height && i.area.every(n=>n>=44)));
  mark(id+' '+icons.map(i=>i.key).join(','));
  return icons.map(i=>i.key);
}
async function check(page,engine) {
  const section=page.locator('.mobile-home .mh-section').filter({hasText:'常用应用'}).first();
  const themeSwitch=page.getByRole('switch',{name:'夜间模式'}).first();
  for(const [width,height] of [[390,844],[360,740],[375,667]]) {
    await page.setViewportSize({width,height});
    for(const theme of ['light','dark']){
      if(await page.evaluate(()=>document.documentElement.dataset.theme||'dark')!==theme) {
        await themeSwitch.tap();
        await page.waitForFunction(theme=>(document.documentElement.dataset.theme||'dark')===theme,theme);
        await page.waitForTimeout(650);
      }
      await page.locator('.mobile-home').evaluate(el=>el.scrollTop=0);
      const id=engine+'-'+width+'-'+theme;
      await photo(page,section,id,theme,'entry');
      const keys=await measure(page,section,id);
      if(target==='preview' && commit==='77c93043082b37beecd5d04bf8ccd8ce9ea8ae0e' && width===390 && engine==='webkit' && theme==='light') {
        // 单独标记的诊断对照，只改变这个测试浏览器内的拷贝，刷新后再走真实验收。
        for(const mode of ['integer','intrinsic','vector','shadow','shadow-only']) {
          await section.locator('.mh-icon img').evaluateAll((nodes,mode)=>{
            for(const img of nodes) {
              img.dataset.original ||= img.src;
              const raw=img.dataset.original;
              let svg=raw.startsWith('data:image/svg+xml,')?decodeURIComponent(raw.slice(raw.indexOf(',')+1)):atob(raw.split(',')[1]);
              img.style.cssText='inset:-2px;width:calc(100% + 4px);height:calc(100% + 4px)';
              if(mode==='intrinsic') svg=svg.replace('<svg ','<svg width="288" height="288" ');
              if(mode==='vector'||mode==='shadow') svg=svg.replace(/ filter=["']url\(#(sh|soft)\)["']/g,'');
              if(mode==='shadow') img.style.filter='drop-shadow(0 1.45px 1.28px rgba(64,38,17,.25))';
              if(mode==='shadow-only') {
                svg=svg.replace(/<filter[\s\S]*?<\/filter>/g,'').replace(/ filter=["']url\(#(sh|soft)\)["']/g,'');
                svg=svg.replace('</defs>', '<filter id="under" x="-50%" y="-50%" width="200%" height="200%"><feGaussianBlur in="SourceAlpha" stdDeviation="2.2"/><feOffset dy="2.5" result="s"/><feFlood flood-color="#402611" flood-opacity=".25"/><feComposite in2="s" operator="in"/></filter></defs><use href="#illustration" filter="url(#under)"/><g id="illustration">').replace('</svg>','</g></svg>');
              }
              img.src='data:image/svg+xml,'+encodeURIComponent(svg);
            }
          },mode);
          await ready(page,section);
          await section.screenshot({path:join(out,'diagnostic-'+mode+'.png'),scale:'device'});
        }
        await page.reload({waitUntil:'domcontentloaded'});
        await section.waitFor();
      }
      if(prod||width!==390||theme!=='dark') continue;
      const edit=section.getByRole('button',{name:/编辑/});
      const sheet=page.getByRole('dialog',{name:'编辑常用应用'});
      await edit.tap();
      await photo(page,sheet,id+'-options',theme,'operation');
      const chosen=sheet.locator('[aria-pressed=true]');
      const count=await chosen.count();
      assert.equal(count,keys.length);
      const selected=chosen.last(), change=await selected.getAttribute('data-mobile-entry');
      await selected.tap(); assert.equal(await chosen.count(),count-1);
      await sheet.locator('.mh-primary').tap(); await sheet.waitFor({state:'hidden'});
      await page.reload({waitUntil:'domcontentloaded'});
      await section.waitFor();
      const updated=await section.locator('.mh-app').evaluateAll(btns=>btns.map(b=>b.dataset.mobileEntry));
      assert.deepEqual(updated,keys.filter(k=>k!==change));
      await photo(page,section,id+'-saved',theme);
      await edit.tap(); await sheet.locator('[data-mobile-entry="'+change+'"]').tap();
      await sheet.locator('.mh-primary').tap(); await sheet.waitFor({state:'hidden'});
      assert.equal(await section.locator('.mh-app').count(),count);
      mark(engine+' edit, persist, restore '+count);
      const docs=section.locator('[data-mobile-entry="document-store"]');
      await docs.tap();
      await page.waitForURL(url=>url.pathname==='/document-store');
      await page.getByRole('navigation',{name:'主导航'}).getByRole('button',{name:/首页/}).first().tap();
      await section.waitFor(); mark(engine+' knowledge and back');
    }
  }
}
for(const [engine,client,device] of [['webkit',webkit,'iPhone 13'],['chromium',chromium,'Pixel 5']]){
  const browser=await client.launch();
  const ctx=await browser.newContext({...devices[device],viewport:{width:390,height:844},deviceScaleFactor:3,isMobile:true,hasTouch:true});
  const page=await ctx.newPage();
  try { await login(page,engine); await check(page,engine); }
  catch(e){
    const info=String(e.message).split('\n')[0].replace(/https?:\/\/[^ ]+/g,'[origin]').slice(0,160);
    console.error(engine,'home state',await page.locator('.mobile-home').count(),await page.locator('.mh-grid').count(),await page.locator('.daylight-switch').count());
    console.error(engine,info,e.stack?.split('\n').find(s=>s.includes('shanye-capture.mjs'))?.trim());
    process.exitCode=1;
  } finally {
    await browser.close();
    writeFileSync(join(out,'metrics.json'),JSON.stringify(results,null,2));
  }
}
if (target==='preview') writeManifest(out,{target:'手机首页图标清晰度',commit});
