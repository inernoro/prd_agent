import { afterEach, expect, it, vi } from 'vitest';
import { spawn, type ChildProcess } from 'node:child_process';
import { once } from 'node:events';
import fs from 'node:fs';
import { createConnection } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { setTimeout as pause } from 'node:timers/promises';
import { buildSync } from 'esbuild';
import { plannedMasterExitCode } from '../../src/services/self-update-handoff.js';

const roots: string[] = [];
const running = new Set<ChildProcess>();

afterEach(async () => {
  vi.unstubAllEnvs();
  for (const child of running) {
    if (child.exitCode === null && !child.signalCode) {
      const done = once(child, 'exit');
      child.kill('SIGTERM');
      await done;
    }
  }
  running.clear();
  for (const dir of roots.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

function fixture() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cds-unit-'));
  roots.push(dir);
  fs.mkdirSync(path.join(dir, 'scripts'));
  for (const f of ['exec_cds.sh', 'scripts/wait-supervised-master.mjs']) fs.copyFileSync(f, path.join(dir, f));
  fs.writeFileSync(path.join(dir, 'package.json'), '{"type":"module"}');
  buildSync({ entryPoints: ['src/services/dashboard-handoff.ts'], format: 'esm', platform: 'node',
    outfile: path.join(dir, 'dist/services/dashboard-handoff.js') });
  for (const [bin, script] of Object.entries({
    pnpm: 'echo "$*" >> installs; test ! -f fail',
    systemctl: 'echo "$*" >> ctl; exit 1',
  })) fs.writeFileSync(path.join(dir, bin), '#!/bin/sh\n' + script + '\n', { mode: 0o755 });
  const env = { PATH: dir + ':' + process.env.PATH };
  const start = () => {
    const p = spawn('bash', ['-c', 'export SYSTEMD_EXEC_PID=$$; exec bash "$PWD/exec_cds.sh" master-run'], {
      env, cwd: dir, timeout: 12000,
    });
    running.add(p);
    return p;
  };
  const read = (file: string) => fs.existsSync(path.join(dir, file)) ? fs.readFileSync(path.join(dir, file), 'utf8') : '';
  const write = (file: string, data: string) => fs.writeFileSync(path.join(dir, file), data);
  return { dir, start, read, write, env };
}

it('只对直属 systemd 托管进程的计划交接使用 85', () => {
  vi.stubEnv('CDS_MASTER_HANDOFF_PARENT_PID', undefined);
  vi.stubEnv('CDS_SYSTEMD_MASTER_PARENT_PID', String(process.ppid + 1));
  expect(plannedMasterExitCode('api.self-update')).toBe(0);
  vi.stubEnv('CDS_SYSTEMD_MASTER_PARENT_PID', String(process.ppid));
  for (const op of ['api.self-restart', 'api.self-update', 'api.self-force-sync']) {
    expect(plannedMasterExitCode(op)).toBe(process.ppid > 1 ? 85 : 0);
  }
  expect(plannedMasterExitCode('unexpected')).toBe(0);
});

it.runIf(process.platform === 'linux')('systemd 交接期间保留预览读请求和控制台写请求，新主控只接收一次并通过独立深度探针', async () => {
  const { start, read, write } = fixture();
  write('dist/index.js', `
    import fs from 'node:fs';
    import http from 'node:http';
    import { once } from 'node:events';
    import { spawn } from 'node:child_process';
    import { setTimeout as pause } from 'node:timers/promises';
    import { registerDashboard, registerPreview, parkDashboard, takeDashboard, takePreview } from './services/dashboard-handoff.js';
    const host = '127.0.0.1';
    if (!fs.existsSync('port')) {
      const server = http.createServer((req,res) => res.end('old'));
      server.listen(0, host); await once(server, 'listening');
      registerDashboard(server);
      const worker = http.createServer((req,res) => res.end('stale preview'));
      worker.listen(0, host); await once(worker, 'listening');
      registerPreview(worker);
      fs.writeFileSync('workerPort', String(worker.address().port));
      const port = server.address().port;
      fs.writeFileSync('port', String(port));
      spawn('bash', ['./exec_cds.sh','daemon'], {detached:true, stdio:'inherit',
        env: {...process.env, CDS_RESTART_FROM_MASTER_PID:String(process.pid), CDS_PORT:String(port), CDS_LISTEN_PORT:"1024"}
      }).unref();
      parkDashboard(process.cwd());
      await once(server, 'close');
      process.exit(85);
    }
    fs.writeFileSync('waiting', String(process.ppid));
    fs.writeFileSync('launcher', JSON.stringify([process.pid, process.env.CDS_MASTER_LAUNCH_TIMING]));
    while (!fs.existsSync('continue')) await pause(20);
    const preview = await takePreview(process.cwd(), host, Number(fs.readFileSync('workerPort','utf8')));
    if (!preview) process.exit(9);
    const handle = await takeDashboard(process.cwd(), host, Number(fs.readFileSync('port','utf8')));
    if (!handle) process.exit(8);
    const next = http.createServer(async(req,res) => {
      if(req.url === '/healthz?probe=routes') {
        fs.writeFileSync('checked', String(process.pid));
        return res.end(JSON.stringify({ok:true,checks:{routesHttp:{ok:true}}}));
      }
      let data=''; for await (const chunk of req) data += chunk;
      fs.appendFileSync('requests', req.method + ':' + data);
      res.end('new');
    });
    next.listen(handle);
    http.createServer((req,res) => {
      fs.appendFileSync('previewRequests', req.method + ' ' + req.url);
      res.setHeader('content-type', 'application/json');
      res.end(JSON.stringify({version:'unchanged'}));
    }).listen(preview);
  `);
  const proc = start();
  let logs = '';
  proc.stdout!.on('data', buf => { logs += buf; });
  proc.stderr!.on('data', buf => { logs += buf; });
  await vi.waitFor(() => expect(read('waiting'), logs).toBe(String(proc.pid)), { timeout: 6000 });
  const client = createConnection(Number(read('port')), '127.0.0.1');
  const closed = once(client, 'close');
  let body = '';
  client.on('data', chunk => { body += chunk; });
  await once(client, 'connect');
  client.write('POST /job HTTP/1.1\r\nHost: localhost\r\nContent-Length: 3\r\nConnection: close\r\n\r\none');
  const preview = createConnection(Number(read('workerPort')), '127.0.0.1');
  const previewClosed = once(preview, 'close');
  let version = '';
  preview.on('data', chunk => { version += chunk; });
  await once(preview, 'connect');
  preview.write('GET /api/version HTTP/1.1\r\nHost: preview.invalid\r\nConnection: close\r\n\r\n');
  await pause(40);
  expect(version).toBe('');
  expect(body).toBe('');
  write('continue', 'yes');
  await Promise.all([closed, previewClosed]);
  expect(version).toContain('200 OK');
  expect(version.endsWith('{"version":"unchanged"}')).toBe(true);
  expect(read('previewRequests')).toBe('GET /api/version');
  expect(body).toContain('200 OK');
  expect(body.endsWith('new')).toBe(true);
  await vi.waitFor(() => expect(logs).toContain('保活探针通过'), { timeout: 4500 });
  expect(read('requests')).toBe('POST:one');
  const [pid, timing] = JSON.parse(read('launcher'));
  const [owner, installStart, install, synced] = timing.split(':').map(Number);
  expect(owner).toBe(pid);
  expect(installStart).toBeGreaterThan(0);
  expect(install).toBeGreaterThanOrEqual(installStart);
  expect(synced).toBeGreaterThanOrEqual(install);
  expect(read('checked')).toMatch(/^\d+$/);
  expect(read('installs').trim().split('\n')).toHaveLength(2);
  expect(read('ctl')).not.toContain('restart');
  const stopped = once(proc, 'exit');
  proc.kill('SIGTERM');
  expect((await stopped)[0]).toBe(0);
}, 15000);

it.runIf(process.platform === 'linux')('非计划退出和依赖失败直接交还 systemd，无二次拉起', async () => {
  const { read, write, start } = fixture();
  write('dist/index.js', 'process.exit(23)');
  expect((await once(start(), 'exit'))[0]).toBe(23);
  write('fail', 'yes');
  expect((await once(start(), 'exit'))[0]).toBe(78);
  expect(read('installs').trim().split('\n')).toHaveLength(2);
});
