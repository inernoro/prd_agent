// @vitest-environment jsdom
import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import { describe, expect, it, vi } from 'vitest';
import { reviseQuickCreationFilm } from '@/services/real/quickCreation';
import { readNarrationCommand } from './narrationCommand';
import { RunNoteComposer } from './RunNotes';
import type { QcNarrationOptions, QcRun } from './types';

vi.mock('@/services/real/quickCreation', () => ({ reviseQuickCreationFilm: vi.fn() }));

const options: QcNarrationOptions = {
  profileId: 'doubao', profileRevision: 3, defaultVoiceId: 'xiaohe', minSpeed: 0.5, maxSpeed: 2,
  voices: [{ id: 'xiaohe', name: '湾湾小何' }, { id: 'uncle', name: '渊博小叔 / Uncle' }],
};
const current = { profileId: 'doubao', profileRevision: 2, voiceId: 'xiaohe', speed: 0.9 };

describe('从任务对话修改整片配音', () => {
  it('按实际音色目录选择男声和语速，保留画面', () => {
    expect(readNarrationCommand('请把配音换成渊博小叔，语速调到１．１倍，画面不变。', options, current)).toEqual({
      kind: 'apply', choice: { profileId: 'doubao', profileRevision: 3, voiceId: 'uncle', speed: 1.1 },
    });
    expect(readNarrationCommand('换成 Uncle', options, current)).toEqual({
      kind: 'apply', choice: { profileId: 'doubao', profileRevision: 3, voiceId: 'uncle', speed: 0.9 },
    });
  });

  it('语速单独修改沿用当前音色，有多解时返回音色选择', () => {
    expect(readNarrationCommand('把语速调到1.2倍', options, current)).toEqual({
      kind: 'apply', choice: { profileId: 'doubao', profileRevision: 3, voiceId: 'xiaohe', speed: 1.2 },
    });
    expect(readNarrationCommand('换个男声', options, current)).toEqual({ kind: 'choose' });
    expect(readNarrationCommand('配音换成没有配置的音色', options, current)).toEqual({ kind: 'choose' });
    expect(readNarrationCommand('语速 1.2 倍', options)).toEqual({ kind: 'choose' });
  });

  it('画面修改、询问与否定句不会触发整片换音', () => {
    expect(readNarrationCommand('第 3 幕把配音换成渊博小叔', options)).toBeUndefined();
    expect(readNarrationCommand('不要换成渊博小叔', options)).toBeUndefined();
    expect(readNarrationCommand('配音能换成渊博小叔吗？', options)).toBeUndefined();
    expect(readNarrationCommand('把配音换成渊博小叔，再改第 3 幕的画面', options)).toMatchObject({ kind: 'message' });
  });

  it('保留明确的配置或参数错误', () => {
    expect(readNarrationCommand('换配音', null)).toMatchObject({ kind: 'message', text: expect.stringContaining('没有可用配音') });
    expect(readNarrationCommand('语速 2.1 倍', options, current)).toMatchObject({ kind: 'message', text: expect.stringContaining('0.5–2 倍') });
  });
});

it('明确选中一幕后，同样的配音指令只提交单幕修改', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  const run: QcRun = {
    id: 'finished-film', title: '已完成视频', kind: 'video', status: 'done', templateId: 'sketchnote',
    ask: '', attachments: [], stages: [], elapsedSec: 60, sceneCount: 3, bundleUrl: '/film.json',
    publish: { status: 'none' }, createdAt: '', updatedAt: '',
  };
  vi.mocked(reviseQuickCreationFilm).mockResolvedValue({ success: true, data: run, error: null });
  const onChangeNarration = vi.fn(async () => ({ applied: true, message: '已换配音' }));
  const host = document.createElement('div');
  document.body.append(host);
  const root = createRoot(host);
  try {
    await act(async () => root.render(createElement(RunNoteComposer, { run, onChangeNarration, onSaved: vi.fn(), onOpenWebEdit: vi.fn() })));
    const range = host.querySelector('select')!;
    const input = host.querySelector('textarea')!;
    const request = '把配音换成渊博小叔';
    await act(async () => {
      range.value = '2';
      range.dispatchEvent(new Event('change', { bubbles: true }));
      Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!.call(input, request);
      input.dispatchEvent(new Event('input', { bubbles: true }));
    });
    await act(async () => host.querySelector('button[type="submit"]')!.dispatchEvent(new MouseEvent('click', { bubbles: true })));
    expect(onChangeNarration).not.toHaveBeenCalled();
    expect(reviseQuickCreationFilm).toHaveBeenCalledWith(run.id, expect.objectContaining({ scene: 2, text: request }));
  } finally {
    await act(async () => root.unmount());
    host.remove();
    vi.unstubAllGlobals();
  }
});

it('保留版本小数点，改速保留读法，换代清空读法，旧音色不会冒充新版', () => {
  const v3 = { ...options, profileId: 'v3', defaultVoiceId: 'three',
    voices: [{ name: '小何3.0', id: 'three', styles: [{ id: 'chuckles', name: '轻笑' }] }] };
  const all = { ...options, profiles: [options, v3] };
  const now = { ...current, voiceId: 'three', profileId: 'v3', styleId: 'chuckles' };
  expect(readNarrationCommand('配音换成小何 3.0', all, current)).toMatchObject({ kind: 'apply', choice: { voiceId: 'three' } });
  expect(readNarrationCommand('语速调到1.07倍', all, now)).toMatchObject({ kind: 'apply', choice: { speed: 1.07, styleId: 'chuckles' } });
  expect(readNarrationCommand('配音换成湾湾小何', all, now)).toEqual({
    kind: 'apply', choice: { profileId: 'doubao', profileRevision: 3, voiceId: 'xiaohe', speed: 0.9 },
  });
  expect(readNarrationCommand('配音换成小何2.0', all, now)).toEqual({ kind: 'choose' });
});
