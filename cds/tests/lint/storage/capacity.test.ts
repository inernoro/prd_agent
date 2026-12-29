import { expect, it, vi } from 'vitest';
import { buildNotificationPayload } from '../../../src/services/map-notifier.js';
import { renderPhoneMessage } from '../../../src/services/alarm-route.js';
import { StateCapacity, type CapacityReader } from '../../../src/services/state-capacity.js';

const MiB = 1024 ** 2;
const period = 15 * 60_000;

it('实际外发和手机模板保留容量与处置建议，不把高水位误报为业务宕机', async () => {
  const outputs: unknown[] = [];
  const monitor = new StateCapacity(async scope => scope === 'global' ? [{ _id: 'global', bytes: 14 * MiB }] : [], null,
    async (type, data) => {
      outputs.push(buildNotificationPayload({ ...data, type }));
      outputs.push(renderPhoneMessage({ ...data, kind: 'infra-down' }));
    });
  await monitor.poll();
  expect(outputs).toHaveLength(2);
  for (const value of outputs) {
    expect(JSON.stringify(value)).toContain('14.00 MiB');
    expect(JSON.stringify(value)).toContain('检查增长来源');
    expect(JSON.stringify(value)).not.toContain('不可用');
    expect(JSON.stringify(value)).not.toContain('/status?');
  }
});

it('连续高水位、增长趋势和实际拒写各自去重，旧值采样不会撤销拒写', async () => {
  let at = 0;
  let bytes = 12 * MiB;
  const send = vi.fn(async () => {});
  const read: CapacityReader = async scope => scope === 'global' ? [{ _id: 'global', bytes }] : [];
  const monitor = new StateCapacity(read, null, send, () => at);
  const tick = () => { at += period; return monitor.poll(); };
  await tick();
  expect(send).not.toHaveBeenCalled();
  await tick();
  await tick();
  expect(send).toHaveBeenCalledTimes(1);
  at += 2 * 86_400_000;
  await tick();
  expect(send).toHaveBeenCalledTimes(1);
  bytes = 14 * MiB;
  await tick();
  expect(send).toHaveBeenLastCalledWith('uptime.target.down', expect.objectContaining({ urgency: 'urgent' }));
  monitor.writeResult('global', true);
  monitor.writeResult('global', true);
  bytes = MiB;
  await tick();
  await tick();
  expect(send).toHaveBeenCalledTimes(4);
  expect(send).toHaveBeenLastCalledWith('uptime.target.recovered', expect.objectContaining({ targetId: 'cds-storage/global/global' }));
  monitor.writeResult('global', false);
  await Promise.resolve();
  expect(send).toHaveBeenLastCalledWith('uptime.target.recovered', expect.objectContaining({ targetId: 'cds-storage/write/global' }));
  bytes += MiB;
  await tick();
  bytes += MiB;
  await tick();
  expect(send).toHaveBeenLastCalledWith('uptime.target.down', expect.objectContaining({ message: expect.stringContaining('预计') }));
});

it('集合长度超过趋势缓存后，持续高水位仍会告警', async () => {
  const rows = Array.from({ length: 8192 }, (_, i) => ({ _id: String(i), bytes: i === 0 ? 13 * MiB : 42 }));
  let at = 0;
  const send = vi.fn(async () => {});
  const monitor = new StateCapacity(async (scope, after, limit) => {
    if (scope === 'global') return [{ _id: 'global', bytes: 100 }];
    const i = after === undefined ? 0 : Number(after) + 1;
    return scope === 'branches' ? rows.slice(i, i + limit) : [];
  }, null, send, () => at);
  for (let i = 0; i < 70; i++) {
    at += period;
    await monitor.poll();
  }
  expect(send).toHaveBeenCalledTimes(1);
  expect(send).toHaveBeenCalledWith('uptime.target.down', expect.objectContaining({ targetId: 'cds-storage/branches/0' }));
});

it('采样单进程不重叠，旧样本、失败和缺失均不能证明容量正常', async () => {
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  const send = vi.fn(async () => {});
  const read = vi.fn<CapacityReader>(async scope => scope === 'global' ? [{ _id: 'global', bytes: 16 }] : []);
  read.mockImplementationOnce(async () => { await gate; throw new Error('do not report contents'); });
  const monitor = new StateCapacity(read, null, send);
  const first = monitor.poll();
  await monitor.poll();
  expect(read).toHaveBeenCalledTimes(1);
  release();
  await first;
  read.mockResolvedValueOnce([]);
  await monitor.poll();
  expect(send).toHaveBeenCalledTimes(1);
  expect(JSON.stringify(send.mock.calls)).not.toContain('do not report contents');
  await monitor.poll();
  expect(send).toHaveBeenLastCalledWith('uptime.target.recovered', expect.objectContaining({ targetId: 'cds-storage/sample/global' }));
  monitor.stop();
  await monitor.poll();
  expect(read).toHaveBeenCalledTimes(18);
});
