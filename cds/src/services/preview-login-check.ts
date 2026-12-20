import http from 'node:http';

// Only the standard preview contract can be resolved without a URL from
// the application. Never accept a target URL, path, port or headers from JS.
export const previewLogin = {
  start: '/api/v1/auth/cds/start',
  callback: '/api/v1/auth/cds/callback',
  binding: '/api/v1/auth/cds/binding/status',
} as const;

export type BindingState = 'linked' | 'unbound' | 'denied';

/** Same POST as the browser, over the already published local preview route.
 * No redirect, ambient credentials, response forwarding or retained body. */
export function readPreviewBinding(port: number, origin: URL, ticket: string): Promise<BindingState | undefined> {
  return new Promise(resolve => {
    const body = JSON.stringify({ ticket });
    const req = http.request({
      hostname: '127.0.0.1', port, method: 'POST', path: previewLogin.binding,
      signal: AbortSignal.timeout(2000), agent: false,
      headers: {
        Origin: origin.origin, 'X-CDS-Forwarded-Host': origin.host,
        'X-Forwarded-Proto': 'https', 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(body),
      },
    }, res => {
      res.on('error', () => resolve(undefined));
      if (res.statusCode !== 200 || res.headers['content-type']?.split(';')[0].trim().toLowerCase() !== 'application/json') {
        res.destroy();
        return resolve(undefined);
      }
      const chunks: Buffer[] = [];
      let size = 0;
      res.on('data', (chunk: Buffer) => {
        size += chunk.length;
        if (size > 1024) {
          res.destroy();
          return resolve(undefined);
        }
        chunks.push(chunk);
      });
      res.on('end', () => {
        try {
          const state = JSON.parse(Buffer.concat(chunks).toString('utf8'))?.state;
          if (res.complete && (state === 'linked' || state === 'unbound' || state === 'denied')) return resolve(state);
        } catch { /* Malformed data never authorizes a shortcut. */ }
        resolve(undefined);
      });
    });
    req.on('error', () => resolve(undefined));
    req.end(body);
  });
}
