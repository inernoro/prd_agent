import type { UptimeTargetRecord } from './uptime-monitor.js';
import type { UptimeSample } from './uptime-metrics.js';
import { recordMainThreadBreakdown } from './main-thread-diagnostics.js';

const MAX_BYTES = 512 * 1024;
const cold = new WeakMap<UptimeTargetRecord, { latest: number; bytes: Buffer }>();
let reported = false;

/** 只接收历史恢复时独占、已经裁剪和脱敏过的数组，绝不直接引用旧文件字节。 */
export function compactPausedHistory(record: UptimeTargetRecord, since: number): void {
  if (record.status !== 'paused' || record.samples.length < 128 || record.samples.length > 6000) return;
  const start = performance.now();
  let latest = -Infinity;
  for (const sample of record.samples) {
    if (!Number.isFinite(sample.t) || sample.t >= since) return;
    latest = Math.max(sample.t, latest);
  }
  let bytes: Buffer;
  try {
    const raw = JSON.stringify(record.samples);
    if (raw.length > MAX_BYTES || Buffer.byteLength(raw) > MAX_BYTES) return;
    bytes = Buffer.from(raw);
  } catch {
    // 这是可选的驻留优化。失败时不能让整个历史文件误入只读保护，也不回显样本。
    if (!reported) {
      reported = true;
      console.warn('[uptime] 暂停目标的历史未能转为字节，继续保留原数组');
    }
    return;
  }

  // 普通详情读取、再次探测、直接赋值均永久换回可写数组。持有其引用的调用方
  // 之后原地修改仍能保存。删掉目标时，弱引用不会让历史继续驻留。
  const replace = (samples: UptimeSample[]) => {
    Object.defineProperty(record, 'samples', { value: samples, enumerable: true, configurable: true, writable: true });
    cold.delete(record);
    return samples;
  };
  Object.defineProperty(record, 'samples', {
    enumerable: true, configurable: true,
    get: () => replace(JSON.parse(bytes.toString('utf8'))),
    set: replace,
  });
  cold.set(record, { latest, bytes });
  recordMainThreadBreakdown('uptime.persist.pack', performance.now() - start, bytes.length);
}

/** 只有整个数组都严格早于左边界，才可跳过。时钟回拨、乱序和边界仍按原逻辑计算。 */
export function samplesInWindow(record: UptimeTargetRecord, since: number): UptimeSample[] {
  const row = cold.get(record);
  return row && row.latest < since ? [] : record.samples;
}

/** 每轮只重写实时元数据。样本复用 UTF-8 字节，不复制拼接为大字符串。 */
export function historyBuffers(record: UptimeTargetRecord, first: boolean): Buffer[] {
  const row = cold.get(record);
  const prefix = first ? '' : ',';
  if (!row) return [Buffer.from(prefix + JSON.stringify(record))];
  const start = performance.now();
  const keys = Object.keys(record);
  const offset = keys.indexOf('samples');
  if (offset < 0 || !Object.getOwnPropertyDescriptor(record, 'samples')?.get) {
    cold.delete(record);
    return [Buffer.from(prefix + JSON.stringify(record))];
  }
  // 保持原字段顺序，未知扩展字段也交给 JSON 编码器转义。
  const fields = (names: string[]) => JSON.stringify(Object.fromEntries(
    names.map(key => [key, record[key as keyof UptimeTargetRecord]]),
  )).slice(1, -1);
  const head = fields(keys.slice(0, offset));
  const tail = fields(keys.slice(offset + 1));
  recordMainThreadBreakdown('uptime.persist.reuse', performance.now() - start, row.bytes.length);
  return [Buffer.from(prefix + '{' + (head ? head + ',' : '') + '"samples":'),
    row.bytes, Buffer.from((tail ? ',' + tail : '') + '}')];
}
