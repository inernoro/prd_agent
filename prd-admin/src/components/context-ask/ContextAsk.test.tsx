// @vitest-environment jsdom
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { act, useState } from 'react';
import { createRoot } from 'react-dom/client';
import { expect, it, vi } from 'vitest';
import { ContextAsk, agentSkillOptions } from './ContextAsk';
import { MicroReplace } from './MicroReplace';
import { RewriteCorner, RewritePortalHost, RewriteSurface } from './RewriteSurface';
import { publishTextChange } from './SiteMicroReplace';
import { streamDirectChat } from '@/services/real/aiToolbox';
import { streamSelectionRewrite } from '@/services/real/documentStore';
import { listMarketplaceSkillsReal } from '@/services/real/marketplaceSkills';

vi.mock('@/services/real/aiToolbox', () => ({ streamDirectChat: vi.fn(), listToolboxItems: vi.fn() }));
vi.mock('@/services/real/documentStore', () => ({ streamSelectionRewrite: vi.fn(), listReprocessAgents: vi.fn(), listSelectionRewriteActions: vi.fn() }));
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
  const input = () => document.body.querySelector<HTMLTextAreaElement>('textarea')!;
  const button = (label: string) => Array.from(document.body.querySelectorAll('button'))
    .find(b => b.getAttribute('aria-label') === label || b.textContent === label)!;
  const type = (text: string) => act(() => {
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!.call(input(), text);
    input().dispatchEvent(new Event('input', { bubbles: true }));
  });
  const enter = () => act(() => { input().dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true })); });
  const dispose = () => { act(() => root.unmount()); el.remove(); vi.unstubAllGlobals(); };
  return { root, el: document.body, input, type, enter, button, dispose };
}

it('预览隐藏提问栏后，改写、确认和撤回都在当前对话框的焦点范围内', () => {
  const { root, dispose } = editor();
  const dialog = document.createElement('div');
  dialog.setAttribute('role', 'dialog');
  const host = document.createElement('div');
  dialog.append(host);
  document.body.append(dialog);
  const draw = (saved: boolean) => act(() => root.render(
    <RewritePortalHost.Provider value={host}>
      <aside hidden>
        {!saved && <RewriteSurface picking={false} onCancel={vi.fn()}><textarea /><button>确认</button></RewriteSurface>}
        <RewriteCorner><button>{saved ? '撤回' : '记录'}</button></RewriteCorner>
      </aside>
    </RewritePortalHost.Provider>));
  try {
    draw(false);
    expect(dialog.querySelector('textarea')).toBeTruthy();
    expect([...dialog.querySelectorAll('button')].map(b => b.textContent)).toEqual(['确认', '记录']);
    draw(true);
    const undo = dialog.querySelector('button')!;
    expect(undo.textContent).toBe('撤回');
    undo.focus();
    expect(document.activeElement).toBe(undo);
  } finally { dispose(); dialog.remove(); }
});

it('回执在提问框上方预留透明内距，不在固定容器与视口底边之间留下悬浮按钮可进入的空隙', () => {
  const { root, el, dispose } = editor();
  const sheet = document.createElement('style');
  sheet.textContent = readFileSync(resolve(__dirname, 'microReplace.css'), 'utf8');
  document.head.append(sheet);
  const ask = document.createElement('div');
  ask.className = 'context-ask-viewport';
  const composer = document.createElement('div');
  composer.className = 'context-ask-input';
  ask.append(composer);
  el.append(ask);
  vi.stubGlobal('innerHeight', 844);
  let shown = true;
  Object.defineProperties(composer, {
    offsetHeight: { get: () => shown ? 144 : 0 },
    offsetWidth: { get: () => 390 },
  });
  vi.spyOn(composer, 'getBoundingClientRect').mockReturnValue(new DOMRect(0, 700, 390, 144));
  try {
    act(() => root.render(<RewriteCorner><span role="status">已替换</span></RewriteCorner>));
    const corner = el.querySelector<HTMLElement>('.rewrite-corner')!;
    expect(getComputedStyle(corner).bottom).toBe('0px');
    expect(getComputedStyle(corner).pointerEvents).toBe('none');
    expect(getComputedStyle(corner.firstElementChild!).pointerEvents).toBe('auto');
    expect(corner.style.paddingBottom).toBe('150px');
    shown = false;
    act(() => { window.dispatchEvent(new Event('resize')); });
    expect(corner.style.paddingBottom).toBe('');
    expect(getComputedStyle(corner).bottom).toBe('0px');
  } finally { sheet.remove(); ask.remove(); dispose(); }
});

it('手机改写框贴住可视底边，记录收起无须等测量，键盘和宽屏切换不残留偏移', () => {
  const { root, el, dispose } = editor();
  vi.stubGlobal('innerHeight', 844);
  const view = Object.assign(new EventTarget(), { width: 390, height: 844, offsetTop: 0 });
  vi.stubGlobal('visualViewport', view);
  const render = (expanded: boolean) => act(() => root.render(
    <RewriteSurface picking={false} onCancel={vi.fn()}>{expanded && <section>改写记录</section>}</RewriteSurface>));
  try {
    render(true);
    const style = el.querySelector<HTMLElement>('.rewrite-surface')!.style;
    render(false);
    expect(style.top).toBe('auto');
    expect(style.bottom).toBe('0px');
    Object.assign(view, { height: 510, offsetTop: 32 });
    act(() => { view.dispatchEvent(new Event('resize')); });
    expect(style.bottom).toBe('302px');
    Object.assign(view, { width: 1000, height: 844, offsetTop: 0 });
    act(() => { view.dispatchEvent(new Event('resize')); });
    expect(style.bottom).toBe('');
    expect(style.top).not.toBe('auto');
  } finally { dispose(); }
});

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
    expect(document.querySelector('dialog[aria-label="AI 改写"]')).toBeNull();
    expect(el.querySelector('mark')?.textContent).toBe('37');
    expect(input().value).toBe('37');
    act(() => button('用 AI 改写').click());
    type('改成 55'); enter();
    expect(el.querySelector('.micro-review [role=status]')?.textContent).toContain('预计');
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

it('替换提示自动收起后仍可从改写记录撤回，冲突保留重试入口和原提问草稿', async () => {
  const { root, el, input, type, button, dispose } = editor();
  const onShowSource = vi.fn();
  const item = { offset: 0, text: '37' };
  const undo = vi.fn().mockRejectedValueOnce(new Error('保存超时')).mockResolvedValueOnce('v3');
  const apply = vi.fn().mockResolvedValue({ version: 'v2', undo });
  vi.useFakeTimers();
  try {
    await act(async () => root.render(<ContextAsk title="示例" draft="怎么去？" onDraft={vi.fn()}
      edit={{ onShowSource, sourceKey: 'one', startOpen: true, canGenerate: false,
        load: async () => ({ fragments: [item], initial: item, apply }) }}
      messages={[]} placeholder="提问" isBusy={false} onPick={vi.fn()}
      openingQuestions={[]} refusal={null} onLogin={vi.fn()} onRetry={vi.fn()} onCancel={vi.fn()}
      phaseMessage="" elapsedSeconds={0} />));
    type('55');
    expect(onShowSource).not.toHaveBeenCalled();
    await act(async () => button('替换原文').click());
    expect(onShowSource).toHaveBeenCalledTimes(1);
    const trigger = button('一键撤回');
    expect(trigger.closest('.rewrite-corner')).toBeTruthy();
    act(() => vi.advanceTimersByTime(11900));
    act(() => { trigger.dispatchEvent(new MouseEvent('pointermove', { bubbles: true })); });
    act(() => vi.advanceTimersByTime(2000));
    expect(button('一键撤回')).toBe(trigger);
    act(() => { trigger.dispatchEvent(new MouseEvent('pointerout', { bubbles: true, relatedTarget: document.body })); });
    act(() => vi.advanceTimersByTime(1100));
    expect(el.querySelector('.micro-result')).toBeNull();
    expect(button('一键撤回')).toBeUndefined();
    act(() => el.querySelector<HTMLButtonElement>('.rewrite-record')!.click());
    expect(el.querySelector('.rewrite-log')?.textContent).toContain('37 → 55');
    await act(async () => button('撤回上次').click());
    expect(el.querySelector('[role=alert]')).toBeTruthy();
    expect(onShowSource).toHaveBeenCalledTimes(1);
    await act(async () => button('撤回上次').click());
    expect(onShowSource).toHaveBeenCalledTimes(2);
    expect(undo.mock.calls).toEqual([['v2'], ['v2']]);
    expect(button('一键撤回')).toBeUndefined();
    expect(input().value).toBe('怎么去？');
  } finally { vi.useRealTimers(); dispose(); }
});

it('显式开启前只会提问，退出后不把迟到的改写写到正文或下一次编辑', async () => {
  const { root, input, type, enter, button, dispose } = editor();
  let pick!: (hit: { text: string }) => void;
  const item = { offset: 0, text: '首批名额' };
  const apply = vi.fn(), ask = vi.fn(), cancel = vi.fn();
  const load = vi.fn(async () => ({ fragments: [item], apply }));
  vi.mocked(streamDirectChat).mockReturnValueOnce(cancel);
  try {
    await act(async () => root.render(<ContextAsk title="示例" draft="改成55" onDraft={vi.fn()}
      edit={{ sourceKey: 'one', canGenerate: true, load, pickOnPage: cb => { pick = cb; return vi.fn(); } }}
      messages={[]} placeholder="提问" isBusy={false} onPick={ask}
      openingQuestions={[]} refusal={null} onLogin={vi.fn()} onRetry={vi.fn()} onCancel={vi.fn()}
      phaseMessage="" elapsedSeconds={0} />));
    enter(); expect(ask).toHaveBeenCalledWith('改成55'); expect(load).not.toHaveBeenCalled();
    await act(async () => button('AI 改写').click());
    act(() => pick(item)); type('简化'); enter();
    const stream = vi.mocked(streamDirectChat).mock.calls[0][0];
    act(() => button('退出 AI 改写').click());
    expect(cancel).toHaveBeenCalledOnce();
    await act(async () => { stream.onText('过期'); stream.onDone?.(); });
    expect(input().value).toBe('改成55');
    expect(button('替换原文')).toBeUndefined();
    expect(apply).not.toHaveBeenCalled();
  } finally { dispose(); }
});

it('点选网页没有段落列表，重复文字须有可核实的序号，允许重新划词', async () => {
  const { root, el, input, button, dispose } = editor();
  const fragments = [{ offset: 0, text: '第一批 37' }, { offset: 10, text: '第二批 37' }];
  const apply = vi.fn();
  let pick!: (value: { text: string; occurrence?: { index: number; total: number } }) => void;
  try {
    await act(async () => root.render(<MicroReplace sourceKey="pick" startOpen web canGenerate
      pickOnPage={cb => { pick = cb; return vi.fn(); }}
      load={async () => ({ fragments, apply })}/>));
    expect(el.querySelector('.micro-list')).toBeNull();
    expect(button('搜索原文')).toBeTruthy();
    act(() => pick({ text: '37' }));
    expect(el.querySelector('.micro-list')).toBeNull();
    expect(el.querySelector('[role=alert]')?.textContent).toContain('无法唯一定位');
    expect(input()).toBeNull();
    act(() => pick({ text: '37', occurrence: { index: 1, total: 2 } }));
    expect(el.querySelector('.micro-location')?.textContent).toBe('第二批 37');
    expect(el.querySelectorAll('textarea')).toHaveLength(1);
    expect(apply).not.toHaveBeenCalled();
  } finally { dispose(); }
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
    expect(button('替换并发布').closest('.rewrite-actions')).toBeTruthy();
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
    await act(async () => button('AI 改写').click());
    expect(button('首批几个？')).toBeUndefined();
    expect(el.textContent).not.toContain('问问本文');
    act(() => button('退出 AI 改写').click());
    expect(input().value).toBe('周五晚上会收到邮件吗？');
    await render(true);
    expect(button('评价')).toBeTruthy();
    const answer = el.querySelector('#ask-msg-a');
    await act(async () => button('AI 改写').click());
    expect(el.querySelector('#ask-msg-a')).toBe(answer);
    expect(el.querySelector('.ask-answer-footer')).toBeNull();
    act(() => button('退出 AI 改写').click());
    expect(button('再问一次')).toBeTruthy();
    expect(input().value).toBe('周五晚上会收到邮件吗？');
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
    act(() => el.querySelector<HTMLButtonElement>('.rewrite-record')!.click());
    expect(el.querySelectorAll('.micro-undo')).toHaveLength(1);
    expect(el.querySelector('[role=alert]')).toBeTruthy();
    expect(button('关闭修改结果')).toBeUndefined();
    await act(async () => button('撤回上次').click());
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

it('浮窗位于左右侧、中央和移除后，切回提问保持相同布局和草稿', async () => {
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
    expect([inset('left'), inset('bottom')]).toEqual(['', '']);
    await render(false);
    x = 323;
    await render(true);
    expect([inset('left'), inset('right')]).toEqual(['', '']);
    await render(false);
    x = 160;
    await render(true);
    expect(inset('bottom')).toBe('');
    await render(false);
    host.remove();
    await render(true);
    expect([inset('left'), inset('right')]).toEqual(['', '']);
    expect(input().value).toBe('未发送');
  } finally { geometry.mockRestore(); host.remove(); dispose(); }
});

it.each(['monthly-report', 'goal-pipeline-board'])('选择 %s 后明确发送才调用，支持附言、纯技能、移除、原位停止', async (label) => {
  const { root, el, input, type, enter, button, dispose } = editor();
  const run = vi.fn(), stop = vi.fn();
  const selected = { kind: 'market' as const, id: 'skill-42', label };
  function Reader() {
    const [draft, setDraft] = useState('');
    const [skill, setSkill] = useState<import('../web-hosting/ask/askTypes').ReadingSkill>();
    const [busy, setBusy] = useState(false);
    return <ContextAsk title="复盘" placeholder="请提问" messages={[]} draft={draft} onDraft={setDraft}
      localSkills={[selected]} skill={skill} onSkill={setSkill} allowMarket={false} isBusy={busy}
      onPick={text => { run(skill, text); setBusy(true); setDraft(''); }} onCancel={() => { stop(); setBusy(false); }}
      openingQuestions={[]} refusal={null} onLogin={vi.fn()} onRetry={vi.fn()} phaseMessage="" elapsedSeconds={0} />;
  }
  try {
    await act(async () => root.render(<Reader />));
    expect(button('发送').disabled).toBe(true);
    type('@' + label); enter();
    expect(input().value).toBe('');
    expect(button('发送').disabled).toBe(false);
    act(() => { input().dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', repeat: true, bubbles: true })); });
    act(() => { input().dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', isComposing: true, bubbles: true })); });
    expect(run).not.toHaveBeenCalled();
    const send = button('发送');
    act(() => send.click());
    expect(run).toHaveBeenCalledTimes(1);
    expect(run).toHaveBeenCalledWith(selected, '');
    expect(el.querySelectorAll('[aria-label="停止回答"]')).toHaveLength(1);
    expect(button('停止回答')).toBe(send);
    act(() => button('停止回答').click());
    expect(stop).toHaveBeenCalledTimes(1);
    expect(button('发送')).toBe(send);
    act(() => button('移除技能').click());
    expect(send.disabled).toBe(true);
    type('分析 /' + label);
    act(() => button(label).click());
    expect(input().value).toBe('分析 ');
    expect(run).toHaveBeenCalledTimes(1);
    type('分析 项目风险'); enter();
    expect(run).toHaveBeenLastCalledWith(selected, '分析 项目风险');
    expect(run).toHaveBeenCalledTimes(2);
  } finally { dispose(); }
});

it.each([['## ', '## 新标题'], ['1. ', '2. 新标题']])('知识库作者没有百宝箱权限也可改写，保留已有前缀 %s', async (prefix, result) => {
  const { root, type, button, enter, dispose } = editor();
  const fragment = { text: prefix + '原标题', offset: 20 };
  const apply = vi.fn().mockResolvedValue({ version: 'v2', undo: vi.fn() });
  const load = vi.fn(async () => ({
    fragments: [fragment], apply, initial: { text: '原标题', offset: 20 + prefix.length },
  }));
  const before = vi.mocked(streamDirectChat).mock.calls.length;
  try {
    await act(async () => root.render(<MicroReplace sourceKey="one" documentRewriteId="one" canGenerate
      startOpen load={load} />));
    type('更新标题'); enter();
    const req = vi.mocked(streamSelectionRewrite).mock.calls.at(-1)!;
    expect(req[0]).toBe('one');
    expect(req[1]).toMatchObject({ selectedText: '原标题', startOffset: 20 + prefix.length, actionKey: 'custom', instruction: '更新标题' });
    expect(vi.mocked(streamDirectChat).mock.calls.length).toBe(before);
    await act(async () => { req[1].onText(result); req[1].onDone?.(); });
    expect(apply).not.toHaveBeenCalled();
    await act(async () => button('替换原文').click());
    expect(apply).toHaveBeenCalledWith(fragment, prefix.length, fragment.text.length, '新标题');
  } finally { dispose(); }
});

it('失败后的自动回填不会串给下一个技能，手写改稿仍可与任意技能一起发送', async () => {
  const { root, input, type, button, dispose } = editor();
  const monthly = { kind: 'market' as const, id: '1', label: 'monthly-report' };
  const board = { kind: 'market' as const, id: '2', label: 'goal-pipeline-board' };
  const run = vi.fn();
  function Reader() {
    const [draft, setDraft] = useState('先算月增长');
    const [skill, setSkill] = useState<import('../web-hosting/ask/askTypes').ReadingSkill | undefined>(monthly);
    return <ContextAsk title="复盘" placeholder="请提问"
      messages={[{ role: 'user', id: 'u', skill: monthly, content: '先算月增长' },
        { role: 'assistant', id: 'a', content: '', error: '没有读取到技能包' }]} draft={draft} onDraft={setDraft}
      localSkills={[monthly, board]} skill={skill} onSkill={setSkill} allowMarket={false} isBusy={false}
      onPick={text => run(skill, text)} onCancel={vi.fn()} openingQuestions={[]} refusal={null}
      onLogin={vi.fn()} onRetry={vi.fn()} phaseMessage="" elapsedSeconds={0} />;
  }
  function select(label: string) {
    act(() => button('选择问答技能').click());
    act(() => button(label).click());
  }
  try {
    await act(async () => root.render(<Reader />));
    select(board.label);
    expect(input().value).toBe('');
    expect(button('发送').disabled).toBe(false);
    select(monthly.label);
    expect(input().value).toBe('先算月增长');
    type('先看延期事项');
    select(board.label);
    expect(run).not.toHaveBeenCalled();
    act(() => button('发送').click());
    expect(run).toHaveBeenCalledWith(board, '先看延期事项');
  } finally { dispose(); }
});

it('检查项在同一个改写浮层中可试选，点发布才写入，不给模型发送控件源码', async () => {
  const { root, el, button, dispose } = editor();
  const group = { type: 'checkbox' as const, first: 0, total: 2, offset: 12, title: '检查项',
    selected: [0, 1], disabled: [], labels: ['甲', '乙'], renamesFields: false };
  const apply = vi.fn().mockResolvedValue({ version: 'v2', undo: vi.fn() });
  try {
    await act(async () => root.render(<MicroReplace sourceKey="web" web canGenerate startOpen
      initialHit={{ choice: group, text: '甲' }} load={async () => ({ fragments: [], choices: [group], apply })} />));
    const radios = el.querySelectorAll<HTMLInputElement>('.rewrite-choice input[type=radio]');
    expect(radios.length).toBe(2);
    expect(radios[0].checked).toBe(true);
    act(() => radios[1].click());
    expect(radios[0].checked).toBe(false);
    expect(radios[1].checked).toBe(true);
    expect(apply).not.toHaveBeenCalled();
    await act(async () => button('改为单选并发布').click());
    expect(apply).toHaveBeenCalledTimes(1);
    expect(apply.mock.calls[0][0].choice).toEqual(group);
    expect(streamDirectChat).not.toHaveBeenCalled();
  } finally { dispose(); }
});

it('把单选转成多选时，预览保留最后一个默认值，试选不改变发布默认值', async () => {
  const { root, el, button, dispose } = editor();
  const group = { type: 'radio' as const, first: 0, total: 2, offset: 12, title: '检查项',
    selected: [0, 1], disabled: [], labels: ['甲', '乙'], renamesFields: false };
  const apply = vi.fn().mockResolvedValue({ version: 'v2', undo: vi.fn() });
  try {
    await act(async () => root.render(<MicroReplace sourceKey="web" web canGenerate startOpen
      initialHit={{ choice: group, text: '乙' }} load={async () => ({ fragments: [], choices: [group], apply })} />));
    const boxes = el.querySelectorAll<HTMLInputElement>('.rewrite-choice input[type=checkbox]');
    expect(Array.from(boxes, (box) => box.checked)).toEqual([false, true]);
    act(() => boxes[0].click());
    expect(Array.from(boxes, (box) => box.checked)).toEqual([true, true]);
    expect(apply).not.toHaveBeenCalled();
    await act(async () => button('改为多选并发布').click());
    expect(apply.mock.calls[0][0].choice).toEqual(group);
    expect(group.selected).toEqual([0, 1]);
  } finally { dispose(); }
});

it('回答变长时跟随正文，滚动区自身为对齐文字调整内边距时不再触发尺寸监听', async () => {
  const { root, el, dispose } = editor();
  const observed = new Map<Element, { box?: ResizeObserverBoxOptions; notify: () => void }>();
  vi.stubGlobal('ResizeObserver', class {
    constructor(private notify: () => void) {}
    observe(target: Element, options?: ResizeObserverOptions) {
      observed.set(target, { box: options?.box, notify: this.notify });
    }
    disconnect() {}
    unobserve(target: Element) { observed.delete(target); }
  });
  try {
    await act(async () => root.render(<ContextAsk title="月报" draft="" onDraft={vi.fn()} placeholder="追问"
      messages={[{ role: 'user', id: 'first', content: '本月交付' }, { role: 'assistant', id: 'reply', streaming: true, content: '交付 24 项' }]}
      isBusy onPick={vi.fn()} openingQuestions={[]} refusal={null} onLogin={vi.fn()} onRetry={vi.fn()}
      phaseMessage="正在回答" elapsedSeconds={2} />));
    const list = el.querySelector('#ask-msg-reply')!.parentElement!;
    const view = list.parentElement!;
    expect(observed.get(view)?.box).toBe('border-box');
    expect(observed.get(list)?.notify).toBe(observed.get(view)?.notify);
    Object.defineProperties(view, { clientHeight: { value: 300 }, scrollHeight: { value: 480 } });
    act(() => observed.get(list)!.notify());
    expect(view.scrollTop).toBe(480);
    view.scrollTop = 36;
    act(() => { view.dispatchEvent(new Event('scroll')); });
    act(() => observed.get(list)!.notify());
    expect(view.scrollTop).toBe(36);
  } finally { dispose(); }
});

it.each([true, false])('手机查看记录只切换内容，返回还可编辑同一份草稿，网页模式 %s', async web => {
  const { root, type, input, button, el, dispose } = editor();
  const item = { text: '第二批开放 37 个名额。', offset: 0 };
  const apply = vi.fn();
  vi.stubGlobal('innerWidth', 390);
  window.dispatchEvent(new Event('resize'));
  try {
    await act(async () => root.render(<MicroReplace sourceKey="页" web={web} startOpen canGenerate={false}
      load={async () => ({ fragments: [item], initial: item, apply })} />));
    const draft = input();
    type('第二批开放 55 个名额。');
    const history = el.querySelector<HTMLButtonElement>('.micro-toolbar .rewrite-record')!;
    const openAndCheck = () => {
      act(() => history.click());
      expect(history.getAttribute('aria-expanded')).toBe('true');
      expect(el.querySelector('.rewrite-log')?.textContent).toContain('待确认');
      expect(draft.closest('[aria-hidden="true"]')).toBeTruthy();
      expect(button(web ? '替换并发布' : '替换原文').closest('[aria-hidden="true"]')).toBeTruthy();
    };
    openAndCheck();
    act(() => window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', cancelable: true })));
    expect(history.getAttribute('aria-expanded')).toBe('false');
    openAndCheck();
    act(() => button('返回改写').click());
    expect(el.querySelector('.rewrite-log')).toBeNull();
    expect(input()).toBe(draft);
    expect(input().closest('[aria-hidden="true"]')).toBeNull();
    expect(input().value).toBe('第二批开放 55 个名额。');
    expect(apply).not.toHaveBeenCalled();
  } finally {
    dispose();
    window.dispatchEvent(new Event('resize'));
  }
});

it('靠近页尾的单选预览留出原选项，滚动时不追着手指移动', () => {
  const { root, el, dispose } = editor();
  const view = Object.assign(new EventTarget(), { width: 390, height: 844, offsetTop: 0 });
  vi.stubGlobal('visualViewport', view);
  vi.stubGlobal('innerHeight', 844);
  let y = 624;
  const measure = vi.spyOn(HTMLElement.prototype, 'offsetHeight', 'get').mockReturnValue(316);
  try {
    act(() => root.render(<RewriteSurface picking={false} choices locate={() => new DOMRect(20, y, 349, 121)}
      onCancel={vi.fn()}>选项</RewriteSurface>));
    const style = el.querySelector<HTMLElement>('.rewrite-surface')!.style;
    const top = Number.parseFloat(style.top);
    expect(top).toBeGreaterThanOrEqual(48);
    expect(top + 316).toBeLessThan(y);
    y = 569;
    act(() => window.dispatchEvent(new Event('scroll')));
    expect(style.top).toBe(top + 'px');
  } finally { measure.mockRestore(); dispose(); }
});
