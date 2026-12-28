import { createHash } from 'node:crypto';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { brotliCompressSync, constants, gzipSync } from 'node:zlib';
import { buildWidgetScript, sharedWidgetJavaScript } from '../widget-script.js';

const source = Buffer.from(sharedWidgetJavaScript());
// All requests share the same representations, including after a branch change.
const compressed = {
  br: brotliCompressSync(source, { params: { [constants.BROTLI_PARAM_QUALITY]: 6 } }),
  gzip: gzipSync(source),
};
const fingerprint = createHash('sha256').update(source).digest('hex');
const assetPath = '/_cds/assets/widget-' + fingerprint + '.js';
const currentPath = '/_cds/assets/widget-current.js';
const assetPattern = /^\/_cds\/assets\/widget-[0-9a-f]{64}\.js$/;

/** This namespace contains only the public widget code. No account or branch data goes into it. */
export function servePreviewWidgetAsset(req: IncomingMessage, res: ServerResponse): boolean {
  const path = (req.url || '').split('?', 1)[0];
  if (path !== currentPath && !assetPattern.test(path)) return false;
  if (req.method !== 'GET' && req.method !== 'HEAD') {
    res.writeHead(405, { Allow: 'GET, HEAD', 'Cache-Control': 'no-store' }).end();
    return true;
  }
  if (path !== assetPath && path !== currentPath) {
    // HTML may come from the previous forwarder during a rolling restart.
    res.writeHead(307, { Location: currentPath, 'Cache-Control': 'no-store' }).end();
    return true;
  }
  const accepted = new Map<string, number>();
  for (const token of String(req.headers['accept-encoding'] || '').toLowerCase().split(',')) {
    const match = /^\s*(br|gzip|identity|\*)\s*(?:;\s*q=(0(?:\.\d{0,3})?|1(?:\.0{0,3})?))?\s*$/.exec(token);
    if (match) accepted.set(match[1], match[2] === undefined ? 1 : Number(match[2]));
  }
  const q = (name: string) => accepted.get(name) ?? accepted.get('*') ?? 0;
  const encoding = q('br') >= q('gzip') ? 'br' : 'gzip';
  const identity = accepted.get('identity') ?? (accepted.get('*') === 0 ? 0 : null);
  const useCompressed = q(encoding) > 0 && q(encoding) >= (identity ?? 0);
  if (!useCompressed && identity === 0) {
    res.writeHead(406, { 'Cache-Control': 'no-store', Vary: 'Accept-Encoding' }).end();
    return true;
  }
  const body = useCompressed ? compressed[encoding] : source;
  res.writeHead(200, {
    'Content-Type': 'application/javascript; charset=utf-8',
    'Content-Length': body.length,
    Vary: 'Accept-Encoding',
    ...(useCompressed ? { 'Content-Encoding': encoding } : {}),
    'Cache-Control': path === currentPath ? 'no-store' : 'public, max-age=31536000, immutable',
    'Cross-Origin-Resource-Policy': 'same-origin',
    'X-Content-Type-Options': 'nosniff',
  });
  res.end(req.method === 'HEAD' ? undefined : body);
  return true;
}

/** 浏览器上报的页面打开耗时。只收同源、2 KB 以内的内容，永远不回显。 */
export function servePageSpeed(req: IncomingMessage, res: ServerResponse, record: (raw: unknown) => void): boolean {
  if ((req.url || '').split('?', 1)[0] !== '/_cds/speed') return false;
  const site = req.headers['sec-fetch-site'];
  if (req.method !== 'POST' || (site && site !== 'same-origin')) { res.writeHead(405, { 'Cache-Control': 'no-store' }).end(); return true; }
  let body = '', dropped = false;
  req.on('data', (chunk: Buffer | string) => { if (body.length + chunk.length > 2048) dropped = true; else body += chunk; });
  req.on('end', () => {
    if (!dropped) { try { record(JSON.parse(body)); } catch { /* 坏数据直接丢 */ } }
    res.writeHead(204, { 'Cache-Control': 'no-store' }).end();
  });
  return true;
}

export function previewLoginDocument(req: IncomingMessage): boolean {
  return req.method === 'GET' && req.headers['save-data'] !== 'on' && /^\/login\/?(?:\?returnUrl=[^&#]*)?$/.test(req.url || '')
    && (!req.headers['sec-fetch-dest'] || req.headers['sec-fetch-dest'] === 'document');
}

export function buildPreviewWidgetTag(
  html: string, headers: IncomingMessage['headers'],
  branchId: string, branchName: string, sha = '', mode = '', hosted = false,
  loginIssuer?: string,
): string {
  // Preserve the page's inline-script policy (including CSP via meta), and never
  // resolve the widget URL against a base element that could name another origin.
  if (headers['content-security-policy'] || headers['content-security-policy-report-only']
    || headers['integrity-policy'] || headers['integrity-policy-report-only']
    || /<base\b|http-equiv\s*=/i.test(html)) {
    return buildWidgetScript(branchId, branchName, sha, mode, hosted);
  }
  const id = branchId.replace(/['"<>&]/g, '');
  const name = branchName.replace(/['"<>&]/g, '');
  const safeSha = sha.replace(/[^a-fA-F0-9]/g, '').slice(0, 40);
  const safeMode = mode.replace(/[^一-龥A-Za-z]/g, '').slice(0, 8);
  const issuer = !hosted && loginIssuer && /^https:\/\/[a-z0-9.-]+(?::\d+)?$/i.test(loginIssuer) ? loginIssuer : '';
  const attributes = [
    'data-cds-widget', 'data-branch-id="' + id + '"', 'data-branch-name="' + name + '"',
    ...(safeSha ? ['data-sha="' + safeSha + '"'] : []), ...(safeMode ? ['data-mode="' + safeMode + '"'] : []),
    ...(hosted ? ['data-hosted'] : []), ...(process.env.CDS_BRIDGE_ENABLED === '1' ? ['data-bridge'] : []),
    ...(issuer ? ['data-cds-login-issuer="' + issuer + '"', 'fetchpriority="high"'] : []),
  ];
  // This tag is inserted at the end of the body. The login-only check can
  // start as soon as the widget arrives, without queueing behind app modules.
  // Open the issuer connection while the public script loads. Never preload
  // the authenticated response, which must remain no-store and redirect:error.
  const hint = issuer ? '<link rel="preconnect" crossorigin="use-credentials" href="' + issuer + '">' : '';
  return hint + '<script ' + (issuer ? 'async' : 'defer') + ' ' + attributes.join(' ') + ' src="' + assetPath + '"></script>';
}
