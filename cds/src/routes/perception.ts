import { Router } from 'express';
import path from 'node:path';
import { constants } from 'node:fs';
import { open } from 'node:fs/promises';
import { canInspectHealing } from './healing.js';
import { isPerceptionSnapshot, type PerceptionLive } from '../shared/perception.js';

// 与自愈中心演示样本完全隔离。只有独立感知进程可写，页面轮询不触发任何外部请求。
export async function readPerception(directory: string, now = Date.now()): Promise<PerceptionLive> {
  const file = path.join(directory, 'perception', 'live.json');
  const handle = await open(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK).catch(
    (error: NodeJS.ErrnoException) => (error.code === 'ENOENT' ? null : undefined),
  );
  if (handle === null) return { status: 'idle' };
  if (!handle) return { status: 'unavailable' };
  try {
    const stat = await handle.stat();
    if (!stat.isFile() || stat.size > 32 * 1024) return { status: 'unavailable' };
    const data: unknown = JSON.parse(await handle.readFile('utf8'));
    if (!isPerceptionSnapshot(data) || data.asOf > now + 8_000) return { status: 'unavailable' };
    const ageMs = Math.max(0, now - data.asOf);
    return { status: ageMs > 30_000 ? 'stale' : 'live', data, ageMs };
  } catch {
    return { status: 'unavailable' };
  } finally {
    await handle.close();
  }
}

export function createPerceptionRouter(directory: string, authEnabled: boolean): Router {
  const router = Router();
  router.get('/perception/live', async (req, res) => {
    res.set('Cache-Control', 'private, no-store');
    if (!authEnabled || !canInspectHealing(req)) {
      res.status(403).json({ status: 'restricted' });
      return;
    }
    res.json(await readPerception(directory));
  });
  return router;
}
