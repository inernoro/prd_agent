import type { ServerResponse } from 'node:http';
import type { Duplex } from 'node:stream';

// Only the public preview ingress uses this policy. Internal readiness probes
// go straight to the container. A branch cookie or Authorization header is not
// proof of project membership and must never opt a request out.
const DOC_SEGMENT = /(?:^|[\\/])(?:swagger(?:-ui|-resources|-config)?|api-docs|redoc)(?:\.(?:html?|json|ya?ml))?(?=$|[\\/;?#])/i;
// Some applications serve business APIs under /openapi/. Reserve the schema
// locations, not the whole API namespace.
const SCHEMA = /(?:^|[\\/])openapi(?:[\\/][^\\/?#;]+)?\.(?:json|ya?ml)(?=$|[\\/;?#])|(?:^|[\\/])openapi[\\/]*(?=$|[;?#])/i;
const ESCAPE = /%[0-9a-f]{2}/i;

export function isPrivateApiDocPath(target: string): boolean {
  let path = target.split(/[?#]/, 1)[0];
  // Check each representation. Decode individual octets so one unrelated
  // malformed escape cannot suppress recognition of an ASCII route segment.
  for (let depth = 0; ; depth++) {
    if (DOC_SEGMENT.test(path) || SCHEMA.test(path)) return true;
    if (!ESCAPE.test(path)) return false;
    if (depth === 4) return true; // ambiguous deeply encoded target
    path = path.replace(/%([0-9a-f]{2})/gi, (_, hex: string) => String.fromCharCode(parseInt(hex, 16)));
  }
}

const HEADERS = {
  'Cache-Control': 'private, no-store',
  'Content-Length': '0',
  'X-CDS-Preview-Policy': 'private-api-docs',
  'X-Robots-Tag': 'noindex, nofollow',
};

export function refusePublicApiDocs(target: string | undefined, response: ServerResponse | Duplex): boolean {
  if (!target || !isPrivateApiDocPath(target)) return false;
  if ('writeHead' in response) {
    response.writeHead(404, HEADERS);
    response.end();
  } else {
    const headers = Object.entries(HEADERS).map(([name, value]) => name + ': ' + value);
    response.end(['HTTP/1.1 404 Not Found', ...headers, 'Connection: close', '', ''].join('\r\n'));
  }
  return true;
}
