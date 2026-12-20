import path from 'node:path';
import {writeFile, mkdir} from 'node:fs/promises';
import {hash, author, artifact} from './author.mjs';
import {verify} from './verify.mjs';

export async function deliver({job,dir,audit,executable,onPhase,cds,host,resumeDesign=false}) {
  const d=job.delivery, turn=job.turns.at(-1);
  if(resumeDesign && (turn.step!=='design'||turn.id!==job.requestId||!turn.failure))throw Error('not a failed design');
  const {boardId,revision,designId,version,frameId}=d;
  const base={boardId,revision,designId,version,frameId};
  await mkdir(dir,{recursive:true});
  const write=(file,contents)=>writeFile(path.join(dir,file),contents,{flag:'wx'});
  const generate=repair=>author({job,dir,audit,executable,onPhase,repair,resumeDesign});
  const call=async(action,input)=>{
    const start=Date.now();
    try {
      const data=await cds(action,input);
      const {boardId,revision,designId,version,sourceCommit,handoffStatus,frozen,prototypeSha256}=data;
      audit({event:'cds.'+action,elapsedMs:Date.now()-start,boardId,revision,designId,version,sourceCommit,handoffStatus,frozen,prototypeSha256});
      if(data.projectId && data.projectId!==job.projectId)throw Error('project mismatch');
      return data;
    }catch(e){
      audit({event:'cds.failure',action,elapsedMs:Date.now()-start,reason:e.name});
      throw e;
    }
  };
  if(turn.step==='board'||turn.step==='redraw'){
    if(turn.step==='redraw'){
      const prior=await call('read',{boardId});
      if(prior.revision!==revision || prior.visibility!=='personal' || d.frames.length!==2 ||
         !d.frames.every(f=>prior.frames.some(p=>p.id===f.id && p.html===f.html)))throw Error('board changed');
      await Promise.all(d.frames.map((f,i)=>write(i?'previous-B.html':'previous-A.html',f.html)));
    }
    onPhase('正在准备两种可操作的草稿');
    const {reply,title,titles}=await generate();
    if(!Array.isArray(titles)||titles.length!==2)throw Error('titles');
    const files=['A.html','B.html'];
    const pages=await Promise.all(files.map(f=>artifact(dir,f)));
    if(pages[0]===pages[1])throw Error('identical drafts');
    onPhase('正在写入 CDS 个人画板');
    const saved=await call('board',{title,frames:files.map((f,i)=>({title:titles[i],file:path.join(dir,f)}))});
    const doc=await call('read',{boardId:saved.boardId});
    if(doc.visibility!=='personal'||doc.frames.length!==2)throw Error('board scope');
    const frames=pages.map(html=>{
      const frame=doc.frames.find(f=>f.html===html);
      if(!frame)throw Error('board readback mismatch');
      return {id:frame.id,title:frame.title,html};
    });
    audit({event:'frames.verified',digests:pages.map(hash)});
    return {reply,result:{boardId:doc.boardId,revision:doc.revision,frames}};
  }
  if(['design','revise'].includes(turn.step)){
    const selected=d.frames.find(f=>f.id===turn.frameId);
    const board=await call('read',{boardId});
    if(!selected||!board.frames.some(f=>f.id===turn.frameId&&f.html===selected.html))throw Error('frame changed');
    if(board.revision!==revision && !board.handoffRevision)throw Error('board changed');
    const intent={boardId,revision,frameId:turn.frameId,comment:turn.words,shareConsent:turn.step==='design'};
    if(turn.step==='design'){
      onPhase('正在核对所选画框，交接需求快照');
      const picked=await call('select',intent);
      if(picked.snapshot?.frame?.id!==turn.frameId)throw Error('snapshot');
    }else{
      await write('previous.html',d.prototype);
    }
    if(resumeDesign){
      if(await artifact(dir,'selected.html')!==selected.html)throw Error('selected design changed');
    }else await write('selected.html',selected.html);
    onPhase(resumeDesign?'正在核对原稿与选版记录':'正在根据画框和意见出稿');
    let repair, reply, prototype, data;
    for(let attempt=0;attempt<2;attempt++){
      if(attempt)onPhase('智能体正在核对未通过的原型行为');
      ({reply}=await generate(repair));
      prototype=await artifact(dir,'prototype.html');
      const spec=JSON.parse(await artifact(dir,'acceptance.json'));
      onPhase('正在用浏览器逐项操作原型');
      let publishing=false;
      try {
        await verify(host.publish(prototype),spec.checks,audit);
        onPhase('正在提交稿件并读取 CDS 检查结果');
        publishing=true;
        data=await call(turn.step,{...intent,prototype:path.join(dir,'prototype.html'),acceptance:path.join(dir,'acceptance.json'),
          ...(turn.step==='revise'?{designId,expectedVersion:version}:{})});
        break;
      } catch(e){
        // 只对发布前的本地检查失败进行修复。发布结果未知时禁止自动再发。
        if(resumeDesign || attempt || publishing && !/^handoff-run 未通过/.test(e.message))throw e;
        audit({event:'repair.requested',reason:e.message});
        repair=e.message;
      }
    }
    if(data.frameId!==turn.frameId||data.prototypeHtml!==prototype||data.sourceVerification!=='git')throw Error('design binding');
    return {reply,result:{boardId,revision,frameId:turn.frameId,designId:data.designId,version:data.version,
      checks:data.checks.map(({rule,status})=>({rule,status})),prototype}};
  }
  onPhase('正在从 CDS 读取原始稿件和检查记录');
  const ref=await call('read',{designId,version});
  if(ref.prototypeHtml!==d.prototype || ref.handoffStatus!=='passed'|| ref.version!==version ||
     ref.sourceVerification!=='git'||ref.designId!==designId || !ref.checks.length ||
     ref.checks.length!==d.checks.length || ref.checks.some((c,i)=>c.status!=='passed' || c.rule!==d.checks[i].rule ||
       !Array.isArray(c.steps)||!c.steps.length)) throw Error('version mismatch');
  await write('approved.html',ref.prototypeHtml);
  await write('verification.json',JSON.stringify({designId,version,checks:ref.checks}));
  if(turn.step==='confirm'){
    const {reply,allow}=await generate();
    if(allow!==true)throw Error('review not approved');
    onPhase('正在确认定稿并读取实施基线');
    const approved=await call('freeze',{designId,version,expectedBaseline:ref.frozen,confirmed:true,prototypeSha256:ref.prototypeSha256});
    if(!approved.isFrozen || approved.frozen!==version)throw Error('freeze mismatch');
    return {reply,result:{...base,frozen:approved.frozen}};
  }
  if(turn.step!=='build'||!ref.isFrozen||ref.frozen!==version||d.frozen!==version)throw Error('unfrozen');
  // 同一版本的操作步骤从 CDS 获取，换工作区后也能对照原稿重试。
  const approvedChecks={title:ref.title,checks:ref.checks};
  await write('acceptance.json',JSON.stringify(approvedChecks));
  let repair;
  for(let attempt=0;attempt<2;attempt++){
    onPhase(attempt?'智能体正在修复浏览器检查发现的问题':'正在按已定稿版本开发');
    const {reply}=await generate(repair);
    const bytes=await artifact(dir,'index.html');
    if(bytes.trim()===ref.prototypeHtml.trim())throw Error('unchanged prototype');
    const added=JSON.parse(await artifact(dir,'implementation.json'));
    if(!added.checks?.length)throw Error('no implementation checks');
    const previewUrl=host.publish(bytes);
    const readback=await (await fetch(previewUrl,{redirect:'error'})).text();
    if(hash(bytes)!==hash(readback))throw Error('preview mismatch');
    onPhase('正在验证实现与定稿是否一致');
    try { await verify(previewUrl,[...approvedChecks.checks,...added.checks],audit); }
    catch(e) {
      if(attempt)throw e;
      audit({event:'repair.requested',reason:e.message});repair=e.message;continue;
    }
    const latest=await call('read',{designId,version});
    if(!latest.isFrozen||latest.frozen!==version||latest.prototypeSha256!==ref.prototypeSha256)throw Error('baseline changed');
    audit({event:'preview.verified',signature:hash(bytes)});
    return {reply,result:{...base,frozen:version,previewUrl,previewHtml:bytes,implementationHash:hash(bytes)}};
  }
  throw Error('checks');
}
