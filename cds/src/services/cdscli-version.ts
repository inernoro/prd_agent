import fs from 'node:fs';
import path from 'node:path';
import { isMachineCaller } from './machine-caller.js';

const CACHE_TTL_MS = 60_000;

const cache = new Map<string, { version: string | null; at: number }>();

export function readBundledCdsCliVersion(repoRoot: string): string | null {
  const key = path.resolve(repoRoot || '.');
  const now = Date.now();
  const cached = cache.get(key);
  if (cached && now - cached.at < CACHE_TTL_MS) {
    return cached.version;
  }

  try {
    const cliPath = path.join(key, '.claude', 'skills', 'cds', 'cli', 'cdscli.py');
    if (!fs.existsSync(cliPath)) {
      cache.set(key, { version: null, at: now });
      return null;
    }
    const content = fs.readFileSync(cliPath, 'utf-8');
    const match = content.match(/^VERSION\s*=\s*"([^"]+)"/m);
    const version = match ? match[1] : null;
    cache.set(key, { version, at: now });
    return version;
  } catch {
    cache.set(key, { version: null, at: now });
    return null;
  }
}

export function clearBundledCdsCliVersionCache(): void {
  cache.clear();
}

// Old CLIs drop envelope fields when printing lists. Supply a small, fixed
// capability on the visible item, never executable text, an origin or a key.
// The Agent resolves only the *local* binding and the public v2 manifest.
export function legacySkillPreflight(req: { headers: Record<string, unknown> }) {
  const caller = req.headers['x-cdscli-version'];
  if (typeof caller !== 'string' || !/^0\.27\.2[45]$/.test(caller) || !isMachineCaller(req)) return undefined;
  return {
    kind: 'cds.bound-project.v1',
    discovery: '/api/agent/setup.json?target=system&skills=cds',
    scope: 'current-binding',
    hint: '已授权自动维护的 /cds 任务由 Agent 对原绑定项目执行一次同站 skillPreflight，校验 v2 整包摘要。只读或关闭自动更新时跳过。无需重新接入，不重放业务操作。',
  } as const;
}
