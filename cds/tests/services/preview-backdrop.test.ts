import type { ServerResponse } from 'node:http';
import { runInNewContext } from 'node:vm';
import { describe, expect, it, vi } from 'vitest';
import { previewBackdrop } from '../../src/services/preview-backdrop.js';
import { ProxyService } from '../../src/services/proxy.js';
import { StateService } from '../../src/services/state.js';
import type { BranchEntry } from '../../src/types.js';

type Backdrop = Parameters<typeof previewBackdrop>[0];

function documentFor(id: Backdrop) {
  const proxy = new ProxyService(new StateService('/unused'));
  const writeHead = vi.fn();
  let body = '';
  const response = { writeHead, end(text: string) { body = text; } } as unknown as ServerResponse;
  proxy.serveStartingPageV2(response, 'lab', {
    id: 'lab', branch: 'lab', status: id === 'magic-rings' ? 'restarting' : 'error',
    projectId: 'lab', services: {},
  } as BranchEntry);
  expect(writeHead).toHaveBeenCalledWith(503, expect.objectContaining({ 'Retry-After': '2' }));
  expect(body).toContain(previewBackdrop(id));
  expect(body).toContain('id="' + id + '"');
  expect(body).toContain('id="' + id + '-fragment"');
  if (id === 'magic-rings') expect(body).toContain('/_cds/waiting-status');
  return body;
}

function render(id: Backdrop, reduced = false, supports: 'gl' | 'none' | 'throw' | 'link-error' = 'gl') {
  const html = documentFor(id);
  const listeners = new Map<string, () => void>();
  const listen = (name: string, fn: () => void) => listeners.set(name, fn);
  const queue = new Map<number, (time: number) => void>();
  let seq = 0;
  const schedule = (fn: (time: number) => void) => { queue.set(++seq, fn); return seq; };
  const cancel = (job: number) => queue.delete(job);
  const play = (time: number) => {
    expect(queue.size).toBe(1);
    const [job, fn] = [...queue][0];
    queue.delete(job);
    fn(time);
  };
  const media = { matches: reduced, addEventListener: listen };
  const classes = new Set<string>();
  const draws = vi.fn();
  const gl = new Proxy({
    drawArrays: draws,
    getProgramParameter: () => supports !== 'link-error',
    getUniformLocation: (_: unknown, name: string) => name,
    uniform1f: vi.fn(), uniform2f: vi.fn(), viewport: vi.fn(),
  }, { get(target, key) { return Reflect.get(target, key) ?? (() => 1); } });
  const canvas = {
    width: 1, height: 1, addEventListener: listen,
    classList: {
      add: (key: string) => classes.add(key),
      toggle: (key: string, on: boolean) => on ? classes.add(key) : classes.delete(key),
    },
    getContext: vi.fn(() => {
      if (supports === 'throw') throw new Error('unavailable');
      return supports === 'none' ? null : gl;
    }),
  };
  const document = {
    hidden: false, addEventListener: listen,
    getElementById: (name: string) => name === id ? canvas :
      html.includes('id="' + name + '"') ? { textContent: 'test' } : null,
  };
  const window = { matchMedia: () => media, addEventListener: listen, innerWidth: 1920, innerHeight: 1080, devicePixelRatio: 2 };
  runInNewContext(previewBackdrop(id), {
    document, window, setTimeout: (fn: () => void, ms: number) => { expect(ms).toBeGreaterThan(400); return schedule(fn); },
    clearTimeout: cancel, requestAnimationFrame: schedule, cancelAnimationFrame: cancel,
  });
  return { canvas, classes, media, draws, gl, document, window, play, queue, fire: (event: string) => listeners.get(event)!() };
}

describe.each(['magic-rings', 'light-pillar'] as const)('preview background %s', id => {
  it('waits until visible, respects motion changes and survives cached page restores', () => {
    const h = render(id, true);
    expect(h.queue.size).toBe(0);
    expect(h.canvas.getContext).not.toHaveBeenCalled();
    h.media.matches = false; h.fire('change');
    h.document.hidden = true; h.fire('visibilitychange');
    expect(h.queue.size).toBe(0);
    h.document.hidden = false; h.fire('visibilitychange'); h.play(650); h.play(666);
    expect(h.canvas.getContext).toHaveBeenCalledWith('webgl', expect.objectContaining({ failIfMajorPerformanceCaveat: true }));
    expect(h.draws).toHaveBeenCalledTimes(1);
    h.fire('pagehide'); expect(h.queue.size).toBe(0);
    h.fire('visibilitychange'); expect(h.queue.size).toBe(0);
    h.fire('pageshow'); h.play(5000);
    h.media.matches = true; h.fire('change');
    expect(h.classes.has('is-static')).toBe(true);
    expect(h.queue.size).toBe(0);
    h.media.matches = false; h.fire('change'); h.play(10000);
    expect(h.canvas.getContext).toHaveBeenCalledTimes(1);
    expect(h.draws).toHaveBeenCalledTimes(3);
    h.fire('webglcontextlost'); h.fire('resize'); h.fire('pageshow');
    expect(h.queue.size).toBe(0);
  });

  it('bounds pixels and frames and drops the effect only after sustained slow frames', () => {
    const h = render(id);
    h.play(650);
    for (let t = 660; t < 1660; t += 10) h.play(t);
    expect(h.draws).toHaveBeenCalledTimes(25);
    expect(h.canvas.width * h.canvas.height).toBeLessThanOrEqual(1280 * 900);
    expect(h.gl.uniform1f).toHaveBeenCalledWith('uTime', expect.any(Number));
    h.window.innerWidth = 320; h.window.innerHeight = 700;
    for (let i = 0; i < 20; i++) h.fire('resize');
    h.play(1700);
    expect(h.gl.viewport).toHaveBeenCalledTimes(2);
    expect(h.gl.uniform2f).toHaveBeenCalledWith('uResolution', 640, 1400);
    h.play(1900); h.play(1940); h.play(2090);
    expect(h.classes.has('is-static')).toBe(false);
    h.play(2250);
    expect(h.classes.has('is-static')).toBe(true);
    expect(h.queue.size).toBe(0);
    h.fire('visibilitychange'); expect(h.queue.size).toBe(0);
  });

  it.each(['none', 'throw', 'link-error'] as const)('keeps the CSS fallback after %s without repeating setup', reason => {
    const h = render(id, false, reason);
    h.play(650);
    h.fire('resize'); h.fire('visibilitychange');
    expect(h.queue.size).toBe(0);
    expect(h.classes.has('is-static')).toBe(true);
    expect(h.draws).not.toHaveBeenCalled();
  });
});
