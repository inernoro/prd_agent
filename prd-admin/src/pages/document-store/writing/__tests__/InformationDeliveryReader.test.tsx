// @vitest-environment jsdom
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { MemoryRouter, Route, Routes } from 'react-router-dom';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { writingMediaTimeReached } from '../writingView';
import { InformationDeliveryReaderPage, InformationDeliveryWorkFile } from '../InformationDeliveryPage';
import { readInformationDeliveryArchive, downloadInformationDeliveryMedia } from '@/services/real/webPages';

vi.mock('@/services/real/webPages', () => ({
  readInformationDeliveryArchive: vi.fn(), downloadInformationDeliveryMedia: vi.fn(),
}));
vi.mock('@/hooks/useApplyDocumentTheme', () => ({ useApplyDocumentTheme: vi.fn() }));
vi.mock('@/stores/authStore', () => ({ useAuthStore: (pick: (state: object) => unknown) => pick({ user: { userId: 'reader' } }) }));

let container: HTMLDivElement;
let root: ReturnType<typeof createRoot>;
const chapters = Array.from({ length: 5 }, (_, i) => ({
  title: '第' + (i + 1) + '章', narration: '讲稿 ' + (i + 1), steps: ['行动'], basis: ['资料 A'], start: i * 32.5818, duration: 32.5818,
  cues: [{ start: i * 32.5818, offset: 0, length: 4 }],
}));
beforeEach(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
  URL.createObjectURL = vi.fn(() => 'blob:lesson');
  URL.revokeObjectURL = vi.fn();
  vi.mocked(readInformationDeliveryArchive).mockResolvedValue({
    success: true, error: null, data: {
      title: '课程', confirmedAt: '2026-11-20T08:00:00Z', resultHash: 'fixed', sources: [], html: '',
      course: JSON.stringify({ chapters, openQuestions: [] }), media: [{ format: 'video', chapters }, { format: 'audio', chapters }],
    },
  });
  vi.mocked(downloadInformationDeliveryMedia).mockResolvedValue({ blob: new Blob(), fileName: 'lesson.mp4', contentType: 'video/mp4' });
});
afterEach(() => {
  act(() => root.unmount());
  container.remove();
  sessionStorage.clear();
  vi.unstubAllGlobals();
  vi.resetAllMocks();
});
async function renderRun(runId: string) {
  await act(async () => root.render(<MemoryRouter key={runId} initialEntries={['/read/store/' + runId]}>
    <Routes><Route path="/read/:storeId/:runId" element={<InformationDeliveryReaderPage />} /></Routes>
  </MemoryRouter>));
}
it('练习题先供读者判断，配音讲稿与答案分别展开，普通讲解照常显示', async () => {
  const practice = { question: '超时怎么办？', answer: '审核人明确批准并记录原因。' };
  const narration = practice.question + '请先想一想。参考答案是，' + practice.answer;
  const lesson = [chapters[0], { ...chapters[1], title: '练习与原文', practice, narration }];
  vi.mocked(readInformationDeliveryArchive).mockResolvedValueOnce({
    success: true, error: null, data: {
      title: '课程', confirmedAt: '2026-11-20T08:00:00Z', resultHash: 'fixed',
      sources: [], html: '', course: JSON.stringify({ chapters: lesson, openQuestions: [] }), media: [],
    },
  });
  await renderRun('practice');
  const article = container.querySelector('article')!;
  const paragraphs = Array.from(article.querySelectorAll('p'));
  const find = (text: string) => paragraphs.find(p => p.textContent === text)!;
  expect(find(chapters[0].narration).closest('details')).toBeNull();
  expect(find(practice.question).closest('details')).toBeNull();
  const script = find(narration).closest('details')!;
  const answer = find(practice.answer).closest('details')!;
  expect(script?.open).toBe(false);
  expect(answer.open).toBe(false);
  await act(async () => answer.querySelector('summary')!.click());
  expect(answer.open).toBe(true);
  expect(script.open).toBe(false);
});

it('空练习不提供操作，尚未配对的题目和答案仍可读', async () => {
  const examples = [
    { question: '', answer: '' },
    { question: '　', answer: '\n' },
    { question: '哪一步需要确认？' },
    { question: ' ', answer: '全部确认后才能关闭。' },
    { question: '谁来关闭？', answer: '执行人。' },
  ];
  const lesson = chapters.map((ch, i) => ({ ...ch, practice: examples[i] }));
  const content = JSON.stringify({ chapters: lesson, openQuestions: [] });
  for (const draft of [true, false]) {
    await act(async () => root.render(<InformationDeliveryWorkFile path="assets/delivery.json" content={content} draft={draft} />));
    const sections = container.querySelectorAll('article > section');
    expect(sections).toHaveLength(5);
    for (const section of [sections[0], sections[1]]) {
      expect(section.querySelector('h4, details')).toBeNull();
      expect(section.textContent).toContain('资料 A');
    }
    expect(sections[2].textContent).toContain('哪一步需要确认？');
    expect(sections[2].querySelector('details')).toBeNull();
    expect(sections[3].textContent).toContain('全部确认后才能关闭。');
    expect(sections[3].textContent).not.toContain('试一试');
    expect(sections[3].querySelector('details')).toBeNull();
    expect(sections[4].textContent).toContain('谁来关闭？');
    expect(sections[4].querySelector('details p')?.textContent).toBe('执行人。');
    expect(container.querySelectorAll('summary')).toHaveLength(1);
  }
});

function archiveWithDecisions(texts: string[]) {
  const html = '<blockquote>第二个工作日关闭</blockquote><blockquote>提交当天关闭</blockquote>';
  vi.mocked(readInformationDeliveryArchive).mockResolvedValue({
    success: true, error: null, data: {
      title: '时限', confirmedAt: '2026-11-20T08:00:00Z', resultHash: 'fixed',
      sources: [], html, course: JSON.stringify({ chapters, openQuestions: [] }),
      media: [{ format: 'audio', chapters }],
      authorDecisions: texts.map((text, index) => ({ id: 'private-' + index, revision: index + 1, text })),
    },
  });
  return html;
}

it('网页内的目录和开始学习只定位当前预览，点击第五章不会重新载入外层阅读页', async () => {
  const html = '<!doctype html><a href="#first">开始学习</a><a href="#lesson-5">第五章</a>'
    + '<section id="first">条件判断</section><section id="lesson-5">练习和依据</section>';
  await act(async () => root.render(<InformationDeliveryWorkFile path="index.html" content={html} />));
  const frame = container.querySelector('iframe')!;
  const doc = new DOMParser().parseFromString(frame.srcdoc, 'text/html');
  expect(Array.from(doc.links, link => link.href)).toEqual(['about:srcdoc#first', 'about:srcdoc#lesson-5']);
  expect(doc.head.firstElementChild?.tagName).toBe('BASE');
  expect(doc.querySelector('meta[http-equiv="Content-Security-Policy"]')?.getAttribute('content')).toContain("base-uri 'none'");
  expect(frame.srcdoc.endsWith(html)).toBe(true);
  expect(frame.getAttribute('sandbox')).toBe('');
});

it('时限对照宽表只在表格容器内滚动，保留沙箱与原文件', async () => {
  const html = '<!doctype html><main><div><table style="min-width:640px"><tr><td>关闭时限</td></tr></table></div></main>';
  await act(async () => root.render(<InformationDeliveryWorkFile path="index.html" content={html} />));
  const frame = container.querySelector('iframe')!;
  expect(frame.getAttribute('sandbox')).toBe('');
  expect(frame.getAttribute('referrerpolicy')).toBe('no-referrer');
  expect(frame.srcdoc.endsWith(html)).toBe(true);
  const prefix = frame.srcdoc.slice(0, -html.length);
  expect(prefix).toContain("default-src 'none'");
  expect(prefix).toMatch(/:has\(table\)[^{]*\{\s*min-inline-size:\s*0/);
  expect(prefix).toMatch(/:has\(>\s*table:only-child\)[^{]*\{\s*overflow-x:\s*auto/);
  expect(prefix).not.toMatch(/overflow[^:]*:\s*(hidden|clip)/);
});

it('已有归档在教程、音频和网页之前直接显示作者裁定，网页引文保持原样', async () => {
  const ruling = '以提交当天 16:00 前为准。16:00 整已超时，还要审核人明确批准并记录原因。';
  const original = archiveWithDecisions([ruling]);
  await renderRun('a');
  const context = container.querySelector('details[aria-label="已应用的作者裁定"]') as HTMLDetailsElement;
  expect(context?.open).toBe(true);
  expect(context.textContent).toContain(ruling);
  expect(context.textContent).not.toContain('private-');
  const before = (element: Element) => Boolean(context.compareDocumentPosition(element) & Node.DOCUMENT_POSITION_FOLLOWING);
  expect(before(container.querySelector('article')!)).toBe(true);
  const button = (name: string) => Array.from(container.querySelectorAll('button')).find(node => node.textContent === name)!;
  expect(before(button('打开音频讲解'))).toBe(true);
  await act(async () => button('浏览网页').click());
  const page = container.querySelector('iframe')!;
  expect(context.open && before(page)).toBe(true);
  expect(page.srcdoc).toContain(original);
  expect(new DOMParser().parseFromString(page.srcdoc, 'text/html').baseURI).toBe('about:srcdoc');
  expect(page.srcdoc).not.toContain(ruling);
  expect(page.getAttribute('sandbox')).toBe('');
  await act(async () => button('核对原文').click());
  expect(container.querySelector('h2')?.textContent).toBe('原文与作者裁定');
  expect(document.activeElement).toBe(container.querySelector('h2'));
  expect(container.textContent?.split(ruling)).toHaveLength(2);
});

it('不同补答按最新在前展示，文字和内部编号均不能作为 HTML 写入网页，切换任务不串稿', async () => {
  const first = '旧版要求周三通知';
  const latest = '改为周一通知。<b>保留原文</b>';
  archiveWithDecisions([first, latest]);
  await renderRun('a');
  const context = container.querySelector('details[aria-label="已应用的作者裁定"]')!;
  expect(Array.from(context.querySelectorAll('li p')).map(p => p.textContent)).toEqual([latest, first]);
  expect(context.querySelector('b')).toBeNull();
  expect(context.textContent).not.toContain('private-');
  await act(async () => context.querySelector('summary')!.click());
  expect(context.hasAttribute('open')).toBe(false);
  archiveWithDecisions([]);
  await renderRun('b');
  expect(container.querySelector('details[aria-label="已应用的作者裁定"]')).toBeNull();
  expect(container.textContent).not.toContain(first);
});

it('转到原文核对仍按最新在前逐条展示，旧答不能变成首条行动要求', async () => {
  const first = '周三通知';
  const latest = '改为周一通知';
  archiveWithDecisions([first, latest]);
  await renderRun('a');
  await act(async () => Array.from(container.querySelectorAll('button')).find(b => b.textContent === '核对原文')!.click());
  const context = container.querySelector('section[aria-label="作者裁定"]')!;
  expect(Array.from(context.querySelectorAll('li p')).map(p => p.textContent)).toEqual([latest, first]);
  expect(context.textContent).toContain('最新在前');
  expect(context.textContent).not.toContain('private-');
});

it('长补答不会把原文操作挤到列表之后，每条原话都能用键盘滚读', async () => {
  const messages = Array.from({ length: 8 }, (_, n) => n + '先核对原文。'.repeat(160));
  archiveWithDecisions(messages);
  await renderRun('a');
  const context = container.querySelector('details[aria-label="已应用的作者裁定"]')!;
  const list = context.querySelector('ol')!;
  expect(list.tabIndex).toBe(0);
  expect(list.classList.contains('overflow-y-auto')).toBe(true);
  expect(list.className).toMatch(/max-h-/);
  expect(Array.from(list.querySelectorAll('p')).map(p => p.textContent)).toEqual([...messages].reverse());
  expect(context.querySelector('button')!.compareDocumentPosition(list) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
});

it('没有权限读取归档时不保留上一次裁定', async () => {
  const ruling = '财务确认后才可付款';
  archiveWithDecisions([ruling]);
  await renderRun('a');
  expect(container.textContent).toContain(ruling);
  vi.mocked(readInformationDeliveryArchive).mockResolvedValue({ success: false, data: null, error: { code: 'FORBIDDEN', message: '无权访问' } });
  await renderRun('forbidden');
  expect(container.textContent).toContain('无权访问');
  expect(container.textContent).not.toContain(ruling);
});

it('读者直达页使用当前主题的不透明底色，末行和焦点为手机悬浮入口留出空间', async () => {
  await renderRun('a');
  expect(container.querySelector('main')?.classList.contains('bg-[var(--bg-primary)]')).toBe(true);
  const page = container.querySelector('main')!;
  expect(page.classList.contains('pb-[calc(4.5rem+env(safe-area-inset-bottom,0px))]')).toBe(true);
  expect(page.classList.contains('scroll-pb-[calc(4.5rem+env(safe-area-inset-bottom,0px))]')).toBe(true);
});

it('点击第五章后媒体时钟取整不会退回第四章，刷新只恢复同一份课程', async () => {
  await renderRun('a');
  const click = async (label: string) => {
    const button = Array.from(container.querySelectorAll('button')).find(node => node.textContent === label);
    expect(button).toBeTruthy();
    await act(async () => button!.click());
  };
  await click('打开视频教程');
  await click('第5章');
  const player = container.querySelector('video')!;
  // The first decoded frame of our 12 fps MP4 follows its segment boundary by 21 ms.
  const seek = player.currentTime;
  expect(seek).toBeGreaterThanOrEqual(chapters[4].start + 0.021);
  expect(seek).toBeLessThan(chapters[4].start + 1 / 12);
  act(() => {
    player.currentTime = 130.327;
    player.dispatchEvent(new Event('timeupdate'));
  });
  expect(container.querySelector('[aria-current="step"]')?.textContent).toBe('第5章');
  expect(container.querySelector('[aria-label="本段字幕"]')?.textContent).toBe('讲稿 5');
  await renderRun('b');
  expect(container.querySelector('video')).toBeNull();
  await renderRun('a');
  const resumed = container.querySelector('video');
  expect(resumed).not.toBeNull();
  act(() => { resumed!.dispatchEvent(new Event('loadedmetadata')); });
  expect(resumed!.currentTime).toBe(seek);
  expect(container.querySelector('[aria-current="step"]')?.textContent).toBe('第5章');
});

it('时间差超过播放器一毫秒取整范围时不提前换章', () => {
  expect(writingMediaTimeReached(130.326, chapters[4].start)).toBe(false);
  expect(writingMediaTimeReached(130.327, chapters[4].start)).toBe(true);
  expect(writingMediaTimeReached(Number.NaN, chapters[4].start)).toBe(false);
});

it('暂停跳章落入新视频画面，音频和第一章仍精确从原标记开始', async () => {
  await renderRun('seek');
  const click = async (name: string) => {
    const button = Array.from(container.querySelectorAll('button')).find(b => b.textContent === name);
    await act(async () => button!.click());
  };
  await click('打开视频教程');
  const video = container.querySelector('video')!;
  for (const index of [1, 3, 4, 2, 0]) {
    await click(chapters[index].title);
    const start = chapters[index].start;
    if (index === 0) expect(video.currentTime).toBe(0);
    else {
      expect(video.currentTime).toBeGreaterThanOrEqual(start + 0.021);
      expect(video.currentTime).toBeLessThan(start + 1 / 12);
    }
  }
  await click('打开音频讲解');
  await click('第5章');
  expect(container.querySelector('audio')!.currentTime).toBe(chapters[4].start);
});

it('刷新恢复第五章时再次打开相同媒体，无需重复下载，也不回到第一章', async () => {
  const key = JSON.stringify(['map-delivery-chapter', 'reader', 'store', 'restoring']);
  sessionStorage.setItem(key, JSON.stringify({ format: 'video', index: 4 }));
  let complete!: () => void;
  vi.mocked(downloadInformationDeliveryMedia).mockImplementationOnce(() => new Promise(resolve => {
    complete = () => resolve({ blob: new Blob(), fileName: 'lesson.mp4', contentType: 'video/mp4' });
  }));
  await renderRun('restoring');
  const button = Array.from(container.querySelectorAll('button')).find(b => b.textContent === '打开视频教程')!;
  expect(button.getAttribute('aria-pressed')).toBe('true');
  await act(async () => button.click());
  await act(async () => complete());
  const video = container.querySelector('video')!;
  act(() => video.dispatchEvent(new Event('loadedmetadata')));
  expect(downloadInformationDeliveryMedia).toHaveBeenCalledTimes(1);
  expect(video.currentTime).toBeGreaterThan(chapters[4].start);
  await act(async () => button.click());
  expect(downloadInformationDeliveryMedia).toHaveBeenCalledTimes(1);
  expect(container.querySelector('[aria-current="step"]')?.textContent).toBe('第5章');
});

it('自动恢复失败后可重试原章节，也可改听音频', async () => {
  const key = JSON.stringify(['map-delivery-chapter', 'reader', 'store', 'retry']);
  sessionStorage.setItem(key, JSON.stringify({ format: 'video', index: 4 }));
  vi.mocked(downloadInformationDeliveryMedia).mockRejectedValueOnce(new Error('连接中断'));
  await renderRun('retry');
  const click = async (title: string) => {
    const button = Array.from(container.querySelectorAll('button')).find(b => b.textContent === title)!;
    expect(button.disabled).toBe(false);
    await act(async () => button.click());
  };
  expect(container.textContent).toContain('连接中断');
  await click('打开视频教程');
  const player = container.querySelector('video')!;
  act(() => player.dispatchEvent(new Event('loadedmetadata')));
  expect(player.currentTime).toBeGreaterThan(chapters[4].start);
  await click('打开音频讲解');
  expect(container.querySelector('audio')).toBeTruthy();
});

it('下载完成后播放器解码出错时，可以从原章节重新打开', async () => {
  await renderRun('decode-retry');
  const click = async (title: string) => {
    const b = Array.from(container.querySelectorAll('button')).find(n => n.textContent === title)!;
    await act(async () => b.click());
  };
  await click('打开视频教程');
  await click('第5章');
  const v = container.querySelector('video')!;
  act(() => v.dispatchEvent(new Event('error')));
  expect(container.textContent).toContain('无法播放');
  await click('打开视频教程');
  const retry = container.querySelector('video')!;
  act(() => retry.dispatchEvent(new Event('loadedmetadata')));
  expect(downloadInformationDeliveryMedia).toHaveBeenCalledTimes(2);
  expect(retry.currentTime).toBeGreaterThan(chapters[4].start);
});

it('音频第五章切视频时按视频的第五章定位，打开步骤后焦点落在同一章', async () => {
  const lesson = chapters.map((chapter, index) => index === 4
    ? { ...chapter, practice: { question: '最后一步由谁关闭？', answer: '全部确认后由执行人关闭。' } }
    : { ...chapter, practice: { question: '', answer: '' } });
  const video = chapters.map((c, n) => ({ ...c, start: n * 36, duration: 36, cues: [{ start: n * 36, offset: 0, length: 4 }] }));
  vi.mocked(readInformationDeliveryArchive).mockResolvedValue({
    success: true, error: null, data: {
      title: '课程', confirmedAt: '2026-11-20T08:00:00Z', resultHash: 'fixed', sources: [], html: '',
      course: JSON.stringify({ chapters: lesson, openQuestions: [] }), media: [{ format: 'video', chapters: video }, { format: 'audio', chapters }],
    },
  });
  await renderRun('formats');
  const click = async (text: string) => {
    const button = Array.from(container.querySelectorAll('button')).find(b => b.textContent === text)!;
    await act(async () => button.click());
  };
  await click('打开音频讲解');
  expect(container.textContent).toContain('查看本章步骤');
  expect(container.textContent).not.toContain('查看本章步骤与练习');
  await click('第5章');
  await click('打开视频教程');
  const player = container.querySelector('video')!;
  act(() => player.dispatchEvent(new Event('loadedmetadata')));
  expect(player.currentTime).toBeGreaterThan(video[4].start);
  expect(player.currentTime).toBeLessThan(video[4].start + 1 / 12);
  expect(container.querySelector('[aria-current="step"]')?.textContent).toBe('第5章');
  await click('浏览网页');
  await click('查看本章步骤与练习');
  expect(document.activeElement).toBe(container.querySelectorAll('article h3')[4]);
  expect(document.activeElement?.textContent).toBe('第5章');
  const section = document.activeElement!.parentElement!;
  expect(section.textContent).toContain('最后一步由谁关闭？');
  await act(async () => section.querySelector('summary')!.click());
  expect(section.querySelector('details[open] p')?.textContent).toBe('全部确认后由执行人关闭。');
  expect(downloadInformationDeliveryMedia).toHaveBeenCalledTimes(2);
});

it('从正文直接打开本章音频或视频，同一播放器跳章时不重复下载', async () => {
  await renderRun('jump');
  const click = async (n: number, text: string) => {
    const chapter = container.querySelectorAll('article h3')[n].parentElement!;
    const button = Array.from(chapter.querySelectorAll('button')).find(b => b.textContent === text);
    expect(button).toBeTruthy();
    await act(async () => button!.click());
  };
  await click(4, '本章音频');
  act(() => container.querySelector('audio')!.dispatchEvent(new Event('loadedmetadata')));
  expect(container.querySelector('audio')!.currentTime).toBe(chapters[4].start);
  await click(2, '本章音频');
  expect(container.querySelector('audio')!.currentTime).toBe(chapters[2].start);
  expect(downloadInformationDeliveryMedia).toHaveBeenCalledTimes(1);
  await click(4, '本章视频');
  act(() => container.querySelector('video')!.dispatchEvent(new Event('loadedmetadata')));
  expect(container.querySelector('video')!.currentTime).toBeGreaterThan(chapters[4].start);
  expect(container.querySelector('[aria-label="本段字幕"]')?.textContent).toBe('讲稿 5');
  expect(downloadInformationDeliveryMedia).toHaveBeenCalledTimes(2);
});

it.each(['打开视频教程', '查看本章步骤'])('进入新章还没发出 timeupdate 时点%s，仍按播放器当前位置跳转', async action => {
  await renderRun('boundary');
  const click = async (title: string) => {
    const control = Array.from(container.querySelectorAll('button')).find(b => b.textContent === title)!;
    await act(async () => control.click());
  };
  await click('打开音频讲解');
  await click('第4章');
  const audio = container.querySelector('audio')!;
  Object.defineProperty(audio, 'readyState', { value: 2 });
  audio.currentTime = chapters[4].start + 0.5;
  expect(container.querySelector('[aria-current="step"]')?.textContent).toBe('第4章');
  await click(action);
  if (action === '查看本章步骤') {
    expect(document.activeElement?.textContent).toBe('第5章');
  } else {
    const video = container.querySelector('video')!;
    act(() => video.dispatchEvent(new Event('loadedmetadata')));
    expect(video.currentTime).toBeGreaterThan(chapters[4].start);
  }
});
