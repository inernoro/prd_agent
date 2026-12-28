// @vitest-environment jsdom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { RecentWorks } from './Landing';
import { WorksList } from './WorksList';
import type { QcTemplate, QcWork } from './types';
import { WorkCover } from './WorkCover';

import { getSiteContent } from '@/services/real/webPages';
import { __resetSitePreviewHtmlCache } from '@/components/web-hosting/useSitePreviewHtml';
import { fail, ok } from '@/types/api';

vi.mock('@/services/real/webPages', () => ({ getSiteContent: vi.fn(), getShareSiteContent: vi.fn() }));

let host: HTMLDivElement;
let root: Root;
const open = vi.fn();
const web: QcWork = {
  runId: 'web', title: '给新同事的课程', kind: 'web', templateId: 'book', summary: '章节已生成',
  status: 'done', publishStatus: 'done', updatedAt: '2026-12-19T08:00:00Z',
};
const works: QcWork[] = [
  web,
  { ...web, runId: 'video', title: '竖屏短片', kind: 'video', aspect: 'portrait', status: 'paused', publishStatus: 'none', posterUrl: '/still.webp' },
  { ...web, runId: 'trial', title: '培训试看', kind: 'video', status: 'trial-ready', publishStatus: 'none' },
  { ...web, runId: 'retry', title: '重新保存', publishStatus: 'failed' },
];
beforeEach(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  host = document.createElement('div');
  document.body.append(host);
  root = createRoot(host);
  open.mockClear();
  __resetSitePreviewHtmlCache();
  vi.mocked(getSiteContent).mockReset().mockResolvedValue(ok({ siteId: 'guide', title: '入门', contentType: 'text/html',
    html: '<html><head></head><body>骑行入门</body></html>' }));
  vi.stubGlobal('IntersectionObserver', class {
    constructor(private callback: (entries: { isIntersecting: boolean }[]) => void) {}
    observe() { this.callback([{ isIntersecting: true }]); }
    disconnect() {}
  });
  vi.stubGlobal('ResizeObserver', class { observe() {} disconnect() {} });
});
afterEach(() => {
  act(() => root.unmount());
  host.remove();
  vi.unstubAllGlobals();
});
const sample = { id: 'book', posterUrl: '/bee.webp', name: '示例视频' } as QcTemplate;
const page = { id: 'guide', siteUrl: 'https://site.example/guide.html', entryFile: 'guide.html', contentShape: 'self-contained-html' as const };
const film: QcWork = { ...web, runId: 'film', kind: 'video', title: '十分钟骑行入门' };

it.each<{ work: QcWork; kind: string; status: string }>([
  { work: film, kind: '视频', status: '已发布' },
  { work: { ...film, aspect: 'portrait', status: 'trial-ready', publishStatus: 'none' }, kind: '竖屏视频', status: '试看待确认' },
  { work: { ...web, status: 'running', publishStatus: 'none' }, kind: '网页', status: '生成中' },
])('最近作品把 $kind 和 $status 放在标题下方，封面与状态都能打开原作', ({ work, kind, status }) => {
  act(() => root.render(<RecentWorks tab="mine" onTabChange={vi.fn()} sectionRef={null}
    works={[{ ...work, posterUrl: '/ride.webp' }]} total={1} templates={[sample]} onOpenWork={open}
    onAllWorks={vi.fn()} onUseStyle={vi.fn()} onOpenAsset={vi.fn()} onOpenHosting={vi.fn()} />));

  const card = host.querySelector<HTMLButtonElement>(`button[data-work="${work.runId}"]`)!;
  const cover = card.querySelector('.site-thumb')!;
  const image = cover.querySelector('img')!;
  expect(image.getAttribute('src')).toBe('/ride.webp');
  expect(cover.textContent).toBe('');
  const title = cover.nextElementSibling!;
  expect(title.textContent).toBe(work.title);
  const meta = title.nextElementSibling!;
  expect(meta.textContent).toContain(kind);
  expect(meta.textContent).toContain(status);
  expect(meta.querySelector('[title]')).not.toBeNull();
  const label = Array.from(meta.querySelectorAll('span')).find(el => el.textContent === status)!;
  act(() => image.click());
  act(() => label.click());
  expect(open.mock.calls).toEqual([[work.runId], [work.runId]]);
});

it.each([null, '', '  ', sample.posterUrl])('已发布视频缺少独立封面时用片名与视频图标，点击仍打开原作（%s）', posterUrl => {
  act(() => root.render(<WorksList works={[{ ...film, posterUrl }]} total={1} templates={[sample]} onOpen={open} />));
  const cover = host.querySelector<HTMLElement>('[data-run-id="film"] .site-thumb')!;
  expect(cover.querySelector('img, iframe')).toBeNull();
  expect(cover.textContent).toBe(film.title);
  expect(cover.querySelector('svg')).not.toBeNull();
  act(() => cover.click());
  expect(open).toHaveBeenCalledWith(film.runId);
});

it('尚无片名且模板未加载时保留可识别的视频封面', () => {
  act(() => root.render(<WorkCover work={{ ...film, title: '' }} />));
  expect(host.textContent).toBe('未命名影片');
  expect(host.querySelector('svg')).not.toBeNull();
});

it('视频优先用真实封面，读取失败后显示片名，封面更新后可恢复', () => {
  const render = (posterUrl: string) => act(() => root.render(<WorkCover work={{ ...film, posterUrl }} template={sample} />));
  render('/ride.webp');
  const image = host.querySelector('img')!;
  expect(image.getAttribute('src')).toBe('/ride.webp');
  act(() => { image.dispatchEvent(new Event('error')); });
  expect(host.querySelector('img, iframe')).toBeNull();
  expect(host.textContent).toBe(film.title);
  expect(host.querySelector('svg')).not.toBeNull();
  render('/ride-new.webp');
  expect(host.querySelector('img')?.getAttribute('src')).toBe('/ride-new.webp');
  expect(getSiteContent).not.toHaveBeenCalled();
});

it('网页使用对应站点的静态首屏，不误用旧接口返回的风格样片，点击仍打开原作', async () => {
  await act(async () => root.render(<WorksList works={[{ ...web, webPreview: page, posterUrl: sample.posterUrl }]}
    total={1} templates={[sample]} onOpen={open} />));
  expect(getSiteContent).toHaveBeenCalledWith('guide', { preview: true });
  const preview = host.querySelector('iframe')!;
  expect(preview.srcdoc).toContain('骑行入门');
  expect(preview.getAttribute('sandbox')).toBe('');
  expect(preview.tabIndex).toBe(-1);
  expect(preview.hasAttribute('src')).toBe(false);
  expect(host.querySelector('img')).toBeNull();
  act(() => preview.click());
  expect(open).toHaveBeenCalledWith('web');
});

it('优先采用已保存封面，失效时显示本页首屏，站点缺失也不借用视频样片', async () => {
  act(() => root.render(<WorkCover work={{ ...web, webPreview: page, posterUrl: '/poster.png' }} template={sample} />));
  const image = host.querySelector('img')!;
  expect(image.getAttribute('src')).toBe('/poster.png');
  expect(getSiteContent).not.toHaveBeenCalled();
  await act(async () => { image.dispatchEvent(new Event('error')); });
  expect(host.querySelector('iframe')?.srcdoc).toContain('骑行入门');
  act(() => root.render(<WorkCover work={web} template={sample} />));
  expect(host.querySelector('img, iframe')).toBeNull();
  expect(host.textContent).toContain(web.title);
});

it('多文件作品只在接近视口时载入一次，立即露出已绘制的首屏，底层保留标题', async () => {
  let enter!: (entries: { isIntersecting: boolean }[]) => void;
  vi.stubGlobal('IntersectionObserver', class {
    constructor(notify: typeof enter) { enter = notify; }
    observe() {}
    disconnect() {}
  });
  await act(async () => root.render(<WorkCover work={{ ...web, webPreview: { ...page, contentShape: 'multi-file' } }} />));
  expect(host.querySelector('iframe')).toBeNull();
  act(() => enter([{ isIntersecting: true }]));
  const frame = host.querySelector('iframe')!;
  expect(frame.getAttribute('src')).toBe(page.siteUrl);
  expect(frame.getAttribute('sandbox')).toBe('');
  expect(frame.getAttribute('loading')).toBe('eager');
  expect(frame.style.opacity).toBe('1');
  expect(host.textContent).toContain(web.title);
  expect(getSiteContent).not.toHaveBeenCalled();
  act(() => enter([{ isIntersecting: false }]));
  expect(host.querySelector('iframe')).toBeNull();
});

it('读取托管正文被拒绝时封面不会自行打开原网页', async () => {
  const direct: string[] = [];
  const seen = new MutationObserver(records => {
    for (const record of records) for (const node of Array.from(record.addedNodes)) {
      if (node instanceof HTMLIFrameElement && node.hasAttribute('src')) direct.push(node.src);
    }
  });
  seen.observe(host, { childList: true, subtree: true });
  vi.mocked(getSiteContent).mockResolvedValue(fail('FORBIDDEN', '无权访问'));
  await act(async () => root.render(<WorkCover work={{ ...web, webPreview: page }} template={sample} />));
  seen.disconnect();
  expect(getSiteContent).toHaveBeenCalledTimes(1);
  expect(host.querySelector('iframe')).toBeNull();
  expect(direct).toEqual([]);
});

const ids = () => Array.from(host.querySelectorAll<HTMLElement>('[data-run-id]'), row => row.dataset.runId);
const choose = (label: string) => {
  const target = Array.from(host.querySelectorAll('button')).find(button => button.textContent?.startsWith(label));
  expect(target).toBeDefined();
  act(() => target!.click());
};

it('状态筛选区分暂停、待确认和保存失败，点击竖屏封面打开原任务', () => {
  act(() => root.render(<WorksList works={works} total={4} templates={[]} onOpen={open} />));
  expect(ids()).toEqual(['web', 'video', 'trial', 'retry']);
  expect(host.querySelectorAll('h1')).toHaveLength(0);
  choose('需要处理');
  expect(ids()).toEqual(['trial', 'retry']);
  choose('进行中');
  expect(ids()).toEqual(['video']);
  const cover = host.querySelector<HTMLImageElement>('[data-card-aspect=portrait] img')!;
  expect(cover.getAttribute('src')).toBe('/still.webp');
  act(() => cover.click());
  expect(open.mock.calls).toEqual([['video']]);
  choose('已发布');
  expect(ids()).toEqual(['web']);
});

it('总数大于已取列表时标记最近，筛选为空可以回到已有作品', () => {
  act(() => root.render(<WorksList works={[web]} total={12} templates={[]} onOpen={open} />));
  choose('需要处理');
  expect(host.textContent).toContain('这个分类下暂时没有作品');
  choose('最近');
  expect(ids()).toEqual(['web']);
});

it('区分读取中、读取失败和真正的空列表', () => {
  for (const feedback of ['正在读取作品', '暂时无法读取作品', null]) {
    act(() => root.render(<WorksList works={[]} total={feedback ? null : 0} feedback={feedback} templates={[]} onOpen={open} />));
    expect(host.textContent).toContain(feedback ?? '还没有作品');
    if (feedback) expect(host.textContent).not.toContain('还没有作品');
  }
});
