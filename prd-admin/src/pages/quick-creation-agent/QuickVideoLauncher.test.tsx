// @vitest-environment jsdom
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { expect, it, vi } from 'vitest';
import { createQuickCreationRun, sampleQuickCreationNarration } from '@/services/real/quickCreation';
import { QuickVideoLauncher } from './QuickVideoLauncher';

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
      voices: [{ id: 'brayan', name: '少年梓辛' }, { id: 'xiaohe', name: '湾湾小何', recommended: true }],
    } } })),
    sampleQuickCreationNarration: vi.fn(async () => ({ success: true, data: { mime: 'audio/mpeg', audio: 'AQ==' } })),
    createQuickCreationRun: vi.fn(async () => ({ success: true, data: { runId: 'test-run' } })),
  };
});

it('从来源发起视频能试听、选择非推荐风格并保留所选音色', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  const host = document.createElement('div');
  document.body.append(host);
  const root = createRoot(host);
  const started = vi.fn();
  const button = (label: string) => [...document.querySelectorAll('button')].find(item => item.textContent?.includes(label));
  try {
    await act(async () => root.render(<QuickVideoLauncher source={{ kind: 'site', id: 'source' }} onClose={vi.fn()} onStarted={started} />));
    expect(button('中国水墨')).toBeUndefined();
    await act(async () => button('全部 2 种风格')!.click());
    await act(async () => button('中国水墨')!.click());
    expect(document.body.textContent).toContain('已选 中国水墨');

    const voice = document.querySelector<HTMLSelectElement>('[data-qc="narration-settings"] select')!;
    expect(voice.options).toHaveLength(2);
    expect(voice.value).toBe(JSON.stringify(['doubao', 'xiaohe']));
    const chosen = { profileId: 'doubao', profileRevision: 3, voiceId: 'brayan', speed: 1 };
    await act(async () => {
      voice.value = JSON.stringify(['doubao', 'brayan']);
      voice.dispatchEvent(new Event('change', { bubbles: true }));
    });
    await act(async () => button('试听')!.click());
    expect(sampleQuickCreationNarration).toHaveBeenCalledWith(chosen);
    expect(document.querySelector('audio[aria-label="配音试听"]')).not.toBeNull();

    await act(async () => button('开始生成')!.click());
    expect(createQuickCreationRun).toHaveBeenCalledWith(expect.objectContaining({
      templateId: 'ink', narration: chosen, source: { kind: 'site', id: 'source', contentHash: 'source-hash' },
    }), undefined, expect.any(String));
    expect(started).toHaveBeenCalledOnce();
  } finally {
    await act(async () => root.unmount());
    host.remove();
    vi.unstubAllGlobals();
  }
});
