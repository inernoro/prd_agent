import { afterEach, expect, it, vi } from 'vitest';
import { observeExperienceStream, resourceTimings } from '../../web/src/lib/experience-diagnostics.js';
import { parseBrowserExperience } from '../../src/shared/experience-diagnostics.js';

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

it('reports a 5-second wait and still correlates the first parsed event without exposing its text', async () => {
  vi.useFakeTimers();
  const sendBeacon = vi.fn((_url: string, _body: Blob) => true);
  const site = { origin: 'https://cds.example.test', hostname: 'cds.example.test', search: '?cdsPerf=1' };
  vi.stubGlobal('location', site);
  vi.stubGlobal('window', { location: site, setTimeout, clearTimeout });
  vi.stubGlobal('document', { visibilityState: 'visible' });
  vi.stubGlobal('navigator', { sendBeacon });
  const settings = new Map<string, string>();
  vi.stubGlobal('sessionStorage', {
    getItem: (key: string) => settings.get(key), setItem: (key: string, value: string) => settings.set(key, value),
    removeItem: (key: string) => settings.delete(key),
  });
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
  const reconnect = observeExperienceStream('/api/branches/stream?project=private', 'resume');
  reconnect.error('first-frame-timeout');
  const sample = JSON.parse(await sendBeacon.mock.calls[2][1].text());
  expect(parseBrowserExperience(sample)).toMatchObject({
    phase: 'error', startReason: 'resume', interrupt: 'first-frame-timeout', startedHidden: false,
  });
  const unsafe = parseBrowserExperience({ ...sample, startReason: 'private', interrupt: '/private', startedHidden: 'private' });
  expect(JSON.stringify(unsafe)).not.toContain('private');
  expect(unsafe).not.toHaveProperty('startReason');
  expect(unsafe).not.toHaveProperty('interrupt');
  expect(unsafe).not.toHaveProperty('startedHidden');
});

it('区分请求前等待、DNS、建连、首字节和服务端处理，不记录路径，不把缺值记为零', () => {
  const origin = 'https://cds.example.test';
  vi.stubGlobal('location', { origin });
  const entry = {
    name: origin + '/_cds/api/branches?project=private', startTime: 100, responseEnd: 7500, requestStart: 6900,
    domainLookupStart: 105, domainLookupEnd: 110, connectStart: 110, connectEnd: 125,
    responseStart: 7200, serverTiming: [{ name: 'app', duration: 146 }], nextHopProtocol: 'http/1.1',
    decodedBodySize: 3, responseStatus: 200,
  };
  vi.stubGlobal('performance', { getEntriesByType: () => [entry,
    { ...entry, name: 'https://outside.test/api/branches' },
    { ...entry, responseEnd: 7499, nextHopProtocol: 'private', requestStart: 0 },
  ] });
  const resources = resourceTimings(40);
  expect(resources).toHaveLength(2);
  expect(JSON.stringify(resources)).not.toContain('private');
  expect(resources[1]).not.toHaveProperty('beforeRequestMs');
  const parsed = parseBrowserExperience({ kind: 'page', route: 'branches', phase: 'ready', from: 'action',
    view: 'a'.repeat(32), browserAt: 1, elapsedMs: 7600, resources: [resources[0], {
      ...resources[1], protocol: 'private', beforeRequestMs: -3, connectMs: 10, dnsMs: -1, url: 'private',
    }] });
  if (parsed?.kind !== 'page') throw new Error('missing page evidence');
  expect(parsed.resources[0]).toMatchObject({ resource: 'branches', beforeRequestMs: 6800, protocol: 'http/1.1',
    connectMs: 15, dnsMs: 5, firstByteMs: 7100, appMs: 146 });
  expect(parsed.resources[1]).not.toHaveProperty('beforeRequestMs');
  expect(parsed.resources[1]).not.toHaveProperty('connectMs');
  expect(JSON.stringify(parsed)).not.toContain('private');
});

it('opens normal streams without observation when the tab has not opted in', () => {
  const site = { origin: 'https://cds.example.test', hostname: 'cds.example.test', search: '' };
  vi.stubGlobal('location', site);
  vi.stubGlobal('sessionStorage', { getItem: () => null });
  const probe = observeExperienceStream('/api/cds-events');
  expect(probe.url).toBe('/api/cds-events');
  expect(probe.frame('data', () => 'decoded')).toBe('decoded');
});
