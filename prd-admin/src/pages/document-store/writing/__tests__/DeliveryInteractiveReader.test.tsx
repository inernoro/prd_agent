// @vitest-environment jsdom
import { interactiveCourse } from '../DeliveryInteractiveLesson';
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { MemoryRouter, Routes, Route } from 'react-router-dom';
import { beforeEach, afterEach, expect, it, vi } from 'vitest';
import { InformationDeliveryReaderPage, InformationDeliveryWorkFile } from '../InformationDeliveryPage';
import { readInformationDeliveryArchive, downloadInformationDeliveryMedia } from '@/services/real/webPages';
vi.mock('@/services/real/webPages', () => ({
  readInformationDeliveryArchive: vi.fn(),
  downloadInformationDeliveryMedia: vi.fn(),
}));
vi.mock('@/hooks/useApplyDocumentTheme', () => ({ useApplyDocumentTheme: vi.fn() }));
vi.mock('@/stores/authStore', () => ({
  useAuthStore: (pick: (s: object) => unknown) => pick({ user: { userId: actor } }),
}));
let actor = 'reader';
let root: ReturnType<typeof createRoot>, container: HTMLDivElement;
const lesson = {
  lessonVersion: 2,
  openQuestions: [],
  chapters: [
    {
      title: '执行人：拆批',
      narration: '每批小于100，先备份',
      steps: ['先备份'],
      basis: ['S1：每批小于100'],
      scene: { kind: 'split', labels: ['小于100', '先备份'], value: '100' },
      practice: {
        question: '执行人收到100条应如何处理？',
        answer: '拆批并审核',
        choices: ['直接导入', '拆批并审核'],
        correct: 1,
      },
    },
    {
      title: '审核人：确认',
      narration: '审核人批准',
      steps: ['核对备份'],
      basis: ['S2：核对备份'],
      scene: { kind: 'handoff', labels: ['执行人', '审核人'] },
      practice: { question: '审核人先核对什么？', answer: '备份', choices: ['备份', '直接放行'], correct: 0 },
    },
  ],
};
beforeEach(() => {
  actor = 'reader';
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  localStorage.clear();
  container = document.createElement('div');
  document.body.append(container);
  root = createRoot(container);
  vi.mocked(readInformationDeliveryArchive).mockResolvedValue({
    success: true,
    error: null,
    data: {
      title: '交接',
      resultHash: 'v2',
      confirmedAt: '2026-11-20',
      sources: [],
      html: '<p>原文不变</p>',
      course: JSON.stringify(lesson),
      media: [],
    },
  });
});
afterEach(() => {
  act(() => root.unmount());
  container.remove();
  vi.unstubAllGlobals();
  vi.resetAllMocks();
});
async function render(id = 'run') {
  await act(async () =>
    root.render(
      <MemoryRouter key={id} initialEntries={['/read/store/' + id]}>
        <Routes>
          <Route path="/read/:storeId/:runId" element={<InformationDeliveryReaderPage />} />
        </Routes>
      </MemoryRouter>,
    ),
  );
}
async function click(text: string) {
  const b = [...container.querySelectorAll('button')].find((x) => x.textContent === text);
  expect(b, text).toBeTruthy();
  await act(async () => b!.click());
}
it('真实阅读器入口练习不提前泄题，错答阻止继续、给依据并区分改正后通过', async () => {
  await render();
  await click('开始互动练习');
  expect(container.textContent).not.toContain('每批小于100，先备份');
  expect(container.querySelector('article')?.textContent).not.toContain('执行人：拆批');
  expect(container.querySelector('iframe')).toBeNull();
  expect(container.textContent).not.toContain('核对备份');
  await click('直接导入');
  await click('提交判断');
  expect(container.textContent).toContain('再核对');
  expect([...container.querySelectorAll('button')].find((b) => b.textContent === '下一题')).toBeUndefined();
  await click('重新判断');
  await click('拆批并审核');
  await click('提交判断');
  await click('下一题');
  await click('备份');
  await click('提交判断');
  await click('查看练习结果');
  expect(container.textContent).toContain('改正后通过');
  expect(container.textContent).not.toContain('全程首次答对');
});
it('刷新恢复练习题与错答次数，稿件之间互不串进度', async () => {
  await render();
  await click('开始互动练习');
  await click('拆批并审核');
  await click('提交判断');
  await click('下一题');
  await act(async () => root.unmount());
  root = createRoot(container);
  await render();
  expect(container.textContent).toContain('审核人先核对什么');
  await render('other');
  expect(container.textContent).not.toContain('审核人先核对什么');
  expect(container.textContent).toContain('开始互动练习');
});
it('首次全部答对另记结果，图解真实点数不改原文', async () => {
  await render();
  expect(container.querySelector('[data-dot-count="100"]')?.querySelectorAll('circle')).toHaveLength(100);
  expect(container.querySelector('[data-split-count="100"]')).toBeTruthy();
  expect(container.textContent).not.toContain('50 + 50');
  expect(container.querySelector('[data-split-count="100"]')?.querySelectorAll('circle')).toHaveLength(0);
  await click('开始互动练习');
  await click('拆批并审核');
  await click('提交判断');
  await click('下一题');
  await click('备份');
  await click('提交判断');
  await click('查看练习结果');
  expect(container.textContent).toContain('全程首次答对');
  expect(container.textContent).not.toContain('改正后通过');
  await click('返回讲解');
  await click('浏览网页');
  expect(container.querySelector('iframe')?.srcdoc).toContain('<p>原文不变</p>');
});

it('身份隔离并且作者可以主动核对答案', async () => {
  await render();
  await click('开始互动练习');
  await click('拆批并审核');
  await click('提交判断');
  await click('下一题');
  await act(async () => root.unmount());
  actor = 'other-reader';
  root = createRoot(container);
  await render();
  expect(container.textContent).not.toContain('审核人先核对什么');
  expect(container.textContent).toContain('开始互动练习');
  await act(async () =>
    root.render(<InformationDeliveryWorkFile path="assets/delivery.json" content={JSON.stringify(lesson)} />),
  );
  const details = [...container.querySelectorAll('details')].find((d) =>
    d.textContent?.includes('作者核对练习与答案'),
  )!;
  expect(details).toBeTruthy();
  await act(async () => {
    (details as HTMLDetailsElement).open = true;
    details.dispatchEvent(new Event('toggle'));
  });
  expect(details.textContent).toContain('正确选择：拆批并审核');
});
it('v2开页有直接视频，进入练习暂停并隐藏讲稿', async () => {
  URL.createObjectURL = vi.fn(() => 'blob:interactive');
  URL.revokeObjectURL = vi.fn();
  const pause = vi.spyOn(HTMLMediaElement.prototype, 'pause').mockImplementation(() => {});
  vi.mocked(downloadInformationDeliveryMedia).mockResolvedValue({
    blob: new Blob(),
    fileName: 'lesson.mp4',
    contentType: 'video/mp4',
  });
  vi.mocked(readInformationDeliveryArchive).mockResolvedValueOnce({
    success: true,
    error: null,
    data: {
      title: '交接',
      resultHash: 'media-v2',
      confirmedAt: '2026-11-20',
      sources: [],
      html: '<p>原文不变</p>',
      course: JSON.stringify(lesson),
      media: [
        {
          format: 'video',
          chapters: lesson.chapters.map((c, i) => ({ title: c.title, start: i * 10, duration: 10 })),
        },
      ],
    },
  });
  await render();
  expect(container.querySelector('video')).toBeTruthy();
  await act(async () =>
    container.querySelectorAll<HTMLButtonElement>('nav[aria-label="讲解章节"] button')[1].click(),
  );
  await click('查看本章步骤与练习');
  expect(document.activeElement?.textContent).toBe('审核人：确认');
  await act(async () =>
    container.querySelectorAll<HTMLButtonElement>('nav[aria-label="图解章节"] button')[0].click(),
  );
  await click('查看本章步骤与练习');
  expect(container.querySelector('article h3')?.textContent).toBe('审核人：确认');
  await click('开始互动练习');
  expect(pause).toHaveBeenCalled();
  expect(container.querySelector('video')?.closest('[hidden]')).toBeTruthy();
  expect(container.querySelector('article')?.textContent).not.toContain('每批小于100，先备份');
  pause.mockRestore();
});

it('条件和执行动作一一对应，旧的三段短语和被截断的否定不画成选项', async () => {
  const name = '若有任意一项未获确认';
  const action = '交班人继续负责';
  const course = (narration: string, labels: string[]) => JSON.stringify({
    ...lesson, chapters: [{ ...lesson.chapters[0], narration, scene: { kind: 'decision', labels } }, lesson.chapters[1]],
  });
  const mismatch = course('逐项确认后，' + name + '，' + action + '。', ['逐项确认后', name, action]);
  expect(interactiveCourse(mismatch)?.chapters[0].scene).toBeUndefined();
  expect(interactiveCourse(course('未确认时，不允许离开。', ['未确认时', '允许离开']))?.chapters[0].scene).toBeUndefined();
  const data = await vi.mocked(readInformationDeliveryArchive)('store', 'run');
  if (!data.success) throw Error('测试数据无效');
  data.data.course = course(name + '，' + action + '。', [name, action]);
  vi.mocked(readInformationDeliveryArchive).mockResolvedValue(data);
  await render();
  expect(container.querySelector('[data-rule="condition"]')?.textContent).toContain(name);
  expect(container.querySelector('[data-rule="action"]')?.textContent).toContain(action);
});

it('网页图解的换行不能把 16:00 变成单独一行的 6:00', async () => {
  const data = await vi.mocked(readInformationDeliveryArchive)('store', 'run');
  if (!data.success) throw Error('测试数据无效');
  const phrase = '首次提交当天16:00前';
  data.data.course = JSON.stringify({
    ...lesson,
    chapters: [
      {
        ...lesson.chapters[0], narration: phrase + '，关闭任务。',
        scene: { kind: 'sequence', labels: [phrase, '关闭任务'] },
      },
      lesson.chapters[1],
    ],
  });
  vi.mocked(readInformationDeliveryArchive).mockResolvedValue(data);
  await render();
  const lines = [...container.querySelectorAll('figure tspan')].map(el => el.textContent);
  expect(lines).toContain('16:00前');
  expect(lines.join('')).toContain(phrase);
});

const sparseCourse = [
  lesson.chapters[0],
  { ...lesson.chapters[0], title: '分工', practice: undefined },
  { ...lesson.chapters[1], title: '例外处置', basis: ['《流程》「复核条件」', '《流程》“暂停”', '作者裁定：等通知'] },
];
const original = '# 流程\n\n## 复核条件\n先核对备份，不得漏看历史项。\n\n## 暂停\n收到通知后再恢复。\n## 其他\n与本题无关。';
async function sparse(media = false) {
  const res = await vi.mocked(readInformationDeliveryArchive)('store', 'run');
  if (!res.success) throw Error('测试数据无效');
  Object.assign(res.data, {
    course: JSON.stringify({ ...lesson, chapters: sparseCourse }),
    media: media ? [{ format: 'video', chapters: sparseCourse.map((c, i) => ({ title: c.title, start: i * 10, duration: 10 })) }] : [],
    sources: [{ title: '历史.md', kind: 'upload', contentHash: 'a', content: '# 历史\n## 暂停\n旧流程已停止。' },
      { title: '条款.md', kind: 'upload', contentHash: 'b', content: original }],
    authorDecisions: [{ id: 'd1', revision: 1, text: '备份副本也必须核查。' }],
  });
  vi.mocked(readInformationDeliveryArchive).mockResolvedValue(res);
  await render();
}
const hasButton = (name: string) => [...container.querySelectorAll('button')].some(b => b.textContent === name && !b.closest('[hidden]'));
const options = () => Array.from(container.querySelectorAll<HTMLButtonElement>('article [role=group] button'));
async function reopen() {
  await act(async () => root.unmount());
  root = createRoot(container);
  await render();
}

it('从图解直接练当前章，跳过无题章节，先做末题不能提前通过，错题可单独复练', async () => {
  await sparse();
  await click('分工');
  expect(hasButton('练习这一步')).toBe(false);
  await click('例外处置');
  await click('练习这一步');
  expect(container.querySelector('article h3')?.textContent).toBe('审核人先核对什么？');
  expect(container.textContent).not.toContain('备份副本也必须核查。');
  await click('直接放行');
  await click('提交判断');
  await reopen();
  expect(options().every(b => b.disabled)).toBe(true);
  expect(options()[1].getAttribute('aria-pressed')).toBe('true');
  expect(container.querySelector('article')?.textContent).toContain('备份副本也必须核查。');
  const refs = container.querySelector('[aria-label="本题原文摘录"]')!;
  expect(refs.textContent).toContain('先核对备份，不得漏看历史项。');
  expect(refs.textContent).toContain('收到通知后再恢复。');
  expect(refs.textContent).not.toContain('旧流程');
  expect(refs.textContent).not.toContain('与本题无关');
  await click('重新判断');
  await click('备份');
  await click('提交判断');
  expect(hasButton('查看练习结果')).toBe(false);
  await click('下一题');
  expect(container.textContent).toContain('收到100条');
  await click('拆批并审核');
  await click('提交判断');
  await click('查看练习结果');
  expect(container.textContent).toContain('改正后通过');
  await click('只重练错题');
  expect(container.textContent).toContain('审核人先核对什么');
  expect(container.textContent).not.toContain('收到100条');
  expect(container.querySelector('[aria-label="本题原文摘录"]')).toBeNull();
  await reopen();
  await click('备份');
  await click('提交判断');
  await click('查看练习结果');
  expect(container.textContent).toContain('改正后通过');
  expect(container.textContent).not.toContain('全程首次答对');
  expect(container.textContent).toContain('已完成 1 道错题复练');
});

it('浏览器禁用存储时查原文仍保持同一题、错答、焦点、重试和所在章', async () => {
  const get = vi.spyOn(Storage.prototype, 'getItem').mockImplementation(() => { throw Error('blocked'); });
  const set = vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => { throw Error('blocked'); });
  try {
    await sparse();
    await click('例外处置');
    await click('练习这一步');
    await click('直接放行');
    await click('提交判断');
    await act(async () => container.querySelector<HTMLElement>('article summary')!.click());
    await click('打开原文与裁定');
    expect(document.activeElement?.tagName).toBe('MARK');
    expect(container.querySelector('details[open] pre')?.textContent).toBe(original);
    expect(container.querySelector('pre mark')?.textContent).toContain('先核对备份');
    await click('返回练习');
    expect(document.activeElement?.textContent).toBe('审核人先核对什么？');
    expect(hasButton('重新判断')).toBe(true);
    await click('重新判断');
    await click('备份');
    await click('打开原文与裁定');
    await click('返回练习');
    expect(options()[0].getAttribute('aria-pressed')).toBe('true');
    await click('提交判断');
    expect(hasButton('下一题')).toBe(true);
    await click('返回讲解');
    expect(container.querySelector('article h3')?.textContent).toBe('例外处置');
  } finally { get.mockRestore(); set.mockRestore(); }
});

it('视频真实进度跨到下一章时，取点击那一刻的题，不误进无题章或旧章', async () => {
  URL.createObjectURL = vi.fn(() => 'blob:lesson');
  URL.revokeObjectURL = vi.fn();
  const pause = vi.spyOn(HTMLMediaElement.prototype, 'pause').mockImplementation(() => {});
  try {
    vi.mocked(downloadInformationDeliveryMedia).mockResolvedValueOnce({
      blob: new Blob(), fileName: 'lesson.mp4', contentType: 'video/mp4',
    });
    await sparse(true);
    const video = container.querySelector('video')!;
    const nav = container.querySelectorAll<HTMLButtonElement>('nav[aria-label="讲解章节"] button');
    await act(async () => nav[1].click());
    expect(hasButton('练习本章')).toBe(false);
    await act(async () => nav[0].click());
    Object.defineProperty(video, 'readyState', { value: 4 });
    video.currentTime = 20.5;
    await click('练习本章');
    expect(container.querySelector('article h3')?.textContent).toBe('审核人先核对什么？');
    expect(pause).toHaveBeenCalled();
    expect(downloadInformationDeliveryMedia).toHaveBeenCalledTimes(1);
  } finally { pause.mockRestore(); }
});

it('离开再点同一章不丢本次错题复练，也不显示之前的正确答案', async () => {
  await render();
  await click('练习这一步');
  await click('直接导入');
  await click('提交判断');
  await click('重新判断');
  await click('拆批并审核');
  await click('提交判断');
  await click('下一题');
  await click('备份');
  await click('提交判断');
  await click('查看练习结果');
  await click('只重练错题');
  await click('直接导入');
  await click('提交判断');
  await click('返回讲解');
  await click('练习这一步');
  expect(hasButton('重新判断')).toBe(true);
  expect(container.textContent).not.toContain('判断正确');
  expect(container.textContent).toContain('错题复练');
  await click('重新判断');
  await click('拆批并审核');
  await click('提交判断');
  await click('查看练习结果');
  await click('返回讲解');
  await click('练习这一步');
  expect(hasButton('提交判断')).toBe(true);
  expect(container.textContent).not.toContain('判断正确');
});

it('同一路由切换身份，重新申请访问，不把上一位读者的内容或定位暴露给下一人', async () => {
  await sparse();
  await click('例外处置');
  await click('练习这一步');
  await click('直接放行');
  await click('提交判断');
  await act(async () => container.querySelector<HTMLElement>('article summary')!.click());
  await click('打开原文与裁定');
  actor = 'no-permission';
  vi.mocked(readInformationDeliveryArchive).mockImplementationOnce(() => new Promise(() => {}));
  await render();
  expect(container.textContent).toContain('正在读取成品');
  expect(container.textContent).not.toContain('先核对备份');
  expect(container.querySelector('mark')).toBeNull();
});

it('从当前步骤进入课程练习，先判断正在读的这一章', async () => {
  await sparse();
  await click('例外处置');
  await click('开始互动练习');
  expect(container.querySelector('article h3')?.textContent).toBe('审核人先核对什么？');
});
