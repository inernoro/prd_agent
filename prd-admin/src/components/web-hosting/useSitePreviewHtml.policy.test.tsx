// @vitest-environment jsdom
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { getShareSiteContent, getSiteContent, type HostedSite } from '@/services/real/webPages';
import { ok } from '@/types/api';
import { __resetSitePreviewHtmlCache, useSitePreviewHtml, type SitePreviewHtmlSite } from './useSitePreviewHtml';
import SitePreviewModal from './SitePreviewModal';
import { PublishedPreviewFrame } from './PublishedPreviewFrame';

vi.mock('@/services/real/webPages', () => ({ buildApiUrl: (path: string) => path, getSiteContent: vi.fn(), getShareSiteContent: vi.fn(), getSiteAskConfig: vi.fn(), setSiteCommentsEnabled: vi.fn() }));
vi.mock('./useHostedPdfDownload', async () => {
  const { useRef } = await import('react');
  return { useHostedPdfDownload: () => ({ iframeRef: useRef(null), notifyFrame: vi.fn(), decorateHtml: (html: string) => html }), HostedPdfDownloadStatus: () => null };
});
vi.mock('./CommentsSection', () => ({ default: () => null }));
vi.mock('./ask/AskPanelInline', () => ({ default: () => null }));
vi.mock('./ask/AskConfigDrawer', () => ({ default: () => null }));
vi.mock('@/components/ui/VideoLoader', () => ({ MapSpinner: () => null, MapSectionLoader: ({ text }: { text: string }) => <div data-testid="preview-loading">{text}</div> }));
const host = document.createElement('div');
let root: ReturnType<typeof createRoot>;
let observed: ReturnType<typeof useSitePreviewHtml>;
const site: SitePreviewHtmlSite = { id: 'test', siteUrl: 'https://storage.example/test/index.html', entryFile: 'index.html' };
const content = (html: string) => ({ siteId: site.id, title: '测试站点', contentType: 'text/html', html });

function Probe({ value }: { value: SitePreviewHtmlSite }) {
  observed = useSitePreviewHtml(value, true);
  return null;
}

beforeEach(() => {
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
  __resetSitePreviewHtmlCache();
  vi.mocked(getSiteContent).mockReset();
  vi.mocked(getShareSiteContent).mockReset();
  root = createRoot(host);
});
afterEach(async () => { await act(async () => root.unmount()); });

it('多文件站不请求正文，也不产生正文错误或等待状态', async () => {
  await act(async () => root.render(<Probe value={{ ...site, contentShape: 'multi-file' }} />));
  expect(getSiteContent).not.toHaveBeenCalled();
  expect(observed).toMatchObject({ srcDoc: null, error: null, loading: false, settled: true });
});

it('相同 URL 的站点类型变化不会复用旧正文，迟到响应不能覆盖当前策略', async () => {
  let finish!: (value: Awaited<ReturnType<typeof getSiteContent>>) => void;
  vi.mocked(getSiteContent).mockReturnValue(new Promise((resolve) => { finish = resolve; }));
  await act(async () => root.render(<Probe value={{ ...site, contentShape: 'self-contained-html' }} />));
  expect(getSiteContent).toHaveBeenCalledOnce();
  await act(async () => root.render(<Probe value={{ ...site, contentShape: 'multi-file' }} />));
  await act(async () => finish(ok(content('<html><head></head><body>旧正文</body></html>'))));
  expect(observed).toMatchObject({ srcDoc: null, error: null, loading: false, settled: true });
});

it('仅慢片提示会自动打开，用户点播后不重复提示，切片时重置', async () => {
  vi.useFakeTimers();
  try {
    const render = (id: string) => <PublishedPreviewFrame film={{ ...site, id, title: '月报' }} frameKey="film" pending />;
    await act(async () => root.render(render('first')));
    expect(host.textContent).not.toContain('自动打开');
    await act(async () => { await vi.advanceTimersByTimeAsync(5_000); });
    expect(host.textContent).toContain('就绪后自动打开');
    await act(async () => host.querySelector('button')!.click());
    expect(host.textContent).toContain('准备好后播放');
    expect(host.textContent).not.toContain('自动打开');
    await act(async () => root.render(render('second')));
    expect(host.textContent).not.toContain('自动打开');
    expect(host.textContent).not.toContain('准备好后播放');
  } finally { vi.useRealTimers(); }
});

it('影片在正文返回前显示封面，主动点播可以取消，实际就绪才撤掉封面', async () => {
  const film = { ...site, title: '月报', coverImageUrl: '/poster.webp' };
  const render = (pending: boolean) => <PublishedPreviewFrame film={film} frameKey="film" pending={pending}
    srcDoc={pending ? undefined : '<iframe title="影片"></iframe>'} allow="fullscreen" />;
  await act(async () => root.render(render(true)));
  expect(host.querySelector('img')?.getAttribute('src')).toBe('/poster.webp');
  expect(host.querySelector('iframe')).toBeNull();
  const button = host.querySelector('button')!;
  await act(async () => button.click());
  expect(button.getAttribute('aria-label')).toBe('取消播放');
  await act(async () => button.click());
  await act(async () => root.render(render(false)));
  const frame = host.querySelector('iframe')!;
  expect(frame.getAttribute('allow')).toBe('fullscreen');
  expect(host.querySelector('[data-film-start]')).not.toBeNull();
  await act(async () => { frame.dispatchEvent(new Event('load')); });
  expect(host.querySelector('[data-film-start]')).toBeNull();
});

it.each(['封面', '弹窗保留焦点', '点击工具栏', '就绪后点击工具栏', '讨论', '转去讨论', '关闭影片'])('提前点播后空格只跟随当前操作，不抢讨论焦点（%s）', async area => {
  const comment = document.createElement('textarea');
  document.body.append(host, comment);
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  try {
    const film = { ...site, title: '月报' };
    const player = { focus: vi.fn(), postMessage: vi.fn() };
    const connect = (frame: HTMLIFrameElement | null) => {
      if (frame) Object.defineProperty(frame, 'contentWindow', { configurable: true, value: { frames: [player] } });
    };
    const render = (pending: boolean) => <PublishedPreviewFrame film={film} frameKey="film" ref={connect} pending={pending}
      srcDoc={pending ? undefined : '<iframe title="影片"></iframe>'} />;
    await act(async () => root.render(render(true)));
    const start = host.querySelector('button')!;
    if (area === '弹窗保留焦点') {
      // 模拟点击按钮不会自动聚焦的浏览器，点播前由弹窗持有焦点。
      host.tabIndex = -1;
      host.focus();
      expect(document.activeElement).toBe(host);
    } else start.focus();
    await act(async () => start.click());
    // 模拟鼠标点工具栏没有改变 activeElement，稍后播放器也不应抢回键盘。
    const pointOutside = () => comment.dispatchEvent(new Event('pointerdown', { bubbles: true }));
    if (area === '点击工具栏') pointOutside();
    if (area === '讨论') comment.focus();
    await act(async () => root.render(render(false)));
    const frame = host.querySelector('iframe')!;
    if (!player.postMessage.mock.calls.length) await act(async () => { frame.dispatchEvent(new Event('load')); });
    expect(player.postMessage).toHaveBeenCalledWith({ type: 'map-film-play' }, '*');
    expect(player.focus).toHaveBeenCalledTimes(area === '讨论' || area === '点击工具栏' ? 0 : 1);
    player.focus.mockClear();
    // 模拟浏览器的跨进程切换让键盘暂时落到外层 iframe。
    if (area !== '讨论') frame.focus();
    if (area === '就绪后点击工具栏') pointOutside();
    if (area === '转去讨论') comment.focus();
    if (area === '关闭影片') await act(async () => root.render(null));
    await act(async () => { vi.advanceTimersByTime(500); });
    expect(player.focus).toHaveBeenCalledTimes(area === '封面' || area === '弹窗保留焦点' ? 1 : 0);
    if (area.endsWith('讨论')) expect(document.activeElement).toBe(comment);
  } finally { vi.useRealTimers(); host.remove(); comment.remove(); }
});

it('封面失效显示片名，点播意图只属于当前影片，切换或取消不会误播', async () => {
  const film = { ...site, title: '月报', coverImageUrl: '/missing.webp' };
  const render = (id: string, pending: boolean) => <PublishedPreviewFrame film={{ ...film, id }} frameKey="film"
    pending={pending} srcDoc={pending ? undefined : '<iframe title="影片"></iframe>'} />;
  await act(async () => root.render(render('first', true)));
  await act(async () => { host.querySelector('img')!.dispatchEvent(new Event('error')); });
  expect(host.querySelector('[data-film-title-cover]')?.textContent).toContain('月报');
  await act(async () => host.querySelector('button')!.click());
  await act(async () => root.render(render('first', false)));
  expect(host.querySelector('iframe')?.getAttribute('allow')).toBe('autoplay *');
  await act(async () => root.render(render('second', false)));
  expect(host.querySelector('iframe')?.hasAttribute('allow')).toBe(false);
  expect(host.querySelector('button')?.getAttribute('aria-label')).toBe('播放');
});

it('影片重开重新取当前版本，释放长片并允许修复后重试', async () => {
  const film = { ...site, isCodeVideo: true };
  vi.mocked(getSiteContent)
    .mockResolvedValueOnce(ok(content('<html><head></head><body>旧配音</body></html>')))
    .mockResolvedValueOnce(ok(content('<html><head></head><body>新配音</body></html>')));
  await act(async () => root.render(<Probe value={film} />));
  expect(observed.srcDoc).toContain('旧配音');
  await act(async () => root.render(null));
  await act(async () => root.render(<Probe value={film} />));
  expect(getSiteContent).toHaveBeenCalledTimes(2);
  expect(observed.srcDoc).toContain('新配音');
});

it('托管影片持续准备超过 65 秒仍接收迟到的就绪结果，不要求重开', async () => {
  vi.useFakeTimers();
  try {
    let finish!: (response: Awaited<ReturnType<typeof getSiteContent>>) => void;
    vi.mocked(getSiteContent).mockReturnValueOnce(new Promise(resolve => { finish = resolve; }));
    await act(async () => root.render(<Probe value={{ ...site, isCodeVideo: true }} />));
    const signal = vi.mocked(getSiteContent).mock.calls.at(-1)![1]!.signal;
    await act(async () => { await vi.advanceTimersByTimeAsync(75_000); });
    expect(signal?.aborted).toBe(false);
    await act(async () => finish(ok(content('<html><head></head><body>影片就绪</body></html>'))));
    expect(observed.srcDoc).toContain('影片就绪');
    expect(observed.error).toBeNull();
  } finally { vi.useRealTimers(); }
});

it('关闭最后一个影片窗口才取消传输，立即重开不等待旧请求也不被迟到结果覆盖', async () => {
  const film = { ...site, isCodeVideo: true };
  let finish!: (response: Awaited<ReturnType<typeof getSiteContent>>) => void;
  vi.mocked(getSiteContent)
    .mockReturnValueOnce(new Promise(resolve => { finish = resolve; }))
    .mockResolvedValueOnce(ok(content('<html><body>当前影片</body></html>')));
  await act(async () => root.render(<><Probe value={film} /><Probe value={film} /></>));
  expect(getSiteContent).toHaveBeenCalledTimes(1);
  const signal = vi.mocked(getSiteContent).mock.calls[0][1]?.signal;
  await act(async () => root.render(<><Probe value={film} /></>));
  expect(signal?.aborted).toBe(false);
  await act(async () => root.render(null));
  expect(signal?.aborted).toBe(true);
  await act(async () => root.render(<Probe value={film} />));
  expect(getSiteContent).toHaveBeenCalledTimes(2);
  await act(async () => finish(ok(content('<html><body>上次影片</body></html>'))));
  expect(observed.srcDoc).toContain('当前影片');
});

it('从分享的影片切到别的作品也会中止上一部取片', async () => {
  const film = { ...site, isCodeVideo: true, shareAccess: { token: 'share' } };
  vi.mocked(getShareSiteContent).mockReturnValue(new Promise(() => {}));
  await act(async () => root.render(<Probe value={film} />));
  const first = vi.mocked(getShareSiteContent).mock.calls[0][3];
  expect(first?.aborted).toBe(false);
  await act(async () => root.render(<Probe value={{ ...film, id: 'next' }} />));
  expect(first?.aborted).toBe(true);
  expect(vi.mocked(getShareSiteContent).mock.calls[1][3]?.aborted).toBe(false);
});

it('旧站点仍能取回正文并注入原资源基址', async () => {
  vi.mocked(getSiteContent).mockResolvedValue(ok(content('<html><head></head><body>旧站点</body></html>')));
  await act(async () => root.render(<Probe value={site} />));
  expect(observed.srcDoc).toContain('<base href="https://storage.example/test/">');
  expect(observed.srcDoc).toContain('旧站点');
});

it('原地址弹窗结束等待时保留同一个 iframe，发布新地址仍能更新文档', async () => {
  vi.useFakeTimers();
  vi.stubGlobal('requestAnimationFrame', vi.fn());
  const hosted = { ...site, contentShape: 'multi-file', title: '原地址预览', askEnabled: false } as HostedSite;
  try {
    await act(async () => root.render(<SitePreviewModal site={hosted} onClose={() => {}} />));
    const frame = document.querySelector('iframe')!;
    expect(frame.src).toBe(hosted.siteUrl);
    expect(getSiteContent).not.toHaveBeenCalled();
    await act(async () => vi.advanceTimersByTime(1499));
    expect(document.querySelector('iframe')).toBe(frame);
    await act(async () => vi.advanceTimersByTime(1));
    expect(document.querySelector('iframe')).toBe(frame);
    expect(frame.isConnected).toBe(true);

    const next = { ...hosted, siteUrl: `${hosted.siteUrl}?v=2` };
    await act(async () => root.render(<SitePreviewModal site={next} onClose={() => {}} />));
    expect(frame.src).toBe(next.siteUrl);
    await act(async () => vi.advanceTimersByTime(1600));
    expect(document.querySelector('iframe')).toBe(frame);
    expect(frame.src).toBe(next.siteUrl);
  } finally {
    vi.clearAllTimers();
    vi.useRealTimers();
    vi.unstubAllGlobals();
  }
});

it('相同地址元数据令内联失效时切换原地址并显示加载与慢提示', async () => {
  vi.useFakeTimers();
  vi.stubGlobal('requestAnimationFrame', vi.fn());
  vi.mocked(getSiteContent).mockResolvedValue(ok(content('<html><head></head><body>恢复的正文</body></html>')));
  const hosted = { ...site, contentShape: 'self-contained-html', title: '恢复后预览', askEnabled: false } as HostedSite;
  try {
    await act(async () => root.render(<SitePreviewModal site={hosted} onClose={() => {}} />));
    const initial = document.querySelector('iframe')!;
    expect(initial.getAttribute('srcdoc')).toContain('恢复的正文');
    await act(async () => initial.dispatchEvent(new Event('load')));
    expect(document.querySelector('[data-testid="preview-loading"]')).toBeNull();
    await act(async () => root.render(<SitePreviewModal site={{ ...hosted, contentShape: 'multi-file' }} onClose={() => {}} />));
    const frame = document.querySelector('iframe')!;
    expect(frame.getAttribute('srcdoc')).toBeNull();
    expect(frame.getAttribute('src')).toBe(hosted.siteUrl);
    expect(document.querySelector('[data-testid="preview-loading"]')).not.toBeNull();
    await act(async () => vi.advanceTimersByTime(20_000));
    expect(document.querySelector('[data-testid="preview-loading"]')).toBeNull();
    expect(document.body.textContent).toContain('加载较慢');
    await act(async () => frame.dispatchEvent(new Event('load')));
    expect(document.body.textContent).not.toContain('加载较慢');
  } finally { vi.clearAllTimers(); vi.useRealTimers(); vi.unstubAllGlobals(); }
});

it('直链已加载后迟到的多文件元数据不会重新盖住同一网页', async () => {
  vi.useFakeTimers();
  vi.stubGlobal('requestAnimationFrame', vi.fn());
  vi.mocked(getSiteContent).mockResolvedValue(ok(content('<html><body><script type="module">console.log("module")</script></body></html>')));
  const hosted = { ...site, contentShape: 'self-contained-html', title: '直链预览', askEnabled: false } as HostedSite;
  try {
    await act(async () => root.render(<SitePreviewModal site={hosted} onClose={() => {}} />));
    const frame = document.querySelector('iframe')!;
    expect(frame.getAttribute('src')).toBe(hosted.siteUrl);
    await act(async () => frame.dispatchEvent(new Event('load')));
    await act(async () => vi.advanceTimersByTime(20_000));
    expect(document.querySelector('[data-testid="preview-loading"]')).toBeNull();
    await act(async () => root.render(<SitePreviewModal site={{ ...hosted, contentShape: 'multi-file' }} onClose={() => {}} />));
    await act(async () => vi.advanceTimersByTime(20_000));
    expect(document.querySelector('iframe')).toBe(frame);
    expect(frame.getAttribute('src')).toBe(hosted.siteUrl);
    expect(document.querySelector('[data-testid="preview-loading"]')).toBeNull();
  } finally { vi.clearAllTimers(); vi.useRealTimers(); vi.unstubAllGlobals(); }
});
