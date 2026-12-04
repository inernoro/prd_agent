import { randomUUID } from 'node:crypto';
import { mkdir, readFile, readdir, rename, rm, stat, utimes, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { gunzip, gzip } from 'node:zlib';
import { designDigest } from './design-package.js';

const compress = promisify(gzip), expand = promisify(gunzip);

/* Changing how CDS opens, measures or compares a screen must not reuse results from the previous code. */
const captureSources = ['./design-acceptance-browser', './design-acceptance-fixtures', './design-acceptance-observations', './design-framework-browser',
  './design-handoff-browser', './design-prototype', './design-shared-browser', '../shared/design-pixels', '../shared/design-workspace', '../shared/design-handoff',
  '../workers/design-cover'];
let codeDigest: Promise<string | undefined> | undefined;
export function captureCodeDigest(): Promise<string | undefined> {
  return codeDigest ??= (async () => {
    const extension = path.extname(fileURLToPath(import.meta.url));
    const files = await Promise.all([...captureSources.map(name => name + extension), '../shared/design-preview-contract.json', '../../Dockerfile.design-cover']
      .map(async name => [name, designDigest(await readFile(new URL(name, import.meta.url)))]));
    const { dependencies } = JSON.parse(await readFile(new URL('../../package.json', import.meta.url), 'utf8')) as { dependencies: Record<string, string> };
    return designDigest(JSON.stringify([files, dependencies.playwright]));
  })().catch(() => undefined);
}

export type DesignCaptureCache = {
  read: (key: string) => Promise<{ takenAt: string; result: unknown } | undefined>;
  write: (key: string, result: unknown) => Promise<void>;
};

/**
 * Captures are deterministic for the same prototype, frontend files, renderer image and scene.
 * The key covers all of them, so a new main commit that leaves the page unchanged reuses the earlier images.
 * This is only a cache. A missing or damaged file means the screen is captured again.
 */
export function createDesignCaptureCache(directory: string, { maxBytes = 768 * 1024 * 1024, maxAgeMs = 3 * 86_400_000, now = () => new Date() } = {}): DesignCaptureCache {
  const file = (key: string) => {
    if (!/^[0-9a-f]{64}$/.test(key)) throw new Error('Invalid capture cache key');
    return path.join(directory, key + '.json.gz');
  };
  let writes = 0;
  const prune = async () => {
    const rows = await Promise.all((await readdir(directory)).filter(name => name.endsWith('.json.gz')).map(async name => {
      const target = path.join(directory, name);
      const info = await stat(target).catch(() => undefined);
      return info && { target, size: info.size, used: info.mtimeMs };
    }));
    let total = 0;
    for (const row of rows.filter(row => row !== undefined).sort((a, b) => b.used - a.used)) {
      total += row.size;
      if (total > maxBytes) await rm(row.target, { force: true });
    }
  };
  return {
    read: async key => {
      const target = file(key);
      try {
        const { takenAt, digest, body } = JSON.parse((await expand(await readFile(target))).toString('utf8')) as Record<string, unknown>;
        if (typeof takenAt !== 'string' || typeof body !== 'string' || digest !== designDigest(body)
          || !(now().getTime() - Date.parse(takenAt) < maxAgeMs)) return undefined;
        const used = now();
        await utimes(target, used, used).catch(() => {});
        return { takenAt, result: JSON.parse(body) };
      } catch { return undefined; }
    },
    write: async (key, result) => {
      const target = file(key);
      const pending = target + '.' + randomUUID() + '.tmp';
      try {
        const body = JSON.stringify(result);
        await mkdir(directory, { recursive: true });
        await writeFile(pending, await compress(JSON.stringify({ takenAt: now().toISOString(), digest: designDigest(body), body })), { mode: 0o600 });
        await rename(pending, target);
        if (++writes % 40 === 0) await prune();
      } catch {
        await rm(pending, { force: true }).catch(() => {});
      }
    },
  };
}
