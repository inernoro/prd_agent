import { createHmac, timingSafeEqual } from 'node:crypto';

// A dedicated local transport key, never a session, project or cluster key.
export const widgetProofHeader = 'x-cds-widget-proof';

export function widgetProof(host: string, branch: string, url: string, now = Date.now()): string | undefined {
  const key = process.env.CDS_WIDGET_STATUS_KEY;
  if (!key || !/^[A-Za-z0-9_-]{43,128}$/.test(key) || !branch || !host ||
      !/^\/api\/branches(?:\/stream)?\?branch=[^&]+$/.test(url)) return;
  const mac = createHmac('sha256', key).update(JSON.stringify(['widget-v1', now, host, branch, url])).digest('hex');
  return now + '.' + mac;
}

export function verifyWidgetProof(proof: string, host: string, branch: string, url: string): boolean {
  if (!/^\d{13}\.[0-9a-f]{64}$/.test(proof)) return false;
  const at = Number(proof.slice(0, 13));
  if (Math.abs(Date.now() - at) > 30_000) return false;
  const expected = widgetProof(host, branch, url, at);
  return !!expected && timingSafeEqual(Buffer.from(proof), Buffer.from(expected));
}
