// @vitest-environment jsdom
import { act, type ReactNode } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { MemoryRouter } from 'react-router-dom';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ok, fail } from '@/types/api';
import { SpeechPanel } from '../SpeechPanel';
import { copyToClipboard } from '../clipboard';
import type { SpeechProfile, SpeechRun } from '@/services/contracts/mcpSpeech';

const services = vi.hoisted(() => ({
  getSpeechCapabilities: vi.fn(),
  getSpeechRun: vi.fn(),
  listSpeechRuns: vi.fn(),
  listSpeechPresets: vi.fn(),
  getSpeechSettings: vi.fn(),
  generateSpeech: vi.fn(),
  saveSpeechPreset: vi.fn(),
  saveSpeechSettings: vi.fn(),
  setSpeechTodayBoost: vi.fn(),
}));
vi.mock('@/services/real/mcpSpeech', () => services);
vi.mock('../clipboard', () => ({ copyToClipboard: vi.fn().mockResolvedValue(true) }));
const openGateway = vi.hoisted(() => vi.fn());
vi.mock('@/lib/openLlmGateway', () => ({ openLlmGateway: openGateway }));
vi.mock('@/components/UserSearchSelect', () => ({
  UserSearchSelect: ({ onChange, value }: { onChange: (id: string) => void; value: string }) =>
    <button onClick={() => onChange(value ? '' : 'member')}>{value || '添加使用者'}</button>,
}));
vi.mock('@/stores/authStore', () => ({
  useAuthStore: (select: (state: unknown) => unknown) => select({ user: { userId: 'user-1', displayName: '小何' } }),
}));
vi.mock('@/components/assets/AudioAssetPlayer', () => ({
  AudioAssetPlayer: ({ title, actions }: { title: string; actions?: ReactNode }) => (
    <div>音频：{title}{actions}</div>
  ),
}));
vi.mock('@/lib/toast', () => ({ toast: { success: vi.fn(), error: vi.fn() } }));
vi.mock('@/components/ui/VideoLoader', () => ({ MapSectionLoader: ({ text }: { text: string }) => <div>{text}</div>, MapSpinner: () => <span aria-label="正在处理" /> }));
vi.mock('@/components/ui/RelativeTime', () => ({ RelativeTime: () => <span>刚刚</span> }));

const profile: SpeechProfile = {
  id: 'openai-profile', name: '声音指令模型', protocol: 'openai', model: 'test-tts', modelPoolId: 'test-pool',
  revision: 1, enabled: true, available: true, isDefault: true, maxTextChars: 1000,
  voices: [{ id: 'a', name: '女声A', languages: ['zh'] }],
  formats: ['mp3'], supportsInstructions: true, supportsEmotion: false, emotions: [],
  minSpeed: 0.5, maxSpeed: 2, defaultVoiceId: 'a', defaultFormat: 'mp3', dailyCharacterQuota: 20000, maxConcurrentRuns: 2,
};
const doubaoProfile: SpeechProfile = {
  ...profile, id: 'doubao-profile', name: '豆包配音', protocol: 'doubao-tts', isDefault: false,
  supportsInstructions: false, supportsEmotion: true, emotions: ['happy'],
  defaultVoiceId: 'wanwan',
  voices: [
    { id: 'wanwan', name: '湾湾小何', languages: ['zh'], description: '带台湾腔的轻快女声' },
    { id: 'yuanbo', name: '渊博小叔', languages: ['zh'], description: '沉稳的成熟男声' },
    { id: 'sisi', name: '爽快思思', languages: ['zh', 'en'], description: '爽利明快' },
  ],
};
const completed: SpeechRun = {
  id: 'run-1', title: '产品介绍', status: 'completed', stage: '已完成', text: '欢迎使用MAP',
  profileId: profile.id, profileName: profile.name, voiceId: 'a', format: 'mp3', speed: 1,
  createdAt: '2026-11-06T00:00:00Z', updatedAt: '2026-11-06T00:00:00Z',
  assetId: 'asset-1', audioUrl: '/api/mcp-speech/runs/run-1/audio',
};

let root: Root;
let host: HTMLDivElement;

beforeEach(() => {
  Object.values(services).forEach(mock => mock.mockReset());
  vi.mocked(copyToClipboard).mockClear();
  if (typeof globalThis.ResizeObserver === 'undefined') {
    globalThis.ResizeObserver = class {
      observe() {}
      unobserve() {}
      disconnect() {}
    };
  }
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

const render = (path = '/mcp-console?tab=speech') => act(async () => root.render(
  <MemoryRouter initialEntries={[path]}>
    <SpeechPanel refreshToken={0} endpointUrl="https://map.example.test/api/mcp" />
  </MemoryRouter>,
));

const editStudioText = async (text: string) => {
  const textarea = host.querySelector<HTMLTextAreaElement>('textarea[aria-label="需要朗读的文字"]')!;
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!.call(textarea, text);
    textarea.dispatchEvent(new Event('input', { bubbles: true }));
  });
};

const clickStudioButton = async (prefix: string) => act(async () => {
  const button = [...host.querySelectorAll('button')].find(item =>
    item.textContent?.includes(prefix) || item.getAttribute('aria-label')?.includes(prefix),
  );
  expect(button, `按钮“${prefix}”应存在`).toBeTruthy();
  button!.click();
});

describe('单页语音创作工作台', () => {
  it('同屏同时展示创作区、音频播放器和资产入口，普通用户不显示管理配置', async () => {
    await render();
    expect(host.textContent).toContain('当前环境：preview');
    expect(host.querySelector('textarea[aria-label="需要朗读的文字"]')).not.toBeNull();
    expect(host.querySelector('aside[aria-label="生成结果"]')?.textContent).toContain('产品介绍');
    expect(host.textContent).toContain('音频：产品介绍');
    expect(host.querySelector('a[href="/my-assets?tab=audio"]')).not.toBeNull();
    expect(host.textContent).not.toContain('音色设置');
    expect(host.textContent).not.toContain('语音临时扩容');
  });

  it.each(['ctrlKey', 'metaKey'] as const)('朗读稿保留回车换行，%s 加回车仍能生成', async modifier => {
    services.generateSpeech.mockResolvedValue(ok(completed));
    await render();
    const field = host.querySelector<HTMLTextAreaElement>('textarea[aria-label="需要朗读的文字"]')!;
    expect(field.placeholder).toBe('输入或粘贴朗读稿');
    expect(field.getAttribute('aria-keyshortcuts')).toBe('Control+Enter Meta+Enter');
    await editStudioText('第一行');
    const newline = new KeyboardEvent('keydown', { bubbles: true, cancelable: true, key: 'Enter' });
    await act(async () => { field.dispatchEvent(newline); });
    expect(newline.defaultPrevented).toBe(false);
    expect(services.generateSpeech).not.toHaveBeenCalled();
    await editStudioText('第一行\n第二行');
    await act(async () => {
      field.dispatchEvent(new KeyboardEvent('keydown', { bubbles: true, key: 'Enter', [modifier]: true }));
    });
    expect(services.generateSpeech).toHaveBeenCalledTimes(1);
    expect(services.generateSpeech.mock.calls[0][0].text).toBe('第一行\n第二行');
  });

  it('跨能力统一汇总全部音色，选择其他能力的音色自动联动能力参数且不丢原文', async () => {
    services.getSpeechCapabilities.mockResolvedValue(ok({ environment: 'preview', profiles: [profile, doubaoProfile] }));
    await render();
    await editStudioText('保持我的朗读稿不动');
    expect(host.textContent).toContain('4 音色');
    await clickStudioButton('全部音色（4）');
    const searchInput = host.querySelector<HTMLInputElement>('input[aria-label="搜索音色"]')!;
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(searchInput, '渊博');
      searchInput.dispatchEvent(new Event('input', { bubbles: true }));
    });
    expect(host.textContent).toContain('渊博小叔');
    expect(host.textContent).not.toContain('爽快思思');
    await clickStudioButton('渊博小叔');
    // 自动切到 doubaoProfile，打开朗读参数浮层可见情绪下拉框，保留原稿
    await clickStudioButton('朗读参数设置');
    expect(host.querySelector('select[aria-label="情绪（可选）"]')).not.toBeNull();
    expect(host.querySelector<HTMLTextAreaElement>('textarea[aria-label="需要朗读的文字"]')?.value).toBe('保持我的朗读稿不动');
  });

  it('点击「生成语音」后留在同页展示进度与结果，绝不跳页，且重试沿用 clientRequestId', async () => {
    services.generateSpeech
      .mockResolvedValueOnce(fail('UNCERTAIN', '提交结果待确认'))
      .mockResolvedValueOnce(ok({ ...completed, id: 'run-new', title: '新配音', status: 'queued' }));
    await render();
    await editStudioText('  原文保持不变\n继续朗读  ');
    await clickStudioButton('生成语音');
    await clickStudioButton('生成语音');
    expect(services.generateSpeech).toHaveBeenCalledTimes(2);
    const first = services.generateSpeech.mock.calls[0][0];
    const second = services.generateSpeech.mock.calls[1][0];
    expect(first).toMatchObject({ text: '  原文保持不变\n继续朗读  ', profileId: profile.id, profileRevision: 1, voiceId: 'a' });
    expect(first.clientRequestId).toBeTruthy();
    expect(second.clientRequestId).toBe(first.clientRequestId);
    // 提交后创作输入框仍在同屏，无需返回
    expect(host.querySelector('textarea[aria-label="需要朗读的文字"]')).not.toBeNull();
  });

  it('「让智能体配音」锚定气泡只提供纯按钮复制参数化指令，无代码块', async () => {
    await render();
    await clickStudioButton('让智能体配音');
    const popover = host.querySelector('[role="dialog"][aria-label="让智能体配音"]');
    expect(popover).not.toBeNull();
    expect(popover!.querySelector('pre')).toBeNull();
    const copyBtns = [...popover!.querySelectorAll('button')].filter(b => b.textContent?.includes('复制指令'));
    expect(copyBtns).toHaveLength(3);
    await act(async () => copyBtns[0].click());
    const copied = vi.mocked(copyToClipboard).mock.calls[0][0];
    expect(copied).toContain('read https://map.example.test/api/official-skills/map-agent/SKILL.md?task=tts');
  });

  it.each([['per_call', '按次计费'], ['per_million_tokens', '按百万 Token 计费']])('展开详情按任务归属和价格快照展示 %s', async (billingMode, label) => {
    services.listSpeechRuns.mockResolvedValue(ok({ items: [{ ...completed, userId: 'user-1', usageSourceName: 'MCP · 语音合成', billingMode }] }));
    await render();
    await clickStudioButton('查看原文与详情');
    const detail = host.querySelector('.speech-detail-metadata')!.textContent;
    expect(detail).toContain('使用者小何');
    expect(detail).toContain('使用来源MCP · 语音合成');
    expect(detail).toContain('计费模式' + label);
  });

  it('旧记录缺少计价和归属时不根据字数或当前登录人代填', async () => {
    services.listSpeechRuns.mockResolvedValue(ok({ items: [{ ...completed, characterCount: 7 }] }));
    await render();
    await clickStudioButton('查看原文与详情');
    expect(host.querySelector('.speech-detail-metadata')!.textContent).not.toMatch(/使用者|小何|计费模式|免费/);
  });

  it('能力不可用时仍保留结果列表，明确显示失败原因并禁用生成按钮', async () => {
    services.getSpeechCapabilities.mockResolvedValue(ok({
      environment: 'preview',
      profiles: [{ ...profile, available: false, unavailableReason: '当前模型池尚未配置，请联系管理员。' }],
    }));
    await render();
    expect(host.textContent).toContain('当前模型池尚未配置');
    expect(host.textContent).toContain('产品介绍');
    expect(host.querySelector<HTMLButtonElement>('.ai-composer button[aria-label="生成语音"]')?.disabled).toBe(true);
  });

  it('历史查询失败不显示误导性的无成品空态', async () => {
    services.listSpeechRuns.mockResolvedValue(fail('UNAVAILABLE', '历史查询失败，请刷新重试。'));
    await render();
    expect(host.textContent).toContain('历史查询失败');
    expect(host.textContent).not.toContain('还没有语音成品');
  });

  it('上游结果不明时停止自动轮询，重填按钮不可用', async () => {
    vi.useFakeTimers();
    services.listSpeechRuns.mockResolvedValue(ok({ items: [{ ...completed, status: 'unknown', audioUrl: undefined, assetId: undefined }] }));
    await render();
    await act(async () => vi.advanceTimersByTime(15000));
    expect(services.listSpeechRuns).toHaveBeenCalledTimes(1);
    expect(host.textContent).toContain('结果待核查');
    const repeatBtn = [...host.querySelectorAll('button')].find(button => button.textContent?.includes('重填')) as HTMLButtonElement;
    expect(repeatBtn.disabled).toBe(true);
  });

  it('调用记录深链能读取并高亮展开不在最近列表中的指定任务', async () => {
    services.listSpeechRuns.mockResolvedValue(ok({ items: [] }));
    services.getSpeechRun.mockResolvedValue(ok(completed));
    await render('/mcp-console?tab=speech&run=run-1');
    expect(services.getSpeechRun).toHaveBeenCalledWith('run-1');
    expect(host.querySelector('#speech-run-run-1')?.getAttribute('data-focused')).toBe('true');
    expect(host.querySelector('#speech-run-run-1')?.textContent).toContain('欢迎使用MAP');
  });

  it('目标深链 404 时明确报错且不冒充其他任务', async () => {
    services.listSpeechRuns.mockResolvedValue(ok({ items: [] }));
    services.getSpeechRun.mockResolvedValue(fail('RUN_NOT_FOUND', '目标任务不存在或不可访问。'));
    await render('/mcp-console?tab=speech&run=missing');
    expect(host.textContent).toContain('目标任务不存在或不可访问');
  });

  it('生成中持续刷新，拿到成品后停止轮询', async () => {
    vi.useFakeTimers();
    services.listSpeechRuns
      .mockResolvedValueOnce(ok({ items: [{ ...completed, status: 'generating', audioUrl: undefined, assetId: undefined }] }))
      .mockResolvedValue(ok({ items: [completed] }));
    await render();
    await act(async () => vi.advanceTimersByTime(4000));
    expect(services.listSpeechRuns).toHaveBeenCalledTimes(2);
    expect(host.textContent).toContain('音频：产品介绍');
    expect(host.textContent).not.toContain('正在生成');
    await act(async () => vi.advanceTimersByTime(12000));
    expect(services.listSpeechRuns).toHaveBeenCalledTimes(2);
  });

  it('旧预设只有在用户明确载入最新配置后才更新绑定', async () => {
    services.listSpeechPresets.mockResolvedValue(ok({
      items: [{ id: 'old-preset', name: '旧声音', profileId: profile.id, profileRevision: 0, revision: 1, voiceId: 'a', format: 'mp3', speed: 1 }],
    }));
    await render();
    await clickStudioButton('全部音色（1）');
    await clickStudioButton('我的预设');
    await clickStudioButton('旧声音');
    expect(host.textContent).toContain('原声音配置已更新');
    await clickStudioButton('载入最新声音配置');
    expect(host.textContent).not.toContain('原声音配置已更新');
  });

  it('普通用户看见自己的额度及分段计费提示，超额时禁止生成', async () => {
    services.getSpeechCapabilities.mockResolvedValue(ok({
      environment: 'preview',
      profiles: [{
        ...profile, maxTextChars: 1000, maxRequestChars: 16000, dailyCharacterQuota: 4000,
        quota: { base: 2000, daily: 4000, used: 200, remaining: 3800, resetsAt: new Date(Date.now() + 3600000).toISOString(), includeQuickCreation: false, quickCreationCharacters: 0, previewCharacters: 0 },
      }],
    }));
    await render();
    await editStudioText('甲'.repeat(2099) + '𠀀');
    expect(host.textContent).toContain('今日已用 200 字');
    expect(host.textContent).toContain('剩余 3,800 字');
    expect(host.textContent).toContain('自动分 3 段');
    expect(host.querySelector<HTMLButtonElement>('.ai-composer button[aria-label="生成语音"]')!.disabled).toBe(false);
    await editStudioText('甲'.repeat(3801));
    expect(host.textContent).toContain('还差 1 字');
    expect(host.querySelector('.ai-composer button[aria-label="生成语音"]')).toBeNull();
  });

  it('管理员可一键启用空环境、今日翻倍并进入环境配置', async () => {
    const starter = { ...profile, protocol: 'doubao-tts', voices: [{ id: 'a', name: '湾湾小何', languages: ['zh'] }] };
    const initial = { environment: 'preview', revision: 0, profiles: [], canManage: true, starter };
    services.getSpeechCapabilities
      .mockResolvedValueOnce(ok({ environment: 'preview', profiles: [] }))
      .mockResolvedValue(ok({ environment: 'preview', profiles: [starter] }));
    services.getSpeechSettings
      .mockResolvedValueOnce(ok(initial))
      .mockResolvedValue(ok({ ...initial, revision: 1, profiles: [starter], starter: null }));
    services.saveSpeechSettings.mockResolvedValue(ok({}));
    await render();
    expect(host.textContent).toContain('一键启用豆包配音');
    await clickStudioButton('一键启用豆包配音');
    expect(services.saveSpeechSettings).toHaveBeenCalledWith({ revision: 0, profiles: [starter], quotaRules: [] });
    expect(host.querySelector('textarea[aria-label="需要朗读的文字"]')).not.toBeNull();
  });

  it('管理员在音色设置与语音临时扩容间往返保留原稿', async () => {
    services.getSpeechSettings.mockResolvedValue(ok({ environment: 'preview', revision: 1, profiles: [profile], canManage: true }));
    await render();
    await editStudioText('保留我的配音原稿');
    await clickStudioButton('音色设置');
    expect(host.querySelector('.speech-settings')).toBeTruthy();
    await clickStudioButton('语音临时扩容');
    expect(openGateway).toHaveBeenCalledWith('/logs?speechRate=1', { newTab: true });
    await clickStudioButton('返回语音创作');
    expect(host.querySelector('textarea')?.value).toBe('保留我的配音原稿');
  });

  it('选音色、朗读参数与让智能体配音三个浮层严格互斥，聚焦文本框自动收起', async () => {
    services.getSpeechCapabilities.mockResolvedValue(ok({ environment: 'preview', profiles: [profile, doubaoProfile] }));
    await render();

    await clickStudioButton('全部音色（4）');
    expect(host.querySelector('[aria-label="全部音色目录"]')).not.toBeNull();
    expect(host.querySelector('[aria-label="朗读参数"]')).toBeNull();
    expect(host.querySelector('[role="dialog"][aria-label="让智能体配音"]')).toBeNull();

    await clickStudioButton('朗读参数设置');
    expect(host.querySelector('[aria-label="朗读参数"]')).not.toBeNull();
    expect(host.querySelector('[aria-label="全部音色目录"]')).toBeNull();
    expect(host.querySelector('[role="dialog"][aria-label="让智能体配音"]')).toBeNull();
    expect(host.querySelector('[aria-label="语速"]')?.textContent).toContain('0.7×');
    expect(host.querySelector('[aria-label="语速"]')?.textContent).not.toContain('0.70×');

    await clickStudioButton('让智能体配音');
    expect(host.querySelector('[role="dialog"][aria-label="让智能体配音"]')).not.toBeNull();
    expect(host.querySelector('[aria-label="朗读参数"]')).toBeNull();
    expect(host.querySelector('[aria-label="全部音色目录"]')).toBeNull();

    await clickStudioButton('全部音色（4）');
    expect(host.querySelector('[aria-label="全部音色目录"]')).not.toBeNull();
    expect(host.querySelector('[role="dialog"][aria-label="让智能体配音"]')).toBeNull();

    const textarea = host.querySelector<HTMLTextAreaElement>('textarea[aria-label="需要朗读的文字"]')!;
    await act(async () => { textarea.focus(); });
    expect(host.querySelector('[aria-label="全部音色目录"]')).toBeNull();
  });
});
