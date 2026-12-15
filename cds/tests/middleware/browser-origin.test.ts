import type { Request, Response } from 'express';
import { describe, expect, it, vi } from 'vitest';
import { protectControlBrowser } from '../../src/middleware/browser-origin.js';

const authority = new URL('https://cds.shared.test');
const protect = protectControlBrowser(authority);

function request(method: string, path: string, headers: Record<string, string> = {}, handler = protect) {
  const req = { method, path, get: (name: string) => name === 'host' ? authority.host : headers[name] } as Request;
  const next = vi.fn();
  const res = { set: vi.fn(), vary: vi.fn(), json: vi.fn(), status: vi.fn().mockReturnThis() };
  handler(req, res as unknown as Response, next);
  return { next, res };
}

describe('CDS browser origin boundary on a shared domain', () => {
  it('keeps member session checks separate from browser traffic and unrelated APIs', () => {
    const trusted = protectControlBrowser(authority, () => true);
    const untrusted = protectControlBrowser(authority, () => false);
    const cookie = { cookie: '__Host-cds_gh_session=fixture' };
    for (const [method, path] of [['POST', '/api/cluster/identity/resolve'], ['POST', '/api/cluster/identity/exchange'],
      ['GET', '/api/me'], ['GET', '/api/auth/status']]) {
      expect(request(method, path, cookie, trusted).next).toHaveBeenCalledOnce();
      expect(request(method, path, cookie, untrusted).res.status).toHaveBeenCalledWith(403);
      expect(request(method, path, { ...cookie, origin: 'https://preview.shared.test' }, trusted).next).not.toHaveBeenCalled();
      expect(request(method, path, { ...cookie, 'sec-fetch-mode': 'cors' }, trusted).next).toHaveBeenCalledOnce();
      for (const hint of ['sec-fetch-site', 'sec-fetch-dest', 'referer', 'x-cds-internal']) {
        expect(request(method, path, { ...cookie, 'sec-fetch-mode': 'cors', [hint]: 'unknown' }, trusted).next).not.toHaveBeenCalled();
      }
    }
    for (const path of ['/api/cluster/identity/config', '/api/cluster/identity/resolve/extra', '/api/me', '/api/login']) {
      expect(request('POST', path, cookie, trusted).next).not.toHaveBeenCalled();
    }
  });
  it('rejects sibling-origin reads and writes even with an ambient browser session', () => {
    const headers = { 'sec-fetch-site': 'same-site', cookie: '__Host-cds_gh_session=fixture' };
    for (const method of ['GET', 'POST', 'DELETE']) {
      const result = request(method, '/api/projects/fixture', headers);
      expect(result.next).not.toHaveBeenCalled();
      expect(result.res.status).toHaveBeenCalledWith(403);
      expect(result.res.set).toHaveBeenCalledWith('X-Frame-Options', 'SAMEORIGIN');
    }
    expect(request('GET', '/api/users', { referer: 'https://app.shared.test/' }).res.status).toHaveBeenCalledWith(403);
  });

  it('lets sandboxed report pages embed their public, content-addressed images', () => {
    const headers = { 'sec-fetch-site': 'cross-site', 'sec-fetch-mode': 'no-cors', 'sec-fetch-dest': 'image' };
    for (const ext of ['png', 'jpg', 'jpeg', 'gif', 'webp', 'svg']) {
      const path = '/api/reports/assets/' + 'a'.repeat(64) + '.' + ext;
      const direct = request('GET', path);
      const embedded = request('GET', path, headers);
      for (const result of [direct, embedded]) {
        expect(result.next).toHaveBeenCalledOnce();
        expect(result.res.set).toHaveBeenCalledWith('Cross-Origin-Resource-Policy', 'cross-origin');
        expect(result.res.set).not.toHaveBeenCalledWith('Access-Control-Allow-Origin', expect.anything());
        expect(result.res.vary).toHaveBeenCalledWith('Sec-Fetch-Dest');
        expect(result.res.vary).toHaveBeenCalledWith('Sec-Fetch-Mode');
      }
    }
  });

  it('keeps report bodies, uploads and other cross-origin use behind the control-plane rule', () => {
    const hash = 'a'.repeat(64);
    const asset = '/api/reports/assets/' + hash + '.png';
    const imageHeaders = { 'sec-fetch-site': 'cross-site', 'sec-fetch-mode': 'no-cors', 'sec-fetch-dest': 'image' };
    for (const result of [
      request('GET', '/api/reports/fixture/raw', imageHeaders),
      request('GET', '/api/reports/assets/logo.png', imageHeaders),
      request('GET', '/api/reports/assets/' + hash + '.html', imageHeaders),
      request('POST', '/api/reports/assets', imageHeaders),
      request('POST', asset, imageHeaders),
      request('GET', asset, { ...imageHeaders, 'sec-fetch-dest': 'script' }),
      request('GET', asset, { ...imageHeaders, 'sec-fetch-mode': 'cors' }),
    ]) {
      expect(result.next).not.toHaveBeenCalled();
      expect(result.res.status).toHaveBeenCalledWith(403);
    }
  });

  it('allows the intended top-level authorization redirect and rejects sibling fetches of the same entry', () => {
    const headers = { 'sec-fetch-site': 'same-site', 'sec-fetch-mode': 'navigate', 'sec-fetch-dest': 'document' };
    expect(request('GET', '/api/oidc/auth', headers).next).toHaveBeenCalledOnce();
    expect(request('GET', '/api/hosted-sso/interaction/example', headers).next).toHaveBeenCalledOnce();
    expect(request('GET', '/api/oidc/auth', { ...headers, 'sec-fetch-dest': 'iframe' }).res.status).toHaveBeenCalledWith(403);
    expect(request('POST', '/api/hosted-sso/interaction/example', headers).res.status).toHaveBeenCalledWith(403);
  });

  it('keeps same-origin and machine-to-machine requests available', () => {
    const local = { 'sec-fetch-site': 'same-origin', cookie: '__Host-cds_gh_session=fixture', origin: authority.origin };
    expect(request('POST', '/api/projects', local).next).toHaveBeenCalledOnce();
    expect(request('POST', '/api/oidc/token').next).toHaveBeenCalledOnce();
    expect(request('POST', '/api/projects', { cookie: local.cookie }).res.status).toHaveBeenCalledWith(403);
    expect(request('POST', '/api/auth/login', { origin: 'https://app.shared.test' }).res.status).toHaveBeenCalledWith(403);
  });
});
