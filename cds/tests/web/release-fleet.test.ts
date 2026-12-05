import { describe, expect, it } from 'vitest';
import {
  FLEET_STATUSES,
  fleetAvailabilityText,
  fleetBehindText,
  fleetHasStatus,
  fleetHealthText,
  formatFleetMinutes,
  formatFleetPercent,
  sortFleet,
  type FleetEnv,
} from '../../web/src/lib/releaseFleet.js';

/**
 * 全环境矩阵的判据。设计稿把三条规则写进了「硬性约束」，它们都是**沉默失效**型的：
 * 写错了页面照样渲染，只是对着用户编数字。所以逐条钉死。
 */

const NOW = Date.parse('2026-08-14T10:00:00Z');

function env(overrides: Partial<FleetEnv> = {}): FleetEnv {
  return {
    id: overrides.id || 'e1',
    name: overrides.name || 'prod-main',
    host: 'a.example.com',
    type: 'production',
    isPrimary: false,
    enabled: true,
    liveSha: 'abc1234',
    behindMain: 0,
    health: 'healthy',
    availability24h: 99.9,
    lastRelease: null,
    canRollback: false,
    promotableSha: null,
    dora: null,
    ...overrides,
  };
}

describe('量纲：极端值不许退化成噪音', () => {
  it('占比小于 0.1% 写「不足 0.1%」，不写 0.05%', () => {
    expect(formatFleetPercent(0.05)).toBe('不足 0.1%');
    expect(formatFleetPercent(99.9)).toBe('99.9%');
    expect(formatFleetPercent(100)).toBe('100%');
    // null 是「算不出」，不是 0
    expect(formatFleetPercent(null)).toBeNull();
  });

  it('时长不足 1 小时写分钟，不写「0 小时」', () => {
    expect(formatFleetMinutes(22)).toBe('22 分钟');
    expect(formatFleetMinutes(108)).toBe('1 小时 48 分');
    expect(formatFleetMinutes(120)).toBe('2 小时');
    expect(formatFleetMinutes(null)).toBeNull();
  });
});

describe('缺数据必须明说缺什么，绝不渲染成 0 或 100%', () => {
  it('未监测环境的可用率写「未监测」', () => {
    expect(fleetAvailabilityText(env({ health: 'unmonitored', availability24h: null }))).toBe('未监测');
  });

  it('有探测但拿不到样本的写「无数据」，仍然不是 0%', () => {
    expect(fleetAvailabilityText(env({ health: 'healthy', availability24h: null }))).toBe('无数据');
  });

  it('落后数算不出写「无法计算」，不是「已是最新」', () => {
    expect(fleetBehindText(env({ behindMain: null }))).toBe('无法计算');
    expect(fleetBehindText(env({ behindMain: 0 }))).toBe('已是最新');
    expect(fleetBehindText(env({ behindMain: 48 }))).toBe('落后 48 个');
  });
});

describe('状态数与筛选', () => {
  const has = (item: FleetEnv) => FLEET_STATUSES.filter(({ key }) => fleetHasStatus(item, key)).map(({ key }) => key);
  const release = (status: string) => ({ atMs: NOW, by: '陈越', durationSec: null, status });

  it('健康和发布结果是两件事，各算各的', () => {
    expect(has(env({ health: 'failed', lastRelease: release('success') }))).toEqual(['failed']);
    expect(has(env({ lastRelease: release('failed') }))).toEqual(['releaseFailed', 'healthy']);
    expect(has(env({ behindMain: 6 }))).toEqual(['behind', 'healthy']);
    // 两处都叫「失败」就分不清是探测挂了还是没发上去
    expect(fleetHealthText('failed')).toBe('异常');
  });

  it('在途发布不是失败；没有发布记录也不算发布中', () => {
    for (const status of ['queued', 'running', 'healthchecking', 'rollback_running']) {
      expect(has(env({ lastRelease: release(status) })), status).toEqual(['releasing', 'healthy']);
    }
    expect(has(env({ lastRelease: release('') }))).toEqual(['healthy']);
    expect(has(env({ lastRelease: null }))).toEqual(['healthy']);
  });

  it('算不出落后数、已停用的环境不算落后', () => {
    expect(has(env({ behindMain: null }))).toEqual(['healthy']);
    expect(has(env({ behindMain: 6, enabled: false }))).toEqual(['healthy']);
  });
});

describe('排序', () => {
  it('默认严重度：失败 → 健康 → 未监测，同档按落后数降序', () => {
    const list = [
      env({ id: 'ok', health: 'healthy', behindMain: 2 }),
      env({ id: 'un', health: 'unmonitored', availability24h: null }),
      env({ id: 'bad', health: 'failed' }),
      env({ id: 'ok2', health: 'healthy', behindMain: 30 }),
    ];
    expect(sortFleet(list, 'severity').map((e) => e.id)).toEqual(['bad', 'ok2', 'ok', 'un']);
  });

  /** 算不出落后数的排最后：它不是「落后 0」，混进最新那一头会被读成「最新」。 */
  it('按落后排序时，算不出的排在最后而不是当成 0', () => {
    const list = [env({ id: 'unknown', behindMain: null }), env({ id: 'zero', behindMain: 0 }), env({ id: 'many', behindMain: 9 })];
    expect(sortFleet(list, 'behind').map((e) => e.id)).toEqual(['many', 'zero', 'unknown']);
  });
});

/**
 * 量纲换算的回归。后端 availability24h 是**比率 0..1**，这一层统一成百分数。
 * 漏乘 100 会把 100% 显示成 1.00%——它看着像个正常数字，不会有人怀疑，
 * 只会以为线上可用率崩了。2026-08-14 真实发生过一次。
 */
describe('可用率量纲：后端给比率，这一层换成百分数', () => {
  it('0.99xx 的比率换算成 99.xx%，不是 0.99%', async () => {
    const { toFleetEnv } = await import('../../web/src/lib/releaseFleet.js');
    const row = {
      target: { id: 't', name: 'prod', environment: 'production', isCanonical: true, isEnabled: true, type: 'ssh' },
      currentVersion: '', currentCommit: 'abc1234', healthStatus: 'healthy',
      health: { status: 'healthy', url: 'u', checkedAt: '', availability24h: 0.9986 },
      canRollback: false,
    } as never;
    expect(toFleetEnv(row).availability24h).toBeCloseTo(99.86, 2);
    expect(fleetAvailabilityText(toFleetEnv(row))).toBe('99.86%');
  });

  it('没有探测记录时仍是 null，不是 0', async () => {
    const { toFleetEnv } = await import('../../web/src/lib/releaseFleet.js');
    const row = {
      target: { id: 't', name: 'x', environment: 'other', isEnabled: true, type: 'ssh' },
      currentVersion: '', currentCommit: '', healthStatus: 'unknown', canRollback: false,
    } as never;
    expect(toFleetEnv(row).availability24h).toBeNull();
  });
});
