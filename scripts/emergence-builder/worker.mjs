// 由本人从受信任的本地目录显式启动。MAP 只排队；命令、工作目录和 CDS 驱动不接受网页参数。
import path from 'node:path';
import {readFile, mkdir, appendFile} from 'node:fs/promises';
import {existsSync} from 'node:fs';
import {pathToFileURL} from 'node:url';
import {setTimeout as sleep} from 'node:timers/promises';
import {randomUUID} from 'node:crypto';
import {deliver} from './deliver.mjs';
import {serve} from './verify.mjs';

const load=async p=>(await readFile(p,'utf8')).trim().replace(/^\uFEFF/,'');
const config=JSON.parse(await load(process.argv[2]));
const resumeDesign=process.argv[3]==='--resume-design' ? process.argv[4] : undefined;
if(process.argv.length>3 && !/^[a-f0-9-]{32,36}$/i.test(resumeDesign??''))throw Error('请指定原设计任务编号');
const cwd=path.dirname(path.resolve(process.argv[2]));
const resolve=f=>path.resolve(cwd,f);
const api=new URL(config.map);
if(api.protocol!=='http:'||!['127.0.0.1','localhost'].includes(api.hostname))throw Error('Only local MAP is supported');
const key=await load(resolve(config.workerKey));
const executable=config.codex??process.env.CODEX_APP_RUNTIME_CLI_PATH;
if(!executable||!path.isAbsolute(executable)||!existsSync(executable))throw Error('需要指定已登录的 Codex 可执行文件');
const work=resolve(config.output);
const source=await import(pathToFileURL(resolve(config.driver)));
await source.assertScope?.(config);
await mkdir(work,{recursive:true});
const stop=path.join(work,'STOP');
const original=existsSync(stop)?await load(stop):'';
const audit=async value=>appendFile(path.join(work,'history.ndjson'),JSON.stringify({at:new Date().toISOString(),...value})+'\n');
let token='';
async function login(){
 const r=await fetch(new URL('/api/v1/auth/login',api),{method:'POST',redirect:'error',
   headers:{'Content-Type':'application/json','Idempotency-Key':randomUUID()},body:await load(resolve(config.identity)),signal:AbortSignal.timeout(15000)});
 const value=await r.json();
 if(!value.success||!value.data?.accessToken)throw Error('MAP login failed '+r.status);
 token=value.data.accessToken;
}
async function post(action,body,retry=true){
 const r=await fetch(new URL('/api/emergence/builder/'+action,api),{method:'POST',redirect:'error',
   headers:{'Content-Type':'application/json','Idempotency-Key':randomUUID(),'Authorization':'Bearer '+token,'X-Emergence-Worker':key},
   body:JSON.stringify(body),signal:AbortSignal.timeout(18000)});
 if(r.status===401&&retry){await login();return post(action,body,false);}
 const value=await r.json();
 if(!r.ok||!value.success)throw Error('MAP '+action+' '+r.status+' '+(value?.error?.code||''));
 return value.data;
}

async function processOne(job,host) {
 if(job.projectId!==config.projectId||job.cdsUrl!==config.cdsUrl||![job.id,job.requestId].every(id=>/^[a-f0-9-]{32,36}$/.test(id)))throw Error('wrong scope');
 const dir=path.join(work,job.id,job.requestId);
 const trace=data=>{void audit({job:job.id,node:job.nodeId,request:job.requestId,step:job.turns.at(-1).step,...data});};
 let phase='正在读取当前方向',last='';
 const report=async()=>{await post('progress',{requestId:job.requestId,phase});};
 const timer=setInterval(()=>void report().catch(()=>trace({event:'heartbeat.failed'})),11000);
 const onPhase=value=>{
    phase=value;
    if(last===phase)return;
    last=phase;
    trace({event:'progress',phase});
    console.log(new Date().toISOString(),phase);
    void report().catch(()=>trace({event:'progress.failed'}));
 };
 try {
   trace({event:'claim'});
   const {result,reply}=await deliver({job,dir,audit:trace,executable,onPhase,cds:source.run,host,resumeDesign:!!resumeDesign});
   clearInterval(timer);
   const receipt=await post('progress',{requestId:job.requestId,phase:'',reply,result});
   if(!receipt.accepted)throw Error('result not recorded');
   trace({event:'complete',reply});
   console.log('DELIVERED',job.turns.at(-1).step,job.requestId);
 }catch(e) {
   clearInterval(timer);
   const reason=e.message.replace(/(?:Bearer|cdsp_|sk-|password\s*[=:])\S+/gi,'[redacted]').slice(0,370);
   trace({event:'failed',reason});
   console.error('ERROR',job.requestId,reason);
   const failure=/^handoff-run 未通过/.test(reason)
     ? '原型交互没有通过检查，尚未发布。请回到画板核对选中的方案和原要求，再让开发智能体重试。'
     : '这次没有获得核验通过的结果。请核对当前稿件和工作区记录后再试。';
   await post('progress',{requestId:job.requestId,phase:'',failure});
   if(resumeDesign)process.exitCode=1;
 }
}

const host=await serve({store:path.join(work,'views'),port:config.previewPort,parent:config.web});
try{
 await login();
 console.log('READY',config.projectId);
 if(resumeDesign){
   const {job}=await post('claim?resumeDesign='+encodeURIComponent(resumeDesign),{});
   if(job?.requestId!==resumeDesign)throw Error('未找到原任务');
   await processOne(job,host);
 }else while(!existsSync(stop)||original===await load(stop)){
    try{
      const {job}=await post('claim',{});
      if(job)await processOne(job,host);
      else await sleep(1750);
    }catch(e){console.error(e.name,String(e.message).slice(0,100));await sleep(5000);}
 }
}finally{host.close();}
