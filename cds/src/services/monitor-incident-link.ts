/** Only event identity belongs in links; readings are resolved from the scoped incident API. */
export function monitorIncidentPath(targetId?: string, incidentId?: string, detectedAt?: string): string {
  if (!targetId) return '/status';
  if (!incidentId) return `/status?target=${encodeURIComponent(targetId)}`;
  const params = new URLSearchParams({ view: 'home', target: targetId, incident: incidentId });
  if (detectedAt && Number.isFinite(Date.parse(detectedAt))) params.set('detectedAt', new Date(detectedAt).toISOString());
  return `/status?${params}`;
}

/** Resolve a report beside the monitor board, preserving any configured base prefix. */
export function monitorReportUrl(boardUrl: string, reportId: string): string {
  const url = new URL('reports', boardUrl);
  url.search = new URLSearchParams({ report: reportId }).toString();
  url.hash = '';
  return url.toString();
}

/** 归档报告仍可从详情查看。无事件身份或演练消息保留原落点。 */
export function phoneIncidentUrl(url: string, event: {
  targetId?: string; incidentId?: string; detectedAt: string; reportId?: string; drill?: boolean;
}): string {
  if (!event.targetId || !event.incidentId || event.drill) return url;
  try {
    const report = new URL(url);
    const hasReport = report.pathname.endsWith('/reports') && event.reportId && report.searchParams.get('report') === event.reportId;
    if (!hasReport && !report.pathname.endsWith('/status')) return url;
    const detail = new URL(monitorIncidentPath(event.targetId, event.incidentId, event.detectedAt).slice(1), report);
    detail.searchParams.set('notice', '1');
    if (hasReport && event.reportId) detail.searchParams.set('report', event.reportId);
    return detail.toString();
  } catch { return url; }
}
