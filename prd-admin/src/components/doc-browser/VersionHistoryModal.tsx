import type { TextChangeDetail } from '@/services/contracts/textChange';
import { ChangeDiff, ChangeGroup, groupChanges, RestoreChange } from '../context-ask/TextHistory';
import { editDiff } from '../context-ask/editSummary';
import { Button } from '../design/Button';
import './versionHistory.css';
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { RotateCcw, X } from 'lucide-react';
import { MapSectionLoader, MapSpinner } from '@/components/ui/VideoLoader';
import { toast } from '@/lib/toast';
import { RelativeTime } from '@/components/ui/RelativeTime';

/** 版本元信息（不含正文） */
export type VersionMeta = {
  textChange?: TextChangeDetail | null;
  id: string;
  versionNumber: number;
  charCount: number;
  sizeBytes: number;
  source: string;
  restoredFromVersionId?: string | null;
  createdBy: string;
  createdByName?: string | null;
  createdAt: string;
};

/** 版本完整正文 */
export type VersionFull = VersionMeta & { content: string };

/** 版本控制接口：由可写知识库注入，DocBrowser 透传给本弹窗。 */
type ApiLike<T> = { success: boolean; data?: T | null; error?: { message?: string } | null };

export type VersionApi = {
  restoreChange?: (entryId: string, snapshot: string, change: TextChangeDetail) => Promise<{ content: string; updatedAt: string }>;
  list: (entryId: string, page: number, pageSize: number) => Promise<ApiLike<{ items: VersionMeta[]; total: number }>>;
  get: (entryId: string, versionId: string) => Promise<ApiLike<VersionFull>>;
  restore: (entryId: string, versionId: string) => Promise<ApiLike<{ updatedAt: string; fromVersionNumber: number }>>;
};

const SOURCE_LABEL: Record<string, string> = {
  edit: '编辑',
  'text-change': 'AI 改写',
  'text-change-undo': '撤回 AI 改写',
  restore: '恢复',
  sync: '外部同步',
  import: '导入',
};

function formatBytes(n: number): string {
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`;
  return `${(n / 1024 / 1024).toFixed(2)} MB`;
}

type Props = {
  entryId: string;
  entryTitle: string;
  api: VersionApi;
  /** 恢复成功后回调：把恢复后的正文 + 服务端新 updatedAt + 被恢复的 entryId 交给 DocBrowser；
   *  带 entryId 让上层校验「恢复的是不是当前选中条目」，避免在途切换条目时画错文档。 */
  onRestored: (content: string, updatedAt: string, entryId: string) => void;
  onClose: () => void;
};

/**
 * 知识库历史版本弹窗：左列版本列表，右列选中版本正文预览，可一键恢复。
 * 遵循 frontend-modal.md：createPortal 到 body + inline style 控高 + 滚动区 min-h:0。
 */
export function VersionHistoryModal({ entryId, entryTitle, api, onRestored, onClose }: Props) {
  const [versions, setVersions] = useState<VersionMeta[] | null>(null);
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [detail, setDetail] = useState<VersionFull | null>(null);
  const [detailLoading, setDetailLoading] = useState(false);
  const [restoring, setRestoring] = useState(false);

  const bodyRef = useRef<HTMLDivElement>(null);
  const change = detail?.id === selectedId ? detail?.textChange : null;
  const fragments = useMemo(() => change && editDiff(change.before, 0, change.before.length, change.after), [change]);
  useLayoutEffect(() => {
    const body = bodyRef.current;
    if (!body) return;
    const mark = body.querySelector('.change-current') ?? body.querySelector('pre mark');
    body.scrollTop = mark ? body.scrollTop + mark.getBoundingClientRect().top - body.getBoundingClientRect().top - 60 : 0;
  }, [detail]);
  const latestAtLine = versions?.find(v => v.textChange && v.textChange.index === change?.index);
  const canRestoreChange = !!change && !change.undo && latestAtLine?.textChange?.after === change.after;
  const listFetchId = useRef(0);
  const loadList = useCallback(async () => {
    const fid = ++listFetchId.current; // 防过期响应：切换 entry 后慢响应回来不得覆盖当前列表（Bugbot）
    setVersions(null);    // 先清空：entryId 变了（弹窗常驻不卸载）时不残留上一篇的版本列表（Bugbot）
    setSelectedId(null);
    const res = await api.list(entryId, 1, 100);
    if (fid !== listFetchId.current) return;
    if (res.success && res.data) {
      setVersions(res.data.items);
      if (res.data.items.length > 0) setSelectedId(res.data.items[0].id);
    } else {
      setVersions([]);
      toast.error('加载版本失败', res.error?.message);
    }
  }, [api, entryId]);

  useEffect(() => { void loadList(); }, [loadList]);

  useEffect(() => {
    if (!selectedId) { setDetail(null); return; }
    let alive = true;
    setDetail(null);          // 切换版本时先清空旧 detail：加载期间恢复按钮禁用、不会拿上一条快照去恢复（Bugbot）
    setDetailLoading(true);
    void api.get(entryId, selectedId).then(res => {
      if (!alive) return;
      setDetail(res.success && res.data ? res.data : null);
      setDetailLoading(false);
    });
    return () => { alive = false; };
  }, [api, entryId, selectedId]);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => { if (e.key === 'Escape') onClose(); };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [onClose]);

  const handleRestore = useCallback(async () => {
    // detail 必须是当前选中版本：切换行后 detail 仍是上一条、或正在加载时，禁止用旧快照恢复（Bugbot）
    if (!detail || detailLoading || detail.id !== selectedId) return;
    setRestoring(true);
    try {
      const res = await api.restore(entryId, detail.id);
      if (res.success && res.data) {
        toast.success('已恢复到该版本', `版本 #${detail.versionNumber} 的内容已写回当前文档`);
        onRestored(detail.content, res.data.updatedAt, entryId);
        onClose();
      } else {
        toast.error('恢复失败', res.error?.message);
      }
    } finally {
      setRestoring(false);
    }
  }, [api, detail, detailLoading, selectedId, entryId, onRestored, onClose]);

  const modal = (
    <div
      className="fixed inset-0 z-[100] flex items-center justify-center"
      style={{ background: 'var(--modal-overlay)' }}
      onClick={onClose}>
      <div
        role="dialog" aria-modal="true" aria-label="历史版本"
        className="document-history"
        style={{ width: 'min(100%, 1000px)', height: 'min(100dvh, 840px)' }}
        onClick={(e) => e.stopPropagation()}>
        <header className="flex shrink-0 items-center gap-3">
          <h2 className="shrink-0 text-base font-semibold">历史版本</h2>
          <span className="min-w-0 truncate text-sm text-token-secondary">{entryTitle}</span>
          <Button variant="ghost" size="sm" aria-label="关闭历史版本" onClick={onClose} className="ml-auto shrink-0 max-md:min-h-11 max-md:min-w-11">
            <X size={17} />
          </Button>
        </header>
        <div className="document-history-layout">
          <div className="document-versions" aria-label="版本列表">
            {versions === null ? (
              <MapSectionLoader text="正在加载版本…" />
            ) : versions.length === 0 ? (
              <div className="px-4 py-8 text-center text-[12px]" style={{ color: 'var(--text-muted)' }}>
                还没有历史版本。<br />编辑并保存文档后，这里会自动留存每一次修改。
              </div>
            ) : (
              groupChanges(versions).map(group => {
                const rows = group.map(v => {
                  const active = v.id === selectedId;
                  return (
                    <button
                      key={v.id}
                      disabled={restoring} onClick={() => setSelectedId(v.id)}
                      aria-pressed={active}
                      className="document-version"
                      title={[v.createdByName, v.charCount + ' 字', formatBytes(v.sizeBytes)].filter(Boolean).join(' · ')}>
                      <span className="flex items-center gap-2">
                        <strong>版本 #{v.versionNumber}</strong>
                        {/* 最新快照未必等同于当前在线正文。 */}
                        {v.id === versions[0].id && <span className="text-xs text-token-secondary">最新</span>}
                        <span className="ml-auto text-xs text-token-muted">
                          <RelativeTime value={v.createdAt} refreshIntervalMs={0} />
                        </span>
                      </span>
                      {v.textChange ? <ChangeDiff change={v.textChange} /> : <span className="text-xs text-token-secondary">{SOURCE_LABEL[v.source] ?? v.source}</span>}
                    </button>
                  );
                });
                return group.length === 1 ? rows[0] : <div key={group[0].id}>
                  {rows[0]}
                  <ChangeGroup label={'V' + group.at(-1)!.versionNumber + ' – V' + group[0].versionNumber}
                    count={group.length}>{rows.slice(1)}</ChangeGroup>
                </div>;
              })
            )}
          </div>

          <div className="flex flex-1 flex-col min-h-0 min-w-0">
            <div className="document-version-heading">
              {detail && <>
                <strong>版本 #{detail.versionNumber}</strong>
                {change && <span>第 {change.index + 1} 行</span>}
                <span>{SOURCE_LABEL[detail.source] ?? detail.source}</span>
                {detail.createdByName && <span>{detail.createdByName}</span>}
                <span>{detail.charCount} 字 · {formatBytes(detail.sizeBytes)}</span>
              </>}
            </div>
            <div ref={bodyRef} className="document-version-body">
              {detailLoading ? (
                <MapSectionLoader text="正在加载正文…" />
              ) : detail ? (
                <pre>{change && fragments && detail.content.slice(change.offset, change.offset + change.after.length) === change.after
                  ? <>
                    {detail.content.slice(0, change.offset)}
                    <mark>{fragments.map((part, i) => part.type === 'eq' ? part.text :
                      part.type === 'add' ? <span className="change-current" key={i}>{part.text}</span> : null)}</mark>
                    {detail.content.slice(change.offset + change.after.length)}
                  </>
                  : detail.content || '（空内容）'}</pre>
              ) : (
                <div className="text-[12px] py-8 text-center" style={{ color: 'var(--text-muted)' }}>选择版本查看正文</div>
              )}
            </div>
            {/* 底部操作 */}
            <div className="shrink-0 flex flex-wrap items-center justify-end gap-2 pt-3" >
              {detail && change && canRestoreChange && api.restoreChange && <div className="mr-auto">
                <RestoreChange key={detail.id} disabled={restoring || detailLoading} run={async () => {
                  setRestoring(true);
                  try {
                    const result = await api.restoreChange!(entryId, detail.content, change);
                    onRestored(result.content, result.updatedAt, entryId);
                    onClose();
                    toast.success('已还原这处文字');
                  } finally { setRestoring(false); }
                }} />
              </div>}
              <Button variant={change && canRestoreChange && api.restoreChange ? 'secondary' : 'primary'} size="sm"
                onClick={handleRestore}
                // 不再因「是最新快照」就禁用恢复：部分写入路径（如 AI 改写/续写、reprocess apply）
                // 不产生版本，此时 versions[0] 未必等于当前正文，禁用会让用户无法用历史撤销那次写入（Codex P2）。
                // 恢复是幂等的（内容相同则 SnapshotAsync 去重、不产生噪音版本），始终允许最安全。
                disabled={!detail || restoring || detailLoading}
                className="min-h-9 max-md:min-h-11"
                title="把该版本内容写回当前文档（当前内容会自动保留为新版本）">
                {restoring ? <MapSpinner size={12} /> : <RotateCcw size={12} />}
                恢复此版本
              </Button>
            </div>
          </div>
        </div>
      </div>
    </div>
  );

  return createPortal(modal, document.body);
}
