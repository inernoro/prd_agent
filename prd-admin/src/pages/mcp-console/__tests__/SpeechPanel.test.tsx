// @vitest-environment jsdom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { MemoryRouter } from 'react-router-dom';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ok, fail } from '@/types/api';
import { SpeechPanel } from '../SpeechPanel';
import type { SpeechProfile, SpeechRun } from '@/services/contracts/mcpSpeech';

const services = vi.hoisted(() => ({ getSpeechCapabilities: vi.fn(), getSpeechRun: vi.fn(), listSpeechRuns: vi.fn(), listSpeechPresets: vi.fn(), getSpeechSettings: vi.fn(), generateSpeech: vi.fn(), saveSpeechPreset: vi.fn(), saveSpeechSettings: vi.fn(), setSpeechTodayBoost: vi.fn() }));
vi.mock('@/services/real/mcpSpeech', () => services);
vi.mock('@/components/UserSearchSelect', () => ({
  UserSearchSelect: ({ onChange, value }: { onChange: (id: string) => void; value: string }) =>
    <button onClick={() => onChange(value ? '' : 'member')}>{value || '添加使用者'}</button>,
}));
vi.mock('@/stores/authStore', () => ({
  useAuthStore: (select: (state: unknown) => unknown) => select({ user: { userId: 'user-1', displayName: '小何' } }),
}));
vi.mock('@/components/assets/AudioAssetPlayer', () => ({ AudioAssetPlayer: ({ title }: { title: string }) => <div>音频：{title}</div> }));
vi.mock('@/lib/toast', () => ({ toast: { success: vi.fn(), error: vi.fn() } }));
vi.mock('@/components/ui/VideoLoader', () => ({ MapSectionLoader: ({ text }: { text: string }) => <div>{text}</div>, MapSpinner: () => <span aria-label="正在处理" /> }));
vi.mock('@/components/ui/RelativeTime', () => ({ RelativeTime: () => <span>刚刚</span> }));

const profile: SpeechProfile = { id: 'openai-profile', name: '声音指令模型', protocol: 'openai', model: 'test-tts', modelPoolId: 'test-pool', revision: 1, enabled: true, available: true, isDefault: true, maxTextChars: 1000, voices: [{ id: 'a', name: '女声A', languages: ['zh'] }], formats: ['mp3'], supportsInstructions: true, supportsEmotion: false, emotions: [], minSpeed: 0.5, maxSpeed: 2, defaultVoiceId: 'a', defaultFormat: 'mp3', dailyCharacterQuota: 20000, maxConcurrentRuns: 2 };
const completed: SpeechRun = { id: 'run-1', title: '产品介绍', status: 'completed', stage: '已完成', text: '欢迎使用MAP', profileId: profile.id, profileName: profile.name, voiceId: 'a', format: 'mp3', speed: 1, createdAt: '2026-11-06T00:00:00Z', updatedAt: '2026-11-06T00:00:00Z', assetId: 'asset-1', audioUrl: '/api/mcp-speech/runs/run-1/audio' };
let root: Root;
let host: HTMLDivElement;
beforeEach(() => {
  Object.values(services).forEach(mock => mock.mockReset());
  services.getSpeechCapabilities.mockResolvedValue(ok({ environment: 'preview', profiles: [profile] }));
  services.listSpeechRuns.mockResolvedValue(ok({ items: [completed] }));
  services.listSpeechPresets.mockResolvedValue(ok({ items: [] }));
  services.getSpeechSettings.mockResolvedValue(ok({ environment: 'preview', revision: 1, profiles: [profile], canManage: false }));
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
  host = document.createElement('div');
  document.body.append(host);
  root = createRoot(host);
});
afterEach(async () => { await act(async () => root.unmount()); host.remove(); vi.useRealTimers(); });
const render = (path = '/mcp-console?tab=speech') => act(async () => root.render(<MemoryRouter initialEntries={[path]}><SpeechPanel refreshToken={0} /></MemoryRouter>));

describe('MCP语音面板', () => {
  it.each([['per_call', '按次计费'], ['per_million_tokens', '按百万 Token 计费']])('按任务归属和价格快照展示 %s', async (billingMode, label) => {
    services.listSpeechRuns.mockResolvedValue(ok({ items: [{ ...completed, userId: 'user-1', usageSourceName: 'MCP · 语音合成', billingMode }] }));
    await render('/mcp-console?tab=speech&view=history');
    const detail = host.querySelector('.speech-detail-metadata')!.textContent;
    expect(detail).toContain('使用者小何');
    expect(detail).toContain('使用来源MCP · 语音合成');
    expect(detail).toContain('计费模式' + label);
  });
  it('旧记录缺少计价和归属时不根据字数或当前登录人代填', async () => {
    services.listSpeechRuns.mockResolvedValue(ok({ items: [{ ...completed, characterCount: 7 }] }));
    await render('/mcp-console?tab=speech&view=history');
    expect(host.querySelector('.speech-detail-metadata')!.textContent).not.toMatch(/使用者|小何|计费模式|免费/);
  });
  it('显示当前环境、音频历史和资产入口，普通用户不显示管理配置', async () => {
    await render();
    expect(host.textContent).toContain('当前环境：preview');
    expect(host.textContent).toContain('产品介绍');
    expect(host.querySelector('a[href="/my-assets?tab=audio"]')).not.toBeNull();
    expect(host.textContent).not.toContain('管理当前环境的语音能力');
  });
  it('按返回能力显示差异参数，切换上游不会留下旧指令输入', async () => {
    services.getSpeechCapabilities.mockResolvedValue(ok({ environment: 'preview', profiles: [profile, { ...profile, id: 'doubao-profile', name: '情绪模型', protocol: 'doubao-tts', supportsInstructions: false, supportsEmotion: true, emotions: ['happy'], isDefault: false }] }));
    await render();
    expect(host.textContent).toContain('声音指令（可选）');
    expect(host.textContent).not.toContain('情绪（可选）');
    const select = [...host.querySelectorAll('label')].find(label => label.textContent?.startsWith('语音能力'))?.querySelector('select');
    await act(async () => { select!.value = 'doubao-profile'; select!.dispatchEvent(new Event('change', { bubbles: true })); });
    expect(host.textContent).not.toContain('声音指令（可选）');
    expect(host.textContent).toContain('情绪（可选）');
  });
  it('能力不可用时仍保留历史，明确显示失败原因', async () => {
    services.getSpeechCapabilities.mockResolvedValue(ok({ environment: 'preview', profiles: [{ ...profile, available: false, unavailableReason: '当前模型池尚未配置，请联系管理员。' }] }));
    await render();
    expect(host.textContent).toContain('当前模型池尚未配置');
    expect(host.textContent).toContain('产品介绍');
    const submit = [...host.querySelectorAll('button')].find(button => button.textContent?.includes('生成语音'));
    expect(submit?.disabled).toBe(true);
  });
  it('历史查询失败不显示误导性的无历史空态', async () => {
    services.listSpeechRuns.mockResolvedValue(fail('UNAVAILABLE', '历史查询失败，请刷新重试。'));
    await render();
    expect(host.textContent).toContain('历史查询失败');
    expect(host.textContent).not.toContain('还没有语音任务');
  });
  it('上游结果不明时停止自动查询，重复生成按钮不可用', async () => {
    vi.useFakeTimers();
    services.listSpeechRuns.mockResolvedValue(ok({ items: [{ ...completed, status: 'unknown', audioUrl: undefined, assetId: undefined }] }));
    await render('/mcp-console?tab=speech&view=history');
    await act(async () => vi.advanceTimersByTime(15000));
    expect(services.listSpeechRuns).toHaveBeenCalledTimes(1);
    expect(host.textContent).toContain('结果待核查');
    const repeat = [...host.querySelectorAll('button')].find(button => button.textContent === '按此配置再次生成');
    expect(repeat?.disabled).toBe(true);
  });
  it('调用记录深链能读取不在最近列表中的指定任务', async () => {
    services.listSpeechRuns.mockResolvedValue(ok({ items: [] }));
    services.getSpeechRun.mockResolvedValue(ok(completed));
    await render('/mcp-console?tab=speech&run=run-1');
    expect(services.getSpeechRun).toHaveBeenCalledWith('run-1');
    expect(host.querySelector('#speech-run-run-1')?.textContent).toContain('产品介绍');
  });
  it('生成中持续刷新，拿到成品后停止轮询', async () => {
    vi.useFakeTimers();
    services.listSpeechRuns.mockResolvedValueOnce(ok({ items: [{ ...completed, status: 'generating', audioUrl: undefined, assetId: undefined }] })).mockResolvedValue(ok({ items: [completed] }));
    await render();
    await act(async () => vi.advanceTimersByTime(4000));
    expect(services.listSpeechRuns).toHaveBeenCalledTimes(2);
    expect(host.textContent).toContain('已完成');
    await act(async () => vi.advanceTimersByTime(12000));
    expect(services.listSpeechRuns).toHaveBeenCalledTimes(2);
  });
  it('旧预设只有在用户明确载入最新配置后才更新绑定', async () => {
    services.listSpeechPresets.mockResolvedValue(ok({ items: [{ id: 'old-preset', name: '旧声音', profileId: profile.id, profileRevision: 0, revision: 1, voiceId: 'a', format: 'mp3', speed: 1 }] }));
    await render();
    const select = [...host.querySelectorAll('label')].find(label => label.textContent?.startsWith('我的声音预设'))?.querySelector('select');
    await act(async () => { select!.value = 'old-preset'; select!.dispatchEvent(new Event('change', { bubbles: true })); });
    expect(host.textContent).toContain('原声音配置已更新');
    const reload = [...host.querySelectorAll('button')].find(button => button.textContent === '载入最新声音配置');
    await act(async () => reload!.click());
    expect(host.textContent).not.toContain('原声音配置已更新');
  });
  it('按原文提交任务，结果不明确时重试沿用请求标识', async () => {
    services.generateSpeech.mockResolvedValueOnce(fail('UNCERTAIN', '提交结果待确认，请查询历史。')).mockResolvedValueOnce(ok({ ...completed, status: 'queued' }));
    await render();
    const textarea = host.querySelector('textarea')!;
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!.call(textarea, '  原文保持不变\n继续朗读  ');
      textarea.dispatchEvent(new Event('input', { bubbles: true }));
    });
    const submit = [...host.querySelectorAll('button')].find(button => button.textContent === '生成语音')!;
    expect(submit.disabled).toBe(false);
    await act(async () => submit.click());
    await act(async () => submit.click());
    expect(services.generateSpeech).toHaveBeenCalledTimes(2);
    const first = services.generateSpeech.mock.calls[0][0];
    const second = services.generateSpeech.mock.calls[1][0];
    expect(first).toMatchObject({ text: '  原文保持不变\n继续朗读  ', profileId: profile.id, profileRevision: 1, voiceId: 'a' });
    expect(first.clientRequestId).toBeTruthy();
    expect(second.clientRequestId).toBe(first.clientRequestId);
  });
});


const editStudioText = async (text: string) => {
  const textarea = host.querySelector<HTMLTextAreaElement>('textarea[aria-label="需要朗读的文字"]')!;
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!.call(textarea, text);
    textarea.dispatchEvent(new Event('input', { bubbles: true }));
  });
};
const clickStudioButton = async (prefix: string) => act(async () => {
  const button = [...host.querySelectorAll('button')].find(item => item.textContent?.startsWith(prefix));
  expect(button).toBeTruthy();
  button!.click();
});

it('空环境在工作台和配置页都能一键启用，打开页面不写入也不调用语音生成', async () => {
  const starter = { ...profile, protocol: 'doubao-tts', dailyCharacterQuota: 10_000, voices: [{ id: 'a', name: '湾湾小何', languages: ['zh'] }] };
  const initial = { environment: 'preview', revision: 0, profiles: [], canManage: true, starter };
  services.getSpeechCapabilities.mockResolvedValueOnce(ok({ environment: 'preview', profiles: [] }))
    .mockResolvedValue(ok({ environment: 'preview', profiles: [starter] }));
  services.getSpeechSettings.mockResolvedValueOnce(ok(initial))
    .mockResolvedValue(ok({ ...initial, revision: 1, profiles: [starter], starter: null }));
  services.saveSpeechSettings.mockResolvedValue(ok({}));
  await render();
  expect(host.textContent).toContain('一键启用豆包配音');
  expect(host.textContent).toContain('湾湾小何');
  expect(host.textContent).toContain('10,000 字');
  await clickStudioButton('环境配置');
  expect(host.textContent).not.toContain('保存当前环境配置');
  expect(services.saveSpeechSettings).not.toHaveBeenCalled();
  await clickStudioButton('一键启用豆包配音');
  expect(services.saveSpeechSettings).toHaveBeenCalledTimes(1);
  expect(services.saveSpeechSettings).toHaveBeenCalledWith({ revision: 0, profiles: [starter], quotaRules: [] });
  expect(services.generateSpeech).not.toHaveBeenCalled();
  expect(host.querySelector('textarea[aria-label="需要朗读的文字"]')).not.toBeNull();
  expect(host.textContent).not.toContain('一键启用豆包配音');
});

it('无法确认豆包线路时说明原因并提供重新检测和手动配置', async () => {
  services.getSpeechCapabilities.mockResolvedValue(ok({ environment: 'preview', profiles: [] }));
  services.getSpeechSettings.mockResolvedValue(ok({ environment: 'preview', revision: 0, profiles: [], canManage: true,
    modelPools: [{ id: 'other', name: '名为豆包的其他线路' }] }));
  await render();
  expect(host.textContent).not.toContain('一键启用豆包配音');
  expect(host.textContent).toContain('没有可用的豆包配音线路');
  await clickStudioButton('重新检测');
  expect(services.getSpeechSettings).toHaveBeenCalledTimes(2);
  await clickStudioButton('手动配置');
  expect(host.textContent).toContain('新语音能力');
  expect(services.saveSpeechSettings).not.toHaveBeenCalled();
});

it('今日翻倍和恢复只提交能力标识与版本，保留原稿和已有的自定义额度', async () => {
  const settings = { environment: 'preview', revision: 1, profiles: [profile], canManage: true };
  const rule = { profileId: profile.id, includeQuickCreation: true, expansion: { multiplier: 2, scope: 'all', duration: 'today' } };
  services.getSpeechSettings.mockResolvedValueOnce(ok(settings))
    .mockResolvedValueOnce(ok({ ...settings, revision: 2, quotaRules: [rule] }))
    .mockResolvedValue(ok({ ...settings, revision: 3, quotaRules: [{ ...rule, expansion: { ...rule.expansion, duration: '7d' } }] }));
  services.setSpeechTodayBoost.mockResolvedValue(ok({}));
  await render();
  await editStudioText('继续创作');
  await clickStudioButton('全员今日翻倍');
  expect(services.setSpeechTodayBoost).toHaveBeenLastCalledWith({ profileId: profile.id, revision: 1, enabled: true });
  expect(host.querySelector('textarea')!.value).toBe('继续创作');
  await clickStudioButton('环境配置');
  await clickStudioButton('恢复基础额度');
  expect(services.setSpeechTodayBoost).toHaveBeenLastCalledWith({ profileId: profile.id, revision: 2, enabled: false });
  expect(host.textContent).not.toMatch(/恢复基础额度|全员今日翻倍/);
  expect(services.saveSpeechSettings).not.toHaveBeenCalled();
  expect(services.generateSpeech).not.toHaveBeenCalled();
});

it('普通用户看见自己的额度及分段计费提示，无法进入额度管理', async () => {
  services.getSpeechCapabilities.mockResolvedValue(ok({ environment: 'preview', profiles: [{
    ...profile, maxTextChars: 1000, maxRequestChars: 16000, dailyCharacterQuota: 4000,
    quota: { base: 2000, daily: 4000, used: 200, remaining: 3800, resetsAt: new Date(Date.now() + 3600000).toISOString() },
  }] }));
  await render();
  await editStudioText('甲'.repeat(2099) + '𠀀');
  expect(host.textContent).toContain('今日已用 200 字');
  expect(host.textContent).toContain('剩余 3,800 字');
  expect(host.textContent).toContain('自动分 3 段');
  expect(host.textContent).toContain('每段分别计费');
  expect(host.querySelector<HTMLButtonElement>('.speech-generate-button')!.disabled).toBe(false);
  expect(host.textContent).not.toContain('扩大每日额度');
  expect(host.textContent).not.toContain('全员今日翻倍');
  await editStudioText('甲'.repeat(3801));
  expect(host.textContent).toContain('还差 1 字');
  expect(host.querySelector('.speech-generate-button')).toBeNull();
  await clickStudioButton('刷新额度');
  expect(services.generateSpeech).not.toHaveBeenCalled();
  expect(host.querySelector('textarea')!.value.length).toBe(3801);
});

const input = async (el: HTMLInputElement | HTMLSelectElement, text: string) => act(async () => {
  Object.getOwnPropertyDescriptor(Object.getPrototypeOf(el), 'value')!.set!.call(el, text);
  el.dispatchEvent(new Event(el instanceof HTMLSelectElement ? 'change' : 'input', { bubbles: true }));
});

it('每人每日一万字可扩到五万，阻拦过高的基础额度、快捷翻倍和自定义倍数', async () => {
  const target = { ...profile, dailyCharacterQuota: 10_000 };
  services.getSpeechSettings.mockResolvedValue(ok({ environment: 'preview', revision: 4, profiles: [target], canManage: true }));
  services.saveSpeechSettings.mockResolvedValue(ok({}));
  await render();
  await clickStudioButton('环境配置');
  const daily = host.querySelector<HTMLInputElement>('input[min="2000"]')!;
  expect(daily.max).toBe('50000');
  const toggle = host.querySelector<HTMLButtonElement>('[role=switch]')!;
  await input(daily, '50001');
  await clickStudioButton('保存当前环境配置');
  expect(services.saveSpeechSettings).not.toHaveBeenCalled();
  await input(daily, '25001');
  expect(toggle.disabled).toBe(true);
  expect(host.textContent).not.toContain('全员今日翻倍');
  await input(daily, '10000');
  await act(async () => toggle.click());
  await input(host.querySelector('option[value=all]')!.closest('select')!, 'all');
  const factor = host.querySelector('option[value=custom]')!.closest('select')!;
  expect([...factor.options].map(option => option.value)).toEqual(['2', '5', 'custom']);
  await input(factor, 'custom');
  const custom = host.querySelector<HTMLInputElement>('input[min="2"]')!;
  expect(custom.max).toBe('5');
  await input(custom, '6');
  await clickStudioButton('保存当前环境配置');
  expect(services.saveSpeechSettings).not.toHaveBeenCalled();
  await input(factor, '5');
  expect(host.textContent).toContain('每人每天 50,000 字');
  await clickStudioButton('保存当前环境配置');
  expect(services.saveSpeechSettings).toHaveBeenCalledWith(expect.objectContaining({
    profiles: [target], quotaRules: [expect.objectContaining({ expansion: expect.objectContaining({ multiplier: 5 }) })],
  }));
});

it('管理员扩容先选用户，校验保底，允许自定义倍数和独立开启快速创作扣量', async () => {
  const target = { ...profile, protocol: 'doubao-tts', dailyCharacterQuota: 2000 };
  services.getSpeechSettings.mockResolvedValue(ok({ environment: 'preview', revision: 4, profiles: [target], canManage: true,
    quickUsage: [{ profileId: target.id, users: 2, narration: 315, preview: 10 }] }));
  services.saveSpeechSettings.mockResolvedValue(ok({}));
  await render();
  await clickStudioButton('环境配置');
  const switches = host.querySelectorAll<HTMLButtonElement>('[role=switch]');
  expect(switches[0].getAttribute('aria-checked')).toBe('false');
  expect(switches[1].getAttribute('aria-checked')).toBe('false');
  expect(host.textContent).toContain('今日共 2 人，配音 315 字，试听 10 字');
  const daily = host.querySelector<HTMLInputElement>('input[min="2000"]')!;
  await input(daily, '1999');
  await clickStudioButton('保存当前环境配置');
  expect(services.saveSpeechSettings).not.toHaveBeenCalled();
  await input(daily, '2000');
  await act(async () => switches[0].click());
  await clickStudioButton('保存当前环境配置');
  expect(services.saveSpeechSettings).not.toHaveBeenCalled();
  await clickStudioButton('添加使用者');
  await input(host.querySelector('option[value=custom]')!.closest('select')!, 'custom');
  await input(host.querySelector('input[min="2"]')!, '3');
  await input(host.querySelector('option[value="7d"]')!.closest('select')!, '7d');
  await act(async () => switches[1].click());
  expect(host.textContent).toContain('每人每天 6,000 字');
  await clickStudioButton('保存当前环境配置');
  expect(services.saveSpeechSettings).toHaveBeenCalledWith({ revision: 4, profiles: [target], quotaRules: [{
    profileId: target.id, includeQuickCreation: true,
    expansion: expect.objectContaining({ multiplier: 3, scope: 'users', userIds: ['member'], duration: '7d' }),
  }] });
});

it('工作台和历史切换保留原稿，浏览操作不提交生成预设或配置', async () => {
  await render();
  await editStudioText('  原稿保持\n不改写  ');
  await clickStudioButton('历史记录');
  expect(host.querySelector('aside[aria-label="音频详情"]')?.textContent).toContain('产品介绍');
  await clickStudioButton('创作工作台');
  expect(host.querySelector<HTMLTextAreaElement>('textarea[aria-label="需要朗读的文字"]')?.value).toBe('  原稿保持\n不改写  ');
  expect(services.generateSpeech).not.toHaveBeenCalled();
  expect(services.saveSpeechPreset).not.toHaveBeenCalled();
  expect(services.saveSpeechSettings).not.toHaveBeenCalled();
});

it('语音操作只在接入台页头出现，往返配置和创作时稿件保持不变', async () => {
  services.getSpeechSettings.mockResolvedValue(ok({ environment: 'preview', revision: 1, profiles: [profile], canManage: true }));
  const toolbar = document.createElement('header');
  host.before(toolbar);
  try {
    await act(async () => root.render(<MemoryRouter initialEntries={['/mcp-console?tab=speech']}>
      <SpeechPanel refreshToken={0} toolsHost={toolbar} />
    </MemoryRouter>));
    expect(toolbar.querySelectorAll('[aria-label="刷新语音记录"]')).toHaveLength(1);
    expect(host.querySelector('[aria-label="刷新语音记录"]')).toBeNull();
    expect(host.querySelectorAll('.map-btn-primary')).toHaveLength(1);
    expect(host.textContent).not.toContain('请输入需要朗读的文字');
    await editStudioText('保留我的配音原稿');
    await act(async () => toolbar.querySelector<HTMLButtonElement>('.speech-config-button')!.click());
    expect(host.querySelector('.speech-settings')).toBeTruthy();
    await act(async () => [...toolbar.querySelectorAll('button')].find(item => item.textContent === '创作工作台')!.click());
    expect(host.querySelector('textarea')?.value).toBe('保留我的配音原稿');
    expect(services.saveSpeechSettings).not.toHaveBeenCalled();
    expect(services.generateSpeech).not.toHaveBeenCalled();
  } finally { toolbar.remove(); }
});

it('桌面配音历史的当前项和按钮读屏提示随详情切换', async () => {
  const second = { ...completed, id: 'run-2', title: '活动开场' };
  services.listSpeechRuns.mockResolvedValue(ok({ items: [completed, second] }));
  services.getSpeechRun.mockResolvedValue(ok(second));
  await render('/mcp-console?tab=speech&view=history');
  const selected = () => [...host.querySelectorAll('.speech-history-list [aria-current="true"] button')];
  expect(selected()).toHaveLength(1);
  expect(selected()[0].textContent).toContain('产品介绍');
  expect(selected()[0].textContent).toContain('当前选中');
  await clickStudioButton('活动开场');
  expect(selected()).toHaveLength(1);
  expect(selected()[0].textContent).toContain('活动开场');
  expect(host.querySelector('#speech-run-run-1')?.textContent).not.toContain('当前选中');
  expect(host.querySelector('.speech-detail')?.textContent).toContain('音频：活动开场');
});

it('历史筛选隐藏不匹配的音频详情，清空后恢复深链任务', async () => {
  services.getSpeechRun.mockResolvedValue(ok(completed));
  await render('/mcp-console?tab=speech&run=run-1');
  const filter = host.querySelector<HTMLSelectElement>('select[aria-label="任务状态"]')!;
  const change = (status: string) => act(async () => {
    filter.value = status;
    filter.dispatchEvent(new Event('change', { bubbles: true }));
  });
  await change('failed');
  expect(host.textContent).toContain('没有匹配的语音任务');
  expect(host.textContent).not.toContain('音频：产品介绍');
  await change('');
  expect(host.textContent).toContain('音频：产品介绍');
});

it.each([
  { width: 375, status: 'completed', expected: '音频：产品介绍' },
  { width: 820, status: 'failed', expected: '合成失败，请重试' },
])('窄屏 $width 下筛选生成中任务，状态变成 $status 后仍显示详情，返回时保留筛选', async ({ width, status, expected }) => {
  vi.useFakeTimers();
  const originalWidth = window.innerWidth;
  const generating = { ...completed, stage: '合成中', status: 'generating', audioUrl: undefined, assetId: undefined };
  const result = status === 'completed' ? completed : { ...generating, status, errorMessage: expected };
  services.listSpeechRuns.mockResolvedValue(ok({ items: [generating] }));
  services.getSpeechRun.mockResolvedValue(ok(generating));
  try {
    window.innerWidth = width;
    window.dispatchEvent(new Event('resize'));
    await render('/mcp-console?tab=speech&view=history');
    const filter = host.querySelector<HTMLSelectElement>('select[aria-label="任务状态"]')!;
    await act(async () => {
      filter.value = 'generating';
      filter.dispatchEvent(new Event('change', { bubbles: true }));
    });
    await clickStudioButton('产品介绍');
    expect(host.querySelector('.speech-library')).toBeNull();
    expect(host.querySelector('.speech-detail')?.textContent).toContain('合成中');
    services.listSpeechRuns.mockResolvedValue(ok({ items: [result] }));
    services.getSpeechRun.mockResolvedValue(ok(result));
    await act(async () => vi.advanceTimersByTime(4000));
    expect(host.querySelector('.speech-detail')?.textContent).toContain(expected);
    await clickStudioButton('历史记录');
    expect(host.querySelector<HTMLSelectElement>('select[aria-label="任务状态"]')?.value).toBe('generating');
    expect(host.textContent).toContain('没有匹配的语音任务');
  } finally {
    await act(async () => { window.innerWidth = originalWidth; window.dispatchEvent(new Event('resize')); });
  }
});

it('普通用户从环境配置深链进入时仍可创作且看不到管理操作', async () => {
  await render('/mcp-console?tab=speech&view=settings');
  expect(host.querySelector('textarea[aria-label="需要朗读的文字"]')).toBeTruthy();
  expect(host.querySelector('.speech-settings, .speech-config-button')).toBeNull();
  expect(services.saveSpeechSettings).not.toHaveBeenCalled();
});

it.each([375, 820])('窄屏 %i 的键盘顺序与稿件、声音设置、生成、最近生成的视觉顺序一致', async width => {
  const originalWidth = window.innerWidth;
  try {
    window.innerWidth = width;
    window.dispatchEvent(new Event('resize'));
    await render();
    await editStudioText('测试焦点顺序');
    const controls = () => [...host.querySelectorAll('.speech-workspace :is(button, input, textarea, select):enabled')];
    const index = (selector: string) => controls().indexOf(host.querySelector(selector)!);
    const toggle = host.querySelector<HTMLButtonElement>('.speech-voice-toggle')!;
    expect(controls()[index('.speech-script-editor textarea') + 1]).toBe(toggle);
    expect(controls()[controls().indexOf(toggle) + 1]).toBe(host.querySelector('.speech-generate-button'));
    await act(async () => toggle.click());
    expect(index('[aria-label="音色"]')).toBeGreaterThan(index('.speech-script-editor textarea'));
    expect(index('.speech-generate-button')).toBeGreaterThan(index('[aria-label="音色"]'));
    expect(index('.speech-recent button')).toBeGreaterThan(index('.speech-generate-button'));
  } finally {
    await act(async () => { window.innerWidth = originalWidth; window.dispatchEvent(new Event('resize')); });
  }
});

it('手机收起声音参数后仍能看到所选音色并直接生成', async () => {
  const width = window.innerWidth;
  const resize = (next: number) => act(async () => {
    window.innerWidth = next;
    window.dispatchEvent(new Event('resize'));
  });
  try {
    await resize(375);
    await render();
    const toggle = host.querySelector<HTMLButtonElement>('.speech-voice-toggle')!;
    expect(toggle.textContent).toContain('女声A');
    expect(host.querySelector('[aria-label="音色"]')).toBeNull();
    await act(async () => toggle.click());
    expect(host.querySelector<HTMLSelectElement>('[aria-label="音色"]')?.value).toBe('a');
    await act(async () => toggle.click());
    await editStudioText('手机配音');
    expect(host.querySelector<HTMLButtonElement>('.speech-generate-button')?.disabled).toBe(false);
    await act(async () => host.querySelector<HTMLButtonElement>('[aria-label="更多语音操作"]')!.click());
    expect(document.querySelector('.speech-mobile-tools')?.textContent).toContain('历史记录');
    expect(services.generateSpeech).not.toHaveBeenCalled();
  } finally { await resize(width); }
});

it('手机从预设音色清单进入手动配置时回到页头，编辑表单时不跳动', async () => {
  const width = window.innerWidth;
  const toolbar = document.createElement('header');
  toolbar.scrollIntoView = vi.fn();
  host.before(toolbar);
  services.getSpeechCapabilities.mockResolvedValue(ok({ environment: 'preview', profiles: [] }));
  services.getSpeechSettings.mockResolvedValue(ok({ environment: 'preview', revision: 0, profiles: [], canManage: true, starter: profile }));
  try {
    window.innerWidth = 375;
    window.dispatchEvent(new Event('resize'));
    await act(async () => root.render(<MemoryRouter initialEntries={['/mcp-console?tab=speech&view=settings']}>
      <SpeechPanel refreshToken={0} toolsHost={toolbar} />
    </MemoryRouter>));
    await act(async () => host.querySelector('summary')!.click());
    vi.mocked(toolbar.scrollIntoView).mockClear();
    await clickStudioButton('手动配置');
    expect(host.querySelector('.speech-settings')).toBeTruthy();
    expect(toolbar.scrollIntoView).toHaveBeenCalledTimes(1);
    await act(async () => host.querySelector<HTMLButtonElement>('[role="switch"]')!.click());
    expect(toolbar.scrollIntoView).toHaveBeenCalledTimes(1);
    expect(services.saveSpeechSettings).not.toHaveBeenCalled();
  } finally {
    toolbar.remove();
    await act(async () => { window.innerWidth = width; window.dispatchEvent(new Event('resize')); });
  }
});

it('没有可用能力时仍能进入已有历史，普通用户没有环境管理入口', async () => {
  services.getSpeechCapabilities.mockResolvedValue(ok({ environment: 'preview', profiles: [] }));
  services.getSpeechSettings.mockResolvedValue(ok({ environment: 'preview', revision: 1, profiles: [], canManage: false }));
  await render();
  expect(host.textContent).toContain('当前环境尚未配置语音能力');
  expect([...host.querySelectorAll('button')].some(item => item.textContent === '环境配置')).toBe(false);
  await clickStudioButton('历史记录');
  expect(host.querySelector('aside[aria-label="音频详情"]')?.textContent).toContain('产品介绍');
  expect(services.generateSpeech).not.toHaveBeenCalled();
});

it('只有管理员能打开环境配置，单纯打开不保存', async () => {
  services.getSpeechSettings.mockResolvedValue(ok({ environment: 'preview', revision: 1, profiles: [profile], canManage: true }));
  await render();
  await clickStudioButton('环境配置');
  expect(host.textContent).toContain('管理当前环境的语音能力');
  expect(services.saveSpeechSettings).not.toHaveBeenCalled();
});

it('只有MP3且没有特性时不伪造情绪或声音指令', async () => {
  services.getSpeechCapabilities.mockResolvedValue(ok({ environment: 'preview', profiles: [{ ...profile, supportsInstructions: false, supportsEmotion: false }] }));
  await render();
  expect(host.querySelector('aside[aria-label="声音设置"]')?.textContent).toContain('MP3');
  expect(host.querySelector('select[aria-label="情绪（可选）"]')).toBeNull();
  expect(host.querySelector('textarea[aria-label="声音指令（可选）"]')).toBeNull();
  expect(services.generateSpeech).not.toHaveBeenCalled();
});

it('选择声音预设保留原稿并正确回填音色', async () => {
  services.getSpeechCapabilities.mockResolvedValue(ok({ environment: 'preview', profiles: [{ ...profile, voices: [...profile.voices, { id: 'b', name: '另一音色', languages: ['zh'] }] }] }));
  services.listSpeechPresets.mockResolvedValue(ok({ items: [{ id: 'preset-1', name: '常用声音', profileId: profile.id, profileRevision: 1, revision: 1, voiceId: 'b', format: 'mp3', speed: 1 }] }));
  await render();
  await editStudioText('保留原稿');
  const select = [...host.querySelectorAll('label')].find(label => label.textContent?.startsWith('我的声音预设'))!.querySelector('select')!;
  await act(async () => { select.value = 'preset-1'; select.dispatchEvent(new Event('change', { bubbles: true })); });
  expect(host.querySelector<HTMLTextAreaElement>('textarea[aria-label="需要朗读的文字"]')?.value).toBe('保留原稿');
  expect(host.querySelector<HTMLSelectElement>('select[aria-label="音色"]')?.value).toBe('b');
});

it('清空能力不崩溃或丢原稿，并禁止生成', async () => {
  await render();
  await editStudioText('保留原稿');
  const select = host.querySelector<HTMLSelectElement>('select[aria-label="语音能力"]')!;
  await act(async () => { select.value = ''; select.dispatchEvent(new Event('change', { bubbles: true })); });
  expect(host.querySelector<HTMLTextAreaElement>('textarea[aria-label="需要朗读的文字"]')?.value).toBe('保留原稿');
  expect(host.textContent).toContain('请先选择当前环境中的语音能力');
});

it.each(['queued', 'failed', 'unknown'] as const)('历史只有%s任务时不宣称已有成品同步资产', async status => {
  services.listSpeechRuns.mockResolvedValue(ok({ items: [{ ...completed, status, assetId: undefined, audioUrl: undefined }] }));
  await render('/mcp-console?tab=speech&view=history');
  expect(host.textContent).not.toContain('成品已同步到我的资产');
  expect(services.generateSpeech).not.toHaveBeenCalled();
});

it('目标深链404时不以另一任务冒充详情', async () => {
  services.getSpeechRun.mockResolvedValue(fail('RUN_NOT_FOUND', '目标任务不存在或不可访问。'));
  await render('/mcp-console?tab=speech&run=not-owned');
  expect(host.textContent).toContain('目标任务不存在或不可访问');
  const details = host.querySelector('aside[aria-label="音频详情"]')!;
  expect(details.textContent).not.toContain(completed.text);
  expect(details.querySelector('audio')).toBeNull();
});

it('现有环境可以添加已核对的小何线路，保留旧默认且不会自动生成', async () => {
  const next = { ...profile, id: 'v3', name: '小何3.0', protocol: 'doubao-tts', modelPoolId: 'pool3', revision: 0,
    isDefault: false, defaultVoiceId: 'x3', voices: [{ id: 'x3', name: '小何3.0', languages: ['zh'] }] };
  services.getSpeechSettings.mockResolvedValue(ok({ environment: 'preview', revision: 7, profiles: [profile],
    canManage: true, additionalStarters: [next], modelPools: [{ id: 'pool3', name: '高音质配音' }] }));
  services.saveSpeechSettings.mockResolvedValue(ok({}));
  await render();
  await clickStudioButton('环境配置');
  await clickStudioButton('添加小何3.0');
  expect(host.textContent).not.toContain('添加小何3.0');
  expect(services.saveSpeechSettings).not.toHaveBeenCalled();
  await clickStudioButton('保存当前环境配置');
  expect(services.saveSpeechSettings).toHaveBeenCalledWith({ revision: 7, profiles: [profile, next], quotaRules: [] });
  expect(services.generateSpeech).not.toHaveBeenCalled();
});
