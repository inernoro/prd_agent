import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import {resolveFixture,isEventStream} from './fixtures/mobile-layout-fixtures.mjs';

/** Stateful deterministic runtime/key task fixtures. No request reaches a real service. */
export async function verifyRuntimeAndKeys(browser,base,out,{baseline=false,expectLostPolicy=false,unknownVisualOnly=false,defaultVisualOnly=false}={}){
 await fs.mkdir(out,{recursive:true});const context=await browser.newContext({viewport:{width:1440,height:940}});
 let scheduler={config:{enabled:true,maxHotBranches:25,idleTTLSeconds:900,tickIntervalSeconds:60,pinnedBranches:[]},enabled:true,occupancy:[{slug:'fixture-r',state:'resident',reason:'fixture-ready'},{slug:'fixture-s',state:'reserved'},{slug:'fixture-u',state:'unknown'},{slug:'fixture-f',state:'future'},{slug:'fixture-x',state:'nonresident'}],protections:[{slug:'fixture-r',source:'user',active:true}],hot:Array.from({length:21},(_,i)=>({slug:`hot-${i}`})),cold:Array.from({length:79},(_,i)=>({slug:`cold-${i}`}))};
 let janitor={config:{enabled:true,worktreeTTLDays:7,diskWarnPercent:80,sweepIntervalSeconds:3600},enabled:true,dryRun:{wouldRemove:['fixture-expired'],wouldSkip:['main','pinned-1','pinned-2','pinned-3','pinned-4']},disk:{totalBytes:1000,freeBytes:300,usedPercent:70}};
 let schedulerReadOverride=null;
 let failJanitor=400,failScheduler=0,schedulerGate,releaseScheduler,signGate,releaseSign,failSign=false,failDelete=false,failRead=false,staleKeys=null;
 const keys=Array.from({length:51},(_,i)=>({id:`fixture-key-${String(i).padStart(2,'0')}`,label:i===0?'部署机器人':i===1?'部署机器人':`合成长期凭据 ${i} ${'long-name-'.repeat(3)}`,scope:'global',access:i===0?{canCreateProjects:true,projects:[]}:i===1?{canCreateProjects:false,projects:['fixture-project-1']}:{canCreateProjects:false,projects:'all'},createdAt:'2026-11-15T00:00:00Z',createdBy:'fixture-owner',...(i>=17?{revokedAt:'2026-11-15T01:00:00Z'}:{})}));
 function catalog(key){
  const ids=key.access.projects;
  const scope=ids==='all'?'all':ids.length?'project':'create';
  const projects=scope==='project'?ids.map(id=>({id,name:'合成项目 '+id.split('-').at(-1)})):[];
  return {...key, kind:'global', source:{type:'user',via:'console',actor:'fixture-owner'}, expiry:'never',
   access:{scope,projects,grants:scope==='create'?{}:{projectAccess:'rw'},canCreateProjects:key.access.canCreateProjects},
   status:key.revokedAt?{code:'revoked',usable:false}:{code:'active',usable:true}};
 }
 const results=[],writes=[],errors=[];
 await context.route('**/api/**',async route=>{const request=route.request(),p=new URL(request.url()).pathname.replace(/^\/_cds/,''),method=request.method();
  if(isEventStream(p)||p==='/api/activity-stream')return route.fulfill({contentType:'text/event-stream',body:': deterministic fixture\n\n'});
  if(p==='/api/client-events')return route.fulfill({json:{ok:true}});
  if(method!=='GET')writes.push({method,path:p,body:request.postDataJSON()});
  if(p==='/api/auth/status')return route.fulfill({json:{enabled:true,authenticated:true,mode:'basic',user:{id:'fixture-owner',username:'fixture-owner',isSystemOwner:true}}});
  if(p==='/api/projects')return route.fulfill({json:{projects:Array.from({length:16},(_,i)=>({id:`fixture-project-${i}`,name:`合成项目 ${i}`,slug:`fixture-${i}`}))}});
  if(p==='/api/scheduler/state')return route.fulfill({json:schedulerReadOverride??scheduler});
  if(p==='/api/janitor/state')return route.fulfill({json:janitor});
  if(p==='/api/scheduler/config'){if(schedulerGate)await schedulerGate;const input=request.postDataJSON();if(failScheduler){scheduler={...scheduler,enabled:input.enabled,config:{...scheduler.config,...input}};return route.fulfill({status:failScheduler,json:{error:'合成响应结果未知'}});}scheduler={...scheduler,enabled:input.enabled,config:{...scheduler.config,...input}};return route.fulfill({json:scheduler});}
  if(p==='/api/janitor/config'){if(failJanitor)return route.fulfill({status:failJanitor,json:{error:'合成删除规则被拒绝'}});const input=request.postDataJSON();janitor={...janitor,enabled:input.enabled,config:{...janitor.config,...input}};return route.fulfill({json:janitor});}
  if(p==='/api/global-agent-keys/catalog'&&method==='GET')return route.fulfill(failRead?{status:500,json:{error:'合成列表读取失败'}}:{json:{canIssueRestrictedPermissions:true,keys:(staleKeys??keys).map(catalog)}});
  if(p==='/api/global-agent-keys'&&method==='GET')return route.fulfill(failRead?{status:500,json:{error:'合成列表读取失败'}}:{json:{keys:staleKeys??keys}});
  if(p==='/api/global-agent-keys'&&method==='POST'){if(signGate)await signGate;const input=request.postDataJSON();if(failSign)staleKeys=structuredClone(keys);const item={id:`fixture-created-${keys.length}`,label:input.label,scope:'global',access:input.access,createdAt:'2026-11-15T02:00:00Z',createdBy:'fixture-owner'};keys.unshift(item);if(failSign)return route.fulfill({status:500,json:{error:'合成签发回包丢失'}});return route.fulfill({status:201,json:{keyId:item.id,plaintext:'cdsg_SYNTHETIC_ONLY_NOT_A_VALID_SECRET_'.repeat(4),preview:'cdsg_SYNTHETIC…',access:item.access}});}
  if(p.startsWith('/api/global-agent-keys/')&&method==='DELETE'){const id=decodeURIComponent(p.split('/').at(-1)),key=keys.find(key=>key.id===id);assert(key);if(failDelete)staleKeys=structuredClone(keys);key.revokedAt='2026-11-15T03:00:00Z';return route.fulfill(failDelete?{status:500,json:{error:'合成吊销回包丢失'}}:{json:{ok:true}});}
  if(method!=='GET')throw Error(`Unexpected synthetic mutation ${method} ${p}`);
  return route.fulfill({json:resolveFixture(p)??{}});
 });
 const page=await context.newPage();page.on('pageerror',error=>errors.push(error.message));
 const open=async tab=>{await page.goto(`${base}/cds-settings#${tab}`);await page.locator('[role="tabpanel"][data-state="active"]').waitFor();};
 const point=async locator=>locator.evaluate(element=>{const r=element.getBoundingClientRect();return{top:r.top,height:r.height};});
 const assertUnknownCannotSubmit=async()=>{
  const action=page.getByRole('button',{name:'签发',exact:true});
  await action.waitFor({state:'hidden'});
  assert(await page.getByRole('alert').filter({hasText:'签发结果未确认'}).isVisible());
  assert(await page.getByRole('button',{name:'签发待核对',exact:true}).isDisabled());
 };
 try{
  if(defaultVisualOnly){for(const theme of ['light','dark'])for(const tab of ['scheduler','access-keys']){await page.setViewportSize({width:390,height:940});await open(tab);if(tab==='scheduler')await page.getByRole('spinbutton',{name:'常规空闲门槛（分钟）'}).waitFor();else await page.locator('[data-agent-key-id]').first().waitFor();await page.evaluate(theme=>{document.documentElement.dataset.theme=theme;document.documentElement.dataset.themeMode=theme;document.documentElement.classList.toggle('dark',theme==='dark');localStorage.setItem('cds_theme',theme)},theme);const paint=await page.evaluate(()=>getComputedStyle(document.body).backgroundColor);const rgb=paint.match(/[\d.]+/g)?.map(Number);assert(rgb&&((theme==='dark'&&rgb.slice(0,3).every(x=>x<70))||(theme==='light'&&rgb.slice(0,3).every(x=>x>180))));if(tab==='access-keys'){const action=await page.getByRole('button',{name:'签发新 Key',exact:true}).boundingBox();assert(action.height>=44);}await page.screenshot({path:path.join(out,`${tab}-${theme}-390.png`)});results.push({case:'default-read-only-actual-theme',tab,theme,paint,pass:true});}assert.deepEqual(writes,[]);await fs.writeFile(path.join(out,'results.json'),JSON.stringify({results,writes,errors},null,2));return results;}
  await open('scheduler');await page.getByText(/70%/).first().waitFor();await page.screenshot({path:path.join(out,'scheduler-default.png')});
  if(baseline){await page.locator('input[type=number]').first().fill('20');await page.getByRole('button',{name:'保存',exact:true}).click();await page.getByText(/保存失败/).waitFor();results.push({case:'partial-write-not-reported-as-total-failure',pass:false,writes:writes.filter(item=>item.path.includes('/config'))});}
  else{
   await page.getByText('已占用 1 · 预约中 1 · 待核实 2 · 未占用 1',{exact:true}).waitFor();
   const expand=page.getByText('热池占用与保护明细',{exact:true});
   assert.equal(await page.getByText(/fixture-ready/).count(),0);
   await expand.click();
   await page.getByText(/fixture-ready/).waitFor();
   await page.getByText(/手动固定.*保护中/).waitFor();
   await expand.click();
   await page.getByText(/fixture-ready/).waitFor({state:'detached'});
   const cooling=page.locator('section').filter({has:page.getByRole('heading',{name:'自动冷却',exact:true})}),removal=page.locator('section').filter({has:page.getByRole('heading',{name:'过期删除',exact:true})});
   await page.getByRole('spinbutton',{name:'常规空闲门槛（分钟）'}).fill('20');await page.getByRole('spinbutton',{name:'工作区保留天数'}).fill('6');
   schedulerGate=new Promise(resolve=>releaseScheduler=resolve);await page.getByRole('button',{name:'保存冷却规则',exact:true}).click();assert(await page.getByRole('spinbutton',{name:'常规空闲门槛（分钟）'}).isDisabled());assert.equal(writes.length,1);assert.equal(writes[0].path,'/api/scheduler/config');releaseScheduler();schedulerGate=null;
   await cooling.getByText('已确认值 20 分钟，允许 1–1440 分钟。',{exact:true}).waitFor();assert.equal(await page.getByRole('spinbutton',{name:'工作区保留天数'}).inputValue(),'6');
   await page.getByRole('button',{name:'保存过期删除规则',exact:true}).click();await page.getByRole('button',{name:'保存删除规则',exact:true}).click();await removal.getByText(/保存被拒绝/).waitFor();assert.equal(writes.length,2);assert(await cooling.getByText('已确认值 20 分钟，允许 1–1440 分钟。',{exact:true}).isVisible());results.push({case:'independent-save-success-and-known-rejection-preserve-both-drafts',pass:true});
   // Reproduce a value originally set in seconds, then a whole-minute edit
   // whose response is lost. Only a matching second read resolves it.
   if(!expectLostPolicy){
    scheduler.config.idleTTLSeconds=61;
    await page.getByRole('button',{name:'重新读取冷却规则',exact:true}).click();
    await cooling.getByText(/当前 61 秒/).waitFor();
   }
   schedulerReadOverride=structuredClone(scheduler);failScheduler=500;await page.getByRole('spinbutton',{name:'常规空闲门槛（分钟）'}).fill('25');schedulerGate=new Promise(resolve=>releaseScheduler=resolve);const delayedResponse=page.waitForResponse(response=>response.request().method()==='PUT'&&new URL(response.url()).pathname==='/api/scheduler/config');await page.getByRole('button',{name:'保存冷却规则',exact:true}).click();await open('access-keys');await page.evaluate(()=>{const originalNow=Date.now;Date.now=()=>originalNow()+31*60*1000;});releaseScheduler();schedulerGate=null;await delayedResponse;await open('scheduler');await page.getByRole('spinbutton',{name:'常规空闲门槛（分钟）'}).waitFor();if(expectLostPolicy){const kept=await cooling.getByRole('alert').filter({hasText:'保存结果未确认'}).count()>0;const result={case:'policy-unmounted-31min-late-unknown-is-not-lost',pass:kept,actualDraft:await page.getByRole('spinbutton',{name:'常规空闲门槛（分钟）'}).inputValue()};assert.equal(result.pass,false);await fs.writeFile(path.join(out,'policy-baseline-results.json'),JSON.stringify({provenance:'deterministic-fixture-current-policy-before-session-retention',results:[result],writes,errors},null,2));return [result];}await cooling.getByText(/保存结果未确认，请重新读取/).waitFor();results.push({case:'policy-unmounted-31min-late-unknown-retains-original-request-and-other-draft',pass:true});assert(await page.getByRole('button',{name:'保存冷却规则',exact:true}).isDisabled());assert(!(await page.getByRole('button',{name:'保存过期删除规则',exact:true}).isDisabled()));
   await open('access-keys');await open('scheduler');await cooling.getByRole('alert').filter({hasText:'保存结果未确认'}).waitFor();assert.equal(await page.getByRole('spinbutton',{name:'工作区保留天数'}).inputValue(),'6');results.push({case:'policy-unknown-and-other-draft-survive-real-tab-roundtrip',pass:true});
   await page.getByRole('button',{name:'重新读取冷却规则',exact:true}).click();await cooling.getByText(/保存结果未确认，请重新读取/).waitFor();assert(await page.getByRole('button',{name:'保存冷却规则',exact:true}).isDisabled());schedulerReadOverride=null;await page.getByRole('button',{name:'重新读取冷却规则',exact:true}).click();await cooling.getByText('已确认值 25 分钟，允许 1–1440 分钟。',{exact:true}).waitFor();assert.equal(await page.getByRole('spinbutton',{name:'工作区保留天数'}).inputValue(),'6');results.push({case:'unknown-policy-isolated-readback-no-repeat-other-draft-intact',pass:true});
   if(!expectLostPolicy){
    assert.equal(writes.filter(x=>x.path==='/api/scheduler/config').length,2);
    assert.equal(writes.filter(x=>x.path==='/api/scheduler/config').at(-1).body.idleTTLSeconds,1500);
    assert.equal(await cooling.getByRole('alert').count(),0);
    assert.equal(await cooling.getByText(/草稿未保存|保存结果未确认/).count(),0);
    results.push({case:'whole-minute-edit-from-seconds-confirmed-by-actual-submission',pass:true});
   }
   await page.getByRole('spinbutton',{name:'工作区保留天数'}).fill('');await page.getByRole('button',{name:'保存过期删除规则',exact:true}).click();await removal.getByText(/过期删除天数必须/).waitFor();assert.equal(await page.getByRole('dialog').count(),0);results.push({case:'invalid-retention-does-not-open-destructive-confirmation-or-write',pass:true});
  }
  await open('access-keys');if(baseline)await page.getByText('fixture-key-00',{exact:false}).first().waitFor();
  else await page.locator('[data-agent-key-id="fixture-key-00"]').waitFor();
  const falseAdmin=await page.getByText('安全警告:全局 Key 等同管理员权限',{exact:true}).count()>0;results.push({case:'scope-does-not-equate-prefix-with-admin',pass:!falseAdmin});if(!baseline)assert(!falseAdmin);
  const first=baseline?page.getByText('部署机器人',{exact:true}).first():page.locator('[data-agent-key-id="fixture-key-00"]');results.push({case:'first-existing-key',position:await point(first)});await page.screenshot({path:path.join(out,'keys-default.png')});
  if(!baseline){
   assert.equal(await page.getByRole('textbox', { name: '名称（可不填）', exact: true }).count(), 0);
   await page.getByRole('textbox', { name: '搜索 Key', exact: true }).fill('fixture-key-01');
   const target = page.locator('[data-agent-key-id="fixture-key-01"]');
   await target.waitFor();
   assert.equal(await page.locator('[data-agent-key-id]').count(), 1);
   await target.getByText('合成项目 1', { exact: true }).waitFor();
   assert.equal(await target.getByText(/全部项目|可以创建新项目/).count(), 0);
   await target.getByRole('button', { name: '部署机器人', exact: true }).click();
   await target.getByText(/fixture-key-01/).waitFor();
   await page.getByRole('button', { name: /^已失效 [0-9]+$/ }).click();
   assert.equal(await page.locator('[data-agent-key-id]').count(), 0);
   await page.getByRole('textbox', { name: '搜索 Key', exact: true }).fill('fixture-key-50');
   await page.locator('[data-agent-key-id="fixture-key-50"]').waitFor();
   results.push({ case: '51-records-same-name-target-find-and-resolved-project-scope', pass: true });
   await page.getByRole('textbox', { name: '搜索 Key', exact: true }).fill('');
   await page.getByRole('button', { name: /^能用 [0-9]+$/ }).click();
   await page.getByRole('button', { name: '签发新 Key', exact: true }).click();
   await page.getByRole('combobox', { name: '能访问', exact: true }).selectOption({ label: '只能创建新项目' });
   await page.getByRole('textbox', { name: '名称（可不填）', exact: true }).fill('合成请求快照');
   signGate = new Promise(resolve => releaseSign = resolve);
   await page.getByRole('button', { name: '签发', exact: true }).click();
   assert(await page.getByRole('textbox', { name: '名称（可不填）', exact: true }).isDisabled());
   releaseSign();
   signGate = null;
   const plaintext = page.getByRole('textbox', { name: '完整 Key 明文', exact: true });
   await plaintext.waitFor();
   assert((await plaintext.inputValue()).length > 100);
   const originalPlaintext = await plaintext.inputValue();
   await open('scheduler');
   await open('access-keys');
   await plaintext.waitFor();
   assert.equal(await plaintext.inputValue(), originalPlaintext);
   assert(await page.getByRole('button', { name: '签发新 Key', exact: true }).isDisabled());
   assert.equal(await page.evaluate(() => JSON.stringify(localStorage).includes('SYNTHETIC_ONLY') || JSON.stringify(sessionStorage).includes('SYNTHETIC_ONLY')), false);
   results.push({ case: 'unsaved-key-plaintext-survives-real-tab-roundtrip-without-storage', pass: true });
   await plaintext.focus();
   assert(await plaintext.evaluate(element => element.selectionStart === 0 && element.selectionEnd === element.value.length));
   assert(await page.getByRole('button', { name: '签发新 Key', exact: true }).isDisabled());
   await context.grantPermissions(['clipboard-write']);
   await page.evaluate(() => { Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText: () => Promise.reject(Error('synthetic clipboard blocked')) } }); });
   await page.getByRole('button', { name: '复制 Key', exact: true }).click();
   await page.getByText('复制失败，请在明文框内全选复制', { exact: true }).waitFor();
   assert(await plaintext.evaluate(element => element.selectionEnd === element.value.length));
   results.push({ case: 'request-snapshot-full-plaintext-copy-failure-no-silent-overwrite', pass: true });
   await page.screenshot({ path: path.join(out, 'keys-synthetic-receipt.png') });
   await page.getByRole('button', { name: '我已保存，关闭', exact: true }).click();
   failSign = true;
   await page.getByRole('button', { name: '签发新 Key', exact: true }).click();
   await page.getByRole('combobox', { name: '能访问', exact: true }).selectOption({ label: '只能创建新项目' });
   await page.getByRole('textbox', { name: '名称（可不填）', exact: true }).fill('合成未知结果');
   await page.getByRole('button', { name: '签发', exact: true }).click();
   await page.getByRole('alert').filter({ hasText: '签发结果未确认' }).waitFor();
   await assertUnknownCannotSubmit();
   const postCount = writes.filter(item => item.method === 'POST').length;
   await open('scheduler');
   await open('access-keys');
   await page.getByRole('alert').filter({ hasText: '签发结果未确认' }).waitFor();
   await assertUnknownCannotSubmit();
   results.push({ case: 'unknown-key-issuance-survives-real-tab-roundtrip', pass: true });
   await page.setViewportSize({ width: 390, height: 940 });
   const directory = page.getByRole('combobox', { name: 'CDS 系统设置目录', exact: true });
   await directory.selectOption('scheduler');
   await page.getByRole('heading', { name: '自动冷却', exact: true }).waitFor();
   await directory.selectOption('access-keys');
   await page.getByRole('alert').filter({ hasText: '签发结果未确认' }).waitFor();
   await assertUnknownCannotSubmit();
   await page.setViewportSize({ width: 1440, height: 940 });
   results.push({ case: 'native-directory-cross-group-does-not-save-or-unlock-key-request', pass: true });
   await page.getByRole('button', { name: '重新读取列表', exact: true }).click();
   await page.getByRole('button', { name: '我已核对并处理，重新准备签发', exact: true }).waitFor();
   await assertUnknownCannotSubmit();
   assert.equal(writes.filter(item => item.method === 'POST').length, postCount);
   results.push({ case: 'successful-old-list-does-not-resolve-unknown-post-or-unlock-retry', pass: true });
   if (unknownVisualOnly) {
       await page.getByText(/^已签发 合成请求快照/).waitFor({ state: 'hidden' });
       for (const theme of ['light', 'dark']) {
           await page.setViewportSize({ width: 390, height: 940 });
           await page.evaluate(theme => { document.documentElement.dataset.theme = theme; document.documentElement.dataset.themeMode = theme; document.documentElement.classList.toggle('dark', theme === 'dark'); localStorage.setItem('cds_theme', theme); }, theme);
           await page.evaluate(() => scrollTo(0, 0));
           await page.waitForTimeout(100);
           const manual = page.getByRole('button', { name: '我已核对并处理，重新准备签发', exact: true });
           const mb = await manual.boundingBox();
           assert(mb.height >= 44, '手机未知签发人工核验操作应44px');
           await page.screenshot({ path: path.join(out, `key-unknown-old-list-${theme}-390.png`) });
           await page.screenshot({ path: path.join(out, `key-unknown-old-list-${theme}-390-full.png`), fullPage: true });
           results.push({ case: 'unknown-issuance-after-old-successful-list-visual', theme, firstKey: await point(page.locator('[data-agent-key-id]').first()), paint: await page.evaluate(() => getComputedStyle(document.body).backgroundColor) });
       }
       await fs.writeFile(path.join(out, 'results.json'), JSON.stringify({ provenance: 'deterministic-fixture', results, writes, errors }, null, 2));
       if (unknownVisualOnly !== 'continue')
           return results;
   }

   staleKeys = null;
   await page.getByRole('button', { name: '重新读取列表', exact: true }).click();
   await page.getByRole('textbox', { name: '搜索 Key', exact: true }).fill('合成未知结果');
   await page.locator('[data-agent-key-id]').getByText('合成未知结果', { exact: true }).waitFor();
   await assertUnknownCannotSubmit();
   assert.equal(writes.filter(item => item.method === 'POST').length, postCount);
   await page.getByRole('button', { name: '我已核对并处理，重新准备签发', exact: true }).click();
   assert.equal(writes.filter(item => item.method === 'POST').length, postCount);
   await page.getByText(/原请求结果仍未确认/).waitFor();
   failSign = false;
   await page.getByRole('combobox', { name: '能访问', exact: true }).selectOption({ label: '只能创建新项目' });
   await page.getByRole('textbox', { name: '名称（可不填）', exact: true }).fill('人工核对后的新意图');
   await page.getByRole('button', { name: '签发', exact: true }).click();
   await page.getByRole('textbox', { name: '完整 Key 明文', exact: true }).waitFor();
   assert.equal(writes.filter(item => item.method === 'POST').length, postCount + 1);
   await page.getByRole('button', { name: '我已保存，关闭', exact: true }).click();
   results.push({ case: 'manual-preparation-preserves-original-unknown-and-only-explicit-new-submit-posts-once', pass: true });
   failDelete = true;
   await page.getByRole('textbox', { name: '搜索 Key', exact: true }).fill('合成未知结果');
   const revoke = page.locator('[data-agent-key-id]').getByRole('button', { name: '吊销', exact: true });
   await revoke.click();
   await page.getByRole('button', { name: '确认吊销', exact: true }).click();
   await page.locator('[data-agent-key-id]').getByText(/吊销结果未确认$/).waitFor();
   await open('scheduler');
   await open('access-keys');
   await page.getByRole('textbox', { name: '搜索 Key', exact: true }).fill('合成未知结果');
   await page.locator('[data-agent-key-id]').getByText(/吊销结果未确认$/).waitFor();
   results.push({ case: 'unknown-revocation-survives-real-tab-roundtrip', pass: true });
   await page.getByRole('button', { name: '重新读取列表', exact: true }).click();
   await page.locator('[data-agent-key-id]').getByText(/吊销结果未确认$/).waitFor();
   assert(await page.locator('[data-agent-key-id]').getByRole('button', { name: '吊销', exact: true }).isDisabled());
   staleKeys = null;
   await page.getByRole('button', { name: '重新读取列表', exact: true }).click();
   await page.getByRole('button', { name: /^已失效 [0-9]+$/ }).click();
   await page.locator('[data-agent-key-id]').getByText(/已吊销$/).waitFor();
   assert.equal(await page.getByRole('alert').filter({ hasText: '吊销结果未确认' }).count(), 0);
   results.push({ case: 'lost-delete-response-not-called-still-valid-readback-confirms', pass: true });
   failSign = false;
   failDelete = false;
   await page.getByRole('textbox', { name: '搜索 Key', exact: true }).fill('');
   await page.getByRole('button', { name: /^能用 [0-9]+$/ }).click();
   await page.getByText(/^已签发 人工核对后的新意图/).waitFor({ state: 'hidden' });
   for(const theme of ['light','dark'])for(const tab of ['scheduler','access-keys']){await page.setViewportSize({width:390,height:940});await open(tab);await page.evaluate(theme=>{document.documentElement.dataset.theme=theme;document.documentElement.classList.toggle('dark',theme==='dark');localStorage.setItem('cds_theme',theme)},theme);if(tab==='scheduler')await page.getByRole('spinbutton',{name:'常规空闲门槛（分钟）'}).waitFor();else await page.locator('[data-agent-key-id]').first().waitFor();await page.waitForTimeout(150);assert.equal(await page.evaluate(()=>document.documentElement.scrollWidth>innerWidth),false);await page.screenshot({path:path.join(out,`${tab}-${theme}-390.png`)});}
  }
  assert.deepEqual(errors,[]);await fs.writeFile(path.join(out,'results.json'),JSON.stringify({provenance:'deterministic-fixture',baseline,results,writes,errors},null,2));return results;
 }catch(error){await page.screenshot({path:path.join(out,'failure.png')});await fs.writeFile(path.join(out,'failure.txt'),`${error.stack}\n${errors.join('\n')}\n${await page.locator('body').innerText()}`);throw error;}finally{releaseScheduler?.();releaseSign?.();await context.close();}
}
