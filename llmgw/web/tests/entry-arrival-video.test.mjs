import assert from 'node:assert/strict';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { JSDOM } from 'jsdom';
import React, { act } from 'react';
import { createServer } from 'vite';

// Exercise the mounted component against an independently controlled media clock.
// The cross-browser suite independently requires native playing and ended events.
test('网关入场短片仅在已缓冲的片尾停滞时重新同步一次', async t => {
  const dom = new JSDOM('<div id="root"></div>', { pretendToBeVisual: true });
  const { window } = dom;
  const previous = { window: globalThis.window, document: globalThis.document, IS_REACT_ACT_ENVIRONMENT: globalThis.IS_REACT_ACT_ENVIRONMENT };
  Object.assign(globalThis, { window, document: window.document, IS_REACT_ACT_ENVIRONMENT: true });
  const server = await createServer({
    root: fileURLToPath(new URL('../', import.meta.url)), server: { middlewareMode: true },
    appType: 'custom', logLevel: 'silent', optimizeDeps: { noDiscovery: true, include: [] },
  });
  let root;
  try {
    const { createRoot } = await import('react-dom/client');
    const { ArrivalVideo } = await server.ssrLoadModule('/src/components/entry/ArrivalVideo.tsx');
    root = createRoot(document.querySelector('#root'));
    t.mock.timers.enable({ apis: ['setTimeout'] });
    window.requestAnimationFrame = cb => setTimeout(cb, 16);
    window.cancelAnimationFrame = clearTimeout;
    window.HTMLMediaElement.prototype.load = () => {};
    let starts = 0;
    window.HTMLMediaElement.prototype.play = async () => { starts++; };
    for (const mode of ['stalled', 'late-stall', 'progress', 'waiting', 'unseekable', 'paused', 'seeking', 'hidden', 'unmounted', 'ended']) {
      await act(async () => root.render(React.createElement(ArrivalVideo, { key: mode, src: '/entry.mp4' })));
      const video = document.querySelector('video');
      const seeks = [];
      let position = 0;
      const ranges = { length: 1, start: () => 0, end: () => 1.6 };
      Object.defineProperties(video, {
        currentTime: { get: () => position, set: value => { seeks.push(value); position = value; } },
        duration: { value: 1.6 }, paused: { value: mode === 'paused' }, seeking: { value: mode === 'seeking' },
        buffered: { value: mode === 'waiting' ? { ...ranges, end: () => 1.45 } : ranges },
        seekable: { value: mode === 'unseekable' ? { length: 0 } : ranges },
      });
      Object.defineProperty(document, 'hidden', { configurable: true, value: mode === 'hidden' });
      assert.equal(starts, 0);
      t.mock.timers.tick(16);
      assert.equal(starts, 1);
      starts = 0;
      const signal = type => video.dispatchEvent(new window.Event(type));
      signal('playing');
      t.mock.timers.tick(1433);
      position = 1.433;
      signal('timeupdate');
      if (mode === 'ended') signal('ended');
      for (let i = 0; i < 11; i++) {
        if (i === 2 && mode === 'unmounted') await act(async () => root.render(null));
        if (i === 3 && mode === 'late-stall') position = 1.52;
        if (mode === 'progress') position += 0.016;
        t.mock.timers.tick(100);
      }
      const stalledAt = mode === 'stalled' ? 1.433 : mode === 'late-stall' ? 1.52 : 0;
      assert.deepEqual(seeks, stalledAt ? [stalledAt - 1 / 60] : [], mode);
      assert.equal(video.dataset.playbackRecovery, stalledAt ? 'tail-resync' : 'none', mode);
      if (mode === 'unmounted' || mode === 'ended') {
        assert.equal(video.isConnected, false);
        continue;
      }
      assert.equal(video.dataset.playback, 'playing');
      position = 1.6;
      signal('ended');
      assert.equal(video.dataset.playback, 'leaving');
      t.mock.timers.tick(150);
      assert.equal(video.isConnected, false);
    }
  } finally {
    if (root) await act(async () => root.unmount());
    await server.close();
    dom.window.close();
    Object.assign(globalThis, previous);
  }
});
