import path from 'node:path';
import {readFile,lstat} from 'node:fs/promises';
import {createHash,randomUUID} from 'node:crypto';
import {setTimeout as sleep} from 'node:timers/promises';
async function readFrame(file){
  const stat=await lstat(file);
  if(!stat.isFile()||stat.size>512*1024||!(/\.html?$/i.test(file)))throw Error('请提供不超过 512 KiB 的独立 HTML 画框');
  return new TextDecoder('utf-8',{fatal:true,ignoreBOM:true}).decode(await readFile(file));
}

const digest=data=>createHash('sha256').update(data).digest('hex');
const id=(...data)=>'job-'+digest(JSON.stringify(data)).slice(0,40);
const seg=s=>encodeURIComponent(s);
const required=(v,n)=>{if(typeof v!=='string'||!v.trim())throw Error(n+' 必填');return v.trim()};

function safe(input){
  if(typeof input!=='string'||!/^[a-zA-Z0-9_.-]+$/.test(input)||input==='.'||input==='..')throw Error('标识符格式无效');
  return input;
}

function sameChecks(version,expected){
  if(version.acceptance.length!==expected.length)return false;
  return expected.every((item,i)=>{
    const rule=version.acceptance[i];
    const text=item.expected.includes('检查：')?item.expected:'检查：'+item.expected;
    const plans=version.handoffPlan?.cases?.filter(c=>c.ruleIds.includes(rule.id))||[];
    if(rule.rule!==item.rule||rule.expected!==text||plans.length!==1||plans[0].steps.length!==item.steps.length)return false;
    return item.steps.every((step,index)=>{
      const actual=plans[0].steps[index];
      return Object.entries(step).every(([key,value])=>actual[key]===value);
    });
  });
}

// Explicit per-project credentials, no implicit discovery of global accounts.
export function createClient({CDS_HOST,CDS_PROJECT_ID,CDS_PROJECT_KEY,sourceRepo,checkout,onSourceCommit,localBrowser}){
  const projectId=required(CDS_PROJECT_ID,'CDS 项目标识');
  if(!/^[\w.:@/+\-]{1,160}$/.test(projectId)||projectId==='.'||projectId==='..')throw Error('CDS 项目标识格式无效');
  const host=new URL(CDS_HOST);
  if(host.username||host.password||host.search||host.hash||
    (host.protocol!=='https:'&&!(host.protocol==='http:'&&['127.0.0.1','localhost','[::1]'].includes(host.hostname))))throw Error('CDS 需使用 HTTPS 或回环地址');
  required(CDS_PROJECT_KEY,'项目凭据');
  const site=host.href.replace(/\/$/,'');
  // Only a deliberately configured development instance can provide a native
  // browser hook. A missing standard runner never turns this setting on.
  const native=localBrowser!==undefined&&localBrowser!==false;
  if(native&&(process.env.NODE_ENV==='production'||localBrowser?.enabled!==true||
    host.protocol!=='http:'||!['127.0.0.1','[::1]'].includes(host.hostname)||!host.port||host.pathname!=='/'||
    localBrowser.origin!==site||localBrowser.projectId!==projectId)){
    throw Error('本机浏览器仅适用于显式绑定同一回环地址、端口及项目的开发环境');
  }
  const api=site+'/api/projects/'+seg(projectId)+'/design';
  const url=query=>site+'/design?'+new URLSearchParams({project:projectId,...query});
  async function request(route,body,download=false){
    const zipped=Buffer.isBuffer(body);
    const response=await fetch(api+route,{method:body===undefined?'GET':'POST',redirect:'error',
      signal:AbortSignal.timeout(90000),
      headers:{'X-AI-Access-Key':CDS_PROJECT_KEY,...(body===undefined?{}:{'Content-Type':zipped?'application/zip':'application/json'})},
      body:body===undefined?undefined:zipped?body:JSON.stringify(body)});
    if(!response.ok){
      const data=await response.json().catch(()=>({}));
      const detail=String(data.message||data.error||response.statusText).replaceAll(CDS_PROJECT_KEY,'***').slice(0,550);
      throw Error('CDS '+route.split('?')[0]+' HTTP '+response.status+' '+detail);
    }
    return download?Buffer.from(await response.arrayBuffer()):await response.json();
  }
  async function summary(){
    const data=await request('?view=summary');
    if(data.projectId!==projectId)throw Error('CDS 项目不匹配');
    return {projectId,homeUrl:url({}),boards:(data.boards||[]).map(b=>({boardId:b.id,revision:b.revision,title:b.title,visibility:b.visibility,boardUrl:url({board:b.id})})),
      designs:data.designs.map(e=>({designId:e.id,designKey:e.designKey,title:e.versions.at(-1)?.title,version:e.versions.at(-1)?.version,frozen:e.frozen??null,designUrl:url({design:e.id})})),
      requirements:data.requirements||[],write:data.permissions?.write===true};
  }
  async function readBoard({boardId,handoffRevision}){
    safe(boardId);
    const {board:b}=await request('/boards/'+seg(boardId));
    if(b.projectId!==projectId||b.id!==boardId)throw Error('画板回读标识不匹配');
    const designKey=b.promotedDesignKey??null;
    if(designKey&&!handoffRevision){
      const brief=(await summary()).requirements.find(item=>item.designKey===designKey);
      const match=/--handoff\s+(\d+)/.exec(brief?.requirements||'');
      handoffRevision=match?Number(match[1]):undefined;
    }
    let snapshot;
    if(handoffRevision){
      if(!Number.isSafeInteger(handoffRevision)||handoffRevision<1)throw Error('交接修订号无效');
      const file=await request('/boards/'+seg(boardId)+'/export?handoff='+handoffRevision);
      snapshot=JSON.parse(file.content);
      if(snapshot.boardId!==boardId||snapshot.revision!==handoffRevision||snapshot.designKey!==designKey)throw Error('交接快照与来源不符');
    }
    return {projectId,boardId,title:b.title,revision:b.revision??1,visibility:b.visibility,frames:b.frames,
      winnerFrameId:b.winnerFrameId??null,designKey,boardUrl:url({board:boardId}),handoffRevision:handoffRevision??null,
      snapshot:snapshot??null,briefUrl:designKey?url({brief:designKey}):null};
  }
  async function createBoard(input){
    if(!Array.isArray(input.frames)||input.frames.length<2||input.frames.length>26)throw Error('请提供 2 至 26 份独立 HTML');
    let x=0;
    const htmls=await Promise.all(input.frames.map(f=>readFrame(required(f.file,'frame.file'))));
    if(new Set(htmls.map(s=>s.trim())).size!==htmls.length)throw Error('请提供内容不同的画面');
    const frames=input.frames.map((f,i)=>{
      const html=htmls[i];
      if(!html.trim())throw Error('画框 HTML 为空');
      const title=f.title?.trim()||html.match(/<title[^>]*>([\s\S]*?)<\/title>/i)?.[1].trim()||path.parse(f.file).name;
      const code=f.code||'1'+String.fromCharCode(97+i);
      const frame={id:f.id||'frame-'+(i+1),code,title,file:'frame-'+(i+1)+'.html',x,y:0,
        width:f.width||input.width||1040,height:f.height||input.height||736,html};
      x+=frame.width+84;
      return frame;
    });
    const doc={title:required(input.title,'title'),visibility:'personal',defaultLayout:'row',frames};
    const receipt=await request('/boards',{requestId:input.requestId||id('board',doc),...doc});
    const result=await readBoard({boardId:receipt.result.boardId});
    if(result.frames.length!==frames.length||frames.some((f,i)=>result.frames[i].html!==f.html))throw Error('CDS 回读的 HTML 与作者文件不一致');
    return result;
  }
  async function select(input){
    if(input.shareConsent!==true)throw Error('本步骤会将画板转为团队可见，需明确同意共享');
    const {boardId,frameId}=input;
    const comment=required(input.comment,'comment');
    let board=await readBoard({boardId});
    const chosen=board.frames.find(x=>x.id===frameId);
    if(!chosen)throw Error('画框不存在，请按 CDS 返回的 frameId 选择');
    if(board.designKey){
      if(!board.snapshot||board.snapshot.frame.id!==frameId||!board.snapshot.frame.comments?.some(c=>c.body===comment))throw Error('已交接的选版或评语与本次请求不符');
      return board;
    }
    if(input.revision!==undefined&&input.revision!==board.revision)throw Error('画板版本已变化，请重新核对选择');
    const action=async (name,fields={})=>{
      const body={expectedRevision:board.revision,action:name,...fields};
      const receipt=await request('/boards/'+seg(boardId)+'/frames/'+seg(frameId)+'/decide',
        {requestId:id(boardId,frameId,body),...body});
      board=await readBoard({boardId,handoffRevision:receipt.result.handoffRevision});
    };
    if(!chosen.comments?.some(c=>c.body===comment))await action('comment',{comment});
    if(board.winnerFrameId!==frameId)await action('select-winner',{winner:true});
    await action('promote-requirement');
    if(board.visibility!=='team'||board.winnerFrameId!==frameId||!board.designKey||board.snapshot?.frame.id!==frameId||
      !board.snapshot?.frame.comments?.some(c=>c.body===comment))throw Error('正式需求与拍板快照不匹配');
    return board;
  }
  async function detail({designId,version}){
    safe(designId);
    if(version!==undefined&&(!Number.isSafeInteger(version)||version<1))throw Error('版本必须为正整数');
    const data=await request('?'+new URLSearchParams({designId,...(version?{version}:{})}));
    const e=data.designs.find(row=>row.id===designId);
    const v=version?e?.versions.find(row=>row.version===version):e?.versions.at(-1);
    if(!v||data.projectId!==projectId)throw Error('稿件或版本未匹配');
    return {e,v};
  }
  async function readDesign(input){
    const {e,v}=await detail(input), designId=e.id,version=v.version;
    const bytes=await request('/artifacts/'+seg(safe(v.prototypeId)),undefined,true);
    if(digest(bytes)!==v.prototypeSha256)throw Error('原型文件与 CDS 版本摘要不一致');
    const checks=v.acceptance.map(({id,rule,expected})=>{
      const cases=(v.handoff?.cases||[]).filter(c=>c.ruleIds?.includes(id));
      const plans=(v.handoffPlan?.cases||[]).filter(c=>c.ruleIds?.includes(id));
      const missing=v.handoff?.status==='passed'?'unverified':v.handoff?.status||'pending';
      const problem=cases.find(c=>c.status!=='passed');
      return {id,rule,expected,steps:plans.length===1 ? plans[0].steps : undefined,
        status:!cases.length?missing:problem?(problem.status||'unverified'):'passed'};
    });
    return {projectId,designId,designKey:e.designKey,version,title:v.title,frozen:e.frozen??null,isFrozen:e.frozen===version,
      sourceCommit:v.sourceCommit,sourcePath:v.sourcePath,sourceVerification:v.sourceVerification,prototypeSha256:v.prototypeSha256,
      prototypeHtml:bytes.toString('utf8'),handoffStatus:v.handoff?.status||'pending',checks,
      designUrl:url({design:designId,version}),deliveryUrl:url({design:designId,version,tab:'delivery'}),acceptanceUrl:url({design:designId,version,tab:'accept'})};
  }
  async function verify({designId,version},content){
    const {v}=await detail({designId,version});
    version=v.version;
    if(v.sourceVerification!=='git'||!/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(v.sourceCommit)||!v.sourcePath)throw Error('CDS 尚未核验稿件的 Git 来源');
    if(content&&(v.prototypeSha256!==digest(content.bytes)||v.title!==content.author.title||!sameChecks(v,content.author.checks))){
      throw Error('当前稿件的原型、名称或交接步骤与作者文件不一致，请回读后用 revise 续版');
    }
    if(!['passed','running'].includes(v.handoff?.status)){
      if(native){
        const published=await readDesign({designId,version});
        if(published.prototypeSha256!==v.prototypeSha256||published.sourceCommit!==v.sourceCommit)throw Error('待检查的稿件与原型来源不一致');
      }
      await request(native?'/local-browser-check':'/handoff/check',{type:'handoff.check',requestId:'check-'+randomUUID(),designId,version});
    }
    const start=Date.now();
    while(Date.now()-start<100000){
      const {v:current}=await detail({designId,version});
      if(current.handoff?.status==='passed')return readDesign({designId,version});
      const waiting=native&&current.handoff?.status==='unavailable'&&!current.handoff?.checkedAt;
      if(!waiting&&['failed','missing-plan','missing-model','unavailable'].includes(current.handoff?.status))throw Error('CDS 交接检查 '+current.handoff.status+' '+JSON.stringify(current.handoff.cases||[]).slice(0,500));
      await sleep(450);
    }
    throw Error('CDS 交接检查尚未完成，请重新回读 '+designId);
  }
  async function design(input,revise=false){
    if(!revise&&input.shareConsent!==true)throw Error('转入正式需求需要明确同意团队共享');
    const comment=required(input.comment,'comment');
    if(!sourceRepo||!checkout)throw Error('请先配置授权 Git 来源仓库和 CDS 检出根目录');
    if(revise&&(!Number.isSafeInteger(input.expectedVersion)||input.expectedVersion<1))throw Error('续版前请先回读最新 expectedVersion');
    const {prepare,loadInputs}=await import('./package.mjs');
    const content=await loadInputs(input);
    const board=revise?await readBoard(input):await select(input);
    const {boardId,revision,handoffRevision,snapshot,designKey,boardUrl,briefUrl}=board;
    let history=[];
    if(revise){
      const {e}=await detail({designId:input.designId});
      if(!snapshot||!designKey||e.designKey!==designKey||board.visibility!=='team'||(input.frameId&&snapshot.frame.id!==input.frameId))throw Error('续版需要原稿件关联的共享画板和选定快照');
      if(e.versions.at(-1).version!==input.expectedVersion)throw Error('当前稿件已有新版本，请回读后再续版');
      history=e.versions;
    }
    let ref=revise?undefined:(await summary()).designs.find(item=>item.designKey===designKey);
    if(!ref){
      const intent=revise?'revise':'create';
      const {sourceCommit,sourcePath,zip}=await prepare({projectId,board,sourceRepo,content,checkout,history,comment,designId:revise?input.designId:undefined});
      if(onSourceCommit)await onSourceCommit({projectId,sourceCommit,sourcePath});
      const params=new URLSearchParams({requestId:id(intent,designKey,sourceCommit),intent,sourceCommit,sourcePath,
        ...(revise?{designId:input.designId,expectedVersion:input.expectedVersion}:{}),
        designKey,requireGit:'true',review:'true',note:('引用 '+boardId+' · '+snapshot.frame.code+' · R'+handoffRevision+'\n'+comment).slice(0,1000)});
      const published=await request('/packages?'+params,zip);
      ref=published.result;
      if(ref.version!==history.length+1||(revise&&ref.designId!==input.designId))throw Error('CDS 稿件编号或版本不符，请先回读');
    }
    const result=await verify(ref,content);
    if(result.sourceVerification!=='git'||result.prototypeSha256!==digest(content.bytes)||result.designKey!==designKey||
      result.checks.length!==content.author.checks.length||result.checks.some(c=>c.status!=='passed'))throw Error('原型、验收条款或 Git 来源与当前稿件不符，请回读后用 revise 续版');
    return {...result,boardId,frameId:snapshot.frame.id,revision,handoffRevision,snapshot,boardUrl,briefUrl};
  }
  async function freeze({confirmed,designId,version,expectedBaseline=null,prototypeSha256}){
    if(confirmed!==true)throw Error('定稿前需要明确确认');
    if(!Number.isSafeInteger(version)||version<1)throw Error('请指定已确认的版本号');
    const before=await readDesign({designId,version});
    if(before.sourceVerification!=='git'||before.handoffStatus!=='passed'||!before.checks.length||before.checks.some(c=>c.status!=='passed')||
      (prototypeSha256&&prototypeSha256!==before.prototypeSha256))throw Error('Git 来源、原型摘要或交接结果尚未通过核对');
    if(before.isFrozen)return before;
    if(before.frozen!==expectedBaseline)throw Error('实施基线有变，请重新确认');
    await request('/commands',{type:'design.freeze',requestId:'freeze-'+randomUUID(),designId,version,expectedBaseline});
    const after=await readDesign({designId,version});
    if(!after.isFrozen||after.prototypeSha256!==before.prototypeSha256)throw Error('定稿回读核验失败');
    return after;
  }
  return async function run(action,input={}){
    switch(action){
      case 'read': return input.boardId?readBoard(input):input.designId?readDesign(input):summary();
      case 'board': return createBoard(input);
      case 'select': return select(input);
      case 'design': return design(input);
      case 'revise': return design(input,true);
      case 'check': return verify(input);
      case 'freeze': return freeze(input);
      default: throw Error('有效动作 read / board / select / design / revise / check / freeze');
    }
  };
}
