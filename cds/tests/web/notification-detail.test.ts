import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import type { UptimeTargetSummary, UptimeIncidentView, UptimeSummary } from '../../web/src/lib/monitorCenter.js';
import { ServiceEventFacts } from '../../web/src/pages/status/ServiceEventDetail';
import { ResultEventDetail } from '../../web/src/pages/status/ResultEventDetail';
import { renderPhoneMessage, type AlarmEvent } from '../../src/services/alarm-route.js';
import type { ResultIncident, ResultReading } from '../../src/shared/monitor-result.js';

const now = Date.parse('2026-12-15T12:00:00Z');
const at = now - 60_000;
const impact = { requests: 3, users: 1, anonymous: 1 };
const record: ResultIncident = {
  name: '合同导出', projectId: 'contracts', taskId: 'row', startedAt: at - 10_000, priority: 'key', environment: 'staging',
  impact: { requests: 5, users: 3, anonymous: 1 },
  failure: { id: 'one', title: '合同导出连续 3 次失败', code: 502, at, resultAt: at, impact },
  recovery: { id: 'two', title: '合同导出已恢复', code: 200, at: now, resultAt: now, impact },
  lastFailure: { at: at + 20_000, code: 502 },
};
function render(eventId = 'one', patch: Partial<ResultReading> = {}) {
  const row: ResultReading = { id: 'row', projectId: 'contracts', name: '合同导出', state: 'recovered', priority: 'key',
    environment: 'staging', checkedAt: now, nextAt: now + 30000, lastAt: now, consecutive: 0, ...patch };
  const summary = { targets: [], results: [row], resultIncident: record } as unknown as UptimeSummary;
  return renderToStaticMarkup(createElement(ResultEventDetail, { summary, eventId, now, onBack() {} }));
}

describe('通知详情对比分开的时间点', () => {
  it('失败链接打开时已恢复，保留通知时人数、累计影响与具体原因的证据边界', () => {
    const html = render();
    expect(html).toContain('合同导出已恢复');
    expect(html).toContain('当时有 3 笔失败，至少 1 名用户受影响');
    expect(html).toContain('至少 3 名用户受影响');
    expect(html).toContain('具体原因待核实');
    expect(html).not.toContain('响应超时');
    expect(render('two')).toContain('恢复通知时');
  });
  it('失去观测不能报恢复或继续补发，错项目和找不到的通知不显示别的事件', () => {
    expect(render('one', { nextAt: now - 12000 })).toContain('暂时没有新结果');
    expect(render('one', { gap: '采集连接中断' })).not.toContain('无需再处理');
    for (const html of [render('wrong'), render('one', { projectId: 'other' })]) {
      expect(html).toContain('暂时无法查看');
      expect(html).not.toContain('合同导出');
    }
  });
  it('故障复发时保留历史说明并提供新事件入口', () => {
    const html = render('one', { state: 'failed', event: { id: 'three', hasDetail: true, state: 'failed', title: '新故障', at: now } });
    expect(html).toContain('再次失败');
    expect(html).toContain('href="/status?resultEvent=three"');
    expect(html).toContain('原事件恢复');
  });
  it('归档后的普通 Bark 按事件直达，单独指定的独立入口优先', () => {
    const event: AlarmEvent = { kind: 'business-down', targetName: '导出', detectedAt: new Date(at).toISOString(),
      reportId: 'r', incidentId: 'i', targetId: 't', consecutiveFailures: 3, projectId: 'p', message: '检查未通过' };
    const report = 'https://console.invalid/reports?report=r';
    const url = new URL(renderPhoneMessage(event, report, report).url!);
    expect(url.pathname).toBe('/status');
    expect(Object.fromEntries(url.searchParams)).toMatchObject({ target: 't', incident: 'i', report: 'r', notice: '1' });
    const independent = 'https://status.invalid/?target=t';
    expect(renderPhoneMessage(event, independent, report).url).toBe(independent);
  });
  it('普通服务检查用绑定的历史读数核对当时与现在，不能把采样个数当成人数', () => {
    const start = { t: at, up: false, ms: 120, code: 502 };
    const end = { t: now, up: true, ms: 55, code: 200 };
    const target = { id: 't', name: '入口', enabled: true, measured: true, observeMode: 'active', status: 'up', intervalSeconds: 30, timeoutMs: 5000,
      lastSample: end, environmentLabel: '测试', sampleCount24h: 32 } as UptimeTargetSummary;
    const incident = { id: 'i', targetId: 't', startedAt: at, startedSample: start, ongoing: false, endedAt: now, endedSample: end } as UptimeIncidentView;
    const html = renderToStaticMarkup(createElement(ServiceEventFacts, { target, incident, now, onService() {},
      entry: { targetId: 't', incidentId: 'i', detectedAt: new Date(at).toISOString(), reportId: 'r' } }));
    expect(html).toContain('入口已恢复');
    expect(html).toContain('检查失败 · HTTP 502');
    expect(html).toContain('查看事件报告');
    expect(html).toContain('未统计失败请求');
  });
});
