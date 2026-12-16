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
    import { parkDashboard,takeDashboard,registerDashboard,dashboardParkedAt } from './dist/services/dashboard-handoff.js';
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
