import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { createLocalJWKSet, errors, jwtVerify } from 'jose';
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

function fieldStatus(value: unknown, valid: boolean) {
  if (value === undefined) return 'missing';
  if (value === null) return 'null';
  if (typeof value !== 'string') return 'wrong_type';
  if (!value) return 'empty';
  if (!value.trim()) return 'blank';
  return valid ? 'valid' : 'invalid';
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

  let outcome = 'token_response';
  const fields: Record<string, string> = {};
  function describeClaims(payload: Record<string, unknown>) {
    fields.iss = fieldStatus(payload.iss, payload.iss === 'https://accounts.google.com' || payload.iss === 'accounts.google.com');
    fields.aud = fieldStatus(payload.aud, payload.aud === client.clientId);
    fields.nonce = fieldStatus(payload.nonce, payload.nonce === nonce);
    fields.azp = fieldStatus(payload.azp, payload.azp === client.clientId);
    fields.sub = fieldStatus(payload.sub, typeof payload.sub === 'string' && /^[!-~]{1,255}$/.test(payload.sub));
  }

  try {
    const tokens = await request('token', new URLSearchParams({
      grant_type: 'authorization_code', client_id: client.clientId, client_secret: client.secret,
      redirect_uri: callback, code, code_verifier: verifier,
    }));
    outcome = 'invalid_token';
    const token = tokens.id_token;
    fields.idToken = fieldStatus(token, typeof token === 'string' && token.length <= 16384);
    if (typeof token !== 'string' || fields.idToken !== 'valid') throw new Error('google_token');
    outcome = 'key_response';
    const keys = await request('keys');
    if (!Array.isArray(keys.keys)) throw new Error('google_keys');
    outcome = 'signature_or_key';
    const { payload } = await jwtVerify(token, createLocalJWKSet({ keys: keys.keys }), {
      algorithms: ['RS256'], issuer: ['https://accounts.google.com', 'accounts.google.com'],
      audience: client.clientId, requiredClaims: ['sub', 'iat', 'exp', 'nonce'], clockTolerance: 15, maxTokenAge: '5m',
    });
    describeClaims(payload);
    outcome = 'invalid_claims';
    if (payload.nonce !== nonce || payload.aud !== client.clientId
      || (payload.azp !== undefined && payload.azp !== client.clientId)
      || typeof payload.sub !== 'string' || fields.sub !== 'valid') throw new Error('google_claims');
    const email = payload.email;
    const verified = payload.email_verified === true || payload.email_verified === 'true';
    const maskedEmail = verified && typeof email === 'string' && email.length <= 254 && /^[^@\s]+@[a-zA-Z0-9.-]+$/.test(email)
      ? email[0] + '***' + email.slice(email.indexOf('@')) : undefined;
    // Do not expose a cross-project identifier to previews. Never look up a MAP user by email.
    outcome = 'verified';
    return { sub: digest(JSON.stringify([client.project, client.environment, payload.sub])), maskedEmail };
  } catch (error) {
    if (error instanceof errors.JWTClaimValidationFailed || error instanceof errors.JWTExpired) {
      describeClaims(error.payload);
      outcome = ['iat', 'exp', 'nbf'].includes(error.claim) ? 'invalid_time' : 'invalid_claims';
    } else if (error instanceof errors.JWSSignatureVerificationFailed) outcome = 'invalid_signature';
    else if (error instanceof errors.JWTInvalid || error instanceof errors.JWSInvalid) outcome = 'invalid_token';
    throw error;
  } finally {
    // No raw claims, tokens or exception text. Keep the decision linked to both upstream responses.
    const decision = {
      _id: 'GoogleVerification:' + requestId, model: 'GoogleVerification', requestId, site,
      project: client.project, environment: client.environment, outcome, fields,
      expiresAt: new Date(Date.now() + 7 * 86400_000),
    };
    await store.insertOne(decision);
  }
}
