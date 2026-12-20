import http from 'node:http';
import type { StandbyResponseFacts } from './standby-response-audit.js';

// Only the standard preview contract can be resolved without a URL from
// the application. Never accept a target URL, path, port or headers from JS.
export const previewLogin = {
  start: '/api/v1/auth/cds/start',
  callback: '/api/v1/auth/cds/callback',
  binding: '/api/v1/auth/cds/binding/status',
} as const;

export type BindingState = 'linked' | 'unbound' | 'denied';
export const maxBindingBytes = 1024;
export const bindingTimeoutMs = 2000;
type Observation = Pick<StandbyResponseFacts, 'httpStatus' | 'contentType' | 'upstreamRequestId'
  | 'responseReceived' | 'parseState' | 'text'> & { state?: BindingState; reason: string; declaredBytes?: number };

/** Only the internal audit helper receives the bounded text for its digest.
 * Neither the browser nor logs receive arbitrary fields, URLs or error text. */
export function readPreviewBinding(port: number, origin: URL, ticket: string): Promise<Observation> {
  return new Promise(resolve => {
    const body = JSON.stringify({ ticket });
    const signal = AbortSignal.timeout(bindingTimeoutMs);
    const facts: Observation = { httpStatus: null, contentType: null, upstreamRequestId: null,
      responseReceived: false, parseState: 'no-response', reason: 'transport-error' };
    function failed() {
      resolve({ ...facts, reason: signal.aborted ? 'timeout' : 'transport-error' });
    }
    const req = http.request({
      hostname: '127.0.0.1', port, method: 'POST', path: previewLogin.binding, signal, agent: false,
      headers: {
        Origin: origin.origin, 'X-CDS-Forwarded-Host': origin.host,
        'X-Forwarded-Proto': 'https', 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(body),
      },
    }, res => {
      res.on('error', failed);
      facts.responseReceived = true;
      facts.httpStatus = res.statusCode ?? null;
      facts.parseState = 'body-read-failed';
      const requestId = res.headers['x-request-id'] ?? res.headers['x-cds-request-id'];
      if (typeof requestId === 'string' && /^[a-f0-9-]{8,36}$/i.test(requestId)) facts.upstreamRequestId = requestId;
      facts.contentType = res.headers['content-type']?.split(';')[0].trim().toLowerCase() ?? null;
      const length = Number(res.headers['content-length']);
      if (Number.isSafeInteger(length) && length >= 0) facts.declaredBytes = length;
      const chunks: Buffer[] = [];
      let size = 0;
      res.on('data', (chunk: Buffer) => {
        size += chunk.length;
        if (size > maxBindingBytes) {
          resolve({ ...facts, reason: 'size-limit' });
          res.destroy();
          return;
        }
        chunks.push(chunk);
      });
      res.on('end', () => {
        if (!res.complete) return failed();
        const text = Buffer.concat(chunks).toString('utf8');
        if (facts.contentType !== 'application/json') {
          return resolve({ ...facts, text, reason: 'content-type', parseState: 'non-json' });
        }
        try {
          const value = JSON.parse(text)?.state;
          const state = value === 'linked' || value === 'unbound' || value === 'denied' ? value : undefined;
          const reason = facts.httpStatus !== 200 ? 'http-error' : state ?? 'invalid-state';
          resolve({ ...facts, text, parseState: 'json', reason, state: facts.httpStatus === 200 ? state : undefined });
        } catch {
          resolve({ ...facts, text, reason: 'invalid-json', parseState: 'malformed' });
        }
      });
    });
    req.on('error', failed);
    req.end(body);
  });
}
