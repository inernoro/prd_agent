import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { OperatorRecords } from '../../web/src/components/OperatorRecords.js';
import type { OperatorInbox, OperatorAlert } from '../../web/src/hooks/approvalPolling.js';

const requestedAt = '2026-12-15T00:30:00.000Z';
const alert: OperatorAlert = {
  id: 'preflight-1', opName: '建库', projectName: '示例项目', requestedAt,
  eventAt: '2026-12-15T00:31:00.000Z', reason: 'database_engine_unsupported',
  message: '当前数据库管理能力不支持该引擎',
};
function render(inbox: OperatorInbox, seen: string[] = []) {
  const unread = inbox.alerts.filter(a => !seen.includes(a.id)).length;
  return renderToStaticMarkup(createElement(OperatorRecords, {
    inbox, read: { unread, seen, mark() {} }, onReview() {},
  }));
}

describe('operator inbox', () => {
  it('keeps a preflight rejection discoverable without offering approval or exposing raw operation data', () => {
    const row = { ...alert, args: { sql: 'SECRET.SQL' }, error: 'SECRET.ERROR', callerKey: 'SECRET.KEY' };
    const html = render({ pending: [], alerts: [row] });
    expect(html).toContain('未读 · 数据库类型不支持 · 未进入审批');
    expect(html).toContain('示例项目 · 建库');
    expect(html).toContain('preflight-1');
    expect(html).toContain('1 条标为已读');
    expect(html).not.toMatch(/查看请求|待授权|批准|SECRET/);
    const seen = render({ pending: [], alerts: [row] }, [row.id]);
    expect(seen).toContain(alert.message);
    expect(seen).not.toMatch(/未读|标为已读|<button/);
  });
  it('exposes every deferred request separately without counting read-only alerts as pending', () => {
    const pending = ['req-new', 'req-old'].map(id => ({ id, requestedAt, opName: '建库' }));
    const html = render({ pending, alerts: [alert] });
    expect(html).toContain('运维操作待授权 · 2');
    for (const row of pending) expect(html).toContain('建库 · ' + row.id + ' · 查看请求');
    expect(html).not.toContain('建库 · ' + alert.id + ' · 查看请求');
  });
  it('distinguishes actual expiry and failed execution from preflight failures', () => {
    const html = render({ pending: [], alerts: [
      { ...alert, id: 'expired', reason: 'expired' },
      { ...alert, id: 'failed', reason: 'execution_failed' },
    ] });
    expect(html).toContain('审批已过期');
    expect(html).toContain('执行未成功');
    expect(html).not.toContain('未进入审批');
  });
});
