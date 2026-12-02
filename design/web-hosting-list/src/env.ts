/* 原型运行环境（只用于原型，不进源码差异）。
 * CDS 预览容器是不透明源：存储会抛错、不能联网。这里装内存存储、固定演示时刻，再把 fetch 换成模拟服务端。 */
import { demoHtml, demoSites, type DemoSite } from './fixtures';

class MemStorage {
  private m = new Map<string, string>();
  get length() { return this.m.size; }
  key(i: number) { return [...this.m.keys()][i] ?? null; }
  getItem(k: string) { return this.m.has(k) ? this.m.get(k)! : null; }
  setItem(k: string, v: string) { this.m.set(k, String(v)); }
  removeItem(k: string) { this.m.delete(k); }
  clear() { this.m.clear(); }
}
for (const k of ['localStorage', 'sessionStorage']) {
  try { Object.defineProperty(window, k, { value: new MemStorage(), configurable: true }); } catch { /* 已可用 */ }
}

/* 演示时刻固定在 2026-12-02 10:30，「1 天前」「11-17」每次打开都一样 */
const RealDate = Date;
const shift = new RealDate('2026-12-02T10:30:00+08:00').getTime() - RealDate.now();
class DemoDate extends RealDate {
  constructor(...args: unknown[]) {
    if (args.length) super(...(args as [number])); else super(RealDate.now() + shift);
  }
  static now() { return RealDate.now() + shift; }
}
window.Date = DemoDate as DateConstructor;

/* 画面地址：#/<视图>/<分组>，例如 #/list/folder、#/list/time、#/grid/time */
const [, view = 'list', group = 'folder'] = location.hash.replace(/^#/, '').split('/');
localStorage.setItem('webpages.pref.viewMode', view === 'grid' ? 'grid' : 'list');
localStorage.setItem('webpages.pref.groupMode', ['time', 'folder', 'source'].includes(group) ? group : 'folder');
export const demoTheme = new URLSearchParams(location.search).get('theme') ?? (matchMedia('(prefers-color-scheme: light)').matches ? 'light' : 'dark');

const sites = new Map<string, DemoSite>(demoSites.map(s => [s.id, { ...s }]));
const hosted = (s: DemoSite) => ({
  id: s.id, title: s.title, description: '', sourceType: s.source, cosPrefix: `demo/${s.id}`, entryFile: 'index.html',
  siteUrl: `https://demo.invalid/${s.id}/index.html`, pdfAssetUrl: undefined, contentShape: s.files > 1 ? 'multi-file' : 'self-contained-html',
  files: Array.from({ length: s.files }, (_, i) => ({ path: i ? `assets/${i}.js` : 'index.html', cosKey: `demo/${s.id}/${i}`, size: 1024, mimeType: 'text/html' })),
  totalSize: Math.round(s.kb * 1024), tags: s.tags ?? [], folder: s.folder || undefined, folderCanonicalName: s.folder.toLowerCase(), ownerUserId: 'u-demo',
  sharedTeamIds: [], viewCount: s.visits ?? 0, visibility: s.isPublic ? 'public' : 'private', createdAt: s.createdAt, updatedAt: s.createdAt,
});
const scope = (visits: number) => ({ visits, visitors: Math.ceil(visits / 3), views: visits });
const sorters: Record<string, (a: DemoSite, b: DemoSite) => number> = {
  newest: (a, b) => +new RealDate(b.createdAt) - +new RealDate(a.createdAt), oldest: (a, b) => +new RealDate(a.createdAt) - +new RealDate(b.createdAt),
  title: (a, b) => a.title.localeCompare(b.title, 'zh-CN'), 'most-viewed': (a, b) => (b.visits ?? 0) - (a.visits ?? 0), largest: (a, b) => b.kb - a.kb,
};
const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
const ok = (data: unknown) => json({ success: true, data, error: null });
const share = (s: DemoSite) => ({
  id: `l-${s.id}`, token: `demo-${s.id}`, siteId: s.id, siteIds: [s.id], shareType: 'single', title: s.title, accessLevel: 'public', viewCount: s.visits ?? 0,
  uniqueIpCount: Math.ceil((s.visits ?? 0) / 3), createdBy: 'u-demo', createdAt: s.createdAt, isRevoked: false, visibility: 'public', siteTitles: [s.title],
});

window.fetch = async (input: RequestInfo | URL, init?: RequestInit) => {
  const url = new URL(typeof input === 'string' ? input : input instanceof URL ? input.href : input.url, 'http://proto.local');
  const method = (init?.method ?? 'GET').toUpperCase();
  const path = url.pathname;
  const all = [...sites.values()];
  if (path === '/api/web-pages' && method === 'GET') {
    const q = url.searchParams;
    const word = (q.get('keyword') ?? '').toLowerCase();
    const items = all.filter(s => (!word || s.title.toLowerCase().includes(word)) && (!q.get('tag') || s.tags?.includes(q.get('tag')!)) && (!q.get('sourceType') || s.source === q.get('sourceType')))
      .sort(sorters[q.get('sort') ?? 'newest'] ?? sorters.newest);
    const by = <T,>(pick: (s: DemoSite) => T | undefined) => Object.fromEntries(items.map(s => [s.id, pick(s)]).filter(([, v]) => v !== undefined));
    return ok({ items: items.map(hosted), total: items.length, owners: {}, visitors: by(s => Math.ceil((s.visits ?? 0) / 3)),
      activity: by(s => ({ editCount: s.edits ?? 0, isNew: !!s.isNew })),
      traffic: by(s => s.visits === null ? undefined : ({ all: scope(s.visits), external: scope(Math.floor(s.visits / 2)), activeShareLinks: s.shared ? 1 : 0 })) });
  }
  if (path === '/api/web-pages/folders') return ok({ folders: ['审查报告', '教程', '项目复盘'] });
  if (path === '/api/web-pages/tags') return ok({ tags: [{ tag: '知识生成', count: 3 }, { tag: '教程', count: 2 }] });
  if (path === '/api/web-pages/shares') return ok({ items: all.filter(s => s.shared).map(share) });
  if (path === '/api/web-pages/related-documents/summaries') return ok({ items: { s02: { count: 2, isMain: true, titles: ['专项审查中文汇总', '指标口径说明'] } } });
  const one = path.match(/^\/api\/web-pages\/(s\d+)(?:\/(\w+))?$/);
  if (one && sites.has(one[1])) {
    const s = sites.get(one[1])!;
    if (one[2] === 'content') return ok({ siteId: s.id, title: s.title, contentType: 'text/html', html: demoHtml(s) });
    if (one[2] === 'visibility') { s.isPublic = JSON.parse(String(init?.body ?? '{}')).visibility === 'public'; return ok(hosted(s)); }
    if (method === 'DELETE') { sites.delete(s.id); return ok({ deleted: true }); }
    return ok(hosted(s));
  }
  if (path === '/api/web-pages/private-sources') return ok({ requiresConfirmation: false, items: [] });
  return ok({ items: [], total: 0, groups: [], tips: [], folders: [], tags: [], links: [], notifications: [], fragments: [], releases: [], logs: [], sections: [] });
};
