import { describe, expect, it } from 'vitest';
import { readNarrationCommand } from './narrationCommand';
import type { QcNarrationOptions } from './types';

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
