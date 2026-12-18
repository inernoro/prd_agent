import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { BusinessResults } from '../../web/src/pages/status/BusinessResults';
import type { UptimeSummary } from '../../web/src/lib/monitorCenter';
import type { ResultReading } from '../../src/shared/monitor-result.js';

const now = Date.parse('2026-12-15T09:10:00Z');
const row = (patch: Partial<ResultReading> = {}): ResultReading => ({
  id: 'key', projectId: 'one', environment: 'staging', name: '文生图', priority: 'key',
  state: 'failed', consecutive: 3, lastAt: now, checkedAt: now, nextAt: now + 30000, ...patch,
});
function render(results: ResultReading[], environment?: string, project?: string) {
  const summary = { results, targets: [{ projectId: 'one', projectName: '项目一' }] } as UptimeSummary;
  return renderToStaticMarkup(createElement(BusinessResults, { summary, environment, project, now }));
}

describe('业务结果卡片', () => {
  it('先说失败与影响，再展示结果证据，单次限流保留在其他任务', () => {
    const html = render([
      row({ id: 'files', name: '导出', priority: 'routine', state: 'watch', consecutive: 1, code: 429 }),
      row({ guidance: { target: '生成图片', issue: '失败', impact: '用户没有收到图片', action: '检查上游' },
        recent: [{ at: now - 5000, outcome: 'delivered', route: 'primary' }, { at: now, outcome: 'failed', code: 502, route: 'primary' }] }),
    ]);
    expect(html).toMatch(/文生图连续 3 次失败.*测试环境.*项目一.*重点任务.*用户没有收到图片.*检查上游.*成功.*失败 502.*其他任务.*导出被限流.*仅记录/);
    expect(html.match(/<li /g)).toHaveLength(2);
  });
  it('采集中断显示上次记录，旧快照不补画记录，不推荐立即补发', () => {
    const html = render([row({ nextAt: now - 11000, block: 'billing' })]);
    expect(html).toContain('缺少新数据');
    expect(html).toContain('独立监控没有按时更新');
    expect(html).toContain('上次记录　文生图因余额不足被拒绝');
    expect(html).not.toMatch(/br-history|请先补足余额|已恢复/);
  });
  it('只有确认恢复才显示恢复状态，首次成功和备用交付都保留之前的失败提醒', () => {
    const event = { id: 'failed', state: 'failed', title: '文生图连续 3 次失败', at: now - 3000 } as const;
    for (const state of ['backup', 'verifying'] as const) {
      const html = render([row({ state, event })]);
      expect(html).toContain('上次失败提醒已记录');
      expect(html).not.toContain('已恢复');
    }
    expect(render([row({ state: 'recovered' })])).toContain('文生图已恢复');
  });
  it('遵守项目、环境和空列表过滤', () => {
    expect(render([row()], 'preview')).toBe('');
    expect(render([row()], 'all', 'two')).toBe('');
    expect(render([])).toBe('');
  });
});
