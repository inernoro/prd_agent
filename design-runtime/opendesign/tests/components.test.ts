// 部件测试：真实子进程的 daemon 监管、模型出口转发口、web-prototype 模板补丁、以及几条接线守卫。
import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import type { AddressInfo } from 'node:net';
import { afterEach, describe, expect, it } from 'vitest';

import { createDesignRuntime } from '../src/app.js';
import type { ServiceConfig } from '../src/config.js';
import { loadConfig } from '../src/config.js';
import { probeDaemonHealth } from '../src/engine/client.js';
import { OpenDesignDaemon, buildDaemonEnv, type DaemonExit } from '../src/engine/daemon.js';
import { isDeniedEgressAddress, startEgressRelay, type EgressRelay } from '../src/engine/egress-relay.js';
import {
  OPEN_DESIGN_PRESENTATION_SKILL_FILES,
  missingPresentationSkillSourceFiles,
  registerPresentationSkill,
} from '../src/engine/presentation-skill.js';
import { listDesignSystems } from '../src/engine/self-check.js';
import {
  prepareWebPrototypeResources,
} from '../src/engine/web-prototype.js';
import { OPEN_DESIGN_CODEX_VERSION, buildOpenDesignCodexConfig } from '../src/prompts.js';
import {
  probeBrowserQuality,
  resolveBrowserExecutablePath,
  summarizeBrowserWorkerFailure,
} from '../src/quality/browser-runner.js';
import { FIXTURES, waitFor } from './helpers.js';

const SERVICE_ROOT = path.resolve(__dirname, '..');
const cleanups: Array<() => Promise<void> | void> = [];

afterEach(async () => {
  while (cleanups.length) await cleanups.pop()!();
});

async function freePort(): Promise<number> {
  const server = net.createServer();
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = (server.address() as AddressInfo).port;
  await new Promise<void>((resolve) => server.close(() => resolve()));
  return port;
}

function tempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  cleanups.push(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

describe('OpenDesign daemon process supervision (real child process)', () => {
  it('kills processes the daemon left behind when it dies on its own', async () => {
    const root = tempDir('design-runtime-orphan-');
    const pidFile = path.join(root, 'grandchild.pid');
    // 「daemon」拉起一个同进程组的孙进程（相当于 Codex），然后自己挂着。
    const script = [
      "const { spawn } = require('node:child_process');",
      "const fs = require('node:fs');",
      "const g = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' });",
      `fs.writeFileSync(${JSON.stringify(pidFile)}, String(g.pid));`,
      'setInterval(() => {}, 1000);',
    ].join('\n');
    const daemon = new OpenDesignDaemon({
      command: [process.execPath, '-e', script],
      cwd: root,
      port: await freePort(),
      dataDir: path.join(root, 'data'),
      workspaceDir: path.join(root, 'workspace'),
      home: root,
      stopTimeoutMs: 2_000,
    });
    cleanups.push(() => daemon.stop());
    const exits: DaemonExit[] = [];
    daemon.onUnexpectedExit((exit) => exits.push(exit));
    await daemon.start();
    const grandchild = Number(await waitFor(() => (fs.existsSync(pidFile) ? fs.readFileSync(pidFile, 'utf8') || undefined : undefined), 'grandchild pid'));
    const alive = (pid: number) => { try { process.kill(pid, 0); return true; } catch { return false; } };
    cleanups.push(() => { if (alive(grandchild)) process.kill(grandchild, 'SIGKILL'); });
    expect(alive(grandchild)).toBe(true);

    process.kill(daemon.describe().pid!, 'SIGKILL');
    await waitFor(() => exits.length === 1, 'unexpected exit notification');
    await waitFor(() => !alive(grandchild) || undefined, 'orphaned grandchild to be killed');
    expect(alive(grandchild)).toBe(false);
  });

  it('starts with an explicit environment that never carries the service API key, and notices an unexpected death', async () => {
    const root = tempDir('design-runtime-daemon-');
    const envDump = path.join(root, 'env.json');
    const port = await freePort();
    process.env.DESIGN_RUNTIME_API_KEY = 'must-not-leak-into-the-engine';
    cleanups.push(() => { delete process.env.DESIGN_RUNTIME_API_KEY; });
    const daemon = new OpenDesignDaemon({
      command: [process.execPath, path.join(FIXTURES, 'fake-od-daemon.mjs'), envDump],
      cwd: root,
      port,
      dataDir: path.join(root, 'data'),
      workspaceDir: path.join(root, 'workspace'),
      home: root,
      stopTimeoutMs: 2_000,
    });
    cleanups.push(() => daemon.stop());
    const exits: DaemonExit[] = [];
    daemon.onUnexpectedExit((exit) => exits.push(exit));

    const handle = await daemon.start();
    const health = await waitFor(async () => {
      const probe = await probeDaemonHealth(fetch, handle.baseUrl, handle.apiToken, 500);
      return probe.ok ? probe : undefined;
    }, 'fake daemon health');
    expect(health?.version).toBe('0.21.1');
    const env = JSON.parse(fs.readFileSync(envDump, 'utf8')) as Record<string, string>;
    expect(env.OD_API_TOKEN).toBe(handle.apiToken);
    expect(env.MAP_CODEX_MODEL_TOKEN).toBe(handle.modelPlaceholderToken);
    expect(env.OD_BIND_HOST).toBe('127.0.0.1');
    expect(env.OD_CODEX_SANDBOX).toBe('danger-full-access');
    expect(env.DESIGN_RUNTIME_API_KEY).toBeUndefined();
    expect(Object.values(env)).not.toContain('must-not-leak-into-the-engine');

    // 进程自己死掉（这里用 SIGKILL 模拟）：监听者收到「非本服务发起」的退出。
    const pid = daemon.describe().pid!;
    process.kill(pid, 'SIGKILL');
    await waitFor(() => exits.length === 1, 'unexpected exit notification');
    expect(exits[0]).toMatchObject({ intentional: false, signal: 'SIGKILL' });
    expect(daemon.describe().running).toBe(false);
    expect(daemon.current()).toBeNull();

    // 主动停止不算意外退出。
    await daemon.start();
    await daemon.stop();
    expect(exits).toHaveLength(1);
    expect(daemon.describe().lastExit?.intentional).toBe(true);
  });

  it('wires a dead engine into capabilities and recovers through a clean restart', async () => {
    const root = tempDir('design-runtime-supervised-');
    const config: ServiceConfig = {
      ...loadConfig({}),
      apiKey: 'k',
      workspaceDir: path.join(root, 'workspace'),
      odDataDir: path.join(root, 'od'),
      templatesDir: path.join(root, 'templates'),
      outputDir: path.join(root, 'output'),
      webPrototypeSourceDir: path.join(FIXTURES, 'web-prototype'),
      designSystemsDir: path.join(FIXTURES, 'design-systems'),
      odPort: await freePort(),
      odCommand: [process.execPath, path.join(FIXTURES, 'fake-od-daemon.mjs')],
      odCwd: root,
      engineHome: root,
      engineUid: undefined,
      engineGid: undefined,
      egressPort: 0,
    };
    const runtime = await createDesignRuntime(config, {
      pollIntervalMs: 20,
      log: () => undefined,
      selfCheck: { codexVersion: `codex-cli ${OPEN_DESIGN_CODEX_VERSION}`, codexMatches: true, codexObservation: '', missingSkillFiles: [], designSystems: [] },
    });
    await new Promise<void>((resolve) => runtime.server.listen(0, '127.0.0.1', resolve));
    const base = `http://127.0.0.1:${(runtime.server.address() as AddressInfo).port}`;
    cleanups.push(() => runtime.shutdown());
    await runtime.start();
    const healthy = await (await fetch(`${base}/v1/capabilities`)).json();
    expect(healthy).toMatchObject({ healthy: true, engineVersion: '0.21.1', state: 'idle' });

    process.kill(runtime.lifecycle.daemon.describe().pid!, 'SIGKILL');
    // 死掉之后到重新拉起之前，能力接口必须如实报不健康，不能静默。
    const during = await waitFor(async () => {
      const body = await (await fetch(`${base}/v1/capabilities`)).json();
      return body.healthy === false ? body : undefined;
    }, 'capabilities to report the dead engine');
    expect(['engine_restarting', 'engine_unhealthy']).toContain(during.reason.code);
    expect(during.reason.message.startsWith('OpenDesign 引擎进程')).toBe(true);
    const recovered = await waitFor(async () => {
      const body = await (await fetch(`${base}/v1/capabilities`)).json();
      return body.healthy === true ? body : undefined;
    }, 'engine recovery');
    expect(recovered.engineProcess.unexpectedExitsInLast10Minutes).toBe(1);
  });

  it('builds the daemon environment from an explicit list only', () => {
    const env = buildDaemonEnv({
      port: 7456, dataDir: '/app/.od', workspaceDir: '/workspace', apiToken: 't', modelPlaceholderToken: 'p', home: '/home/open-design', path: '/usr/bin',
    });
    expect(Object.keys(env).sort()).toEqual([
      'HOME', 'MAP_CODEX_MODEL_TOKEN', 'NODE_ENV', 'NODE_OPTIONS', 'OD_API_TOKEN', 'OD_BIND_HOST', 'OD_CODEX_SANDBOX',
      'OD_DATA_DIR', 'OD_PORT', 'OD_SANDBOX_IMPORT_ALLOWED_ROOTS', 'OD_SANDBOX_MODE', 'OD_WEB_PORT', 'PATH',
    ]);
  });
});

describe('model egress relay', () => {
  let upstream: http.Server | undefined;
  let relay: EgressRelay | undefined;

  afterEach(async () => {
    await relay?.close();
    await new Promise<void>((resolve) => (upstream ? upstream.close(() => resolve()) : resolve()));
    relay = undefined;
    upstream = undefined;
  });

  async function startUpstream(): Promise<{ origin: string; seen: Array<{ url: string; headers: http.IncomingHttpHeaders }> }> {
    const seen: Array<{ url: string; headers: http.IncomingHttpHeaders }> = [];
    upstream = http.createServer((req, res) => {
      seen.push({ url: req.url || '', headers: req.headers });
      if (req.headers['x-test-redirect'] === '1') {
        res.writeHead(302, { Location: 'http://169.254.169.254/' });
        res.end();
        return;
      }
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end('{"ok":true}');
    });
    await new Promise<void>((resolve) => upstream!.listen(0, '127.0.0.1', resolve));
    return { origin: `http://127.0.0.1:${(upstream.address() as AddressInfo).port}`, seen };
  }

  it('swaps the placeholder for the task grant, strips caller credentials and overwrites gateway identity', async () => {
    const { origin, seen } = await startUpstream();
    relay = await startEgressRelay({
      modelBaseUrl: `${origin}/api/design-artifacts/runtime/run-1/llm/v1`,
      modelGatewayCredential: 'real-map-ticket',
      relayClientToken: 'placeholder',
      port: 0,
      sourceSystem: 'map',
      appCallerCode: 'prd-agent-web.web-hosting.generate-html::chat',
      userId: 'user-1',
      runId: 'run-1',
      // 上游在回环地址上只因为这是测试；默认判据会拒绝它（见下一条用例）。
      isDeniedAddress: () => false,
    });
    expect(relay.proxiedBaseUrl).toBe(`http://127.0.0.1:${relay.port}/api/design-artifacts/runtime/run-1/llm/v1`);
    const ok = await fetch(`${relay.proxiedBaseUrl}/responses`, {
      method: 'POST',
      headers: {
        Authorization: 'Bearer placeholder', Cookie: 'session=1', 'X-Api-Key': 'caller-key', 'Content-Type': 'application/json',
        'X-Gateway-Source': 'spoofed', 'X-Gateway-App-Caller': 'spoofed', 'X-Gateway-User-Id': 'spoofed', 'X-Gateway-Run-Id': 'spoofed',
      },
      body: '{}',
    });
    expect(ok.status).toBe(200);
    expect(seen[0].headers.authorization).toBe('Bearer real-map-ticket');
    expect(seen[0].headers.cookie).toBeUndefined();
    expect(seen[0].headers['x-api-key']).toBeUndefined();
    expect(seen[0].headers['x-gateway-source']).toBe('map');
    expect(seen[0].headers['x-gateway-app-caller']).toBe('prd-agent-web.web-hosting.generate-html::chat');
    expect(seen[0].headers['x-gateway-user-id']).toBe('user-1');
    expect(seen[0].headers['x-gateway-run-id']).toBe('run-1');
    expect((await fetch(`${relay.proxiedBaseUrl}/responses`, { method: 'POST', headers: { Authorization: 'Bearer wrong' } })).status).toBe(401);
    expect((await fetch(`${relay.proxiedBaseUrl}/chat/completions`, { method: 'POST', headers: { Authorization: 'Bearer placeholder' } })).status).toBe(403);
    expect((await fetch(`${relay.proxiedBaseUrl}/responses`, { method: 'GET', headers: { Authorization: 'Bearer placeholder' } })).status).toBe(403);
    expect((await fetch(`http://127.0.0.1:${relay.port}/other/path`, { headers: { Authorization: 'Bearer placeholder' } })).status).toBe(403);
    expect((await fetch(`${relay.proxiedBaseUrl}/x`, { method: 'DELETE', headers: { Authorization: 'Bearer placeholder' } })).status).toBe(403);
    expect((await fetch(`${relay.proxiedBaseUrl}/responses`, {
      method: 'POST', headers: { Authorization: 'Bearer placeholder', 'X-Test-Redirect': '1' }, redirect: 'manual',
    })).status).toBe(502);
    expect((await fetch(`http://127.0.0.1:${relay.port}/__health`)).status).toBe(204);
  });

  it('allows only an explicitly trusted private HTTP model target', async () => {
    await expect(startEgressRelay({
      modelBaseUrl: 'http://10.0.0.8/gw/v1',
      modelGatewayCredential: 'task-grant',
      relayClientToken: 'placeholder',
      port: 0,
    })).rejects.toThrow('modelBaseUrl must use HTTPS outside local tests');

    relay = await startEgressRelay({
      modelBaseUrl: 'http://10.0.0.8/gw/v1',
      modelGatewayCredential: 'task-grant',
      relayClientToken: 'placeholder',
      port: 0,
      allowPrivateTarget: true,
    });
    expect(relay.proxiedBaseUrl).toBe(`http://127.0.0.1:${relay.port}/gw/v1`);
  });

  it('keeps the first Responses refusal intact and stops billing retries only for that film run', async () => {
    const event = 'event: response.failed\r\ndata: {"type":"response.failed",\r\ndata: "response":{"error":{"type":"insufficient_quota","code":"credit_balance_exhausted"}}}\r\n\r\n';
    let calls = 0;
    upstream = http.createServer((_req, res) => {
      calls++;
      res.writeHead(200, { 'Content-Type': 'text/event-stream; charset=utf-8' });
      res.write(event.slice(0, -16));
      setTimeout(() => res.end(event.slice(-16)), 5);
    });
    await new Promise<void>(resolve => upstream!.listen(0, '127.0.0.1', resolve));
    const options = {
      modelBaseUrl: `http://127.0.0.1:${(upstream.address() as AddressInfo).port}/gw/v1`,
      modelGatewayCredential: 'ticket', relayClientToken: 'placeholder', port: 0, isDeniedAddress: () => false,
      sourceSystem: 'map', runId: 'film-1', browserFilm: true,
    };
    const send = () => fetch(`${relay!.proxiedBaseUrl}/responses`, {
      method: 'POST', headers: { Authorization: 'Bearer placeholder' }, body: '{}',
    });
    relay = await startEgressRelay(options);
    expect(await (await send()).text()).toBe(event);
    for (let n = 0; n < 5; n++) {
      const refused = await send();
      expect(refused.status).toBe(402);
      expect(await refused.json()).toMatchObject({ error: { code: 'credit_balance_exhausted' } });
    }
    expect(calls).toBe(1);
    await relay.close();
    relay = await startEgressRelay({ ...options, runId: 'film-2' });
    expect(await (await send()).text()).toBe(event);
    await relay.close();
    relay = await startEgressRelay({ ...options, runId: 'page', browserFilm: false });
    for (let n = 0; n < 2; n++) expect(await (await send()).text()).toBe(event);
    expect(calls).toBe(4);
  });

  it('leaves temporary failures, oversized frames and billing text in model output retryable', async () => {
    const code = 'insufficient_balance';
    const authRejections: string[] = [];
    const events = [
      'data: {"type":"response.output_text.delta","delta":"insufficient_balance","error":{"code":"insufficient_balance"}}',
      'data: {"type":"response.completed","response":{"status":"completed","error":{"code":"insufficient_balance"}}}',
      'data: {"type":"response.failed","response":{"error":{"code":"rate_limit_exceeded"}}}',
      'data: {"type":"response.failed","response":{"error":{"code":"insufficient_balance"}}}\ndata: corrupt',
      ':' + 'a'.repeat(70000) + '\ndata: {"type":"error","error":{"code":"insufficient_balance"}}',
    ].join('\n\n') + '\n\n';
    let calls = 0;
    upstream = http.createServer((_req, res) => {
      if (++calls === 1) {
        res.writeHead(200, { 'Content-Type': 'text/event-stream' });
        res.end(events);
      } else {
        res.writeHead(calls === 2 ? 429 : 403, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: { code: calls === 2 ? 'rate_limit_exceeded' : code, message: code } }));
      }
    });
    await new Promise<void>(resolve => upstream!.listen(0, '127.0.0.1', resolve));
    relay = await startEgressRelay({
      modelBaseUrl: `http://127.0.0.1:${(upstream.address() as AddressInfo).port}/gw/v1`,
      modelGatewayCredential: 'ticket', relayClientToken: 'placeholder', port: 0, isDeniedAddress: () => false,
      sourceSystem: 'map', runId: 'film', browserFilm: true,
      onTerminalGatewayRejection: ({ errorCode }) => authRejections.push(errorCode),
    });
    for (const status of [200, 429, 403, 402]) {
      const response = await fetch(`${relay.proxiedBaseUrl}/responses`, {
        method: 'POST', headers: { Authorization: 'Bearer placeholder' }, body: '{}',
      });
      expect(response.status).toBe(status);
      if (status === 403) {
        expect(await response.json()).toEqual({ error: { code, message: code } });
      } else if (status === 402) {
        expect(await response.json()).toMatchObject({ error: { code, type: 'insufficient_quota' } });
      } else {
        await response.text();
      }
    }
    expect(calls).toBe(3);
    expect(authRejections).toEqual([]);
  });

  it('closes the downstream stream as soon as the upstream drops mid-response', async () => {
    upstream = http.createServer((_req, res) => {
      res.writeHead(200, { 'Content-Type': 'text/event-stream' });
      res.write('data: first\n\n');
      // 发完一段就把连接硬掐掉，模拟 MAP 重启或网络中断。
      setTimeout(() => res.socket?.destroy(), 50);
    });
    await new Promise<void>((resolve) => upstream!.listen(0, '127.0.0.1', resolve));
    const origin = `http://127.0.0.1:${(upstream.address() as AddressInfo).port}`;
    relay = await startEgressRelay({
      modelBaseUrl: `${origin}/llm/v1`,
      modelGatewayCredential: 'real-map-ticket',
      relayClientToken: 'placeholder',
      port: 0,
      isDeniedAddress: () => false,
    });
    const startedAt = Date.now();
    const response = await fetch(`${relay.proxiedBaseUrl}/responses`, { method: 'POST', headers: { Authorization: 'Bearer placeholder' }, body: '{}' });
    expect(response.status).toBe(200);
    // 下游必须很快看到中断（读流抛错），而不是等 90 秒超时。
    await expect(response.text()).rejects.toThrow();
    expect(Date.now() - startedAt).toBeLessThan(5000);
  });

  it('tears down the upstream call as soon as the downstream caller disconnects', async () => {
    let upstreamClosedAt = 0;
    upstream = http.createServer((req, res) => {
      res.writeHead(200, { 'Content-Type': 'text/event-stream' });
      res.write('data: first\n\n');
      // 模拟一次长流式模型调用：一直不结束，看中继会不会在下游断开时替我们掐掉它。
      req.socket.on('close', () => { upstreamClosedAt = Date.now(); });
    });
    await new Promise<void>((resolve) => upstream!.listen(0, '127.0.0.1', resolve));
    const origin = `http://127.0.0.1:${(upstream.address() as AddressInfo).port}`;
    relay = await startEgressRelay({
      modelBaseUrl: `${origin}/llm/v1`,
      modelGatewayCredential: 'real-map-ticket',
      relayClientToken: 'placeholder',
      port: 0,
      isDeniedAddress: () => false,
    });
    const controller = new AbortController();
    const response = await fetch(`${relay.proxiedBaseUrl}/responses`, {
      method: 'POST', headers: { Authorization: 'Bearer placeholder' }, body: '{}', signal: controller.signal,
    });
    expect(response.status).toBe(200);
    const abortedAt = Date.now();
    controller.abort();
    await waitFor(() => upstreamClosedAt > 0 || undefined, 'upstream closed after downstream abort', 5000);
    expect(upstreamClosedAt - abortedAt).toBeLessThan(5000);
  });

  it('refuses to forward to private, loopback, link-local or metadata addresses by default', async () => {
    const { origin, seen } = await startUpstream();
    relay = await startEgressRelay({
      modelBaseUrl: `${origin}/llm/v1`,
      modelGatewayCredential: 'real-map-ticket',
      relayClientToken: 'placeholder',
      port: 0,
    });
    const response = await fetch(`${relay.proxiedBaseUrl}/responses`, { method: 'POST', headers: { Authorization: 'Bearer placeholder' }, body: '{}' });
    expect(response.status).toBe(502);
    expect(seen).toHaveLength(0);
    for (const address of ['127.0.0.1', '10.1.2.3', '172.17.0.2', '192.168.1.1', '169.254.169.254', '::1', '::ffff:10.0.0.1', 'fd00::1', 'not-an-ip']) {
      expect(isDeniedEgressAddress(address), address).toBe(true);
    }
    for (const address of ['8.8.8.8', '1.1.1.1', '2606:4700:4700::1111']) {
      expect(isDeniedEgressAddress(address), address).toBe(false);
    }
  });

  it('latches deterministic gateway task/lease 403 rejections and short-circuits SDK retry bursts locally', async () => {
    const seen: string[] = [];
    const terminalBody = JSON.stringify({
      error: {
        code: 'TASK_EXECUTION_LEASE_INVALID',
        message: '当前任务执行租约已失效或属于其他执行实例。',
      },
    });
    upstream = http.createServer((req, res) => {
      seen.push(req.url || '');
      res.writeHead(403, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(terminalBody);
    });
    await new Promise<void>((resolve) => upstream!.listen(0, '127.0.0.1', resolve));
    const origin = `http://127.0.0.1:${(upstream.address() as AddressInfo).port}`;

    const notifications: Array<{ statusCode: number; errorCode: string }> = [];
    relay = await startEgressRelay({
      modelBaseUrl: `${origin}/llm/v1`,
      modelGatewayCredential: 'expired-lease-ticket',
      relayClientToken: 'placeholder',
      port: 0,
      isDeniedAddress: () => false,
      onTerminalGatewayRejection: (info) => notifications.push(info),
    });

    for (let attempt = 1; attempt <= 6; attempt++) {
      const response = await fetch(`${relay.proxiedBaseUrl}/responses`, {
        method: 'POST',
        headers: { Authorization: 'Bearer placeholder', 'Content-Type': 'application/json' },
        body: JSON.stringify({ input: `attempt-${attempt}` }),
      });
      expect(response.status).toBe(403);
      expect(await response.text()).toBe(terminalBody);
      if (attempt === 1) {
        expect(response.headers.get('x-egress-terminal-shortcircuit')).toBeNull();
      } else {
        expect(response.headers.get('x-egress-terminal-shortcircuit')).toBe('TASK_EXECUTION_LEASE_INVALID');
      }
    }

    expect(seen).toHaveLength(1);
    expect(notifications).toEqual([{ statusCode: 403, errorCode: 'TASK_EXECUTION_LEASE_INVALID' }]);
  });

  it('latches deterministic 403 GATEWAY_RUNTIME_GRANT_* rejections while passing 429 and 503 runtime grant responses through', async () => {
    let calls = 0;
    const terminalGrantBody = JSON.stringify({
      error: {
        code: 'GATEWAY_RUNTIME_GRANT_SCOPE_DENIED',
        message: 'runtime grant does not allow this request',
      },
    });
    upstream = http.createServer((_req, res) => {
      calls += 1;
      if (calls === 1) {
        res.writeHead(429, { 'Content-Type': 'application/json' });
        res.end('{"error":{"code":"GATEWAY_RUNTIME_GRANT_EXHAUSTED","message":"runtime grant call limit exceeded"}}');
        return;
      }
      if (calls === 2) {
        res.writeHead(503, { 'Content-Type': 'application/json' });
        res.end('{"error":{"code":"GATEWAY_RUNTIME_GRANT_ADMISSION_UNAVAILABLE","message":"temporarily unavailable"}}');
        return;
      }
      res.writeHead(403, { 'Content-Type': 'application/json' });
      res.end(terminalGrantBody);
    });
    await new Promise<void>((resolve) => upstream!.listen(0, '127.0.0.1', resolve));
    const origin = `http://127.0.0.1:${(upstream.address() as AddressInfo).port}`;

    const notifications: Array<{ statusCode: number; errorCode: string }> = [];
    relay = await startEgressRelay({
      modelBaseUrl: `${origin}/llm/v1`,
      modelGatewayCredential: 'runtime-grant-ticket',
      relayClientToken: 'placeholder',
      port: 0,
      isDeniedAddress: () => false,
      onTerminalGatewayRejection: (info) => notifications.push(info),
    });

    const r429 = await fetch(`${relay.proxiedBaseUrl}/responses`, {
      method: 'POST',
      headers: { Authorization: 'Bearer placeholder', 'Content-Type': 'application/json' },
      body: '{}',
    });
    expect(r429.status).toBe(429);
    expect(r429.headers.get('x-egress-terminal-shortcircuit')).toBeNull();

    const r503 = await fetch(`${relay.proxiedBaseUrl}/responses`, {
      method: 'POST',
      headers: { Authorization: 'Bearer placeholder', 'Content-Type': 'application/json' },
      body: '{}',
    });
    expect(r503.status).toBe(503);
    expect(r503.headers.get('x-egress-terminal-shortcircuit')).toBeNull();
    expect(notifications).toEqual([]);

    const r403First = await fetch(`${relay.proxiedBaseUrl}/responses`, {
      method: 'POST',
      headers: { Authorization: 'Bearer placeholder', 'Content-Type': 'application/json' },
      body: '{}',
    });
    expect(r403First.status).toBe(403);
    expect(await r403First.text()).toBe(terminalGrantBody);
    expect(r403First.headers.get('x-egress-terminal-shortcircuit')).toBeNull();

    const r403Replay = await fetch(`${relay.proxiedBaseUrl}/responses`, {
      method: 'POST',
      headers: { Authorization: 'Bearer placeholder', 'Content-Type': 'application/json' },
      body: '{}',
    });
    expect(r403Replay.status).toBe(403);
    expect(await r403Replay.text()).toBe(terminalGrantBody);
    expect(r403Replay.headers.get('x-egress-terminal-shortcircuit')).toBe('GATEWAY_RUNTIME_GRANT_SCOPE_DENIED');

    expect(calls).toBe(3);
    expect(notifications).toEqual([{ statusCode: 403, errorCode: 'GATEWAY_RUNTIME_GRANT_SCOPE_DENIED' }]);
  });

  it('does not latch non-terminal 403 responses without a gateway terminal auth code', async () => {
    let calls = 0;
    upstream = http.createServer((_req, res) => {
      calls += 1;
      if (calls === 1) {
        res.writeHead(403, { 'Content-Type': 'application/json' });
        res.end('{"error":{"code":"CONTENT_FILTER_DENIED","message":"policy"}}');
        return;
      }
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end('{"ok":true}');
    });
    await new Promise<void>((resolve) => upstream!.listen(0, '127.0.0.1', resolve));
    const origin = `http://127.0.0.1:${(upstream.address() as AddressInfo).port}`;

    const notifications: Array<{ statusCode: number; errorCode: string }> = [];
    relay = await startEgressRelay({
      modelBaseUrl: `${origin}/llm/v1`,
      modelGatewayCredential: 'real-map-ticket',
      relayClientToken: 'placeholder',
      port: 0,
      isDeniedAddress: () => false,
      sourceSystem: 'map', runId: 'film-policy', browserFilm: true,
      onTerminalGatewayRejection: (info) => notifications.push(info),
    });

    const first = await fetch(`${relay.proxiedBaseUrl}/responses`, {
      method: 'POST',
      headers: { Authorization: 'Bearer placeholder', 'Content-Type': 'application/json' },
      body: '{}',
    });
    expect(first.status).toBe(403);

    const second = await fetch(`${relay.proxiedBaseUrl}/responses`, {
      method: 'POST',
      headers: { Authorization: 'Bearer placeholder', 'Content-Type': 'application/json' },
      body: '{}',
    });
    expect(second.status).toBe(200);
    expect(calls).toBe(2);
    expect(notifications).toEqual([]);
  });

  it('streams oversized (> 16 KiB) non-terminal 403 responses intact without truncating or hanging Content-Length', async () => {
    const largeDetail = 'x'.repeat(24 * 1024);
    const largePayload = JSON.stringify({
      error: {
        code: 'UPSTREAM_VERBOSE_POLICY_REJECTION',
        detail: largeDetail,
      },
    });
    const payloadBuf = Buffer.from(largePayload, 'utf8');
    expect(payloadBuf.length).toBeGreaterThan(16 * 1024);

    upstream = http.createServer((_req, res) => {
      res.writeHead(403, {
        'Content-Type': 'application/json; charset=utf-8',
        'Content-Length': String(payloadBuf.length),
      });
      res.write(payloadBuf.subarray(0, 8192));
      res.write(payloadBuf.subarray(8192, 18000));
      res.end(payloadBuf.subarray(18000));
    });
    await new Promise<void>((resolve) => upstream!.listen(0, '127.0.0.1', resolve));
    const origin = `http://127.0.0.1:${(upstream.address() as AddressInfo).port}`;

    const notifications: Array<{ statusCode: number; errorCode: string }> = [];
    relay = await startEgressRelay({
      modelBaseUrl: `${origin}/llm/v1`,
      modelGatewayCredential: 'real-map-ticket',
      relayClientToken: 'placeholder',
      port: 0,
      isDeniedAddress: () => false,
      onTerminalGatewayRejection: (info) => notifications.push(info),
    });

    const resp = await fetch(`${relay.proxiedBaseUrl}/responses`, {
      method: 'POST',
      headers: { Authorization: 'Bearer placeholder', 'Content-Type': 'application/json' },
      body: '{}',
    });
    expect(resp.status).toBe(403);
    expect(await resp.text()).toBe(largePayload);
    expect(notifications).toEqual([]);
  });
});

describe('web-prototype template preparation', () => {
  const read = (relative: string) => fs.readFileSync(path.join(FIXTURES, 'web-prototype', relative), 'utf8');

  it('copies both native skill copies byte-for-byte and fails closed when a resource is missing', () => {
    const root = tempDir('design-runtime-template-');
    const workspaceDir = path.join(root, 'workspace');
    fs.mkdirSync(workspaceDir);
    prepareWebPrototypeResources(
      { sourceDir: path.join(FIXTURES, 'web-prototype'), templatesDir: path.join(root, 'templates'), workspaceDir },
      () => undefined,
    );
    for (const copy of [path.join(root, 'templates/web-prototype'), path.join(workspaceDir, '.od-skills/web-prototype')]) {
      expect(fs.readFileSync(path.join(copy, 'assets/template.html'), 'utf8')).toBe(read('assets/template.html'));
    }
    // 新建页面不种 index.html。
    expect(fs.existsSync(path.join(workspaceDir, 'index.html'))).toBe(false);

    const broken = tempDir('design-runtime-template-broken-');
    fs.cpSync(path.join(FIXTURES, 'web-prototype'), path.join(broken, 'source'), { recursive: true });
    fs.rmSync(path.join(broken, 'source/references/checklist.md'));
    fs.mkdirSync(path.join(broken, 'workspace'));
    expect(() => prepareWebPrototypeResources(
      { sourceDir: path.join(broken, 'source'), templatesDir: path.join(broken, 'templates'), workspaceDir: path.join(broken, 'workspace') },
      () => undefined,
    )).toThrow(expect.objectContaining({ code: 'workspace_design_template_init_failed' }));
  });

  it('lists only real design systems', () => {
    expect(listDesignSystems(path.join(FIXTURES, 'design-systems'))).toEqual(['default', 'editorial']);
    expect(listDesignSystems(path.join(FIXTURES, 'does-not-exist'))).toEqual([]);
  });
});

describe('presentation skill registration', () => {
  function makeSource(root: string, name = 'magazine-web-ppt') {
    const source = path.join(root, 'source');
    for (const relative of OPEN_DESIGN_PRESENTATION_SKILL_FILES) {
      const target = path.join(source, relative);
      fs.mkdirSync(path.dirname(target), { recursive: true });
      fs.writeFileSync(target, relative === 'SKILL.md' ? `---\nname: ${name}\n---\n` : relative);
    }
    return source;
  }

  it('registers the complete official bundle byte-for-byte and rejects a wrong registry name', () => {
    const root = tempDir('design-runtime-presentation-skill-');
    const source = makeSource(root);
    registerPresentationSkill({ sourceDir: source, templatesDir: path.join(root, 'templates') }, () => undefined);
    const target = path.join(root, 'templates', 'guizang-ppt');
    expect(missingPresentationSkillSourceFiles(target)).toEqual([]);
    for (const relative of OPEN_DESIGN_PRESENTATION_SKILL_FILES) {
      expect(fs.readFileSync(path.join(target, relative))).toEqual(fs.readFileSync(path.join(source, relative)));
    }

    const wrong = tempDir('design-runtime-presentation-skill-wrong-');
    const wrongSource = makeSource(wrong, 'guizang-ppt');
    expect(() => registerPresentationSkill(
      { sourceDir: wrongSource, templatesDir: path.join(wrong, 'templates') },
      () => undefined,
    )).toThrow(expect.objectContaining({ code: 'workspace_design_template_init_failed' }));
  });
});

describe('wiring guards', () => {
  const executorSource = fs.readFileSync(path.join(SERVICE_ROOT, 'src/executor.ts'), 'utf8');

  // 伙伴侧传输的 origin 在任务提交时被钉死，但 fetch 默认跟随 3xx。唯一入口是 fetchPartnerTransfer；
  // 这条守卫盯的是「以后有人新写一处伙伴请求时绕过它」（形状 2 / 3）。搬迁自 CDS 的同名守卫。
  it('sends every MAP transfer through the single redirect-refusing entry', () => {
    const helper = executorSource.slice(executorSource.indexOf('private async fetchPartnerTransfer'));
    const body = helper.slice(0, helper.indexOf('\n  }\n'));
    expect(body).toContain("redirect: 'manual'");
    expect(body).toContain('workspace_transfer_redirect_rejected');
    const direct = executorSource.split('\n').filter((line) => line.includes('this.fetchImpl(')
      && !line.includes('this.fetchImpl(url, { ...init'));
    expect(direct).toEqual([]);
    const calls = executorSource.split('\n').filter((line) => line.includes('this.fetchPartnerTransfer('));
    expect(calls.some((line) => line.includes('inputPackageUrl'))).toBe(true);
    expect(calls.some((line) => line.includes('resultCommitUrl'))).toBe(true);
    expect(calls.some((line) => line.includes('previewUrl'))).toBe(true);
  });

  it('pins the native Codex runtime in the image and keeps MAP authority out of the configuration file', () => {
    const dockerfile = fs.readFileSync(path.join(SERVICE_ROOT, 'Dockerfile'), 'utf8');
    expect(dockerfile).toContain(`@openai/codex@${OPEN_DESIGN_CODEX_VERSION}`);
    expect(dockerfile).toContain('FROM ghcr.io/nexu-io/od:0.21.1');
    expect(dockerfile).toContain(`codex-cli ${OPEN_DESIGN_CODEX_VERSION}`);
    const notices = fs.readFileSync(path.join(SERVICE_ROOT, 'THIRD_PARTY_NOTICES.md'), 'utf8');
    expect(notices).toContain(`| Codex CLI | ${OPEN_DESIGN_CODEX_VERSION} |`);
    expect(notices).toContain(`/codex-${OPEN_DESIGN_CODEX_VERSION}.tgz`);
    const config = buildOpenDesignCodexConfig('http://127.0.0.1:8787/task/llm/v1', 'map-selected-model');
    expect(config).toContain('model = "map-selected-model"');
    expect(config).toContain('env_key = "MAP_CODEX_MODEL_TOKEN"');
    expect(config).toContain('wire_api = "responses"');
    expect(config).toContain('supports_websockets = false');
    expect(config).not.toMatch(/OPENAI_API_KEY|CODEX_API_KEY|chatgpt|api\.openai\.com/);
  });

  it('installs a reproducible Chromium and separates browser evidence from the root-only export directory', () => {
    const dockerfile = fs.readFileSync(path.join(SERVICE_ROOT, 'Dockerfile'), 'utf8');
    expect(dockerfile).toContain('DESIGN_RUNTIME_CHROMIUM_VERSION=158.0.8127.107');
    expect(dockerfile).toContain('DESIGN_RUNTIME_CHROMIUM_RELEASE=0');
    expect(dockerfile).toContain('apk add --no-cache chromium="${DESIGN_RUNTIME_CHROMIUM_VERSION}-r${DESIGN_RUNTIME_CHROMIUM_RELEASE}"');
    expect(dockerfile).toContain('DESIGN_RUNTIME_BROWSER_EXECUTABLE_PATH=/usr/bin/chromium-browser');
    expect(dockerfile).toContain('su open-design -s /bin/sh');
    expect(dockerfile).toContain('scripts/image-browser-smoke.mjs');
    const smoke = fs.readFileSync(path.join(SERVICE_ROOT, 'scripts/image-browser-smoke.mjs'), 'utf8');
    expect(smoke).toContain("browser.version() !== expectedVersion");
    expect(smoke).toContain("{ name: 'desktop', width: 1440, height: 900 }");
    expect(smoke).toContain("{ name: 'mobile', width: 390, height: 844 }");
    expect(dockerfile).toContain('mkdir -p /home/open-design');
    expect(dockerfile).toContain('chown open-design:open-design /home/open-design');
    expect(dockerfile).toContain('chmod 0700 /home/open-design');
    expect(dockerfile).toContain('chown open-design:open-design');
    expect(dockerfile).toContain('/var/lib/map-design-runtime/browser-quality');
    expect(dockerfile).toContain('chmod 0711 /var/lib/map-design-runtime');
    expect(dockerfile).toMatch(/chmod 0700 [^\n]*\/var\/lib\/map-design-runtime\/output \/var\/lib\/map-design-runtime\/browser-quality/);
  });

  it('uses the image-provided Chromium path without changing local Playwright tests', () => {
    expect(resolveBrowserExecutablePath({
      DESIGN_RUNTIME_BROWSER_EXECUTABLE_PATH: ' /usr/bin/chromium-browser ',
    })).toBe('/usr/bin/chromium-browser');
    expect(resolveBrowserExecutablePath({})).toContain('chromium');
  });

  it('rejects an image whose browser HOME is absent and keeps the Chromium crash reason', () => {
    const root = tempDir('design-runtime-browser-probe-');
    const browser = path.join(root, 'chromium');
    fs.writeFileSync(browser, 'binary');
    const missingHome = path.join(root, 'missing-home');
    expect(probeBrowserQuality({
      env: { DESIGN_RUNTIME_BROWSER_EXECUTABLE_PATH: browser },
      engineHome: missingHome,
      engineUid: process.getuid?.(),
      engineGid: process.getgid?.(),
    })).toMatchObject({
      ready: false,
      observation: expect.stringContaining('Browser HOME is missing or not writable'),
    });
    fs.mkdirSync(missingHome, { mode: 0o700 });
    expect(probeBrowserQuality({
      env: { DESIGN_RUNTIME_BROWSER_EXECUTABLE_PATH: browser },
      engineHome: missingHome,
      engineUid: process.getuid?.(),
      engineGid: process.getgid?.(),
    }).ready).toBe(true);

    const summary = summarizeBrowserWorkerFailure(new Error([
      'browserType.launch: Target page, context or browser has been closed',
      'Browser logs:',
      '[pid=716][err] chrome_crashpad_handler: --database is required',
      '[pid=716] <process did exit: exitCode=null, signal=SIGTRAP>',
    ].join('\n')));
    expect(summary).toContain('chrome_crashpad_handler: --database is required');
    expect(summary).toContain('signal=SIGTRAP');
  });

  it('keeps the production defaults on the layout the image provides', () => {
    const config = loadConfig({});
    expect(config).toMatchObject({
      port: 8093,
      apiKey: '',
      workspaceDir: '/workspace',
      odDataDir: '/app/.od',
      templatesDir: '/app/design-templates',
      webPrototypeSourceDir: '/app/plugins/_official/examples/web-prototype',
      presentationSkillSourceDir: '/app/plugins/_official/examples/guizang-ppt',
      odPort: 7456,
      odStartTimeoutSeconds: 180,
      egressPort: 8787,
      engineUid: 1001,
      engineGid: 1001,
    });
    expect(config.odCommand.slice(1)).toEqual(['apps/daemon/dist/cli.js', '--no-open']);
  });
});

describe('configured OpenDesign cold-start health deadline', () => {
  it('loads an explicit deadline and rejects invalid environment values', () => {
    expect(loadConfig({ DESIGN_RUNTIME_OD_START_TIMEOUT_SECONDS: '90' }).odStartTimeoutSeconds).toBe(90);
    for (const value of ['-1', '1.5', 'invalid']) {
      expect(() => loadConfig({ DESIGN_RUNTIME_OD_START_TIMEOUT_SECONDS: value }))
        .toThrow('DESIGN_RUNTIME_OD_START_TIMEOUT_SECONDS');
    }
  });

  it('uses the configured deadline in the actual lifecycle before a slow child becomes healthy', async () => {
    const root = tempDir('design-runtime-cold-deadline-');
    const script = [
      "const http = require('node:http');",
      'const started = Date.now();',
      "const server = http.createServer((req, res) => {",
      '  const healthy = Date.now() - started >= 12000;',
      "  res.writeHead(healthy ? 200 : 503, { 'Content-Type': 'application/json' });",
      '  res.end(JSON.stringify({ ok: healthy }));',
      '});',
      "server.listen(Number(process.env.OD_PORT), '127.0.0.1');",
      "process.on('SIGTERM', () => server.close(() => process.exit(0)));",
    ].join('\n');
    const config: ServiceConfig = {
      ...loadConfig({ DESIGN_RUNTIME_OD_START_TIMEOUT_SECONDS: '10' }),
      apiKey: 'cold-start-test-only',
      workspaceDir: path.join(root, 'workspace'),
      odDataDir: path.join(root, 'od'),
      templatesDir: path.join(root, 'templates'),
      outputDir: path.join(root, 'output'),
      webPrototypeSourceDir: path.join(FIXTURES, 'web-prototype'),
      presentationSkillSourceDir: path.join(FIXTURES, 'presentation-skill'),
      designSystemsDir: path.join(FIXTURES, 'design-systems'),
      odPort: await freePort(),
      odCommand: [process.execPath, '-e', script],
      odCwd: root,
      engineHome: root,
      engineUid: undefined,
      engineGid: undefined,
      egressPort: 0,
    };
    const runtime = await createDesignRuntime(config, {
      pollIntervalMs: 20,
      log: () => undefined,
      selfCheck: { codexVersion: `codex-cli ${OPEN_DESIGN_CODEX_VERSION}`, codexMatches: true, codexObservation: '', missingSkillFiles: [], designSystems: [] },
    });
    cleanups.push(() => runtime.shutdown());
    await expect(runtime.lifecycle.reset()).rejects.toMatchObject({ code: 'open_design_not_ready' });
  });
});

describe('task directory guard before recursive wipes', () => {
  it('refuses roots, broad system dirs, overlapping dirs and dirs containing protected paths', async () => {
    const { assertWipeableDirectories } = await import('../src/engine/lifecycle.js');
    const base = fs.mkdtempSync(path.join(os.tmpdir(), 'dr-wipe-'));
    const ok = {
      workspaceDir: path.join(base, 'workspace'),
      dataDir: path.join(base, 'od'),
      templatesDir: path.join(base, 'templates'),
      outputDir: path.join(base, 'output'),
    };
    expect(() => assertWipeableDirectories(ok, [path.join(base, 'code')])).not.toThrow();
    // 配置写错一个字：根、宽泛系统目录、相对路径
    expect(() => assertWipeableDirectories({ ...ok, workspaceDir: '/' })).toThrow(/根或宽泛/);
    expect(() => assertWipeableDirectories({ ...ok, dataDir: '/app' })).toThrow(/根或宽泛/);
    expect(() => assertWipeableDirectories({ ...ok, outputDir: 'relative/out' })).toThrow(/绝对路径/);
    // 两个目录相同或互相包含：清一个会连带另一个
    expect(() => assertWipeableDirectories({ ...ok, outputDir: ok.workspaceDir })).toThrow(/互相包含/);
    expect(() => assertWipeableDirectories({ ...ok, outputDir: path.join(ok.workspaceDir, 'out') })).toThrow(/互相包含/);
    // 包含服务自己的代码或只读资源
    expect(() => assertWipeableDirectories({ ...ok, templatesDir: path.join(base, 'shared') }, [path.join(base, 'shared', 'code')])).toThrow(/服务自己要读/);
    // 指向根的符号链接同样拒绝（按真实路径判）
    const link = path.join(base, 'link-to-root');
    fs.symlinkSync('/', link);
    expect(() => assertWipeableDirectories({ ...ok, workspaceDir: link })).toThrow(/根或宽泛/);
    fs.rmSync(base, { recursive: true, force: true });
  });
});
