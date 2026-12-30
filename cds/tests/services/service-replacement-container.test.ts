import {unitBindMountInspector} from '../helpers/storage-bind-fixture.js';
import { describe, expect, it, vi } from 'vitest';
import { ContainerService } from '../../src/services/container.js';
import { MockShellExecutor } from '../../src/services/shell-executor.js';
import type { BranchEntry, CdsConfig } from '../../src/types.js';
import { branchAppNetworkName } from '../../src/services/branch-network.js';

function fixture() {
  const shell = new MockShellExecutor();
  const container = new ContainerService(shell, { dockerNetwork: 'shared', sharedEnv: {}, repoRoot: '/tmp' } as CdsConfig, undefined, undefined, undefined, undefined, unitBindMountInspector);
  const entry = { id: 'branch', projectId: 'project' } as BranchEntry;
  const runtime = { containerName: 'old-api', containerId: 'a'.repeat(64), hostPort: 10001, networkName: 'old-network' };
  const identity = { id: runtime.containerId, running: true, branch: entry.id, project: entry.projectId,
    profile: 'api', networks: { 'old-network': { Aliases: ['api'] } } };
  shell.addResponsePattern(/docker inspect.*"running"/, () => ({ stdout: JSON.stringify(identity), stderr: '', exitCode: 0 }));
  const remove = vi.spyOn(container, 'remove').mockResolvedValue(undefined);
  return { shell, container, entry, runtime, identity, remove };
}

describe('替换运行身份与回收证明', () => {
  it('缺少主网络记录时只接受唯一的别名匹配，歧义时保持旧入口且不改变网络', async () => {
    const f = fixture();
    const runtime = { ...f.runtime, networkName: undefined };
    expect((await f.container.inspectOwnedRuntime(f.entry, 'api', runtime))?.networkName).toBe('old-network');
    Object.assign(f.identity.networks, { candidate: { Aliases: ['api'] } });
    await expect(f.container.inspectOwnedRuntime(f.entry, 'api', runtime)).rejects.toThrow('旧服务网络关系无法确认，保持旧入口');
    expect((await f.container.inspectOwnedRuntime(f.entry, 'api', f.runtime))?.networkName).toBe('old-network');
    f.identity.networks['old-network'].Aliases = [];
    Object.assign(f.identity.networks, { candidate: { Aliases: ['other'] } });
    await expect(f.container.inspectOwnedRuntime(f.entry, 'api', runtime)).rejects.toThrow('旧服务网络关系无法确认，保持旧入口');
    expect(f.shell.commands.every(command => command.startsWith('docker inspect'))).toBe(true);
    expect(f.remove).not.toHaveBeenCalled();
  });

  it('恢复阶段保留旧入口需要的分支网络，不对数据库发出断开命令', async () => {
    const f = fixture(); const prefix = `${branchAppNetworkName(f.entry.id).slice(0, 27)}-r-`;
    const previous = prefix + 'c'.repeat(32), network = prefix + 'd'.repeat(32);
    f.entry.replacementNetworks = [network]; f.runtime.networkName = previous;
    f.identity.networks = { [previous]: { Aliases: ['api'] }, [network]: { Aliases: ['api'] } } as any;
    f.shell.addResponsePattern(/docker network inspect/, () => ({ stdout: JSON.stringify({ 'cds.branch.id': 'branch', 'cds.project.id': 'project' }), stderr: '', exitCode: 0 }));
    f.shell.addResponsePattern(/docker network disconnect/, () => { delete (f.identity.networks as any)[previous]; return { stdout: '', stderr: '', exitCode: 0 }; });
    const service = { ...f.runtime, profileId: 'api', status: 'running' as const };
    await f.container.isolateReplacementPeer(f.entry, service, network, () => {}, [previous]);
    expect(f.shell.commands.filter(command => command.startsWith('docker network disconnect'))).toEqual([]);
    expect(service.networkName).toBe(network);
  });

  it.each(['owned', 'foreign'] as const)('恢复网络只摘除当前容器的本分支旧网，保留共享网与其他项目（%s）', async mode => {
    const f = fixture(); const prefix = `${branchAppNetworkName(f.entry.id).slice(0, 27)}-r-`;
    const old = prefix + 'c'.repeat(32), network = prefix + 'd'.repeat(32);
    f.entry.replacementNetworks = [network]; f.runtime.networkName = old;
    f.identity.networks = { [old]: { Aliases: ['api'] }, [network]: { Aliases: ['api'] }, shared: { Aliases: [] } } as any;
    f.shell.addResponsePattern(/docker network inspect/, () => ({ stdout: JSON.stringify({ 'cds.branch.id': mode === 'owned' ? 'branch' : 'foreign', 'cds.project.id': 'project' }), stderr: '', exitCode: 0 }));
    f.shell.addResponsePattern(/docker network disconnect/, () => { delete (f.identity.networks as any)[old]; return { stdout: '', stderr: '', exitCode: 0 }; });
    const service = { ...f.runtime, profileId: 'api', status: 'running' as const };
    if (mode === 'foreign') await expect(f.container.isolateReplacementPeer(f.entry, service, network, () => {})).rejects.toThrow('其他分支');
    else {
      await f.container.isolateReplacementPeer(f.entry, service, network, () => {});
      expect(service.networkName).toBe(network);
    }
    const mutations = f.shell.commands.filter(command => command.startsWith('docker network disconnect'));
    expect(mutations).toHaveLength(mode === 'owned' ? 1 : 0);
    expect(mutations.every(command => command.includes(old) && command.includes(f.runtime.containerId))).toBe(true);
    expect(f.shell.commands.some(command => command.includes('docker network disconnect') && command.includes('shared'))).toBe(false);
  });

  it.each(['absent', 'foreign', 'unknown', 'owned'] as const)('预约未创建网络及归属核验：%s', async mode => {
    const f = fixture();
    const network = `${branchAppNetworkName(f.entry.id).slice(0, 27)}-r-${'b'.repeat(32)}`;
    f.entry.services = {};
    f.entry.replacementNetworks = [network];
    f.shell.addResponsePattern(/docker network rm/, () => ({ stdout: network, stderr: '', exitCode: 0 }));
    f.shell.addResponsePattern(/docker network inspect/, () => mode === 'absent'
      ? { stdout: '', stderr: `Error response from daemon: network ${network} not found`, exitCode: 1 }
      : mode === 'unknown' ? { stdout: '', stderr: 'Cannot connect to Docker daemon', exitCode: 1 }
      : { stdout: JSON.stringify({ 'cds.type': 'replacement-network', 'cds.project.id': mode === 'foreign' ? 'other' : 'project', 'cds.branch.id': 'branch' }), stderr: '', exitCode: 0 });
    if (mode === 'foreign' || mode === 'unknown') {
      await expect(f.container.cleanupUnusedReplacementNetworks(f.entry)).rejects.toThrow(mode === 'foreign' ? '归属不匹配' : '状态未确认');
      expect(f.entry.replacementNetworks).toEqual([network]);
    } else {
      await f.container.cleanupUnusedReplacementNetworks(f.entry);
      expect(f.entry.replacementNetworks).toEqual([]);
    }
    expect(f.shell.commands.some(command => command.startsWith('docker network rm'))).toBe(mode === 'owned');
  });

  it('使用完整CID和归属确认回收，名称被重用也不删新同名容器', async () => {
    const f = fixture();
    f.shell.addResponsePattern(/docker inspect --format '\{\{.Id\}\}'/, () => ({ stdout: '', stderr: 'Error: No such object: exact-id', exitCode: 1 }));
    await f.container.removeOwnedRuntime(f.entry, 'api', f.runtime);
    expect(f.remove).toHaveBeenCalledWith(f.runtime.containerId, expect.anything());
    expect(f.shell.commands.every(command => !command.endsWith("'old-api'"))).toBe(true);
  });

  it.each(['still-exists', 'daemon-unavailable'] as const)('%s时不把remove返回当成删除确认', async mode => {
    const f = fixture();
    f.shell.addResponsePattern(/docker inspect --format '\{\{.Id\}\}'/, () => mode === 'still-exists'
      ? { stdout: f.runtime.containerId, stderr: '', exitCode: 0 }
      : { stdout: '', stderr: 'Cannot connect to Docker daemon', exitCode: 1 });
    await expect(f.container.removeOwnedRuntime(f.entry, 'api', f.runtime)).rejects.toThrow('回收未确认');
  });

  it('归属不符拒绝删除，已退出容器仍必须校验归属', async () => {
    const f = fixture(); f.identity.running = false; f.identity.project = 'another-project';
    await expect(f.container.removeOwnedRuntime(f.entry, 'api', f.runtime)).rejects.toThrow('归属无法确认');
    expect(f.remove).not.toHaveBeenCalled();
  });

  it('未确认创建的一次不存在观察不抹掉迟到责任', async () => {
    const f = fixture();
    f.shell.addResponsePatternFirst(/docker inspect/, () => ({ stdout: '', stderr: 'No such container: unknown', exitCode: 1 }));
    await expect(f.container.removeOwnedRuntime(f.entry, 'api', { ...f.runtime, containerId: undefined, creationIssued: true })).rejects.toThrow('迟到创建身份未确认');
    expect(f.remove).not.toHaveBeenCalled();
  });
});
