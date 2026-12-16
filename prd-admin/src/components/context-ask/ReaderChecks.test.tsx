// @vitest-environment jsdom
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ReaderChecks, ReaderCheckTool, ReaderLibrary } from './ReaderChecks';
import { ContextAsk } from './ContextAsk';
import { readerChecks, type ReaderSource } from '@/services/real/readerChecks';
import { toUserReadableErrorMessage } from '@/lib/userReadableError';
import { needsReview, readerVerdict, restoreQuote } from './readerResults';

vi.mock('@/services/real/readerChecks', () => ({
  readerChecks: { list: vi.fn(), save: vi.fn(), remove: vi.fn(), run: vi.fn() },
}));

const doc: ReaderSource = { kind: 'doc', id: 'docA' };
const item = { id: 'q1', question: '怎样确认止损？' };
const before = { answer: '两边没有新增。', quote: '核对两份记录。', model: 'test', supported: true, version: 'v1' };
const patch = { version: 'v1', offset: 7, original: '核对两份记录。', replacement: '注意核对。' };
const success = <T,>(data: T) => ({ success: true as const, data, error: null });

describe('读者试问', () => {
  let el: HTMLDivElement;
  let root: ReturnType<typeof createRoot>;
  beforeEach(() => {
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
    vi.resetAllMocks();
    vi.mocked(readerChecks.list).mockResolvedValue(success({ items: [item] }));
    el = document.createElement('div');
    document.body.append(el);
    root = createRoot(el);
  });
  afterEach(() => { act(() => root.unmount()); el.remove(); vi.unstubAllGlobals(); });
  const click = async (str: string) => {
    const button = [...el.querySelectorAll('button')].find(b => b.textContent?.includes(str));
    expect(button).toBeTruthy();
    await act(async () => { button!.click(); });
  };

  const onPick = vi.fn();
  const view = (source?: ReaderSource, enabled = true) => <ReaderLibrary source={source} enabled={enabled}>
    <ReaderCheckTool />
    <ContextAsk title="复盘" messages={[
      { id: 'q', role: 'user', content: item.question }, { id: 'a', role: 'assistant', content: before.answer },
    ]} openingQuestions={[]} draft="还有其他条件吗？" placeholder="提问" onDraft={vi.fn()} onPick={onPick}
      isBusy={false} elapsedSeconds={0} phaseMessage="" refusal={null} onLogin={vi.fn()} onCancel={vi.fn()} onRetry={vi.fn()}/>
  </ReaderLibrary>;
  const byLabel = (label: string) => el.querySelector<HTMLButtonElement>('[aria-label="' + label + '"]');

  it.each([undefined, doc])('只读问答没有收藏或试问入口，照常发送与追问', async source => {
    await act(async () => root.render(view(source, false)));
    expect(byLabel('收藏问题')).toBeNull();
    expect(byLabel('收藏的问题')).toBeNull();
    expect(el.textContent).not.toContain('试问');
    await act(async () => { byLabel('发送')!.click(); byLabel('再问一次')!.click(); });
    expect(onPick.mock.calls).toEqual([['还有其他条件吗？'], [item.question]]);
    expect(readerChecks.list).not.toHaveBeenCalled();
    expect(readerChecks.run).not.toHaveBeenCalled();
  });

  it.each(['doc', 'web'] as const)('%s 一次点击直接收藏和取消，不弹框，不取清单，不影响输入', async kind => {
    const source = { kind, id: doc.id };
    vi.mocked(readerChecks.save).mockResolvedValue(success({ items: [item] }));
    vi.mocked(readerChecks.remove).mockResolvedValue(success({ items: [] }));
    await act(async () => root.render(view(source)));
    const input = el.querySelector('.context-ask-row textarea');
    expect(el.querySelector('.ask-answer-toolbar .reader-bookmark')).toBe(byLabel('收藏问题'));
    await act(async () => byLabel('收藏问题')!.click());
    expect(readerChecks.save).toHaveBeenCalledWith(source, item.question);
    expect(document.querySelector('.reader-dialog')).toBeNull();
    expect(el.querySelectorAll('textarea')).toHaveLength(1);
    expect(byLabel('取消收藏问题')?.getAttribute('aria-pressed')).toBe('true');
    expect(el.querySelector('.context-ask-input')?.textContent).not.toMatch(/收藏|试问/);
    expect(el.querySelector('.context-ask-row textarea')).toBe(input);
    await act(async () => byLabel('取消收藏问题')!.click());
    expect(readerChecks.remove).toHaveBeenCalledWith(source, item.id);
    expect(byLabel('收藏问题')).toBeTruthy();
    expect(readerChecks.list).not.toHaveBeenCalled();
    expect(readerChecks.run).not.toHaveBeenCalled();
  });

  it('收藏延迟或失败时照常发送，不影响问答或下一份资料', async () => {
    let reject!: () => void;
    vi.mocked(readerChecks.save).mockImplementationOnce(() =>
      new Promise((_, fail) => { reject = () => fail(new Error('unexpected transport exception')); }));
    await act(async () => root.render(view(doc)));
    await act(async () => byLabel('收藏问题')!.click());
    expect(byLabel('收藏问题')?.disabled).toBe(true);
    await act(async () => byLabel('发送')!.click());
    expect(onPick).toHaveBeenCalledWith('还有其他条件吗？');
    await act(async () => reject());
    expect(el.textContent).toContain('收藏更新失败');
    expect(el.textContent).not.toContain('transport exception');
    await act(async () => byLabel('再问一次')!.click());
    expect(onPick).toHaveBeenCalledTimes(2);
    await act(async () => root.render(view({ kind: 'web', id: doc.id })));
    expect(el.textContent).not.toContain('收藏更新失败');
    expect(readerChecks.run).not.toHaveBeenCalled();
  });

  it('仅打开收藏夹时取清单，先前的读取不能覆盖收藏；切换资料后不沿用', async () => {
    const proto = HTMLDialogElement.prototype;
    const original = { showModal: proto.showModal, close: proto.close };
    Object.assign(proto, { showModal: vi.fn(), close: vi.fn() });
    let finishList!: () => void;
    vi.mocked(readerChecks.list).mockImplementationOnce(() =>
      new Promise(resolve => { finishList = () => resolve(success({ items: [] })); }));
    vi.mocked(readerChecks.save).mockResolvedValue(success({ items: [item] }));
    try {
      await act(async () => root.render(view(doc)));
      expect(readerChecks.list).not.toHaveBeenCalled();
      await click('收藏夹');
      expect(readerChecks.list).toHaveBeenCalledTimes(1);
      await act(async () => document.querySelector<HTMLButtonElement>('[aria-label="关闭收藏夹"]')!.click());
      await act(async () => byLabel('收藏问题')!.click());
      await act(async () => finishList());
      expect(byLabel('取消收藏问题')).toBeTruthy();
      await act(async () => root.render(view({ kind: 'web', id: doc.id })));
      expect(byLabel('取消收藏问题')).toBeNull();
      expect(readerChecks.run).not.toHaveBeenCalled();
    } finally { Object.assign(proto, original); }
  });

  it.each(['doc', 'web'] as const)('%s 手动才计费，修改后失效，复测只重跑改稿', async kind => {
    const source = { kind, id: 'a' };
    const restore = vi.fn();
    const view = (replacement: string) => <ReaderChecks source={source} draft={{ ...patch, replacement }}
      canRestore={() => true} onRestore={restore}/>;
    vi.mocked(readerChecks.run).mockResolvedValueOnce(success(before))
      .mockResolvedValueOnce(success({ ...before, supported: false, quote: '' })).mockResolvedValueOnce(success(before));
    await act(async () => root.render(view(patch.replacement)));
    expect(el.textContent).toContain('开始试问 · AI 2 次');
    expect(el.querySelector('.reader-note')).toBeNull();
    expect(readerChecks.run).not.toHaveBeenCalled();
    await click('开始试问');
    expect(readerChecks.run).toHaveBeenNthCalledWith(1, source, item.id, expect.any(AbortSignal), 'v1', undefined);
    expect(readerChecks.run).toHaveBeenNthCalledWith(2, source, item.id, expect.any(AbortSignal), 'v1', patch);
    expect(el.textContent).toContain('失去依据');
    await click('补回依据');
    expect(restore).toHaveBeenCalledWith(before.quote);
    await act(async () => root.render(view('新的表述。核对两份记录。')));
    expect(el.textContent).toContain('待复测');
    expect(el.textContent).not.toContain('仅复测这题');
    await click('复测改稿 · AI 1 次');
    expect(readerChecks.run).toHaveBeenCalledTimes(3);
    expect(el.textContent).toContain('仍可回答');
  });

  it('网络异常中止试问并提示重试，不展示原始异常', async () => {
    vi.mocked(readerChecks.run).mockRejectedValueOnce(new Error('unexpected transport exception'));
    await act(async () => root.render(<ReaderChecks source={doc} draft={patch} />));
    await click('开始试问');
    expect(readerChecks.run).toHaveBeenCalledTimes(1);
    expect(el.textContent).toContain('稍后重试');
    expect(el.textContent).not.toContain('transport exception');
  });

  it('分别提示原文已更新与回答无法核验', () => {
    const reason = (code: string) => toUserReadableErrorMessage({ code }, { fallbackMessage: '操作未完成', recoveryMessage: '请重试' });
    expect(reason('READER_VERSION_CHANGED')).toContain('重新打开最新版本');
    expect(reason('READER_UNVERIFIED')).toContain('核实本次回答');
    expect(reason('READER_UNAVAILABLE')).toContain('稍后重试');
  });

  it('过期、缺证、结论变化与服务失败分开展示', () => {
    expect(readerVerdict({ before, after: { ...before, version: 'v2' } }, true)).toBe('版本已变化');
    expect(readerVerdict({ before, after: { ...before, quote: '新规定', answer: '已修改' } }, true)).toBe('结论待核对');
    expect(readerVerdict({ before: { ...before, supported: false }, after: before }, true)).toBe('新增依据');
    expect(needsReview(readerVerdict({ error: '服务失败' }, true))).toBe(true);
    expect(restoreQuote('首批名额。', '第二批。', '其他段落。')).toBeNull();
    expect(restoreQuote('首批名额。', '首批名额。', '首批名额。')).toBeNull();
    expect(restoreQuote('首批名额。', '说明。', '首批名额。')).toBe('说明。首批名额。');
  });
});
