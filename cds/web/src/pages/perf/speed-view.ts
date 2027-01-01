import { MIN_SAMPLES, okPercent, speedKindName, splitKey, type SpeedItem } from '../../../../src/shared/speed';

/** 接口名拆成路径和一个短标签：页面写「打开页面」，GET 不写，其余写方法。 */
export function nameOf(id: string): { path: string; tag: string } {
  const key = splitKey(id)?.key ?? id;
  const cut = key.indexOf(' ');
  const method = key.slice(0, cut), path = key.slice(cut + 1);
  return { path, tag: method === 'PAGE' ? speedKindName('page') : method === 'GET' ? '' : method };
}

/** 路径前半截是公共前缀，后两段才认得出是哪个接口，画的时候前淡后浓。 */
export function splitPath(path: string): [string, string] {
  const parts = path.split('/');
  if (parts.length <= 3) return ['', path];
  let from = parts.length - (parts.at(-1) === ':id' ? 3 : 2);
  while (from < parts.length - 1 && /^(?:|api|v\d+)$/i.test(parts[from])) from++;
  return [parts.slice(0, from).join('/') + '/', parts.slice(from).join('/')];
}

/** 慢接口只画超出标准的那一截，左边缘就是标准线；刻度和泳道一样按倍数对数铺开，8 倍封顶，刚过线的也看得见。 */
export function overBar(ratios: readonly number[]): { width: (ratio: number) => number; ticks: { name: string; at: number }[] } {
  const max = Math.min(HIGH, Math.max(1.5, ...ratios));
  const at = (ratio: number) => Math.log(ratio) / Math.log(max) * 100;
  return { width: ratio => Math.max(1.5, Math.min(100, at(ratio))), ticks: LANE_TICKS.filter(t => t.ratio > 1 && t.ratio < max * 0.95).map(t => ({ name: t.name, at: at(t.ratio) })) };
}

/** 超了多少：不到 2 倍说百分之几，再往上说几倍。 */
export const overText = (ratio: number): string => ratio >= 2 ? `标准的 ${ratio.toFixed(1)} 倍` : `超 ${Math.max(1, Math.round((ratio - 1) * 100))}%`;

/** 改好以后快了百分之几。 */
export const fasterBy = (i: SpeedItem): number => i.was ? Math.max(0, Math.round((1 - i.now.p75 / i.was) * 100)) : 0;
/** 一个慢接口改到标准以内，会带动哪两个达标率：它那一类，和当前页面的总数。 */
export function impactOf(item: SpeedItem, scope: { name: string; items: readonly SpeedItem[] }): { name: string; from: number; to: number }[] {
  return [{ name: speedKindName(item.kind), list: scope.items.filter(i => i.kind === item.kind) }, { name: scope.name, list: scope.items }].flatMap(({ name, list }) => {
    const slow = list.filter(i => i.state === 'slow').length, ok = list.filter(i => i.state !== 'few').length - slow;
    const from = okPercent({ ok, slow }), to = okPercent({ ok: ok + 1, slow: slow - 1 });
    return slow && from !== null && to !== null ? [{ name, from, to }] : [];
  });
}
/** 时间按看页面的人所在地显示。 */
export const clock = (at: number): string => new Date(at).toLocaleString('zh-CN', { month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit', hour12: false });
export const pips = (seen: number): boolean[] => Array.from({ length: MIN_SAMPLES }, (_, i) => i < seen);

/** 泳道横轴：耗时是标准的几倍，按对数铺开，标准线在七成处，两头封顶。 */
const LOW = 0.006, HIGH = 8;
export const LANE_TICKS = [{ ratio: 0.01, name: '标准的 1%' }, { ratio: 0.1, name: '10%' }, { ratio: 0.5, name: '50%' }, { ratio: 1, name: '标准线' }, { ratio: 2, name: '2 倍' }, { ratio: 5, name: '5 倍' }];
export const laneX = (ratio: number): number => Math.log(Math.min(HIGH, Math.max(LOW, ratio)) / LOW) / Math.log(HIGH / LOW);

/** 点挨着点往上下错开，互不重叠。 */
export function laneLayout(ratios: readonly number[], width: number, size = 11): { dots: { x: number; y: number }[]; height: number } {
  const dots = new Array<{ x: number; y: number }>(ratios.length);
  const order = ratios.map((_, i) => i).sort((a, b) => ratios[a] - ratios[b]);
  // 沿用中心、上下一半行交错试排。按横坐标推进两个窗口，旧点先退出相邻
  // 半行的禁区，后退出同行禁区。计数归零的行可复用，无须每次扫描此前所有点。
  const blocked = new Map<number, number>();
  const slots: number[] = [];
  const row = (index: number) => index % 2 ? (index + 1) / 2 : 0 - index / 2;
  const rank = (slot: number) => slot > 0 ? 2 * slot - 1 : -2 * slot;
  let same = 0, adjacent = 0, free = 0, radius = 0;
  const block = (slot: number) => blocked.set(slot, (blocked.get(slot) ?? 0) + 1);
  const release = (slot: number) => {
    const left = blocked.get(slot)! - 1;
    if (left) { blocked.set(slot, left); return; }
    blocked.delete(slot);
    free = Math.min(free, rank(slot));
  };
  const diagonal = Math.sqrt(0.75) * size;
  for (const n of order) {
    const x = Math.min(Math.max(size, width - size), Math.max(size, laneX(ratios[n]) * width));
    while (adjacent < slots.length && x - dots[order[adjacent]].x >= diagonal) {
      const slot = slots[adjacent++];
      release(slot - 1);
      release(slot + 1);
    }
    while (same < slots.length && x - dots[order[same]].x >= size) release(slots[same++]);
    while (blocked.has(row(free))) free++;
    const slot = row(free), y = slot * size / 2;
    slots.push(slot);
    block(slot - 1);
    block(slot);
    block(slot + 1);
    dots[n] = { x, y };
    radius = Math.max(radius, Math.abs(y));
  }
  return { dots, height: Math.max(48, 2 * radius + size + 16) };
}
