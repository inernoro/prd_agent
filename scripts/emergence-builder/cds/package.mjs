import {readFile,writeFile,mkdir,lstat,realpath} from 'node:fs/promises';
import {execFile} from 'node:child_process';
import {promisify} from 'node:util';
import path from 'node:path';
import {pathToFileURL} from 'node:url';
import {createHash} from 'node:crypto';
const exec=promisify(execFile);
const string=value=>typeof value==='string'&&value.trim();
const readJson=async file=>JSON.parse((await readFile(file,'utf8')).replace(/^\uFEFF/,''));
const encode=value=>JSON.stringify(value,null,2)+'\n';
const hash=body=>createHash('sha256').update(body).digest('hex');
export async function loadInputs({prototype,acceptance}){
  if(!string(prototype)||!acceptance)throw Error('需要作者的 prototype 文件和 acceptance 验收条款');
  const files=[prototype,...(typeof acceptance==='string'?[acceptance]:[])];
  const details=await Promise.all(files.map(file=>lstat(file)));
  if(details.some(stat=>!stat.isFile()||stat.size>4*1024*1024)||!/\.html?$/i.test(prototype)||
    (typeof acceptance==='string'&&!/\.json$/i.test(acceptance)))throw Error('请提供独立的 HTML 和验收 JSON 文件');
  const [bytes,input]=await Promise.all([readFile(prototype),typeof acceptance==='string'?readJson(acceptance):structuredClone(acceptance)]);
  const html=new TextDecoder('utf-8',{fatal:true}).decode(bytes);
  if(!/<(?:!doctype html|html|head|body|main|div)\b/i.test(html)||bytes.length>4*1024*1024)throw Error('需要小于 4 MiB 的独立 UTF-8 HTML 原型');
  if(!string(input.title)||!string(input.rationale)||!Array.isArray(input.checks)||!input.checks.length||input.checks.length>60)throw Error('请提供 title、rationale 和 1 至 60 条 checks');
  const author={...input,title:input.title.trim(),rationale:input.rationale.trim(),checks:input.checks.map((x,i)=>{
    if(!string(x.rule)||!string(x.expected)||!Array.isArray(x.steps)||x.steps.length>24||x.steps.at(-1)?.action!=='expect'||
      !x.steps.every(s=>string(s.selector)&&['click','fill','select','attach','remember','expect'].includes(s.action)))throw Error('检查 '+(i+1)+' 需要 rule、expected 和最多 24 步的 steps，最后必须是 expect');
    return {...x,rule:x.rule.trim(),expected:x.expected.trim()};
  })};
  return {bytes,author};
}

function manifestFor({projectId,board,author,policy,version,comment}){
  const screen={id:'entry',name:author.title.slice(0,120),route:author.route||'#/entry',viewport:author.viewport||'desktop',
    themes:author.themes||['light'],entryReadySelector:author.entryReadySelector||'body'};
  const acceptance=author.checks.map((item,index)=>({
    id:'A-'+String(index+1).padStart(2,'0'),rule:item.rule,expected:item.expected.includes('检查：')?item.expected:'检查：'+item.expected,
    how:'measure',screenId:screen.id,dimension:item.dimension||'correctness',
    ...(item.steps.some(s=>['click','fill','select','attach'].includes(s.action))?{interaction:true}:{})
  }));
  const cases=author.checks.map((item,index)=>({id:'case-'+(index+1),title:item.rule.slice(0,120),screenId:screen.id,ruleIds:[acceptance[index].id],steps:item.steps}));
  const uncovered=policy.dimensions.filter(d=>!acceptance.some(a=>a.dimension===d.id));
  const risks=author.risks||uncovered.map(({id,label})=>({dimension:id,risk:label+'尚待单独验证',reason:'本次仅核对独立原型和指定交互。作者未提供该维度的专项验收条款。'}));
  const acceptancePlan=author.acceptancePlan||Object.fromEntries(policy.methods.map(method=>[method.id,{applicable:true}]));
  return {project:projectId,title:author.title,prototypeVersion:version,date:new Date().toISOString().slice(0,10),rationale:'思路.md',prototype:'dist/index.html',checks:'checks/result.json',
    docs:['操作.md','交付说明.md'],notes:comment||board.snapshot.frame.comments?.at(-1)?.body||'',screens:[screen],acceptance,handoff:{cases},
    acceptancePlan,risks,modelOutputs:author.modelOutputs||{none:'本次核对作者提交的独立网页。原型运行及其验收步骤不调用生成模型。'}};
}

async function runGate(name,checkout,dir){
  const script=path.join(checkout,'.claude','skills','cds','scripts','design',name+'.mjs');
  try{
    await exec(process.execPath,[script,'--dir',dir,'--checkout',checkout,'--all'],{windowsHide:true,cwd:checkout,
      env:{...process.env,CDS_WEB_CHECKOUT:checkout},timeout:210000,maxBuffer:4000000});
  }catch(e){
    const summary=[e.stderr,e.stdout].filter(Boolean).join('\n').trim().slice(0,1150);
    throw Error(name+' 未通过，请修正作者文件并重试 '+(summary||e.code));
  }
}

async function assertNoRedirect(dir){
  const stats=await lstat(dir).catch(e=>{if(e.code!=='ENOENT')throw e;});
  if(stats?.isSymbolicLink())throw Error('拒绝向符号链接或目录联接写入稿件');
}
async function git(repo,args){
  const flags=['--no-replace-objects','-C',repo,'-c','core.autocrlf=false'];
  const res=await exec('git',[...flags,...args],{windowsHide:true,encoding:'buffer',maxBuffer:8*1024*1024,timeout:20000});
  return res.stdout;
}

// Compare each authoritative Git snapshot using the CDS version-diff tool. An
// older version can have a different source path. Keep those snapshots intact.
async function buildChanges({history,checkout,repo,dir,registry,version}){
  const from=[],normalized=[],extra=[];
  const script=path.join(checkout,'.claude','skills','cds','scripts','design','version-diff.mjs');
  try{
    for(const old of history){
      if(old.sourceVerification!=='git'||!/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(old.sourceCommit)||
        !string(old.sourcePath)||old.sourcePath.split('/').some(part=>!part||part==='..'||part==='.'||/[:\\\x00-\x1f]/.test(part)))throw Error('续版需要可核验的历史设计目录与提交');
      const original=await git(repo,['show',old.sourceCommit+':'+old.sourcePath+'/design.json']);
      const previous=JSON.parse(original.toString('utf8'));
      normalized.push({version:old.version,sourceCommit:old.sourceCommit,screens:previous.screens,acceptance:previous.acceptance});
      const target='changes/v'+old.version+'-v'+version;
      await assertNoRedirect(path.join(dir,target));
      await writeFile(path.join(dir,'versions.json'),encode({...registry,path:old.sourcePath}));
      const {stdout}=await exec(process.execPath,[script,'--dir',dir,'--from','v'+old.version,'--to-dir','.',
        '--to-version',String(version),'--out',target,'--no-source'],{windowsHide:true,cwd:dir,timeout:90000,maxBuffer:8*1024*1024});
      const diff=JSON.parse(stdout.trim().split('\n').at(-1));
      const files=[target+'/summary.json',target+'/changes.md'];
      extra.push(...files);
      from.push({version:old.version,commit:old.sourceCommit,acceptance:diff.acceptance,screens:diff.screens,sourceFiles:diff.source.files,files});
    }
  }finally{await writeFile(path.join(dir,'versions.json'),encode(registry));}
  await writeFile(path.join(dir,'changes/index.json'),encode({to:version,from}));
  return {normalized,extra};
}

// A new submission is scoped to one board snapshot, one exact input digest and a fresh source folder.
// No business markup is generated. The author's HTML is stored and verified byte for byte.
export async function prepare({projectId,board,sourceRepo,content,checkout,history=[],comment,designId}){
  if(!sourceRepo||!checkout)throw Error('请指定设计来源 Git 仓库 sourceRepo 与 CDS 检出根目录 checkout');
  const {bytes,author}=content;
  checkout=path.resolve(checkout);
  const repo=await realpath(sourceRepo);
  const [top,policy,gate]=await Promise.all([
    git(repo,['rev-parse','--show-toplevel']),
    readJson(path.join(checkout,'cds','src','shared','design-acceptance-policy.json')),
    import(pathToFileURL(path.join(checkout,'.claude','skills','cds','cli','design-publication-rules.mjs')).href)
  ]);
  if(path.resolve(top.toString().trim()).toLowerCase()!==repo.toLowerCase())throw Error('sourceRepo 必须是独立 Git 仓库根目录');
  const {boardId,snapshot}=board;
  if(!/^BRD-[a-zA-Z0-9-]+$/.test(boardId)||snapshot?.boardId!==boardId||snapshot?.frame?.id!==board.winnerFrameId)throw Error('请先核对已选画板快照');
  const version=history.length+1;
  const registry={...(designId?{design:designId}:{}),versions:history.map(old=>({version:old.version,commit:old.sourceCommit,sourcePath:old.sourcePath}))};
  const suffix=hash(JSON.stringify([projectId,boardId,snapshot.revision,hash(bytes),author,comment,registry])).slice(0,10);
  const sourcePath='design/'+boardId.toLowerCase()+'-'+suffix;
  const dir=path.join(repo,sourcePath);
  const manifest=manifestFor({projectId,board,author,policy,version,comment});
  const lines=author.checks.map((c,i)=>(i+1)+'. '+c.rule+'\n\n   '+c.expected).join('\n\n');
  const files=new Map([
    ['dist/index.html',bytes],
    ['design.json',encode(manifest)],
    ['思路.md','# 思路（V'+version+'）\n\n'+author.rationale+'\n'],
    ['交付说明.md','# 交付说明（V'+version+'）\n\n'+author.title+'\n\n'+boardId+' · '+snapshot.frame.code+' · '+snapshot.frame.title+' · R'+snapshot.revision+'\n\n'+manifest.notes+'\n\n'+lines+'\n'],
    ['操作.md','# '+author.title+'\n\n'+lines+'\n'],
    ['versions.json',encode(registry)],
    ['changes/index.json',encode({to:version,from:[]})],
    ['src/acceptance.json',encode(author)]
  ]);
  for(const part of ['design',sourcePath,sourcePath+'/dist',sourcePath+'/checks',sourcePath+'/changes',sourcePath+'/src']){
    const folder=path.join(repo,part);
    await assertNoRedirect(folder);
    await mkdir(folder,{recursive:true});
  }
  await Promise.all([...files.keys(),'checks/result.json','checks/handoff.json','checks/states.json'].map(file=>assertNoRedirect(path.join(dir,file))));
  await Promise.all([...files].map(([file,value])=>writeFile(path.join(dir,file),value)));
  const outcomes=await Promise.allSettled(['states','handoff-run'].map(name=>runGate(name,checkout,dir)));
  const errors=outcomes.filter(r=>r.status==='rejected');
  if(errors.length)throw Error(errors.map(item=>item.reason.message).join('\n'));
  const [receipt,states]=await Promise.all(['checks/handoff.json','checks/states.json'].map(file=>readJson(path.join(dir,file))));
  if(states.status!=='passed'||receipt.status!=='passed'||receipt.cases.length!==author.checks.length)throw Error('本机检查尚未全部通过');
  const items=manifest.acceptance.map(rule=>({name:rule.rule,pass:receipt.cases.some(c=>c.status==='passed'&&c.ruleIds.includes(rule.id))}));
  if(!items.every(i=>i.pass))throw Error('交接检查缺少对应验收条款的通过回执');
  await writeFile(path.join(dir,'checks/result.json'),encode({total:items.length,passed:items.filter(i=>i.pass).length,items}));
  const {normalized,extra}=await buildChanges({history,checkout,repo,dir,registry,version});
  const paths=[...files.keys(),'checks/handoff.json','checks/states.json','checks/result.json',...extra];
  const contents=await Promise.all(paths.map(name=>readFile(path.join(dir,name))));
  const fileMap=new Map(paths.map((name,i)=>[name,contents[i]]));
  const issues=gate.inspectDesignPublication({manifest,archiveBytes:0,files:fileMap,indexedFiles:paths.map((name,i)=>({path:name,sha256:hash(contents[i])})),
    screens:manifest.screens,acceptance:manifest.acceptance},{history:normalized,designId});
  if(issues.length)throw Error('CDS 发布前核对未通过 '+issues.map(i=>i.rule+' '+i.message).join(' / ').slice(0,1000));
  const tracked=paths.map(name=>sourcePath+'/'+name);
  await git(repo,['add','--',...tracked]);
  if((await git(repo,['diff','--cached','--name-only','--',...tracked])).length){
    await git(repo,['commit','--quiet','--only','-m','提交设计原型 '+boardId+' R'+snapshot.revision+' V'+version,'--',...tracked]);
  }
  const sourceCommit=(await git(repo,['log','-1','--format=%H','--',sourcePath])).toString().trim();
  const tree=sourceCommit+':'+sourcePath;
  const [zip,original,listing]=await Promise.all([
    git(repo,['archive','--format=zip',tree]),git(repo,['show',tree+'/dist/index.html']),git(repo,['ls-tree','-r','--name-only','-z',tree])
  ]);
  const trackedNames=listing.toString().split('\0').filter(Boolean);
  if(trackedNames.length!==paths.length||trackedNames.some(name=>!fileMap.has(name)))throw Error('Git 快照包含清单外的材料');
  if(!bytes.equals(original))throw Error('提交后的原型字节发生变化，已停止发布');
  if(zip.length>gate.designPublicationGateLimit)throw Error('稿件包超过 CDS 体积上限');
  return {sourceCommit,sourcePath,zip};
}
