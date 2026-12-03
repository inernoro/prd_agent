// @vitest-environment jsdom
/**
 * 录音工作台（宽屏）与它嵌在阅读器里那一份的守卫。
 *
 * 守的都是 2026-12-03 用户截图里那几样「编译过、测试绿、只有看一眼才知道坏了」的东西：
 *   - 配色皮肤没挂到阅读器里那一份 → 词云头部词白底白字；
 *   - 命中句在限高的纵向 flex 里被压扁 → 三句叠成一团；
 *   - 播放器压在正文上方 → 第一句原文要到屏幕六成高才出现。
 */
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('@/services/real/userPreferences', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/services/real/userPreferences')>()),
  getTranscriptLexicon: vi.fn().mockResolvedValue({ success: false, data: null }),
  updateTranscriptLexicon: vi.fn(),
  updateSystemTranscriptLexicon: vi.fn(),
}));

const NOTE = [
  '## 转录全文',
  '',
  '> 说话人来源：local · 声纹估算 · 每句归谁是按语速比例推算的',
  '',
  ...Array.from({ length: 9 }, (_, i) => `**[00:${String(i * 3).padStart(2, '0')} - 00:${String(i * 3 + 3).padStart(2, '0')}]** [说话人${(i % 2) + 1}] 导入要等待，第 ${i + 1} 句。`),
].join('\n');

let TranscriptKaraoke: typeof import('../TranscriptKaraoke').TranscriptKaraoke;
let FilePreview: typeof import('@/components/file-preview/FilePreview').FilePreview;
let host: HTMLDivElement;
let root: Root;

beforeAll(async () => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  // 断点在模块加载时读一次视口：先定宽再 import
  Object.defineProperty(window, 'innerWidth', { value: 1440, configurable: true });
  Element.prototype.scrollIntoView = () => undefined;
  HTMLMediaElement.prototype.load = () => undefined;
  HTMLMediaElement.prototype.pause = () => undefined;
  HTMLMediaElement.prototype.play = () => Promise.resolve();
  ({ TranscriptKaraoke } = await import('../TranscriptKaraoke'));
  ({ FilePreview } = await import('@/components/file-preview/FilePreview'));
});

beforeEach(() => {
  host = document.createElement('div');
  document.body.appendChild(host);
  root = createRoot(host);
});
afterEach(() => {
  act(() => root.unmount());
  host.remove();
});

const mount = async (node: React.ReactNode) => { await act(async () => { root.render(node); }); };

describe('录音工作台', () => {
  it('宽屏进工作台：原文、右栏、播放条三块，播放条排在最后一行', async () => {
    await mount(<TranscriptKaraoke src="/a.m4a" noteMd={NOTE} documentMode onSaveNote={async () => true} />);
    const workbench = host.querySelector<HTMLElement>('[data-recording-workbench]');
    expect(workbench?.dataset.recordingWorkbench).toBe('split');
    const dock = host.querySelector('[data-testid="audio-play-toggle"]')?.closest<HTMLElement>('.col-span-full');
    expect(dock?.style.gridRowStart || dock?.style.gridRow).toContain('2');
    expect(host.querySelectorAll('[data-testid="audio-play-toggle"]')).toHaveLength(1);
  });

  it('点一句是跳播不是改字；改字走铅笔', async () => {
    await mount(<TranscriptKaraoke src="/a.m4a" noteMd={NOTE} documentMode onSaveNote={async () => true} />);
    const row = host.querySelector<HTMLElement>('[data-transcript-row="2"]');
    expect(row).not.toBeNull();
    await act(async () => { row!.click(); });
    expect(host.querySelector('textarea')).toBeNull();
    await act(async () => { row!.querySelector<HTMLElement>('[aria-label="修改这句原文"]')!.click(); });
    expect(host.querySelector('textarea')?.value).toContain('第 3 句');
  });

  it('只读时没有铅笔，也不会因为点了一句就冒出编辑框', async () => {
    await mount(<TranscriptKaraoke src="/a.m4a" noteMd={NOTE} documentMode />);
    expect(host.querySelector('[aria-label="修改这句原文"]')).toBeNull();
    await act(async () => { host.querySelector<HTMLElement>('[data-transcript-row="1"]')!.click(); });
    expect(host.querySelector('textarea')).toBeNull();
  });

  it('命中句先列几句，其余展开看；每一行都不许被压扁', async () => {
    await mount(<TranscriptKaraoke src="/a.m4a" noteMd={NOTE} documentMode />);
    const rows = () => [...host.querySelectorAll('aside button')].filter(el => el.querySelector('mark'));
    expect(rows()).toHaveLength(5);
    expect(rows().every(el => el.className.includes('shrink-0'))).toBe(true);
    const more = [...host.querySelectorAll('button')].find(el => el.textContent === '再看 4 句');
    await act(async () => { more!.click(); });
    expect(rows()).toHaveLength(9);
  });

  it('说话人可信度那句话住在「说话人」分区里，不插在词云中间', async () => {
    await mount(<TranscriptKaraoke src="/a.m4a" noteMd={NOTE} documentMode />);
    const section = [...host.querySelectorAll('section')].find(el => el.textContent?.includes('按语速比例推算'));
    expect(section?.querySelector('h3')?.textContent).toBe('说话人');
  });
});

describe('嵌在知识库阅读器里的录音', () => {
  it('挂上录音自己的配色皮肤（不挂，反白词条就是白底白字）', async () => {
    await mount(
      <FilePreview
        entry={{ id: 'e1', title: '录音.m4a', contentType: 'audio/mp4', isFolder: false } as never}
        preview={{ text: null, fileUrl: '/a.m4a', contentType: 'audio/mp4' } as never}
        transcriptNoteMd={NOTE}
        fillHeight
      />,
    );
    expect(host.querySelector('[data-recording-workbench]')?.closest('.recording-design-palette')).not.toBeNull();
  });
});
