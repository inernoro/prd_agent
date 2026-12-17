import { describe, expect, it, vi } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import ts from 'typescript';
import { ContainerService } from '../../src/services/container.js';
import { beginRuntimeScan, safeExit, intentionalStop } from '../../src/services/preview-healing.js';
import { servingRuntime } from '../../src/services/service-runtime.js';
import { isRemoteExecutorOwned } from '../../src/services/executor-ownership.js';
import { reconcileHostRebootBranch, shouldPruneDeletedBranchStartupResidue } from '../../src/services/startup-reconcile.js';

// Run the boot wiring with the real Docker list parsers but no host access.
const source = fs.readFileSync(new URL('../../src/index.ts', import.meta.url), 'utf8');
const derive = source.slice(source.indexOf('function reconcileBranchStatusFromServices('), source.indexOf('// ── State ──'));
const start = source.indexOf('// ── Discover and reconcile infrastructure containers');
const boot = source.slice(source.indexOf('  try {', start), source.indexOf('  // Start warm-pool scheduler', start));
const script = ts.transpileModule(derive + '\nreturn (async () => {\n' + boot + '\n})();', {
  compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.None },
}).outputText;

type Inventory = 'failed' | 'rejected' | 'empty' | 'present';
async function simulate(app: Inventory, infra: Inventory) {
  const make = (id: string, executorId?: string) => ({
    id, executorId, status: 'running', projectId: id,
    services: { api: { profileId: 'api', status: 'running', containerName: id + '-api' } },
  });
  const local = make('local'), remote = make('remote', 'worker-17');
  const db = { id: 'db', status: 'running', containerName: 'db', projectId: 'local' };
  const startInfraService = vi.fn();
  const exec = vi.fn(async (command: string) => {
    const isApp = command.includes('cds.type=app');
    const result = isApp ? app : infra;
    if (result === 'rejected') throw new Error('inventory offline');
    const item = isApp ? 'local-api|running|cds.branch.id=local,cds.profile.id=api|' + 'a'.repeat(64) : 'db|running|cds.service.id=db';
    return { stdout: result === 'present' ? item : '', stderr: '', exitCode: result === 'failed' ? 1 : 0 };
  });
  const containerService = Object.assign(Object.create(ContainerService.prototype), { shell: { exec }, startInfraService });
  const save = vi.fn(), record = vi.fn(), reconcileStaleDeployDispatches = vi.fn(() => []);
  const deps = {
    containerService, stateService: { save, getInfraServices: () => [db], getCustomEnv: () => ({}),
      getProjects: () => [], getAllBranches: () => [local, remote] },
    os, config: { mode: 'scheduler' }, beginRuntimeScan, safeExit, intentionalStop, isRemoteExecutorOwned, servingRuntime, reconcileHostRebootBranch,
    shouldPruneDeletedBranchStartupResidue, activeServerEventLogStore: { record }, logStartupStage: vi.fn(),
    reconcileStaleDeployDispatches, dispatchRecoveredWebhookDeploys: vi.fn(),
    console: { log: vi.fn(), error: vi.fn(), warn: vi.fn() },
  };
  await new Function(...Object.keys(deps), script)(...Object.values(deps));
  return { local, remote, db, save, startInfraService, reconcileStaleDeployDispatches,
    events: record.mock.calls.map(([event]) => event.action) };
}

describe('启动盘点仅以确切的本机证据变更状态', () => {
  it.each(['failed', 'rejected'] as const)('应用盘点 %s 保留已知状态，不影响基础设施和派发恢复', async failure => {
    const r = await simulate(failure, 'empty');
    expect(r.local.services.api.status).toBe('running');
    expect(r.remote.services.api.status).toBe('running');
    expect(r.startInfraService).toHaveBeenCalledTimes(1);
    expect(r.events).toContain('app.reconcile.inventory-unavailable');
    expect(r.events).not.toContain('app.reconcile.missing');
    expect(r.reconcileStaleDeployDispatches).toHaveBeenCalledOnce();
  });
  it.each(['failed', 'rejected'] as const)('基础设施盘点 %s 不重建，应用仍可确认缺失', async failure => {
    const r = await simulate('empty', failure);
    expect(r.startInfraService).not.toHaveBeenCalled();
    expect(r.db.status).toBe('running');
    expect(r.local.services.api.status).toBe('error');
    expect(r.events).toContain('infra.reconcile.inventory-unavailable');
    expect(r.events).toContain('app.reconcile.missing');
    expect(r.remote.services.api.status).toBe('running');
  });
  it('成功的空盘点只影响本机，保留实际缺失诊断和定向保存', async () => {
    const r = await simulate('empty', 'empty');
    expect(r.startInfraService).toHaveBeenCalledOnce();
    expect(r.local.status).toBe('error');
    expect(r.remote.status).toBe('running');
    expect(r.events.filter(e => e === 'app.reconcile.missing')).toHaveLength(1);
    expect(r.save).toHaveBeenCalledWith([{ kind: 'branches', id: 'local' }]);
    expect(r.save.mock.calls.every(([hints]) => hints?.length)).toBe(true);
  });
  it('运行状态一致时不触发冗余保存', async () => {
    const r = await simulate('present', 'present');
    expect(r.startInfraService).not.toHaveBeenCalled();
    expect(r.reconcileStaleDeployDispatches).toHaveBeenCalledOnce();
    expect(r.events).toEqual([]);
    expect(r.save).not.toHaveBeenCalled();
  });
});
