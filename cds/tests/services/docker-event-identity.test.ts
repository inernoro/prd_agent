import { expect, it } from 'vitest';
import { DockerEventMonitor, recordContainerLifecycleIntent, clearContainerLifecycleIntentsForTest } from '../../src/services/container-diagnostics.js';
import type { IShellExecutor } from '../../src/types.js';

const id = 'b'.repeat(64);
const other = 'c'.repeat(64);

function harness(inspect = { exitCode: 0, stderr: '', stdout: JSON.stringify([{ Id: id, State: { Status: 'exited', ExitCode: 7 } }]) }) {
  const calls: string[] = [], recorded: any[] = [], synced: any[] = [];
  const shell: IShellExecutor = {
    async exec(cmd) {
      calls.push(cmd);
      return cmd.startsWith('docker inspect') ? inspect : { exitCode: 0, stderr: '', stdout: 'exit trace' };
    },
  };
  const monitor = new DockerEventMonitor(shell, { record: event => { recorded.push(event); } },
    event => { synced.push(event); });
  const read = (action: string, actor = id, legacy = actor, timeNano?: number) => (monitor as any).handleLine(JSON.stringify({
    Type: 'container', Action: action, id: legacy, timeNano,
    Actor: { ID: actor, Attributes: { name: 'reused-name', 'cds.branch.id': 'test', 'cds.profile.id': 'api' } },
  }));
  return { calls, recorded, synced, read };
}

it.each(['kill', 'die', 'stop', 'oom', 'restart'])('跟随事件的容器身份取证，保留日志和同步 %s', async action => {
  const t = harness();
  await t.read(action);
  expect(t.calls).toHaveLength(2);
  expect(t.calls.every(cmd => cmd.includes(id) && !cmd.includes('reused-name'))).toBe(true);
  expect(t.recorded[0].inspect.id).toBe(id.slice(0, 24));
  expect(JSON.stringify(t.recorded[0].logs)).toContain('exit trace');
  expect(t.synced).toMatchObject([{ action, containerId: id, containerName: 'reused-name', exitCode: 7 }]);
});

it('销毁事实照常记录并同步，无需再以可复用的名字读已销毁的容器', async () => {
  const t = harness();
  await t.read('destroy');
  expect(t.calls).toEqual([]);
  expect(t.synced).toMatchObject([{ action: 'destroy', containerId: id }]);
  expect(t.recorded).toMatchObject([{ action: 'destroy', details: { diagnosticsSkipped: 'container-destroyed' } }]);
  expect(t.recorded[0].logs).toBeUndefined();
});

it.each(['Error: No such object', 'Error: No such container', 'error: no such object'])('能确认原 ID 已消失才省去无效日志查询 %s', async diagnostic => {
  const t = harness({ exitCode: 1, stdout: '[]\n', stderr: diagnostic + ': ' + id + '\n' });
  await t.read('die');
  expect(t.calls).toHaveLength(1);
  expect(t.calls[0]).toContain(id);
  expect(t.recorded[0].error?.message).toContain('不存在');
  expect(t.recorded[0].logs).toBeUndefined();
  expect(t.synced).toMatchObject([{ action: 'die', containerId: id }]);
});

it.each([
  { exitCode: 1, stdout: '', stderr: 'Error: No such object: ' + other },
  { exitCode: 1, stdout: '', stderr: 'Error: No such object: ' + id + '\npermission denied' },
  { exitCode: 1, stdout: 'unexpected data', stderr: 'Error: No such object: ' + id },
  { exitCode: 1, stdout: '', stderr: 'daemon unavailable' },
  { exitCode: 124, stdout: '', stderr: 'Error: No such object: ' + id },
])('不明诊断不能伪装成已删除，应继续按事件 ID 取日志 %#', async result => {
  const t = harness(result);
  await t.read('die');
  expect(t.calls).toHaveLength(2);
  expect(t.calls[1]).toContain(id);
  expect(JSON.stringify(t.recorded[0].logs)).toContain('exit trace');
});

it('inspect 返回其他容器时，拒绝归入本次事件和读取其日志', async () => {
  const t = harness({ exitCode: 0, stderr: '', stdout: JSON.stringify([{ Id: other, State: { Status: 'running' } }]) });
  await t.read('die');
  expect(t.calls).toHaveLength(1);
  expect(t.recorded[0].error?.message).toContain('身份');
  expect(t.recorded[0].inspect).toBeUndefined();
  expect(t.synced[0].status).toBeUndefined();
});

it('双 ID 矛盾时不在冲突的事件上做状态变更或日志查询', async () => {
  const t = harness();
  await t.read('die', id, other);
  expect(t.calls).toEqual([]);
  expect(t.synced).toEqual([]);
  expect(t.recorded).toMatchObject([{ action: 'die', severity: 'error', details: { diagnosticsSkipped: 'conflicting-identity' } }]);
});

it('只有旧格式字段携带完整 ID 时仍按完整 ID 归因', async () => {
  const t = harness();
  await t.read('die', id.slice(0, 12), id);
  expect(t.calls.every(cmd => cmd.includes(id))).toBe(true);
  expect(t.synced[0].containerId).toBe(id);
});

it('unhealthy 的后缀与 healthy 不同，只有不健康状态需要留取诊断', async () => {
  const t = harness();
  await t.read('health_status: unhealthy');
  await t.read('health_status: healthy');
  await t.read('health_status: starting');
  expect(t.calls).toHaveLength(2);
  expect(t.recorded.map(e => e.severity)).toEqual(['error', 'info', 'info']);
  expect(t.recorded[0].logs).toBeDefined();
  expect(t.recorded[1].logs).toBeUndefined();
});

it('积压期间后来发起的同名操作不能遮住此前的真实退出', async () => {
  const t = harness();
  try {
    const start = Date.now();
    recordContainerLifecycleIntent({
      containerName: 'reused-name', kind: 'cds-remove', requestedAt: new Date(start).toISOString(),
      reason: 'fixture', operationId: 'new-operation'
    });
    await t.read('die', id, id, (start - 5000) * 1e6);
    await t.read('die', id, id, (start + 200) * 1e6);
    expect(t.synced[0].lifecycleIntent).toBeUndefined();
    expect(t.recorded[0].operationId).toBeNull();
    expect(t.synced[1].lifecycleIntent?.operationId).toBe('new-operation');
  } finally {
    clearContainerLifecycleIntentsForTest();
  }
});
