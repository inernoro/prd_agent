/** 预览站的独立只读入口。通过原站点的反向代理访问，不监听外网。 */
import express from 'express';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { monitorProjection } from './services/monitor-projection.js';
import { readPermit, readerSettings, type ReaderSettings } from './services/monitor-read-access.js';

export function createMonitorReader(settings: ReaderSettings, view: string,
  assets = fileURLToPath(new URL('./monitor-reader/', import.meta.url))): express.Express {
  const app = express();
  app.disable('x-powered-by');
  app.disable('etag');
  app.use((req, res, next) => {
    res.set({
      'Cache-Control': 'private, no-store', 'X-Content-Type-Options': 'nosniff',
      'Referrer-Policy': 'no-referrer', 'X-CDS-Monitor-Mode': 'read-only',
      'Content-Security-Policy': "default-src 'none'; script-src 'self'; style-src 'self'; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'",
    });
    if (req.method !== 'GET' && req.method !== 'HEAD') return res.sendStatus(405);
    next();
  });
  app.get('/status', (_req, res) => { res.sendFile(join(assets, 'index.html')); });
  for (const name of ['reader.js', 'reader.css']) {
    app.get('/status/_reader/' + name, (_req, res) => { res.sendFile(join(assets, name)); });
  }
  app.get('/status/_reader/view', async (req, res) => {
    const permit = await readPermit(req, settings);
    if (!permit) return res.status(403).json({ reason: 'access' });
    const event = req.query.resultEvent;
    if (event !== undefined && (typeof event !== 'string' || !/^[0-9a-f]{32}$/.test(event))) return res.sendStatus(400);
    const { projectId, projectName, environment, until } = permit;
    const projection = await monitorProjection(projectId, view, Date.now(), event, environment);
    if (until <= Date.now()) return res.status(403).json({ reason: 'access' });
    res.json({ ...projection, targets: [{ projectId, projectName }], remainingMs: until - Date.now() });
  });
  app.use((_req, res) => { res.sendStatus(404); });
  return app;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const settings = readerSettings(), view = process.env.CDS_MONITOR_VIEW_DIR;
  const port = Number(process.env.CDS_MONITOR_READER_PORT);
  if (!settings || !view || !Number.isInteger(port) || port < 1024 || port > 65535) {
    throw new Error('请为隔离预览配置独立的只读端口、实例、授权目录与结果目录');
  }
  createMonitorReader(settings, view).listen(port, '127.0.0.1');
}
