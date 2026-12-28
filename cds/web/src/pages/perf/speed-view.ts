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
