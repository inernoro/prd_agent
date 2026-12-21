// @vitest-environment jsdom
import { previewGutter } from './AskViewport';
import { act, useState } from 'react';
import { createRoot } from 'react-dom/client';
import { expect, it, vi } from 'vitest';
import { ContextAsk, agentSkillOptions } from './ContextAsk';
import { MicroReplace } from './MicroReplace';
import { publishTextChange } from './SiteMicroReplace';
import { streamDirectChat } from '@/services/real/aiToolbox';
import { listMarketplaceSkillsReal } from '@/services/real/marketplaceSkills';

vi.mock('@/services/real/aiToolbox', () => ({ streamDirectChat: vi.fn(), listToolboxItems: vi.fn() }));
const web = vi.hoisted(() => ({
  prepareSiteTextChange: vi.fn(), getRevisionPrivateSources: vi.fn(),
  publishHostedSiteRevision: vi.fn(), rejectHostedSiteRevision: vi.fn(),
}));
vi.mock('@/services/real/webPages', () => web);
vi.mock('@/services/real/marketplaceSkills', () => ({ listMarketplaceSkillsReal: vi.fn(async ({ scope }) => ({
  success: true, data: { items: scope === 'all' ? [
    { id: 'public', title: '市场审查', kind: 'skill', hasSkillMd: true },
    { id: 'bundle', title: '整包安装', kind: 'bundle', hasSkillMd: true },
  ] : [] },
})) }));

it('替换和撤回都核对同一份草稿，资料变更后重新确认，取消时不发布', async () => {
  const confirm = vi.spyOn(window, 'confirm').mockReturnValueOnce(true).mockReturnValueOnce(true).mockReturnValueOnce(false);
  web.prepareSiteTextChange.mockResolvedValueOnce({ success: true, data: { draftRevisionId: 'edit' } })
    .mockResolvedValueOnce({ success: true, data: { draftRevisionId: 'undo' } });
  const report = (fingerprint: string) => ({ success: true, data: {
    requiresConfirmation: true, fingerprint, items: [{ title: '内部资料', scopeLabel: '私有' }],
  } });
  web.getRevisionPrivateSources.mockResolvedValueOnce(report('first')).mockResolvedValue(report('latest'));
  web.publishHostedSiteRevision.mockResolvedValueOnce({
    success: false, error: { code: 'HOSTED_SITE_PRIVATE_SOURCE_CONFIRMATION_STALE' },
  }).mockResolvedValueOnce({ success: true, data: { changed: true } });
  web.rejectHostedSiteRevision.mockResolvedValue({ success: true });
  try {
    await expect(publishTextChange('page', { contentVersion: 'a', offset: 3, original: '37', replacement: '55' }))
      .resolves.toEqual({ changed: true });
    expect(web.publishHostedSiteRevision.mock.calls).toEqual([['page', 'edit', 'first'], ['page', 'edit', 'latest']]);
    await expect(publishTextChange('page', { contentVersion: 'b', undoRevisionId: 'edit' })).rejects.toThrow('已取消发布');
    expect(web.getRevisionPrivateSources).toHaveBeenLastCalledWith('page', 'undo');
    expect(web.rejectHostedSiteRevision).toHaveBeenCalledWith('page', 'undo');
    expect(web.publishHostedSiteRevision).toHaveBeenCalledTimes(2);
    expect(confirm).toHaveBeenCalledTimes(3);
  } finally { confirm.mockRestore(); }
});

function editor() {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  vi.mocked(streamDirectChat).mockClear();
  const el = document.createElement('div');
  document.body.append(el);
  const root = createRoot(el);
  const input = () => el.querySelector<HTMLTextAreaElement>('textarea')!;
  const button = (label: string) => Array.from(el.querySelectorAll('button'))
    .find(b => b.getAttribute('aria-label') === label || b.textContent === label)!;
  const type = (text: string) => act(() => {
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!.call(input(), text);
    input().dispatchEvent(new Event('input', { bubbles: true }));
  });
  const enter = () => act(() => { input().dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true })); });
  const dispose = () => { act(() => root.unmount()); el.remove(); vi.unstubAllGlobals(); };
  return { root, el, input, type, enter, button, dispose };
}

it.each(['55', '55个名额'])('原句内核对模型返回的 %s，确认后只改选区并回到追问', async (draft) => {
  const { root, el, input, type, enter, button, dispose } = editor();
  const item = { offset: 20, text: '第二批 37 个名额' };
  const undo = vi.fn(), apply = vi.fn().mockResolvedValue({ version: 'v2', undo }), ask = vi.fn();
  const load = vi.fn(async () => ({ fragments: [item], initial: { offset: 24, text: '37' }, apply }));
  try {
    await act(async () => root.render(<ContextAsk title="示例" draft="还有多少？" onDraft={vi.fn()}
      edit={{ sourceKey: 'one', startOpen: true, canGenerate: true, load }}
      messages={[]} placeholder="提问" isBusy={false} onPick={ask}
      openingQuestions={[]} refusal={null} onLogin={vi.fn()} onRetry={vi.fn()} onCancel={vi.fn()}
      phaseMessage="" elapsedSeconds={0} />));
    expect(el.querySelectorAll('textarea')).toHaveLength(1);
    expect(document.querySelector('dialog[aria-label="微替换"]')).toBeNull();
    expect(el.querySelector('mark')?.textContent).toBe('37');
    expect(input().value).toBe('37');
    act(() => button('用 AI 改写').click());
    type('改成 55'); enter();
    expect(el.querySelector('[role=status]')?.textContent).toContain('预计');
    const stream = vi.mocked(streamDirectChat).mock.calls[0][0];
    await act(async () => stream.onThinking?.('正在核对名额'));
    expect(el.querySelector('[aria-label="模型思考内容"]')?.textContent).toContain('核对名额');
    expect(el.querySelector('.micro-location')?.textContent).not.toContain('正在核对');
    await act(async () => { stream.onText(draft); stream.onDone?.(); });
    expect(input().value).toBe('');
    expect(button('发送修改要求').closest('.context-ask-row')).toBeTruthy();
    expect(button('替换原文').closest('.context-ask-row')).toBeNull();
    type('改成 66');
    expect(button('替换原文')).toBeUndefined();
    type('');
    expect(button('发送修改要求').disabled).toBe(true);
    expect(el.querySelector('.micro-location del')?.textContent).toBe('37');
    expect(el.querySelector('.micro-location ins')?.textContent).toBe('55');
    expect(el.querySelector('.micro-location')?.textContent).toBe('第二批 37 → 55 个名额');
    enter(); expect(apply).not.toHaveBeenCalled(); expect(ask).not.toHaveBeenCalled();
    await act(async () => button('替换原文').click());
    expect(apply).toHaveBeenCalledWith(item, 4, 6, '55');
    expect(input().value).toBe('还有多少？');
    expect(el.querySelector('.micro-summary')?.textContent).toContain('第二批 37 → 55 个名额');
    await act(async () => button('一键撤回').click());
    expect(undo).toHaveBeenCalledOnce();
    expect(el.querySelector('.micro-summary')?.textContent).toContain('已撤回 · 第二批 55 → 37 个名额');
    enter(); expect(ask).toHaveBeenCalledWith('还有多少？');
  } finally { dispose(); }
});

it('替换提示自动收起后仍可直接撤回，冲突保留重试入口和原提问草稿', async () => {
  const { root, el, input, type, button, dispose } = editor();
  const item = { offset: 0, text: '37' };
  const undo = vi.fn().mockRejectedValueOnce(new Error('保存超时')).mockResolvedValueOnce('v3');
  const apply = vi.fn().mockResolvedValue({ version: 'v2', undo });
  vi.useFakeTimers();
  try {
    await act(async () => root.render(<ContextAsk title="示例" draft="怎么去？" onDraft={vi.fn()}
      edit={{ sourceKey: 'one', startOpen: true, canGenerate: false,
        load: async () => ({ fragments: [item], initial: item, apply }) }}
      messages={[]} placeholder="提问" isBusy={false} onPick={vi.fn()}
      openingQuestions={[]} refusal={null} onLogin={vi.fn()} onRetry={vi.fn()} onCancel={vi.fn()}
      phaseMessage="" elapsedSeconds={0} />));
    type('55');
    await act(async () => button('替换原文').click());
    const trigger = button('一键撤回');
    expect(trigger.closest('.context-ask-tools')).toBeTruthy();
    act(() => vi.advanceTimersByTime(9000));
    expect(el.querySelector('.micro-result')).toBeNull();
    expect(button('一键撤回')).toBe(trigger);
    await act(async () => trigger.click());
    expect(el.querySelector('[role=alert]')).toBeTruthy();
    await act(async () => button('一键撤回').click());
    expect(undo.mock.calls).toEqual([['v2'], ['v2']]);
    expect(button('一键撤回')).toBeUndefined();
    expect(input().value).toBe('怎么去？');
  } finally { vi.useRealTimers(); dispose(); }
});

it('显式开启前只会提问，退出后不把迟到的改写写到正文或下一次编辑', async () => {
  const { root, input, type, enter, button, dispose } = editor();
  const item = { offset: 0, text: '首批名额' };
  const apply = vi.fn(), ask = vi.fn(), cancel = vi.fn();
  const load = vi.fn(async () => ({ fragments: [item], apply }));
  vi.mocked(streamDirectChat).mockReturnValueOnce(cancel);
  try {
    await act(async () => root.render(<ContextAsk title="示例" draft="改成55" onDraft={vi.fn()}
      edit={{ sourceKey: 'one', canGenerate: true, load }}
      messages={[]} placeholder="提问" isBusy={false} onPick={ask}
      openingQuestions={[]} refusal={null} onLogin={vi.fn()} onRetry={vi.fn()} onCancel={vi.fn()}
      phaseMessage="" elapsedSeconds={0} />));
    enter(); expect(ask).toHaveBeenCalledWith('改成55'); expect(load).not.toHaveBeenCalled();
    await act(async () => button('微替换').click());
    act(() => button('1首批名额').click()); type('简化'); enter();
    const stream = vi.mocked(streamDirectChat).mock.calls[0][0];
    act(() => button('退出微替换').click());
    expect(cancel).toHaveBeenCalledOnce();
    await act(async () => { stream.onText('过期'); stream.onDone?.(); });
    expect(input().value).toBe('改成55');
    expect(button('替换原文')).toBeUndefined();
    expect(apply).not.toHaveBeenCalled();
  } finally { dispose(); }
});

it('点选网页时收起段落列表，遇到重复选区再由编辑者确认位置', async () => {
  const { root, el, input, button, dispose } = editor();
  const fragments = [{ offset: 0, text: '第一批 37' }, { offset: 10, text: '第二批 37' }];
  const apply = vi.fn(), release = vi.fn();
  let pick!: (value: string) => void;
  try {
    await act(async () => root.render(<MicroReplace sourceKey="pick" startOpen web canGenerate
      pickOnPage={cb => { pick = cb; return release; }}
      load={async () => ({ fragments, apply })}/>));
    expect(el.querySelector('.micro-list')).toBeNull();
    expect(button('搜索原文')).toBeTruthy();
    act(() => pick('37'));
    expect(release).toHaveBeenCalledTimes(1);
    expect(el.querySelectorAll('.micro-list button')).toHaveLength(2);
    expect(input()).toBeNull();
    act(() => button('2第二批 37').click());
    expect(el.querySelector('.micro-location')?.textContent).toBe('第二批 37');
    expect(el.querySelectorAll('textarea')).toHaveLength(1);
    expect(apply).not.toHaveBeenCalled();
  } finally { dispose(); }
});

it.each(['退出微替换', '重选文字', '离开网页'])('网页预览保留点选标记，%s 时释放一次', async action => {
  const { root, el, type, button, dispose } = editor();
  const release = vi.fn();
  let pick!: (value: string) => void;
  try {
    await act(async () => root.render(<MicroReplace sourceKey="mark" startOpen web canGenerate={false}
      pickOnPage={cb => { pick = cb; return release; }}
      load={async () => ({ fragments: [{ offset: 0, text: '第二批 37' }], apply: vi.fn() })}/>));
    act(() => pick('第二批 37'));
    if (action !== '重选文字') type('第二批 42');
    expect(el.querySelector('.micro-location')).toBeTruthy();
    expect(release).not.toHaveBeenCalled();
    if (action !== '离开网页') {
      act(() => button(action).click());
      expect(release).toHaveBeenCalledTimes(1);
    }
  } finally { dispose(); }
  expect(release).toHaveBeenCalledTimes(1);
});

it('无模型权限可以直接改字，保存失败时保留原句和改稿', async () => {
  const { root, el, type, input, enter, button, dispose } = editor();
  const item = { offset: 0, text: '37' };
  const apply = vi.fn().mockRejectedValue(new Error('原选区已经变化，请重新选择。'));
  try {
    await act(async () => root.render(<MicroReplace sourceKey="manual" startOpen canGenerate={false}
      load={async () => ({ fragments: [item], initial: item, apply })}/>));
    type('55'); enter(); expect(apply).not.toHaveBeenCalled();
    expect(streamDirectChat).not.toHaveBeenCalled();
    await act(async () => button('替换原文').click());
    expect(el.querySelector('[role=alert]')).toBeTruthy();
    expect(input().value).toBe('55');
    expect(el.querySelector('del')?.textContent).toBe('37');
    expect(button('一键撤回')).toBeUndefined();
  } finally { dispose(); }
});

it('同一内置技能重复入库时只显示一个，名称相同的自建技能可单独选择', async () => {
  const seed = { id: 'first', key: 'review', label: '评审员', description: '逐项评分', visibility: 'system' as const };
  const local = agentSkillOptions([
    seed, { ...seed, id: 'duplicate' }, { ...seed, id: 'mine', visibility: 'personal' },
    { ...seed, id: 'another', key: 'other', label: '检查清单' },
  ]);
  expect(local.map(item => item.id)).toEqual(['first', 'mine', 'another']);
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  const container = document.createElement('div');
  const root = createRoot(container);
  const select = vi.fn();
  try {
    await act(async () => root.render(<ContextAsk draft="" onDraft={vi.fn()} onSkill={select}
      localSkills={local} allowMarket={false} skill={{ kind: 'toolbox', id: 'mine', label: '其他工具' }}
      messages={[]} title="文档" welcome="提问" placeholder="提问" isBusy={false} onPick={vi.fn()}
      openingQuestions={[]} refusal={null} onLogin={vi.fn()} onRetry={vi.fn()} onCancel={vi.fn()}
      phaseMessage="" elapsedSeconds={0} />));
    await act(async () => container.querySelector<HTMLButtonElement>('[aria-label="选择问答技能"]')!.click());
    const choices = [...container.querySelectorAll<HTMLButtonElement>('.context-skill-results button')];
    expect(choices).toHaveLength(3);
    expect(choices[0].textContent).toContain('内置');
    expect(choices[1].textContent).toContain('自建');
    expect(choices[1].querySelector('svg')).toBeNull();
    expect(choices[2].textContent).not.toContain('内置');
    await act(async () => choices[1].click());
    expect(select).toHaveBeenCalledWith({ kind: 'quick', id: 'mine', label: '评审员' });
  } finally { act(() => root.unmount()); vi.unstubAllGlobals(); }
});

it.each(['@', '/'])('%s 可以在已有问题中选用个人技能或临时使用市场技能，均不自动发送', async (trigger) => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  const container = document.createElement('div');
  const root = createRoot(container);
  const select = vi.fn(), submit = vi.fn(), draft = vi.fn();
  const input = () => container.querySelector('textarea')!;
  const type = async (value: string) => {
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!.call(input(), value);
      input().dispatchEvent(new Event('input', { bubbles: true }));
    });
  };
  const button = (text: string) => Array.from(container.querySelectorAll('button')).find(b => b.textContent?.includes(text))!;
  try {
    await act(async () => root.render(<ContextAsk draft="" onDraft={draft} onSkill={select}
      localSkills={[{ id: 'personal', label: '我的审查', kind: 'quick' }]}
      messages={[]} title="文档" welcome="提问" placeholder="提问" isBusy={false} onPick={submit}
      openingQuestions={[]} refusal={null} onLogin={vi.fn()} onRetry={vi.fn()} onCancel={vi.fn()}
      phaseMessage="" elapsedSeconds={0} />));
    await type((trigger === '/' ? '请审查 ' : '请审查') + trigger);
    await act(async () => button('我的审查').click());
    expect(select).toHaveBeenCalledWith({ id: 'personal', label: '我的审查', kind: 'quick' });
    await type(trigger);
    await act(async () => button('海鲜市场').click());
    await act(async () => { await new Promise(resolve => setTimeout(resolve, 20)); });
    expect(button('整包安装')).toBeUndefined();
    expect(listMarketplaceSkillsReal).toHaveBeenCalledWith({ scope: 'all', keyword: '' });
    await act(async () => button('市场审查').click());
    expect(select).toHaveBeenLastCalledWith({ id: 'public', label: '市场审查', kind: 'market' });
    expect(submit).not.toHaveBeenCalled();
  } finally { act(() => root.unmount()); vi.unstubAllGlobals(); }
});

it('失败后可就地手改，切回保留指令，切换或按回车均不发布', async () => {
  const { root, el, input, type, enter, button, dispose } = editor();
  const item = { offset: 0, text: '第二批开放 37 个名额。' };
  const undo = vi.fn(), apply = vi.fn().mockResolvedValue({ version: 'v2', undo }), reveal = vi.fn();
  try {
    await act(async () => root.render(<MicroReplace sourceKey="web" startOpen canGenerate web reveal={reveal}
      load={async () => ({ fragments: [item], initial: item, apply })}/>));
    type('第二批增加到 55 个'); enter();
    await act(async () => vi.mocked(streamDirectChat).mock.calls[0][0].onError?.('服务暂不可用'));
    expect(button('直接改字').closest('[role=alert]')).toBeTruthy();
    act(() => button('直接改字').click());
    expect(input().value).toBe(item.text);
    expect(button('发送修改要求')).toBeUndefined();
    const manual = item.text.replace('37', '58');
    type(manual); enter();
    expect(button('替换并发布').closest('.micro-preview')).toBeTruthy();
    act(() => button('用 AI 改写').click());
    expect(input().value).toBe('第二批增加到 55 个');
    expect(button('替换并发布')).toBeUndefined();
    act(() => button('直接改字').click());
    expect(input().value).toBe(manual);
    expect(apply).not.toHaveBeenCalled();
    await act(async () => button('替换并发布').click());
    expect(apply).toHaveBeenCalledOnce();
    act(() => el.querySelector<HTMLButtonElement>('.micro-summary')!.click());
    expect(reveal).toHaveBeenCalledWith(manual);
    expect(el.querySelector('.micro-detail mark')?.textContent).toBe('58');
    await act(async () => button('一键撤回').click());
    expect(el.querySelector('.micro-detail mark')?.textContent).toBe('37');
  } finally { dispose(); }
});

it('修改时收起开场和追问操作，保留历史及提问草稿，退出恢复', async () => {
  const { root, el, input, button, dispose } = editor();
  const load = async () => ({ fragments: [{ offset: 0, text: '一段原文' }], apply: vi.fn() });
  const render = (history: boolean) => act(async () => root.render(<ContextAsk
    title="示例" draft="周五晚上会收到邮件吗？" onDraft={vi.fn()} placeholder="提问"
    edit={{ sourceKey: 'kb', canGenerate: true, load }} isBusy={false} onPick={vi.fn()}
    messages={history ? [{ id: 'q', role: 'user', content: '名额？' },
      { id: 'a', role: 'assistant', content: '名额由第二批提供。', ratingToken: 'ok' }] : []}
    intro={<strong>问问本文</strong>} openingQuestions={['首批几个？']} onRate={vi.fn()}
    refusal={null} onLogin={vi.fn()} onRetry={vi.fn()} onCancel={vi.fn()} phaseMessage="" elapsedSeconds={0} />));
  try {
    await render(false);
    expect(button('首批几个？')).toBeTruthy();
    await act(async () => button('微替换').click());
    expect(button('首批几个？')).toBeUndefined();
    expect(el.textContent).not.toContain('问问本文');
    act(() => button('退出微替换').click());
    expect(input().value).toBe('周五晚上会收到邮件吗？');
    await render(true);
    expect(button('评价')).toBeTruthy();
    const answer = el.querySelector('#ask-msg-a');
    await act(async () => button('微替换').click());
    expect(el.querySelector('#ask-msg-a')).toBe(answer);
    expect(el.querySelector('.ask-answer-footer')).toBeNull();
    act(() => button('退出微替换').click());
    expect(button('再问一次')).toBeTruthy();
    expect(input().value).toBe('周五晚上会收到邮件吗？');
  } finally { dispose(); }
});

it.each([
  { width: 1366, coarse: false, focus: true },
  { width: 375, coarse: true, focus: false },
  { width: 1024, coarse: true, focus: false },
])('宽度 $width 下退出微替换，保留问题选区和滚动，触屏不弹键盘', async ({ width, coarse, focus }) => {
  const { root, input, button, dispose } = editor();
  vi.stubGlobal('innerWidth', width);
  vi.stubGlobal('matchMedia', (query: string) => ({
    matches: coarse && query === '(pointer: coarse)', addEventListener: vi.fn(), removeEventListener: vi.fn(),
  }));
  const draft = '第一个问题先别发。\n'.repeat(12);
  const load = async () => ({ fragments: [{ offset: 0, text: '原句' }], apply: vi.fn() });
  try {
    await act(async () => root.render(<ContextAsk title="示例" draft={draft} onDraft={vi.fn()}
      edit={{ sourceKey: 'page', canGenerate: true, load }} isBusy={false} onPick={vi.fn()}
      messages={[]} placeholder="提问" openingQuestions={[]} refusal={null}
      onLogin={vi.fn()} onRetry={vi.fn()} onCancel={vi.fn()} phaseMessage="" elapsedSeconds={0} />));
    for (const top of [64, 29]) {
      const el = input();
      el.focus();
      el.setSelectionRange(top, top + 4, 'backward');
      el.scrollTop = top;
      await act(async () => button('微替换').click());
      expect(el.isConnected).toBe(false);
      act(() => button('退出微替换').click());
      const restored = input();
      expect(restored.value).toBe(draft);
      expect([restored.selectionStart, restored.selectionEnd, restored.selectionDirection, restored.scrollTop])
        .toEqual([top, top + 4, 'backward', top]);
      expect(document.activeElement === restored).toBe(focus);
    }
  } finally { dispose(); }
});

it.each([
  { top: 10, height: 132, restored: 32 },
  { top: 10, height: 198, restored: 10 },
])('提问框变窄时保留末行位置，已向上翻阅时不强制到底部（原高度 $height）', async ({ top, height, restored }) => {
  const { root, input, button, dispose } = editor();
  let scrollHeight = height;
  const size = vi.spyOn(HTMLElement.prototype, 'scrollHeight', 'get').mockImplementation(function (this: HTMLElement) {
    return this instanceof HTMLTextAreaElement ? scrollHeight : 0;
  });
  const client = vi.spyOn(HTMLElement.prototype, 'clientHeight', 'get').mockReturnValue(110);
  const style = document.createElement('style');
  style.textContent = 'textarea { line-height:22px }';
  document.head.append(style);
  const draft = '志愿者要在哪里签到？'.repeat(8);
  try {
    await act(async () => root.render(<ContextAsk title="示例" draft={draft} onDraft={vi.fn()}
      edit={{ sourceKey: 'page', canGenerate: true, load: async () => ({ fragments: [{ offset: 0, text: '原句' }], apply: vi.fn() }) }}
      isBusy={false} onPick={vi.fn()} messages={[]} placeholder="提问" openingQuestions={[]} refusal={null}
      onLogin={vi.fn()} onRetry={vi.fn()} onCancel={vi.fn()} phaseMessage="" elapsedSeconds={0} />));
    input().setSelectionRange(draft.length, draft.length);
    input().scrollTop = top;
    await act(async () => button('微替换').click());
    scrollHeight += 22;
    act(() => button('退出微替换').click());
    expect(input().scrollTop).toBe(restored);
  } finally { style.remove(); size.mockRestore(); client.mockRestore(); dispose(); }
});

it.each(['换文档', '草稿更新'])('微替换中%s，不把旧问题的滚动和选区套过来', async change => {
  const { root, input, button, dispose } = editor();
  const load = async () => ({ fragments: [{ offset: 0, text: '原句' }], apply: vi.fn() });
  const render = (sourceKey: string, draft: string) => act(async () => root.render(<ContextAsk
    title="示例" draft={draft} onDraft={vi.fn()} placeholder="提问"
    edit={{ sourceKey, canGenerate: true, load }} isBusy={false} onPick={vi.fn()}
    messages={[]} openingQuestions={[]} refusal={null} onLogin={vi.fn()} onRetry={vi.fn()} onCancel={vi.fn()}
    phaseMessage="" elapsedSeconds={0} />));
  try {
    await render('a', '换页前的提问');
    input().setSelectionRange(1, 3);
    input().scrollTop = 82;
    await act(async () => button('微替换').click());
    if (change === '换文档') await render('b', '换页前的提问');
    else {
      await render('a', '另一段新草稿');
      act(() => button('退出微替换').click());
    }
    expect(input().value).toBe(change === '换文档' ? '换页前的提问' : '另一段新草稿');
    expect(input().scrollTop).toBe(0);
    expect(input().selectionStart).toBe(input().selectionEnd);
  } finally { dispose(); }
});

it('隐藏提示保留连续撤回，失败后不丢步骤，下一步只使用刚确认的版本', async () => {
  const { root, el, type, button, dispose } = editor();
  let version = 'v1';
  const previous = vi.fn(async () => 'v5');
  const latest = vi.fn().mockRejectedValueOnce(new Error('请稍后重试')).mockResolvedValueOnce('v4');
  const item = { offset: 0, text: '原句' };
  const apply = vi.fn(async () => {
    const first = version === 'v1';
    version = first ? 'v2' : 'v3';
    return { version, undo: first ? previous : latest };
  });
  const load = async () => ({
    fragments: [item], reader: { source: { kind: 'doc' as const, id: 'doc' }, version }, initial: item, apply,
  });
  const render = (request: number) => act(async () => root.render(<MicroReplace sourceKey="doc" startOpen
    openRequest={request} canGenerate={false} load={load} />));
  try {
    await render(1);
    type('第一句');
    await act(async () => button('替换原文').click());
    act(() => button('关闭修改结果').click());
    await render(2);
    type('第二句');
    await act(async () => button('替换原文').click());
    await act(async () => button('一键撤回').click());
    expect(el.querySelector('[role=alert]')).toBeTruthy();
    expect(previous).not.toHaveBeenCalled();
    await act(async () => button('一键撤回').click());
    expect(latest.mock.calls).toEqual([['v3'], ['v3']]);
    vi.useFakeTimers();
    await act(async () => button('继续撤回').click());
    expect(previous).toHaveBeenCalledWith('v4');
    expect(button('继续撤回')).toBeUndefined();
    act(() => vi.advanceTimersByTime(7999));
    expect(el.querySelector('.micro-result')).toBeTruthy();
    act(() => vi.advanceTimersByTime(1));
    expect(el.querySelector('.micro-result')).toBeNull();
  } finally { vi.useRealTimers(); dispose(); }
});

it('实际问句斜线与技能快捷键分开，取消后继续打字不会再拦截，零匹配仍可发', async () => {
  const { root, el, input, type, button, enter, dispose } = editor();
  const ask = vi.fn(), chosen = vi.fn();
  function Reader() {
    const [draft, setDraft] = useState('');
    return <ContextAsk title="报名" placeholder="提问" messages={[]} draft={draft} onDraft={setDraft}
      localSkills={[{ id: 'mine', label: '评审', kind: 'quick' }]} onSkill={chosen} allowMarket={false}
      isBusy={false} onPick={ask} openingQuestions={[]} refusal={null} onLogin={vi.fn()}
      onRetry={vi.fn()} onCancel={vi.fn()} phaseMessage="" elapsedSeconds={0} />;
  }
  try {
    await act(async () => root.render(<Reader />));
    expect(document.activeElement).toBe(input());
    for (const text of ['线上/线下都能报名吗', '线上/线下都能报名吗？', '5/6', 'https://example.com/path']) {
      type(text);
      expect(el.querySelector('.context-skills')).toBeNull();
      expect(button('发送').disabled).toBe(false);
      enter();
      expect(ask).toHaveBeenLastCalledWith(text);
    }
    type('请问 /评');
    expect(button('评审')).toBeTruthy();
    act(() => { input().dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true })); });
    type('请问 /评审');
    expect(el.querySelector('.context-skills')).toBeNull();
    type('请问 /评审？');
    enter();
    expect(ask).toHaveBeenLastCalledWith('请问 /评审？');
    type('/没有此项');
    expect(el.querySelector('.context-skills')).toBeTruthy();
    enter();
    expect(ask).toHaveBeenLastCalledWith('/没有此项');
    expect(chosen).not.toHaveBeenCalled();
    type('帮我@评');
    enter();
    expect(chosen).toHaveBeenCalledWith({ id: 'mine', label: '评审', kind: 'quick' });
    expect(input().value).toBe('帮我');
  } finally { dispose(); }
});

it('网页和文档的短数字选区直接选中原值，输入和回车都不发布', async () => {
  const { root, input, type, enter, button, dispose } = editor();
  const apply = vi.fn();
  const fragments = [{ offset: 0, text: '甲 37' }, { offset: 10, text: '乙 37' }];
  try {
    await act(async () => root.render(<MicroReplace sourceKey="numbers" startOpen canGenerate
      load={async () => ({ fragments, initial: { text: '37', offset: 12 }, apply })}/>));
    await act(async () => { await new Promise(requestAnimationFrame); });
    expect([input().value, input().selectionStart, input().selectionEnd]).toEqual(['37', 0, 2]);
    type('55'); enter();
    expect(button('替换原文')).toBeTruthy();
    expect(apply).not.toHaveBeenCalled();
    expect(streamDirectChat).not.toHaveBeenCalled();
  } finally { dispose(); }
});

it('手机预览按实际位置避开左右悬浮徽章，键盘已避开或未注入时不占位', () => {
  const viewport = new DOMRect(0, 110, 375, 702);
  const left = new DOMRect(16, 713, 34, 34);
  expect(previewGutter(viewport, left)).toEqual({ left: 58 });
  expect(previewGutter(viewport, new DOMRect(325, 713, 34, 34))).toEqual({ right: 58 });
  expect(previewGutter(viewport, new DOMRect(150, 713, 34, 34))).toEqual({ bottom: 107 });
  expect(previewGutter(new DOMRect(0, 110, 375, 383), left)).toEqual({});
  expect(previewGutter(viewport)).toEqual({});
});

it('手机问答从右侧滑入时，按落位后的全宽面板为预览浮标留空，首帧不盖字', () => {
  const badge = new DOMRect(16, 712.8125, 35.1875, 35.1875);
  for (const x of [375, 124, 0.25, 0]) {
    expect(previewGutter(new DOMRect(x, 110, 375, 702), badge, 375)).toEqual({ left: 60 });
  }
  expect(previewGutter(new DOMRect(323, 110, 375.00003, 702), badge, 375)).toEqual({ left: 60 });
  expect(previewGutter(new DOMRect(375, 110, 375, 360), badge, 375)).toEqual({});
  const right = new DOMRect(768.8125, 712.8125, 35.1875, 35.1875);
  expect(previewGutter(new DOMRect(379.55, 110, 440, 702), right, 820)).toEqual({ right: 60 });
  expect(previewGutter(new DOMRect(450, 110, 375, 702), badge, 825)).toEqual({});
});

it('正文与提问切回时在首次布局避开新位置，不等待下一次尺寸通知，也不占用已移除浮标的空间', async () => {
  const { el, root, input, dispose } = editor();
  const host = document.createElement('div');
  host.id = 'cds-v13-widget';
  const badge = document.createElement('div');
  badge.className = 'cds';
  host.attachShadow({ mode: 'open' }).appendChild(badge);
  document.body.append(host);
  vi.stubGlobal('ResizeObserver', class { observe() {} unobserve() {} disconnect() {} });
  let x = 16;
  const geometry = vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function (this: HTMLElement) {
    if (this === badge) return new DOMRect(x, 713, 36, 36);
    return this.classList.contains('context-ask-viewport') ? new DOMRect(0, 110, 375, 702) : new DOMRect();
  });
  const render = (visible: boolean) => act(async () => root.render(
    <div style={{ display: visible ? 'flex' : 'none' }}>
      <ContextAsk visible={visible} title="报名" placeholder="提问" messages={[]} draft="未发送" onDraft={vi.fn()}
        isBusy={false} onPick={vi.fn()} openingQuestions={[]} refusal={null} onLogin={vi.fn()}
        onRetry={vi.fn()} onCancel={vi.fn()} phaseMessage="" elapsedSeconds={0} />
    </div>,
  ));
  const inset = (side: string) => el.querySelector<HTMLElement>('.context-ask-viewport')!.style.getPropertyValue('--ask-preview-' + side);
  try {
    await render(true);
    expect(inset('left')).toBe('60px');
    expect(el.querySelector('.context-ask-input')?.hasAttribute('data-cds-dock')).toBe(true);
    await act(async () => { badge.setAttribute('data-cds-docked', ''); });
    expect([inset('left'), inset('right'), inset('bottom'), inset('gap')]).toEqual(['', '', '', '52px']);
    await act(async () => { badge.removeAttribute('data-cds-docked'); });
    expect([inset('left'), inset('gap')]).toEqual(['60px', '']);
    await render(false);
    x = 323;
    await render(true);
    expect([inset('left'), inset('right')]).toEqual(['', '60px']);
    await render(false);
    host.remove();
    await render(true);
    expect([inset('left'), inset('right')]).toEqual(['', '']);
    expect(input().value).toBe('未发送');
  } finally { geometry.mockRestore(); host.remove(); dispose(); }
});
