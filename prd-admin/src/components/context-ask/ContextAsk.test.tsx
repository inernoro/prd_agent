// @vitest-environment jsdom
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { expect, it, vi } from 'vitest';
import { ContextAsk } from './ContextAsk';
import { listMarketplaceSkillsReal } from '@/services/real/marketplaceSkills';

vi.mock('@/services/real/marketplaceSkills', () => ({ listMarketplaceSkillsReal: vi.fn(async ({ scope }) => ({
  success: true, data: { items: scope === 'all' ? [
    { id: 'public', title: '市场审查', kind: 'skill', hasSkillMd: true },
    { id: 'bundle', title: '整包安装', kind: 'bundle', hasSkillMd: true },
  ] : [] },
})) }));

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
