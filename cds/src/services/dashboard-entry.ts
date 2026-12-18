import fs from 'node:fs';
import path from 'node:path';
import { timeMainThreadSection } from './main-thread-diagnostics.js';

type Entry = { html: string; build: string };
type Generation = { file: string; stamp?: string; key: string; small: boolean };
type Slot = { key: string; pending: Promise<Entry>; ready?: Entry };

// Local release files only. Revalidate on each navigation, including stamp-only
// releases and same-size replacements. No TTL or dependency on watcher delivery.
function identity(stat: fs.BigIntStats): string {
  return [stat.dev, stat.ino, stat.size, stat.mtimeNs, stat.ctimeNs].join(':');
}

function generation(index: string, previous: string, evidence: boolean): Generation | undefined {
  let file = index;
  let info = fs.statSync(file, { bigint: true, throwIfNoEntry: false });
  if (!info) {
    file = previous;
    info = fs.statSync(file, { bigint: true, throwIfNoEntry: false });
  }
  if (!info?.isFile()) return;
  const key = file + ':' + identity(info);
  const small = info.size <= 64n * 1024n;
  if (!evidence) return { file, key, small };
  const stamp = path.join(path.dirname(file), '.build-sha');
  // The optional marker must never take down the dashboard.
  let version: fs.BigIntStats | undefined;
  try { version = fs.statSync(stamp, { bigint: true, throwIfNoEntry: false }); }
  catch { /* serve without attribution, recheck next time */ }
  return version?.isFile() && version.size <= 128n
    ? { file, stamp, key: key + ':' + identity(version), small }
    : { file, key: key + ':unstamped', small };
}

function page(html: string, stamp: string): Entry {
  const build = stamp.trim();
  return { html, build: /^[0-9a-f]{40}$/.test(build) ? build : '' };
}

/** One verified entry per app. Never cache an HTTP response or a failed read. */
export function createDashboardEntry(index: string, previous: string, preloadEvidence?: boolean) {
  let current: Slot | undefined;
  const inspect = (evidence: boolean) => timeMainThreadSection('spa.entry.metadata', () =>
    generation(index, previous, evidence));

  // Only at route installation, before handling requests. The first loopback
  // check must not queue behind background jobs on the shared libuv pool.
  // Large entries, swaps and retries always use asynchronous reads.
  if (preloadEvidence !== undefined) {
    try {
      const first = inspect(preloadEvidence);
      if (first?.small) {
        const ready = timeMainThreadSection('spa.entry.preload', () => page(
          fs.readFileSync(first.file, 'utf8'), first.stamp ? fs.readFileSync(first.stamp, 'utf8') : '',
        ));
        if (inspect(preloadEvidence)?.key === first.key) current = { key: first.key, ready, pending: Promise.resolve(ready) };
      }
    } catch { /* a request will retry using the current release */ }
  }

  return async (evidence: boolean): Promise<Entry | undefined> => {
    for (let attempt = 0; attempt < 2; attempt++) {
      const source = inspect(evidence);
      if (!source) { current = undefined; return; }
      if (current?.key !== source.key) {
        const pending = Promise.all([
          fs.promises.readFile(source.file, 'utf8'),
          source.stamp ? fs.promises.readFile(source.stamp, 'utf8').catch(() => null) : '',
        ]).then(([html, stamp]) => page(html, stamp ?? ''));
        current = { key: source.key, pending };
      }
      const slot = current;
      if (slot.ready) return slot.ready;
      try {
        const result = await slot.pending;
        if (inspect(evidence)?.key === source.key) {
          if (source.stamp && !result.build) {
            if (current === slot) current = undefined;
          } else slot.ready = result;
          return result;
        }
      } catch (error) {
        if (current === slot) current = undefined;
        if (inspect(evidence)?.key === source.key) throw error;
      }
      // A swap raced the read. Retry the current generation once, without
      // overwriting a newer request's slot or attributing old HTML to a new SHA.
    }
  };
}
