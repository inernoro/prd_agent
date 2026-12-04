import type { Entry, FileEntry } from '@zip.js/zip.js';

/** 与服务端 HostedSiteService 不发布的扩展名一致。 */
const BLOCKED = new Set([
  '.exe', '.dll', '.sh', '.bat', '.cmd', '.ps1', '.msi', '.com', '.scr', '.pif',
  '.vbs', '.vbe', '.wsf', '.wsh', '.jar', '.class', '.py', '.rb', '.php',
]);

export interface ZipFileEntry { index: number; path: string; size: number; entry: FileEntry }
/** 上传时交给服务端的首页选择；空对象 = 由服务端自己找 */
export type HomepageSelection = { entryIndex?: number; entryFile?: string };
export type HomepageDecision =
  | { kind: 'auto'; selection: HomepageSelection }
  /** pages 已按「像不像首页」排好，第一个就是建议 */
  | { kind: 'ask'; pages: ZipFileEntry[] };

/** 去掉统一的外层目录和不会发布的文件；index 是在压缩包里的原始序号，服务端按它认文件。 */
export function listPublishable(entries: Entry[]): ZipFileEntry[] {
  const files = entries
    .map((entry, index) => ({ entry, index, name: entry.filename.replace(/\\/g, '/') }))
    .filter((item): item is typeof item & { entry: FileEntry } => !item.entry.directory && !item.name.endsWith('/'));
  const first = files[0]?.name;
  const prefix = first?.includes('/') ? first.slice(0, first.indexOf('/') + 1) : '';
  const root = prefix && files.every(({ name }) => name.startsWith(prefix)) ? prefix : '';
  return files.flatMap(({ entry, index, name }) => {
    const path = name.slice(root.length);
    const extension = path.slice(path.lastIndexOf('/') + 1).match(/\.[^.]+$/)?.[0].toLowerCase() ?? '';
    if (!path || name.startsWith('/') || name.startsWith('../') || /^[a-z]:/i.test(name) || path.startsWith('.') || path.includes('..')
      || path.startsWith('__MACOSX/') || path.includes('/__MACOSX/')) return [];
    if (!entry.uncompressedSize || entry.encrypted || BLOCKED.has(extension)) return [];
    return [{ index, path, size: entry.uncompressedSize, entry }];
  });
}

const depth = (path: string) => path.split('/').length;
const stem = (path: string) => path.slice(path.lastIndexOf('/') + 1).replace(/\.[^.]+$/, '').toLowerCase();
const isIndex = (path: string) => stem(path) === 'index';

/**
 * 首页该由谁定。
 * 根目录有 index、或者只有一个网页：系统自己定。更深的目录里只有一个最浅的 index：也自己定。
 * 剩下的情况猜错一半，所以摆出来让作者选。
 */
export function decideHomepage(files: ZipFileEntry[], zipName: string): HomepageDecision {
  const pages = files.filter(({ path }) => /\.html?$/i.test(path) && !/(^|\/)node_modules\//i.test(path));
  if (pages.length <= 1 || pages.some(({ path }) => isIndex(path) && depth(path) === 1)) return { kind: 'auto', selection: {} };
  const indexes = pages.filter(({ path }) => isIndex(path));
  const shallowest = Math.min(...indexes.map(({ path }) => depth(path)));
  const top = indexes.filter(({ path }) => depth(path) === shallowest);
  if (top.length === 1) return { kind: 'auto', selection: { entryIndex: top[0].index } };

  const zipStem = zipName.replace(/\.zip$/i, '').toLowerCase();
  const score = ({ path }: ZipFileEntry) => {
    const name = stem(path);
    return (isIndex(path) ? 8 : 0) + (name === zipStem ? 6 : 0) + (/^(home|main|default|start|首页|主页)$/.test(name) ? 5 : 0)
      + (zipStem.length > 2 && (name.includes(zipStem) || zipStem.includes(name)) ? 2 : 0) - depth(path);
  };
  return {
    kind: 'ask',
    pages: [...pages].sort((a, b) => score(b) - score(a) || a.path.localeCompare(b.path, undefined, { numeric: true })),
  };
}

/** BlobReader 只读压缩包目录所需的范围，支持 ZIP64，不会把整个大文件读进内存。 */
export async function readZipFiles(file: File): Promise<ZipFileEntry[]> {
  const { BlobReader, ZipReader } = await import('@zip.js/zip.js');
  const reader = new ZipReader(new BlobReader(file));
  try {
    return listPublishable(await reader.getEntries());
  } finally {
    await reader.close();
  }
}
