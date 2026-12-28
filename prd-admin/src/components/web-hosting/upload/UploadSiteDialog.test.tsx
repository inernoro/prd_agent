// @vitest-environment jsdom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { HostedSite } from '@/services/real/webPages';
import type { ZipFileEntry } from './zipPages';

const api = vi.hoisted(() => ({
  uploadSite: vi.fn(), reuploadSite: vi.fn(), reviewSiteZip: vi.fn(), resumePendingSiteOptimization: vi.fn(), cancelSiteOptimization: vi.fn(),
  prepareSiteOptimizationPreview: vi.fn(), confirmSiteOptimization: vi.fn(),
  getUploadProgress: vi.fn(), getSiteAskConfig: vi.fn(), updateSiteAskConfig: vi.fn(), setSiteCommentsEnabled: vi.fn(), updateSite: vi.fn(),
  readZipFiles: vi.fn(), toast: { info: vi.fn(), error: vi.fn(), success: vi.fn(), warning: vi.fn(), action: vi.fn() },
}));
vi.mock('@/services', () => api);
vi.mock('@/services/real/webPages', () => api);
vi.mock('@/lib/toast', () => ({ toast: api.toast }));
vi.mock('./zipPages', async (original) => ({ ...await original<object>(), readZipFiles: api.readZipFiles }));
vi.mock('./zipPagePreview', () => ({ buildZipPagePreview: async (page: ZipFileEntry) => ({ title: page.path, html: '' }) }));
vi.mock('@/components/SitePreview', () => ({ SitePreview: () => <div data-testid="preview" /> }));
vi.mock('../QuickSharePopover', () => ({ QuickSharePopover: ({ createOnOpen }: { createOnOpen?: boolean }) => <div data-testid="share">{String(createOnOpen)}</div> }));

const { UploadSiteDialog } = await import('./UploadSiteDialog');
const ok = <T,>(data: T) => ({ success: true as const, data, error: null });
const no = (message: string, code = 'X') => ({ success: false as const, data: null, error: { code, message } });
const site = (patch: Partial<HostedSite> = {}) => ({ id: 's1', title: 'hero-fx', entryFile: 'hero-fx.html', siteUrl: 'https://h.example/x', files: [{}], totalSize: 1024, tags: [], commentsEnabled: true, ...patch }) as HostedSite;
const entries = (...paths: string[]) => paths.map((path, index) => ({ index, path, size: 9 }) as ZipFileEntry);
const ask = { enabled: true, aiReplyEnabled: false, welcome: null, allowAnonymous: true, dailyLimit: 0 };

let host: HTMLDivElement; let root: Root;
const props = { folders: ['产品'], inTeam: false, shareLinks: [], onClose: vi.fn(), onSaved: vi.fn(), onSharesChanged: vi.fn(), onOpenShareSettings: vi.fn(), onAiEdit: vi.fn(), onGenerate: vi.fn(), onNeedsDecision: vi.fn() };
const flush = () => act(async () => { for (let i = 0; i < 6; i++) await Promise.resolve(); });
const open = async (extra: { item?: HostedSite | null; initialFile?: File } = {}) => {
  await act(async () => root.render(<UploadSiteDialog {...props} item={null} {...extra} />));
  await flush();
};
const button = (name: string) => [...document.querySelectorAll('button')].find((node) => (node.getAttribute('aria-label') ?? node.textContent)?.trim() === name)!;
const click = async (name: string) => { await act(async () => button(name).click()); await flush(); };
const choose = async (name: string) => {
  const input = document.querySelector<HTMLInputElement>('input[type="file"]')!;
  Object.defineProperty(input, 'files', { value: [new File(['x'], name)], configurable: true });
  await act(async () => input.dispatchEvent(new Event('change', { bubbles: true })));
  await flush();
};
const text = () => document.querySelector('[role="dialog"]')?.textContent ?? '';

beforeEach(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  vi.stubGlobal('ResizeObserver', class { observe() {} disconnect() {} unobserve() {} });
  vi.clearAllMocks();
  api.resumePendingSiteOptimization.mockResolvedValue(null);
  api.getUploadProgress.mockResolvedValue(ok({ pending: true }));
  api.getSiteAskConfig.mockResolvedValue(ok(ask));
  host = document.createElement('div'); document.body.append(host); root = createRoot(host);
});
afterEach(() => { act(() => root.unmount()); host.remove(); vi.unstubAllGlobals(); });

describe('选了文件就传', () => {
  it('2 GiB 视频替换沿用当前网页，显示传输和保存进度，跳过 ZIP 选页', async () => {
    const file = new File([], '演示.MP4');
    Object.defineProperty(file, 'size', { value: 2 ** 31 });
    let finish!: (value: unknown) => void;
    api.reuploadSite.mockReturnValueOnce(new Promise(resolve => { finish = resolve; }));
    await open({ item: site(), initialFile: file });
    expect(api.readZipFiles).not.toHaveBeenCalled();
    expect(api.reviewSiteZip).not.toHaveBeenCalled();
    expect(api.reuploadSite).toHaveBeenCalledWith('s1', file, expect.anything(), expect.any(AbortSignal), expect.anything());
    const progress = api.reuploadSite.mock.calls[0][4];
    act(() => progress.onProgress(file.size / 2, file.size));
    expect(text()).toContain('正在上传 50%');
    act(() => { progress.onProgress(file.size, file.size); progress.onStage('正在保存视频'); });
    expect(text()).toContain('正在保存视频');
    expect(props.onSaved).not.toHaveBeenCalled();
    await act(async () => finish(ok(site({ wrappedAssetType: 'video' }))));
    expect(props.onSaved).toHaveBeenCalledWith(expect.objectContaining({ id: 's1' }), 'replaced');
    expect(text()).toContain('内容已更新');
  });

  it('超限视频在发起请求前拦截，提示重新选择', async () => {
    const file = new File([], '演示.webm');
    Object.defineProperty(file, 'size', { value: 2 ** 31 + 1 });
    await open({ initialFile: file });
    expect(document.querySelector('[role="alert"]')?.textContent).toContain('单个视频不能超过 2 GB');
    expect(button('换一个文件')).toBeTruthy();
    expect(button('再试一次')).toBeUndefined();
    expect(api.uploadSite).not.toHaveBeenCalled();
  });

  it('单个网页不问任何问题，传完给预览、标题和分享', async () => {
    api.uploadSite.mockResolvedValue(ok(site()));
    await open();
    await choose('hero-fx.html');
    expect(api.uploadSite).toHaveBeenCalledTimes(1);
    expect(api.reviewSiteZip).not.toHaveBeenCalled();
    expect(props.onSaved).toHaveBeenCalledWith(expect.objectContaining({ id: 's1' }), 'created');
    expect(text()).toContain('可以打开了');
    expect(text()).not.toContain('https://h.example');
    await click('分享');
    expect(document.querySelector('[data-testid="share"]')!.textContent).toBe('true');
  });

  it('包里只有一个网页时直接传，由服务端找首页', async () => {
    api.readZipFiles.mockResolvedValue(entries('hero-fx.html', 'app.js'));
    api.reviewSiteZip.mockResolvedValue(ok({ outcome: 'saved', site: site() }));
    await open();
    await choose('hero-fx.zip');
    expect(api.reviewSiteZip.mock.calls[0][0]).not.toHaveProperty('entryIndex');
    expect(text()).toContain('可以打开了');
  });

  it('好几个网页又没有 index 才问，按选中的那页传，传完还能换', async () => {
    api.readZipFiles.mockResolvedValue(entries('compare.html', 'hero-fx.html', 'notes.html'));
    api.reviewSiteZip.mockResolvedValue(ok({ outcome: 'saved', site: site() }));
    await open();
    await choose('hero-fx.zip');
    expect(text()).toContain('哪个是首页？');
    expect(api.reviewSiteZip).not.toHaveBeenCalled();
    const radios = [...document.querySelectorAll<HTMLInputElement>('input[type="radio"]')];
    expect(radios.map((radio) => radio.checked)).toEqual([true, false, false]);
    await click('用这一页');
    expect(api.reviewSiteZip.mock.calls[0][0]).toMatchObject({ entryIndex: 1 });
    expect(api.reviewSiteZip.mock.calls[0][0].targetSiteId).toBeUndefined();

    await click('换一页');
    await click('不换了');
    expect(text()).toContain('可以打开了');
    await click('换一页');
    await act(async () => document.querySelectorAll<HTMLInputElement>('input[type="radio"]')[2].click());
    await click('用这一页');
    // 换首页是更新刚传好的那个，不是再建一个
    expect(api.reviewSiteZip.mock.calls[1][0]).toMatchObject({ entryIndex: 2, targetSiteId: 's1' });
    expect(props.onSaved).toHaveBeenLastCalledWith(expect.anything(), 'replaced');
  });

  it('读不了压缩包目录时照样交给服务端，由它说原因', async () => {
    api.readZipFiles.mockRejectedValue(new Error('bad zip'));
    api.reviewSiteZip.mockResolvedValue(no('ZIP 文件无效或已损坏'));
    await open();
    await choose('broken.zip');
    expect(text()).toContain('ZIP 文件无效或已损坏');
  });
});

describe('失败、停止和后台', () => {
  it('原因留在窗口里，可以原样再试', async () => {
    api.uploadSite.mockResolvedValueOnce(no('网络异常，上传未完成')).mockResolvedValueOnce(ok(site()));
    await open();
    await choose('a.html');
    expect(document.querySelector('[role="alert"]')!.textContent).toBe('网络异常，上传未完成');
    expect(api.toast.error).not.toHaveBeenCalled();
    await click('再试一次');
    expect(text()).toContain('可以打开了');
  });

  it('请求直接抛错也会回到可操作的状态', async () => {
    api.uploadSite.mockRejectedValue(new Error('连接断开'));
    await open();
    await choose('a.html');
    expect(text()).toContain('连接断开');
    expect(button('再试一次')).toBeTruthy();
  });

  it('停止时两条传输路径都停，也不当成失败', async () => {
    const abort = vi.fn();
    let finish!: (value: unknown) => void;
    api.uploadSite.mockImplementation((input: { onStart: (xhr: unknown) => void }) => { input.onStart({ abort }); return new Promise((resolve) => { finish = resolve; }); });
    await open();
    await choose('a.html');
    await click('停止');
    expect(abort).toHaveBeenCalledTimes(1);
    await act(async () => finish(no('已中止上传', 'ABORTED')));
    expect(text()).toContain('把文件拖进来');

    let signal!: AbortSignal;
    api.reuploadSite.mockImplementation((_id: string, _file: File, _upload: string, given: AbortSignal) => { signal = given; return new Promise(() => {}); });
    act(() => root.unmount()); root = createRoot(host);
    await open({ item: site() });
    await choose('b.html');
    await click('停止');
    expect(signal.aborted).toBe(true);
    expect(api.toast.info).toHaveBeenCalledWith('已停止等待', expect.stringContaining('可能仍会做完'));
  });

  it('关掉窗口后继续传，失败原因改从提示里说', async () => {
    let finish!: (value: unknown) => void;
    api.uploadSite.mockReturnValue(new Promise((resolve) => { finish = resolve; }));
    await open();
    await choose('a.html');
    await click('在后台继续');
    expect(props.onClose).toHaveBeenCalled();
    act(() => root.unmount()); root = createRoot(host);
    await act(async () => finish(no('空间已满')));
    expect(api.toast.error).toHaveBeenCalledWith('网页没有传上去', '空间已满');
  });

  it('上次没走完的检查会接着走，需要选时停下来问', async () => {
    api.resumePendingSiteOptimization.mockResolvedValue(ok({ outcome: 'optimization-recommended', sessionId: 'opt', analysis: { originalFiles: 900, optimizedFiles: 20, savedUncompressedBytes: 5e6, reasons: [], warnings: [] } }));
    api.prepareSiteOptimizationPreview.mockResolvedValue(ok({ previewUrl: 'https://p.example', fileCount: 20, analysis: { originalFiles: 900, savedUncompressedBytes: 5e6, warnings: [] } }));
    api.confirmSiteOptimization.mockResolvedValue(ok(site()));
    await open();
    expect(text()).toContain('要不要精简一下？');
    expect(button('用精简版')).toBeUndefined();
    await click('看精简后的样子');
    expect(document.querySelector('iframe')!.getAttribute('src')).toBe('https://p.example');
    await click('用精简版');
    expect(api.confirmSiteOptimization).toHaveBeenCalledWith('opt', 'optimized');
    expect(text()).toContain('可以打开了');
  });

  it('选了新文件后，上次检查的结果不能再盖上来', async () => {
    let finish!: (value: unknown) => void;
    api.resumePendingSiteOptimization.mockReturnValue(new Promise((resolve) => { finish = resolve; }));
    api.uploadSite.mockResolvedValue(ok(site()));
    await open();
    await choose('a.html');
    await act(async () => finish(ok({ outcome: 'saved', site: site({ id: 'old', title: '上次那个' }) })));
    await flush();
    expect(props.onSaved).toHaveBeenCalledTimes(1);
    expect(document.querySelector<HTMLInputElement>('input[aria-label="标题"]')!.value).toBe('hero-fx');
  });
});

describe('更多设置改了就存', () => {
  const openSettings = async () => {
    api.uploadSite.mockResolvedValue(ok(site()));
    await open();
    await choose('a.html');
    await click('更多设置');
  };
  const toggle = (name: string) => document.querySelector<HTMLButtonElement>(`[role="switch"][aria-label="${name}"]`)!;

  it('提问开关显示真正生效的值，拨动只提交这一项', async () => {
    await openSettings();
    expect(toggle('访客可以提问').getAttribute('aria-checked')).toBe('true');
    api.updateSiteAskConfig.mockResolvedValue(ok({ ...ask, enabled: false }));
    await act(async () => toggle('访客可以提问').click()); await flush();
    expect(api.updateSiteAskConfig).toHaveBeenCalledWith('s1', { enabled: false, welcome: null, allowAnonymous: true, dailyLimit: 0 });
    expect(toggle('访客可以提问').getAttribute('aria-checked')).toBe('false');
  });

  it('存不上就保持原值并说明', async () => {
    await openSettings();
    api.setSiteCommentsEnabled.mockResolvedValue(no('没有权限'));
    await act(async () => toggle('访客可以留言').click()); await flush();
    expect(toggle('访客可以留言').getAttribute('aria-checked')).toBe('true');
    expect(text()).toContain('没有权限');
  });

  it('关掉留言后不再显示「AI 先帮我回留言」', async () => {
    await openSettings();
    api.setSiteCommentsEnabled.mockResolvedValue(ok({ id: 's1', commentsEnabled: false }));
    expect(toggle('AI 先帮我回留言')).toBeTruthy();
    await act(async () => toggle('访客可以留言').click()); await flush();
    expect(toggle('AI 先帮我回留言')).toBeNull();
  });
});
