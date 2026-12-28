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
  vi.clearAllMocks();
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
