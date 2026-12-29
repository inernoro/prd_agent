import express from 'express';
import { once } from 'node:events';
import type http from 'node:http';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createOwnedResourceRetentionRouter } from '../../src/routes/owned-resource-retention.js';

const servers: http.Server[] = [];
afterEach(async () => { for (const server of servers.splice(0)) { server.closeAllConnections();await new Promise<void>(resolve => server.close(() => resolve())); } });
async function fixture(identity = {}) {
  const service = { inspect: vi.fn(async () => ({ scanStatus: 'partial', usageBytes: null })), getSnapshot: vi.fn(() => null), startReconcile: vi.fn(), cancel: vi.fn() };
  const images = { options: { budgetBytes: 0 }, inspect: vi.fn(async () => ({ scanStatus: 'partial', held: [{ reason: 'legacy-image-ownership-needs-review' }] })),
    getSnapshot: vi.fn(() => null), previewAdoption: vi.fn(), adopt: vi.fn(async () => ({ adopted: true })), startReconcile: vi.fn() };
  const state = { getProjects: () => [{ id: 'p', name: 'Owned project' }], getLegacyDataCases: () => [],
    getDeploymentVersions: () => ['p', 'other'].map(projectId => ({ projectId, id: projectId, profiles: {
      live: { artifactImage: 'app/image:v1@sha256:' + '1'.repeat(64) },
      head: { artifactImage: projectId === 'p' ? 'app/image:latest' : 'other/repo@sha256:' + '2'.repeat(64) },
      duplicate: { artifactImage: 'app/image@sha256:' + '1'.repeat(64) },
    } })) };
  const app = express();app.use(express.json());app.use((req, _res, next) => { Object.assign(req, identity);next(); });app.use(createOwnedResourceRetentionRouter(service as any, state as any, images as any));
  const server = app.listen(0, '127.0.0.1');servers.push(server);await once(server, 'listening');
  const url = `http://127.0.0.1:${(server.address() as any).port}/janitor/tasks`;
  const adoption = { identity: 'sha256:' + 'a'.repeat(64), created: '2026-11-01T00:00:00Z', aliases: ['owned/repo:old'], digests: ['owned/repo@sha256:' + 'b'.repeat(64)], projectId: 'p', ownershipEvidence: 'Original build and registry config records', dataDisposition: 'reproducible-artifact' };
  const post = (suffix: string, body = adoption) => fetch(url + suffix, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
  return { service, images, url, adoption, post };
}
describe('host-wide task and image ownership authorization', () => {
  it('allows global diagnostics while denying Agent self-adoption and cleanup', async () => {
    const f = await fixture();expect(await (await fetch(f.url + '/images')).json()).toMatchObject({ scanStatus: 'partial', canAdopt: false, canExecute: false });
    expect((await f.post('/images/adopt')).status).toBe(403);expect((await f.post('/reconcile')).status).toBe(403);expect(f.images.adopt).not.toHaveBeenCalled();expect(f.service.startReconcile).not.toHaveBeenCalled();
  });
  it('denies project credentials access to host-wide references', async () => {
    const f = await fixture({ cdsProjectKey: { projectId: 'p' } });expect((await fetch(f.url + '/images')).status).toBe(403);expect(f.images.inspect).not.toHaveBeenCalled();
  });
  it('separates owner adoption from enabling a destructive budget policy', async () => {
    const f = await fixture({ cdsSession: {}, cdsUser: { id: 'owner', isSystemOwner: true } });
    expect(await (await fetch(f.url + '/images')).json()).toMatchObject({ enabled: false, canAdopt: true, canExecute: false });
    expect((await f.post('/images/adopt')).status).toBe(200);expect(f.images.adopt).toHaveBeenCalledWith({ ...f.adoption, attestedBy: 'owner' });
    expect((await f.post('/images/reconcile')).status).toBe(409);expect(f.images.startReconcile).not.toHaveBeenCalled();
  });
  it('does not overwrite native unknown readiness with owner permission', async () => {
    const f = await fixture({ cdsSession: {}, cdsUser: { id: 'owner', isSystemOwner: true } });
    f.service.inspect.mockResolvedValueOnce({ scanStatus: 'partial', usageBytes: null, catalogError: 'catalog-uninitialized', canExecute: false } as any);
    expect(await (await fetch(f.url)).json()).toMatchObject({ catalogError: 'catalog-uninitialized', canExecute: false });
    f.images.options.budgetBytes = 1024;
    f.images.inspect.mockResolvedValueOnce({ scanStatus: 'partial', catalogError: 'docker-query-timeout', imageBytesEstimate: null, canExecute: false } as any);
    expect(await (await fetch(f.url + '/images')).json()).toMatchObject({ enabled: true, canAdopt: true, catalogError: 'docker-query-timeout', canExecute: false });
    expect(f.service.startReconcile).not.toHaveBeenCalled();expect(f.images.startReconcile).not.toHaveBeenCalled();
  });
  it('rejects missing data attestation and retains an identity that changed before adoption', async () => {
    const f = await fixture({ cdsSession: {}, cdsUser: { id: 'owner', isSystemOwner: true } });
    expect((await f.post('/images/adopt', { ...f.adoption, dataDisposition: 'business-data' })).status).toBe(400);expect(f.images.adopt).not.toHaveBeenCalled();
    f.images.adopt.mockRejectedValueOnce(new Error('upstream secret should remain private'));
    const response = await f.post('/images/adopt');expect(response.status).toBe(409);expect(await response.text()).not.toContain('secret');
  });
});

describe('owner-only targeted image preview', () => {
  const id = 'sha256:' + '1'.repeat(64), second = 'sha256:' + '2'.repeat(64);
  const preview = (base: string, identities: unknown = [id, second], projectId = 'p') => fetch(base + '/images/adopt/preview', {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ identities, projectId }),
  });
  it('does not grant agents, project keys or ordinary members the owner route', async () => {
    for (const who of [{}, { cdsProjectKey: { projectId: 'p' } }, { cdsSession: {}, cdsUser: { id: 'member', isSystemOwner: false } }]) {
      const f = await fixture(who);
      expect((await preview(f.url)).status).toBe(403);
      expect(f.images.previewAdoption).not.toHaveBeenCalled();
    }
  });
  it('reads only retained immutable references for the selected project, without accepting a caller source', async () => {
    const f = await fixture({ cdsSession: {}, cdsUser: { id: 'owner', isSystemOwner: true } });
    const read = (historyOffset: number, extra = {}) => fetch(f.url + '/images/adopt/preview', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ projectId: 'p', historyOffset, ...extra }),
    });
    expect((await read(-1)).status).toBe(400);
    expect((await read(0, { identities: [id] })).status).toBe(400);
    const lookups = [{ source: 'app/image@' + id, reason: 'image-not-found' }];
    f.images.previewAdoption.mockResolvedValueOnce({ items: [], lookups });
    expect(await (await read(0, { adoptionSources: ['other/repo@' + second] })).json()).toEqual({
      projectId: 'p', history: { offset: 0, total: 1, lookups }, items: [],
    });
    expect(f.images.previewAdoption).toHaveBeenCalledWith(['app/image@' + id], true);
    expect(await (await read(8)).json()).toEqual({ projectId: 'p', history: { offset: 8, total: 1, lookups: [] }, items: [] });
    expect(f.images.previewAdoption).toHaveBeenCalledTimes(1);
    expect(f.images.adopt).not.toHaveBeenCalled();
  });
  it('checks a real project and a bounded set of immutable IDs, without invoking writes', async () => {
    const f = await fixture({ cdsSession: {}, cdsUser: { id: 'owner', isSystemOwner: true } });
    expect((await preview(f.url, [id], 'unknown')).status).toBe(400);
    for (const invalid of [[], [id, id], ['tag:latest'], [id.slice(0, 18)], [null], Array.from({ length: 9 }, (_, i) => 'sha256:' + String(i).repeat(64))]) {
      expect((await preview(f.url, invalid)).status).toBe(400);
    }
    expect(f.images.previewAdoption).not.toHaveBeenCalled();
    const items = [{ identity: id, reason: 'legacy-image-ownership-needs-review', digests: ['app/image@' + id] }, { identity: second, reason: 'image-not-found' }];
    f.images.previewAdoption.mockResolvedValueOnce({ items });
    expect(await (await preview(f.url)).json()).toEqual({ projectId: 'p', items: [
      { ...items[0], projectVersionCount: 1 }, { ...items[1], projectVersionCount: 0 },
    ] });
    expect((await f.post('/images/adopt', { ...f.adoption, reviewProjectId: 'other' } as any)).status).toBe(409);
    expect(f.images.previewAdoption).toHaveBeenCalledWith([id, second]);
    f.images.previewAdoption.mockRejectedValueOnce(new Error('private detail'));
    const response = await preview(f.url);
    expect(response.status).toBe(503);
    expect(await response.text()).not.toContain('private detail');
    expect(f.images.adopt).not.toHaveBeenCalled();
    expect(f.images.startReconcile).not.toHaveBeenCalled();
  });
});
