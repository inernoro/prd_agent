// @vitest-environment jsdom
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { expect, it, vi } from 'vitest';
import { createQuickCreationRun, getQuickCreationNarration, sampleQuickCreationNarration } from '@/services/real/quickCreation';
import { quickVideoJobLabel, QuickVideoLauncher } from './QuickVideoLauncher';

it('网页托管和知识库的已暂停任务不显示预计完成时间', () => {
  const job = { runId: 'film', linked: false, expectedAt: new Date(Date.now() + 60000).toISOString() };
  expect(quickVideoJobLabel({ ...job, status: 'paused' })).toBe('视频已暂停 · 点开继续');
  expect(quickVideoJobLabel({ ...job, status: 'running' })).toContain('正在生成视频');
});

const emergence = vi.hoisted(() => ({ bySite: vi.fn(), byEntry: vi.fn(), makeWork: vi.fn() }));
vi.mock('@/services', () => ({ getEmergenceHandoffBySite: emergence.bySite, getEmergenceHandoffByEntry: emergence.byEntry, makeEmergenceWork: emergence.makeWork }));
vi.mock('@/hooks/useBreakpoint', () => ({ useBreakpoint: () => ({ isMobile: false }) }));
vi.mock('@/services/real/quickCreation', () => {
  const recommendation = { templateId: 'sketchnote', name: '视觉笔记', posterUrl: '', reason: '文档适用' };
  const makeTemplate = (id: string, name: string) => ({ id, name, nameEn: id, categoryId: '01',
    posterUrl: '', line: '', film: '', promptRef: '', durationSec: 60 });
  return {
    getQuickCreationSourceDefaults: vi.fn(async () => ({ success: true, data: {
      source: { kind: 'site', id: 'source', title: '原始文档' }, contentHash: 'source-hash', chars: 350,
      styles: [recommendation], aspect: 'landscape',
      estimate: { choice: 'auto', targetSec: 60, autoSec: 60, scenes: 4, generateMin: [8, 12],
        basis: '', trialDefault: false, trialMin: [3, 6] },
    } })),
    listQuickCreationTemplates: vi.fn(async () => ({ success: true, data: {
      items: [makeTemplate('sketchnote', '视觉笔记'), makeTemplate('ink', '中国水墨')],
      categories: [{ id: '01', name: '手绘', nameEn: 'Drawn' }],
    } })),
    getQuickCreationNarration: vi.fn(async () => ({ success: true, data: { options: {
      profileId: 'doubao', profileRevision: 3, defaultVoiceId: 'brayan', minSpeed: 0.8, maxSpeed: 1.4,
      quota: { base: 2000, daily: 2000, used: 0, remaining: 2000, includeQuickCreation: false,
        resetsAt: '2026-12-20T00:00:00Z', quickCreationCharacters: 0, previewCharacters: 0 },
      voices: [{ id: 'brayan', name: '少年梓辛' }, { id: 'xiaohe', name: '湾湾小何', recommended: true }],
    } } })),
    sampleQuickCreationNarration: vi.fn(async () => ({ success: true, data: { mime: 'audio/mpeg', audio: 'AQ==' } })),
    createQuickCreationRun: vi.fn(async () => ({ success: true, data: { runId: 'test-run' } })),
  };
});

it('等音色就绪后提交，试听所选配音，并在配置更新后保留选择重试', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  const host = document.createElement('div');
  document.body.append(host);
  const root = createRoot(host);
  const started = vi.fn();
  const narrationApi = vi.mocked(getQuickCreationNarration);
  const readOptions = narrationApi.getMockImplementation()!;
  let releaseOptions!: () => void;
  const waitingForOptions = new Promise<void>(resolve => { releaseOptions = resolve; });
  narrationApi.mockImplementationOnce(async (...args) => {
    await waitingForOptions;
    return readOptions(...args);
  });
  const button = (label: string) => [...document.querySelectorAll('button')].find(item => item.textContent?.includes(label));
  try {
    await act(async () => root.render(<QuickVideoLauncher source={{ kind: 'site', id: 'source' }} onClose={vi.fn()} onStarted={started} />));
    expect(button('开始生成')?.disabled).toBe(true);
    expect(createQuickCreationRun).not.toHaveBeenCalled();
    await act(async () => releaseOptions());
    expect(button('中国水墨')).toBeUndefined();
    await act(async () => button('全部 2 种风格')!.click());
    await act(async () => button('中国水墨')!.click());
    expect(document.body.textContent).toContain('已勾选 中国水墨');
    expect(button('开始生成')).toBeUndefined();
    await act(async () => button('取消')!.click());
    expect(document.body.textContent).toContain('当前风格 · 视觉笔记');
    await act(async () => button('全部 2 种风格')!.click());
    await act(async () => button('中国水墨')!.click());
    await act(async () => button('确定风格')!.click());
    expect(document.body.textContent).toContain('当前风格 · 中国水墨');

    const voice = document.querySelector<HTMLSelectElement>('[data-qc="narration-settings"] select')!;
    expect(voice.options).toHaveLength(2);
    expect(voice.value).toBe(JSON.stringify(['doubao', 'xiaohe']));
    const chosen = { profileId: 'doubao', profileRevision: 3, voiceId: 'brayan', speed: 1 };
    await act(async () => {
      voice.value = JSON.stringify(['doubao', 'brayan']);
      voice.dispatchEvent(new Event('change', { bubbles: true }));
    });
    const twoMinutes = button('约 2 分钟')!;
    await act(async () => twoMinutes.click());
    expect(twoMinutes.getAttribute('aria-checked')).toBe('true');

    expect(document.body.textContent).toContain('配音和试听仅统计字数');
    narrationApi.mockImplementationOnce(async (...args) => {
      const result = await readOptions(...args);
      if (!result.success || !result.data.options?.quota) return result;
      const fresh = { ...result.data.options.quota, includeQuickCreation: true, used: 28, remaining: 1972, previewCharacters: 28 };
      return { ...result, data: { options: { ...result.data.options, quota: fresh } } };
    });
    await act(async () => button('试听')!.click());
    expect(document.body.textContent).toContain('今日已用 28 字，剩余 1,972 字');
    expect(sampleQuickCreationNarration).toHaveBeenCalledWith(chosen);
    expect(document.querySelector('audio[aria-label="配音试听"]')).not.toBeNull();

    vi.mocked(createQuickCreationRun).mockResolvedValueOnce({
      success: false, data: null, error: { code: 'PROFILE_CHANGED', message: '语音能力配置已更新' },
    });
    narrationApi.mockImplementationOnce(async (...args) => {
      const result = await readOptions(...args);
      if (!result.success || !result.data.options) return result;
      return { ...result, data: { options: { ...result.data.options, profileRevision: 4 } } };
    });
    await act(async () => button('开始生成')!.click());
    expect(createQuickCreationRun).toHaveBeenLastCalledWith(expect.objectContaining({
      templateId: 'ink', duration: 120, trial: false, narration: chosen, source: { kind: 'site', id: 'source', contentHash: 'source-hash' },
    }), undefined, expect.any(String));
    expect(started).not.toHaveBeenCalled();
    expect(document.body.textContent).toContain('音色配置已更新，请确认配音后再生成。');
    expect(document.body.textContent).toContain('配音和试听仅统计字数');
    expect(document.querySelector<HTMLSelectElement>('[data-qc="narration-settings"] select')?.value)
      .toBe(JSON.stringify(['doubao', 'brayan']));

    await act(async () => button('开始生成')!.click());
    expect(createQuickCreationRun).toHaveBeenLastCalledWith(expect.objectContaining({
      templateId: 'ink', duration: 120, narration: { ...chosen, profileRevision: 4 },
    }), undefined, expect.any(String));
    expect(started).toHaveBeenCalledOnce();
  } finally {
    await act(async () => root.unmount());
    host.remove();
    vi.unstubAllGlobals();
  }
});

it('音色查询失败时可以明确选择按系统配音生成', async () => {
  vi.clearAllMocks();
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  vi.mocked(getQuickCreationNarration).mockResolvedValueOnce({
    success: false, data: null, error: { code: 'SERVICE_UNAVAILABLE', message: '暂不可用' },
  });
  const host = document.createElement('div');
  document.body.append(host);
  const root = createRoot(host);
  const started = vi.fn();
  try {
    await act(async () => root.render(<QuickVideoLauncher source={{ kind: 'site', id: 'source' }} onClose={vi.fn()} onStarted={started} />));
    const fallback = [...document.querySelectorAll('button')].find(button => button.textContent === '按系统配音生成')!;
    expect(fallback.disabled).toBe(false);
    await act(async () => fallback.click());
    expect(createQuickCreationRun).toHaveBeenCalledWith(expect.objectContaining({ narration: undefined }), undefined, expect.any(String));
    expect(started).toHaveBeenCalledOnce();
  } finally {
    await act(async () => root.unmount());
    host.remove();
    vi.unstubAllGlobals();
  }
});

it('网页是从涌现做出来的，去带着交代的那一页；别的网页照旧在这里开始', async () => {
  vi.clearAllMocks();
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  emergence.bySite.mockImplementation(async (id: string) => ({ success: true, data: id === 'made' ? { work: { id: 'web', kind: 'web', nodeId: 'n' } } : null }));
  emergence.makeWork.mockResolvedValue({ success: true, data: { work: { id: 'film', kind: 'video', nodeId: 'n', state: 'draft' } } });
  const host = document.body.appendChild(document.createElement('div'));
  const root = createRoot(host);
  const open = vi.fn();
  const start = () => [...document.querySelectorAll('button')].find(item => item.textContent?.includes('开始生成') || item.textContent === '按系统配音生成')!;
  try {
    await act(async () => root.render(<QuickVideoLauncher key="plain" source={{ kind: 'site', id: 'plain' }} onClose={vi.fn()} onStarted={vi.fn()} onEmergence={open} />));
    expect(open).not.toHaveBeenCalled();
    await act(async () => start().click());
    const body = vi.mocked(createQuickCreationRun).mock.calls[0][0];
    expect(body.ask).toBe('');
    expect(body).not.toHaveProperty('emergenceWorkId');
    await act(async () => root.render(<QuickVideoLauncher key="made" source={{ kind: 'site', id: 'made' }} onClose={vi.fn()} onStarted={vi.fn()} onEmergence={open} />));
    expect(open).toHaveBeenCalledWith(expect.stringContaining('emergenceWork=film'));
  } finally {
    await act(async () => root.unmount());
    host.remove();
    vi.unstubAllGlobals();
  }
});
