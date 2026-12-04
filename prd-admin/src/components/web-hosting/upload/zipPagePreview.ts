import type { ZipFileEntry } from './zipPages';

/** 预览只为认出「这是哪一页」，超出预算的资源直接不放，不拖慢选择 */
const MAX_PAGE_BYTES = 4 * 1024 * 1024;
const MAX_ASSET_BYTES = 2 * 1024 * 1024;
const MAX_TOTAL_BYTES = 8 * 1024 * 1024;

const MIME: Record<string, string> = {
  png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', gif: 'image/gif', webp: 'image/webp',
  svg: 'image/svg+xml', avif: 'image/avif', ico: 'image/x-icon', woff: 'font/woff', woff2: 'font/woff2', ttf: 'font/ttf',
};

export interface PagePreview { title: string; html: string }

/** 把相对地址换成压缩包里的路径；外站地址、锚点和内联数据返回 null */
export function resolveZipPath(owner: string, reference: string): string | null {
  const value = reference.trim();
  if (!value || value.startsWith('#') || /^[a-z][a-z0-9+.-]*:/i.test(value) || value.startsWith('//')) return null;
  try {
    const url = new URL(value, `https://zip.local/${owner.split('/').map(encodeURIComponent).join('/')}`);
    return decodeURIComponent(url.pathname.slice(1));
  } catch {
    return null;
  }
}

/**
 * 在浏览器里拼出一页能独立显示的 HTML：样式和脚本内联，图片换成 data URL。
 * 结果只放进没有同源权限的 iframe，碰不到 MAP 的登录态。
 */
export async function buildZipPagePreview(page: ZipFileEntry, files: ZipFileEntry[]): Promise<PagePreview> {
  const { TextWriter, Data64URIWriter } = await import('@zip.js/zip.js');
  const byPath = new Map(files.map((file) => [file.path, file]));
  const name = page.path.slice(page.path.lastIndexOf('/') + 1);
  if (page.size > MAX_PAGE_BYTES) return { title: name, html: '' };
  let budget = MAX_TOTAL_BYTES;
  const take = (path: string | null) => {
    const file = path === null ? undefined : byPath.get(path);
    if (!file || file.size > MAX_ASSET_BYTES || file.size > budget) return undefined;
    budget -= file.size;
    return file;
  };
  const text = (file: ZipFileEntry) => file.entry.getData(new TextWriter(), { useWebWorkers: false });
  const dataUrl = async (owner: string, reference: string) => {
    const path = resolveZipPath(owner, reference);
    const mime = MIME[path?.split('.').pop()?.toLowerCase() ?? ''];
    const file = mime ? take(path) : undefined;
    return file ? file.entry.getData(new Data64URIWriter(mime), { useWebWorkers: false }) : null;
  };
  const inlineCss = async (owner: string, css: string) => {
    const found = [...css.matchAll(/url\(\s*(?:"([^"]+)"|'([^']+)'|([^\s)'"]+))\s*\)/gi)];
    const urls = new Map<string, string>();
    for (const match of found) {
      if (urls.has(match[0])) continue;
      const url = await dataUrl(owner, match[1] ?? match[2] ?? match[3]);
      if (url) urls.set(match[0], `url("${url}")`);
    }
    return css.replace(/url\([^)]*\)/gi, (whole) => urls.get(whole) ?? whole);
  };

  const doc = new DOMParser().parseFromString(await text(page), 'text/html');
  const title = doc.title.trim() || doc.querySelector('h1')?.textContent?.trim() || name;
  // 会跳走、会出声、会再嵌一层的，缩略图里都不要
  doc.querySelectorAll('meta[http-equiv="refresh" i], base, iframe, object, embed, audio').forEach((node) => node.remove());
  doc.querySelectorAll('video').forEach((node) => node.removeAttribute('autoplay'));

  for (const link of doc.querySelectorAll<HTMLLinkElement>('link[rel~="stylesheet" i][href]')) {
    const path = resolveZipPath(page.path, link.getAttribute('href') ?? '');
    const file = take(path);
    if (!file) continue;
    const style = doc.createElement('style');
    style.textContent = await inlineCss(file.path, await text(file));
    link.replaceWith(style);
  }
  for (const style of doc.querySelectorAll('style')) style.textContent = await inlineCss(page.path, style.textContent ?? '');
  for (const script of doc.querySelectorAll<HTMLScriptElement>('script[src]')) {
    const file = take(resolveZipPath(page.path, script.getAttribute('src') ?? ''));
    if (!file) continue;
    script.removeAttribute('src');
    script.textContent = (await text(file)).replace(/<\/script/gi, '<\\/script');
  }
  for (const image of doc.querySelectorAll<HTMLImageElement>('img[src]')) {
    const url = await dataUrl(page.path, image.getAttribute('src') ?? '');
    if (url) { image.setAttribute('src', url); image.removeAttribute('srcset'); }
  }
  return { title, html: `<!doctype html>${doc.documentElement.outerHTML}` };
}
