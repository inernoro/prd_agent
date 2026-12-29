// @vitest-environment jsdom
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { describe, expect, it, vi } from 'vitest';
import { apiRequest } from '@/services/real/apiClient';
vi.mock('@/services/real/apiClient', () => ({ apiRequest: vi.fn() }));
import { useAskStream } from './useAskStream';
import AskThread from './AskThread';

vi.mock('@/stores/authStore', () => ({ useAuthStore: { getState: () => ({ token: null }) } }));
vi.mock('@/services/api', () => ({ api: { webPages: { askRating: (id: string) => `/rating/${id}`, askStream: () => '/ask', askStreamByShare: () => '/ask' } } }));
vi.mock('@/services/real/webPages', () => ({ buildApiUrl: (path: string) => path }));

describe('故障后可继续提问', () => {
  it.each(['site', 'share'] as const)('错误事件、半截断流和网络错误均停止等待，并可继续完成：%s', async (mode) => {
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
    let clock = 1_800_000_000_000;
    const now = vi.spyOn(Date, 'now').mockImplementation(() => ++clock);
    const response = (frames: string) => new Response(frames, { headers: { 'Content-Type': 'text/event-stream' } });
    const fetcher = vi.fn()
      .mockResolvedValueOnce(response('event: error\ndata: {"code":"MODEL_POOL_ALL_UNAVAILABLE","message":"模型暂时不可用，请稍后再试。"}\n\n'))
      .mockResolvedValueOnce(response('event: typing\ndata: {"text":"已经收到的半截答案"}\n\n'))
      .mockRejectedValueOnce(new Error('网络连接失败，请稍后重试。'))
      .mockResolvedValueOnce(response('event: done\ndata: {"text":"恢复后的完整答案"}\n\n'));
    vi.stubGlobal('fetch', fetcher);
    let hook: ReturnType<typeof useAskStream>;
    function Harness() {
      hook = useAskStream(mode === 'site' ? { mode, siteId: 'site' } : { mode, token: 'share' });
      return <AskThread messages={hook.messages} title="测试页面" openingQuestions={[]}
        onPick={(question) => { void hook.ask(question); }} refusal={null} onLogin={() => {}}
        onRetry={() => { void hook.ask('继续提问'); }} isBusy={hook.isBusy}
        phaseMessage={hook.phaseMessage} elapsedSeconds={hook.elapsedSeconds} onCancel={hook.cancel} />;
    }
    const container = document.createElement('div');
    const root = createRoot(container);
    try {
      act(() => root.render(<Harness />));
      for (const [question, expected] of [
        ['第一次提问', '模型暂时不可用，请稍后再试。'],
        ['断流提问', '回答被中断，内容可能不完整，可以再问一次。'],
        ['网络错误提问', '网络连接失败，请稍后重试。'],
      ]) {
        await act(async () => { await hook.ask(question); });
        expect(hook!.status).toBe('error');
        expect(hook!.isBusy).toBe(false);
        expect(hook!.messages.at(-1)?.streaming).toBe(false);
        expect(hook!.messages.at(-1)?.error).toBe(expected);
        expect(container.textContent).toContain(expected);
        expect(container.querySelector('[role="status"]')).toBeNull();
        expect(container.querySelector('.ask-answer-footer')).toBeNull();
      }
      expect(container.textContent).toContain('已经收到的半截答案');
      await act(async () => { await hook.ask('再次提问'); });
      expect(hook!.status).toBe('done');
      expect(hook!.isBusy).toBe(false);
      expect(hook!.messages.at(-1)?.error).toBeUndefined();
      expect(container.textContent).toContain('恢复后的完整答案');
      expect(container.querySelector('.ask-answer-footer')?.textContent).toContain('回答完成');
      expect(fetcher).toHaveBeenCalledTimes(4);
      expect(hook!.messages.filter(message => message.role === 'assistant')).toHaveLength(4);
    } finally {
      act(() => root.unmount()); now.mockRestore(); vi.unstubAllGlobals();
    }
  });
});

describe('问答完成事件', () => {
  it.each([true, false])('服务端最终脚注替换临时内容，兼容旧事件：%s', async (hasFinalText) => {
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
    const finalText = '结论[^1]。\n\n[^1]: 原文内容。';
    const frames = [
      'event: typing\ndata: {"text":"临时结论[引用:1]"}\n\n',
      `event: done\ndata: ${JSON.stringify(hasFinalText ? { text: finalText } : {})}\n\n`,
    ];
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(new Response(frames.join(''), {
      headers: { 'Content-Type': 'text/event-stream' },
    })));
    let hook: ReturnType<typeof useAskStream>;
    function Harness() {
      hook = useAskStream({ mode: 'site', siteId: 'site' });
      return <div>{hook.messages.at(-1)?.content}</div>;
    }
    const container = document.createElement('div');
    const root = createRoot(container);
    try {
      act(() => root.render(<Harness />));
      await act(async () => { await hook.ask('问题'); });
      expect(container.textContent).toBe(hasFinalText ? finalText : '临时结论[引用:1]');
      expect(hook!.status).toBe('done');
      expect(hook!.messages.at(-1)?.streaming).toBe(false);
    } finally {
      act(() => root.unmount());
      vi.unstubAllGlobals();
    }
  });
});

it('成功 done 的回执用于真实评分，失败不修改分值；回执不会混入下一轮历史', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  const fetcher = vi.fn().mockImplementation(async () => new Response('event: done\ndata: {"text":"答案", "messageId":"db-id", "ratingToken":"private-receipt"}\n\n'));
  vi.stubGlobal('fetch', fetcher);
  let hook: ReturnType<typeof useAskStream>;
  function Harness() { hook = useAskStream({ mode: 'site', siteId: 'site' }); return null; }
  const root = createRoot(document.createElement('div'));
  try {
    act(() => root.render(<Harness />));
    await act(async () => { await hook.ask('问题'); });
    const id = hook!.messages.at(-1)!.id;
    vi.mocked(apiRequest).mockResolvedValueOnce({ success: false, data: null, error: { code: 'FAIL', message: '未保存' } });
    await act(async () => { await expect(hook.rate(id, 4)).rejects.toThrow('未保存'); });
    expect(hook!.messages.at(-1)?.rating).toBeUndefined();
    vi.mocked(apiRequest).mockResolvedValueOnce({ success: true, data: { rating: 4 }, error: null });
    await act(async () => { await hook.rate(id, 4); });
    expect(apiRequest).toHaveBeenCalledWith('/rating/db-id', expect.objectContaining({ method: 'PUT', auth: false, body: { rating: 4, token: 'private-receipt' } }));
    expect(hook!.messages.at(-1)?.rating).toBe(4);
    await act(async () => { await hook.ask('续问'); });
    expect(fetcher.mock.calls.at(-1)?.[1].body).not.toContain('private-receipt');
  } finally { act(() => root.unmount()); vi.unstubAllGlobals(); }
});

it.each(['site', 'share'] as const)('大量原文引用下连续追问保持正文、重新引用且请求不超过 64 KiB：%s', async (mode) => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  const finalText = '当前答案[^1]。' + Array.from({ length: 30 }, (_, i) => `\n\n[^${i + 1}]: ${'原'.repeat(800)}`).join('');
  const fetcher = vi.fn().mockImplementation(async () => new Response(`event: done\ndata: ${JSON.stringify({ text: finalText })}\n\n`));
  vi.stubGlobal('fetch', fetcher);
  let hook: ReturnType<typeof useAskStream>;
  function Harness() { hook = useAskStream(mode === 'site' ? { mode, siteId: 'site' } : { mode, token: 'share' }); return null; }
  const root = createRoot(document.createElement('div'));
  try {
    act(() => root.render(<Harness />));
    for (let i = 0; i < 12; i++) await act(async () => { await hook.ask('继续解释'.repeat(100)); });
    for (const [, options] of fetcher.mock.calls) {
      expect(new TextEncoder().encode(options.body).byteLength).toBeLessThan(64 * 1024);
      const { history } = JSON.parse(options.body);
      expect(history.length).toBeLessThanOrEqual(8);
      expect(history.reduce((sum: number, item: { content: string }) => sum + item.content.length, 0)).toBeLessThanOrEqual(6000);
      for (const item of history.filter((h: { role: string }) => h.role === 'assistant')) expect(item.content).toBe('当前答案。');
    }
    expect(hook!.messages.filter(message => message.role === 'assistant')).toHaveLength(12);
    expect(hook!.messages.at(-1)?.content).toBe(finalText);
  } finally { act(() => root.unmount()); vi.unstubAllGlobals(); }
});

it('点击重试复用问题气泡与会话，思考增量独立于回答和续问历史', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  const stream = (frames: string) => new Response(frames, { headers: { 'Content-Type': 'text/event-stream' } });
  const fetcher = vi.fn()
    .mockResolvedValueOnce(stream('event: session\ndata: {"sessionId":"same-session"}\n\nevent: error\ndata: {"message":"回答失败，请重试。"}\n\n'))
    .mockResolvedValueOnce(stream('event: thinking\ndata: {"text":"核对"}\n\nevent: thinking\ndata: {"text":"原文条件"}\n\nevent: done\ndata: {"text":"基于原文的答案","followUps":["原文的答案怎么验证？","如何清洗电脑？"]}\n\n'))
    .mockResolvedValueOnce(stream('event: done\ndata: {"text":"下一轮答案"}\n\n'));
  vi.stubGlobal('fetch', fetcher);
  let hook: ReturnType<typeof useAskStream>;
  function Harness() {
    hook = useAskStream({ mode: 'site', siteId: 'site' });
    return <AskThread messages={hook.messages} title="测试页面" openingQuestions={[]}
      onPick={hook.ask} refusal={null} onLogin={() => {}} onRetry={hook.retry} isBusy={hook.isBusy}
      phaseMessage={hook.phaseMessage} elapsedSeconds={hook.elapsedSeconds} onCancel={hook.cancel} />;
  }
  const container = document.createElement('div');
  const root = createRoot(container);
  try {
    act(() => root.render(<Harness />));
    await act(async () => { await hook.ask('怎么查？'); });
    const retry = container.querySelector<HTMLButtonElement>('.ask-response-error button');
    expect(retry?.textContent).toBe('重试回答');
    await act(async () => { retry?.click(); retry?.click(); });
    expect(fetcher).toHaveBeenCalledTimes(2);
    expect(JSON.parse(fetcher.mock.calls[1][1].body)).toEqual({ question: '怎么查？', sessionId: 'same-session', history: [], includeFollowUps: true });
    expect(hook!.messages).toHaveLength(2);
    expect(hook!.messages.at(-1)?.content).toBe('基于原文的答案');
    expect(container.querySelector('[aria-label="模型思考内容"]')?.textContent).toBe('核对原文条件');
    expect(container.querySelector('.ask-response-error')).toBeNull();
    await act(async () => { await hook.ask('继续'); });
    expect(JSON.parse(fetcher.mock.calls[2][1].body).seenFollowUps).toEqual(['原文的答案怎么验证？']);
    expect(JSON.parse(fetcher.mock.calls[2][1].body).history).toEqual([
      { role: 'user', content: '怎么查？' }, { role: 'assistant', content: '基于原文的答案' },
    ]);
  } finally {
    act(() => root.unmount());
    vi.unstubAllGlobals();
  }
});

it('技能跟随重试，切换站点清空会话及上一站点的追问', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  const fetcher = vi.fn()
    .mockResolvedValueOnce(new Response('event: error\ndata: {"message":"重试"}\n\n'))
    .mockResolvedValueOnce(new Response('event: done\ndata: {"text":"开放 37 人","followUps":["37 人如何报名？"]}\n\n'));
  vi.stubGlobal('fetch', fetcher);
  const root = createRoot(document.createElement('div'));
  let hook: ReturnType<typeof useAskStream>;
  function Harness({ id }: { id: string }) {
    hook = useAskStream({ mode: 'site', siteId: id });
    return null;
  }
  try {
    await act(async () => root.render(<Harness id="a"/>));
    await act(async () => { await hook.ask('名额多少？', undefined, { kind: 'market', id: 's', label: '测试' }); });
    await act(async () => { await hook.retry(); });
    expect(JSON.parse(fetcher.mock.calls[1][1].body)).toMatchObject({ history: [], readingSkill: { id: 's', kind: 'market' } });
    expect(hook!.messages.at(-1)?.followUps).toEqual(['37 人如何报名？']);
    await act(async () => root.render(<Harness id="b"/>));
    expect(hook!.messages).toEqual([]);
  } finally { act(() => root.unmount()); vi.unstubAllGlobals(); }
});

it('只有技能时发真实空问题，重试携带原技能，下一轮保留问答且不重复附加技能', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  const skill = { kind: 'market' as const, id: 'm', label: 'monthly-report' };
  const frames = (event: string, data: object) => new Response(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`,
    { headers: { 'Content-Type': 'text/event-stream' } });
  const fetcher = vi.fn()
    .mockResolvedValueOnce(frames('error', { message: '暂时不可用' }))
    .mockResolvedValueOnce(frames('done', { text: '本月完成 12 项' }))
    .mockResolvedValueOnce(frames('done', { text: '余下两项' }));
  vi.stubGlobal('fetch', fetcher);
  let hook: ReturnType<typeof useAskStream>;
  function Harness() { hook = useAskStream({ mode: 'site', siteId: 'site' }); return null; }
  const root = createRoot(document.createElement('div'));
  try {
    act(() => root.render(<Harness />));
    await act(async () => { await hook.ask('  '); });
    expect(fetcher).not.toHaveBeenCalled();
    await act(async () => { await hook.ask('', undefined, skill); });
    await act(async () => { await hook.retry(); });
    await act(async () => { await hook.ask('剩余多少？'); });
    const bodies = fetcher.mock.calls.map(([, init]) => JSON.parse(init.body));
    expect(bodies).toHaveLength(3);
    for (const body of bodies.slice(0, 2)) {
      expect(body.question).toBe('');
      expect(body.readingSkill).toEqual({ kind: 'market', id: 'm' });
      expect(body.history).toEqual([]);
    }
    expect(bodies[2].history).toEqual([{ role: 'user', content: '@monthly-report' }, { role: 'assistant', content: '本月完成 12 项' }]);
    expect(bodies[2].readingSkill).toBeUndefined();
  } finally { act(() => root.unmount()); vi.unstubAllGlobals(); }
});

it('主动停止时清掉完整和半截引用，不接受晚到的完成事件，重发沿用原技能', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  const skill = { kind: 'market' as const, id: 'm', label: 'monthly-report' };
  const chunk = (event: string, text: string) => new TextEncoder().encode(
    `event: ${event}\ndata: ${JSON.stringify({ text })}\n\n`,
  );
  let feed: ReadableStreamDefaultController<Uint8Array>;
  const stream = new ReadableStream<Uint8Array>({ start(c) { feed = c; } });
  const fetcher = vi.fn()
    .mockResolvedValueOnce(new Response(stream, { headers: { 'Content-Type': 'text/event-stream' } }))
    .mockResolvedValueOnce(new Response(chunk('done', '完整月报'), { headers: { 'Content-Type': 'text/event-stream' } }));
  vi.stubGlobal('fetch', fetcher);
  let hook: ReturnType<typeof useAskStream>;
  function Harness() { hook = useAskStream({ mode: 'site', siteId: 'site' }); return null; }
  const root = createRoot(document.createElement('div'));
  try {
    act(() => root.render(<Harness />));
    let pending: Promise<void>;
    await act(async () => { pending = hook.ask('', undefined, skill); });
    await act(async () => { feed.enqueue(chunk('typing', '已交付 24 项[引用:4][引用:5][引')); });
    expect(hook!.messages.at(-1)?.streaming).toBe(true);
    act(() => hook.cancel());
    expect(fetcher.mock.calls[0][1].signal.aborted).toBe(true);
    await act(async () => {
      feed.enqueue(chunk('done', '不应展示的旧结果'));
      feed.close();
      await pending;
    });
    expect(hook!.status).toBe('idle');
    expect(hook!.messages.at(-1)).toMatchObject({ stopped: true, streaming: false, content: '已交付 24 项' });
    expect(hook!.messages.at(-1)?.error).toBeUndefined();
    await act(async () => { await hook.retry(); });
    expect(fetcher).toHaveBeenCalledTimes(2);
    expect(JSON.parse(fetcher.mock.calls[1][1].body)).toMatchObject({
      question: '', readingSkill: { kind: 'market', id: 'm' }, history: [],
    });
    expect(hook!.messages).toHaveLength(2);
    expect(hook!.messages.at(-1)?.content).toBe('完整月报');
    expect(hook!.messages.at(-1)?.stopped).toBeUndefined();
  } finally { act(() => root.unmount()); vi.unstubAllGlobals(); }
});
