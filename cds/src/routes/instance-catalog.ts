import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { Router } from 'express';
import { parseInstanceCatalog, instanceConsoleUrl, type InstanceCatalog } from '../shared/instance-catalog.js';

const bundledCatalog = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../web/dist/cds-instances.json');
function loadCatalog(repoRoot: string, bundledFile = bundledCatalog): InstanceCatalog {
  const sourceFile = path.join(repoRoot, 'cds-instances.json');
  const file = fs.existsSync(sourceFile) ? sourceFile : bundledFile;
  return fs.existsSync(file) ? parseInstanceCatalog(JSON.parse(fs.readFileSync(file, 'utf8'))) : { version: 1, instances: [] };
}

// No host inference or user-controlled redirects. IDs and authentication stay local.
export function previewAlternate(repoRoot: string, origin?: string) {
  if (!origin) return;
  try {
    const { cluster, instances } = loadCatalog(repoRoot);
    const current = instances.find(i => i.url === origin);
    if (!cluster || !current) return;
    const peer = instances.find(i => current.role === 'primary'
      ? current.id === cluster.authorityId && i.role === 'standby' : i.id === cluster.authorityId);
    if (peer) return { role: peer.role, url: instanceConsoleUrl(peer) };
  } catch { /* Optional public recovery entry. Never invent a peer. */ }
}

export function createInstanceCatalogRouter(repoRoot: string, bundledFile = bundledCatalog): Router {
  const router = Router();
  router.get('/instance-catalog', (_req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    try {
      res.json(loadCatalog(repoRoot, bundledFile));
    } catch {
      res.status(503).json({ error: 'instance_catalog_invalid', message: '主备 CDS 配置无法读取，请检查仓库根目录的 cds-instances.json' });
    }
  });
  return router;
}
