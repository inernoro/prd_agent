// @vitest-environment jsdom
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ReaderBookmark, ReaderChecks, ReaderLibrary } from './ReaderChecks';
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

  it('访客没有收藏入口，也不请求私人问题', async () => {
    await act(async () => root.render(<ReaderLibrary><ReaderBookmark question={item.question}/></ReaderLibrary>));
    expect(el.childElementCount).toBe(0);
    expect(readerChecks.list).not.toHaveBeenCalled();
  });

  it('只保存作者选中的问题，切换资料后不沿用上一份清单', async () => {
    let finishList!: () => void;
    vi.mocked(readerChecks.list).mockResolvedValue(success({ items: [] })).mockImplementationOnce(() =>
      new Promise(resolve => { finishList = () => resolve(success({ items: [] })); }));
    vi.mocked(readerChecks.save).mockResolvedValue(success({ items: [item] }));
    const tree = (source: ReaderSource) => <ReaderLibrary source={source}><ReaderBookmark question={item.question}/></ReaderLibrary>;
    await act(async () => root.render(tree(doc)));
    await click('加入试问');
    await click('收藏这道题');
    expect(readerChecks.save).toHaveBeenCalledWith(doc, item.question);
    await act(async () => finishList()); // 更早发出的读取晚于收藏返回
    expect(el.textContent).toContain('已加入试问');
    await act(async () => root.render(tree({ kind: 'web', id: doc.id })));
    expect(el.textContent).not.toContain('已加入试问');
    expect(readerChecks.run).not.toHaveBeenCalled();
  });

  it.each(['doc', 'web'] as const)('%s 手动才计费，修改后失效，复测只重跑改稿', async kind => {
    const source = { kind, id: 'a' };
    const restore = vi.fn();
    const view = (replacement: string) => <ReaderChecks source={source} draft={{ ...patch, replacement }}
      canRestore={() => true} onRestore={restore}/>;
    vi.mocked(readerChecks.run).mockResolvedValueOnce(success(before))
      .mockResolvedValueOnce(success({ ...before, supported: false, quote: '' })).mockResolvedValueOnce(success(before));
    await act(async () => root.render(view(patch.replacement)));
    expect(el.textContent).toContain('预计调用 AI 2 次');
    expect(readerChecks.run).not.toHaveBeenCalled();
    await click('开始试问');
    expect(readerChecks.run).toHaveBeenNthCalledWith(1, source, item.id, expect.any(AbortSignal), 'v1', undefined);
    expect(readerChecks.run).toHaveBeenNthCalledWith(2, source, item.id, expect.any(AbortSignal), 'v1', patch);
    expect(el.textContent).toContain('失去依据');
    await click('补回依据');
    expect(restore).toHaveBeenCalledWith(before.quote);
    await act(async () => root.render(view('新的表述。核对两份记录。')));
    expect(el.textContent).toContain('待复测');
    await click('仅复测这题');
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
