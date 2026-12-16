import { describe, expect, it, vi } from 'vitest';
import type { Request } from 'express';
import { installClusterIdentity } from '../../src/services/cluster-identity-context.js';
import { MemberVersionDispatch, versionDispatchHeader } from '../../src/services/member-version-dispatch.js';
import type { DeploymentVersion } from '../../src/types.js';

const config = { role: 'member' as const, version: 1 as const, clusterId: 'test', nodeId: 'secondary',
  authorityNodeId: 'issuer', authorityUrl: 'https://issuer.test', nodeToken: 'fixture', projects: { main: 'local' } };
const version = { id: 'v1', branchId: 'branch', projectId: 'local' } as DeploymentVersion;
const path = '/api/branches/branch/deploy';

function setup() {
  const links = new MemberVersionDispatch();
  const caller = {} as Request;
  expect(links.begin(caller, config, version)).toBeUndefined();
  installClusterIdentity(caller, { clusterId: 'test', nodeId: 'secondary', authorityNodeId: 'issuer' });
  const link = links.begin(caller, config, version)!;
  const request = { method: 'POST', originalUrl: path, url: path, body: { versionId: 'v1' },
    socket: { remoteAddress: '127.0.0.1' }, get: (key: string) => key === versionDispatchHeader ? link.id : undefined } as unknown as Request;
  return { links, caller, link, request };
}

describe('member version dispatch', () => {
  it('links only one local deployment request to the original caller', () => {
    const { links, caller, request } = setup();
    expect(links.consume(request, config)).toBe(caller);
    expect(links.consume(request, config)).toBeUndefined();
  });
  it.each([{ socket: { remoteAddress: '192.0.2.1' } }, { method: 'GET' }, { url: path + '?force=1' },
    { originalUrl: '/api/branches/other/deploy' }, { body: { versionId: 'v2' } }, { body: { versionId: 'v1', force: true } }])
    ('refuses changed request %j', changes => {
      const { links, request } = setup();
      expect(links.consume(Object.assign(request, changes), config)).toBeUndefined();
    });
  it('invalidates on cancellation, reconfiguration and expiry', () => {
    const a = setup(), b = setup(), c = setup();
    a.link.release();
    expect(a.links.consume(a.request, config)).toBeUndefined();
    expect(b.links.consume(b.request, { ...config })).toBeUndefined();
    const now = Date.now();
    const clock = vi.spyOn(Date, 'now').mockReturnValue(now + 31_000);
    try { expect(c.links.consume(c.request, config)).toBeUndefined(); }
    finally { clock.mockRestore(); }
  });
});
