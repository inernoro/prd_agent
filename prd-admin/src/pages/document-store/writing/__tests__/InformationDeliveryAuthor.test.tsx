// @vitest-environment jsdom
import { act } from 'react';
import { webcrypto } from 'node:crypto';
import { createRoot } from 'react-dom/client';
import { MemoryRouter, Routes, Route } from 'react-router-dom';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import InformationDeliveryPage from '../InformationDeliveryPage';
import { getDesignRuntimeCapabilities } from '@/services/real/webPages';
import { generateSpeech, getSpeechRun } from '@/services/real/mcpSpeech';
import type { SpeechRun } from '@/services/contracts/mcpSpeech';
import { assembleInformationDeliveryMedia, addInformationDeliveryCorrection, createDesignArtifactRun, restartDesignArtifactRun, archiveInformationDelivery, findInformationDeliveryRequest } from '@/services/real/webPages';

const taskRead = vi.hoisted(() => vi.fn<(id: string) => string | undefined>());
const progressStream = vi.hoisted(() => vi.fn<() => Promise<void>>());
const session = vi.hoisted(() => ({ deliveryCorrections: [] as { id: string; text: string; revision: number }[],
  speechRevision: 1, shortCourse: false, noDraft: false, fileError: false, courseError: false, staleFiles: false, uploads: false, reserved: false, deliveryWorkspaceRestartedAt: '', failureCode: '', boundaries: [] as string[], questions: [] as string[], hasVideo: true, retryInstruction: '原任务要求' as string | null, status: 'Queued', phase: '等待作者补答', deliveryWaitingSince: '2026-12-17T00:01:00Z' }));
vi.mock('@/services/real/webPages', () => ({
  getDesignRuntimeCapabilities: vi.fn(),
  assembleInformationDeliveryMedia: vi.fn(),
  addInformationDeliveryCorrection: vi.fn(),
  restartDesignArtifactRun: vi.fn(),
  archiveInformationDelivery: vi.fn(),
  createDesignArtifactRun: vi.fn(),
  findInformationDeliveryRequest: vi.fn(),
  listDesignModelOptions: async () => ({ success: true, data: { items: [{ id: 'alternate', label: '备用模型' }] } }),
  listInformationDeliveryTemplates: async () => ({ success: true, data: { templates: [{
    id: 'guide', version: 'v1', title: '说明', useWhen: '培训', exampleTitle: '归档', sections: [],
  }] } }),
  getDesignArtifactRun: async (runId: string) => {
    const error = taskRead(runId);
    if (error) return { success: false, error: { code: error, message: '暂时无法读取' } };
    return session.status === 'Denied'
    ? { success: false, error: { code: 'NOT_FOUND', message: '该任务不可读' } }
    : ({ success: true, data: {
    runId, deliveryTemplateId: 'team-tutorial', ...session,
    deliveryArchive: session.reserved ? { target: 'web-hosting', storeId: 'a', canShareUploads: true } : null,
    uploadedSources: session.uploads ? [{ attachmentId: 'one', fileName: '原文.md', contentHash: 'source' }] : [],
    deliveryPendingBoundaries: session.status === 'Queued' ? session.boundaries : [],
    ...(session.status === 'Done' ? { deliveryResultHash: 'fixed', deliveryMediaFormats: session.hasVideo ? ['video'] : [] } : {}),
  } });
  },
  streamDesignArtifactRun: progressStream,
  readInformationDeliveryFiles: async (_runId: string, path: string) => session.fileError || (session.courseError && path === 'assets/delivery.json')
    ? { success: false, error: { message: '成品文件读取失败' } }
    : ({ success: true, data: {
    files: session.noDraft ? [] : [{ path: 'index.html', draft: session.status !== 'Done' || session.staleFiles }, { path: 'assets/delivery.json', draft: session.status !== 'Done' || session.staleFiles }],
    content: session.noDraft ? undefined : path === 'index.html' ? '<p>提交规则</p>' : JSON.stringify(session.status === 'Done' ? {
      chapters: session.shortCourse
        ? [1, 2, 3, 4, 5].map(i => ({ title: '章节' + i, narration: '讲解' + i, steps: [], basis: [] }))
        : [{ title: '限制', narration: '首次提交当天关闭。'.repeat(165), steps: [], basis: [] }], openQuestions: [],
    } : { chapters: [{ title: '执行人操作', narration: '逐包确认', steps: [],
      basis: ['归档审核规则（knowledge/01-0123456789abcdef/source.md）“分工”段', 'knowledge/author-corrections.md 第三条'] }],
      openQuestions: session.questions }),
  } }),
}));
vi.mock('@/components/web-hosting/designAttachments', () => ({
  DESIGN_ATTACHMENT_ACCEPT: { document: '.md', image: '.png' }, MAX_GENERATE_ATTACHMENTS: 3,
  useDesignAttachmentUploads: () => ({ readyIds: ['source'], items: [{ key: 'source', fileName: '原文.md', status: 'ready' }] }),
}));
vi.mock('@/services/real/mcpSpeech', () => ({
  getSpeechCapabilities: async () => ({ success: true, data: { profiles: [
    { id: 'small', name: '短句', revision: session.speechRevision, formats: ['mp3'], isDefault: true, available: true, maxTextChars: 5, dailyCharacterQuota: 5000 },
    { id: 'long', name: '长文', revision: 3, formats: ['mp3'], available: true, maxTextChars: 88, dailyCharacterQuota: 5000 },
  ] } }),
  getSpeechRun: vi.fn(),
  generateSpeech: vi.fn(async () => ({ success: false, error: { code: 'UNAVAILABLE', message: '语音暂停' } })),
}));
vi.mock('@/hooks/useApplyDocumentTheme', () => ({ useApplyDocumentTheme: vi.fn() }));
vi.mock('@/stores/authStore', () => ({ useAuthStore: (pick: (state: object) => unknown) => pick({
  user: { userId: 'author' }, permissions: ['document-store.write', 'web-pages.write'],
}) }));

let container: HTMLDivElement;
let root: ReturnType<typeof createRoot>;
beforeEach(() => {
  progressStream.mockImplementation(() => new Promise<void>(() => {}));
  session.deliveryCorrections = [];
  session.boundaries = ['37 人'];
  session.questions = ['恰好 200 条怎么提交？'];
  session.hasVideo = true;
  session.retryInstruction = '原任务要求';
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
});
afterEach(() => {
  act(() => root.unmount());
  container.remove();
  session.deliveryWorkspaceRestartedAt = '';
  session.shortCourse = false;
  session.speechRevision = 1;
  session.noDraft = false;
  session.fileError = session.courseError = session.staleFiles = session.uploads = session.reserved = false;
  session.phase = '等待作者补答';
  session.failureCode = '';
  sessionStorage.clear();
  vi.unstubAllGlobals();
  vi.resetAllMocks();
});

async function renderTask(status: 'Queued' | 'Running' | 'Error' | 'Cancelled' | 'Done' | 'Denied') {
  session.status = status;
  session.deliveryWaitingSince = status === 'Queued' ? '2026-12-17T00:01:00Z' : '';
  await act(async () => root.render(<MemoryRouter initialEntries={['/store/a?run=original']}>
    <Routes><Route path="/store/:storeId" element={<InformationDeliveryPage />} /></Routes>
  </MemoryRouter>));
}
it('作者直达页使用当前主题的不透明底色，末行和焦点为手机悬浮入口留出空间', async () => {
  await renderTask('Queued');
  expect(container.querySelector('main')?.classList.contains('bg-[var(--bg-primary)]')).toBe(true);
  const page = container.querySelector('main')!;
  expect(page.classList.contains('pb-[calc(4.5rem+env(safe-area-inset-bottom,0px))]')).toBe(true);
  expect(page.classList.contains('scroll-pb-[calc(4.5rem+env(safe-area-inset-bottom,0px))]')).toBe(true);
});

it('模型只问了一部分时，作者仍能看到从原文发现的等号缺口', async () => {
  await renderTask('Queued');
  const area = container.querySelector('form')!;
  expect(area.textContent).toContain('恰好 37 人');
  expect(area.textContent).toContain('恰好 200 条怎么提交？');
  const fill = Array.from(area.querySelectorAll('button')).find(b => b.textContent === '恰好 37 人')!;
  await act(async () => { fill.click(); fill.click(); });
  expect(area.querySelector('textarea')?.value).toBe('恰好 37 人 时，');
  expect(document.activeElement).toBe(area.querySelector('textarea'));
});
it('原文与草稿追问同一边界时，在带出处的原问题旁提供一次补答', async () => {
  session.boundaries = ['200 条'];
  session.questions = [
    '恰好 200 条时，应单包提交、分包提交，还是采用其他处理？依据冲突边界：《归档操作说明》“提交数量”只覆盖少于 200 条和超过 200 条。',
    '归档任务应遵循哪一条关闭时限？',
    '恰好在首次提交当天 16:00 关闭是否算超时？',
    '谁负责关闭归档任务？',
  ];
  await renderTask('Queued');
  const rows = Array.from(container.querySelectorAll('section[aria-label="待作者裁定"] li'));
  expect(rows.map(row => row.textContent?.replace('补答此项', ''))).toEqual(session.questions);
  const fill = rows[0].querySelector('button')!;
  await act(async () => { fill.click(); });
  expect(container.querySelector('textarea')?.value).toBe('恰好 200 条 时，');
});
it('首稿仍在生成时可主动纠正，只有任务真正停下来才要求作者补答', async () => {
  session.questions = ['当前应该按哪一份资料执行？'];
  await renderTask('Running');
  expect(container.textContent).toContain(session.questions[0]);
  expect(container.textContent).toContain('正在核对草稿');
  expect(container.textContent).not.toContain('请核对后补答');
  expect(container.querySelector('[aria-label="待作者裁定"]')).toBeNull();
  expect(container.querySelector('textarea')?.disabled).toBe(false);
});
it('原文直接引出等号问题时，作者从完整问题旁补答一次，时限问题独立保留', async () => {
  session.boundaries = ['200 条'];
  session.questions = [
    '《归档操作说明》“提交数量”只规定少于 200 条可单包提交、超过 200 条需分包。归档包等于 200 条时，执行人应单包提交还是分包提交？这会改变执行人的准备动作。',
    '两份原文要求的关闭时限不同，以哪条为准？',
  ];
  await renderTask('Queued');
  const rows = container.querySelectorAll('section[aria-label="待作者裁定"] li');
  expect(rows).toHaveLength(2);
  expect(rows[0].textContent).toContain(session.questions[0]);
  expect(rows[1].textContent).toBe(session.questions[1]);
  const fill = rows[0].querySelector('button')!;
  await act(async () => { fill.click(); });
  expect(container.querySelector('textarea')?.value).toBe('恰好 200 条 时，');
});
it('同一草稿只在表单询问一次，保留双方原句、段落和补答操作', async () => {
  session.boundaries = ['200 条'];
  session.questions = [
    '数量边界待裁定：source-A.md（knowledge/upload-01-source-A.md）“提交数量”段写“少于 200 条可单包提交。超过 200 条需分包。”刚好等于 200 条时，执行人应采取什么行动？',
    '归档审核规则（knowledge/01-0123456789abcdef/source.md）“关闭时限”段写“第二个工作日”。source-A.md（knowledge/upload-01-source-A.md）写“当天 16:00 前”。哪条优先？',
    '确认后由谁关闭归档任务？',
  ];
  await renderTask('Queued');
  const course = Array.from(container.querySelectorAll('button')).find(b => b.textContent?.includes('教程与依据'))!;
  await act(async () => { course.click(); });
  const area = container.querySelector('section[aria-label="待作者裁定"]')!;
  expect(area.querySelectorAll('li')).toHaveLength(3);
  expect(area.querySelectorAll('button')).toHaveLength(1);
  expect(area.textContent).toContain('source-A.md（上传文件 1）“提交数量”');
  expect(area.textContent).toContain('归档审核规则（知识库资料 1）“关闭时限”段写“第二个工作日”');
  expect(area.textContent).toContain('写“当天 16:00 前”');
  expect(container.textContent?.split('执行人应采取什么行动？')).toHaveLength(2);
  expect(container.textContent).not.toContain('knowledge/');
  expect(container.textContent).toContain('归档审核规则（知识库资料 1）“分工”段');
  expect(container.textContent).toContain('作者裁定 第三条');
  const fill = area.querySelector('li button') as HTMLButtonElement;
  await act(async () => { fill.click(); fill.click(); });
  expect(container.querySelector('textarea')?.value).toBe('恰好 200 条 时，');
});
it('停止后单独查看教程时不把空白占位展示成需要确认的问题', async () => {
  session.questions = [' ', ''];
  await renderTask('Error');
  const course = Array.from(container.querySelectorAll('button')).find(b => b.textContent?.includes('教程与依据'))!;
  await act(async () => { course.click(); });
  expect(container.textContent).not.toContain('需要作者确认');
});
it('没有补答表单时，保存的草稿仍能独立阅读待裁定项目', async () => {
  session.questions = ['确认后由谁关闭归档任务？'];
  await renderTask('Error');
  const course = Array.from(container.querySelectorAll('button')).find(b => b.textContent?.includes('教程与依据'))!;
  await act(async () => { course.click(); });
  expect(container.textContent).toContain('需要作者确认');
  expect(container.textContent).toContain('确认后由谁关闭归档任务？');
  expect(container.textContent).not.toContain('knowledge/');
});
it('实际稿件的左右两侧都明确待提交记录时，在原问题定位一次补答，保留原引文和关闭时限', async () => {
  session.boundaries = ['200 条'];
  session.questions = [
    '《归档操作说明》的“提交数量”只说明待提交记录少于 200 条时可单包提交、待提交记录超过 200 条时需分包。待提交记录正好 200 条时，执行人应单包提交还是分包？',
    '《归档审核规则-1219.md》的“关闭时限”要求归档任务在首次提交后的第二个工作日关闭；《归档操作说明》的“关闭时限”要求归档任务在首次提交当天 16:00 前关闭。归档任务应采用哪一条关闭时限，另一条是否有不同适用条件？',
  ];
  await renderTask('Queued');
  const panel = container.querySelector('[aria-label="待作者裁定"]')!;
  const rows = Array.from(panel.querySelectorAll('li'));
  expect(rows.map(item => item.textContent?.replace('补答此项', ''))).toEqual(session.questions);
  expect(panel.querySelectorAll('button')).toHaveLength(1);
  await act(async () => rows[0].querySelector('button')!.click());
  expect(container.querySelector('textarea')?.value).toBe('恰好 200 条 时，');
});

it('没有匹配的措辞时，原问题仍是完整一条，原文边界给可单击的快捷输入，不再多问一遍', async () => {
  session.boundaries = ['200 条'];
  session.questions = ['本批记录为两百条，选择整包递交，还是分成小包？请从操作说明核实。'];
  await renderTask('Queued');
  const area = container.querySelector('[aria-label="待作者裁定"]')!;
  expect(Array.from(area.querySelectorAll('li'), el => el.textContent)).toEqual(session.questions);
  expect(area.textContent?.match(/？/g)).toHaveLength(1);
  expect(area.textContent).toContain('恰好 200 条');
  expect(area.textContent).toContain('以下数量的处理方式仍待确认');
  expect(area.textContent).not.toContain('无需重填');
  expect(area.querySelectorAll('button')).toHaveLength(1);
  await act(async () => area.querySelector('button')!.click());
  expect(container.querySelector('textarea')?.value).toBe('恰好 200 条 时，');
  expect(addInformationDeliveryCorrection).not.toHaveBeenCalled();
});

it('空白占位不算问题，原文中两个出处的等号缺口均能明确提问并分别补答', async () => {
  session.boundaries = ['200 条（资料1第2段）', '200 条（资料2第2段）'];
  session.questions = ['', '   '];
  await renderTask('Queued');
  const rows = container.querySelectorAll('section[aria-label="待作者裁定"] li');
  expect(rows).toHaveLength(2);
  for (const [i, row] of Array.from(rows).entries()) {
    expect(row.textContent).toContain('恰好 ' + session.boundaries[i] + ' 时怎么做？');
    await act(async () => row.querySelector('button')!.click());
  }
  expect(container.querySelector('textarea')?.value).toBe(session.boundaries.map(label => '恰好 ' + label + ' 时，').join('\n'));
});

it('不同来源、不同单位、题中提到的数字不能吞掉待补边界，同一数量的追问保留原文', async () => {
  session.boundaries = ['200 条（资料 1 第 2 段）', '200 人', '20 条', '200 条'];
  session.questions = ['恰好200条怎么提交？', '恰好 200 条时由谁审核？', '恰好 20 条款的来源是哪里？', '超过 200 人如何处理？'];
  await renderTask('Queued');
  const area = container.querySelector('section[aria-label="待作者裁定"]')!;
  expect(area.querySelectorAll('li')).toHaveLength(4);
  for (const q of session.questions) expect(area.textContent).toContain(q);
  expect(area.querySelectorAll('button')).toHaveLength(4);
  const actions = area.querySelectorAll('[aria-label="原文未明确的数量处理"] button');
  expect(Array.from(actions, el => el.textContent)).toEqual(['恰好 200 条（资料 1 第 2 段）', '恰好 200 人', '恰好 20 条']);
  for (const action of Array.from(actions)) await act(async () => (action as HTMLButtonElement).click());
  expect(container.querySelector('textarea')?.value).toBe(session.boundaries.slice(0, 3).map(label => '恰好 ' + label + ' 时，').join('\n'));
});
it.each(['应该由谁审核？', '应在几点前关闭？', '如何记录超时原因？', '如何处理超时申请？', '如何提交审批记录？'])('只有相关追问“%s”时仍保留数量处置问题', async (followUp) => {
  session.boundaries = ['200 条'];
  session.questions = ['恰好 200 条时，' + followUp];
  await renderTask('Queued');
  const rows = container.querySelectorAll('section[aria-label="待作者裁定"] li');
  expect(rows).toHaveLength(1);
  expect(rows[0].textContent).toBe(session.questions[0]);
  const action = container.querySelector<HTMLButtonElement>('[aria-label="原文未明确的数量处理"] button')!;
  expect(action.textContent).toBe('恰好 200 条');
  await act(async () => action.click());
  expect(container.querySelector('textarea')?.value).toBe('恰好 200 条 时，');
});
it.each([['200 条', '恰好 200 条时，单包还是分包？'], ['200 小时', '恰好 200 小时怎么处理？']])(
  '按完整边界匹配“%s”，只给实际的处置问题加上补答', async (label, question) => {
    session.boundaries = [label];
    session.questions = [question];
    await renderTask('Queued');
    const rows = container.querySelectorAll('section[aria-label="待作者裁定"] li');
    expect(rows).toHaveLength(1);
    expect(rows[0].querySelector('button')?.textContent).toBe('补答此项');
    expect(rows[0].textContent).toContain(question);
  });
it('等待补答时直接展示待裁定的问题，作者不必切换文件查找', async () => {
  await renderTask('Queued');
  expect(container.querySelector('form')?.textContent).toContain('恰好 200 条怎么提交？');
  expect(container.querySelector('iframe')).toBeTruthy();
});
const correctionDraft = '恰好 200 条也要分包，每包少于 200 条。';
async function startCorrection() {
  await renderTask('Running');
  const field = container.querySelector<HTMLTextAreaElement>('#delivery-correction')!;
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!.call(field, correctionDraft);
    field.dispatchEvent(new Event('input', { bubbles: true }));
  });
}
const byCaption = (value: string) => Array.from(container.querySelectorAll('button')).find(b => b.textContent?.includes(value));
const capability = (enabled: boolean) => ({ success: true, data: { runtimes: [
  { id: 'open-design', enabled, configured: enabled, healthy: enabled, reasonCode: enabled ? null : 'workspace_startup_busy' },
] } }) as never;

it.each(['INVALID_FORMAT', 'NETWORK_ERROR', 'DISCONNECTED', 'SERVER_UNAVAILABLE', 'TIMEOUT'])('首次读取进度遇到 %s 时只重读原任务并连回事件流', async code => {
  vi.useFakeTimers();
  try {
    taskRead.mockReturnValueOnce(code);
    await renderTask('Running');
    expect(container.textContent).toContain('正在重新读取本次任务');
    await act(async () => { await vi.advanceTimersByTimeAsync(1000); });
    expect(taskRead.mock.calls).toEqual([['original'], ['original']]);
    expect(progressStream).toHaveBeenCalledTimes(1);
    expect(byCaption('重试')).toBeUndefined();
    expect(createDesignArtifactRun).not.toHaveBeenCalled();
    expect(restartDesignArtifactRun).not.toHaveBeenCalled();
  } finally { vi.useRealTimers(); }
});

it('首次读取持续失败后保留手动重试，不能自动重新生成', async () => {
  vi.useFakeTimers();
  try {
    taskRead.mockReturnValue('INVALID_FORMAT');
    await renderTask('Running');
    await act(async () => { await vi.advanceTimersByTimeAsync(15000); });
    expect(taskRead).toHaveBeenCalledTimes(4);
    expect(byCaption('重试')).toBeTruthy();
    expect(progressStream).not.toHaveBeenCalled();
    expect(createDesignArtifactRun).not.toHaveBeenCalled();
    expect(restartDesignArtifactRun).not.toHaveBeenCalled();
  } finally { vi.useRealTimers(); }
});

it('读取任务被拒绝时不自动重试', async () => {
  vi.useFakeTimers();
  try {
    taskRead.mockReturnValue('FORBIDDEN');
    await renderTask('Running');
    await act(async () => { await vi.advanceTimersByTimeAsync(15000); });
    expect(taskRead).toHaveBeenCalledTimes(1);
    expect(progressStream).not.toHaveBeenCalled();
  } finally { vi.useRealTimers(); }
});

it.each(['Error', 'Done', 'Cancelled'])('断流后轮询确认 %s，移除过期的进度重连操作', async status => {
  vi.useFakeTimers();
  try {
    progressStream.mockResolvedValueOnce(undefined);
    session.hasVideo = false;
    await renderTask('Running');
    expect(container.textContent).toContain('进度连接已断开');
    expect(byCaption('重连')).toBeTruthy();
    session.status = status;
    await act(async () => { await vi.advanceTimersByTimeAsync(5100); });
    expect(container.querySelector('h2')?.textContent).toBe(
      status === 'Error' ? '生成未完成' : status === 'Cancelled' ? '生成已取消' : '生成结果');
    expect(container.textContent).not.toContain('进度连接已断开');
    expect(byCaption('重连')).toBeUndefined();
    expect(restartDesignArtifactRun).not.toHaveBeenCalled();
    expect(createDesignArtifactRun).not.toHaveBeenCalled();
  } finally { vi.useRealTimers(); }
});

it('工作区中断后才收到断流异常，保留接单状态、未生效的补答与文件错误', async () => {
  vi.useFakeTimers();
  try {
    let disconnect!: () => void;
    progressStream.mockImplementationOnce(() => new Promise<void>((_, reject) => {
      disconnect = () => reject(new Error('stream interrupted'));
    }));
    vi.mocked(getDesignRuntimeCapabilities).mockResolvedValue(capability(false));
    await renderTask('Running');
    session.failureCode = 'workspace_restart_unverified';
    session.deliveryWorkspaceRestartedAt = '2026-12-28T11:02:56Z';
    session.status = 'Error';
    session.deliveryCorrections = [{ id: 'reply', text: correctionDraft, revision: 1 }];
    session.fileError = true;
    await act(async () => { await vi.advanceTimersByTimeAsync(5100); });
    await act(async () => disconnect());
    expect(container.textContent).toContain('工作区清理');
    expect(container.textContent).toContain('已收到，本次未应用');
    expect(container.textContent).toContain(correctionDraft);
    expect(container.textContent).not.toContain('进度连接已断开');
    expect(container.textContent).toContain('成品文件读取失败');
    session.fileError = false;
    await act(async () => byCaption('重连')!.click());
    expect(container.textContent).not.toContain('成品文件读取失败');
    expect(byCaption('重连')).toBeUndefined();
    expect(progressStream).toHaveBeenCalledTimes(1);
    expect(restartDesignArtifactRun).not.toHaveBeenCalled();
    expect(createDesignArtifactRun).not.toHaveBeenCalled();
  } finally { vi.useRealTimers(); }
});

it('已中断任务旁显示当前接单状态，状态恢复不能自动重发', async () => {
  vi.useFakeTimers();
  try {
    session.failureCode = 'workspace_restart_unverified';
    session.deliveryWorkspaceRestartedAt = '2026-12-20T13:07:00Z';
    const probe = vi.mocked(getDesignRuntimeCapabilities);
    probe.mockResolvedValueOnce(capability(false)).mockResolvedValueOnce(capability(true));
    await renderTask('Error');
    expect(container.textContent).toContain('工作区清理');
    expect(container.textContent).toContain('不会自动重发');
    expect(byCaption('用原资料')?.disabled).toBe(true);
    await act(async () => { await vi.advanceTimersByTimeAsync(30_100); });
    expect(container.textContent).toContain('可以接收新任务');
    expect(container.textContent).toContain('可能计费');
    expect(byCaption('用原资料')?.disabled).toBe(false);
    expect(restartDesignArtifactRun).not.toHaveBeenCalled();
    expect(createDesignArtifactRun).not.toHaveBeenCalled();
  } finally { vi.useRealTimers(); }
});

it('任务中断保留正在写的文字，作者主动重试后仍为本地草稿，不擅自代发', async () => {
  vi.useFakeTimers();
  try {
    await startCorrection();
    session.status = 'Error';
    await act(async () => { await vi.advanceTimersByTimeAsync(5100); });
    expect(container.querySelector<HTMLTextAreaElement>('[aria-label="补答草稿"]')?.value).toBe(correctionDraft);
    expect(container.textContent).toContain('未提交');
    const retry = vi.mocked(restartDesignArtifactRun);
    retry.mockResolvedValueOnce({ success: true, data: { runId: 'new-task' } } as never);
    session.status = 'Running';
    await act(async () => byCaption('用原资料')!.click());
    expect(retry).toHaveBeenCalledWith('original', expect.any(String));
    expect(container.querySelector<HTMLTextAreaElement>('#delivery-correction')?.value).toBe(correctionDraft);
    expect(container.querySelector('a[href*="run=new-task"]')).not.toBeNull();
    expect(addInformationDeliveryCorrection).not.toHaveBeenCalled();
    expect(JSON.stringify(sessionStorage)).not.toContain(correctionDraft);
    expect(JSON.stringify(localStorage)).not.toContain(correctionDraft);
  } finally { vi.useRealTimers(); }
});

it.each(['Error', 'Done'])('在途补答不能被清空，晚到的接收回执不能把 %s 变回可补答', async status => {
  vi.useFakeTimers();
  try {
    await startCorrection();
    let finish!: () => void;
    vi.mocked(addInformationDeliveryCorrection).mockImplementationOnce((runId, request) => new Promise(resolve => {
      finish = () => resolve({ success: true, data: { runId, deliveryTemplateId: 'team-tutorial', status: 'Running',
        deliveryCorrectionRevision: 1, deliveryCorrections: [{ ...request, revision: 1 }] } } as never);
    }));
    await act(async () => byCaption('发送纠正')!.click());
    expect.soft(container.querySelector<HTMLTextAreaElement>('#delivery-correction')?.readOnly).toBe(true);
    session.hasVideo = false;
    session.status = status;
    await act(async () => { await vi.advanceTimersByTimeAsync(5100); });
    expect(container.textContent).toContain('正在核对补答回执');
    expect(byCaption('发送纠正')).toBeUndefined();
    expect(byCaption('确认归档')).toBeUndefined();
    if (status === 'Error') expect(byCaption('用原资料')?.disabled).toBe(true);
    await act(async () => finish());
    expect(container.textContent).toContain(status === 'Done' ? '生成结果' : '生成未完成');
    expect(byCaption('发送纠正')).toBeUndefined();
    expect(container.querySelector('[aria-label="补答草稿"]')).toBeNull();
    expect(container.querySelector('[aria-label="作者纠正"]')?.textContent).toContain(correctionDraft);
  } finally { vi.useRealTimers(); }
});

it.each(['same', 'different-id', 'different-text', 'edited'])('补答超时后的定时读取按编号和原话核销，保留后续编辑 %s', async variant => {
  vi.useFakeTimers();
  try {
    await startCorrection();
    const send = vi.mocked(addInformationDeliveryCorrection);
    send.mockResolvedValueOnce({ success: false, error: { code: 'TIMEOUT', message: '提交超时' } } as never);
    await act(async () => byCaption('发送纠正')!.click());
    const { id, text } = send.mock.calls[0][1];
    session.deliveryCorrections = [{ id: variant === 'different-id' ? 'other' : id, revision: 1,
      text: variant === 'different-text' ? '别的内容' : text }];
    if (variant === 'edited') {
      const field = container.querySelector<HTMLTextAreaElement>('#delivery-correction')!;
      await act(async () => {
        Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!.call(field, '审核人逐包确认。');
        field.dispatchEvent(new Event('input', { bubbles: true }));
      });
    }
    session.status = 'Error';
    await act(async () => { await vi.advanceTimersByTimeAsync(5100); });
    const draft = container.querySelector<HTMLTextAreaElement>('[aria-label="补答草稿"]');
    if (variant === 'same') expect(draft).toBeNull();
    else expect(draft?.value).toBe(variant === 'edited' ? '审核人逐包确认。' : correctionDraft);
    expect(send).toHaveBeenCalledTimes(1);
  } finally { vi.useRealTimers(); }
});

it('发送时转入终态，先核对服务回执。未接收的补答不能隐藏或被当成已应用', async () => {
  await startCorrection();
  vi.mocked(addInformationDeliveryCorrection).mockResolvedValueOnce({
    success: false, error: { code: 'DELIVERY_CORRECTION_CLOSED', message: '本轮补答已截止' },
  } as never);
  session.status = 'Error';
  await act(async () => byCaption('发送纠正')!.click());
  expect(container.textContent).toContain('本轮补答已截止');
  expect(container.querySelector<HTMLTextAreaElement>('[aria-label="补答草稿"]')?.value).toBe(correctionDraft);
  expect(container.textContent).not.toContain('已应用，查看修订文件');
  expect(restartDesignArtifactRun).not.toHaveBeenCalled();
});

it('正在补答时成品先到，保留文字给作者决定是否用于修订，不能直接归档', async () => {
  vi.useFakeTimers();
  try {
    await startCorrection();
    session.hasVideo = false;
    session.status = 'Done';
    await act(async () => { await vi.advanceTimersByTimeAsync(5100); });
    expect(byCaption('确认归档')).toBeUndefined();
    expect(container.querySelector<HTMLTextAreaElement>('[aria-label="补答草稿"]')?.value).toBe(correctionDraft);
    await act(async () => byCaption('填入修订意见')!.click());
    expect(container.querySelector<HTMLTextAreaElement>('#revise-delivery')?.value).toBe(correctionDraft);
    expect(container.querySelector('[aria-label="补答草稿"]')).toBeNull();
    expect(restartDesignArtifactRun).not.toHaveBeenCalled();
    expect(archiveInformationDelivery).not.toHaveBeenCalled();
  } finally { vi.useRealTimers(); }
});

it('刷新后仍能看出同一任务发生过恢复，不需重发', async () => {
  session.deliveryWorkspaceRestartedAt = '2026-12-19T00:36:12Z';
  await renderTask('Queued');
  expect(container.textContent).toContain('CDS 重启后，系统已尝试用原资料恢复生成');
  expect(container.textContent).toContain('等待作者补答');
});

it('无法安全恢复时区分工作区失联与已证实的重启', async () => {
  session.failureCode = 'cds_session_lost';
  await renderTask('Error');
  expect(container.textContent).toContain('工作区连接中断');
  expect(container.textContent).not.toContain('CDS 重启');
});
it.each([
  ['workspace_restart_unverified', '核对接单状态'],
  ['workspace_restart_identity_changed', '核对原连接'],
])('作者看到中断后的实际处理结果和下一步 %s', async (code, next) => {
  session.failureCode = code;
  await renderTask('Error');
  expect(container.textContent).toContain('本次恢复未发出新的生成指令');
  expect(container.textContent).not.toContain('未重新发送资料');
  expect(container.textContent).toContain('OpenDesign 运行页');
  expect(container.textContent).toContain(next);
});
it('确认重启后任务无法继续，提示核对资料再发起', async () => {
  session.failureCode = 'agent_session_interrupted_by_cds_restart';
  await renderTask('Error');
  expect(container.textContent).toContain('CDS 重启中断了生成');
  expect(container.textContent).toContain('核对');
});
it('未写出文件就中断时不引导继续等待，原资料不足时隐藏重试', async () => {
  session.noDraft = true;
  session.failureCode = 'cds_session_lost';
  session.retryInstruction = null;
  await renderTask('Error');
  expect(container.textContent).toContain('工作区连接中断');
  expect(container.textContent).not.toContain('等待作者补答');
  expect(container.textContent).not.toContain('工作区写出首个文件后即可预览');
  expect(container.textContent).toContain('本次没有可预览的文件');
  expect(container.textContent).not.toContain('用原资料和作者纠正重试');
});

it('取消后仍可查草稿，不继续等待、补答或归档', async () => {
  session.deliveryWorkspaceRestartedAt = '2026-12-19T00:36:12Z';
  await renderTask('Cancelled');
  expect(container.querySelector('h2')?.textContent).toBe('生成已取消');
  expect(container.textContent).toContain('草稿');
  expect(container.textContent).not.toMatch(/等待作者补答|请继续查看|发送纠正|确认归档/);
});

it('早期中断记录保留会话原因且只显示一次安全提示', async () => {
  session.failureCode = 'open_design_execution_failed';
  session.phase = '网页生成失败：远端已经开始执行，但中途报错退出——CDS 执行会话已中断，当前任务无法继续生成。下一步：请用原资料重新发起，完成后再核对生成结果。';
  await renderTask('Error');
  expect(container.querySelector('[role="alert"]')?.textContent).toContain('工作区连接中断');
  expect(container.textContent).not.toMatch(/远端已经开始执行|联系管理员|CDS 重启/);
  expect(container.textContent).toContain('草稿');
});

it('原资料重试暂时被拒后只核对状态，不自动发起新任务', async () => {
  await renderTask('Error');
  const retry = vi.mocked(restartDesignArtifactRun);
  retry.mockResolvedValue({ success: false, error: { code: 'DESIGN_ARTIFACT_NOT_RESTARTABLE', message: '无法重试' } } as never);
  const find = (label: string) => Array.from(container.querySelectorAll('button')).find(b => b.textContent?.includes(label));
  await act(async () => find('用原资料')!.click());
  expect(find('用原资料')).toBeUndefined();
  expect(find('重新核对任务')).toBeTruthy();
  session.retryInstruction = null;
  await act(async () => find('重新核对任务')!.click());
  expect(find('用原资料')).toBeUndefined();
  session.retryInstruction = '原任务要求';
  await act(async () => find('重新核对任务')!.click());
  expect(find('用原资料')).toBeTruthy();
  expect(retry).toHaveBeenCalledTimes(1);
  expect(container.textContent).toContain('新任务');
});

it('重试回执指向另一份原稿时不跳转，不带出本页草稿，不丢原请求编号', async () => {
  await renderTask('Error');
  const retry = vi.mocked(restartDesignArtifactRun);
  retry.mockResolvedValueOnce({ success: true, data: { runId: 'wrong', restartedFromRunId: 'elsewhere' } } as never);
  await act(async () => byCaption('用原资料')!.click());
  expect(container.querySelector('a[href*="run=original"]')).not.toBeNull();
  expect(sessionStorage.getItem('map-information-delivery-retry:author:a:original')).toBe(retry.mock.calls[0][1]);
  expect(container.textContent).toContain('未收到确认');
});

it('已经回知识库后旧任务的重试回执不抢走当前页面，原请求编号可回查', async () => {
  session.status = 'Error';
  await act(async () => root.render(<MemoryRouter initialEntries={['/store/a?run=original']}>
    <Routes>
      <Route path="/store/:storeId" element={<InformationDeliveryPage />} />
      <Route path="*" element={<div>已回到知识库</div>} />
    </Routes>
  </MemoryRouter>));
  let finish!: () => void;
  const retry = vi.mocked(restartDesignArtifactRun);
  retry.mockImplementationOnce(() => new Promise(resolve => {
    finish = () => resolve({ success: true, data: { runId: 'retry', restartedFromRunId: 'original' } } as never);
  }));
  await act(async () => byCaption('用原资料')!.click());
  await act(async () => Array.from(container.querySelectorAll('a')).find(a => a.textContent === '返回知识库')!.click());
  expect(container.textContent).toBe('已回到知识库');
  await act(async () => finish());
  expect(container.textContent).toBe('已回到知识库');
  expect(sessionStorage.getItem('map-information-delivery-retry:author:a:original')).toBe(retry.mock.calls[0][1]);
});

it('节点明确拒绝后重试使用新请求，网络结果未知时保持原编号', async () => {
  await renderTask('Error');
  const retry = vi.mocked(restartDesignArtifactRun);
  retry.mockResolvedValueOnce({ success: false, error: { code: 'RUNTIME_NOT_READY', message: '暂不可用' }, data: null as never })
    .mockResolvedValue({ success: false, error: { code: 'TIMEOUT', message: '等待超时' }, data: null as never });
  for (let i = 0; i < 3; i++) {
    await act(async () => Array.from(container.querySelectorAll('button')).find(b => b.textContent?.includes('用原资料'))!.click());
  }
  expect(retry).toHaveBeenCalledTimes(3);
  const keys = retry.mock.calls.map(call => call[1]);
  expect(keys[0]).not.toBe(keys[1]);
  expect(keys[1]).toBe(keys[2]);
});

it.each(['SERVER_UNAVAILABLE', 'SERVER_ERROR', 'INVALID_FORMAT', 'UNEXPECTED', 'empty', 'missing-id'])(
  '重试响应 %s 不能证明没有接单，刷新后重用同一编号，收到新任务才释放', async code => {
    await renderTask('Error');
    const retry = vi.mocked(restartDesignArtifactRun);
    const click = () => Array.from(container.querySelectorAll('button')).find(b => b.textContent?.includes('用原资料'))!.click();
    retry.mockResolvedValueOnce((code === 'empty' || code === 'missing-id'
      ? { success: true, data: code === 'empty' ? null : {}, error: null }
      : { success: false, error: { code, message: '响应不完整' } }) as never)
      .mockResolvedValueOnce({ success: true, data: { runId: 'restarted' }, error: null } as never);
    await act(async () => click());
    const key = 'map-information-delivery-retry:author:a:original';
    expect(sessionStorage.getItem(key)).toBe(retry.mock.calls[0][1]);
    expect(container.textContent).toContain('未收到确认');
    await act(async () => root.render(<div />));
    await renderTask('Error');
    await act(async () => click());
    expect(retry.mock.calls[1][1]).toBe(retry.mock.calls[0][1]);
    expect(sessionStorage.getItem(key)).toBeNull();
    expect(container.querySelector('a[href*="run=restarted"]')).not.toBeNull();
  },
);

it('补答提交后代理超时，原话重发沿用同一条补答编号', async () => {
  await renderTask('Queued');
  const submit = vi.mocked(addInformationDeliveryCorrection);
  submit.mockResolvedValue({ success: false, data: null, error: { code: 'SERVER_UNAVAILABLE', message: '服务异常' } } as never);
  await act(async () => Array.from(container.querySelectorAll('button')).find(b => b.textContent === '恰好 37 人')!.click());
  for (let i = 0; i < 2; i++)
    await act(async () => container.querySelector<HTMLButtonElement>('button[type="submit"]')!.click());
  expect(submit).toHaveBeenCalledTimes(2);
  expect(submit.mock.calls[1][1]).toEqual(submit.mock.calls[0][1]);
});

it.each(['INVALID_FORMAT', 'empty', 'missing-id'])('创建回执 %s 后只回查原请求，不丢失任务编号', async code => {
  const create = vi.mocked(createDesignArtifactRun);
  create.mockResolvedValueOnce((code === 'INVALID_FORMAT'
    ? { success: false, error: { code, message: '响应截断' } }
    : { success: true, data: code === 'empty' ? null : {}, error: null }) as never);
  const lookup = vi.mocked(findInformationDeliveryRequest);
  lookup.mockResolvedValueOnce({ success: true, data: { runId: 'original' }, error: null });
  session.status = 'Queued';
  await act(async () => root.render(<MemoryRouter initialEntries={['/store/a']}>
    <Routes><Route path="/store/:storeId" element={<InformationDeliveryPage />} /></Routes>
  </MemoryRouter>));
  await act(async () => Array.from(container.querySelectorAll('button')).find(b => b.textContent === '使用模板')!.click());
  await act(async () => container.querySelector<HTMLButtonElement>('[aria-label="开始生成"]')!.click());
  expect(lookup).toHaveBeenCalledWith(create.mock.calls[0][0].deliveryRequestId, expect.any(Number));
  expect(create).toHaveBeenCalledTimes(1);
  expect(container.querySelector('a[href*="run=original"]')).not.toBeNull();
});

it('默认配音分段过多时先提示，作者可明确选择能容纳整份讲稿的配置', async () => {
  await renderTask('Done');
  expect(generateSpeech).not.toHaveBeenCalled();
  expect(container.textContent).not.toContain('确认并归档');
  const alternative = Array.from(container.querySelectorAll('button')).find(b => b.textContent?.includes('长文'));
  expect(alternative).toBeTruthy();
  await act(async () => alternative!.click());
  expect(generateSpeech).toHaveBeenCalledWith(expect.objectContaining({ profileId: 'long', profileRevision: 3 }));
  expect(container.textContent).not.toContain('确认并归档');
});

it('无权读取时终止加载，不再展示生成中和空预览', async () => {
  await renderTask('Denied');
  expect(container.querySelector('[role=alert]')?.textContent).toContain('该任务不可读');
  expect(container.textContent).not.toContain('正在读取任务');
  expect(container.querySelector('[aria-label="文件预览"]')).toBeNull();
});

it.each([18_000, 34_000])('等待冷启动时刷新，回查原请求并进入 %d 毫秒后才出现的任务', async (latency) => {
  vi.useFakeTimers();
  try {
    session.status = 'Queued';
    const requestId = crypto.randomUUID();
    const key = 'map-information-delivery-admission:author:a';
    sessionStorage.setItem(key, requestId);
    const lookup = vi.mocked(findInformationDeliveryRequest);
    const accepted = Date.now() + latency;
    lookup.mockImplementation(async () => ({
      success: true, error: null, data: Date.now() < accepted ? null : { runId: 'original' },
    }));
    await act(async () => root.render(<MemoryRouter initialEntries={['/store/a']}>
      <Routes><Route path="/store/:storeId" element={<InformationDeliveryPage />} /></Routes>
    </MemoryRouter>));
    await act(async () => vi.advanceTimersByTimeAsync(latency - 2_000).then(() => {}));
    expect(container.textContent).toContain('正在恢复');
    expect(container.textContent).not.toContain('使用模板');
    await act(async () => vi.advanceTimersByTimeAsync(4_000).then(() => {}));
    expect(lookup).toHaveBeenLastCalledWith(requestId, expect.any(Number));
    expect(container.querySelector('a[href*="run=original"]')).not.toBeNull();
    expect(createDesignArtifactRun).not.toHaveBeenCalled();
    expect(sessionStorage.getItem(key)).toBeNull();
  } finally {
    vi.useRealTimers();
  }
});

it('持续断网无法确认接单时保留原编号，手动重查只恢复原任务', async () => {
  vi.useFakeTimers();
  try {
    session.status = 'Queued';
    const requestId = crypto.randomUUID();
    const key = 'map-information-delivery-admission:author:a';
    sessionStorage.setItem(key, requestId);
    const lookup = vi.mocked(findInformationDeliveryRequest);
    lookup.mockResolvedValue({ success: false, data: null, error: { code: 'TIMEOUT', message: '读取超时' } });
    await act(async () => root.render(<MemoryRouter initialEntries={['/store/a']}>
      <Routes><Route path="/store/:storeId" element={<InformationDeliveryPage />} /></Routes>
    </MemoryRouter>));
    await act(async () => vi.advanceTimersByTimeAsync(42_000).then(() => {}));
    expect(container.textContent).not.toContain('使用模板');
    expect(sessionStorage.getItem(key)).toBe(requestId);
    lookup.mockResolvedValue({ success: true, error: null, data: { runId: 'original' } });
    await act(async () => container.querySelector<HTMLButtonElement>('[role="alert"] button')!.click());
    expect(lookup).toHaveBeenLastCalledWith(requestId, expect.any(Number));
    expect(container.querySelector('a[href*="run=original"]')).not.toBeNull();
    expect(sessionStorage.getItem(key)).toBeNull();
    expect(createDesignArtifactRun).not.toHaveBeenCalled();
  } finally {
    vi.useRealTimers();
  }
});

it('引用资料的请求尚未完成时离开作者页，会取消原请求并保留编号供回查', async () => {
  await act(async () => root.render(<MemoryRouter initialEntries={['/store/a']}>
    <Routes><Route path="/store/:storeId" element={<InformationDeliveryPage />} /></Routes>
  </MemoryRouter>));
  await act(async () => Array.from(container.querySelectorAll('button')).find(b => b.textContent === '使用模板')!.click());
  const create = vi.mocked(createDesignArtifactRun);
  create.mockReturnValueOnce(new Promise(() => {}));
  await act(async () => container.querySelector<HTMLButtonElement>('[aria-label="开始生成"]')!.click());
  const [request, signal] = create.mock.calls[0];
  await act(async () => root.render(<div />));
  expect(signal?.aborted).toBe(true);
  expect(sessionStorage.getItem('map-information-delivery-admission:author:a')).toBe(request.deliveryRequestId);
});

it('核对工作区时不重复提交，未接单时明确说明未创建任务并保留资料', async () => {
  await act(async () => root.render(<MemoryRouter initialEntries={['/store/a']}>
    <Routes><Route path="/store/:storeId" element={<InformationDeliveryPage />} /></Routes>
  </MemoryRouter>));
  await act(async () => Array.from(container.querySelectorAll('button')).find(b => b.textContent === '使用模板')!.click());
  const create = vi.mocked(createDesignArtifactRun);
  let rejectStart!: () => void;
  create.mockImplementationOnce(() => new Promise(resolve => {
    rejectStart = () => resolve({ success: false, data: null as never, error: { code: 'RUNTIME_NOT_READY', message: '尚未就绪' } });
  }));
  const start = container.querySelector<HTMLButtonElement>('[aria-label="开始生成"]')!;
  const prompt = container.querySelector<HTMLTextAreaElement>('#information-delivery-instruction')!;
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!.call(prompt, '保留处理时限与例外。');
    prompt.dispatchEvent(new Event('input', { bubbles: true }));
  });
  const files = () => container.querySelector('[aria-label="已放入的资料"]');
  expect(files()?.textContent).toContain('原文.md');
  await act(async () => start.click());
  expect(container.textContent).toContain('核对资料和 OpenDesign 工作区');
  expect(start.disabled).toBe(true);
  expect(prompt.value).toBe('保留处理时限与例外。');
  expect(files()?.textContent).toContain('原文.md');
  expect(prompt.matches(':disabled')).toBe(true);
  expect(files()?.querySelector('button')?.matches(':disabled')).toBe(true);
  expect(container.querySelector('select[aria-label="选择模型"]')?.matches(':disabled')).toBe(true);
  await act(async () => { start.click(); rejectStart(); });
  expect(create).toHaveBeenCalledTimes(1);
  expect(sessionStorage.getItem('map-information-delivery-admission:author:a')).toBeNull();
  expect(container.textContent).toContain('未创建任务');
  expect(container.textContent).toContain('资料已保留');
  expect(container.textContent).toContain('OpenDesign 运行');
  const statusLink = container.querySelector<HTMLAnchorElement>('a[href="/web-pages/opendesign"]')!;
  expect(statusLink.target).toBe('_blank');
  expect(statusLink.rel).toContain('noopener');
  expect(getDesignRuntimeCapabilities).toHaveBeenCalledTimes(1);
  expect(start.disabled).toBe(false);
  expect(prompt.value).toBe('保留处理时限与例外。');
  expect(prompt.matches(':disabled')).toBe(false);
  expect(files()?.textContent).toContain('原文.md');
  expect(files()?.querySelector('button')?.matches(':disabled')).toBe(false);
});

it('模板页不显示选择器，使用模板后可留空提示词指定模型，切换模型建立独立请求', async () => {
  await act(async () => root.render(<MemoryRouter initialEntries={['/store/a']}>
    <Routes><Route path="/store/:storeId" element={<InformationDeliveryPage />} /></Routes>
  </MemoryRouter>));
  expect(container.querySelector('select')).toBeNull();
  await act(async () => Array.from(container.querySelectorAll('button')).find(b => b.textContent === '使用模板')!.click());
  const picker = container.querySelector<HTMLSelectElement>('select[aria-label="选择模型"]');
  expect(picker?.value).toBe('');
  const create = vi.mocked(createDesignArtifactRun);
  create.mockResolvedValue({ success: false, data: null as never, error: { code: 'DESIGN_MODEL_UNAVAILABLE', message: '请选择可用模型' } });
  const start = () => container.querySelector<HTMLButtonElement>('[aria-label="开始生成"]')!.click();
  await act(async () => start());
  await act(async () => {
    picker!.value = 'alternate';
    picker!.dispatchEvent(new Event('change', { bubbles: true }));
  });
  await act(async () => start());
  expect(create).toHaveBeenCalledTimes(2);
  const [first, second] = create.mock.calls.map(([request]) => request);
  expect(first.modelOptionId).toBeUndefined();
  expect(second).toMatchObject({ modelOptionId: 'alternate', instruction: '', attachmentIds: ['source'] });
  expect(second.deliveryRequestId).not.toBe(first.deliveryRequestId);
});

it('未确认成品能带原文与裁定另开修订，保留原结果且同一次提交只重开一版', async () => {
  vi.stubGlobal('crypto', webcrypto);
  await renderTask('Done');
  const retry = vi.mocked(restartDesignArtifactRun);
  retry.mockResolvedValue({ success: false, error: { code: 'NETWORK_ERROR', message: '连接中断' } } as never);
  const input = container.querySelector<HTMLTextAreaElement>('#revise-delivery');
  expect(input).toBeTruthy();
  const submit = Array.from(container.querySelectorAll('button')).find(b => b.textContent === '保留原版并修订')!;
  expect(submit.disabled).toBe(true);
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!.call(input, '应是关闭超时');
    input!.dispatchEvent(new Event('input', { bubbles: true }));
  });
  // The revision key uses Web Crypto. React's act() cannot flush a pending
  // digest, so wait for the corresponding request before unmounting the page.
  await act(async () => {
    submit.click();
    submit.click();
    await vi.waitFor(() => expect(retry).toHaveBeenCalledTimes(1));
  });
  expect(retry).toHaveBeenCalledTimes(1);
  expect(retry).toHaveBeenCalledWith('original', expect.any(String), { resultHash: 'fixed', correction: '应是关闭超时' });
  expect(input!.value).toBe('应是关闭超时');
  await act(async () => root.render(null));
  await renderTask('Done');
  const again = container.querySelector<HTMLTextAreaElement>('#revise-delivery')!;
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!.call(again, '  应是关闭超时  ');
    again.dispatchEvent(new Event('input', { bubbles: true }));
  });
  const button = Array.from(container.querySelectorAll('button')).find(b => b.textContent === '保留原版并修订')!;
  await act(async () => {
    button.click();
    await vi.waitFor(() => expect(retry).toHaveBeenCalledTimes(2));
  });
  expect(retry).toHaveBeenCalledTimes(2);
  expect(retry.mock.calls[0][1]).toEqual(retry.mock.calls[1][1]);
});

it('作者停在网页时，后台待答读取失败也有重连入口', async () => {
  session.courseError = true;
  session.boundaries = [];
  session.questions = ['本轮核实哪一项？'];
  await renderTask('Queued');
  expect(container.textContent).toContain('本轮待答问题读取失败');
  expect(container.querySelector('[aria-label="待作者裁定"]')).toBeNull();
  session.courseError = false;
  await act(async () => Array.from(container.querySelectorAll('button')).find(b => b.textContent === '重连')!.click());
  expect(container.querySelector('[aria-label="待作者裁定"]')?.textContent).toContain(session.questions[0]);
  expect(container.textContent).not.toContain('本轮待答问题读取失败');
});

it('生成转为等待时只显示本轮问题，读取失败不重新要求回答旧稿，重连保留已写的补答', async () => {
  vi.useFakeTimers();
  try {
    session.boundaries = [];
    session.questions = ['旧稿的假设问题'];
    await renderTask('Running');
    await act(async () => Array.from(container.querySelectorAll('button')).find(b => b.textContent?.includes('教程与依据'))!.click());
    expect(container.textContent).toContain('旧稿的假设问题');
    const input = container.querySelector('textarea')!;
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!.call(input, '保留作者刚输入的意见');
      input.dispatchEvent(new Event('input', { bubbles: true }));
    });
    session.fileError = true;
    session.status = 'Queued';
    session.deliveryWaitingSince = '2026-12-17T01:00:00Z';
    session.questions = ['本轮问题'];
    await act(async () => vi.advanceTimersByTimeAsync(5000));
    expect(container.textContent).toContain('成品文件读取失败');
    expect(container.textContent).not.toContain('旧稿的假设问题');
    session.fileError = false;
    await act(async () => Array.from(container.querySelectorAll('button')).find(b => b.textContent === '重连')!.click());
    expect(container.querySelector('[aria-label="待作者裁定"]')?.textContent).toContain('本轮问题');
    expect(container.querySelector('textarea')?.value).toBe('保留作者刚输入的意见');
  } finally {
    session.fileError = false;
    vi.useRealTimers();
  }
});

it('等待补答转成完成，文件读取失败时撤下草稿，重连拿到成品才能确认', async () => {
  vi.useFakeTimers();
  try {
    session.hasVideo = false;
    await renderTask('Queued');
    expect(container.textContent).toContain('草稿');
    session.fileError = true;
    session.status = 'Done';
    session.deliveryWaitingSince = '';
    await act(async () => vi.advanceTimersByTimeAsync(5000));
    expect(container.textContent).toContain('成品文件读取失败');
    expect(container.textContent).not.toContain('确认并归档');
    expect(container.querySelector('iframe')).toBeNull();
    session.fileError = false;
    await act(async () => Array.from(container.querySelectorAll('button')).find(b => b.textContent === '重连')!.click());
    expect(container.textContent).toContain('确认并归档');
    expect(container.querySelector('iframe')).not.toBeNull();
  } finally {
    vi.useRealTimers();
  }
});

it('完成状态仍只读到草稿时，不能将它当成成品确认', async () => {
  session.hasVideo = false;
  session.staleFiles = true;
  await renderTask('Done');
  expect(container.textContent).not.toContain('确认并归档');
  expect(container.textContent).toContain('重连');
});

it('核对同版的另一份文件时保留作者选择的归档去向与原件权限', async () => {
  session.hasVideo = false;
  session.uploads = true;
  await renderTask('Done');
  const target = container.querySelector('select')!;
  await act(async () => {
    target.value = 'web-hosting';
    target.dispatchEvent(new Event('change', { bubbles: true }));
    container.querySelector<HTMLInputElement>('input[type=checkbox]')!.click();
  });
  await act(async () => Array.from(container.querySelectorAll<HTMLButtonElement>('nav button')).find(b => b.textContent?.includes('教程与依据'))!.click());
  expect(container.textContent).toContain('首次提交当天关闭');
  expect(container.querySelector('select')?.value).toBe('web-hosting');
  expect(container.querySelector<HTMLInputElement>('input[type=checkbox]')?.checked).toBe(true);
});

it('提交后锁定去向和原件权限，归档入口以回执为准', async () => {
  session.hasVideo = false;
  session.uploads = true;
  await renderTask('Done');
  const archive = vi.mocked(archiveInformationDelivery);
  let finish!: () => void;
  archive.mockImplementation(() => new Promise(resolve => {
    finish = () => resolve({ success: true, error: null, data: { readerPath: '/receipt', artifactId: 'site', target: 'web-hosting' } });
  }));
  const target = container.querySelector('select')!;
  const [sharing, confirm] = Array.from(container.querySelectorAll<HTMLInputElement>('input[type=checkbox]'));
  await act(async () => confirm.click());
  await act(async () => Array.from(container.querySelectorAll('button')).find(b => b.textContent === '归档')!.click());
  expect(archive).toHaveBeenCalledWith('a', 'original', expect.objectContaining({ target: 'knowledge-base', canShareUploads: false }));
  expect(target.disabled && sharing.disabled && confirm.disabled).toBe(true);
  await act(async () => finish());
  expect(container.querySelector('a[href="/web-pages?openSite=site"]')).not.toBeNull();
});

it('归档失败后作者可重新核对或修订', async () => {
  session.hasVideo = false;
  await renderTask('Done');
  vi.mocked(archiveInformationDelivery).mockResolvedValue({ success: false, data: null, error: { code: 'UNAVAILABLE', message: '稍后重试' } });
  await act(async () => container.querySelector<HTMLInputElement>('input[type=checkbox]')!.click());
  await act(async () => Array.from(container.querySelectorAll('button')).find(b => b.textContent === '归档')!.click());
  expect(container.textContent).toContain('稍后重试');
  expect(container.querySelector<HTMLTextAreaElement>('#revise-delivery')?.disabled).toBe(false);
});

it('已确认但未写完的归档只允许按原去向和共享范围继续', async () => {
  session.hasVideo = false;
  session.uploads = session.reserved = true;
  await renderTask('Done');
  const target = container.querySelector('select')!;
  const [sharing, confirm] = Array.from(container.querySelectorAll<HTMLInputElement>('input[type=checkbox]'));
  expect(target.value).toBe('web-hosting');
  expect(target.disabled && sharing.disabled && sharing.checked).toBe(true);
  expect(container.textContent).toContain('继续归档');
  await act(async () => confirm.click());
  const archive = vi.mocked(archiveInformationDelivery);
  archive.mockResolvedValue({ success: true, error: null, data: { readerPath: '/receipt', artifactId: 'site', target: 'web-hosting' } });
  await act(async () => Array.from(container.querySelectorAll('button')).find(b => b.textContent === '继续归档')!.click());
  expect(archive).toHaveBeenCalledWith('a', 'original', expect.objectContaining({ target: 'web-hosting', canShareUploads: true }));
  expect(container.textContent).toContain('打开已归档成品');
});

it('归档期间锁定修订，完成后只能打开原来的确认版', async () => {
  session.hasVideo = false;
  await renderTask('Done');
  const archive = vi.mocked(archiveInformationDelivery);
  let finish!: () => void;
  archive.mockImplementation(() => new Promise(resolve => {
    finish = () => resolve({ success: true, error: null, data: { readerPath: '/receipt', artifactId: 'original', target: 'knowledge-base' } });
  }));
  await act(async () => container.querySelector<HTMLInputElement>('input[type=checkbox]')!.click());
  await act(async () => Array.from(container.querySelectorAll('button')).find(b => b.textContent === '归档')!.click());
  expect(archive).toHaveBeenCalledOnce();
  expect(container.querySelector<HTMLTextAreaElement>('#revise-delivery')?.disabled).toBe(true);
  await act(async () => finish());
  expect(container.textContent).toContain('打开已归档成品');
  expect(container.querySelector('#revise-delivery')).toBeNull();
});

it('主 CDS 草稿提问带数量主语时只列两问并将补答定位到数量问题', async () => {
  session.boundaries = ['200 条'];
  session.questions = [
    '关闭归档任务应采用哪一条规则：《归档审核规则-1219.md》“关闭时限”规定的首次提交后的第二个工作日，还是《source-A.md》“关闭时限”规定的首次提交当天 16:00 前？这一裁定会直接改变执行人的关闭时间。',
    '提交数量正好为 200 条时，应单包提交还是分包？《source-A.md》“提交数量”只覆盖少于 200 条和超过 200 条，未覆盖等于 200 条；这一裁定会直接改变执行人的提交方式。',
  ];
  await renderTask('Queued');
  const rows = Array.from(container.querySelectorAll('section[aria-label="待作者裁定"] li'));
  expect(rows.map(row => row.textContent?.replace('补答此项', ''))).toEqual(session.questions);
  expect(rows[0].querySelector('button')).toBeNull();
  await act(async () => rows[1].querySelector('button')!.click());
  expect(container.querySelector('textarea')?.value).toBe('恰好 200 条 时，');
});

const voice = (id: string, status = 'completed') => ({ success: true, error: null, data: { id, status, stage: '配音处理中' } as SpeechRun } as const);
const noProgress = (code: string) => ({ success: false, data: null, error: { code, message: '无法查询当前配音' } } as const);
const tick = (ms: number) => act(async () => { await vi.advanceTimersByTimeAsync(ms); });
async function fourthVoicePending() {
  vi.useFakeTimers();
  session.shortCourse = true;
  let i = 0;
  vi.mocked(generateSpeech).mockImplementation(async () => voice(String(++i), i === 4 ? 'queued' : 'completed'));
  vi.mocked(assembleInformationDeliveryMedia).mockResolvedValue({ success: false, data: null, error: { code: 'UNAVAILABLE', message: '尚未合成' } });
  await renderTask('Done');
  expect(generateSpeech).toHaveBeenCalledTimes(4);
}

afterEach(() => { vi.useRealTimers(); });

it.each([
  ['generating', '正在等待下一分钟的配音额度'],
  ['queued', '正在等待下一分钟的配音额度'],
  ['queued', '配音排队中，预计北京时间 12/28 14:00:00 自动继续，个人扩容后可提前'],
])('配音状态 %s 展示“%s”，刷新不重发，恢复后合成一次', async (status, stage) => {
  const waiting = voice('4', status);
  waiting.data.stage = stage;
  vi.mocked(getSpeechRun).mockImplementation(async id => id === '4' ? waiting : voice(id));
  await fourthVoicePending();
  await tick(2500);
  expect(container.textContent).toContain('第 4 / 5 章');
  expect(container.textContent).toContain(waiting.data.stage);
  expect(container.textContent).not.toContain('重新配音');
  expect(generateSpeech).toHaveBeenCalledTimes(4);
  expect(vi.mocked(generateSpeech).mock.calls[3][0]).toMatchObject({ waitForProviderWindow: true });
  await act(async () => root.render(null));
  await renderTask('Done');
  await tick(190_000);
  expect(generateSpeech).toHaveBeenCalledTimes(4);
  expect(container.textContent).toContain(waiting.data.stage);
  expect(assembleInformationDeliveryMedia).not.toHaveBeenCalled();
  vi.mocked(getSpeechRun).mockResolvedValue(voice('4'));
  await tick(2500);
  expect(generateSpeech).toHaveBeenCalledTimes(5);
  expect(assembleInformationDeliveryMedia).toHaveBeenCalledTimes(1);
  expect(assembleInformationDeliveryMedia).toHaveBeenCalledWith('a', 'original', ['1', '2', '3', '4', '5']);
});

it.each(['SERVER_UNAVAILABLE', 'INVALID_FORMAT'])('配音进度短时 %s 时提示原章节并查询同一段，已完成的三段不重做', async code => {
  vi.mocked(getSpeechRun).mockResolvedValueOnce(noProgress(code)).mockResolvedValueOnce(voice('4'));
  await fourthVoicePending();
  await tick(2500);
  expect(container.textContent).toContain('第 4 / 5 章');
  expect(container.textContent).toContain('自动重试');
  expect(container.textContent).not.toContain('确认并归档');
  expect(assembleInformationDeliveryMedia).not.toHaveBeenCalled();
  await tick(20_000);
  expect(vi.mocked(getSpeechRun).mock.calls.map(([id]) => id)).toEqual(['4', '4']);
  expect(generateSpeech).toHaveBeenCalledTimes(5);
  expect(assembleInformationDeliveryMedia).toHaveBeenCalledTimes(1);
  expect(assembleInformationDeliveryMedia).toHaveBeenCalledWith('a', 'original', ['1', '2', '3', '4', '5']);
});

it.each(['PERMISSION_DENIED', 'UNAUTHORIZED', 'other-id'])('配音进度返回网页后读到 %s，立即停止，不再配音或合成', async mode => {
  const result = mode === 'other-id' ? voice('not-mine') : noProgress(mode);
  vi.mocked(getSpeechRun).mockResolvedValueOnce(noProgress('INVALID_FORMAT')).mockResolvedValue(result);
  await fourthVoicePending();
  await tick(60_000);
  expect(vi.mocked(getSpeechRun).mock.calls.map(([id]) => id)).toEqual(['4', '4']);
  expect(generateSpeech).toHaveBeenCalledTimes(4);
  expect(assembleInformationDeliveryMedia).not.toHaveBeenCalled();
  expect(container.querySelector('[role="alert"]')).not.toBeNull();
  expect(container.textContent).not.toContain('确认并归档');
});

it.each(['NETWORK_ERROR', 'INVALID_FORMAT'])('连续读取遇到 %s 达到上限才提示手动继续，继续只查原配音任务', async code => {
  vi.mocked(getSpeechRun).mockResolvedValue(noProgress(code));
  await fourthVoicePending();
  await tick(60_000);
  expect(getSpeechRun).toHaveBeenCalledTimes(4);
  expect(generateSpeech).toHaveBeenCalledTimes(4);
  expect(assembleInformationDeliveryMedia).not.toHaveBeenCalled();
  vi.mocked(getSpeechRun).mockResolvedValue(voice('4'));
  const resume = Array.from(container.querySelectorAll('button')).find(b => b.textContent === '继续查看讲解进度');
  expect(resume).toBeTruthy();
  await act(async () => resume!.click());
  await tick(3000);
  expect(vi.mocked(getSpeechRun).mock.calls.map(([id]) => id)).toEqual(['4', '4', '4', '4', '4']);
  expect(generateSpeech).toHaveBeenCalledTimes(5);
  expect(assembleInformationDeliveryMedia).toHaveBeenCalledTimes(1);
  expect(assembleInformationDeliveryMedia).toHaveBeenCalledWith('a', 'original', ['1', '2', '3', '4', '5']);
});

it.each(['PERMISSION_DENIED', 'RUN_NOT_FOUND', 'unknown', 'failed', 'cancelled', 'other-id'])(
  '状态为 %s 时不自动再配音、合成或放开归档', async mode => {
    const result = mode === 'other-id' ? voice('not-mine') : mode === mode.toUpperCase() ? noProgress(mode) : voice('4', mode);
    vi.mocked(getSpeechRun).mockResolvedValue(result);
    await fourthVoicePending();
    await tick(30_000);
    expect(getSpeechRun).toHaveBeenCalledTimes(1);
    expect(generateSpeech).toHaveBeenCalledTimes(4);
    expect(assembleInformationDeliveryMedia).not.toHaveBeenCalled();
    expect(container.querySelector('[role="alert"]')).not.toBeNull();
    expect(container.textContent).not.toContain('确认并归档');
    if (mode === 'failed' || mode === 'cancelled') {
      expect(container.textContent).toContain('重新配音');
      expect(container.textContent).not.toContain('继续查看讲解进度');
      expect(sessionStorage.getItem('map-delivery-original-fixed-small-1-3-0')).toBeNull();
    }
  });

it('等待重查期间离开页面，中止原请求并取消后续查询', async () => {
  vi.mocked(getSpeechRun).mockResolvedValue(noProgress('TIMEOUT'));
  await fourthVoicePending();
  await tick(2500);
  const options = vi.mocked(getSpeechRun).mock.calls[0][1];
  expect(options?.timeoutMs).toBeGreaterThan(0);
  await act(async () => root.render(null));
  expect(options?.signal?.aborted).toBe(true);
  await tick(45_000);
  expect(getSpeechRun).toHaveBeenCalledTimes(1);
  expect(generateSpeech).toHaveBeenCalledTimes(4);
  expect(assembleInformationDeliveryMedia).not.toHaveBeenCalled();
});

it('读取遇到短时故障后刷新，仍查原配音，配置版本变化时不自动改配', async () => {
  vi.mocked(getSpeechRun).mockResolvedValue(noProgress('SERVER_UNAVAILABLE'));
  await fourthVoicePending();
  await tick(2500);
  await act(async () => root.render(null));
  session.speechRevision = 2;
  vi.mocked(getSpeechRun).mockImplementation(async id => voice(id));
  await renderTask('Done');
  await tick(30_000);
  expect(generateSpeech).toHaveBeenCalledTimes(4);
  expect(vi.mocked(getSpeechRun).mock.calls.at(-1)?.[0]).toBe('4');
  expect(container.textContent).toContain('配置已变化');
  expect(assembleInformationDeliveryMedia).not.toHaveBeenCalled();
});

it('明确选择重配才提交新的失败段，之前完成的配音继续沿用', async () => {
  vi.mocked(getSpeechRun).mockResolvedValue(voice('4', 'failed'));
  await fourthVoicePending();
  await tick(3500);
  const retry = Array.from(container.querySelectorAll('button')).find(b => b.textContent?.includes('重新配音当前段'));
  expect(retry?.textContent).toContain('可能计费');
  await act(async () => retry!.click());
  expect(vi.mocked(generateSpeech).mock.calls.map(([v]) => v.text)).toEqual(['讲解1', '讲解2', '讲解3', '讲解4', '讲解4', '讲解5']);
  expect(vi.mocked(generateSpeech).mock.calls[4][0].clientRequestId).toMatch(/-3-0-1$/);
  expect(assembleInformationDeliveryMedia).toHaveBeenCalledWith('a', 'original', ['1', '2', '3', '5', '6']);
});

it('升级后旧版自动写下的重试序号不代表作者确认重新配音', async () => {
  session.shortCourse = true;
  sessionStorage.setItem('map-delivery-original-fixed-small-1-0-0', '1');
  await renderTask('Done');
  expect(generateSpeech).not.toHaveBeenCalled();
  expect(container.textContent).toContain('可能计费');
});

it('首次提交未获确认时需要明示再次提交的影响，原请求编号不变', async () => {
  session.shortCourse = true;
  vi.mocked(generateSpeech).mockResolvedValue(noProgress('SERVER_UNAVAILABLE'));
  await renderTask('Done');
  expect(container.textContent).not.toContain('继续查看讲解进度');
  const resend = Array.from(container.querySelectorAll('button')).find(b => b.textContent?.includes('重试提交'));
  expect(resend?.textContent).toContain('可能计费');
  await act(async () => resend!.click());
  expect(generateSpeech).toHaveBeenCalledTimes(2);
  expect(vi.mocked(generateSpeech).mock.calls[1][0].clientRequestId).toEqual(vi.mocked(generateSpeech).mock.calls[0][0].clientRequestId);
});

it.each(['SERVER_UNAVAILABLE', 'INVALID_FORMAT'])('提交回执为 %s 后刷新也需要主动重试，避免自动提交未确认的请求', async code => {
  session.shortCourse = true;
  vi.mocked(generateSpeech).mockResolvedValue(noProgress(code));
  await renderTask('Done');
  await act(async () => root.render(null));
  await renderTask('Done');
  expect(generateSpeech).toHaveBeenCalledTimes(1);
  expect(container.textContent).toContain('重试提交');
  expect(assembleInformationDeliveryMedia).not.toHaveBeenCalled();
});
