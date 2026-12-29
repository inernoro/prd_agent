import { Router, type Request, type Response } from 'express';
import type { Collection } from 'mongodb';
import type { OidcArtifact } from '../infra/auth-store/oidc-store.js';
import { digest, isToken, randomToken, verifyGoogleCode, type GoogleIdentity } from '../services/google-identity.js';
import type { HostedSso } from '../services/hosted-sso.js';
import type { GoogleSettings } from '../services/google-settings.js';
import { readAuthCookie } from './passkeys.js';

const mapCallback = '/api/v1/auth/methods/google/callback';
const cookie = '__Host-cds-google';
const options = { httpOnly: true, secure: true, path: '/', sameSite: 'lax' as const };

interface Registration {
  client: string;
  redirect: string;
  revision: string;
  audience: string;
  settingsVersion: string;
}
interface Flow extends Registration {
  state: string;
  nonce: string;
  challenge: string;
}

type Artifact = OidcArtifact & { flow?: Flow; identity?: GoogleIdentity };
interface Dependencies {
  sso: HostedSso;
  store: Collection<OidcArtifact>;
  primaryHost(req: Request): boolean;
  backChannel(req: Request): boolean;
  clientPrefix: string;
  settings: GoogleSettings;
}

function ticketKey(code: string, registration: Registration, challenge: string) {
  return 'GoogleTicket:' + digest(JSON.stringify([code, registration.client, registration.redirect,
    registration.revision, registration.audience, registration.settingsVersion, challenge]));
}

export const googleCallback = (authority: URL) => new URL('/api/hosted-sso/google/callback', authority).href;

export function createHostedGoogleRouter({ sso, store, primaryHost, backChannel, clientPrefix, settings }: Dependencies): Router {
  const router = Router();
  const callback = googleCallback(sso.authority);
  // Always re-resolve the active canonical site from CDS, never use an arbitrary return URL.
  async function resolve(client: unknown, redirect: unknown) {
    if (typeof client !== 'string' || !client.startsWith(clientPrefix) || sso.authority.protocol !== 'https:') return;
    const site = sso.googleSite(client.slice(clientPrefix.length), mapCallback);
    if (!site || client !== clientPrefix + site.id || site.origin.protocol !== 'https:'
      || redirect !== site.origin.origin + mapCallback) return;
    const environment = site.scope === 'project' ? 'production' : 'preview';
    const provider = await settings.provider(site.projectId, environment);
    if (!provider) return;
    const registration: Registration = { client, redirect: site.origin.origin + mapCallback,
      revision: site.revision, audience: provider.clientId, settingsVersion: provider.version };
    return { registration, provider };
  }

  router.use((req, res, next) => {
    res.set({ 'Cache-Control': 'no-store', 'Referrer-Policy': 'no-referrer' });
    if (!primaryHost(req)) { res.sendStatus(404); return; }
    next();
  });

  const safe = (handle: (req: Request, res: Response) => Promise<void>) => (req: Request, res: Response) => {
    void handle(req, res).catch(() => { if (!res.headersSent) res.sendStatus(503); });
  };
  router.get('/ready', safe(async (req, res) => {
    if (!backChannel(req)) { res.sendStatus(403); return; }
    res.json({ enabled: !!(await resolve(req.query.client_id, req.query.redirect_uri)) });
  }));

  router.get('/authorize', safe(async (req, res) => {
    const { client_id, redirect_uri, state, nonce, code_challenge: challenge, code_challenge_method } = req.query;
    const site = await resolve(client_id, redirect_uri);
    if (!site || !isToken(state) || !isToken(challenge) || !isToken(nonce) || code_challenge_method !== 'S256') {
      res.sendStatus(400); return;
    }
    const upstreamState = randomToken();
    const verifier = randomToken();
    const artifact: Artifact = {
      _id: 'GoogleFlow:' + digest(upstreamState + verifier), model: 'GoogleFlow',
      flow: { ...site.registration, state, challenge, nonce }, expiresAt: new Date(Date.now() + 300_000),
    };
    await store.insertOne(artifact);
    res.cookie(cookie, verifier, { ...options, maxAge: 300_000 });
    const url = new URL('https://accounts.google.com/o/oauth2/v2/auth');
    url.search = new URLSearchParams({
      client_id: site.provider.clientId, redirect_uri: callback, response_type: 'code', scope: 'openid email',
      prompt: 'select_account', state: upstreamState, nonce, code_challenge: digest(verifier), code_challenge_method: 'S256',
    }).toString();
    res.redirect(url.href);
  }));

  // MongoDB TTL deletion is asynchronous. Check expiry in the same atomic operation that consumes the proof.
  async function take(key: string): Promise<Artifact | null> {
    return store.findOneAndDelete({ _id: key, expiresAt: { $gt: new Date() } });
  }
  router.get('/callback', safe(async (req, res) => {
    const { state, code, error } = req.query;
    const verifier = readAuthCookie(req.get('cookie'), cookie);
    const flow = isToken(state) && isToken(verifier)
      ? (await take('GoogleFlow:' + digest(state + verifier)))?.flow : undefined;
    if (!flow || !verifier) { res.sendStatus(400); return; }
    res.clearCookie(cookie, options);
    const current = async () => {
      const site = await resolve(flow.client, flow.redirect);
      return site?.registration.revision === flow.revision && site.registration.audience === flow.audience
        && site.registration.settingsVersion === flow.settingsVersion ? site : undefined;
    };
    const site = await current();
    if (!site) { res.sendStatus(403); return; }
    const target = new URL(flow.redirect);
    target.searchParams.set('state', flow.state);
    if (error !== undefined || typeof code !== 'string' || !code || code.length > 4096) {
      target.searchParams.set('error', error === 'access_denied' ? 'access_denied' : 'unavailable');
    } else {
      const identity = await verifyGoogleCode(store, site.provider, flow.client, callback, code, verifier, flow.nonce)
        .catch(() => undefined);
      if (!await current()) { res.sendStatus(403); return; }
      if (identity) {
        const ticket = randomToken();
        const artifact: Artifact = { _id: ticketKey(ticket, flow, flow.challenge), model: 'GoogleTicket',
          expiresAt: new Date(Date.now() + 60_000), flow, identity };
        await store.insertOne(artifact);
        target.searchParams.set('code', ticket);
      } else target.searchParams.set('error', 'unavailable');
    }
    res.redirect(target.href);
  }));

  router.post('/exchange', safe(async (req, res) => {
    // MAP's audited OIDC client expects a JSON object on both success and rejection.
    if (!backChannel(req) || !req.is('application/json')) { res.status(403).json({ error: 'access_denied' }); return; }
    const { client_id, redirect_uri, code, code_verifier } = req.body ?? {};
    const site = await resolve(client_id, redirect_uri);
    if (!site || !isToken(code) || !isToken(code_verifier)) { res.status(400).json({ error: 'invalid_grant' }); return; }
    const ticket = await take(ticketKey(code, site.registration, digest(code_verifier)));
    if (!ticket?.identity || !ticket.flow) { res.status(400).json({ error: 'invalid_grant' }); return; }
    res.json({ ...ticket.identity, nonce: ticket.flow.nonce });
  }));
  return router;
}
