/*
 * 守卫：自更新的「重启前等待」必须可见，restartStatus 只有一处判定。
 *
 * 2026-09-16 两次自更新：记录 success、cdscli 报 restarted:true、self status 说 incomplete，
 * 其实都在等在途部署排空（最多 5 分钟），只是这段等待对谁都不可见。
 * 四组用例：判定矩阵；人话文案；三条重启路由都把进度接上了；cdscli 只在确认换进程后才报完成。
 */
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

import { afterEach, describe, expect, it } from 'vitest';
import { drainInFlightDeploys, SelfUpdateRestartBlockedError } from '../../src/services/deploy-drain.js';

import {
  NO_RESTART_UPDATE_MODES,
  describeRestartWait,
  summarizeDrain,
  getRestartWait,
  isNoRestartUpdateMode,
  resolveRestartStatus,
  setRestartWait,
  type RestartWaitState,
} from '../../src/services/self-restart-wait.js';

const T0 = '2026-09-16T08:16:46.000Z';
const before = '2026-09-16T08:10:00.000Z';
const after = '2026-09-16T08:21:58.000Z';
const success = { status: 'success', updateMode: 'restart', ts: T0 };
const wait = (over: Partial<RestartWaitState> = {}): RestartWaitState => ({
  source: 'api.self-update', phase: 'draining-deploys', since: 0, waitedMs: 65_000, timeoutMs: 300_000, pendingRuns: ['dr_a', 'dr_b'], ...over,
});

afterEach(() => setRestartWait(null));

it('保留的后续推送不计作正在执行的操作，单独列出恢复条件', () => {
  const text = describeRestartWait(wait({ progress: { operations: 1, heldWebhooks: 2 } }));
  expect(text).toContain('等待 1 个操作结束');
  expect(text).toContain('2 笔同分支推送已保存');
  expect(text).toContain('内存恢复或本次更新结束');
  expect(describeRestartWait(wait())).not.toContain('同分支推送');
});

describe('restartStatus 判定矩阵', () => {
  it('正在等待（排空 / 落盘 / 换进程）→ pending，不管上一条记录怎么写', () => {
    expect(resolveRestartStatus({ activeSelfUpdate: null, restartWait: wait(), lastSelfUpdate: success, daemonReadyAt: null, pidStartedAt: before })).toBe('pending');
    expect(resolveRestartStatus({ activeSelfUpdate: null, restartWait: wait({ phase: 'spawning' }), lastSelfUpdate: success, daemonReadyAt: null, pidStartedAt: before })).toBe('pending');
  });

  it('自更新还在跑 → pending', () => {
    expect(resolveRestartStatus({ activeSelfUpdate: { id: 'x' }, restartWait: null, lastSelfUpdate: null, daemonReadyAt: null, pidStartedAt: before })).toBe('pending');
  });

  it('记录 success 且进程晚于记录时刻 → completed（pid 或 daemonReadyAt 任一成立）', () => {
    expect(resolveRestartStatus({ activeSelfUpdate: null, restartWait: null, lastSelfUpdate: success, daemonReadyAt: null, pidStartedAt: after })).toBe('completed');
    expect(resolveRestartStatus({ activeSelfUpdate: null, restartWait: null, lastSelfUpdate: success, daemonReadyAt: after, pidStartedAt: before })).toBe('completed');
  });

  it('记录 success 但进程仍是更新前那个 → incomplete（真的没换）', () => {
    expect(resolveRestartStatus({ activeSelfUpdate: null, restartWait: null, lastSelfUpdate: success, daemonReadyAt: before, pidStartedAt: before })).toBe('incomplete');
    expect(resolveRestartStatus({ activeSelfUpdate: null, restartWait: null, lastSelfUpdate: success, daemonReadyAt: null, pidStartedAt: null })).toBe('incomplete');
  });

  it('deferred（更新已接受、推迟执行）→ pending', () => {
    expect(resolveRestartStatus({ activeSelfUpdate: null, restartWait: null, lastSelfUpdate: { status: 'deferred', updateMode: 'restart', ts: T0 }, daemonReadyAt: null, pidStartedAt: before })).toBe('pending');
  });

  it('不换进程的档位（web-only / doc-only / noOp）/ 失败记录 / 没有记录 → not_required', () => {
    // Codex #1543 P2：之前只豁免 web-only，强制同步走 doc-only 快路径之后 self-status 永远 incomplete
    for (const updateMode of NO_RESTART_UPDATE_MODES) {
      expect(resolveRestartStatus({ activeSelfUpdate: null, restartWait: null, lastSelfUpdate: { ...success, updateMode }, daemonReadyAt: null, pidStartedAt: before }), updateMode).toBe('not_required');
    }
    expect(isNoRestartUpdateMode('restart')).toBe(false);
    expect(isNoRestartUpdateMode('prebuilt')).toBe(false);
    expect(isNoRestartUpdateMode(undefined)).toBe(false);
    expect(resolveRestartStatus({ activeSelfUpdate: null, restartWait: null, lastSelfUpdate: { ...success, status: 'failed' }, daemonReadyAt: null, pidStartedAt: before })).toBe('not_required');
    expect(resolveRestartStatus({ activeSelfUpdate: null, restartWait: null, lastSelfUpdate: null, daemonReadyAt: null, pidStartedAt: before })).toBe('not_required');
  });

  it('等待状态是进程内单例：set 了就能 get，清掉就没了', () => {
    setRestartWait(wait());
    expect(getRestartWait()?.pendingRuns).toEqual(['dr_a', 'dr_b']);
    setRestartWait(null);
    expect(getRestartWait()).toBeNull();
  });
});

describe('等待文案：在等谁、等了多久、最多等多久', () => {
  it('超时取消同样按操作数显示，不改变闸门或取消回执的原始 ID', async () => {
    const item = { status: 'preparing', branchId: 'a', operationId: 'op', operationGeneration: 2 };
    const outcome = await drainInFlightDeploys({
      listRuns: () => [{ ...item, kind: 'deployment', id: 'dr1' }, { ...item, id: 'operation:op' }],
      now: () => 0, sleep: async () => {}, timeoutMs: 0,
    });
    expect(outcome).toMatchObject({ drained: false, remaining: ['dr1', 'operation:op'], remainingOperations: 1 });
    const error = new SelfUpdateRestartBlockedError(outcome.remaining, outcome.waitedMs, outcome.remainingOperations);
    expect(error.message).toContain('1 个在途操作');
    expect(error.remaining).toEqual(['dr1', 'operation:op']);
  });
  it('一笔部署和一份同代租约只计一次，排空仍保留全部原始 ID', () => {
    const same = { branchId: 'a', operationId: 'op', operationGeneration: 1 };
    const runs = [{ ...same, id: 'dr1', kind: 'deployment' as const }, { ...same, id: 'operation:op' }];
    const mem = { ...same, reason: 'memory-headroom' as const, enqueuedAt: 10000,
      memory: { availableMB: 320.4, requiredMB: 1536, requestedMB: 512, headroomMB: 1024, reservedMB: 0, deficitMB: 1215.6 } };
    const progress = summarizeDrain(runs, [mem, { ...mem, profileId: 'b', enqueuedAt: 20000 },
      { ...mem, operationGeneration: 2 }, { ...mem, branchId: 'other' }], 1200000);
    expect(progress).toMatchObject({ operations: 1, startMemory: { operations: 1, services: 2, earliestDeadline: 1210000 } });
    const text = describeRestartWait(wait({ pendingRuns: runs.map(r => r.id), progress }));
    expect(text).toContain('等待 1 个操作结束');
    expect(text).toContain('2 个服务等待启动内存');
    expect(text).toContain('可用 320 MB，单项至少需要 1536 MB');
    expect(text).toContain('还可等 1145 秒');
    expect(runs).toHaveLength(2);
    for (const other of [{ branchId: 'b' }, { operationGeneration: 0 }, { operationGeneration: 2 },
      { operationGeneration: undefined }, { operationId: 'op2' }, { kind: 'release' as const }]) {
      expect(summarizeDrain([{ ...runs[0], ...other }, runs[1]]).operations).toBe(2);
    }
    expect(summarizeDrain([...runs, { ...runs[0], id: 'dr2' }]).operations).toBe(2);
  });
  it('排空阶段写出在途数量、已等秒数、上限，并说清超时会怎样', () => {
    const t = describeRestartWait(wait({ blockers: ['验收项目 / main'] }));
    expect(t).toContain('等待安全重启');
    expect(t).toContain('2 个操作结束（验收项目 / main）');
    expect(t).toContain('已等 65 秒');
    expect(t).toContain('最多等待 5 分钟');
    expect(t).toContain('操作结束后继续，超时则结束本次更新');
  });
  it('落盘与换进程阶段各有自己的话', () => {
    expect(describeRestartWait(wait({ phase: 'flushing', waitedMs: 70_000 }))).toContain('落盘');
    expect(describeRestartWait(wait({ phase: 'spawning' }))).toContain('换进程');
  });
});

describe('接线守卫', () => {
  const read = (rel: string): string => readFileSync(fileURLToPath(new URL(rel, import.meta.url)), 'utf8');
  const codeOf = (src: string): string => src.replace(/^[ \t]*\/\*[\s\S]*?\*\//gm, '').replace(/^\s*\/\/.*$/gm, '');
  const branches = codeOf(read('../../src/routes/branches.ts'));
  const cli = read('../../../.claude/skills/cds/cli/cdscli.py');
  const tab = codeOf(read('../../web/src/pages/cds-settings/tabs/MaintenanceTab.tsx'));

  it('restartStatus 只在 self-restart-wait.ts 判一次：两条 self-status 路由都不再自己比 pid 与更新时刻', () => {
    expect(branches).toContain('resolveRestartStatus({');
    expect(branches).not.toMatch(/confirmedByPid\s*=/);
    expect(branches).toContain('restartWait,');
    // 普通 GET /api/self-status 在 server.ts，cdscli 与维护页打的是它（Codex #1543 P2）
    const server = codeOf(read('../../src/server.ts'));
    expect(server).toContain('resolveRestartStatus({');
    expect(server).toContain('restartWait,');
    expect(server).not.toMatch(/pidMs >= updateMs \? 'completed' : 'incomplete'/);
  });

  it('三条重启路由都把排空进度接到了 SSE（自更新 / 仅重启 / 强制同步）', () => {
    const sources = [...branches.matchAll(/source: '(api\.self-update|api\.self-restart|api\.self-force-sync)',\s*\n\s*onProgress:/g)].map((m) => m[1]);
    expect([...new Set(sources)].sort()).toEqual(['api.self-force-sync', 'api.self-restart', 'api.self-update']);
  });

  it('排空每一轮都把等待状态写进单例，换进程前进入 spawning，重启没生效时清掉', () => {
    expect(branches).toMatch(/onWait: \(pending, waitedMs\) => \{[\s\S]{0,900}setRestartWait\(state\)/);
    expect(branches).toMatch(/phase: 'spawning'/);
    expect(branches).toMatch(/endSelfUpdateDrain\(\);\s*setRestartWait\(null\);\s*console\.warn\('\[self-update\] 重启未生效/);
  });

  it('cdscli 以 restartStatus=completed 为准才报 restarted:true，不再靠 healthz 200', () => {
    expect(cli).toContain('rs in ("completed", "not_required")');
    expect(cli).toContain('"restarted": True');
    expect(cli).not.toContain('"restarted": not no_wait');
    expect(cli).toContain('/api/self-status');
  });

  it('cdscli 把不需要重启的更新当成功（restarted:false），不等 9 分钟再报失败（Codex #1543 P1）', () => {
    // done 事件里就带了 mode：不换进程的档位当场收工
    expect(cli).toContain('if done_mode in _NO_RESTART_UPDATE_MODES:');
    expect(cli).toMatch(/"restarted": False, "restartStatus": "not_required", "updateMode": done_mode/);
    // 轮询里看到 not_required 也是终态，且是成功
    expect(cli).toMatch(/if final_status == "not_required":\s*\n\s*ok\(/);
  });

  it('不换进程的档位清单：cdscli 与 TS 同源，且每一档都在 types.ts 的 updateMode 联合里', () => {
    const m = cli.match(/_NO_RESTART_UPDATE_MODES = \(([^)]*)\)/);
    expect(m, 'cdscli 里找不到 _NO_RESTART_UPDATE_MODES').toBeTruthy();
    const pyModes = [...m![1].matchAll(/"([^"]+)"/g)].map((x) => x[1]);
    expect(pyModes).toEqual([...NO_RESTART_UPDATE_MODES]);
    const types = read('../../src/types.ts');
    const union = types.match(/updateMode\?: ([^;]+);/);
    expect(union).toBeTruthy();
    for (const mode of NO_RESTART_UPDATE_MODES) expect(union![1], mode).toContain(`'${mode}'`);
  });

  it('维护页在 pending 时把等待文案摆成横幅', () => {
    expect(tab).toMatch(/restartStatus === 'pending' && data\.restartWait/);
    expect(tab).toContain('data.restartWait.message');
  });
});
