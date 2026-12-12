import type { DocBrowserEntry } from './DocBrowser';
import { getFileTypeConfig } from '@/lib/fileTypeRegistry';
import { GITHUB_DIRECTORY_SOURCE, subscriptionSyncTone } from './subscriptionEntryState';

/**
 * 左侧目录一行里「右边那一格」放什么、行首要不要图标。
 *
 * 这一列只负责让人找到下一篇：标题占满整行，其余信息按重要程度争同一个位置，只显示一样。
 * 判据集中在这里，行组件只管画，免得以后每加一种标记就往标题旁边再挤一颗。
 */

/** 文档标题末尾约定的类型后缀，只认这几种；认不出的标题原样显示，不猜。 */
const DOC_TYPES = ['设计', '指南', '计划', '规则', '规格', '周报', '报告', '架构决策', '产品决策'];

export function splitDocType(fullTitle: string): { name: string; type?: string } {
  // 普通文档都是 Markdown，后缀不帮人找东西；录音、表格等的后缀保留
  const title = fullTitle.replace(/(?<=.)\.(?:md|markdown)$/i, '');
  const at = title.lastIndexOf(' · ');
  if (at <= 0) return { name: title };
  const type = title.slice(at + 3).trim();
  const name = title.slice(0, at).trim();
  return name && DOC_TYPES.includes(type) ? { name, type } : { name: title };
}

export type RowSlot =
  | { kind: 'progress'; percent: number }
  | { kind: 'state'; tone: 'danger' | 'warning' | 'info'; label: string }
  | { kind: 'match' }
  | { kind: 'fresh' }
  | { kind: 'verdict' }
  | { kind: 'primary' }
  | { kind: 'type'; label: string };

const SYNC_STATES = {
  error: { tone: 'danger', label: '同步失败' },
  paused: { tone: 'warning', label: '已暂停' },
  syncing: { tone: 'info', label: '同步中' },
} as const;

/** 正在发生的事和出错最先，其次是「为什么搜到它」，再是新内容、结论、主文档，最后才是文档类型。 */
export function resolveRowSlot(entry: DocBrowserEntry, facts: {
  percent?: number;
  contentMatch: boolean;
  fresh: boolean;
  verdict: boolean;
  primary: boolean;
  type?: string;
}): RowSlot | undefined {
  if (facts.percent !== undefined) return { kind: 'progress', percent: facts.percent };
  const tone = subscriptionSyncTone(entry);
  if (tone !== 'idle') return { kind: 'state', ...SYNC_STATES[tone] };
  if (facts.contentMatch) return { kind: 'match' };
  if (facts.fresh) return { kind: 'fresh' };
  if (facts.verdict) return { kind: 'verdict' };
  if (facts.primary) return { kind: 'primary' };
  return facts.type ? { kind: 'type', label: facts.type } : undefined;
}

const PLAIN_KINDS = new Set(['Markdown', 'Text', 'File']);

/** 行首图标的种类。普通文字文档没有图标：几乎每行都一样的图标等于没有信息。 */
export function rowIconKind(entry: DocBrowserEntry): string | undefined {
  if (entry.isFolder) return 'folder';
  const kind = getFileTypeConfig(entry.title, entry.contentType).label;
  return PLAIN_KINDS.has(kind) ? undefined : kind;
}

/** 整库超过一半是同一种（例如录音库、验收报告库），那种图标也不再逐行重复。 */
export function commonIconKind(entries: readonly DocBrowserEntry[]): string | undefined {
  const files = entries.filter((entry) => !entry.isFolder);
  const counts = new Map<string, number>();
  for (const file of files) {
    const kind = rowIconKind(file);
    if (kind) counts.set(kind, (counts.get(kind) ?? 0) + 1);
  }
  return [...counts].find(([, count]) => count > files.length / 2)?.[0];
}

/**
 * 整个库只有一个顶层文件夹、九成以上文档都在里面时，这一层只是仓库路径，不帮人找东西：
 * 直接展开它的内容。它自己的操作（同步、删除）移到列表底部那一行。
 */
export function soleFolderId(
  roots: readonly DocBrowserEntry[],
  childrenMap: ReadonlyMap<string, readonly DocBrowserEntry[]>,
): string | undefined {
  const folders = roots.filter((entry) => entry.isFolder);
  if (folders.length !== 1) return undefined;
  const inside = childrenMap.get(folders[0].id)?.length ?? 0;
  return inside > 0 && inside >= (roots.length - 1) * 9 ? folders[0].id : undefined;
}

/** GitHub 目录存的是完整仓库路径，列表里只显示最后一段，完整路径在悬停提示里。 */
export function folderDisplayName(entry: DocBrowserEntry): string {
  if (entry.sourceType !== GITHUB_DIRECTORY_SOURCE) return entry.title;
  return entry.title.split('/').filter(Boolean).pop() ?? entry.title;
}

/** 悬停整行时的提示：完整标题、时间和修改人、标签。列表里省掉的都在这里。 */
export function rowTooltip(entry: DocBrowserEntry, title: string, timeField: 'createdAt' | 'updatedAt'): string {
  const time = entry[timeField];
  const at = time ? new Date(time) : undefined;
  return [
    title,
    at && !Number.isNaN(at.getTime())
      ? `${timeField === 'createdAt' ? '创建于' : '更新于'} ${at.toLocaleString('zh-CN')}${timeField === 'updatedAt' && entry.updatedByName ? ` · ${entry.updatedByName}` : ''}`
      : '',
    entry.tags?.length ? `标签：${entry.tags.join('、')}` : '',
  ].filter(Boolean).join('\n');
}
