import { speedKindName, type SpeedItem } from '../../../../src/shared/speed';

/** 接口名拆成路径和一个短标签：页面写「打开页面」，GET 不写，其余写方法。 */
export function nameOf(key: string): { path: string; tag: string } {
  const cut = key.indexOf(' ');
  const method = key.slice(0, cut), path = key.slice(cut + 1);
  return { path, tag: method === 'PAGE' ? speedKindName('page') : method === 'GET' ? '' : method };
}

/** 同一组共用一把尺：标准线位置一致，最长的条封顶在标准的 5 倍，免得一个极端值把其余压成一点。 */
export function barScale(items: readonly Pick<SpeedItem, 'now' | 'std'>[]): { standard: number; width: (ratio: number) => number } {
  const max = Math.min(5, Math.max(1.25, ...items.map(i => i.now.p75 / i.std)));
  return { standard: 100 / max, width: ratio => Math.max(0.6, Math.min(100, ratio / max * 100)) };
}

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
