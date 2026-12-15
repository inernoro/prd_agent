import { afterEach, describe, expect, it, vi } from 'vitest';
import type { BranchEntry } from '../../src/types.js';
import type { StateService } from '../../src/services/state.js';
import {
  ResourceUsageSampler, __setLatestResourceUsageForTests, forgetConfirmedStoppedContainers,
  collectServiceLoad,
  getLatestResourceUsage, getServiceHotspots,
} from '../../src/services/resource-usage-sampler.js';

const MB = 1024 * 1024;
const interval = 45_000;
const stat = (cpuPercent = 1, memUsedMB = 2, id?: string) => ({ cpuPercent, memUsedBytes: memUsedMB * MB, id });

function branch(projectId: string, containerName: string, branchName = 'main', profileId = 'api'): BranchEntry {
  return {
    id: projectId + '-' + branchName, projectId, branch: branchName, status: 'running', worktreePath: '/private/root',
    createdAt: '2026-12-15', services: { [profileId]: { profileId, containerName, status: 'running', hostPort: 1234 } },
  };
}

function sample(branches: BranchEntry[], rows: Record<string, ReturnType<typeof stat>>) {
  const state = { getAllBranches: vi.fn(() => branches) };
  const provider = {
    getRunningContainerNamesSnapshot: vi.fn(async (): Promise<Set<string> | null> => new Set(Object.keys(rows))),
    getServiceStats: vi.fn(async () => new Map(Object.entries(rows))),
  };
  const sampler = new ResourceUsageSampler(state as unknown as StateService, provider, interval);
  return { sampler, state, provider };
}

afterEach(() => {
  vi.restoreAllMocks();
  __setLatestResourceUsageForTests(null);
});

it('负载峰值按真实采样分别保留两个项目的 CPU 和内存大户，过期清空',async()=>{
  const {sampler,provider}=sample([branch('p1','hidden-one'),branch('p2','hidden-two')],
    {'hidden-one':stat(100.48,6),'hidden-two':stat(10,520)});
  const frame=await sampler.sampleOnce();
  const at=frame!.sampledAt;
  expect(collectServiceLoad(at)).toEqual({at,
    cpu:{project:'p1',branchId:'p1-main',service:'api',cpuPercent:100.5,memUsedMB:6},
    memory:{project:'p2',branchId:'p2-main',service:'api',cpuPercent:10,memUsedMB:520},
  });
  expect(collectServiceLoad(at-1)).toBeUndefined();
  expect(collectServiceLoad(at+60000)).toBeUndefined();
  expect(provider.getServiceStats).toHaveBeenCalledTimes(1);
  forgetConfirmedStoppedContainers(['hidden-one']);
  expect(collectServiceLoad(at)?.cpu.project).toBe('p2');
});

describe('service hotspots from the shared resource sampler', () => {
  it('reads the exact project frame without resampling, exposing raw runtime identities, or sharing mutable rows', async () => {
    const { sampler, provider, state } = sample([
      branch('p1', 'container-one'), branch('p1', 'container-two', '特性/test'), branch('p2', 'elsewhere'),
    ], { 'container-one': stat(13.769, 2.7), 'container-two': stat(102.4, 64), elsewhere: stat(150, 150), unowned: stat() });
    expect(getServiceHotspots('p1')).toBeNull();
    const snapshot = await sampler.sampleOnce();
    expect(getServiceHotspots('p1')).toEqual({
      sampledAt: snapshot!.sampledAt, intervalMs: interval,
      services: [
        { branch: '特性/test', service: 'api', cpuPercent: 102.4, memUsedMB: 64 },
        { branch: 'main', service: 'api', cpuPercent: 13.8, memUsedMB: 3 },
      ],
    });
    getServiceHotspots('p1')!.services[0].cpuPercent = 0;
    expect(getServiceHotspots('p1')!.services[0].cpuPercent).toBe(102.4);
    expect(getServiceHotspots('p2')!.services).toEqual([{ branch: 'main', service: 'api', cpuPercent: 150, memUsedMB: 150 }]);
    expect(getServiceHotspots('p3')).toBeNull();
    expect(getLatestResourceUsage()).toBe(snapshot);
    expect(snapshot).not.toHaveProperty('services');
    for (const fn of [state.getAllBranches, provider.getRunningContainerNamesSnapshot, provider.getServiceStats]) {
      expect(fn).toHaveBeenCalledTimes(1);
    }
  });

  it('retains only the union of each project’s five highest CPU and memory consumers', async () => {
    const entries = Array.from({ length: 30 }, (_, i) => branch('p', 'raw-' + i, 'feature/' + i));
    const rows = Object.fromEntries(entries.map((_, i) => ['raw-' + i, stat(i, 100 - i)]));
    await sample([...entries, branch('other', 'other-app')], { ...rows, 'other-app': stat(1, 1) }).sampler.sampleOnce();
    expect(getServiceHotspots('p')!.services.map(s => s.branch)).toEqual(
      [29, 28, 27, 26, 25, 4, 3, 2, 1, 0].map(i => 'feature/' + i));
    expect(getServiceHotspots('other')!.services).toHaveLength(1);
    const correlated = Object.fromEntries(entries.map((_, i) => ['raw-' + i, stat(i, i)]));
    await sample(entries, correlated).sampler.sampleOnce();
    expect(getServiceHotspots('p')!.services).toHaveLength(5);
    expect(getServiceHotspots('other')).toBeNull();
  });

  it('keeps serving, replacement, and retained costs separate even when the active reference aliases the service', async () => {
    const b = branch('p', 'active');
    const svc = b.services.api;
    svc.status = 'building';
    svc.servingRuntime = { containerName: 'active', hostPort: 1234, containerId: 'a'.repeat(64) };
    svc.pendingRuntime = { containerName: 'pending', hostPort: 1235 };
    svc.retainedRuntimes = [{ containerName: 'old', hostPort: 1236 }];
    const { sampler } = sample([b], { active: stat(1, 1, 'a'.repeat(12)), pending: stat(3), old: stat(2) });
    await sampler.sampleOnce();
    const before = getServiceHotspots('p')!.services;
    expect(before.map(row => [row.service, row.cpuPercent])).toEqual([['api · 候选', 3], ['api · 保留', 2], ['api', 1]]);
    Object.assign(svc, svc.pendingRuntime);
    svc.pendingRuntime = undefined;
    await sampler.sampleOnce();
    expect(getServiceHotspots('p')!.services).toEqual(before);
    forgetConfirmedStoppedContainers(['pending', 'old']);
    expect(getServiceHotspots('p')!.services).toEqual([before[2]]);
    forgetConfirmedStoppedContainers(['active']);
    expect(getServiceHotspots('p')).toBeNull();
  });

  it('does not attribute collisions, remote or static services, a reused name, or invalid labels and measurements', async () => {
    const first = branch('p1', 'shared');
    const second = branch('p2', 'shared');
    const replaced = branch('p1', 'reused', 'before');
    replaced.services.api.containerId = 'b'.repeat(64);
    const site = branch('p1', 'static', 'site');
    site.services.api.runtimeKind = 'static';
    const rows = { shared: stat(), reused: stat(1, 1, 'c'.repeat(12)), static: stat(), remote: stat(),
      secret: stat(), unknown: stat(NaN), invalid: stat(5, -1), zero: stat(0, 0) };
    await sample([first, second, replaced, site, { ...branch('p1', 'remote'), executorId: 'remote-1' },
      branch('p1', 'secret', 'unsafe\n<script>'), branch('p1', 'unknown', 'invalid'), branch('p1', 'invalid', 'negative'),
      { ...branch('p1', 'zero', 'valid'), executorId: 'master-1' }], rows).sampler.sampleOnce();
    expect(getServiceHotspots('p1')!.services).toEqual([{ branch: 'valid', service: 'api', cpuPercent: 0, memUsedMB: 0 }]);
    expect(getServiceHotspots('p2')).toBeNull();
  });

  it('does not revive a confirmed stop during a slow stats call', async () => {
    const { sampler, provider } = sample([branch('p', 'one'), branch('p', 'two', 'second')], { one: stat(), two: stat() });
    provider.getServiceStats.mockImplementationOnce(async () => {
      forgetConfirmedStoppedContainers(['one']);
      return new Map([['one', stat()], ['two', stat()]]);
    });
    await sampler.sampleOnce();
    expect(getServiceHotspots('p')!.services.map(row => row.branch)).toEqual(['second']);
  });

  it('does not extend the freshness window on failure or fabricate zeros from an incomplete frame', async () => {
    const now = Date.now();
    const clock = vi.spyOn(Date, 'now').mockReturnValue(now);
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const { sampler, provider } = sample([branch('p', 'svc')], { svc: stat() });
    await sampler.sampleOnce();
    clock.mockReturnValue(now + interval);
    provider.getRunningContainerNamesSnapshot.mockResolvedValueOnce(null);
    await sampler.sampleOnce();
    expect(getServiceHotspots('p')?.sampledAt).toBe(now);
    clock.mockReturnValue(now + interval * 2);
    expect(getServiceHotspots('p')).toBeNull();
    expect(getLatestResourceUsage()?.sampledAt).toBe(now);
    provider.getServiceStats.mockResolvedValueOnce(new Map());
    await sampler.sampleOnce();
    expect(getServiceHotspots('p')).toBeNull();
  });
});
