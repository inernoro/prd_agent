import test from 'node:test';
import assert from 'node:assert/strict';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { JSDOM } from 'jsdom';
import { createServer } from 'vite';
import React, { act } from 'react';

// 时长取自真实素材与 CI 实测：reveal.wav 1.8 秒，Firefox 148 恢复声音设备约 1.46 秒。
const CUE_MS = 1800;
const SLOW_RESUME_MS = 1460;

/** 登录成功后转移来的进入音效：设备恢复多慢都要播完，该停声时立即停。时钟由用例推进。 */
async function withArrival(t, run) {
  const dom = new JSDOM('<div id="root"></div>', { url: 'http://localhost/quickstart' });
  const keys = ['window', 'document', 'localStorage', 'AudioContext', 'fetch', 'IS_REACT_ACT_ENVIRONMENT'];
  const previous = Object.fromEntries(keys.map(key => [key, globalThis[key]]));
  const contexts = [];
  const device = { resumeMs: SLOW_RESUME_MS };
  class Context {
    state = 'suspended'; destination = {}; cues = [];
    constructor() { contexts.push(this); }
    resume() {
      return new Promise(resolve => {
        if (device.resumeMs === null) return;
        setTimeout(() => { if (this.state !== 'closed') this.state = 'running'; resolve(); }, device.resumeMs);
      });
    }
    decodeAudioData() { return Promise.resolve({}); }
    createBufferSource() {
      const cue = { started: false, finished: false, stopped: false };
      this.cues.push(cue);
      const source = {
        connect() {}, disconnect() {}, onended: null,
        start: () => {
          cue.started = true;
          // 和真实浏览器一致：context 关闭后不再有 ended。
          setTimeout(() => {
            if (cue.stopped || this.state !== 'running') return;
            cue.finished = true; source.onended?.();
          }, CUE_MS);
        },
        stop: () => { cue.stopped = true; },
      };
      return source;
    }
    close() { this.state = 'closed'; return Promise.resolve(); }
  }
  Object.assign(globalThis, { window: dom.window, document: dom.window.document, localStorage: dom.window.localStorage, AudioContext: Context, IS_REACT_ACT_ENVIRONMENT: true });
  window.AudioContext = Context; window.matchMedia = () => ({ matches: false });
  let visibility = 'visible';
  Object.defineProperty(document, 'visibilityState', { get: () => visibility, configurable: true });
  globalThis.fetch = async () => ({ ok: true, arrayBuffer: async () => new ArrayBuffer(2) });
  const server = await createServer({ root: fileURLToPath(new URL('../', import.meta.url)), cacheDir: join(tmpdir(), 'llmgw-arrival-sound-test-cache'), server: { middlewareMode: true }, appType: 'custom', logLevel: 'silent', optimizeDeps: { noDiscovery: true, include: [] } });
  let root, arrival;
  try {
    const { createRoot } = await import('react-dom/client');
    arrival = await server.ssrLoadModule('/src/components/entry/quickstartArrival.ts');
    const { EntryAudio } = await server.ssrLoadModule('/src/components/entry/entryAudio.ts');
    const { GatewaySoundToggle } = await server.ssrLoadModule('/src/components/entry/GatewaySoundToggle.tsx');
    t.mock.timers.enable({ apis: ['setTimeout', 'Date'] });
    const advance = async ms => act(async () => {
      // 分小步推进，让设备恢复后的 Promise 链先走完，再轮到后面的计时器。
      for (let left = ms; left > 0; left -= 20) {
        t.mock.timers.tick(Math.min(20, left));
        for (let i = 0; i < 8; i++) await Promise.resolve();
      }
    });
    /** 与 LoginPage 一致：点击提交时激活设备，登录通过后转移给工作区。 */
    const enter = async ({ strict = false } = {}) => {
      const audio = new EntryAudio();
      audio.unlock();
      arrival.markQuickstartArrival(audio);
      root = createRoot(document.getElementById('root'));
      const toggle = React.createElement(GatewaySoundToggle);
      await act(async () => root.render(strict ? React.createElement(React.StrictMode, null, toggle) : toggle));
      return contexts.at(-1);
    };
    await run({
      arrival, contexts, device, advance, enter,
      button: () => document.querySelector('button'),
      leave: async () => { await act(async () => root.unmount()); root = undefined; },
      hide: async () => act(async () => { visibility = 'hidden'; document.dispatchEvent(new window.Event('visibilitychange')); }),
    });
  } finally {
    if (root) await act(async () => root.unmount());
    arrival?.stopQuickstartArrivalSound();
    t.mock.timers.reset();
    await server.close(); dom.window.close(); Object.assign(globalThis, previous);
  }
}

test('声音设备恢复慢时，进入音效仍完整播完，然后释放设备', async t => {
  await withArrival(t, async ({ enter, advance, button }) => {
    const context = await enter();
    await advance(SLOW_RESUME_MS + 40);
    assert.equal(context.cues[0]?.started, true, '设备恢复后开始播放');
    assert.equal(button().dataset.audioStatus, 'ready');
    await advance(CUE_MS);
    assert.equal(context.cues[0].finished, true, '提示音不能因为设备恢复慢而被提前切断');
    assert.equal(button().dataset.audioStatus, 'ready');
    await advance(1000);
    assert.equal(context.state, 'closed', '播完后释放声音设备');
    assert.equal(context.cues.length, 1, '只播放一次');
  });
});

test('声音设备一直不恢复时，到期释放且不再迟到出声', async t => {
  await withArrival(t, async ({ enter, advance, button, device }) => {
    device.resumeMs = null;
    const context = await enter();
    await advance(10100);
    assert.equal(context.state, 'closed');
    assert.equal(context.cues.length, 0);
    assert.equal(button().dataset.audioStatus, 'pending', '没有播放就不能声称已开启');
  });
});

for (const [name, act_] of [
  ['静音', async ({ button }) => act(async () => { button().click(); })],
  ['切换标签页', async ({ hide }) => hide()],
  ['离开页面', async ({ leave }) => leave()],
]) {
  test(`进入音效播放途中${name}，立即停声`, async t => {
    await withArrival(t, async page => {
      const context = await page.enter();
      await page.advance(SLOW_RESUME_MS + 500);
      assert.equal(context.cues[0].started, true);
      await act_(page);
      assert.equal(context.cues[0].stopped, true);
      assert.equal(context.state, 'closed');
      await page.advance(4000);
      assert.equal(context.cues[0].finished, false);
    });
  });
}

for (const [name, act_] of [
  ['切换标签页', async ({ hide }) => hide()],
  ['离开页面', async ({ leave }) => leave()],
]) {
  test(`等待声音设备恢复时${name}，之后不再出声`, async t => {
    await withArrival(t, async page => {
      const context = await page.enter();
      await page.advance(500);
      await act_(page);
      assert.equal(context.state, 'closed');
      await page.advance(4000);
      assert.equal(context.cues.length, 0);
    });
  });
}

test('开发环境 StrictMode 的模拟卸载不会掐掉进入音效', async t => {
  await withArrival(t, async ({ enter, advance, button }) => {
    const context = await enter({ strict: true });
    await advance(SLOW_RESUME_MS + CUE_MS + 100);
    assert.equal(context.cues[0]?.finished, true);
    assert.equal(button().dataset.audioStatus, 'ready');
  });
});
