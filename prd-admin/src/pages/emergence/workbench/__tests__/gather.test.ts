import { describe, expect, it } from 'vitest';
import { planetSpot, stripRows } from '../gatherLayout';

/* 行星块的顶在中心上方 46，缩放以块的中心为准 */
const edges = (p: { y: number; scale: number }, tall: number) => { const middle = p.y - 46 + tall / 2; return [middle - (tall * p.scale) / 2, middle + (tall * p.scale) / 2]; };

describe('汇聚时，行星夹在目标和进度中间', () => {
  it.each([
    ['手机，目标一行', { wish: 500, below: 350, above: 520, tall: 130 }],
    ['手机，目标两行，名字也两行', { wish: 500, below: 392, above: 520, tall: 150 }],
    ['矮屏', { wish: 430, below: 350, above: 440, tall: 150 }],
    ['电脑', { wish: 640, below: 480, above: 700, tall: 120 }],
  ])('%s：两边的字都不压', (_, at) => {
    const spot = planetSpot(at), [top, bottom] = edges(spot, at.tall);
    expect(top).toBeGreaterThanOrEqual(at.below + 13.9);
    expect(bottom).toBeLessThanOrEqual(at.above - 13.9);
    expect(spot.scale).toBeGreaterThan(0.3);
  });
  it('地方够就放在想放的位置，不缩小', () => expect(planetSpot({ wish: 640, below: 480, above: 760, tall: 120 })).toEqual({ y: 640, scale: 1 }));
  it('句子不叠在一起，最后一句也在进度上面，放不下的不飘', () => {
    for (const above of [440, 520, 900]) {
      const at = { start: 300, above, tall: 44, count: 6, wish: 36 }, { fit, step } = stripRows(at);
      expect(step, `${above}`).toBeGreaterThanOrEqual(48);
      expect(at.start + step * (fit - 1) + at.tall / 2).toBeLessThanOrEqual(above - 13.9);
    }
    expect(stripRows({ start: 300, above: 440, tall: 44, count: 6, wish: 36 }).fit).toBe(3);
    expect(stripRows({ start: 300, above: 900, tall: 44, count: 3, wish: 62 })).toEqual({ fit: 3, step: 62 });
    expect(stripRows({ start: 300, above: 320, tall: 44, count: 2, wish: 62 })).toEqual({ fit: 1, step: 0 });
  });
});
