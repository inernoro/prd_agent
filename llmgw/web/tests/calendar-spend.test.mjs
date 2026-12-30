import test from 'node:test';
import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';
import { createServer } from 'vite';
import { JSDOM } from 'jsdom';
import React, { act } from 'react';
import { spendEvidence } from '../src/lib/logsHelpers.ts';

test('收费依据区分上游、原价、补估和未知，零金额也保留', () => {
  assert.equal(spendEvidence({ source: 'reported', usd: 0 }).amount, '$0');
  assert.equal(spendEvidence({ source: 'reported', cny: 0 }).amount, '¥0');
  const voice = spendEvidence({ source: 'speech_reference', cny: .0615, referenceDate: '2026-12-22' });
  assert.equal(voice.amount, '¥0.0615');
  assert.equal(voice.label, '按字符估算');
  assert.match(voice.title, /豆包语音按量价.*0\.0615 CNY/);
  assert.doesNotMatch(voice.title, /OpenAI|USD/);
  assert.equal(spendEvidence({ source: 'speech_pending' }).amount, null);
  assert.equal(spendEvidence({ source: 'no_usage', usd: null }).amount, null);
  assert.equal(spendEvidence({ source: 'reference', usd: .13784225 }).label, '公开价估算');
  assert.match(spendEvidence({ source: 'reference', usd: .13784225 }).title, /0\.13784225 USD/);
  assert.equal(spendEvidence({ source: 'channel_reference', usd: .1 }).label, '模型参考价');
  assert.equal(spendEvidence({ source: 'reference_upper', usd: .1 }).label, '按较高价估算');
  assert.match(spendEvidence({ source: 'reference', reason: '补估', referenceDate: '2026-12-22' }).title, /2026-12-22/);
  const doubaoChat = spendEvidence({ source: 'reference', cny: 0.0023364, reason: '按火山方舟公开价估算（人民币单列）', referenceDate: '2026-12-30' });
  assert.equal(doubaoChat.amount, '¥0.002336');
  assert.match(doubaoChat.title, /厂商公开价.*2026-12-30/);
  assert.doesNotMatch(doubaoChat.title, /OpenAI/);
  const doubaoAsr = spendEvidence({ source: 'speech_reference', cny: 0.003333, reason: '按豆包录音识别回执时长、每小时 0.8 元估算，未扣除资源包或折扣', referenceDate: '2026-12-30' });
  assert.equal(doubaoAsr.label, '按时长估算');
  assert.equal(doubaoAsr.amount, '¥0.003333');
  const openAiTts = spendEvidence({ source: 'speech_reference', usd: 0.0010125, reason: '按 OpenAI PCM 音频时长与 gpt-4o-mini-tts 官方参考价 $0.015/分钟估算', referenceDate: '2026-12-30' });
  assert.equal(openAiTts.label, '按时长估算');
  assert.equal(openAiTts.amount, '$0.001012');
  assert.match(openAiTts.title, /OpenAI 语音参考价/);
});

test('自然周和月可查看逐条记录，按本人设置和关闭提醒，失败不显示零消费', async () => {
  const dom = new JSDOM('<div id="root"></div>', { url: 'https://test.invalid/' });
  const globals = ['window', 'document', 'HTMLElement', 'HTMLInputElement', 'Event', 'MouseEvent'];
  const saved = Object.fromEntries(globals.map(name => [name, globalThis[name]]));
  for (const name of globals) globalThis[name] = dom.window[name];
  globalThis.IS_REACT_ACT_ENVIRONMENT = true;
  const imported = await import('react-router-dom');
  const router = { ...imported.default, ...imported };
  const day = { usd: 120, requests: 50, reported: 10, reference: 3, priced: 44, unpriced: 2, noUsage: 4 };
  const response = {
    asOf: '2027-01-02T12:00:00.000Z', today: { ...day, from: '2027-01-02' },
    week: { ...day, usd: 450.15, cny: 9.6215, cnyPriced: 2, from: '2026-12-28' },
    month: { ...day, usd: 180.01, from: '2027-01-01' },
    alert: { thresholdUsd: 100, enabled: false, canEdit: true }
  };
  const writes = [];
  globalThis.__spendFixture = {
    Link: router.Link, read: async () => ({ success: true, data: response }),
    write: async body => {
      writes.push(body);
      response.alert = { ...response.alert, ...body };
      return { success: true, data: response.alert };
    },
  };
  const runner = await createServer({
    root: fileURLToPath(new URL('../', import.meta.url)),
    server: { middlewareMode: true, hmr: false, watch: null },
    ssr: { noExternal: ['react-router-dom'] },
    appType: 'custom', logLevel: 'silent', optimizeDeps: { noDiscovery: true, include: [] },
    plugins: [{
      name: 'spend-fixture', enforce: 'pre',
      resolveId(id) { if (id === 'react-router-dom') return '\0spend-router'; },
      load(id) {
        if (id === '\0spend-router') return 'export const Link = globalThis.__spendFixture.Link';
        if (id.endsWith('/src/lib/api.ts')) return 'export const getSpendOverview = () => globalThis.__spendFixture.read(); export const setDailySpendAlert = body => globalThis.__spendFixture.write(body);';
      },
    }],
  });
  let root;
  try {
    const { createRoot } = await import('react-dom/client');
    const { CalendarSpend, EntrySpend } = await runner.ssrLoadModule('/src/components/CalendarSpend.tsx');
    const mount = async (key, canReadLogs = true) => act(async () => root.render(
      React.createElement(router.MemoryRouter, null, React.createElement(CalendarSpend, { key, canReadLogs }))));
    const container = document.querySelector('#root');
    root = createRoot(container);
    const byText = text => Array.from(container.querySelectorAll('button')).find(el => el.textContent.includes(text));
    const click = async el => { assert.ok(el); await act(async () => el.click()); };
    const edit = async value => act(async () => {
      const input = container.querySelector('[inputmode="decimal"]');
      Object.getOwnPropertyDescriptor(dom.window.HTMLInputElement.prototype, 'value').set.call(input, value);
      input.dispatchEvent(new dom.window.Event('input', { bubbles: true }));
    });
    await act(async () => root.render(React.createElement(router.MemoryRouter, null, React.createElement(EntrySpend))));
    assert.match(container.textContent, /本周 .*450.15.*本月 .*180.01/);
    assert.equal(container.querySelector('a').getAttribute('href'), '/');
    await mount('a');
    assert.match(container.textContent, /本周消费.*\$450.15.*本月消费.*\$180.01/);
    assert.match(container.textContent, /2 条待计价.*4 条无用量/);
    assert.match(container.textContent, /人民币 ≈ ¥9.62/);
    assert.doesNotMatch(container.textContent, /459\.77/);
    const details = new URL(container.querySelector('a[aria-label^=本周]').href);
    assert.equal(details.searchParams.get('from'), '2026-12-27T16:00:00.000Z');
    assert.equal(details.searchParams.get('to'), response.asOf);
    await click(byText('设置每日提醒'));
    assert.equal(container.querySelector('[inputmode="decimal"]').value, '100');
    await edit('0.005');
    await click(byText('保存提醒'));
    assert.equal(writes.length, 0);
    assert.match(container.querySelector('[role=alert]').textContent, /两位/);
    await edit('90.25');
    await click(byText('保存提醒'));
    assert.deepEqual(writes[0], { thresholdUsd: 90.25, enabled: true });
    assert.match(container.textContent, /今日已超过提醒金额/);
    await click(byText('每日提醒'));
    await click(container.querySelector('[type=checkbox]'));
    await click(byText('关闭提醒'));
    assert.deepEqual(writes[1], { thresholdUsd: 90.25, enabled: false });
    response.alert.previewOnly = true;
    await mount('preview');
    assert.match(container.textContent, /预览环境仅预演提醒，不发送通知/);
    await click(byText('设置每日提醒'));
    await click(byText('保存提醒'));
    assert.match(container.textContent, /已保存本分支预演设置/);
    assert.doesNotMatch(container.textContent, /每日仅通知你一次/);
    response.alert.canEdit = false;
    response.today.usd = null;
    await mount('restricted', false);
    assert.equal(container.querySelector('a,button'), null);
    assert.match(container.textContent, /待核算/);
    response.today.cny = 155;
    response.today.cnyPriced = response.today.priced;
    await mount('yuan-only', false);
    assert.match(container.textContent, /今日消费.*¥155.00/);
    assert.doesNotMatch(container.textContent, /今日已超过提醒金额/);
    response.today.cny = null;
    response.today.cnyPriced = 0;
    response.today.requests = response.today.noUsage;
    response.today.priced = 0;
    response.today.unpriced = 0;
    await mount('no-usage', false);
    assert.match(container.textContent, /无可计费用量/);
    globalThis.__spendFixture.read = async () => ({ success: false });
    await mount('failed');
    assert.match(container.textContent, /消费暂时无法读取/);
    assert.doesNotMatch(container.textContent, /\$0/);
  } finally {
    if (root) await act(async () => root.unmount());
    await runner.close();
    dom.window.close();
    Object.assign(globalThis, saved);
    delete globalThis.__spendFixture;
    delete globalThis.IS_REACT_ACT_ENVIRONMENT;
  }
});
