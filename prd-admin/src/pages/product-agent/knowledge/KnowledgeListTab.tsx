/**
 * 知识列表 tab — 分页列表 + 多维筛选（关键词/分类/标签/版本）+ 行操作。
 * 行操作：查看详情（独立详情页）/ 编辑 / 重新上传 / 关联版本 / 删除。
 * 新建与上传在工具栏；上传支持多文件。
 */
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { MobileBottomSheet } from '@/components/mobile/MobileBottomSheet';
import { useIsMobile } from '@/hooks/useBreakpoint';
import { useNavigate } from 'react-router-dom';
import { createPortal } from 'react-dom';
import { Search, Plus, Upload, ChevronLeft, ChevronRight, Trash2, Pencil, RefreshCw, GitBranch, Eye, X, FolderInput, FolderOpen } from 'lucide-react';
import { MapSectionLoader, MapSpinner } from '@/components/ui/VideoLoader';
import { toast } from '@/lib/toast';
import { systemDialog } from '@/lib/systemDialog';
import {
  listKnowledgeEntriesPaged, uploadDocumentFile, replaceDocumentFile,
  deleteDocumentEntry, addDocumentEntry, updateDocumentEntry, moveDocumentEntry,
} from '@/services';
import type { DocumentStore, DocumentEntry } from '@/services/contracts/documentStore';
import type { ProductVersion } from '../types';
import { fileKindOf, fmtSize, fmtTime, isUploadedFile, isEditableText, NO_CATEGORY, FOCUS_BOX } from './shared';
import { VersionLinkDialog } from './VersionLinkDialog';
import { SelectionActionBar, SelectableRow, useSelectableListExport } from '../selectableList';

const PAGE_SIZE = 20;

interface Props {
  storeId: string;
  productId: string;
  store: DocumentStore | null;
  versions: ProductVersion[];
  allEntries: DocumentEntry[];
  onChanged: () => void;
}

export function KnowledgeListTab({ storeId, productId, store, versions, allEntries, onChanged }: Props) {
  const navigate = useNavigate();
  const mobile = useIsMobile();
  const [filtersOpen, setFiltersOpen] = useState(false);
  const [items, setItems] = useState<DocumentEntry[]>([]);
  const [total, setTotal] = useState(0);
  const [page, setPage] = useState(1);
  const [loading, setLoading] = useState(true);
  const [uploading, setUploading] = useState(false);
  const [keyword, setKeyword] = useState('');
  const [appliedKeyword, setAppliedKeyword] = useState('');
  const [category, setCategory] = useState('');
  const [tag, setTag] = useState('');
  const [versionId, setVersionId] = useState('');
  const [linkTarget, setLinkTarget] = useState<DocumentEntry | null>(null);
  const [moveTarget, setMoveTarget] = useState<DocumentEntry | null>(null);
  const [renamingId, setRenamingId] = useState<string | null>(null);
  const [renameValue, setRenameValue] = useState('');
  const fileInputRef = useRef<HTMLInputElement>(null);
  const replaceInputRef = useRef<HTMLInputElement>(null);
  const replaceTargetRef = useRef<string | null>(null);

  const categories = store?.categories ?? [];
  const allTags = useMemo(() => {
    const s = new Set<string>();
    for (const e of allEntries) for (const t of e.tags ?? []) s.add(t);
    return Array.from(s).sort((a, b) => a.localeCompare(b, 'zh'));
  }, [allEntries]);
  const versionName = useMemo(() => new Map(versions.map((v) => [v.id, v.versionName])), [versions]);

  const reload = useCallback(async () => {
    setLoading(true);
    const res = await listKnowledgeEntriesPaged(storeId, {
      page, pageSize: PAGE_SIZE,
      keyword: appliedKeyword || undefined,
      searchContent: !!appliedKeyword,
      category: category || undefined,
      tag: tag || undefined,
      versionId: versionId || undefined,
    });
    if (res.success) { setItems(res.data.items); setTotal(res.data.total); }
    setLoading(false);
  }, [storeId, page, appliedKeyword, category, tag, versionId]);
  useEffect(() => { void reload(); }, [reload]);

  const resetToFirstPage = () => setPage(1);
  const applySearch = () => { setAppliedKeyword(keyword.trim()); resetToFirstPage(); };
  const hasFilter = !!(appliedKeyword || category || tag || versionId);
  const clearFilters = () => { setKeyword(''); setAppliedKeyword(''); setCategory(''); setTag(''); setVersionId(''); resetToFirstPage(); };

  const goDetail = (entryId: string, edit = false) =>
    navigate(`/product-agent/p/${productId}/knowledge/${entryId}${edit ? '?edit=1' : ''}`);

  const handleCreate = async () => {
    const res = await addDocumentEntry(storeId, { title: '新建文档', sourceType: 'upload', contentType: 'text/html', summary: '' });
    if (res.success) { toast.success('已创建文档'); onChanged(); goDetail(res.data.id, true); }
    else toast.error('创建失败', res.error?.message);
  };

  const handleFiles = async (files: File[]) => {
    setUploading(true);
    let ok = 0;
    for (const f of files) {
      const res = await uploadDocumentFile(storeId, f);
      if (res.success) ok++;
      else toast.error(`上传失败: ${f.name}`, res.error?.message);
    }
    if (ok > 0) { toast.success('上传完成', `${ok} 个文件已存储`); onChanged(); await reload(); }
    setUploading(false);
  };

  const onPickFiles = (e: React.ChangeEvent<HTMLInputElement>) => {
    const fs = Array.from(e.target.files ?? []);
    e.currentTarget.value = '';
    if (fs.length) void handleFiles(fs);
  };

  const handleReplace = (entryId: string) => { replaceTargetRef.current = entryId; replaceInputRef.current?.click(); };
  const onReplacePick = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const f = e.target.files?.[0];
    e.currentTarget.value = '';
    const id = replaceTargetRef.current;
    replaceTargetRef.current = null;
    if (!f || !id) return;
    setUploading(true);
    const res = await replaceDocumentFile(id, f);
    if (res.success) { toast.success('已重新上传', '内容已更新，标签与关联保留'); onChanged(); await reload(); }
    else toast.error('重新上传失败', res.error?.message);
    setUploading(false);
  };

  const handleDelete = async (entry: DocumentEntry) => {
    const ok = await systemDialog.confirm({
      title: '删除知识', message: `确定删除「${entry.title}」吗？此操作不可恢复。`,
      tone: 'danger', confirmText: '删除', cancelText: '取消',
    });
    if (!ok) return;
    const res = await deleteDocumentEntry(entry.id);
    if (res.success) { toast.success('已删除'); onChanged(); await reload(); }
    else toast.error('删除失败', res.error?.message);
  };

  const submitRename = async (entry: DocumentEntry) => {
    const name = renameValue.trim();
    setRenamingId(null);
    if (!name || name === entry.title) return;
    const res = await updateDocumentEntry(entry.id, { title: name });
    if (res.success) {
      setItems((prev) => prev.map((x) => (x.id === entry.id ? { ...x, title: name } : x)));
      onChanged();
      toast.success('已重命名');
    } else toast.error('重命名失败', res.error?.message);
  };

  const handleLinkVersions = async (entry: DocumentEntry, ids: string[]) => {
    const res = await updateDocumentEntry(entry.id, { versionIds: ids });
    if (res.success) { toast.success('版本关联已更新'); setLinkTarget(null); onChanged(); await reload(); }
    else toast.error('关联失败', res.error?.message);
  };

  const totalPages = Math.max(1, Math.ceil(total / PAGE_SIZE));

  const { selection, exportSelected } = useSelectableListExport(
    items,
    (e) => e.id,
    {
      filename: `knowledge-${productId}.csv`,
      headers: ['标题', '分类', '类型', '大小'],
      mapRow: (e) => [e.title, e.category ?? '', fileKindOf(e.contentType).label, fmtSize(e.fileSize)],
    },
  );
  const deleteSelected = async () => {
    if (!window.confirm(`确认删除选中的 ${selection.count} 篇文档？`)) return;
    for (const id of selection.selectedIds) {
      const res = await deleteDocumentEntry(id);
      if (!res.success) {
        toast.error('删除失败', res.error?.message);
        return;
      }
    }
    selection.clear();
    toast.success('已删除选中文档');
    onChanged();
    await reload();
  };

  const selectCls = 'px-2 py-1.5 rounded-lg bg-token-nested border border-token-subtle text-xs text-token-secondary outline-none focus:border-cyan-500/40 [&>option]:bg-[#16181d]';

  const options = (
    <>
      <select aria-label="分类" value={category} onChange={(e) => { setCategory(e.target.value); resetToFirstPage(); }} className={selectCls}>
        <option value="">全部分类</option>
        {categories.map((c) => <option key={c} value={c}>{c}</option>)}
        <option value={NO_CATEGORY}>未分类</option>
      </select>
      <select aria-label="标签" value={tag} onChange={(e) => { setTag(e.target.value); resetToFirstPage(); }} className={selectCls}>
        <option value="">全部标签</option>
        {allTags.map((t) => <option key={t} value={t}>{t}</option>)}
      </select>
      <select aria-label="版本" value={versionId} onChange={(e) => { setVersionId(e.target.value); resetToFirstPage(); }} className={selectCls}>
        <option value="">全部版本</option>
        {versions.map((v) => <option key={v.id} value={v.id}>{v.versionName}</option>)}
      </select>
      {hasFilter && (
        <button onClick={clearFilters} className="text-[11px] text-token-muted hover-text-primary underline underline-offset-2">清除筛选</button>
      )}
      <div className="ml-auto flex items-center gap-2">
        {uploading && <MapSpinner size={14} />}
        <button onClick={() => { setFiltersOpen(false); void handleCreate(); }} className="flex items-center gap-1.5 px-3 py-1.5 rounded-lg bg-cyan-500/15 text-[color:var(--accent-fg-blue)] border border-cyan-500/30 hover:bg-cyan-500/25 text-sm" data-tour-id="knowledge-create">
          <Plus size={14} /> 新建文档
        </button>
        <button onClick={() => { setFiltersOpen(false); fileInputRef.current?.click(); }} disabled={uploading} className="flex items-center gap-1.5 px-3 py-1.5 rounded-lg text-token-secondary border border-token-subtle hover-bg-soft text-sm disabled:opacity-50" data-tour-id="knowledge-upload">
          <Upload size={14} /> 上传文件
        </button>
      </div>
    </>
  );

  return (
    <div className="flex-1 min-h-0 flex flex-col gap-3">
      <input ref={fileInputRef} type="file" multiple className="hidden" onChange={onPickFiles} />
      <input ref={replaceInputRef} type="file" className="hidden" onChange={(e) => void onReplacePick(e)} />

      {/* 工具栏：搜索 + 筛选 + 新建/上传 */}
      <div className="shrink-0 flex items-center gap-2 flex-wrap" data-tour-id="knowledge-toolbar">
        <div className={FOCUS_BOX}>
          <Search size={14} className="text-token-muted" />
          <input
            value={keyword}
            onChange={(e) => setKeyword(e.target.value)}
            onKeyDown={(e) => { if (e.key === 'Enter') applySearch(); }}
            enterKeyHint="search"
            aria-label="搜索标题或全文"
            placeholder={mobile ? '搜索标题或全文' : '搜索标题 / 全文，回车确认'}
            className="no-focus-ring bg-transparent text-sm text-token-primary outline-none w-52"
          />
          {keyword && <button aria-label="清除筛选" onClick={clearFilters} className="text-token-muted hover-text-primary"><X size={13} /></button>}
        </div>
        {mobile ? (
          <>
            <button type="button" className="min-h-11 shrink-0 text-sm font-semibold text-token-primary"
              aria-expanded={filtersOpen} onClick={() => setFiltersOpen(true)}>
              {category || tag || versionId ? '已筛选 · 操作' : '筛选与操作'}
            </button>
            <MobileBottomSheet open={filtersOpen} title="筛选与操作" onClose={() => setFiltersOpen(false)}>
              <div className="pa-knowledge-options">
                {options}
                <button type="button" className="font-semibold text-token-primary" onClick={() => setFiltersOpen(false)}>完成</button>
              </div>
            </MobileBottomSheet>
          </>
        ) : options}
      </div>

      {/* 列表 */}
      <div className="flex-1 min-h-0 overflow-y-auto flex flex-col gap-1.5" style={{ overscrollBehavior: 'contain' }} data-tour-id="knowledge-list">
        <SelectionActionBar
          mode="export"
          selection={selection}
          onExport={exportSelected}
          onDelete={deleteSelected}
          deleteLabel="删除选中文档"
          exportLabel="导出选中"
          className="shrink-0"
        />
        {loading ? (
          <MapSectionLoader text="正在加载知识…" />
        ) : items.length === 0 ? (
          <div className="flex-1 flex flex-col items-center justify-center text-center py-16 gap-2">
            <div className="text-sm text-token-secondary">{hasFilter ? '没有匹配的知识' : '还没有知识文档'}</div>
            <div className="text-xs text-token-muted">
              {hasFilter ? '换个筛选条件，或清除筛选看全部' : '新建一篇空白文档，或上传文件（md / html / pdf / Office 等）'}
            </div>
            {!hasFilter && (
              <div className="flex items-center gap-2 mt-2">
                <button onClick={() => void handleCreate()} className="flex items-center gap-1.5 px-3 py-1.5 rounded-lg bg-cyan-500/15 text-[color:var(--accent-fg-blue)] border border-cyan-500/30 hover:bg-cyan-500/25 text-sm"><Plus size={14} /> 新建文档</button>
                <button onClick={() => fileInputRef.current?.click()} className="flex items-center gap-1.5 px-3 py-1.5 rounded-lg text-token-secondary border border-token-subtle hover-bg-soft text-sm"><Upload size={14} /> 上传文件</button>
              </div>
            )}
          </div>
        ) : (
          items.map((e) => {
            const kind = fileKindOf(e.contentType);
            const Icon = kind.icon;
            const vIds = e.versionIds ?? [];
            return (
              <SelectableRow
                key={e.id}
                id={e.id}
                selection={selection}
                onClick={() => goDetail(e.id)}
                className="pa-row group cursor-pointer flex items-center gap-3 px-3 py-2.5 rounded-lg border border-token-subtle bg-token-nested"
                trailing={
                  <div className="shrink-0 flex items-center gap-1 opacity-0 group-hover:opacity-100 transition-opacity" onClick={(ev) => ev.stopPropagation()}>
                    <RowBtn title="查看详情" onClick={() => goDetail(e.id)}><Eye size={13} /></RowBtn>
                    {isEditableText(e.contentType) && <RowBtn title="编辑" onClick={() => goDetail(e.id, true)}><Pencil size={13} /></RowBtn>}
                    <RowBtn title="关联版本" onClick={() => setLinkTarget(e)}><GitBranch size={13} /></RowBtn>
                    <RowBtn title="移动到文件夹" onClick={() => setMoveTarget(e)}><FolderInput size={13} /></RowBtn>
                    {isUploadedFile(e) && <RowBtn title="重新上传" onClick={() => handleReplace(e.id)}><RefreshCw size={13} /></RowBtn>}
                    <RowBtn title="删除" danger onClick={() => void handleDelete(e)}><Trash2 size={13} /></RowBtn>
                  </div>
                }
              >
                <Icon size={16} className="shrink-0" style={{ color: kind.color }} />
                <div className="min-w-0 flex-1">
                  <div className="flex items-center gap-2 min-w-0">
                    {renamingId === e.id ? (
                      <input
                        autoFocus
                        value={renameValue}
                        onClick={(ev) => ev.stopPropagation()}
                        onChange={(ev) => setRenameValue(ev.target.value)}
                        onKeyDown={(ev) => {
                          if (ev.key === 'Enter') { ev.preventDefault(); void submitRename(e); }
                          if (ev.key === 'Escape') setRenamingId(null);
                        }}
                        onBlur={() => void submitRename(e)}
                        className="no-focus-ring text-sm bg-token-nested border border-cyan-500/40 rounded px-1.5 py-0.5 text-token-primary outline-none min-w-0 flex-1"
                      />
                    ) : (
                      <span
                        onClick={(ev) => { ev.stopPropagation(); setRenamingId(e.id); setRenameValue(e.title); }}
                        className="text-sm text-token-primary truncate cursor-text hover:text-cyan-200"
                        title="点击重命名"
                      >
                        {e.title}
                      </span>
                    )}
                    {e.category && <span className="text-[10px] px-1.5 py-0.5 rounded bg-cyan-500/10 text-[color:var(--accent-fg-blue)] border border-cyan-500/20 shrink-0">{e.category}</span>}
                    {(e.tags ?? []).slice(0, 3).map((t) => (
                      <span key={t} className="text-[10px] px-1.5 py-0.5 rounded bg-token-nested text-token-secondary shrink-0">{t}</span>
                    ))}
                    {vIds.slice(0, 3).map((id) => (
                      <span key={id} className="text-[10px] px-1.5 py-0.5 rounded bg-purple-500/10 text-[color:var(--accent-fg-violet)] border border-purple-500/20 shrink-0 inline-flex items-center gap-0.5">
                        <GitBranch size={9} /> {versionName.get(id) ?? '已删版本'}
                      </span>
                    ))}
                    {vIds.length > 3 && <span className="text-[10px] text-token-muted shrink-0">+{vIds.length - 3}</span>}
                  </div>
                  <div className="text-[11px] text-token-muted mt-0.5 truncate">
                    {kind.label} · {fmtSize(e.fileSize)} · {e.updatedByName || e.createdBy} 更新于 {fmtTime(e.updatedAt)}
                  </div>
                </div>
              </SelectableRow>
            );
          })
        )}
      </div>

      {/* 分页 */}
      {total > PAGE_SIZE && (
        <div className="shrink-0 flex items-center justify-between text-xs text-token-muted">
          <span>共 {total} 篇</span>
          <div className="flex items-center gap-2">
            <button disabled={page <= 1} onClick={() => setPage((p) => p - 1)} className="flex items-center gap-0.5 px-2 py-1 rounded-md border border-token-subtle hover-bg-soft disabled:opacity-30">
              <ChevronLeft size={13} /> 上一页
            </button>
            <span className="text-token-secondary">{page} / {totalPages}</span>
            <button disabled={page >= totalPages} onClick={() => setPage((p) => p + 1)} className="flex items-center gap-0.5 px-2 py-1 rounded-md border border-token-subtle hover-bg-soft disabled:opacity-30">
              下一页 <ChevronRight size={13} />
            </button>
          </div>
        </div>
      )}

      {linkTarget && (
        <VersionLinkDialog
          entry={linkTarget}
          versions={versions}
          onClose={() => setLinkTarget(null)}
          onSave={(ids) => void handleLinkVersions(linkTarget, ids)}
        />
      )}
      {moveTarget && (
        <MoveToFolderDialog
          entry={moveTarget}
          folders={allEntries.filter((x) => x.isFolder)}
          onClose={() => setMoveTarget(null)}
          onMove={async (folderId) => {
            const res = await moveDocumentEntry(moveTarget.id, folderId);
            if (res.success) { toast.success(folderId ? '已移入文件夹' : '已移回根目录'); setMoveTarget(null); onChanged(); await reload(); }
            else toast.error('移动失败', res.error?.message);
          }}
        />
      )}
    </div>
  );
}

/** 移动到文件夹：选根目录或任一文件夹（详情页左侧目录也支持直接拖拽） */
function MoveToFolderDialog({ entry, folders, onClose, onMove }: {
  entry: DocumentEntry;
  folders: DocumentEntry[];
  onClose: () => void;
  onMove: (folderId: string | null) => void | Promise<void>;
}) {
  const current = entry.parentId ?? null;
  const optionCls = (on: boolean) =>
    `w-full text-left flex items-center gap-2.5 px-3 py-2 rounded-lg border text-sm ${on ? 'bg-cyan-500/15 text-cyan-200 border-cyan-500/30' : 'text-token-secondary border-token-subtle bg-token-nested hover-bg-soft'}`;
  return createPortal(
    <div className="fixed inset-0 z-[10000] flex items-center justify-center bg-[var(--modal-overlay)]" onClick={onClose}>
      <div className="surface-tone-dark rounded-3xl border border-token-subtle bg-[#16181d] flex flex-col" style={{ width: 400, maxWidth: '92vw', maxHeight: '70vh' }} onClick={(e) => e.stopPropagation()}>
        <div className="flex items-center justify-between px-4 py-3 border-b border-token-subtle shrink-0">
          <h2 className="text-sm font-semibold text-token-primary flex items-center gap-2"><FolderInput size={14} className="text-cyan-400" /> 移动到文件夹</h2>
          <button onClick={onClose} className="text-token-muted hover-text-primary"><X size={16} /></button>
        </div>
        <div className="px-4 pt-2 text-xs text-token-muted shrink-0 truncate">「{entry.title}」</div>
        <div className="flex-1 overflow-y-auto p-3 flex flex-col gap-1.5" style={{ minHeight: 0, overscrollBehavior: 'contain' }}>
          <button onClick={() => void onMove(null)} className={optionCls(current === null)}>
            <FolderOpen size={14} className="text-token-muted" /> 根目录（不归入文件夹）
          </button>
          {folders.length === 0 && <div className="text-[11px] text-token-muted px-1 py-2">还没有文件夹，去「文件夹管理」tab 创建。</div>}
          {folders.map((f) => (
            <button key={f.id} onClick={() => void onMove(f.id)} className={optionCls(current === f.id)}>
              <FolderOpen size={14} className="text-amber-300/80" /> {f.title}
            </button>
          ))}
        </div>
      </div>
    </div>,
    document.body,
  );
}

function RowBtn({ title, danger, onClick, children }: { title: string; danger?: boolean; onClick: () => void; children: React.ReactNode }) {
  return (
    <button
      title={title}
      onClick={onClick}
      className={`p-1.5 rounded-md ${danger ? 'text-red-300/60 hover:text-red-300 hover:bg-red-500/10' : 'text-token-muted hover-text-primary hover-bg-soft'}`}
    >
      {children}
    </button>
  );
}
