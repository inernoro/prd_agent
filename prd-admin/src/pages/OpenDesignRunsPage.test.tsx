// @vitest-environment jsdom
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { MemoryRouter } from 'react-router-dom';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { cancelDesignArtifactRun, getDesignArtifactRun, getDesignRuntimeCapabilities, listOpenDesignRuns, readInformationDeliveryFiles, readOpenDesignRunEvents, type DesignRuntimeCapability, type OpenDesignRun } from '@/services/real/webPages';
import OpenDesignRunsPage from './OpenDesignRunsPage';

vi.mock('@/services/real/webPages', () => ({
  cancelDesignArtifactRun: vi.fn(),
  getDesignArtifactRun: vi.fn(),
  getDesignRuntimeCapabilities: vi.fn(), listOpenDesignRuns: vi.fn(), readOpenDesignRunEvents: vi.fn(), readInformationDeliveryFiles: vi.fn(),
}));

const date = '2026-11-20T01:50:00+08:00';
const run: OpenDesignRun = {
  runId: 'run-a', title: '流程教程', sourceSurface: 'knowledge-base', operation: 'generate',
  status: 'Running', phase: '课程还有待确认的问题，等待作者补答', phaseCode: 'preparing-workspace',
  createdAt: date, firstPreviewAt: date, resolvedModel: 'gpt-5.6-sol', resolvedPlatform: 'OpenAI',
};
let container: HTMLDivElement;
let root: ReturnType<typeof createRoot>;
beforeEach(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  vi.useFakeTimers();
  vi.resetAllMocks();
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
  vi.mocked(getDesignRuntimeCapabilities).mockResolvedValue({ success: true, data: { defaultRuntime: 'open-design', runtimes: [] }, error: null });
  vi.mocked(readInformationDeliveryFiles).mockResolvedValue({ success: false, error: { code: 'NOT_FOUND', message: '无文件' }, data: null });
});
afterEach(() => {
  act(() => root.unmount());
  container.remove();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

it.each(['Cancelled', 'Running'])('取消回执 %s 后，终态优先于遗留的待补答时间与取消提示', async status => {
  const queued = { ...run, status: 'Queued', deliveryWaitingSince: date };
  const list = vi.mocked(listOpenDesignRuns);
  list.mockResolvedValueOnce({ success: true, data: { items: [queued] }, error: null })
    .mockResolvedValue({ success: true, data: { items: [{ ...queued, status: 'Cancelled' }] }, error: null });
  vi.mocked(readOpenDesignRunEvents).mockResolvedValue({ success: true, data: { items: [], nextSeq: 0, lastAvailableSeq: 0 }, error: null });
  vi.mocked(cancelDesignArtifactRun).mockResolvedValue({ success: true, data: { runId: run.runId, status, cancelRequested: true, changed: true }, error: null });
  await act(async () => root.render(<MemoryRouter initialEntries={['/web-pages/opendesign?run=run-a']}><OpenDesignRunsPage /></MemoryRouter>));
  expect(container.textContent).toContain('等待补答');
  const button = (label: string) => Array.from(container.querySelectorAll('button')).find(b => b.textContent === label);
  await act(async () => button('取消任务')!.click());
  await act(async () => button('确认取消')!.click());
  if (status === 'Running') {
    expect(container.textContent).toContain('等待工作区确认');
    await act(async () => { await vi.advanceTimersByTimeAsync(4000); });
  }
  expect(container.textContent).toContain('已取消');
  expect(container.textContent).not.toMatch(/等待补答|等待工作区确认/);
  expect(button('取消任务')).toBeUndefined();
  expect(cancelDesignArtifactRun).toHaveBeenCalledTimes(1);
});

it('可先查看仅有的网页草稿，再独立核对课程来源和待答项，不改写正式文件或外链', async () => {
  vi.mocked(listOpenDesignRuns).mockResolvedValue({ success: true, data: {
    items: [{ ...run, hasDeliveryWorkspace: true }],
  }, error: null });
  vi.mocked(readOpenDesignRunEvents).mockResolvedValue({ success: true, data: {
    items: [], nextSeq: 0, lastAvailableSeq: 0,
  }, error: null });
  const link = 'https://docs.example.org/page?file=knowledge/upload-01-source.md';
  const html = '<!doctype html><html lang="zh"><head><style>.source{color:teal}</style></head><body>'
    + '<p class="source">说明（knowledge/upload-01-source-A.md）</p><a href="' + link + '">网页</a></body></html>';
  const course = JSON.stringify({ chapters: [], openQuestions: ['依据（knowledge/01-0123456789abcdef/source.pdf）如何处理？'] });
  let draft = true;
  vi.mocked(readInformationDeliveryFiles).mockImplementation(async (_, path) => ({ success: true, data: {
    files: [{ path: 'index.html', draft, mediaType: 'text/html' }, ...(path ? [
      { path: 'assets/delivery.json', draft, mediaType: 'application/json' },
    ] : [])],
    content: path === 'index.html' ? html : path ? course : null,
  }, error: null }));
  await act(async () => root.render(<MemoryRouter initialEntries={['/web-pages/opendesign?run=run-a&store=store-a']}><OpenDesignRunsPage /></MemoryRouter>));
  const open = async (label: string) => act(async () => {
    Array.from(container.querySelectorAll('button')).find(b => b.textContent?.includes(label))!.click();
  });
  await open('网页预览');
  const draftHtml = container.querySelector('iframe')!.srcdoc;
  expect(draftHtml).toContain('说明（上传文件 1）');
  expect(draftHtml).toContain('.source{color:teal}');
  expect(draftHtml).toContain(link);
  expect(draftHtml).toContain('lang="zh"');
  await open('教程与依据');
  expect(container.textContent).toContain('依据（知识库资料 1）如何处理？');
  draft = false;
  await open('网页预览');
  expect(container.querySelector('iframe')!.srcdoc.endsWith(html)).toBe(true);
});

it('沿原任务深链显示作者等待和实际模型，随后追加服务端事件与完成状态', async () => {
  vi.mocked(listOpenDesignRuns)
    .mockResolvedValueOnce({ success: true, data: { items: [run] }, error: null })
    .mockResolvedValue({ success: true, data: { items: [{ ...run, status: 'Done', phase: '设计产物已完成', deliveryStoreId: 'store-a' }] }, error: null });
  vi.mocked(readOpenDesignRunEvents)
    .mockResolvedValueOnce({ success: true, data: { items: [{ sequence: 1, type: 'phase', phase: run.phase, occurredAt: date }], nextSeq: 1, lastAvailableSeq: 1 }, error: null })
    .mockResolvedValue({ success: true, data: { items: [], nextSeq: 1, lastAvailableSeq: 1 }, error: null });

  await act(async () => root.render(<MemoryRouter initialEntries={['/web-pages/opendesign?run=run-a&store=store-a']}><OpenDesignRunsPage /></MemoryRouter>));
  expect(container.textContent).toContain('等待作者补答');
  expect(container.textContent).toContain('gpt-5.6-sol · OpenAI');
  expect(container.querySelector('a[href="/document-store/store-a/delivery?run=run-a"]')).not.toBeNull();

  await act(async () => { await vi.advanceTimersByTimeAsync(4000); });
  expect(readOpenDesignRunEvents).toHaveBeenCalledWith('run-a', 1, expect.any(AbortSignal));
  expect(container.textContent).toContain('设计产物已完成');
  expect(container.textContent).toContain('等待作者补答');
  expect(container.querySelector('a[href="/document-store/store-a/delivery/run-a/read"]')).not.toBeNull();
});

it('合并同一阶段的心跳时显示最新请求次数，旧记录的计数也包括重试', async () => {
  const phase = '正在写出页面 · 已运行 15 秒 · 已调用模型 13 次';
  const event = { sequence: 1, type: 'phase', phase, occurredAt: date };
  vi.mocked(listOpenDesignRuns).mockResolvedValue({ success: true, data: { items: [{ ...run, phase }] }, error: null });
  vi.mocked(readOpenDesignRunEvents).mockResolvedValueOnce({
    success: true, data: { items: [event], nextSeq: 1, lastAvailableSeq: 1 }, error: null,
  }).mockResolvedValue({
    success: true, data: { items: [
      { ...event, sequence: 2, phase: '正在写出页面 · 已运行 1 分 00 秒 · 已调用模型 54 次' },
      { ...event, sequence: 3, phase: '正在检查 · 模型请求 55 次（含重试）' },
    ], nextSeq: 3, lastAvailableSeq: 3 }, error: null,
  });
  await act(async () => root.render(<MemoryRouter initialEntries={['/web-pages/opendesign?run=run-a']}><OpenDesignRunsPage /></MemoryRouter>));
  expect(container.textContent).not.toContain('已调用模型');
  expect(container.querySelector('ol')?.textContent).toContain('模型请求 13 次（含重试）');
  await act(async () => { await vi.advanceTimersByTimeAsync(4000); });
  expect(container.querySelectorAll('ol li')).toHaveLength(2);
  expect(container.querySelector('ol')?.textContent).toContain('已运行 1 分 00 秒 · 模型请求 54 次（含重试）');
  expect(container.querySelector('ol')?.textContent).toContain('模型请求 55 次（含重试）');
  expect(event.phase).toBe(phase);
});

it('仅对选中的失败任务核对模型原因，切换任务后不沿用余额提示', async () => {
  const failed = { ...run, status: 'Error', failureCode: 'design_gateway_response_failed',
    error: '请稍后重试', hasDeliveryWorkspace: true };
  const other = { ...failed, runId: 'other', title: '另一任务', failureCode: 'workspace_execution_busy', error: '工作区繁忙' };
  vi.mocked(listOpenDesignRuns).mockResolvedValue({ success: true, data: { items: [failed, other] }, error: null });
  vi.mocked(readOpenDesignRunEvents).mockResolvedValue({ success: true, data: { items: [], nextSeq: 0, lastAvailableSeq: 0 }, error: null });
  vi.mocked(getDesignArtifactRun).mockResolvedValue({ success: true, error: null, data: {
    ...run, status: 'Error', artifactType: 'web-page', operation: 'generate', sourceSurface: 'knowledge-base',
    progress: 0, phase: '失败', runtime: 'open-design', knowledgeReferences: [], failureCode: 'LLM_INSUFFICIENT_BALANCE',
    runtimeFailure: { code: 'design_gateway_response_failed', issueCodes: [] }, error: 'private',
  } });
  await act(async () => root.render(<MemoryRouter initialEntries={['/web-pages/opendesign?run=run-a']}><OpenDesignRunsPage /></MemoryRouter>));
  expect(container.textContent).toContain('账户余额不足');
  expect(container.textContent).toContain('design_gateway_response_failed');
  expect(container.textContent).not.toMatch(/private|请稍后重试/);
  await act(async () => { await vi.advanceTimersByTimeAsync(4000); });
  await act(async () => Array.from(container.querySelectorAll('button')).find(b => b.textContent?.includes('另一任务'))!.click());
  expect(container.textContent).toContain('工作区繁忙');
  expect(container.textContent).not.toContain('账户余额不足');
  expect(getDesignArtifactRun).toHaveBeenCalledTimes(1);
});

it('当前列表没有指定任务时不请求该任务的事件', async () => {
  vi.mocked(listOpenDesignRuns).mockResolvedValue({ success: true, data: { items: [run] }, error: null });
  await act(async () => root.render(<MemoryRouter initialEntries={['/web-pages/opendesign?run=other']}><OpenDesignRunsPage /></MemoryRouter>));
  expect(container.textContent).toContain('当前账号或环境无法访问这条任务');
  expect(readOpenDesignRunEvents).not.toHaveBeenCalled();
});

it('回放已完成的任务时，显示各轮执行的实际镜像和当时的 MAP 版本', async () => {
  const firstCommit = '1'.repeat(40);
  const currentCommit = '2'.repeat(40);
  const firstDigest = 'sha256:' + 'a'.repeat(64);
  const secondDigest = 'sha256:' + 'b'.repeat(64);
  const finished = {
    ...run, status: 'Done', hasDeliveryWorkspace: true,
    deploymentScope: `prd-agent::feature::revision::${currentCommit}`,
    deliveryWorkspaceRestartedAt: '2026-12-19T00:36:12Z',
    deliveryRuntimeExecutions: [
      { cdsSessionId: 'cds-first', imageDigest: firstDigest, deploymentScope: `prd-agent::feature::revision::${firstCommit}` },
      { cdsSessionId: 'cds-second', imageDigest: secondDigest, deploymentScope: `prd-agent::feature::revision::${currentCommit}` },
    ],
  };
  vi.mocked(listOpenDesignRuns).mockResolvedValue({ success: true, data: { items: [finished] }, error: null });
  vi.mocked(readOpenDesignRunEvents).mockResolvedValue({ success: true, data: { items: [], nextSeq: 0, lastAvailableSeq: 0 }, error: null });

  await act(async () => root.render(<MemoryRouter initialEntries={['/web-pages/opendesign?run=run-a']}><OpenDesignRunsPage /></MemoryRouter>));
  expect(container.textContent).toContain('CDS 重启后，系统已尝试用原资料恢复生成');
  const versions = container.querySelector('[aria-label="工作区执行版本"]');
  const executions = versions?.querySelectorAll('li');
  expect(executions).toHaveLength(2);
  expect(executions?.[0]?.textContent).toContain(firstDigest);
  expect(executions?.[0]?.textContent).toContain('cds-first');
  expect(executions?.[0]?.querySelector(`[title="${firstCommit}"]`)).not.toBeNull();
  expect(executions?.[1]?.textContent).toContain(secondDigest);
  expect(executions?.[1]?.querySelector(`[title="${currentCommit}"]`)).not.toBeNull();
});

it('从网页托管打开旧任务时能回到原作者入口，分页心跳保留早期阶段', async () => {
  vi.mocked(listOpenDesignRuns).mockResolvedValue({ success: true, data: { items: [], selected: { ...run, deliveryOriginStoreId: 'store-a' } }, error: null });
  const progressEvents = Array.from({ length: 100 }, (_, index) => ({
    sequence: index + 2, type: 'phase', phase: `正在应用作者裁定 · 已运行 ${index} 秒`, occurredAt: date,
  }));
  vi.mocked(readOpenDesignRunEvents)
    .mockResolvedValueOnce({ success: true, data: { items: [{ sequence: 1, type: 'phase', phase: '等待作者补答', occurredAt: date }, ...progressEvents.slice(0, -1)], nextSeq: 100, lastAvailableSeq: 101 }, error: null })
    .mockResolvedValueOnce({ success: true, data: { items: progressEvents.slice(-1), nextSeq: 101, lastAvailableSeq: 101 }, error: null });
  await act(async () => root.render(<MemoryRouter initialEntries={['/web-pages/opendesign?run=run-a']}><OpenDesignRunsPage /></MemoryRouter>));
  await act(async () => { await vi.advanceTimersByTimeAsync(1); });
  expect(readOpenDesignRunEvents).toHaveBeenCalledWith('run-a', 100, expect.any(AbortSignal));
  expect(container.querySelector('a[href="/document-store/store-a/delivery?run=run-a"]')).not.toBeNull();
  expect(container.querySelector('ol')?.textContent).toContain('等待作者补答');
  expect(container.querySelectorAll('ol li')).toHaveLength(2);
});

const available: DesignRuntimeCapability = {
  id: 'open-design', label: 'OpenDesign', adapterKind: 'remote-agent', executionOwner: 'cds-remote-agent',
  isolationMode: 'session-container', artifactTypes: ['web-page'], sourceSurfaces: ['knowledge-base'],
  operations: ['generate'], enabled: true, configured: true, healthy: true,
};
const capabilities = (item: DesignRuntimeCapability) => ({
  success: true as const, data: { defaultRuntime: item.id, runtimes: [item] }, error: null,
});
const serviceText = () => container.querySelector('main > header [role=status]')?.textContent;
async function viewActiveTask() {
  vi.mocked(listOpenDesignRuns).mockResolvedValue({ success: true, data: { items: [run] }, error: null });
  vi.mocked(readOpenDesignRunEvents).mockResolvedValue({ success: true, data: { items: [], nextSeq: 0, lastAvailableSeq: 0 }, error: null });
  await act(async () => root.render(<MemoryRouter initialEntries={['/web-pages/opendesign?run=run-a']}><OpenDesignRunsPage /></MemoryRouter>));
}

it('工作区检查失败时单独说明新任务受限，不把探测原文或失败结论套到正在执行的任务上', async () => {
  const diagnostic = 'Docker capability probe failed; dedicated Agent workspace containers remain disabled';
  vi.mocked(getDesignRuntimeCapabilities)
    .mockResolvedValueOnce(capabilities({ ...available, healthy: false, enabled: false, reason: diagnostic }))
    .mockResolvedValue(capabilities(available));
  await viewActiveTask();
  expect(serviceText()).toContain('新任务');
  expect(serviceText()).toContain('已有任务');
  expect(container.textContent).not.toContain(diagnostic);
  expect(container.querySelector('[aria-label="任务详情"]')?.textContent).toContain('等待作者补答');
  await act(async () => { await vi.advanceTimersByTimeAsync(30000); });
  expect(serviceText()).toBe('可以接收新任务');
  expect(container.querySelector('[aria-label="任务详情"]')?.textContent).toContain('等待作者补答');
});

it('启动清理繁忙时说明接单限制和复查时机，历史任务的状态保持独立', async () => {
  const blocked = { ...available, configured: false, healthy: false, enabled: false,
    reasonCode: 'workspace_startup_busy', reason: 'private internal diagnostic' };
  vi.mocked(getDesignRuntimeCapabilities).mockResolvedValueOnce(capabilities(blocked))
    .mockResolvedValue(capabilities(available));
  await viewActiveTask();
  expect(serviceText()).toContain('清理');
  expect(serviceText()).toContain('30 秒');
  expect(serviceText()).toContain('新任务');
  expect(container.textContent).not.toContain(blocked.reason);
  expect(container.textContent).toContain('等待作者补答');
  await act(async () => { await vi.advanceTimersByTimeAsync(30000); });
  expect(serviceText()).toBe('可以接收新任务');
  expect(container.textContent).toContain('等待作者补答');
});

it('查询不到接单状态时保持未知，不显示上次可用或无法推断的故障', async () => {
  vi.mocked(getDesignRuntimeCapabilities).mockResolvedValueOnce(capabilities(available))
    .mockResolvedValue({ success: false, data: null, error: { code: 'TIMEOUT', message: 'upstream timed out' } });
  await viewActiveTask();
  expect(serviceText()).toBe('可以接收新任务');
  await act(async () => { await vi.advanceTimersByTimeAsync(30000); });
  expect(serviceText()).toContain('暂时无法确认');
  expect(serviceText()).not.toContain('可以接收新任务');
  expect(serviceText()).not.toContain('upstream');
  expect(container.textContent).toContain('等待作者补答');
});
