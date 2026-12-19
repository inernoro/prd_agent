import {test} from 'node:test';
import assert from 'node:assert/strict';
import {createHash, randomUUID} from 'node:crypto';
import {createClient} from './client.mjs';

const projectId = 'p+1';
const origin = 'http://127.0.0.1:3000';
const localBrowser = {enabled:true,origin,projectId};
const auth = {CDS_HOST:origin, CDS_PROJECT_ID:projectId, CDS_PROJECT_KEY:randomUUID()};
const prototype = Buffer.from(randomUUID());
const prototypeSha256 = createHash('sha256').update(prototype).digest('hex');
const target = {designId:'DSN-1',version:2};

function detail(overrides={},frozen=1){
  const version = {
    version:target.version,prototypeId:'asset',prototypeSha256,
    sourceVerification:'git',sourceCommit:'a'.repeat(40),sourcePath:'design/x',
    acceptance:[{id:'A-01',rule:'t'}],
    handoff:{status:'passed',cases:[{ruleIds:['A-01'],status:'passed'}]},
    ...overrides,
  };
  return {projectId,designs:[{id:target.designId,frozen,versions:[version]}]};
}

function serve(t,respond){
  const writes=[];
  t.mock.method(globalThis,'fetch',async(url,options)=>{
    assert.equal(options.redirect,'error');
    assert.ok(options.headers['X-AI-Access-Key']===auth.CDS_PROJECT_KEY);
    const api=origin+'/api/projects/p%2B1/design';
    assert.ok(url.startsWith(api));
    const suffix=url.slice(api.length);
    if(options.method==='POST')writes.push(suffix);
    return respond(suffix,options);
  });
  return writes;
}

test('只有明确同意后才共享画板、定稿',async t=>{
  const calls=t.mock.method(globalThis,'fetch',()=>assert.fail('不应访问 CDS'));
  const run=createClient(auth);
  await assert.rejects(run('select',{shareConsent:false}),/同意/);
  await assert.rejects(run('design',{shareConsent:'true'}),/同意/);
  await assert.rejects(run('freeze',{...target,confirmed:false}),/确认/);
  assert.equal(calls.mock.callCount(),0);
});

test('读取转需求时的指定快照，拒绝串用其他修订',async t=>{
  const boardId='BRD-1', designKey='a/b';
  serve(t,path=>{
    if(path==='/boards/'+boardId)return Response.json({board:{projectId,id:boardId,promotedDesignKey:designKey}});
    if(path==='?view=summary')return Response.json({projectId,designs:[],requirements:[{designKey,requirements:'--handoff 4'}]});
    assert.equal(path,'/boards/'+boardId+'/export?handoff=4');
    return Response.json({content:JSON.stringify({boardId,designKey,revision:5})});
  });
  await assert.rejects(createClient(auth)('read',{boardId}),/交接快照/);
});

test('默认只走正式交接接口，服务不可用时不自动切换检查来源',async t=>{
  const writes=serve(t,(path,request)=>request.method==='POST'
    ? Response.json({message:auth.CDS_PROJECT_KEY},{status:503})
    : Response.json(detail({handoff:{status:'unavailable'}})));
  await assert.rejects(createClient(auth)('check',target),error=>
    error.message.includes('HTTP 503')&&!error.message.includes(auth.CDS_PROJECT_KEY));
  assert.deepEqual(writes,['/handoff/check']);
});

test('本机浏览器只接受开发环境同一项目和回环端口',t=>{
  const previous=process.env.NODE_ENV;
  t.after(()=>{if(previous===undefined)delete process.env.NODE_ENV;else process.env.NODE_ENV=previous;});
  process.env.NODE_ENV='development';
  assert.throws(()=>createClient({...auth,localBrowser:true}),/本机浏览器/);
  assert.throws(()=>createClient({...auth,localBrowser:{...localBrowser,projectId:'other'}}),/本机浏览器/);
  assert.throws(()=>createClient({...auth,localBrowser:{...localBrowser,origin:origin+'1'}}),/本机浏览器/);
  const remote='https://cds.example.invalid';
  assert.throws(()=>createClient({...auth,CDS_HOST:remote,localBrowser:{...localBrowser,origin:remote}}),/本机浏览器/);
  process.env.NODE_ENV='production';
  assert.throws(()=>createClient({...auth,localBrowser}),/本机浏览器/);
});

test('本机检查须核实 Git 来源与原型摘要，再以 CDS 回读为准',async t=>{
  const previous=process.env.NODE_ENV;
  t.after(()=>{if(previous===undefined)delete process.env.NODE_ENV;else process.env.NODE_ENV=previous;});
  process.env.NODE_ENV='development';
  let sourceVerification='declared', badBytes=true, checked=false;
  const writes=serve(t,path=>{
    if(path==='/local-browser-check'){checked=true;return Response.json({});}
    if(path==='/artifacts/asset')return new Response(badBytes?'other':prototype);
    return Response.json(detail({sourceVerification,...(!checked?{handoff:{status:'unavailable'}}:{})}));
  });
  const run=createClient({...auth,localBrowser});
  await assert.rejects(run('check',target),/Git/);
  sourceVerification='git';
  await assert.rejects(run('check',target),/摘要/);
  assert.equal(writes.length,0);
  badBytes=false;
  const receipt=await run('check',target);
  assert.equal(receipt.handoffStatus,'passed');
  assert.equal(receipt.checks[0].status,'passed');
  assert.equal(receipt.isFrozen,false);
  assert.deepEqual(writes,['/local-browser-check']);
});

test('确认定稿要求逐项通过，旧基线匹配，回读新基线与原型相同',async t=>{
  let frozen=1, passed=false;
  const writes=serve(t,(path,request)=>{
    if(path==='/artifacts/asset')return new Response(prototype);
    if(path==='/commands'){
      const body=JSON.parse(request.body);
      assert.equal(body.type,'design.freeze');
      assert.equal(body.expectedBaseline,frozen);
      frozen=body.version;
      return Response.json({});
    }
    return Response.json(detail(passed?{}:{handoff:{status:'passed',cases:[]}},frozen));
  });
  const run=createClient(auth);
  const input={...target,confirmed:true,prototypeSha256};
  await assert.rejects(run('freeze',{...input,expectedBaseline:1}),/交接结果/);
  passed=true;
  await assert.rejects(run('freeze',input),/基线/);
  assert.equal(writes.length,0);
  const signed=await run('freeze',{...input,expectedBaseline:1});
  assert.equal(signed.frozen,target.version);
  assert.equal(signed.isFrozen,true);
  assert.deepEqual(writes,['/commands']);
});
