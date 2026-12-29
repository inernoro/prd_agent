import { describe, expect, it, beforeEach, vi } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { operatorOpRegistry } from '../../src/services/operator-console.js';
import { OperatorApprovalService, OperatorQueueFull } from '../../src/services/operator-approval.js';
import type { IShellExecutor } from '../../src/types.js';
import type { StateService } from '../../src/services/state.js';

/**
 * 2026-05-28 SECURITY 回归:Cursor Bugbot High 反馈 — session 授权范围
 * 必须绑定到具体 args,而不是整个 op。
 *
 * 旧 bug:用户对 `shell.run dmesg|head` 点"授权 7 天" → 攻击者后续 7 天可
 * 用同一 access key 跑任意 root 命令,完全跳过 confirmText。
 *
 * 修法:sessionKey = `${callerKey}::${opId}::${argsHash}`。不同 args 必须
 * 重新批。
 */
describe('OperatorApprovalService — session args binding', () => {
  let svc: OperatorApprovalService;
  beforeEach(() => {
    svc = new OperatorApprovalService();
  });

  it('session hashes the server-resolved identity, replacing caller snapshots and requiring reapproval after replacement', async () => {
    let target = 'instance-a';
    operatorOpRegistry.register({ id: 'test.bound-target', name: 'bound target', description: 'fixture', danger: 'destructive',
      prepareArgs: async args => ({ ...args, databaseTarget: { identity: target } }),
      run: async () => ({ summary: 'done' }),
    });
    const common = { opId: 'test.bound-target', actor: 'ai', callerKey: 'resolved-target', args: { sql: 'UPDATE fixture', databaseTarget: { identity: 'forged' } } };
    const first = await svc.submitRequest(common);
    expect(first.args?.databaseTarget).toEqual({ identity: 'instance-a' });
    svc.approve({ requestId: first.id, scope: 'session', approver: 'owner' });
    expect((await svc.submitRequest(common)).approvedScope).toBe('session');
    target = 'instance-b';
    const replaced = await svc.submitRequest(common);
    expect(replaced.status).toBe('pending');
    expect(replaced.approvedScope).toBeUndefined();
  });

  it('嵌套 Mongo 参数必须完整绑定，键顺序等价但更换动作或文档必须重新批准', async () => {
    const common = { opId: 'shell.run', actor: 'ai', callerKey: 'nested-mongo' };
    const args = { command: 'echo fixture', projectId: 'p1', write: { database: 'qa', collection: 'items', action: 'insertOne', document: { n: 1, tags: ['a', 'b'] } } };
    const first = await svc.submitRequest({ ...common, args });
    svc.approve({ requestId: first.id, scope: 'session', approver: 'owner' });
    const equivalent = await svc.submitRequest({ ...common, args: { ...args, write: { document: { tags: ['a', 'b'], n: 1 }, action: 'insertOne', collection: 'items', database: 'qa' } } });
    expect(equivalent.approvedScope).toBe('session');
    for (const write of [{ ...args.write, action: 'dropCollection' }, { ...args.write, database: 'other' }, { ...args.write, document: { n: 2, tags: ['a', 'b'] } }, { ...args.write, document: { n: 1, tags: ['b', 'a'] } }]) {
      const changed = await svc.submitRequest({ ...common, args: { ...args, write } });
      expect(changed.status).toBe('pending');
      expect(changed.approvedScope).toBeUndefined();
    }
  });

  it('相同 args 命中 session,直接通过', async () => {
    // 第一次请求
    const r1 = await svc.submitRequest({
      opId: 'shell.run',
      args: { command: 'echo hello' },
      actor: 'ai',
      callerKey: 'cK_test',
    });
    expect(r1.status).toBe('pending');

    // 批准 session
    svc.approve({ requestId: r1.id, scope: 'session', approver: 'user' });

    // 同 args 第二次请求 → 自动通过(完全相同的 args 对象)
    const r2 = await svc.submitRequest({
      opId: 'shell.run',
      args: { command: 'echo hello' },
      actor: 'ai',
      callerKey: 'cK_test',
    });
    // 注意:executeRequest 立即 fire-and-forget 异步,可能把 status 推到
    // 'completed' / 'failed'。session 命中的稳定证据是 approvedScope = 'session'
    expect(r2.approvedScope).toBe('session');
  });

  it('args 中 command 不同 → session 不命中,必须重新批', async () => {
    const r1 = await svc.submitRequest({
      opId: 'shell.run',
      args: { command: 'echo hello' },
      actor: 'ai',
      callerKey: 'cK_test',
    });
    svc.approve({ requestId: r1.id, scope: 'session', approver: 'user' });

    // 换命令 → 不应命中
    const r2 = await svc.submitRequest({
      opId: 'shell.run',
      args: { command: 'rm -rf /' },
      actor: 'ai',
      callerKey: 'cK_test',
    });
    expect(r2.status).toBe('pending');
    expect(r2.approvedScope).toBeUndefined();
  });

  it('args 键顺序不影响命中(canonical JSON)', async () => {
    const r1 = await svc.submitRequest({
      opId: 'shell.run',
      args: { command: 'echo hi', timeout: 5 },
      actor: 'ai',
      callerKey: 'cK_test',
    });
    svc.approve({ requestId: r1.id, scope: 'session', approver: 'user' });

    // 同样的 args,键顺序不同 → 仍命中
    const r2 = await svc.submitRequest({
      opId: 'shell.run',
      args: { timeout: 5, command: 'echo hi' },
      actor: 'ai',
      callerKey: 'cK_test',
    });
    expect(r2.approvedScope).toBe('session');
  });

  it('callerKey 不同 → 不命中(不同用户的授权不串)', async () => {
    const r1 = await svc.submitRequest({
      opId: 'host.stats',
      args: undefined,
      actor: 'ai',
      callerKey: 'cK_alice',
    });
    svc.approve({ requestId: r1.id, scope: 'session', approver: 'alice' });

    const r2 = await svc.submitRequest({
      opId: 'host.stats',
      args: undefined,
      actor: 'ai',
      callerKey: 'cK_bob',
    });
    expect(r2.status).toBe('pending');
  });

  it('opId 不同 → 不命中(不同 op 的授权不串)', async () => {
    const r1 = await svc.submitRequest({
      opId: 'host.stats',
      args: undefined,
      actor: 'ai',
      callerKey: 'cK_test',
    });
    svc.approve({ requestId: r1.id, scope: 'session', approver: 'user' });

    const r2 = await svc.submitRequest({
      opId: 'shell.run',
      args: { command: 'echo' },
      actor: 'ai',
      callerKey: 'cK_test',
    });
    expect(r2.status).toBe('pending');
  });

  it('无参数 op (host.stats) 相同 caller 走 no-args 桶,可正常命中', async () => {
    const r1 = await svc.submitRequest({
      opId: 'host.stats',
      args: undefined,
      actor: 'ai',
      callerKey: 'cK_test',
    });
    svc.approve({ requestId: r1.id, scope: 'session', approver: 'user' });

    const r2 = await svc.submitRequest({
      opId: 'host.stats',
      args: {},   // 空对象等价 undefined
      actor: 'ai',
      callerKey: 'cK_test',
    });
    expect(r2.approvedScope).toBe('session');
  });

  it('revokeSession 撤销同 (caller, op) 下所有 argsHash 变体', async () => {
    // 批两条不同 args 的同 op
    const r1 = await svc.submitRequest({
      opId: 'shell.run', args: { command: 'a' }, actor: 'ai', callerKey: 'cK_test',
    });
    svc.approve({ requestId: r1.id, scope: 'session', approver: 'user' });
    const r2 = await svc.submitRequest({
      opId: 'shell.run', args: { command: 'b' }, actor: 'ai', callerKey: 'cK_test',
    });
    svc.approve({ requestId: r2.id, scope: 'session', approver: 'user' });

    // 撤销 → 两条都失效
    expect(svc.revokeSession('cK_test', 'shell.run')).toBe(true);

    const r3 = await svc.submitRequest({
      opId: 'shell.run', args: { command: 'a' }, actor: 'ai', callerKey: 'cK_test',
    });
    expect(r3.status).toBe('pending');
    const r4 = await svc.submitRequest({
      opId: 'shell.run', args: { command: 'b' }, actor: 'ai', callerKey: 'cK_test',
    });
    expect(r4.status).toBe('pending');
  });

  it('重启后从旧回执恢复未受理和到期记录，明确区分人为拒绝，不推断老版本引擎', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cds-approval-inbox-'));
    const storagePath = path.join(dir, 'operator-approvals.json');
    const init = (target: OperatorApprovalService) => target.init({
      shell: {} as IShellExecutor, stateService: {} as StateService, repoRoot: dir, storagePath,
    });
    try {
      const old = { opId: 'database.sql', callerKey: 'legacy-agent', args: { sql: 'secret-query' }, requestedAt: new Date().toISOString() };
      const hoursAgo = (hours: number) => new Date(Date.now() - hours * 3_600_000).toISOString();
      fs.writeFileSync(storagePath, JSON.stringify({ version: 1, sessions: [], requests: [
        { ...old, id: 'legacy', status: 'rejected', error: '数据库资源不存在，未执行操作。' },
        { ...old, id: 'human', status: 'rejected', approvedBy: 'owner', error: 'secret-error' },
        { ...old, id: 'legacy-human', status: 'rejected', rejectedAt: old.requestedAt, error: 'secret-error' },
        { ...old, id: 'recently-expired', status: 'pending', requestedAt: hoursAgo(25) },
        { ...old, id: 'too-old', status: 'pending', requestedAt: hoursAgo(49) },
        { ...old, id: 'interrupted', status: 'approved' },
      ] }));
      init(svc);
      const blocked = await svc.submitRequest({ opId: 'secret-unknown', actor: 'agent', callerKey: 'private-key' });
      const restored = new OperatorApprovalService();
      init(restored);
      const alerts = restored.listAlerts();
      const mine = restored.listReceipts('legacy-agent', 20);
      expect(mine).toHaveLength(6);
      expect(mine).toEqual(expect.arrayContaining([
        expect.objectContaining({ id: 'interrupted', status: 'unknown', code: 'execution_unknown', nextAction: 'verify_result', retryable: false }),
        expect.objectContaining({ id: 'recently-expired', status: 'expired', nextAction: 'request_again', retryable: true }),
        expect.objectContaining({ id: 'human', status: 'rejected', nextAction: 'stop', retryable: false }),
        expect.objectContaining({ id: 'legacy-human', status: 'rejected', code: 'rejection_unknown', retryable: false }),
        expect.objectContaining({ id: 'legacy', status: 'not_accepted', code: 'preflight_failed', retryable: false }),
      ]));
      expect(JSON.stringify(mine)).not.toMatch(/secret-|legacy-agent|数据库资源不存在/);
      expect(restored.listPending()).toEqual([]);
      expect(alerts).toHaveLength(4);
      expect(alerts).toEqual(expect.arrayContaining([
        expect.objectContaining({ id: 'legacy', reason: 'preflight_failed' }),
        expect.objectContaining({ id: 'recently-expired', reason: 'expired' }),
        expect.objectContaining({ id: 'interrupted', reason: 'execution_failed' }),
        expect.objectContaining({ id: blocked.id, reason: 'unknown_operation' }),
      ]));
      expect(JSON.stringify(alerts)).not.toMatch(/secret-|SQL Server|private-key|数据库资源不存在/);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('历史 shell 退出码非零或丢失时不能把已结束当作成功', async () => {
    const legacy = { opId: 'shell.run', actor: 'agent', callerKey: 'agent', args: { command: 'private-command' } };
    const failed = await svc.submitRequest(legacy);
    const unknown = await svc.submitRequest(legacy);
    Object.assign(failed, { status: 'completed', result: { details: { exitCode: 1, stdout: 'private-output' } } });
    Object.assign(unknown, { status: 'completed' });
    const receipts = svc.listReceipts('agent', 20);
    expect(receipts).toEqual(expect.arrayContaining([
      expect.objectContaining({ id: failed.id, status: 'failed', code: 'shell_exit_nonzero', retryable: false }),
      expect.objectContaining({ id: unknown.id, status: 'unknown', code: 'execution_unknown', retryable: false }),
    ]));
    expect(JSON.stringify(receipts)).not.toContain('private-');
  });

  it('超时计时器尚未触发时也不允许批准已过期的请求', async () => {
    const pending = await svc.submitRequest({ opId: 'host.stats', actor: 'agent', callerKey: 'agent' });
    const clock = vi.spyOn(Date, 'now').mockReturnValue(Date.parse(pending.requestedAt) + 24 * 3_600_000);
    try {
      expect(svc.approve({ requestId: pending.id, scope: 'session', approver: 'owner' })).toBeNull();
      expect(svc.listSessions()).toEqual([]);
      expect(svc.listReceipts('agent', 1)[0]).toMatchObject({ id: pending.id, status: 'expired' });
    } finally { clock.mockRestore(); }
  });

  it('预检失败不会挤掉待批请求，提醒最多 20 条，满载时不签发无法查询的回执', async () => {
    const opts = { opId: 'host.stats', actor: 'agent', callerKey: 'burst' };
    const first = await svc.submitRequest(opts);
    for (let i = 0; i < 201; i++) await svc.submitRequest({ ...opts, opId: 'missing' });
    expect(svc.listPending()).toEqual([first]);
    expect(svc.listAlerts()).toHaveLength(20);
    // Each distinct issuer needs its own pending slot. Identical read retries reuse their ID.
    for (let i = 1; i < 200; i++) await svc.submitRequest({ ...opts, callerKey: 'burst-' + i });
    await expect(svc.submitRequest({ ...opts, callerKey: 'overflow' })).rejects.toThrow(OperatorQueueFull);
    await expect(svc.submitRequest({ ...opts, opId: 'missing' })).rejects.toThrow(OperatorQueueFull);
    expect(svc.get(first.id)?.status).toBe('pending');
    expect(svc.reject({ requestId: first.id, approver: 'owner' })?.status).toBe('rejected');
    expect(svc.listAlerts()).toEqual([]);
    const accepted = await svc.submitRequest(opts);
    expect(svc.get(accepted.id)?.status).toBe('pending');
  });

  it('重启后恢复待审批请求与精确参数授权', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cds-operator-approval-'));
    const storagePath = path.join(dir, 'operator-approvals.json');
    const shell = {
      exec: async () => ({ exitCode: 0, stdout: 'ok', stderr: '' }),
    } as unknown as IShellExecutor;
    const init = (target: OperatorApprovalService): void => target.init({
      shell,
      stateService: {} as StateService,
      repoRoot: dir,
      storagePath,
    });
    try {
      const first = new OperatorApprovalService();
      init(first);
      const pending = await first.submitRequest({
        opId: 'host.stats', actor: 'ai', callerKey: 'restart-pending',
      });
      const approved = await first.submitRequest({
        purpose: '检查固定输出', opId: 'shell.run', args: { command: 'echo stable' }, actor: 'ai', callerKey: 'restart-session',
      });
      first.approve({ requestId: approved.id, scope: 'session', approver: 'admin' });

      const second = new OperatorApprovalService();
      init(second);
      expect(second.get(pending.id)?.status).toBe('pending');
      const reused = await second.submitRequest({
        opId: 'shell.run', args: { command: 'echo stable' }, actor: 'ai', callerKey: 'restart-session',
      });
      expect(reused.approvedScope).toBe('session');
      const [grant] = second.activeGrants();
      expect(grant).toMatchObject({ requestId: approved.id, purpose: '检查固定输出', autoApprovals: 1 });
      expect(second.revokeGrant(grant.id, 'admin')).toBe(true);
      const third = new OperatorApprovalService();
      init(third);
      expect(third.activeGrants()).toEqual([]);
      const revoked = await third.submitRequest({
        opId: 'shell.run', args: { command: 'echo stable' }, actor: 'ai', callerKey: 'restart-session',
      });
      expect(revoked.status).toBe('pending');
      expect(third.reuseNotice(revoked)).toContain('失效或被撤销');

      // A newer one-off grant must still be cited after newest-first persistence and restore.
      third.approve({ requestId: revoked.id, scope: 'once', approver: 'admin' });
      revoked.approvedAt = new Date(Date.now() + 1000).toISOString();
      const repeated = await third.submitRequest({
        opId: 'shell.run', args: { command: 'echo stable' }, actor: 'ai', callerKey: 'restart-session',
      });
      expect(third.reuseNotice(repeated)).toContain('上次只允许执行一次');
      const fourth = new OperatorApprovalService();
      init(fourth);
      expect(fourth.reuseNotice(fourth.get(repeated.id)!)).toBe(third.reuseNotice(repeated));
      expect(fs.statSync(storagePath).mode & 0o777).toBe(0o600);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});
