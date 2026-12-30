import { createHash, createHmac, randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { AddressInfo } from 'node:net';
import { it, expect } from 'vitest';
import { createServer } from '../../src/server.js';
import { getWebhookNoiseStats } from '../../src/routes/github-webhook.js';
import { MockShellExecutor } from '../../src/services/shell-executor.js';
import { WorktreeService } from '../../src/services/worktree.js';
import { StateService } from '../../src/services/state.js';
import { flushAllJsonStateStores } from '../../src/infra/state-store/json-backing-store.js';
import { OffHostAuditLogSink } from '../../src/services/offhost-audit-log.js';
import { getHttpFixtureTrace, listenLoopbackFixture } from '../helpers/loopback-http-fixture.js';

it('只聚合验签成功、明确无动作的 CI 通知，外层中间件保留其余审计及离机校验', async () => {
  const temp = mkdtempSync(join(tmpdir(), 'cds-ci-audit-'));
  const secret = randomUUID();
  const stateService = new StateService(join(temp, 'state.json'), temp);
  stateService.load();
  const shell = new MockShellExecutor();
  const recorded: string[] = [], uploaded: string[] = [], calls: string[] = [];
  const bodies = new Map<string, Buffer>();
  const audit = new OffHostAuditLogSink({
    prefix: 'fixture',
    config: { endpoint: 'https://storage.invalid', bucket: 'audit', prefix: 'fixture',
      accessKeyId: 'fixture', secretAccessKey: randomUUID() },
    primary: { record(row) { recorded.push(row.source + ':' + row.action); } },
    fetchImpl: async (url, init) => {
      calls.push(init?.method ?? '');
      if (init?.method === 'PUT') {
        const data = Buffer.from(init.body as Buffer);
        bodies.set(String(url), data);
        const row = JSON.parse(data.toString());
        uploaded.push(row.source + ':' + row.action);
        return new Response(null, { status: 200 });
      }
      const data = bodies.get(String(url))!;
      return new Response(null, { headers: { 'content-length': String(data.length),
        'x-amz-meta-sha256': createHash('sha256').update(data).digest('hex') } });
    },
  });
  const app = createServer({
    stateService, shell, worktreeService: new WorktreeService(shell, temp),
    containerService: {} as never, bridgeService: {} as never,
    proxyService: { getProxyLog: () => [], setOnProxyLog() {}, handleSwitchFromExpress() {} } as never,
    serverEventLogStore: audit,
    config: { repoRoot: temp, worktreeBase: join(temp, 'worktrees'), masterPort: 9900, workerPort: 5500,
      dockerNetwork: 'cds', portStart: 10001, sharedEnv: {}, executorPort: 9901,
      mode: 'standalone', jwt: { secret: randomUUID(), issuer: 'cds' },
      githubApp: { appId: '12345', privateKey: 'unused', webhookSecret: secret } },
  });
  const server = listenLoopbackFixture(app);
  try {
    if (!server.listening) await once(server, 'listening');
    const port = (server.address() as AddressInfo).port;
    async function send(event: string, status = 200) {
      const body = JSON.stringify({ action: 'created', repository: { full_name: 'fixture/repo' } });
      const sig = createHmac('sha256', status === 401 ? randomUUID() : secret).update(body).digest('hex');
      const response = await fetch('http://127.0.0.1:' + port + '/api/github/webhook', {
        method: 'POST', body, redirect: 'error', headers: { 'content-type': 'application/json',
          'x-github-event': event, 'x-github-delivery': randomUUID(), 'x-hub-signature-256': 'sha256=' + sig,
          'x-cds-suppress-activity': '1', 'x-cds-trigger': 'workflow_job' },
      });
      await response.text();
      expect(response.headers.get('x-cds-fixture-id')).toBe(getHttpFixtureTrace(server)!.id);
      expect(response.status).toBe(status);
    }
    const mutation = 'api-mutation:api.request.completed';
    const count = (logs: string[]) => logs.filter(k => k === mutation).length;
    await audit.flush();
    const n = count(recorded), m = calls.length;
    for (const event of ['workflow_job', 'check_suite', 'status']) await send(event);
    await audit.flush();
    expect(getWebhookNoiseStats()?.suppressedTotal).toBe(3);
    expect([count(recorded) - n, count(uploaded) - n, calls.length - m]).toEqual([0, 0, 0]);
    for (const [event, status] of [['workflow_job', 401], ['ping', 200], ['check_run', 200], ['other', 200]] as const) {
      const before = count(recorded);
      await send(event, status);
      await audit.flush();
      expect(count(recorded)).toBe(before + 1);
      expect(count(uploaded)).toBe(before + 1);
      expect(calls.filter(method => method === 'HEAD')).toHaveLength(uploaded.length);
      expect(audit.breakerState().consecutiveFailures).toBe(0);
    }
  } finally {
    await new Promise<void>(resolve => server.close(() => resolve()));
    await flushAllJsonStateStores();
    rmSync(temp, { recursive: true, force: true, maxRetries: 4, retryDelay: 50 });
  }
});
