import { afterEach, expect, it, vi } from 'vitest';
import { plannedMasterExitCode } from '../../src/services/self-update-handoff.js';
import { spawn, type ChildProcess } from 'node:child_process';
import { once } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { setTimeout as pause } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';

const scripts = fileURLToPath(new URL('../../scripts/', import.meta.url));
const roots: string[] = [];
const supervisors: ChildProcess[] = [];

async function eventually<T>(read: () => T | undefined) {
  const until = Date.now() + 8000;
  while (Date.now() < until) {
    const value = read();
    if (value !== undefined) return value;
    await pause(30);
  }
  throw new Error('fixture timed out');
}

afterEach(async () => {
  vi.unstubAllEnvs();
  for (const proc of supervisors.splice(0)) {
    if (proc.exitCode !== null || proc.signalCode !== null) continue;
    const exited = once(proc, 'exit');
    proc.kill('SIGTERM');
    await exited;
  }
  for (const root of roots.splice(0)) fs.rmSync(root, { recursive: true, force: true });
});

it('只在支持交接协议的直属 supervisor 下为自更新选择快速交接码', () => {
  vi.stubEnv('CDS_MASTER_HANDOFF_PARENT_PID', undefined);
  expect(plannedMasterExitCode('api.self-update')).toBe(0);
  vi.stubEnv('CDS_MASTER_HANDOFF_PARENT_PID', String(process.ppid + 1));
  expect(plannedMasterExitCode('api.self-update')).toBe(0);
  vi.stubEnv('CDS_MASTER_HANDOFF_PARENT_PID', String(process.ppid));
  expect(plannedMasterExitCode('api.self-update')).toBe(process.ppid > 1 ? 85 : 0);
  for (const source of ['api.self-force-sync', 'api.self-restart']) expect(plannedMasterExitCode(source)).toBe(0);
});

it.runIf(process.platform === 'linux').each(['daemon', 'migrated'])(
  'reuses the real %s supervisor across a child exit and checks fresh routes', async mode => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cds-daemon-handoff-'));
    roots.push(root);
    const cds = path.join(root, 'cds'), state = path.join(cds, '.cds');
    for (const dir of [state, path.join(cds, 'dist'), path.join(cds, 'scripts')]) fs.mkdirSync(dir, { recursive: true });
    const alias = path.join(root, 'alias');
    fs.symlinkSync(cds, alias);
    const supervisor = path.join(alias, 'scripts/cds-supervisor.sh');
    fs.copyFileSync(path.join(scripts, 'cds-supervisor.sh'), supervisor);
    fs.writeFileSync(path.join(cds, 'dist/index.js'), `
      const fs = require('node:fs'), http = require('node:http');
      const read = f => fs.existsSync(f) && fs.readFileSync(f, 'utf8');
      const exitCode = (${plannedMasterExitCode.toString()})('api.self-update');
      const server = http.createServer(async (req, res) => {
        if (req.url === '/exit') { res.end('bye'); setTimeout(() => process.exit(exitCode), 20); return; }
        fs.appendFileSync('probed', process.pid + ':' + req.url + '\\n');
        if (read('pause-probe')) await new Promise(resolve => {
          const timer = setInterval(() => { if (!read('pause-probe')) { clearInterval(timer); resolve(); } }, 20);
        });
        const healthy = read('healthy') === String(process.pid);
        res.writeHead(healthy ? 200 : 503).end(JSON.stringify({ ok:healthy, checks:{ routesHttp:{ok:healthy} } }));
      });
      server.listen(Number(read('port')) || 0, '127.0.0.1', () => {
        fs.writeFileSync('port', String(server.address().port)); fs.writeFileSync('serving', String(process.pid));
      });
    `);
    const pidFile = path.join(state, 'cds.pid'), supFile = path.join(state, 'cds-supervisor.pid');
    const env: NodeJS.ProcessEnv = { PATH: process.env.PATH, CDS_NODE_BIN: process.execPath,
      CDS_REPO_ROOT: root, CDS_RUN_DIR: state };
    if (mode === 'migrated') env.CDS_RESTART_DELAY_SEC = '1';
    if (mode === 'daemon') Object.assign(env, { CDS_CHILD_PID_FILE: pidFile, CDS_SUPERVISOR_PID_FILE: supFile });
    const processOwner = spawn('bash', [supervisor, 'master'], { env, cwd: root, stdio: 'ignore' });
    supervisors.push(processOwner);
    const text = (file: string) => fs.existsSync(path.join(cds, file)) ? fs.readFileSync(path.join(cds, file), 'utf8') : undefined;
    const old = await eventually(() => text('serving'));
    const port = text('port')!;
    fs.writeFileSync(path.join(cds, 'healthy'), old);
    const observe = (caller: string) => {
      const child = spawn(process.execPath, [path.join(scripts, 'wait-supervised-master.mjs'), alias, supFile, pidFile, caller, port],
        { env, stdio: ['ignore', 'pipe', 'pipe'] });
      let output = '';
      child.stdout.on('data', data => { output += data; }); child.stderr.on('data', data => { output += data; });
      const result = once(child, 'exit').then(([code]) => ({ code, output }));
      return { child, result };
    };
    // A normal repeated daemon start may re-use a healthy current process.
    await expect(observe(String(process.pid)).result).resolves.toMatchObject({ code: 0, output: expect.stringContaining('PID:        ' + old) });
    fs.writeFileSync(path.join(cds, 'probed'), '');
    const handoff = observe(old);
    await pause(350);
    expect(handoff.child.exitCode).toBeNull();
    expect(text('probed')).toBe('');
    await fetch('http://127.0.0.1:' + port + '/exit');
    const fresh = await eventually(() => { const pid = text('serving'); return pid && pid !== old ? pid : undefined; });
    await eventually(() => text('probed')?.includes(fresh + ':/healthz?probe=routes') || undefined);
    expect(handoff.child.exitCode).toBeNull(); // the new child's deep probe still fails
    expect(text('.cds/logs/cds-master.log')).toMatch(mode === 'daemon'
      ? /child exited code=85,.*自更新交接，立即重启/ : /child exited code=0,.*1s 后重启/);
    fs.writeFileSync(path.join(cds, 'healthy'), fresh);
    const result = await handoff.result;
    expect(result).toEqual({ code: 0, output: expect.stringContaining('PID:        ' + fresh) });
    expect(result.output).toContain('Supervisor: ' + processOwner.pid);
    expect(fs.readFileSync(mode === 'daemon' ? supFile : path.join(state, 'cds-master.supervisor.pid'), 'utf8').trim()).toBe(String(processOwner.pid));
    if (mode === 'daemon') {
      fs.writeFileSync(path.join(cds, 'pause-probe'), '1');
      fs.writeFileSync(path.join(cds, 'probed'), '');
      const ambiguous = observe(old);
      await eventually(() => text('probed')?.includes(fresh) || undefined);
      const secondEnv = { ...env };
      delete secondEnv.CDS_CHILD_PID_FILE; delete secondEnv.CDS_SUPERVISOR_PID_FILE;
      const contender = spawn('bash', ['./cds-supervisor.sh', 'master'], { cwd: path.join(cds, 'scripts'), env: secondEnv, stdio: 'ignore' });
      supervisors.push(contender);
      await eventually(() => fs.existsSync(path.join(state, 'cds-master.pid')) || undefined);
      fs.unlinkSync(path.join(cds, 'pause-probe'));
      await expect(ambiguous.result).resolves.toMatchObject({ code: 1 });
    }
  }, 15000);

it.runIf(process.platform === 'linux').each([
  { code: 1, limit: 5, log: /child exited code=1,.*2s 后重启/ },
  { code: 85, limit: 1, log: /连续 1 次快速退出，熔断 1s/ },
])('异常退出退避和快速退出熔断优先于交接，code=$code', async ({ code, limit, log }) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cds-supervisor-delay-'));
  roots.push(root);
  const cds = path.join(root, 'cds');
  fs.mkdirSync(path.join(cds, 'dist'), { recursive: true });
  fs.writeFileSync(path.join(cds, 'dist/index.js'), `process.exit(${code});`);
  const logfile = path.join(root, 'supervisor.log');
  supervisors.push(spawn('bash', [path.join(scripts, 'cds-supervisor.sh'), 'master'], {
    cwd: root, stdio: 'ignore',
    env: { PATH: process.env.PATH, CDS_NODE_BIN: process.execPath, CDS_REPO_ROOT: root, CDS_LOG_FILE: logfile,
      CDS_RAPID_FAILURE_LIMIT: String(limit), CDS_CIRCUIT_BREAK_SEC: '1' },
  }));
  await eventually(() => fs.existsSync(logfile) && log.test(fs.readFileSync(logfile, 'utf8')) || undefined);
  expect(fs.readFileSync(logfile, 'utf8')).not.toContain('自更新交接，立即重启');
});
