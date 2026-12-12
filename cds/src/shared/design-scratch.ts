// 设计临时区：写想法、挂多个稿件版本、留评论，把出稿过程记下来。
// 它不是交付：不进验收、不能定稿、签收或交接，也不占正式版本号。和正式稿件分开存储，互不影响。
import type { DesignAuthor, DesignModuleRef, DesignSystem } from './design-workspace.js';

export const designScratchLimits = Object.freeze({
  title: 120, notes: 20_000, label: 40, note: 1_000, comment: 4_000,
  versionsPerItem: 60, commentsPerItem: 500, itemsPerProject: 300,
});

export type DesignScratchStatus = 'open' | 'archived';

export type DesignScratchEvent = { itemId: string; at: string; by: DesignAuthor } & (
  | { type: 'create'; title: string; notes: string; designId?: string; designKey?: string; scope?: DesignModuleRef }
  /** scope 为 null 表示取消归属 */
  | { type: 'edit'; title?: string; notes?: string; scope?: DesignModuleRef | null }
  | { type: 'version'; number: number; label?: string; note?: string; assetId: string; size: number; sha256: string }
  | { type: 'comment'; commentId: string; body: string; versionNumber?: number }
  | { type: 'status'; status: DesignScratchStatus }
  | { type: 'promote'; designId: string; version: number }
);

export type DesignScratchVersion = {
  number: number; label?: string; note?: string; at: string; by: DesignAuthor; size: number; sha256: string;
};
export type DesignScratchComment = { id: string; body: string; at: string; by: DesignAuthor; versionNumber?: number };
/** 过程记录：每次写入一行，按时间顺序。编辑想法时连同改后的全文一起留下 */
export type DesignScratchRecord = {
  at: string; by: DesignAuthor; type: DesignScratchEvent['type']; summary: string; notes?: string;
};

export type DesignScratchItem = {
  id: string; title: string; notes: string; designId?: string; designKey?: string;
  /** 归属项目里的哪个系统和模块：展示终端按它分组 */
  scope?: DesignModuleRef;
  status: DesignScratchStatus; createdAt: string; updatedAt: string; author: DesignAuthor;
  /** 想法和标题的修改号：编辑时带上，别人先改过就提示刷新，不互相覆盖 */
  revision: number;
  versions: DesignScratchVersion[]; comments: DesignScratchComment[];
  promoted?: { designId: string; version: number; at: string; by: DesignAuthor };
  records: DesignScratchRecord[];
};
export type DesignScratchSummary = Omit<DesignScratchItem, 'notes' | 'comments' | 'records'> & {
  excerpt: string; commentCount: number;
};
export type DesignScratchList = {
  projectId: string; permissions: { write: boolean; comment: boolean }; items: DesignScratchSummary[];
  /** 项目登记的系统和模块（来自设计接入清单），用于归属选择和分组 */
  systems: DesignSystem[];
};

const summaryOf = (event: DesignScratchEvent): string => {
  switch (event.type) {
    case 'create': return `建立临时稿「${event.title}」`;
    case 'edit': {
      const parts = [event.title !== undefined && `标题改为「${event.title}」`, event.notes !== undefined && '修改了想法',
        event.scope !== undefined && (event.scope ? `归入 ${event.scope.systemId}/${event.scope.moduleId}` : '取消模块归属')].filter(Boolean);
      return parts.join('，');
    }
    case 'version': return `上传稿件 第 ${event.number} 稿${event.label ? `（${event.label}）` : ''}`;
    case 'comment': return event.versionNumber ? `评论了第 ${event.versionNumber} 稿` : '留了评论';
    case 'status': return event.status === 'archived' ? '收起（归档）' : '重新打开';
    case 'promote': return `已转为正式稿件 ${event.designId} V${event.version}（正式版本按完整门禁发布）`;
  }
};

/** 由事件推导出临时稿当前的样子。唯一的推导入口：服务端和测试都走这里 */
export function applyDesignScratchEvent(items: Map<string, DesignScratchItem>, event: DesignScratchEvent): void {
  const record: DesignScratchRecord = { at: event.at, by: event.by, type: event.type, summary: summaryOf(event),
    ...(event.type === 'edit' && event.notes !== undefined ? { notes: event.notes } : {}) };
  if (event.type === 'create') {
    items.set(event.itemId, { id: event.itemId, title: event.title, notes: event.notes,
      ...(event.designId ? { designId: event.designId } : {}), ...(event.designKey ? { designKey: event.designKey } : {}),
      ...(event.scope ? { scope: event.scope } : {}),
      status: 'open', createdAt: event.at, updatedAt: event.at, author: event.by, revision: 1,
      versions: [], comments: [], records: [record] });
    return;
  }
  const previous = items.get(event.itemId);
  if (!previous) return;
  const item: DesignScratchItem = { ...previous, updatedAt: event.at, records: [...previous.records, record] };
  if (event.type === 'edit') {
    if (event.title !== undefined) item.title = event.title;
    if (event.notes !== undefined) item.notes = event.notes;
    if (event.scope === null) delete item.scope;
    else if (event.scope) item.scope = event.scope;
    item.revision = previous.revision + 1;
  } else if (event.type === 'version') {
    item.versions = [...previous.versions, { number: event.number, at: event.at, by: event.by, size: event.size, sha256: event.sha256,
      ...(event.label ? { label: event.label } : {}), ...(event.note ? { note: event.note } : {}) }];
  } else if (event.type === 'comment') {
    item.comments = [...previous.comments, { id: event.commentId, body: event.body, at: event.at, by: event.by,
      ...(event.versionNumber ? { versionNumber: event.versionNumber } : {}) }];
  } else if (event.type === 'status') {
    item.status = event.status;
  } else if (event.type === 'promote') {
    item.promoted = { designId: event.designId, version: event.version, at: event.at, by: event.by };
  }
  items.set(item.id, item);
}

export function designScratchSummary(item: DesignScratchItem): DesignScratchSummary {
  const { notes, comments, records: _records, ...rest } = item;
  return { ...rest, excerpt: notes.replace(/\s+/g, ' ').trim().slice(0, 160), commentCount: comments.length };
}
