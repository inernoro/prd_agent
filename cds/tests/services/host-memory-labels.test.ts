import { afterEach, describe, it, expect, vi } from 'vitest';
import { parseOwnershipHints, summarizeHostMemory, type MemoryClaims } from '../../src/services/host-memory-inventory.js';
import { ResourceUsageSampler, requestHostMemoryInventory, __setLatestResourceUsageForTests } from '../../src/services/resource-usage-sampler.js';
import type { StateService } from '../../src/services/state.js';

const mb = 1024 * 1024;
const first = '012345678901', second = 'abcdef123456';
afterEach(() => { __setLatestResourceUsageForTests(null); vi.useRealTimers(); });

describe('本机内存归属只向所有者提供固定分类合计', () => {
  it.each([
    'name|xyz|typed', 'name|012345678901|label-value', 'name|012345678901|typed|other',
    '|012345678901|managed', 'name|012345678901|compose\nname|abcdef123456|typed',
    'one|012345678901|agent\ntwo|012345678901|job', 'name;cmd|012345678901|typed',
  ])('拒绝整份不确定的 Docker 输出 %j', bad => {
    expect(parseOwnershipHints(bad)).toBeNull();
  });
  it('只细分清单外的容器，身份不符或不完整时保留未知，不输出原始标识', () => {
    const names = ['mock-private', 'same-name-rebuilt', 'not-measured', 'registered', 'changed'];
    const hints = parseOwnershipHints(names.map((name,i) => name + '|' + i.toString().repeat(12) + '|managed').join('\n'))!;
    const stats = new Map(names.filter((_, i) => i !== 2).map((name, i) =>
      [name, { id: i === 0 ? '0'.repeat(64) : second, memUsedBytes: mb * (i+1) }]));
    const claims: MemoryClaims = new Map([['registered', {owner:'project',group:'branch'}]]);
    const end: MemoryClaims = new Map([...claims, ['changed',{owner:'other',group:'branch'}]]);
    const frame = summarizeHostMemory(new Set(names), claims, end, stats, 1000, 30000, 20, hints);
    expect(frame.groups.unmatched).toEqual({running:3,measured:2,memMiB:3});
    expect(frame.groups.ambiguous.running).toBe(1);
    expect(frame.unmatchedByLabel.managed).toEqual({running:1,measured:1,memMiB:1});
    expect(frame.unmatchedByLabel.unknown).toEqual({running:2,measured:1,memMiB:2});
    expect(frame.differenceMiB).toBeNull();
    expect(JSON.stringify(frame)).not.toMatch(/mock-private|same-name-rebuilt|abcdef123456/);
  });
  it('仅盘点期间替换原有扫描，失败时恢复常规采样，超时后不额外扫描', async () => {
    vi.useFakeTimers({toFake:['Date']});
    const provider = {
      getRunningOwnershipHints: vi.fn(async () => parseOwnershipHints('fixture|' + first + '|compose')),
      getRunningContainerNamesSnapshot: vi.fn(async () => new Set(['fixture'])),
      getServiceStats: vi.fn(async () => new Map([['fixture', {id:first,cpuPercent:1,memUsedBytes:2*mb}]])),
    };
    const sampler = new ResourceUsageSampler({getAllBranches:() => []} as unknown as StateService, provider);
    await sampler.sampleOnce();
    expect(provider.getRunningOwnershipHints).not.toHaveBeenCalled();
    expect(requestHostMemoryInventory()).toBeNull();
    await sampler.sampleOnce();
    expect(provider.getRunningContainerNamesSnapshot).toHaveBeenCalledTimes(1);
    expect(requestHostMemoryInventory()?.unmatchedByLabel.compose.memMiB).toBe(2);
    provider.getRunningOwnershipHints.mockRejectedValueOnce(new Error('unavailable'));
    const failedAt = Date.now();
    const degraded = await sampler.sampleOnce();
    expect(degraded?.lastIncompleteAt).toBe(failedAt);
    expect(provider.getRunningContainerNamesSnapshot).toHaveBeenCalledTimes(2);
    expect(requestHostMemoryInventory()?.unmatchedByLabel.unknown.memMiB).toBe(2);
    vi.setSystemTime(failedAt+10_000);
    expect((await sampler.sampleOnce())?.lastIncompleteAt).toBe(failedAt);
    expect(requestHostMemoryInventory()?.unmatchedByLabel.compose.memMiB).toBe(2);
    vi.setSystemTime(failedAt+86400000);
    expect((await sampler.sampleOnce())?.lastIncompleteAt).toBe(failedAt);
    expect(provider.getRunningOwnershipHints).toHaveBeenCalledTimes(3);
    expect(provider.getRunningContainerNamesSnapshot).toHaveBeenCalledTimes(3);
  });
});
