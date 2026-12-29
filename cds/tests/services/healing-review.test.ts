import path from 'node:path';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { describe, it, expect, vi } from 'vitest';
import { review, type Adapter } from '../../src/cli/healing-review.js';
import { publish, type PublishRequest } from '../../src/cli/healing-publish.js';
import { github, responseFacts } from '../../src/cli/healing-github.js';
import { changedFiles, confirmProposal, evaluateReport, outsideHandler, runChecks, sandboxArgs, scopes } from '../../src/cli/healing-verification.js';
import { HealingInvestigations } from '../../src/services/healing-investigations.js';
import { LocalHealingStore } from '../../src/services/healing-store.js';
import type { HealingLiveIssue } from '../../src/shared/healing.js';

const branch = 'codex/cds-healing-trial';
const base = '1'.repeat(40), red = 'a'.repeat(40), fix = 'b'.repeat(40);
const file = scopes.branch_stop_partial.tests[0];
const diagnostic = '停止结果未确认';
const scope = scopes.branch_stop_partial;
const ref = { repo: { full_name: 'inernoro/prd_agent' }, ref: 'main', sha: base };
const remote = { number: 19, state: 'open', merged: false, draft: false, auto_merge: null,
  base: ref, head: { ...ref, ref: branch, sha: fix } };
const report = (status: string, error = 'AssertionError: expected ...') => ({
  numFailedTests: status === 'failed' ? 1 : 0, success: status !== 'failed',
  testResults: [{ name: path.resolve('..', file), assertionResults: [{ status, fullName: diagnostic, failureMessages: [error] }] }],
});

async function fixture() {
  const now = Date.now();
  const row: HealingLiveIssue = {
    source: 'http', projectId: 'first', branchId: 'private', operation: 'POST /branches/:id/stop',
    id: 'opaque', code: 'branch_stop_partial', firstSeenAt: now, lastSeenAt: now, priority: 1, attempts: 0,
    count: 2, state: 'diagnosed', dayActivity: [[now, 2]], activity: [],
  };
  const queue = new HealingInvestigations(new LocalHealingStore(null));
  await queue.observe([row], now);
  const lease = (await queue.claim('first'))!;
  const request = vi.fn<Adapter>(async msg => msg.stage === 'publish' ? { number: 19 } : { head: msg.stage === 'test' ? red : fix });
  const verifier = { checkout: vi.fn(async () => {}), checkCommit: vi.fn(async () => [file]),
    runChecks: vi.fn(async () => [diagnostic]), readProposal: vi.fn(async () => ({ number: 19, sha: fix })) };
  const run = () => review(branch, base, async () => lease, request, 1, verifier);
  return { lease, verifier, request, run, status: () => queue.status(row) };
}

describe('隔离修复凭证', () => {
  it('没有固定的隔离镜像时拒绝复现，不能退回验证宿主执行', async () => {
    vi.stubEnv('CDS_HEALING_REVIEW_IMAGE', '');
    try {
      const claim = vi.fn(async () => undefined);
      await expect(review(branch, base, claim, vi.fn())).rejects.toThrow('untrusted_review_image');
      expect(claim).not.toHaveBeenCalled();
      await expect(runChecks([scope.tests[1]], 'baseline')).rejects.toThrow('untrusted_review_image');
    } finally { vi.unstubAllEnvs(); }
  });
  it('只传提交快照和固定测试路径，容器没有网络、宿主挂载或继承环境', () => {
    const image = 'sha256:' + '1'.repeat(64);
    const args = sandboxArgs(image, [file], '/tmp/job/cid');
    expect(args).toEqual(expect.arrayContaining(['--network=none', '--pull=never', '--read-only', '--cap-drop=ALL',
      '--user=1000:1000', '--security-opt=no-new-privileges', '--entrypoint=/usr/bin/env', '--interactive', '--rm']));
    expect(args.slice(args.indexOf(image), args.indexOf(image) + 2)).toEqual([image, '-i']);
    expect(args.some(arg => /^(--(mount|volume|privileged|env|pid|ipc|device)(?:=|-|$)|-[ve])/.test(arg))).toBe(false);
    expect(args.at(-1)).toBe('tests/routes/healing.test.ts');
    for (const value of ['node:latest', image + ':extra', '--privileged'])
      expect(() => sandboxArgs(value, [file], 'cid')).toThrow('untrusted_review_image');
    expect(() => sandboxArgs(image, ['cds/tests/other.test.ts'], 'cid')).toThrow('outside_review_scope');
    const sandboxed = report('passed');
    sandboxed.testResults[0].name = '/tmp/' + file;
    expect(evaluateReport(sandboxed, [file], 0, 'baseline', '/tmp')).toEqual([file + '\n' + diagnostic]);
  });
  it('拒绝向远端执行器传送源码，不能退回本机执行', async () => {
    vi.stubEnv('CDS_HEALING_REVIEW_IMAGE', 'sha256:' + '1'.repeat(64));
    vi.stubEnv('DOCKER_HOST', 'tcp://example.invalid:2375');
    try {
      await expect(runChecks([file], 'baseline')).rejects.toThrow('local_review_engine_required');
    } finally { vi.unstubAllEnvs(); }
  });
  it('回读只保留核对所需事实，错误原文、原始请求头、标题和正文不能进入审计', () => {
    const scope = { branch, head: fix, attempts: [] };
    const headers = 'HTTP/2.0 200 OK\r\nX-Github-Request-Id: A12:0123\r\nSet-Cookie: private\r\nContent-Type: application/json\r\n\r\n';
    const { facts } = responseFacts('confirm', headers + JSON.stringify({ ...remote, title: 'private', body: 'private' }), scope);
    expect(facts).toMatchObject({ status: 200, requestId: 'A12:0123', contentType: 'application/json',
      prs: [{ number: 19, sameHead: true, sameRepo: true, main: true }] });
    expect(JSON.stringify(facts)).not.toContain('private');
    expect(responseFacts('confirm', headers + 'private', scope).facts).toMatchObject({ format: 'invalid' });
    expect(responseFacts('confirm', '', scope).facts).toMatchObject({ format: 'empty' });
  });
  it('拒绝、限流与业务失败分别记录原因，不能伪装成空 PR 或复制上游原文', () => {
    for (const [status, message, reason] of [
      [403, 'Resource not accessible by integration', 'integration_forbidden'],
      [403, 'API rate limit exceeded for private@example.com', 'rate_limited'],
      [429, 'private', 'rate_limited'],
      [404, 'Not Found', 'not_found'],
      [401, 'Bad credentials', 'bad_credentials'],
      [200, 'Validation Failed', 'validation_failed'],
      [502, 'private'.repeat(16000), 'unrecognized'],
    ] as const) {
      const response = responseFacts('confirm', 'HTTP/2.0 ' + status + ' response\r\nRetry-After: 90\r\n\r\n' +
        JSON.stringify({ message, code: 'private', status: String(status), token: 'private' }), { branch, head: fix, attempts: [] });
      expect(response.data).toBeUndefined();
      expect(response.facts).toMatchObject({ status, error: { reason, status: String(status), retryAfterSeconds: 90 } });
      expect(response.facts).not.toHaveProperty('prs');
      expect(JSON.stringify(response.facts)).not.toContain('private');
    }
    for (const [message, state] of [[undefined, 'missing'], [null, 'null'], ['', 'empty'], ['  ', 'blank'],
      [{ token: 'private' }, 'wrong_type'], ['private', 'omitted']] as const) {
      const { facts } = responseFacts('create', 'HTTP/1.1 422 Error\r\n\r\n' + JSON.stringify({ message }),
        { branch, head: fix, attempts: [] });
      expect(facts).toMatchObject({ error: { message: { state }, rawOmitted: true } });
      expect(JSON.stringify(facts)).not.toContain('private');
    }
  });
  it('回读落盘的失败证据，限定校验字段、错误数量和原因，不保留命令或原始正文', async () => {
    const dir = await mkdtemp(path.join(tmpdir(), 'healing-audit-'));
    vi.stubEnv('CDS_HEALING_REVIEW_AUDIT_DIR', dir);
    const cause = { resource: 'PullRequest', field: 'head', code: 'invalid', message: 'private' };
    const body = JSON.stringify({ message: 'Validation Failed', status: '422', code: 'validation_failed',
      errors: [cause, { code: 'custom', message: 'A pull request already exists for private' },
        { field: 'private', resource: 'private', code: 'private', message: { token: 'private' } }, ...Array(12).fill('private')] });
    const stdout = 'HTTP/2.0 422 Unprocessable Entity\r\nSet-Cookie: private\r\nX-GitHub-Request-Id: AAA:123\r\n\r\n' + body;
    try {
      const send = vi.fn().mockRejectedValue({ code: 1, stdout, stderr: 'private' });
      const run = github({ branch, head: fix, attempts: ['trial'] }, send);
      await expect(run('confirm', 'private')).rejects.toThrow('github_response_unconfirmed');
      const text = await readFile(path.join(dir, fix + '.jsonl'), 'utf8');
      expect(text).not.toContain('private');
      expect(text.length).toBeLessThan(1600);
      const record = JSON.parse(text);
      expect(record).toMatchObject({ received: true, code: 1, facts: { status: 422, requestId: 'AAA:123', bytes: Buffer.byteLength(body),
        error: { code: 'validation_failed', reason: 'validation_failed', total: 15, omitted: 11 } } });
      expect(record.facts.error.details).toHaveLength(4);
      expect(record.facts.error.details[0]).toMatchObject({ resource: 'PullRequest', field: 'head', code: 'invalid' });
      expect(record.facts.error.details[1]).toMatchObject({ code: 'custom', reason: 'already_open' });
    } finally {
      vi.unstubAllEnvs();
      await rm(dir, { recursive: true, force: true });
    }
  });
  it('发布前核对主干和分支，创建丢失回执时只回读，已有同一 PR 时不推送', async () => {
    const request: PublishRequest = { stage: 'publish', base: 'main', repo: 'inernoro/prd_agent', attempts: [],
      branch, head: fix, changes: [{ title: '任务执行繁忙', reproduction: red, fix, assertions: 2 }] };
    let refs = base + '\trefs/heads/main';
    let prs = '[]';
    const writes: string[] = [];
    const run = async (op: string, ...args: string[]) => {
      if (op === 'refs' && args[0] === 'ls-remote') return refs;
      if (op === 'list') return prs;
      if (op === 'push' && args[0] === 'push') {
        expect(args).toEqual(['push', '--no-follow-tags', 'https://github.com/inernoro/prd_agent.git', fix + ':refs/heads/' + branch]);
        writes.push('push');
        refs += '\n' + fix + '\trefs/heads/' + branch;
        return '';
      }
      if (op === 'create') {
        writes.push('create');
        prs = JSON.stringify([remote]);
        throw new Error('github_response_unconfirmed');
      }
      throw new Error('unexpected_command');
    };
    await expect(publish(request, red, run)).rejects.toThrow('main_changed');
    expect(writes).toEqual([]);
    expect(await publish(request, base, run)).toEqual({ number: 19 });
    expect(await publish(request, base, run)).toEqual({ number: 19 });
    await expect(publish({ ...request, head: red }, base, run)).rejects.toThrow('remote_branch_changed');
    expect(writes).toEqual(['push', 'create']);
  });
  it('只接受连续的测试和修复，独立复验、回读远端后保留两次提交', async () => {
    const { run, verifier, request, status, lease } = await fixture();
    expect(await run()).toEqual({ processed: 1, number: 19, sha: fix });
    expect(request.mock.calls.map(([msg]) => msg.stage)).toEqual(['test', 'fix', 'publish']);
    expect(JSON.stringify(request.mock.calls)).not.toMatch(/private|projectId|branchId|requestId/);
    expect(verifier.checkCommit.mock.calls).toEqual([[branch, base, red, scope.tests, 'branch_stop_partial'],
      [branch, red, fix, scope.fixes, 'branch_stop_partial']]);
    expect(verifier.runChecks.mock.calls).toEqual([[scope.tests, 'baseline'], [[file]], [[file], [diagnostic]]]);
    expect(verifier.readProposal).toHaveBeenCalledWith(19, branch, fix, [lease.attemptId]);
    expect(await status()).toEqual({ stage: 'submitted', pr: { number: 19, sha: fix,
      proof: { reproduction: red, fix, assertions: 1 } } });
  });
  it('无法复现、租约失效、复验失败均不能发起提案', async () => {
    for (const reason of ['baseline', 'red', 'lease', 'green']) {
      const { lease, verifier, run, request } = await fixture();
      if (reason === 'lease') vi.spyOn(lease, 'renew').mockResolvedValue(false);
      else {
        if (reason !== 'baseline') verifier.runChecks.mockResolvedValueOnce([diagnostic]);
        if (reason === 'green') verifier.runChecks.mockResolvedValueOnce([diagnostic]);
        verifier.runChecks.mockRejectedValueOnce(new Error('unproven'));
      }
      await expect(run()).rejects.toThrow();
      expect(request.mock.calls.some(([msg]) => msg.stage === 'publish')).toBe(false);
      expect(verifier.readProposal).not.toHaveBeenCalled();
    }
  });
  it('提交后回执不明转人工，不能重发', async () => {
    const { verifier, run, status } = await fixture();
    verifier.readProposal.mockRejectedValue(new Error('timeout'));
    await expect(run()).rejects.toThrow();
    expect(await status()).toEqual({ stage: 'needs-human' });
  });
  it('不能删除、替换为链接、改调度器或混改测试', () => {
    const line = ':100644 100644 ' + red + ' ' + fix + ' M\t' + file;
    expect(changedFiles(line, scope.tests)).toEqual([file]);
    for (const raw of ['', line.replace(' M\t', ' D\t'), line.replace(':100644 100644', ':100644 120000'),
      line.replace(file, 'cds/src/services/scheduler.ts')]) expect(() => changedFiles(raw, scope.tests)).toThrow();
    expect(() => changedFiles(line, scope.fixes)).toThrow();
    const text = "  router.post('/branches/:id/stop', async (req, res) => {\n    stop();\n  });\n  restart();";
    const outside = (value: string) => outsideHandler(value, 'branch_stop_partial');
    expect(outside(text)).toBe(outside(text.replace('stop();', 'record();')));
    expect(outside(text)).not.toBe(outside(text.replace('restart();', 'other();')));
    expect(() => outsideHandler(text, 'cds.operation.busy')).toThrow();
    expect(() => outsideHandler(text, 'runtime.network.unconfirmed')).toThrow();
  });
  it('环境中断、没有断言失败、跳过或漏跑相同断言都不算验证', () => {
    const failures = evaluateReport(report('failed'), [file], 1);
    expect(() => evaluateReport(report('failed'), [file], 1, 'baseline')).toThrow();
    expect(evaluateReport(report('passed'), [file], 0, failures)).toEqual(failures);
    expect(() => evaluateReport(report('failed', 'Timeout'), [file], 1)).toThrow();
    expect(() => evaluateReport(report('passed'), [file], 0)).toThrow();
    expect(() => evaluateReport(report('pending'), [file], 0, failures)).toThrow();
    expect(() => evaluateReport(report('passed'), [file, 'other'], 0, failures)).toThrow();
    expect(() => evaluateReport(report('passed'), [file], 0, ['another'])).toThrow();
  });
  it('远端仓库、主分支、分支头、提交和开放状态必须同时匹配', () => {
    expect(confirmProposal(remote, 19, branch, fix)).toEqual({ number: 19, sha: fix });
    for (const replacement of [{ state: 'closed' }, { number: 3 }, { draft: true }, { auto_merge: {} },
      { base: { ...ref, ref: 'dev' } }, { head: { ...remote.head, sha: base } }, { head: { ...remote.head, ref: 'other' } },
      { head: { ...remote.head, repo: { full_name: 'other/prd_agent' } } }])
      expect(() => confirmProposal({ ...remote, ...replacement }, 19, branch, fix)).toThrow();
  });
});
