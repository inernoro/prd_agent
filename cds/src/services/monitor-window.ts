import { createHash } from 'node:crypto';
import type { FinalResult } from './monitor-results.js';

export interface WindowCursor {
  stream: string;
  through: number;
  entries: [number, string][];
}

const digest = (s: string) => createHash('sha256').update(s).digest('hex').slice(0, 32);
const span = 300_000;

/**
 * 没有跨请求序号的业务可提供完整、有序的五分钟终态窗口。
 * 只有重叠区逐项一致，才能延续上轮连续次数。检查点仅保留脱敏摘要。
 */
export function readFinalWindow(input: unknown, previous: WindowCursor | undefined, seq: number, now: number,
  valid: (row: FinalResult, now: number) => boolean) {
  const { through, stream, results } = (input ?? {}) as Partial<{
    through: number; stream: string; results: Omit<FinalResult, 'seq'>[];
  }>;
  if (typeof through !== 'number' || !Number.isSafeInteger(through) || through < now - 60_000 || through > now + 5000 ||
      typeof stream !== 'string' || !stream.trim() || stream.length > 200 || !Array.isArray(results) || results.length > 2000) return;
  const start = through - span;
  const cursor: WindowCursor = { through, stream: digest(stream), entries: [] };
  const ids = new Set<string>();
  let last = start;
  for (const item of results) {
    if (!item || item.route !== 'business' || !valid({ ...item, seq: 1 }, now) || ids.has(item.id)) return;
    const at = Math.round(item.at * 1000);
    if (at <= start || at < last || at > through) return;
    ids.add(item.id);
    last = at;
    cursor.entries.push([at, digest(JSON.stringify([item.id, item.outcome, item.userKey, item.code, item.reason, item.block]))]);
  }
  const same = previous && previous.stream === cursor.stream;
  if (same && through < previous.through) return;
  const overlap = same && previous.through >= start;
  const known = overlap ? previous.entries.filter(([at]) => at > start) : [];
  const repeated = overlap ? cursor.entries.filter(([at]) => at <= previous.through) : [];
  // 落库较晚、结果改写或缺失时拒绝猜测顺序。重新建立基线，只计算以后可查证的结果。
  const changed = known.length > repeated.length || known.some((v, i) => v[0] !== repeated[i][0] || v[1] !== repeated[i][1]);
  // 末尾补到的终态仍是新的结果，哪怕与上次读取截止时刻同毫秒。
  const batch = results.slice(changed ? repeated.length : known.length)
    .filter(r => r.at * 1000 >= now - span)
    .map((r, i) => ({ ...r, seq: seq + 1 + i }));
  return { cursor, batch, changed, reset: !!previous && (!overlap || changed) };
}
