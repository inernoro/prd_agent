import { describe, expect, it, vi } from 'vitest';
import type { ArtifactAdmission } from '../../src/services/artifact-admission.js';
import { artifactInspectionContext } from '../../src/services/artifact-admission.js';
import { ARTIFACT_WAIT_LIMIT, planArtifactConflict } from '../../src/services/artifact-conflict.js';
import { readArtifactConflict } from '../../src/shared/artifact-verification-metrics.js';
import { MockShellExecutor } from '../../src/services/shell-executor.js';

const sha = 'b'.repeat(40), revision = 'a'.repeat(40);
const receipt = 'https://github.com/inernoro/prd_agent/actions/runs/42';
const initial: ArtifactAdmission = { state: 'waiting', reason: 'missing', checkedAt: '', targetCommitSha: sha, artifacts: [] };
const blocked: ArtifactAdmission = { ...initial, executorId: 'local', reason: 'revision-mismatch', profileIds: ['api'],
  conflict: { kind: 'inputs-different', candidate: 'pending-local', revision, digest: 'sha256:' + 'c'.repeat(64) } };
const options = { now: 1, deadline: ARTIFACT_WAIT_LIMIT, immutable: false, building: false };

describe('相同部署的镜像冲突退避与终止', () => {
  it('以前一次到期时间推进，毫秒级核验耗时不会吞掉第六分钟的复查', () => {
    // Real-clock replay. The sixth tick arrived at 360395 ms. The second
    // inspection had reported at 120395 ms, before finishing CI diagnosis.
    let previous = initial;
    const rounds: number[] = [];
    for (const tick of [0, 60388, 120389, 180391, 240391, 300394, 360395, 420395, 480406,
      540407, 600411, 660411, 720413, 780414, 840418, 900418]) {
      if ((previous.conflictWait?.nextAt ?? 0) > tick) continue;
      const now = tick + (tick ? 19 : 111);
      const plan = planArtifactConflict(previous, blocked, { ...options, now });
      rounds.push(tick);
      if (plan.failure) break;
      previous = { ...blocked, conflictWait: plan.wait };
    }
    expect(rounds).toEqual([0, 120389, 360395, 900418]);
    expect(previous.conflictWait?.since).toBe(111);
  });
  it('重启、长时间排队和提前唤醒不连续追补旧时点，仍遵守本次部署的截止时间', () => {
    const first = planArtifactConflict(initial, blocked, options);
    const prior = { ...blocked, conflictWait: first.wait };
    for (const now of [200, 300002, 600000]) {
      const next = planArtifactConflict(prior, blocked, { ...options, now });
      expect(next.wait?.nextAt).toBe(now + 240000);
    }
    expect(planArtifactConflict(prior, blocked, { ...options, now: 180001 }).wait?.nextAt).toBe(360001);
    const receiptAt = 121002;
    const fresh = planArtifactConflict(prior, blocked, { ...options, now: receiptAt, receipt });
    expect(fresh.wait?.nextAt).toBe(receiptAt + 60000);
    expect(fresh.wake).toBe(receipt);
    const last = planArtifactConflict(prior, blocked, { ...options, now: 899000 });
    expect(last.wait?.nextAt).toBe(900001);
    expect(planArtifactConflict(prior, blocked, { ...options, now: 900001 }).failure?.code).toBe('deployment.artifact_conflict');
  });
  it.each(['revision-mismatch', 'platform-mismatch'] as const)('六小时的 354 次调度遇到 %s 最多核验四次，旧执行器同样受限', reason => {
    let previous = initial, count = 0, finished = 0;
    for (let i = 0; i < 354; i++) {
      const now = i * 61_250;
      if (finished || (previous.conflictWait?.nextAt ?? 0) > now) continue;
      count++;
      const result = { ...blocked, reason, conflict: undefined };
      const plan = planArtifactConflict(previous, result, { ...options, now });
      if (plan.failure) finished = now;
      else previous = { ...result, conflictWait: plan.wait };
    }
    expect(count).toBe(4);
    expect(finished).toBeGreaterThanOrEqual(900_000);
    expect(finished).toBeLessThan(962_000);
  });
  it('生产回执只触发一次新核验，固定冲突不循环，换目标或摘要不复用结论', () => {
    const plan = planArtifactConflict(initial, blocked, { ...options, receipt });
    expect(plan.wake).toBe(receipt);
    const previous = { ...blocked, conflictWait: plan.wait };
    expect(planArtifactConflict(previous, blocked, { ...options, receipt }).failure).toMatchObject({
      serviceId: 'api', code: 'deployment.artifact_conflict', owner: 'unknown', evidenceRefs: [receipt],
    });
    for (const next of [{ ...blocked, targetCommitSha: 'd'.repeat(40) }, { ...blocked, profileIds: ['other'] },
      { ...blocked, executorId: 'different' }, { ...blocked, conflict: { ...blocked.conflict!, revision: sha } }]) {
      expect(planArtifactConflict(previous, next, { ...options, receipt }).failure).toBeUndefined();
    }
    expect(planArtifactConflict(previous, { ...blocked, state: 'ready' }, options)).toEqual({});
    expect(planArtifactConflict(previous, { ...blocked, reason: 'missing' }, options)).toEqual({});
  });
  it('仍在构建时保留原等待期限，迟到成功回执可以唤醒，不能为旧的失败续期', () => {
    const prior = { ...blocked, conflictWait: { since: 1, nextAt: 2, checks: 4 } };
    const late = { ...options, now: 30 * 60_000 };
    expect(planArtifactConflict(prior, blocked, { ...late, building: true }).wait!.nextAt).toBeGreaterThan(late.now);
    expect(planArtifactConflict(prior, blocked, { ...late, receipt }).wake).toBe(receipt);
    expect(planArtifactConflict(prior, blocked, { ...late, building: true, now: late.deadline }).failure).toBeDefined();
    expect(planArtifactConflict(prior, blocked, { ...late, receipt, now: late.deadline }).failure).toBeDefined();
    expect(planArtifactConflict(initial, blocked, { ...options, immutable: true }).failure).toBeDefined();
  });
  it('Git 返回 1 才能断言有差异，读取失败或容量不足仍为未知', async () => {
    const shell = new MockShellExecutor();
    const read = vi.fn().mockResolvedValueOnce({ exitCode: 1 }).mockResolvedValueOnce({ exitCode: 128 });
    Object.assign(shell, { execBackgroundObservation: read });
    const cmp = artifactInspectionContext(shell, undefined, '/repo', () => {}).isComponentUnchangedSince!;
    expect(await cmp(revision, sha, ['api'])).toBe(false);
    await expect(cmp(revision, sha, ['api'])).rejects.toThrow('Release Git read failed');
  });
  it('远端诊断仅保留归一化内容身份与枚举，不允许原始文本进入回执', () => {
    expect(readArtifactConflict({ kind: 'inputs-different', candidate: 'other' })).toBeUndefined();
    expect(readArtifactConflict({ ...blocked.conflict, kind: 'secret' })).toBeUndefined();
    expect(JSON.stringify(readArtifactConflict({ ...blocked.conflict, revision: 'secret', digest: 'secret', log: 'secret' }))).not.toContain('secret');
  });
});
