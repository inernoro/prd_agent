import { describe, it, expect, vi } from 'vitest';
import express, { type Request, type Response } from 'express';
import { once } from 'node:events';
import { createApiIncidentRecorder } from '../../src/services/api-incidents.js';

describe('API 异常观测', () => {
  it('停止失败只写安全计数，未确认和部分完成都不记录容器名', () => {
    for (const confirmed of [0, 5]) {
      const record = vi.fn(), failure = vi.fn();
      const observe = createApiIncidentRecorder({ record }, Date.now, { failure, success: vi.fn() });
      const code = confirmed ? 'branch_stop_partial' : 'branch_stop_unconfirmed';
      observe({ method: 'POST', route: { path: '/branches/:id/stop' }, originalUrl: '/branches/a/stop' } as Request,
        { statusCode: 503, locals: { cdsIncidentCode: code,
          cdsIncidentStop: { confirmed, unconfirmed: 1, list: ['private-container'] } } } as Response);
      const expected = { code, stop: { confirmed, unconfirmed: 1 } };
      expect(record.mock.calls[0][0].details).toMatchObject(expected);
      expect(failure.mock.calls[0][1]).toMatchObject(expected);
      expect(JSON.stringify([record.mock.calls, failure.mock.calls])).not.toContain('private-container');
    }
  });

  it('故障合并、同一资源再次成功、不同资源和无权限不误报恢复', async () => {
    const record = vi.fn();
    let t = 0, status = 503;
    const observe = createApiIncidentRecorder({ record }, () => t);
    const app = express();
    app.use((req, res, next) => {
      res.once('finish', () => observe(req, res));
      next();
    });
    app.get('/resources/:id/backups', (req, res) => {
      res.locals.cdsIncidentCode = 'backup_storage_unavailable';
      res.locals.cdsRequestId = '7111bafc';
      res.status(status).send('private-error');
    });
    const server = app.listen(0, '127.0.0.1');
    try {
      await once(server, 'listening');
      const address = server.address();
      if (!address || typeof address === 'string') throw Error();
      const visit = async (id = 'private-resource') =>
        (await fetch(`http://127.0.0.1:${address.port}/resources/${id}/backups?key=private-value`)).text();
      await visit(); await visit(); t += 61_000; await visit();
      status = 403; await visit();
      status = 200; await visit('other'); await visit(); await visit();
      const events = record.mock.calls.map(([r]) => r);
      expect(events.map(r => r.action)).toEqual(['api.request.failed', 'api.request.repeated', 'api.request.recovered']);
      expect(events[0]).toMatchObject({ requestId: '7111bafc', details: { code: 'backup_storage_unavailable' } });
      expect(events[2]).toMatchObject({ operationId: events[0].operationId, details: { occurrences: 3 } });
      expect(JSON.stringify(events)).not.toContain('private');
    } finally { server.close(); server.closeAllConnections(); }
  });

  it('限流、敏感路由和写入异常不干扰响应', () => {
    const record = vi.fn();
    const req = { method: 'GET', route: { path: '/b/:id' }, originalUrl: '/b/1' } as Request;
    const res = { locals: { cdsSuppressRequestDetails: true }, statusCode: 500 } as Response;
    let t = 1;
    const observe = createApiIncidentRecorder({ record }, () => t);
    observe(req, res);
    expect(record).not.toHaveBeenCalled();
    res.locals = { cdsRequestId: 'private' };
    for (let i = 0; i < 500; i++) { req.originalUrl = '/b/' + i; observe(req, res); }
    expect(record).toHaveBeenCalledTimes(30);
    expect(record.mock.calls[0][0].requestId).toBeNull();
    t += 60_001;
    observe(req, res);
    expect(record.mock.calls[30][0].details).toEqual({ suppressed: 470 });
    const broken = createApiIncidentRecorder({ record: () => { throw Error(); } });
    expect(() => broken(req, res)).not.toThrow();
  });
});
