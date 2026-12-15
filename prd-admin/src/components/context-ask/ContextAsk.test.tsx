// @vitest-environment jsdom
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { expect, it, vi } from 'vitest';
import { ContextAsk } from './ContextAsk';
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

it('改写等待时显示预计耗时和思考进度，替换框只接收正文', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  const proto = HTMLDialogElement.prototype;
  const original = { showModal: proto.showModal, close: proto.close };
  Object.assign(proto, { showModal: vi.fn(), close: vi.fn() });
  const root = createRoot(document.createElement('div'));
  const item = { offset: 0, text: '首批名额' };
  try {
    await act(async () => root.render(<MicroReplace title="示例" startOpen canGenerate
      load={async () => ({ fragments: [item], initial: item, apply: vi.fn() })}/>));
    const input = document.querySelector<HTMLInputElement>('[aria-label="修改要求"]')!;
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(input, '简化');
      input.dispatchEvent(new Event('input', { bubbles: true }));
    });
    await act(async () => document.querySelector<HTMLButtonElement>('.micro-toolbar button')!.click());
    expect(document.querySelector('[role=status]')?.textContent).toContain('预计');
    const stream = vi.mocked(streamDirectChat).mock.calls[0][0];
    await act(async () => stream.onThinking?.('正在核对名额'));
    expect(document.querySelector('[aria-label="模型思考内容"]')?.textContent).toContain('核对名额');
    const output = document.querySelector<HTMLTextAreaElement>('[aria-label="替换为"]')!;
    expect(output.value).toBe('');
    await act(async () => { stream.onText('名额'); stream.onDone?.(); });
    expect(output.value).toBe('名额');
    expect(document.querySelector('[role=status]')).toBeNull();
  } finally {
    act(() => root.unmount());
    Object.assign(proto, original);
    vi.unstubAllGlobals();
  }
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
    await type('请审查' + trigger);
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
