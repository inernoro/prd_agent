/**
 * 一仓多项目：清理类副作用必须在**路由层**对每个项目都真的发出去。
 *
 * 这条线断过一次，而且断得很安静（2026-09-02 Codex P1）：dispatcher 已经把每个项目的
 * stopRequest / branchDeleteRequest 都算出来放进 fanout 了，路由却只消费主结果那一条。
 * 于是第二个项目的容器一直挂着、分支条目一直留着，没有任何报错。
 *
 * 分发器的单测断不到这一层——它只看得到返回的载荷，看不到「有没有人把载荷用掉」。
 * 所以这里从 HTTP 入口打真实 webhook，拦 fetch 数真正发出去的清理请求。
 */

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import express from 'express';
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { createHmac } from 'node:crypto';
import { StateService } from '../../src/services/state.js';
import { WorktreeService } from '../../src/services/worktree.js';
import type { IShellExecutor, CdsConfig } from '../../src/types.js';
import { flushAllJsonStateStores } from '../../src/infra/state-store/json-backing-store.js';
import {
  createGithubWebhookRouter,
  __resetWebhookDedupForTests,
} from '../../src/routes/github-webhook.js';

const REPO = 'octocat/monorepo';
const SHA = 'abc123def456789012345678901234567890aaaa';
const SECRET = 'whsec-test';

class MockShell implements IShellExecutor {
  async exec() { return { stdout: '', stderr: '', exitCode: 0 }; }
}
/**
 * 可注入失败的 worktree：目标目录含 `failFor` 时**每次**都抛。
 *
 * 只挡第一次是不够的——建分支路径自带一次重试，第二次成功的话这个项目照样建起来，
 * 用例就测不到「失败项目挡住后续项目」那件事了（第一版夹具就是这么不成立的）。
 */
class MockWorktree extends WorktreeService {
  failFor = '';
  override async create(_repoRoot: string, _branch: string, targetDir: string) {
    if (this.failFor && targetDir.includes(this.failFor)) {
      throw new Error('simulated git worktree failure');
    }
  }
}

function post(
  server: http.Server,
  event: string,
  payload: unknown,
): Promise<{ status: number; body: Record<string, unknown> }> {
  const body = JSON.stringify(payload);
  return new Promise((resolve, reject) => {
    const addr = server.address() as { port: number };
    const req = http.request(
      {
        hostname: '127.0.0.1', port: addr.port, path: '/api/github/webhook', method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'Content-Length': Buffer.byteLength(body),
          'X-GitHub-Event': event,
          'X-GitHub-Delivery': `d-${Math.random().toString(36).slice(2)}`,
          'X-Hub-Signature-256': `sha256=${createHmac('sha256', SECRET).update(body).digest('hex')}`,
        },
      },
      (res) => {
        let raw = '';
        res.on('data', (c) => { raw += c; });
        res.on('end', () => {
          let parsed: Record<string, unknown> = {};
          try { parsed = JSON.parse(raw) as Record<string, unknown>; } catch { /* 非 JSON body 不是本用例的判据 */ }
          resolve({ status: res.statusCode!, body: parsed });
        });
      },
    );
    req.on('error', reject);
    req.write(body);
    req.end();
  });
}

describe('一仓多项目：清理请求要对每个项目都发出去', () => {
  let tmp: string;
  let stateService: StateService;
  let server: http.Server;
  /** 拦下来的内部清理调用：[method, branchId] */
  let calls: Array<{ method: string; branchId: string }>;
  let respond: ((method: string, id: string) => Response | Promise<Response> | undefined) | undefined;
  let events: Array<{ action: string; branchId?: string | null }>;
  let realFetch: typeof globalThis.fetch;
  let worktree: MockWorktree;
  /** 真正被派发出去的部署（branchId） */
  let deployed: string[];

  function addProject(id: string, slug: string, name: string): void {
    const now = new Date().toISOString();
    stateService.addProject({
      id, slug, name, kind: 'git', createdAt: now, updatedAt: now,
      githubRepoFullName: REPO, githubInstallationId: 42,
    });
  }

  beforeEach(() => {
    tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'cds-wh-fanout-'));
    stateService = new StateService(path.join(tmp, 'state.json'), tmp);
    stateService.load();
    __resetWebhookDedupForTests();
    calls = [];
    events = [];
    respond = undefined;
    deployed = [];

    realFetch = globalThis.fetch;
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      const m = /\/api\/branches\/([^/?]+)(\/stop)?/.exec(url);
      if (m) {
        calls.push({ method: (init?.method || 'GET').toUpperCase(), branchId: decodeURIComponent(m[1]) });
        const { method, branchId } = calls.at(-1)!;
        const reply = respond?.(method, branchId);
        if (reply) return reply;
        if (method === 'DELETE') { stateService.removeBranch(branchId); return deleted(); }
        const entry = stateService.getBranch(branchId)!;
        entry.status = 'idle';
        entry.lastStoppedAt = new Date().toISOString();
        return new Response('{"message":"已停止"}', { headers: { 'Content-Type': 'application/json' } });
      }
      return new Response('{}', { status: 200 });
    }) as typeof globalThis.fetch;

    const shell = new MockShell();
    const config: CdsConfig = {
      repoRoot: '/tmp/repo', worktreeBase: '/tmp/wt', masterPort: 9900, workerPort: 5500,
      dockerNetwork: 'cds', portStart: 10001, sharedEnv: {},
      jwt: { secret: 'x'.repeat(32), issuer: 'cds' }, mode: 'standalone', executorPort: 9901,
      githubApp: { appId: '1', privateKey: 'unused', webhookSecret: SECRET },
    };
    worktree = new MockWorktree(shell);
    const app = express();
    app.use(express.json({ verify: (req, _res, buf) => { (req as { rawBody?: Buffer }).rawBody = buf; } }));
    app.use('/api', createGithubWebhookRouter({
      stateService,
      worktreeService: worktree,
      shell,
      config,
      githubApp: null,
      serverEventLogStore: { record: event => { events.push(event); } },
      dispatchDeploy: async (branchId: string) => { deployed.push(branchId); },
    }));
    server = app.listen(0);
  });

  afterEach(async () => {
    globalThis.fetch = realFetch;
    vi.useRealTimers();
    await flushAllJsonStateStores();
    if (server) await new Promise<void>((r) => server.close(() => r()));
    fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  });

  async function seedTwoBranches(): Promise<void> {
    addProject('p-main', 'mainp', 'MAP');
    addProject('p-self', 'selfp', 'CDS Self');
    await post(server, 'push', {
      ref: 'refs/heads/feature/x',
      after: SHA,
      repository: { id: 1, full_name: REPO },
      commits: [{ added: [], modified: ['src/app.ts'], removed: [] }],
    });
    expect(stateService.findBranchByProjectAndName('p-main', 'feature/x')).toBeDefined();
    expect(stateService.findBranchByProjectAndName('p-self', 'feature/x')).toBeDefined();
    calls.length = 0;
  }

  it('一个项目炸了，其余项目照常处理，而且失败仍然报出来', async () => {
    // await 在循环里一抛，后面的项目直接不跑；而路由捕获后照样回 200（GitHub 不
    // 重投），于是剩下的项目静默错过这次事件。这正是本 PR 从头在防的那种故障。
    addProject('p-boom', 'boomp', '会炸的项目');
    addProject('p-ok', 'okp', '正常项目');
    worktree.failFor = 'boomp';

    const res = await post(server, 'push', {
      ref: 'refs/heads/feature/x',
      after: SHA,
      repository: { id: 1, full_name: REPO },
      commits: [{ added: [], modified: ['src/app.ts'], removed: [] }],
    });

    // 不回 500（GitHub 不重投），但失败要摆出来 —— 只保住前一半等于削弱契约
    expect(res.status).toBe(200);
    expect(res.body.ok).toBe(false);
    expect(res.body.error).toBe('dispatch_error');
    // 没炸的那个项目已经处理完了，响应要如实说清「有一个是好的」
    expect(res.body.handled).toBe(1);
    // 判据是「后面的项目有没有被处理」，不是 create 被调了几次 —— 失败那个项目
    // 内部还有一次重试，数次数会脆。
    expect(stateService.findBranchByProjectAndName('p-ok', 'feature/x')).toBeDefined();
    expect(stateService.findBranchByProjectAndName('p-boom', 'feature/x')).toBeUndefined();
  });

  it('一个项目炸了，没炸的那个部署仍然要真的派发出去', async () => {
    // 早退版本在这里最阴：分支建好了、响应把它计进 handled，却没人替它部署。
    // 判据必须是「派发有没有发生」，看响应体是看不出来的。
    addProject('p-boom', 'boomp', '会炸的项目');
    addProject('p-ok', 'okp', '正常项目');
    worktree.failFor = 'boomp';

    const res = await post(server, 'push', {
      ref: 'refs/heads/feature/x',
      after: SHA,
      repository: { id: 1, full_name: REPO },
      commits: [{ added: [], modified: ['src/app.ts'], removed: [] }],
    });

    expect(res.body.ok).toBe(false);
    expect(deployed).toEqual([stateService.findBranchByProjectAndName('p-ok', 'feature/x')!.id]);
  });

  it('关 PR：两个项目的预览都收到停止请求，不是只停第一个', async () => {
    await seedTwoBranches();

    await post(server, 'pull_request', {
      action: 'closed',
      repository: { id: 1, full_name: REPO },
      pull_request: { number: 7, head: { ref: 'feature/x' }, base: { ref: 'main' }, merged: false },
    });
    // stop 是 fire-and-forget，给它一个 tick 落地
    await new Promise((r) => setTimeout(r, 200));

    const stopped = calls.filter((c) => c.method === 'POST').map((c) => c.branchId);
    expect(new Set(stopped).size).toBe(2);
  });

  const remoteDelete = () => post(server, 'delete', {
    ref: 'feature/x', ref_type: 'branch', repository: { id: 1, full_name: REPO },
  });
  const closePr = () => post(server, 'pull_request', {
    action: 'closed', repository: { id: 1, full_name: REPO },
    pull_request: { number: 7, head: { ref: 'feature/x' }, base: { ref: 'main' }, merged: true },
  });
  const main = () => stateService.findBranchByProjectAndName('p-main', 'feature/x')!;
  const methods = (id: string) => calls.filter(c => c.branchId === id).map(c => c.method);
  const deleted = () => new Response('event: complete\ndata: {"message":"ok"}\n\n', {
    headers: { 'content-type': 'text/event-stream' },
  });
  function deferredResponse() {
    let finish!: (r: Response) => void;
    const response = new Promise<Response>(resolve => { finish = resolve; });
    return { response, finish };
  }

  it('删除等待各自的停止回执，快项目无需等待另一个项目或三秒定时器', async () => {
    await seedTwoBranches();
    const a = main().id;
    const b = stateService.findBranchByProjectAndName('p-self', 'feature/x')!.id;
    const held = deferredResponse();
    respond = (method, id) => method === 'POST' && id === a ? held.response : undefined;
    try {
      await closePr();
      await remoteDelete();
      await remoteDelete();
      await closePr();
      expect(methods(a)).toEqual(['POST']);
      await vi.waitFor(() => expect(methods(b)).toEqual(['POST', 'DELETE']));
    } finally {
      held.finish(new Response('{"message":"ok"}'));
    }
    await vi.waitFor(() => expect(methods(a)).toEqual(['POST', 'DELETE']));
    expect(events.some(x => x.action === 'github.webhook.cleanup.joined' && x.branchId === a)).toBe(true);
  });

  it('首次删除事件本身也会停服，后到的关 PR 与删除事件不能重入正在回传的删除流', async () => {
    await seedTwoBranches();
    const a = main().id;
    let close!: () => void;
    respond = (method, id) => method === 'DELETE' && id === a
      ? new Response(new ReadableStream({ start(controller) {
        close = () => {
          controller.enqueue(new TextEncoder().encode('event: complete\ndata: {"message":"ok"}\n\n'));
          controller.close();
        };
      } }), { headers: { 'content-type': 'text/event-stream' } }) : undefined;
    await remoteDelete();
    await vi.waitFor(() => expect(methods(a)).toEqual(['POST', 'DELETE']));
    try {
      await remoteDelete();
      await closePr();
      expect(methods(a)).toEqual(['POST', 'DELETE']);
    } finally { close(); }
    await vi.waitFor(() => expect(events.some(e => e.action === 'github.webhook.branch-delete.completed' && e.branchId === a)).toBe(true));
  });

  it.each(['push', 'archive', 'replaced', 'pause', 'policy', 'trunk'] as const)(
    '停止期间发生 %s 时，旧删除意图失效', async change => {
      await seedTwoBranches();
      const entry = main();
      const project = stateService.getProject(entry.projectId)!;
      const held = deferredResponse();
      respond = (method, id) => method === 'POST' && id === entry.id ? held.response : undefined;
      await remoteDelete();
      if (change === 'push') entry.githubCommitSha = 'b'.repeat(40);
      if (change === 'pause') project.paused = true;
      if (change === 'policy') project.githubEventPolicy = { delete: false };
      if (change === 'archive') entry.archive = { reason: 'keep', archivedAt: 'now', actor: 'owner', retireAt: 'later' };
      if (change === 'trunk') project.gitDefaultBranch = entry.branch;
      if (change === 'replaced') stateService.getState().branches[entry.id] = { ...entry };
      held.finish(new Response('{"message":"ok"}'));
      await vi.waitFor(() => expect(events.some(e => e.action === 'github.webhook.branch-delete.skipped' && e.branchId === entry.id)).toBe(true));
      expect(methods(entry.id)).toEqual(['POST']);
    },
  );

  it('停止失败不继续删除，记录失败后允许后续投递重试', async () => {
    await seedTwoBranches();
    const id = main().id;
    respond = (method, branch) => method === 'POST' && branch === id ? new Response('{}', { status: 503 }) : undefined;
    await remoteDelete();
    await vi.waitFor(() => expect(events.some(e => e.action === 'github.webhook.branch-delete.failed' && e.branchId === id)).toBe(true));
    expect(methods(id)).toEqual(['POST']);
    respond = undefined;
    await remoteDelete();
    await vi.waitFor(() => expect(methods(id)).toEqual(['POST', 'POST', 'DELETE']));
  });

  it('仅有 200 而没有停止完成回执，不得触发删除', async () => {
    await seedTwoBranches();
    const id = main().id;
    respond = (method, branch) => method === 'POST' && branch === id ? new Response('<html></html>') : undefined;
    await remoteDelete();
    await vi.waitFor(() => expect(events.some(e => e.action === 'github.webhook.branch-delete.failed' && e.branchId === id)).toBe(true));
    expect(methods(id)).toEqual(['POST']);
  });

  it.each(['event: complete\ndata: {', 'event: error\ndata: {"code":"storage_retained_branch_delete_refused"}\n\n', 'event: step\ndata: {}\n\n'])(
    'HTTP 200 的删除流失败或缺失终态不可记为成功', async body => {
      await seedTwoBranches();
      const id = main().id;
      respond = (method, branch) => method === 'DELETE' && branch === id
        ? new Response(body, { headers: { 'content-type': 'text/event-stream' } }) : undefined;
      await remoteDelete();
      await vi.waitFor(() => expect(events.some(e => e.action === 'github.webhook.branch-delete.failed' && e.branchId === id)).toBe(true));
      expect(events.some(e => e.action === 'github.webhook.branch-delete.completed' && e.branchId === id)).toBe(false);
    },
  );
});
