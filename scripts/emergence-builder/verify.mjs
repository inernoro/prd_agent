import {createRequire} from 'node:module';
import path from 'node:path';
import http from 'node:http';
import {mkdirSync,existsSync,readFileSync,writeFileSync} from 'node:fs';
import {randomUUID} from 'node:crypto';
import {hash} from './author.mjs';

const pick=createRequire(path.resolve(import.meta.dirname,'../../cds/package.json'));

// 服务只读取开发者交付的独立文档，按内容寻址。绝不执行模型产生的服务端命令。
export async function serve({store, port, parent}) {
  mkdirSync(store,{recursive:true});
  const origin='http://127.0.0.1:'+port;
  const allowed = new URL(parent);
  if(allowed.protocol!=='http:' || !['localhost','127.0.0.1'].includes(allowed.hostname)) throw Error('local-map-only');
  const server=http.createServer((req,res)=>{
    const m=/^\/view\/([a-f0-9]{64})\/$/.exec(req.url);
    if(req.headers.host!=='127.0.0.1:'+port || req.method!=='GET' || !m) return res.writeHead(404).end();
    const file=path.join(store,m[1]+'.html');
    if(!existsSync(file))return res.writeHead(404).end();
    const bytes=readFileSync(file);
    if(hash(bytes)!==m[1])return res.writeHead(409).end();
    res.writeHead(200,{'content-type':'text/html; charset=utf-8','content-security-policy':
      "default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src data:; base-uri 'none'; form-action 'none'; frame-ancestors "+allowed.origin,
      'referrer-policy':'no-referrer','x-content-type-options':'nosniff','cache-control':'no-store'}).end(bytes);
  });
  await new Promise((resolve,reject)=>server.once('error',reject).listen(port,'127.0.0.1',resolve));
  return {close(){server.close()}, publish(bytes){
    const digest=hash(bytes);
    const file=path.join(store,digest+'.html');
    if(!existsSync(file))writeFileSync(file,bytes,{flag:'wx'});
    return origin+'/view/'+digest+'/';
  }};
}

async function runCase(page, steps) {
  if(!Array.isArray(steps)||!steps.length||steps.length>24||steps.at(-1).action!=='expect') throw Error('missing expectation');
  for(const item of steps) {
    const {action,selector,value,check,equals,attribute}=item;
    if(action==='reload'){await page.reload();continue}
    if(!selector||typeof selector!=='string'||/>>|xpath=|^\/\//.test(selector))throw Error('selector');
    const target=page.locator('css='+selector);
    if(action==='click')await target.click();
    else if(action==='fill' && typeof value==='string')await target.fill(value);
    else if(action==='expect'){
      let actual;
      if(check==='text')actual=(await target.innerText()).trim();
      else if(check==='value')actual=await target.inputValue();
      else if(check==='enabled')actual=await target.isEnabled();
      else if(check==='visible')actual=await target.isVisible();
      else if(check==='attribute')actual=await target.getAttribute(attribute);
      else throw Error('unknown check');
      if(actual!==equals)throw Error(JSON.stringify({selector,check,expected:equals,actual}).slice(0,280));
    }else throw Error('unknown action');
  }
}

export async function verify(url, cases, audit) {
  if(!Array.isArray(cases)||!cases.length||cases.length>60) throw Error('missing checks');
  const {chromium}=pick('playwright');
  const browser=await chromium.launch({headless:true,channel:'chrome'});
  try {
    for(const width of [960,390]) for(const c of cases) {
      const ctx=await browser.newContext({viewport:{width,height:820},locale:'zh-CN',serviceWorkers:'block'});
      try {
        const page=await ctx.newPage();page.setDefaultTimeout(3000);
        const errors=[];
        page.on('pageerror',e=>errors.push(e.name));
        await page.route('**/*',r=>r.request().url()===url?r.continue():r.abort());
        await page.goto(url);
        await runCase(page,c.steps);
        if(errors.length)throw Error('Browser '+errors.join(','));
        if(!await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth+1))throw Error('overflow '+width);
        audit({event:'check.passed',width,rule:c.rule,caseId:randomUUID()});
      } catch(e) { throw Error(String(c.rule).slice(0,130)+' '+String(e.message).slice(0,300)); }
      finally {await ctx.close();}
    }
  } finally {await browser.close();}
}
