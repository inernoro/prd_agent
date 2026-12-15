import { once } from 'node:events';
import express from 'express';
import { expect, it } from 'vitest';
import { listenLoopbackFixture } from '../helpers/loopback-http-fixture.js';
import { createPlanningPreviewAccessRouter } from '../../src/routes/planning-preview-access.js';
import { PlanningPreviewAccess, type PreviewAccessCommit } from '../../src/services/planning-preview-access.js';

it('uses the verified personal session and the live hosted site for requests, never for ticket SSO', async () => {
  const rows: PreviewAccessCommit[] = [];
  const client = 'hosted:preview.example.test';
  const site = { id: client, projectId: 'p', branchId: 'main', projectName: 'Example', branchName: 'main',
    pullRequest: 0, origin: 'https://preview.example.test', path: '/', deniedUserIds: [] as string[] };
  let approved = false;
  const owner = { id: 'owner', username: 'owner', name: 'Owner', owner: true };
  const service = new PlanningPreviewAccess({
    store: { read: async () => rows, append: async row => { rows.push(row); return true; } },
    resolve: async () => { throw Error('unexpected ticket lookup'); },
    hosted: host => host === 'preview.example.test' ? site : undefined,
    allowed: async person => person.owner || (person.id === 'alice' && approved),
  });
  expect(await service.client(client)).toBeUndefined();
  const app = express();
  app.use(express.json(), (req, _res, next) => {
    const id = req.get('x-fixture-person');
    if (id) Object.assign(req, { cdsUser: { id, username: id, status: 'active', authProvider: 'local' },
      ...(id === 'system' ? { _cdsBasicHumanAuth: true } : { cdsSession: { userId: id } }) });
    next();
  });
  app.use(createPlanningPreviewAccessRouter(service, () => ['p'], async () => undefined));
  const server = listenLoopbackFixture(app);
  try {
    await once(server, 'listening');
    const address = server.address();
    if (!address || typeof address === 'string') throw Error('test port unavailable');
    const url = 'http://127.0.0.1:' + address.port + '/api/auth/preview/access?client=' + client;
    const call = (id: string, review?: string) => fetch(url, {
      headers: { 'Content-Type': 'application/json', 'X-Fixture-Person': id },
      ...(review !== undefined ? { method: 'POST', body: JSON.stringify({ client, review, projectId: 'other', subject: 'wrong' }) } : {}),
    });
    expect((await call('')).status).toBe(401);
    expect(await (await call('system')).json()).toEqual({ state: 'personal' });
    const info = await (await call('alice')).json();
    expect(info).toMatchObject({ state: 'forbidden', applicant: 'alice', project: 'Example' });
    expect(info.startUrl).toBeUndefined();
    expect((await call('system', info.review)).status).toBe(403);
    expect((await call('bob', info.review)).status).toBe(409);
    site.branchId = 'changed';
    expect((await call('alice', info.review)).status).toBe(409);
    site.branchId = 'main';
    expect(rows).toHaveLength(0);
    for (let i = 0; i < 2; i++) expect((await call('alice', info.review)).status).toBe(201);
    expect(rows).toHaveLength(1);
    const request = rows[0].request!;
    expect(request).toMatchObject({ subject: 'alice', projectId: 'p', branchId: 'main' });
    expect(await service.notices(['p'], owner)).toMatchObject({ pending: 1 });
    expect(await service.canApprove('p', request.id, 'alice', owner)).toBe(true);
    site.deniedUserIds.push('alice');
    expect((await call('alice', info.review)).status).toBe(403);
    expect(await service.canApprove('p', request.id, 'alice', owner)).toBe(false);
    site.deniedUserIds.pop();
    approved = true;
    expect(await (await call('alice')).json()).toMatchObject({ state: 'ready', startUrl: site.origin + '/' });
    expect(await (await call('bob')).json()).toMatchObject({ state: 'forbidden' });
  } finally {
    server.close();
  }
});
