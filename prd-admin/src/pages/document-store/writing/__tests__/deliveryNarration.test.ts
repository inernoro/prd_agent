import { expect, it } from 'vitest';
import { deliveryNarrationParts } from '../deliveryNarration';

it('按口播能力分段，不丢失条件、空格、时限和例外，不拆开扩展汉字', () => {
  const script = '首次提交当天 16:00 前。审核人逐包确认。\n超时须书面批准并留因。𠮷'.repeat(12);
  for (const limit of [18, 54, 500]) {
    const parts = deliveryNarrationParts(script, limit);
    expect(parts.join('')).toBe(script);
    expect(parts.length).toBeGreaterThan(1);
    expect(parts.every(part => Array.from(part).length <= Math.min(limit, 88) && !!part.trim())).toBe(true);
    expect(parts.some(part => /[\ud800-\udbff]$/.test(part))).toBe(false);
  }
  expect(deliveryNarrationParts('甲。乙。丙。', 6)).toEqual(['甲。乙。丙。']);
  expect(deliveryNarrationParts('甲。乙。丙。', 5)).toEqual(['甲。乙。', '丙。']);
});
