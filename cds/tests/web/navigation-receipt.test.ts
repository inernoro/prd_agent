import { describe, expect, it } from 'vitest';
import { isConfirmedChange } from '../../web/src/lib/navigationReceipt.js';

describe('CDS 顶栏光环回声', () => {
  it.each(['PUT', 'PATCH', 'DELETE'])('确认 %s 已写入后才反馈', method => {
    expect(isConfirmedChange(method, 200, { updatedAt: 42 })).toBe(true);
    expect(isConfirmedChange(method, 201, { ok: true })).toBe(true);
    expect(isConfirmedChange(method, 204, '')).toBe(true);
    for (const status of [202, 304, 401, 409, 500]) {
      expect(isConfirmedChange(method, status, { ok: true })).toBe(false);
    }
  });

  it('轮询、读取、未确认和业务拒绝不能误报', () => {
    for (const method of ['GET', 'HEAD', 'POST']) {
      expect(isConfirmedChange(method, 200, { ok: true })).toBe(false);
    }
    for (const result of [undefined, '', '<html>', { ok: false }, { success: false }, { error: 'conflict' }]) {
      expect(isConfirmedChange('PUT', 200, result)).toBe(false);
    }
  });
});
