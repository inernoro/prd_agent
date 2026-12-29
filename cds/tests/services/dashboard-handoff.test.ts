import { describe, it, expect, afterEach } from 'vitest';
import { mkdtempSync, mkdirSync, rmSync, readFileSync, writeFileSync, chmodSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { buildSync } from 'esbuild';
import { createConnection } from 'node:net';
import { takeDashboard } from '../../src/services/dashboard-handoff.js';

const roots: string[] = [];
afterEach(() => { for (const dir of roots.splice(0)) rmSync(dir, {recursive:true,force:true}); });

function setup() {
  const root = mkdtempSync(path.join(os.tmpdir(), 'cds-port-'));
  roots.push(root);
  mkdirSync(path.join(root, 'dist/services'), {recursive:true});
  buildSync({entryPoints:['src/services/dashboard-handoff.ts'], format:'esm', platform:'node',
    outfile:path.join(root,'dist/services/dashboard-handoff.js')});
  writeFileSync(path.join(root,'package.json'), '{"type":"module"}');
  return root;
}
async function run(dir: string, source: string, args: string[] = []) {
  const script = `
    import { parkDashboard,takeDashboard,registerDashboard,dashboardParkedAt,scheduleDashboardExit } from './dist/services/dashboard-handoff.js';
    import {registerPreview,takePreview} from './dist/services/dashboard-handoff.js';
    import http from 'node:http';
    import { once } from 'node:events';
    const host = '127.0.0.1';
    ${source}`;
  const child = spawn(process.execPath, ['--input-type=module','-e',script,...args], {
    cwd:dir, stdio:['ignore','pipe','pipe'], timeout:6000, env:{PATH:process.env.PATH},
  });
  let out='', err='';
  child.stdout.on('data', piece => {out+=piece;});
  child.stderr.on('data', piece => {err+=piece;});
  const [code] = await once(child,'close');
  expect(code,err).toBe(0);
  return out.trim();
}

const leave = `
  const server=http.createServer((_,res)=>res.end('stale'));
  server.listen(0,host); await once(server,'listening');
  const port = server.address().port;
  registerDashboard(server);
  parkDashboard(process.cwd());
  await once(server,'close');
  console.log(port);
  process.exit(0);
`;

describe.skipIf(process.platform !== 'linux')('主控跨进程交接', () => {
  it.each(['pending', 'stream', 'stalled'] as const)('退出时区分普通响应、长流和无响应的请求 %s', async mode => {
    const root = setup();
    const result = await run(root, `
      const mode=process.argv[1];
      let sent=false, started;
      const server=http.createServer((req,res)=>{
        if(req.url==='/events'){
          res.writeHead(200,{'Content-Type':'text/event-stream'});
          res.write('data: ready\\n\\n');
          return;
        }
        // The last flush consumed the exit budget. Do not rely on helper
        // readiness or on an Accept header to classify an unstarted reply.
        const drain=parkDashboard(process.cwd());
        started=performance.now();
        const exit=()=>{
          console.log(JSON.stringify({port,sent,waited:performance.now()-started}));
          process.exit(0);
        };
        res.once('finish',()=>{sent=true;});
        if(mode==='pending') setTimeout(()=>res.end('healthy'),120);
        if(mode==='stream') res.end('done');
        setTimeout(()=>drain ? drain(exit) : exit(),0);
      });
      server.listen(0,host); await once(server,'listening');
      const port=server.address().port;
      registerDashboard(server);
      const get=path=>http.get({host,port,path,headers:{accept:'text/event-stream'},agent:false});
      const [stream]=await once(get('/events'),'response');
      stream.resume();
      get('/health').on('response',res=>res.resume());
    `,[mode]);
    const { port, sent, waited } = JSON.parse(result.split('\n').at(-1)!);
    // Reclaim the parked socket even in the forced-exit case.
    expect(await run(root, `
      const h=await takeDashboard(process.cwd(),host,Number(process.argv[1]));
      if(!h) throw new Error('listener missing');
      h.close();console.log('claimed');
    `,[String(port)])).toBe('claimed');
    expect(sent).toBe(mode !== 'stalled');
    if (mode === 'stalled') expect(waited).toBeGreaterThanOrEqual(1450);
    else expect(waited).toBeLessThan(1400);
  });

  it.each(['direct', 'setHeader', 'chunked', 'late'])('提前排空仍让并行响应写完 %s', async mode => {
    const root = setup();
    const result = await run(root, `
      let pending, retained = false, sse = false, body = false;
      const server=http.createServer((req,res)=>{
        if(req.url==='/slow') {
          pending=res;
          if (['direct','late'].includes(process.argv[1])) res.writeHead(200,{'Content-Length':6});
          if (process.argv[1] === 'setHeader') res.setHeader('content-length',6);
          res.write('one');
          res.once('finish',()=>{body=true;});
          return;
        }
        const start = performance.now();
        const handoff = parkDashboard(process.cwd());
        if (!handoff) throw new Error('not parked');
        const confirm = scheduleDashboardExit(handoff, Date.now()+3000, res, () => {
          console.log(JSON.stringify({port,retained,sse,body,ms:performance.now()-start}));
          process.exit(0);
        });
        res.writeHead(200,{'Content-Type':'text/event-stream'});
        res.once('finish',()=>{sse=true;});
        setTimeout(()=>{retained=true;confirm();},30);
        setTimeout(()=>res.end('data: ok\\n\\n'),70);
        setTimeout(()=>pending.end('two'),process.argv[1]==='late'?1710:130);
      });
      server.listen(0,host); await once(server,'listening');
      const port=server.address().port;
      registerDashboard(server);
      const get=path=>http.get({host,port,path,agent:false});
      const [slow]=await once(get('/slow'),'response');
      slow.resume();
      get('/restart').on('response',res=>res.resume());
    `,[mode]);
    const status = JSON.parse(result.split('\n').at(-1)!);
    expect(await run(root, `
      const h=await takeDashboard(process.cwd(),host,Number(process.argv[1]));
      if(!h) throw new Error('listener missing');
      h.close();console.log('claimed');
    `,[String(status.port)])).toBe('claimed');
    expect(status).toMatchObject({ sse: true, retained: true, body: true });
    expect(status.ms).toBeGreaterThanOrEqual(mode === 'late' ? 1690 : 110);
    expect(status.ms).toBeLessThan(2800);
  });

  it('旧进程已退出，接班前没有代答，由同一监督者的新进程按原连接处理一次写请求',async()=>{
    const root=setup();
    const port=Number(await run(root,leave));
    const socket=createConnection(port,'127.0.0.1');
    socket.setTimeout(5000,()=>socket.destroy());
    let reply='';
    socket.on('data',part=>{reply+=part;});
    const closed=once(socket,'close');
    await once(socket,'connect');
    socket.write('POST /task HTTP/1.1\r\nHost: localhost\r\nConnection: close\r\nContent-Length: 3\r\n\r\nabc');
    expect(reply).toBe('');
    // The same user in another directory cannot take this port.
    expect(await takeDashboard(root,'127.0.0.1',port)).toBeUndefined();
    const count=await run(root,`
      const handle=await takeDashboard(process.cwd(),host,Number(process.argv[1]));
      if(!handle)throw new Error('missing listener');
      const parkedAt = dashboardParkedAt(handle);
      if (!(parkedAt > 0 && parkedAt <= Date.now() && Date.now() - parkedAt < 6000)) throw new Error('missing transfer clock');
      let count=0;
      const server=http.createServer(async(req,res)=>{
        count++;let data='';for await(const part of req)data+=part;
        res.end(req.method+' '+req.url+' '+data);
        server.close(()=>console.log(count));
      });
      server.listen(handle);
    `,[String(port)]);
    await closed;
    expect(count).toBe('1');
    expect(reply).toContain('200 OK');
    expect(reply).toContain('POST /task abc');
  });
  const leavePair = `
    const dashboard=http.createServer((_,res)=>res.end('old controller'));
    const worker=http.createServer((_,res)=>res.end('old preview'));
    dashboard.listen(0,host); await once(dashboard,'listening');
    worker.listen(0,host); await once(worker,'listening');
    const ports = [dashboard.address().port,worker.address().port];
    registerDashboard(dashboard);
    registerPreview(worker);
    const handoff=parkDashboard(process.cwd());
    if(!handoff) throw new Error('not parked');
    await handoff.listening;
    console.log(JSON.stringify(ports));
    process.exit(0);
  `;

  it('主控和预览均可在进程空窗收包，新进程按原端口只处理一次', async () => {
    const root=setup();
    const ports: number[]=JSON.parse(await run(root,leavePair));
    const replies=ports.map(()=> '');
    const pending = ports.map(async (port,i) => {
      const conn=createConnection(port,'127.0.0.1');
      conn.setTimeout(5000,()=>conn.destroy());
      conn.on('data',part=>{replies[i]+=part;});
      const closed=once(conn,'close');
      await once(conn,'connect');
      conn.write('POST /'+i+' HTTP/1.1\r\nHost: localhost\r\nConnection: close\r\nContent-Length: 3\r\n\r\nabc');
      return { closed };
    });
    const connections=await Promise.all(pending);
    expect(replies).toEqual(['','']);
    expect(await run(root,`
      const worker=await takePreview(process.cwd(),host,Number(process.argv[2]));
      const controller=await takeDashboard(process.cwd(),host,Number(process.argv[1]));
      if(!controller || !worker) throw new Error('lost a listener');
      let n=0;
      for(const [i,h] of [controller,worker].entries()) {
        const server=http.createServer(async(req,res)=>{
          const chunks=[];
          for await (const part of req) chunks.push(part);
          res.end(i+':'+req.method+':'+req.url+':'+Buffer.concat(chunks).toString());
          n++;
          server.close(()=>{ if(n===2) process.exitCode=0; });
        });
        server.listen(h);
      }
      process.on('exit',()=>console.log(n));
    `,ports.map(String))).toBe('2');
    await Promise.all(connections.map(c=>c.closed));
    expect(replies[0]).toContain('0:POST:/0:abc');
    expect(replies[1]).toContain('1:POST:/1:abc');
  });

  it.each(['legacy','wrong-bind','wrong-port'])('回滚或预览监听配置变化时释放旧端口且不影响主控 %s',async mode=>{
    const root=setup();
    const ports: number[]=JSON.parse(await run(root,leavePair));
    expect(await run(root,`
      const [master,port]=process.argv.slice(1,3).map(Number);
      const mode=process.argv[3];
      if(mode!=='legacy' && await takePreview(process.cwd(),mode==='wrong-bind'?'0.0.0.0':host,
          mode==='wrong-port'?master:port))throw new Error('accepted an incompatible worker');
      const h=await takeDashboard(process.cwd(),host,master);
      if(!h)throw new Error('missing dashboard');
      const server=http.createServer();
      server.listen(port,host);await once(server,'listening');
      h.close();server.close();console.log('bound');
    `,[...ports.map(String),mode])).toBe('bound');
  });

  it('已经接收的预览响应在控制台请求完成后仍有排空机会',async()=>{
    const root=setup();
    const result=await run(root,`
      const controller=http.createServer();
      let done=false;
      const worker=http.createServer((_,res)=>{
        const h=parkDashboard(process.cwd());
        if (!h)throw new Error('missing pair');
        res.once('finish',()=>{done=true;});
        setTimeout(()=>res.end('finished'),145);
        h.listening.then(()=>h(()=>{ console.log(JSON.stringify({ports,done}));process.exit(0); }));
      });
      controller.listen(0,host);await once(controller,'listening');
      worker.listen(0,host);await once(worker,'listening');
      const ports=[controller.address().port,worker.address().port];
      registerDashboard(controller);registerPreview(worker);
      http.get({host,port:ports[1],agent:false},r=>r.resume());
    `);
    const status=JSON.parse(result.split('\n').at(-1)!);
    await run(root,`
      const h=await takeDashboard(process.cwd(),host,Number(process.argv[1]));
      if(!h)throw new Error('missing dashboard');
      h.close();
    `,status.ports.map(String));
    expect(status.done).toBe(true);
  });

  it('进程按预览、主控顺序领取，预览交给 Worker 并单独记录接管，不盖主控时间',()=>{
    const code=readFileSync('src/index.ts','utf8');
    const preview=code.indexOf('await takePreview(');
    const dashboard=code.indexOf('await takeDashboard(');
    expect(preview).toBeGreaterThan(0);
    expect(dashboard).toBeGreaterThan(preview);
    const section=code.slice(code.indexOf('listenWithRetry(workerServer'),code.indexOf('// ── Always-on scheduler router'));
    expect(section).toContain('registerPreview(server)');
    expect(section).toContain('listener: previewListener');
    expect(section).not.toContain('recordDaemonReady');
  });

  it('预览交接路径被占用时保留原文件，控制台仍可接管', async () => {
    const root=setup();
    const dir=path.join(root,'.cds/listener');
    mkdirSync(dir,{recursive:true,mode:0o700});
    const marker=path.join(dir,process.pid+'.prev');
    writeFileSync(marker,'occupied');
    const ports: number[]=JSON.parse(await run(root,leavePair));
    expect(await run(root,`
      const [master,port]=process.argv.slice(1).map(Number);
      if(await takePreview(process.cwd(),host,port)) throw new Error('conflicting listener');
      const h=await takeDashboard(process.cwd(),host,master);
      if(!h)throw new Error('missing dashboard');
      const server=http.createServer();
      server.listen(port,host);await once(server,'listening');
      h.close();server.close();console.log('bound');
    `,ports.map(String))).toBe('bound');
    expect(readFileSync(marker,'utf8')).toBe('occupied');
  });

  it('监听范围或端口变化就丢弃旧句柄，可正常重新绑定',async()=>{
    const root=setup();
    // Make the sender hold its copy long enough to reproduce a preemption after sendmsg.
    const file=path.join(root,'dist/services/dashboard-handoff.js');
    const compiled=readFileSync(file,'utf8');
    const delayed=compiled.replace(/(peer\.sendmsg[^\n]+\n)/,'$1                    import time; time.sleep(0.15)\n');
    expect(delayed).not.toBe(compiled);
    writeFileSync(file,delayed);
    for(const mismatch of ['host','port']){
      const port=await run(root,leave);
      expect(await run(root,`
        const port=Number(process.argv[1]), changed=process.argv[2];
        const handle=await takeDashboard(process.cwd(),changed==='host'?'0.0.0.0':host, changed==='port'?port+1:port);
        if(handle)throw new Error('wrong bind');
        const server=http.createServer();
        server.listen(port,host);await once(server,'listening');server.close();
        console.log('rebound');
      `,[port,mismatch])).toBe('rebound');
    }
  });
  it('空目录、宽松权限或非套接字不会进入交接',async()=>{
    const root=setup();
    const take=()=>takeDashboard(root,'127.0.0.1',9900);
    expect(await take()).toBeUndefined();
    const dir=path.join(root,'.cds/listener');
    mkdirSync(dir,{recursive:true,mode:0o700});
    writeFileSync(path.join(dir,process.ppid+'.sock'),'');
    expect(await take()).toBeUndefined();
    chmodSync(dir,0o755);
    expect(await take()).toBeUndefined();
  });
});
