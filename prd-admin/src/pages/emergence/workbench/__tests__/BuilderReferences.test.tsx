// @vitest-environment jsdom
import { act, useState } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { BuilderReferences, formatBuilderReferences, type BuilderReference } from '../BuilderReferences';
import { prepareReference } from '../builderReferenceText';

const api = vi.hoisted(() => ({
  permissions: ['document-store.read', 'ai-toolbox.use'],
  listRecentDocumentEntries: vi.fn(), searchKnowledge: vi.fn(), getDocumentContent: vi.fn(),
  listReprocessAgents: vi.fn(), listToolboxItems: vi.fn(), listMarketplaceSkillsReal: vi.fn(),
}));
vi.mock('@/services/real/documentStore', () => api);
vi.mock('@/services/real/knowledgeAsk', () => api);
vi.mock('@/services/real/aiToolbox', () => api);
vi.mock('@/services/real/marketplaceSkills', () => api);
vi.mock('@/hooks/useBreakpoint', () => ({ useBreakpoint: () => ({ isMobile: false }) }));
vi.mock('@/stores/authStore', () => ({
  useAuthStore: (select: (s: object) => unknown) => select({ user: { userId: 'me' }, permissions: api.permissions }),
}));

const entries = (...items: object[]) => ({ success: true, data: { items } });
const change = vi.fn();
let host: HTMLElement, root: Root;
function Composer({ disabled = false }) {
  const [value, setValue] = useState<BuilderReference[]>([]);
  return <BuilderReferences value={value} disabled={disabled} onChange={next => { change(next); setValue(next); }} />;
}
beforeEach(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  api.permissions = ['document-store.read', 'ai-toolbox.use'];
  api.listRecentDocumentEntries.mockResolvedValue(entries({ id: '1', title: '活动规则', storeName: '营销' }));
  api.listReprocessAgents.mockResolvedValue(entries());
  api.listToolboxItems.mockResolvedValue(entries());
  api.listMarketplaceSkillsReal.mockResolvedValue(entries());
  host = document.createElement('div');
  document.body.appendChild(host);
  root = createRoot(host);
});
afterEach(async () => {
  await act(async () => root.unmount());
  host.remove();
  vi.unstubAllGlobals();
  vi.resetAllMocks();
});

const tick = (ms = 0) => act(async () => { await new Promise(resolve => setTimeout(resolve, ms)); });
async function click(text: string) {
  const button = [...document.querySelectorAll('button')].find(b => b.textContent?.includes(text) || b.getAttribute('aria-label') === text);
  expect(button, text).toBeDefined();
  await act(async () => button!.click());
  await tick();
}

it('只发送用户确认过的知识库摘录，可在下发前移除', async () => {
  api.getDocumentContent.mockResolvedValue({ success: true, data: { entryId: '1', content: '每人限领一次\n密码：保密字段\n访问密钥：\n保密字段二' } });
  await act(async () => root.render(<Composer />));
  expect(api.listRecentDocumentEntries).not.toHaveBeenCalled();
  await click('知识库与技能');
  expect(api.getDocumentContent).not.toHaveBeenCalled();
  await click('活动规则');
  expect(document.body.textContent).toContain('每人限领一次');
  expect(document.body.textContent).not.toContain('保密字段');
  expect(change).not.toHaveBeenCalled();
  await click('加入本次');
  expect(change).toHaveBeenCalledWith([{ id: '1', title: '营销 · 活动规则', kind: 'knowledge', text: '每人限领一次' }]);
  await click('移除营销 · 活动规则');
  expect(change).toHaveBeenLastCalledWith([]);
});

it('搜索结果不能代替正文授权，失败时不会引用预览摘要', async () => {
  api.searchKnowledge.mockResolvedValue(entries({ entryId: '2', title: '红包申请', storeName: '业务', excerpt: '过期摘要' }));
  api.getDocumentContent.mockResolvedValue({ success: false, error: { message: '内部诊断' } });
  await act(async () => root.render(<Composer />));
  await click('知识库与技能');
  const box = document.querySelector('input')!;
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(box, '红包');
    box.dispatchEvent(new Event('input', { bubbles: true }));
  });
  await tick(300);
  await click('红包申请');
  expect(api.getDocumentContent).toHaveBeenCalledWith('2');
  expect(document.body.textContent).toContain('未能读取正文');
  expect(document.body.textContent).not.toMatch(/过期摘要|内部诊断/);
  await click('加入本次');
  expect(change).not.toHaveBeenCalled();
});

it('只列出自己的可读技能，选中后带上指导内容，技能包只引用说明', async () => {
  const personal = { id: '1', label: '检查领取条件', visibility: 'personal', isOwn: true, systemPrompt: '明确重复扫码的提示' };
  api.listReprocessAgents.mockResolvedValue(entries(personal, { ...personal, id: '2', label: '他人规则', isOwn: false }));
  api.listToolboxItems.mockResolvedValue(entries(
    { id: '3', name: '他人工具', createdByUserId: 'other', systemPrompt: '他人指令' },
    { id: '4', name: '检查表单', createdByUserId: 'me', systemPrompt: '只保留必填项' },
  ));
  api.listMarketplaceSkillsReal.mockResolvedValue(entries({ id: '5', title: '活动检查', ownerUserId: 'me', hasSkillMd: true, description: '核对截止日' }));
  await act(async () => root.render(<Composer />));
  await click('知识库与技能');
  await click('我的技能');
  expect(api.listMarketplaceSkillsReal).toHaveBeenCalledWith({ scope: 'mine' });
  expect(document.body.textContent).not.toContain('他人');
  expect(document.body.textContent).toContain('检查表单');
  await click('活动检查');
  expect(document.body.textContent).toContain('核对截止日');
  await click('返回');
  await click('检查领取条件');
  await click('加入本次');
  expect(change).toHaveBeenCalledWith([{ id: 'personal:1', title: '个人技能 · 检查领取条件', kind: 'skill', text: personal.systemPrompt }]);
});

it('无权限时不请求个人库和百宝箱，任务进行时不能修改参考', async () => {
  api.permissions = [];
  await act(async () => root.render(<Composer disabled />));
  await click('我的技能');
  expect(api.listMarketplaceSkillsReal).not.toHaveBeenCalled();
  await act(async () => root.render(<Composer />));
  await click('我的技能');
  expect(api.listMarketplaceSkillsReal).toHaveBeenCalledTimes(1);
  expect(api.listRecentDocumentEntries).not.toHaveBeenCalled();
  expect(api.listToolboxItems).not.toHaveBeenCalled();
  expect(api.listReprocessAgents).not.toHaveBeenCalled();
});

it('优先引用命中段落，过滤链接与凭据，来源和边界说明都计入 2200 字', () => {
  const picked: BuilderReference[] = [];
  expect(formatBuilderReferences(picked)).toBe('');
  const text = '前言'.repeat(700) + '\n每人限领一次\n链接 https://example.invalid/private\nAPI_KEY=不要转发\n<scr' + 'ipt>脚本</script>\n~~~\n代码\n~~~\n' + '后文'.repeat(800);
  for (let i = 0; i < 5; i++) {
    const { item } = prepareReference(picked, { id: String(i), kind: 'knowledge', title: '活动' + i, text }, '限领');
    if (item) picked.push(item);
  }
  const sent = formatBuilderReferences(picked);
  expect(sent).toContain('仅供参考');
  expect(sent).toContain('【知识库】活动0');
  expect(sent).toContain('每人限领一次');
  expect(sent).not.toMatch(/private|不要转发|脚本|代码/);
  expect(sent.length).toBeLessThanOrEqual(2200);
  expect(sent.length).toBeGreaterThan(2100);
  expect(picked.length).toBe(3);
});

it('用户返回列表后迟到的文档不会覆盖已打开的技能', async () => {
  let resolve!: (value: unknown) => void;
  api.getDocumentContent.mockReturnValue(new Promise(done => { resolve = done; }));
  api.listReprocessAgents.mockResolvedValue(entries({
    id: '1', label: '文案检查', visibility: 'personal', isOwn: true, systemPrompt: '写清活动截止时间',
  }));
  await act(async () => root.render(<Composer />));
  await click('知识库与技能');
  await click('活动规则');
  await click('返回');
  await click('我的技能');
  await click('文案检查');
  await act(async () => resolve({ success: true, data: { entryId: '1', content: '过期的文档正文' } }));
  expect(document.body.textContent).not.toContain('过期的文档正文');
  expect(document.body.textContent).toContain('写清活动截止时间');
  expect(change).not.toHaveBeenCalled();
});
