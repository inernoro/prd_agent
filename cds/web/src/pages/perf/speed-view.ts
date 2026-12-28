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
  const pad = size, dots: { x: number; y: number }[] = Array.from({ length: ratios.length }, () => ({ x: 0, y: 0 }));
  const placed: { x: number; y: number }[] = [];
  for (const n of ratios.map((_, i) => i).sort((a, b) => ratios[a] - ratios[b])) {
    const x = Math.min(Math.max(pad, width - pad), Math.max(pad, laneX(ratios[n]) * width));
    const near = placed.filter(p => x - p.x < size);
    let y = 0;
    for (let k = 0; k < 200; k++) {
      y = (k % 2 ? 1 : -1) * Math.ceil(k / 2) * (size / 2);
      if (near.every(p => (p.x - x) ** 2 + (p.y - y) ** 2 >= size * size)) break;
    }
    placed.push(dots[n] = { x, y });
  }
  return { dots, height: Math.max(48, 2 * Math.max(0, ...dots.map(d => Math.abs(d.y))) + size + 16) };
}
