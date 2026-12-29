import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { createLocalJWKSet, jwtVerify } from 'jose';
import type { Collection } from 'mongodb';
import type { OidcArtifact } from '../infra/auth-store/oidc-store.js';

export const randomToken = () => randomBytes(32).toString('base64url');
export const digest = (value: string) => createHash('sha256').update(value).digest('base64url');
export const isToken = (value: unknown): value is string => typeof value === 'string' && /^[\w-]{43}$/.test(value);

export interface GoogleClient {
  clientId: string;
  secret: string;
  project: string;
  environment: 'preview' | 'production';
}

export interface GoogleIdentity {
  sub: string;
  maskedEmail?: string;
}

const endpoints = {
  token: 'https://oauth2.googleapis.com/token',
  keys: 'https://www.googleapis.com/oauth2/v3/certs',
};

async function readLimited(response: Response): Promise<string> {
  const reader = response.body?.getReader();
  if (!reader) return '';
  const chunks: Uint8Array[] = [];
  let length = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    length += value.length;
    if (length > 65536) {
      await reader.cancel();
      throw new Error('google_response_size');
    }
    chunks.push(value);
  }
  return Buffer.concat(chunks).toString('utf8');
}

// Both the control server and the standalone identity replica have this durable TTL store.
// Keep only structural evidence. Never persist authorization codes, bearer tokens or claim values.
export async function verifyGoogleCode(store: Collection<OidcArtifact>, client: GoogleClient, site: string,
  callback: string, code: string, verifier: string, nonce: string): Promise<GoogleIdentity> {
  const requestId = randomUUID();
  async function request(endpoint: keyof typeof endpoints, body?: URLSearchParams) {
    const startedAt = new Date();
    const method = body ? 'POST' : 'GET';
    let response: Response | undefined;
    let raw: string | undefined;
    let data: Record<string, unknown> | undefined;
    try {
      response = await fetch(endpoints[endpoint], { method, body, redirect: 'error', signal: AbortSignal.timeout(5000) });
      raw = await readLimited(response);
      const parsed = JSON.parse(raw);
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) data = parsed;
    } finally {
      const audit = {
        _id: 'GoogleAudit:' + requestId + ':' + endpoint, model: 'GoogleAudit',
        expiresAt: new Date(Date.now() + 7 * 86400_000),
        requestId, site, project: client.project, environment: client.environment,
        startedAt, durationMs: Date.now() - startedAt.getTime(), method, url: endpoints[endpoint],
        status: response?.status, received: !!response, contentType: response?.headers.get('content-type')?.slice(0, 80),
        bytes: raw === undefined ? undefined : Buffer.byteLength(raw),
        parse: data ? 'json' : raw === undefined ? 'unreadable' : 'invalid',
        idTokenPresent: typeof data?.id_token === 'string', keyCount: Array.isArray(data?.keys) ? data.keys.length : undefined,
        error: typeof data?.error === 'string' && ['invalid_request', 'invalid_grant', 'invalid_client'].includes(data.error)
          ? data.error : undefined,
      };
      await store.insertOne(audit);
    }
    if (!response.ok || !data) throw new Error('google_response');
    return data;
  }

  const tokens = await request('token', new URLSearchParams({
    grant_type: 'authorization_code', client_id: client.clientId, client_secret: client.secret,
    redirect_uri: callback, code, code_verifier: verifier,
  }));
  if (typeof tokens.id_token !== 'string' || !tokens.id_token || tokens.id_token.length > 16384) throw new Error('google_token');
  const keys = await request('keys');
  if (!Array.isArray(keys.keys)) throw new Error('google_keys');
  const { payload } = await jwtVerify(tokens.id_token, createLocalJWKSet({ keys: keys.keys }), {
    algorithms: ['RS256'], issuer: ['https://accounts.google.com', 'accounts.google.com'],
    audience: client.clientId, requiredClaims: ['sub', 'iat', 'exp', 'nonce'], clockTolerance: 15, maxTokenAge: '5m',
  });
  if (payload.nonce !== nonce || payload.aud !== client.clientId
    || (payload.azp !== undefined && payload.azp !== client.clientId)
    || typeof payload.sub !== 'string' || !/^[!-~]{1,255}$/.test(payload.sub)) throw new Error('google_claims');
  const email = payload.email;
  const verified = payload.email_verified === true || payload.email_verified === 'true';
  const maskedEmail = verified && typeof email === 'string' && email.length <= 254 && /^[^@\s]+@[a-zA-Z0-9.-]+$/.test(email)
    ? email[0] + '***' + email.slice(email.indexOf('@')) : undefined;
  // Do not expose a cross-project identifier to previews. Never look up a MAP user by email.
  return { sub: digest(JSON.stringify([client.project, client.environment, payload.sub])), maskedEmail };
}
