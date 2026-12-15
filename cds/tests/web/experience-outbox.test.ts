import { build } from 'esbuild';
import { chromium } from 'playwright';
import { expect, it } from 'vitest';
import type { EvidenceInput } from '../../src/shared/experience-diagnostics.js';

type Probe = Window & { probe: typeof import('../../web/src/lib/experience-outbox.js') };

it('Chromium 跨刷新重放旧版未确认的测量，隔离拒收并只清除逐条回执', async () => {
  const script = await build({
    entryPoints: ['web/src/lib/experience-outbox.ts'], bundle: true, write: false,
    format: 'iife', globalName: 'probe', tsconfig: 'web/tsconfig.json',
  });
  const browser = await chromium.launch(process.env.CDS_CHROMIUM_PATH
    ? { executablePath: process.env.CDS_CHROMIUM_PATH } : { channel: 'chrome' });
  try {
    const page = await browser.newPage();
    const batches: string[][] = [];
    const ids = Array.from({ length: 14 }, (_, i) => i.toString(16).padStart(32, '0'));
    const path = '/api/client-performance';
    await page.route('**/*', async route => {
      const request = route.request();
      switch (new URL(request.url()).pathname) {
        case '/': return route.fulfill({ contentType: 'text/html', body: '<script src="/probe.js"></script>' });
        case '/probe.js': return route.fulfill({ contentType: 'text/javascript', body: script.outputFiles[0].text });
        case path: {
          const sent = request.postDataJSON().events.map((entry: { id: string }) => entry.id);
          batches.push(sent);
          if (batches.length === 1) return route.fulfill({ status: 204 });
          if (batches.length === 2) {
            return route.fulfill({ json: { acknowledged: [...sent.slice(0, 10), ids[13]], rejected: [sent[10]] } });
          }
          if (batches.length === 3) return route.abort('connectionreset');
          return route.fulfill({ json: { acknowledged: sent } });
        }
        default: return route.abort();
      }
    });
    await page.goto('http://127.0.0.1/');
    const old = page.waitForResponse(response => response.url().endsWith(path));
    const inputs = ids.map((id): EvidenceInput => ({
      id, clientBuild: 'a'.repeat(40), source: 'automation',
      sample: { kind: 'page', visitId: id, view: id, route: 'projects', phase: 'ready', elapsedMs: 300,
        browserAt: Date.now(), from: 'navigation', resources: [], longestTaskMs: null },
    }));
    await page.evaluate(events => {
      for (const event of events) (window as unknown as Probe).probe.enqueueExperience(event);
    }, inputs);
    await old;
    await page.reload();
    await page.evaluate(() => (window as unknown as Probe).probe.resumeExperience());
    const contents = () => page.evaluate(async () => {
      const rows = await new Promise<Array<{ event: EvidenceInput; state: string }>>(resolve => {
        const open = indexedDB.open('cds-experience-v1');
        open.onsuccess = () => {
          const read = open.result.transaction('events').objectStore('events').getAll();
          read.onsuccess = () => resolve(read.result);
          open.result.close();
        };
      });
      return rows.map(row => [row.event.id, row.state]);
    });
    await expect.poll(contents, { timeout: 20_000 }).toEqual([[ids[10], 'rejected']]);
    expect(batches).toEqual([ids.slice(0, 12), ids.slice(0, 12), ids.slice(11), ids.slice(11)]);
    const first = inputs[0];
    if (first.sample.kind !== 'page') throw new Error('Expected a page sample');
    const final: EvidenceInput = { ...first, id: 'f'.repeat(32), sample: { ...first.sample, phase: 'hidden' } };
    const leaving = page.waitForResponse(response => response.url().endsWith(path));
    await page.evaluate(event => (window as unknown as Probe).probe.enqueueExperience(event), final);
    const response = await leaving;
    expect(response.request().headers().referer).toBeUndefined();
    expect(batches[4]).toEqual([final.id]);
    await expect.poll(contents).toEqual([[ids[10], 'rejected']]);
  } finally {
    await browser.close();
  }
}, 35_000);
