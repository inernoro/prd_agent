import { describe, it, expect, vi } from 'vitest';
import { diagnoseCiImage, ciDiagnosisSnapshot, type CiDiagnosisInput } from '../../src/services/ci-image-diagnosis.js';
import type { BranchEntry } from '../../src/types.js';

const sha = 'a'.repeat(40);
const run = { id: 42, name: 'Branch Image', path: '.github/workflows/branch-image.yml', head_sha: sha,
  head_branch: 'feature/test', status: 'completed', conclusion: 'cancelled' };
function fixture(replies: Array<[number, unknown]>) {
  const audit = { record: vi.fn(), recordImmediate: vi.fn(async () => {}) };
  const fetchImpl = vi.fn(async () => {
    const reply = replies.shift();
    if (!reply) throw new Error('network unavailable');
    return new Response(JSON.stringify(reply[1]), { status: reply[0], headers: { 'content-type': 'application/json' } });
  });
  const input: CiDiagnosisInput = { repository: 'owner/repo', branch: 'feature/test', targetSha: sha,
    branchId: 'b', projectId: 'p', authorization: 'Bearer must-not-be-logged', waitedMs: 20 * 60_000,
    timeoutMs: 15 * 60_000, audit, fetchImpl: fetchImpl as typeof fetch, now: () => 1_000_000 };
  return { input, audit, fetchImpl };
}
const source = (text: string) => ({ encoding: 'base64', content: Buffer.from(text).toString('base64') });

describe('CI 镜像原因对账', () => {
  it('从检查注释确认取消身份，保留 run 并先持久化脱敏证据', async () => {
    const { input, audit } = fixture([[200, { workflow_runs: [run] }], [200, { jobs: [{ id: 9, conclusion: 'cancelled' }] }],
      [200, [{ message: 'The run was canceled by @inernoro.' }]]]);
    const patch = await diagnoseCiImage(input);
    expect(patch).toMatchObject({ ciImageStatus: 'failed', ciWorkflowConclusion: 'cancelled',
      ciWorkflowRunUrl: 'https://github.com/owner/repo/actions/runs/42', ciDiagnosis: { code: 'cancelled' } });
    expect(patch.ciImageError).toContain('@inernoro 身份');
    expect(audit.recordImmediate).toHaveBeenCalledTimes(4);
    expect(JSON.stringify(audit.recordImmediate.mock.calls)).not.toContain('must-not-be-logged');
    expect(JSON.stringify(audit.recordImmediate.mock.calls)).toContain('The run was canceled by @inernoro.');
  });

  it('取消者查询无权限不丢失已确认的取消终态', async () => {
    const { input } = fixture([[200, { workflow_runs: [run] }], [403, { message: 'Forbidden' }]]);
    expect(await diagnoseCiImage(input)).toMatchObject({ ciWorkflowConclusion: 'cancelled',
      ciDiagnosis: { code: 'cancelled', message: expect.stringContaining('尚未确认') } });
  });

  it('仅验证的手动工作流直接说明未触发，提供配置入口', async () => {
    const { input } = fixture([[200, { workflow_runs: [] }], [200, source('name: Branch Image\non:\n  workflow_dispatch:\njobs:\n  config-only:\n    steps:\n      - run: echo no-images')]]);
    expect(await diagnoseCiImage(input)).toMatchObject({ ciImageStatus: 'failed', ciWorkflowRunUrl: '',
      ciDiagnosis: { code: 'not_triggered', actionLabel: '查看工作流', message: expect.stringContaining('仅验证分支') } });
  });

  it('BuildFailed 启动异常即使没有 workflow 名称和 job 也可定位', async () => {
    const { input } = fixture([[200, { workflow_runs: [{ ...run, path: 'BuildFailed', name: '', conclusion: 'startup_failure' }] }]]);
    expect(await diagnoseCiImage(input)).toMatchObject({ ciDiagnosis: { code: 'startup_failed', actionLabel: '查看构建' } });
  });

  it.each([['queued', 'queued'], ['in_progress', 'building']])('真实 %s 不会被15分钟看门狗误判', async (status, code) => {
    const { input } = fixture([[200, { workflow_runs: [{ ...run, status, conclusion: null }] }]]);
    expect(await diagnoseCiImage(input)).toMatchObject({ ciImageStatus: 'waiting', ciDiagnosis: { code } });
  });

  it('忽略其他分支、其他工作流的成功，不误认镜像就绪', async () => {
    const { input } = fixture([[200, { workflow_runs: [{ ...run, conclusion: 'success', head_branch: 'other' },
      { ...run, id: 44, conclusion: 'success', path: '.github/workflows/ci.yml' }] }], [404, { message: 'Not Found' }]]);
    expect(await diagnoseCiImage(input)).toMatchObject({ ciImageStatus: 'failed', ciWorkflowRunUrl: '', ciDiagnosis: { code: 'workflow_missing' } });
  });

  it('GitHub 工作流成功仅诊断结果未同步，不越过镜像准入自动部署', async () => {
    const { input } = fixture([[200, { workflow_runs: [{ ...run, conclusion: 'success' }] }]]);
    expect(await diagnoseCiImage(input)).toMatchObject({ ciImageStatus: 'failed', ciDiagnosis: { code: 'result_unsynced' } });
  });

  it('限流不是构建失败，也不能解释成未触发', async () => {
    const { input, audit } = fixture([[429, { message: 'rate limit' }]]);
    expect(await diagnoseCiImage(input)).toMatchObject({ ciWorkflowConclusion: 'status_unknown', ciDiagnosis: { code: 'unknown' } });
    expect(audit.recordImmediate).toHaveBeenCalledWith(expect.objectContaining({ details: expect.objectContaining({ status: 429,
      snapshot: expect.objectContaining({ upstreamMessage: 'rate limit' }) }) }));
  });

  it('拒绝无法解析的工作流，且不保存源码', async () => {
    const { input, audit } = fixture([[200, { workflow_runs: [] }], [200, source('on: [broken\nsecret: dont-store-source')]]);
    expect(await diagnoseCiImage(input)).toMatchObject({ ciDiagnosis: { code: 'startup_failed' } });
    expect(JSON.stringify(audit.recordImmediate.mock.calls)).not.toContain('dont-store-source');
  });

  it('没有权限查询工作流不能推断其不存在', async () => {
    const { input } = fixture([[200, { workflow_runs: [] }], [403, { message: 'Forbidden' }]]);
    expect(await diagnoseCiImage(input)).toMatchObject({ ciDiagnosis: { code: 'unknown' } });
  });

  it('审计无法持久化时不发布看似已确认的诊断', async () => {
    const { input, audit } = fixture([[200, { workflow_runs: [run] }]]);
    audit.recordImmediate.mockRejectedValue(new Error('audit unavailable'));
    await expect(diagnoseCiImage(input)).rejects.toThrow('ci-diagnosis-audit-unavailable');
  });

  it('GitHub App 授权失败也会归为状态未确认并留下失败阶段', async () => {
    const { input, audit, fetchImpl } = fixture([]);
    input.authorization = async () => { throw new Error('installation token unavailable'); };
    expect(await diagnoseCiImage(input)).toMatchObject({ ciDiagnosis: { code: 'unknown' } });
    expect(fetchImpl).not.toHaveBeenCalled();
    expect(audit.recordImmediate).toHaveBeenCalledWith(expect.objectContaining({ details: expect.objectContaining({ phase: 'authorization', status: null }) }));
  });

  it('无法解析的响应保留长度和摘要，不泄漏正文或误报没有构建', async () => {
    const { input, audit } = fixture([]);
    input.fetchImpl = vi.fn(async () => new Response('<html>unexpected upstream</html>', { status: 200 })) as typeof fetch;
    expect(await diagnoseCiImage(input)).toMatchObject({ ciDiagnosis: { code: 'unknown' } });
    expect(audit.recordImmediate).toHaveBeenCalledWith(expect.objectContaining({ details: expect.objectContaining({ parse: 'invalid-json',
      snapshot: expect.objectContaining({ responseBytes: 32, sha256: expect.stringMatching(/^[a-f0-9]{64}$/) }) }) }));
    expect(JSON.stringify(audit.recordImmediate.mock.calls)).not.toContain('unexpected upstream');
  });

  it('新 push、同 SHA 重试和真正完成事件都会使在途诊断过期', () => {
    const branch = { projectId: 'p', branch: 'feature/test', ciTargetSha: sha, ciImageStatus: 'waiting', ciWaitingSince: 'old' } as BranchEntry;
    const before = ciDiagnosisSnapshot(branch);
    for (const update of [{ ciTargetSha: 'b'.repeat(40) }, { ciWaitingSince: 'new' }, { ciImageStatus: 'ready' }, { ciWorkflowRunUrl: 'new-run' }]) {
      expect(ciDiagnosisSnapshot({ ...branch, ...update } as BranchEntry)).not.toBe(before);
    }
  });
});

describe('预构建部署的 GitHub 完成回执', () => {
  const completed = { ...run, path: '.github/workflows/cds-prebuilt.yml@refs/heads/feature/test',
    conclusion: 'success', run_attempt: 1, repository: { full_name: 'Owner/Repo' }, head_repository: { full_name: 'owner/repo' } };

  it.each([1, 2])('只查一次 runs，校验仓库和来源后返回标准回执 URL，执行次数为 %i', async attempt => {
    const { input, audit, fetchImpl } = fixture([[200, { workflow_runs: [{ ...completed, run_attempt: attempt }] }]]);
    const patch = await diagnoseCiImage({ ...input, receiptWorkflow: 'cds-prebuilt.yml' });
    expect(patch).toMatchObject({ ciImageStatus: 'waiting', ciWorkflowConclusion: 'success',
      ciWorkflowRunUrl: 'https://github.com/owner/repo/actions/runs/42' + (attempt > 1 ? '/attempts/2' : ''),
      ciDiagnosis: { targetSha: sha, code: 'result_unsynced' } });
    expect(fetchImpl).toHaveBeenCalledTimes(1);
    expect(fetchImpl).toHaveBeenCalledWith(`https://api.github.com/repos/owner/repo/actions/runs?branch=feature%2Ftest&head_sha=${sha}&per_page=100`,
      expect.objectContaining({ redirect: 'error' }));
    expect(audit.recordImmediate).toHaveBeenCalledTimes(2);
    expect(JSON.stringify(audit.recordImmediate.mock.calls)).not.toContain('must-not-be-logged');
  });

  it.each([
    [], [{ ...completed, repository: undefined }], [{ ...completed, head_repository: undefined }],
    [{ ...completed, repository: { full_name: 'owner/other' } }], [{ ...completed, head_repository: { full_name: 'fork/repo' } }],
    [{ ...completed, head_branch: 'other' }], [{ ...completed, head_sha: sha.slice(0, 7) }],
    [{ ...completed, path: '.github/workflows/branch-image.yml' }], [{ ...completed, conclusion: 'cancelled' }],
    [{ ...completed, id: 0 }], [{ ...completed, run_attempt: undefined }], [{ ...completed, run_attempt: 1.1 }],
    [completed, { ...completed, id: 43, conclusion: 'failure' }],
    [completed, { ...completed, run_attempt: 2, status: 'in_progress' }],
  ].map(runs => ({ runs })))('证据不足不查作业、源码或注释，也不改成终态 (#$#)', async ({ runs }) => {
    const { input, fetchImpl } = fixture([[200, { workflow_runs: runs }]]);
    const patch = await diagnoseCiImage({ ...input, receiptWorkflow: 'cds-prebuilt.yml' });
    expect(patch).toMatchObject({ ciImageStatus: 'waiting', ciWorkflowConclusion: 'status_unknown',
      ciWorkflowRunUrl: '', ciDiagnosis: { code: 'unknown' } });
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });

  it('普通产物诊断也不能把其他仓库的成功当成可信回执', async () => {
    const { input } = fixture([[200, { workflow_runs: [{ ...completed, head_repository: { full_name: 'fork/repo' } }] }]]);
    const patch = await diagnoseCiImage({ ...input, artifactProducer: { workflow: 'cds-prebuilt.yml' } });
    expect(patch.ciWorkflowConclusion).not.toBe('success');
  });
});

describe('CI 成功到镜像确认之间的等待窗口', () => {
  const success = { ...run, conclusion: 'success', run_attempt: 1,
    repository: { full_name: 'owner/repo' }, head_repository: { full_name: 'owner/repo' } };

  it.each([41_128, 881_128, 899_999])('经过 %i ms 不发失败结论，仍需独立核验镜像', async waitedMs => {
    const { input, audit, fetchImpl } = fixture([[200, { workflow_runs: [success] }]]);
    const patch = await diagnoseCiImage({ ...input, waitedMs });
    expect(patch).toMatchObject({ ciImageStatus: 'waiting', ciWorkflowConclusion: 'success',
      ciDiagnosis: { code: 'result_unsynced', targetSha: sha }, ciWorkflowRunUrl: 'https://github.com/owner/repo/actions/runs/42' });
    expect(patch.ciImageError).not.toMatch(/超时|请重新/);
    expect(fetchImpl).toHaveBeenCalledTimes(1);
    expect(audit.recordImmediate).toHaveBeenCalledTimes(2);
  });

  it.each([900_000, 900_001])('达到预算 %i ms 后明确是 CDS 等回执超时，保留 GitHub 成功结论', async waitedMs => {
    const { input } = fixture([[200, { workflow_runs: [success] }]]);
    expect(await diagnoseCiImage({ ...input, waitedMs })).toMatchObject({
      ciImageStatus: 'failed', ciWorkflowConclusion: 'success',
      ciDiagnosis: { code: 'result_unsynced', title: expect.stringMatching(/CDS.*超时/) },
    });
  });

  it('使用配置的等待上限，真实构建失败不延后', async () => {
    const { input } = fixture([[200, { workflow_runs: [success] }], [200, { workflow_runs: [{ ...success, conclusion: 'failure' }] }]]);
    expect(await diagnoseCiImage({ ...input, waitedMs: 2000, timeoutMs: 2000 })).toMatchObject({ ciImageStatus: 'failed' });
    expect(await diagnoseCiImage({ ...input, waitedMs: 1 })).toMatchObject({ ciImageStatus: 'failed', ciDiagnosis: { code: 'build_failed' } });
  });

  it('同提交同地址重跑改变快照，旧响应不能覆盖刚到的进度', () => {
    const ciRunTiming = { targetSha: sha, runId: 42, attempt: 1 };
    const branch = { projectId: 'p', branch: 'feature/test', ciTargetSha: sha, ciRunTiming, ciImageStatus: 'waiting' } as BranchEntry;
    for (const change of [{ runId: 44 }, { attempt: 2 }, { receivedAt: '2026-12-18T17:00:20Z' }]) {
      expect(ciDiagnosisSnapshot({ ...branch, ciRunTiming: { ...ciRunTiming, ...change } })).not.toBe(ciDiagnosisSnapshot(branch));
    }
  });
});
