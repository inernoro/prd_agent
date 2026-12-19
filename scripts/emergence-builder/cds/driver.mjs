// worker.mjs 从本地配置指定这个入口。站点、项目和仓库只能由进程所有者选择。
// EMERGENCE_CDS_CONFIG 指向非版本控制目录里的 JSON，字段为 credentials、sourceRepo
// 和可选的 checkout。路径以配置文件所在目录为准。credentials 指向项目凭据 JSON，
// 只读 CDS_HOST、CDS_PROJECT_ID、CDS_PROJECT_KEY。checkout 默认为本工具所在的仓库。
// 仅部署了本机检查程序的开发实例可加 localBrowser，需 enabled=true 并绑定 origin 和 projectId。
import path from 'node:path';
import {readFile,realpath} from 'node:fs/promises';
import {fileURLToPath} from 'node:url';
import {createClient} from './client.mjs';

function localPath(root,value){
  if(typeof value!=='string'||!value.trim()||/^(?:[\\/]{2}|[a-z][a-z\d+.-]*:\/\/)/i.test(value)){
    throw Error('CDS 驱动配置需要本地文件路径');
  }
  return path.resolve(root,value);
}

async function load(file){
  try{
    const data=JSON.parse((await readFile(file,'utf8')).replace(/^\uFEFF/,''));
    if(data&&typeof data==='object'&&!Array.isArray(data))return data;
  }catch{ /* JSON 错误可能包含凭据原文。 */ }
  throw Error('请检查本地 CDS 配置和项目凭据文件');
}

async function connect(){
  if(!process.env.EMERGENCE_CDS_CONFIG)throw Error('请设置 EMERGENCE_CDS_CONFIG 并指向本地 CDS 配置');
  const file=localPath(process.cwd(),process.env.EMERGENCE_CDS_CONFIG);
  const root=path.dirname(file);
  const conf=await load(file);
  const [credentials,sourceRepo,checkout]=await Promise.all([
    load(localPath(root,conf.credentials)),
    realpath(localPath(root,conf.sourceRepo)),
    realpath(conf.checkout?localPath(root,conf.checkout):fileURLToPath(new URL('../../../',import.meta.url)))
  ]);
  const {CDS_HOST,CDS_PROJECT_ID,CDS_PROJECT_KEY}=credentials;
  const invoke=createClient({CDS_HOST,CDS_PROJECT_ID,CDS_PROJECT_KEY,sourceRepo,checkout,localBrowser:conf.localBrowser});
  return {invoke,projectId:CDS_PROJECT_ID,cdsUrl:new URL(CDS_HOST).href.replace(/\/$/,'')};
}

let connection;
const client=()=>connection??=connect();

export async function assertScope({projectId,cdsUrl}){
  const expected=await client();
  if(projectId!==expected.projectId||new URL(cdsUrl).href.replace(/\/$/,'')!==expected.cdsUrl){
    throw Error('CDS 项目或站点与工作进程配置不符');
  }
}
export async function run(action,input={}){
  const {invoke}=await client();
  return invoke(action,input);
}
