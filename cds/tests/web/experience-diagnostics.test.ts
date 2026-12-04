import { afterEach, expect, it, vi } from 'vitest';
import { observeExperienceStream } from '../../web/src/lib/experience-diagnostics.js';

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

it('reports a 5-second wait and still correlates the first parsed event without exposing its text', async () => {
  vi.useFakeTimers();
  const sendBeacon = vi.fn((_url: string, _body: Blob) => true);
  const site = { origin: 'https://cds.example.test', hostname: 'cds.example.test' };
  vi.stubGlobal('location', site);
  vi.stubGlobal('window', { location: site, setTimeout, clearTimeout });
  vi.stubGlobal('document', { visibilityState: 'visible' });
  vi.stubGlobal('navigator', { sendBeacon });
  const probe = observeExperienceStream('/api/cds-events');
  const trace = new URL(probe.url, location.origin).searchParams.get('_cdsTrace');
  expect(trace).toMatch(/^[0-9a-f]{32}$/);
  await vi.advanceTimersByTimeAsync(300);
  probe.open();
  await vi.advanceTimersByTimeAsync(4_700);
  const payload = '{"private":"sample"}';
  expect(probe.frame(payload, () => JSON.parse(payload))).toEqual({ private: 'sample' });
  probe.frame(payload, () => JSON.parse(payload));
  probe.error();
  expect(sendBeacon).toHaveBeenCalledTimes(2);
  const [waiting, first] = await Promise.all(sendBeacon.mock.calls.map(async ([, blob]) => JSON.parse(await blob.text())));
  expect(waiting).toMatchObject({ phase: 'waiting', trace });
  expect(first).toMatchObject({ phase: 'frame', trace, view: waiting.view, chars: payload.length });
  expect(first).not.toHaveProperty('payload');
  expect(JSON.stringify(first)).not.toContain('private');
});
