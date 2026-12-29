import { useState } from 'react';
import { ChevronLeft, ChevronRight, ExternalLink, FolderPlus, Grid2X2, List, ShieldAlert, ShieldCheck, Star, Tags } from 'lucide-react';
import { Button } from '@/components/design/Button';
import { MapSpinner } from '@/components/ui/VideoLoader';
import { SitePreview } from '@/components/SitePreview';
import { useHostedSiteWindow } from './useHostedSiteWindow';
import { CodeFilmTitleCover, useCodeFilmPoster } from './AssetCardMedia';
import { saveRelatedDocuments, type RelatedDocument, type RelatedDocuments, type RelatedDocumentSource } from '@/services/real/relatedDocuments';

function RelatedFilmCover({ item }: { item: RelatedDocument }) {
  const url = item.preview?.coverImageUrl ?? undefined;
  const { showTitle, onPosterError } = useCodeFilmPoster(true, url);
  return showTitle ? <CodeFilmTitleCover title={item.title} compact />
    : <img src={url} alt="" className="related-live-preview object-contain" onError={onPosterError} />;
}

function useRelatedNavigation(onNavigate: ((item: RelatedDocument) => void) | undefined, onClose: () => void) {
  const siteWindow = useHostedSiteWindow();
  const navigate = (event: React.MouseEvent, item: RelatedDocument, isLink: boolean) => {
    const modified = event.metaKey || event.ctrlKey || event.shiftKey || event.altKey;
    if (isLink && modified) return;
    if (onNavigate && (!modified || item.preview?.relatedFromSiteId)) { event.preventDefault(); onNavigate(item); }
    else if (!isLink) void siteWindow.open(item.id);
    onClose();
  };
  return { navigate, siteWindow };
}

// 只向尚未确认的作者显示。沿用已有成员和版本，不把评论引用写成手动关联。
function ReaderPreviewConsent({ siteId, data, onReload }: { siteId: string; data: RelatedDocuments; onReload: () => void }) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const siteIds = data.items.filter(item => item.isManual !== false).map(item => item.id);
  if (!data.canManage || !data.readerPreviewPending || !data.version || siteIds.length < 2 || !siteIds.includes(siteId)) return null;
  const enable = async () => {
    if (busy) return;
    setBusy(true);
    try {
      const result = await saveRelatedDocuments(siteId, { siteIds, mainSiteId: data.mainSiteId || siteId, version: data.version, allowReaderPreview: true });
      if (!result.success) { setError(result.error?.message || '未能开启预览'); return; }
      if (result.data.readerPreviewPending !== false) { setError('未能确认预览权限'); return; }
      window.dispatchEvent(new Event('hosted-relations-changed'));
      onReload();
    } catch { setError('网络中断，请重新核对关联。'); }
    finally { setBusy(false); }
  };
  return <div className="flex shrink-0 flex-col items-start gap-1 px-3 py-2 text-xs leading-5">
    {error ? <><span role="alert">{error}</span><Button size="sm" onClick={() => { setError(''); onReload(); }}>重新加载</Button></> : <>
      <span>开启后，任一网页的读者可预览这 {siteIds.length} 项，已发出的分享也生效。受保护资料除外。</span>
      <Button size="sm" disabled={busy} onClick={() => void enable()}>{busy ? '正在开启…' : '允许读者预览'}</Button>
    </>}
  </div>;
}

export function RelatedReaderList({ siteId, items, data, error, maxHeight, onReload, onManage, onPermissions, onNavigate, onClose }: {
  siteId: string; items: RelatedDocument[]; data: RelatedDocuments | null; error: string; maxHeight: number;
  onReload: () => void; onManage: () => void; onPermissions: () => void;
  onNavigate?: (item: RelatedDocument) => void; onClose: () => void;
}) {
  const { navigate } = useRelatedNavigation(onNavigate, onClose);
  return <section className="related-reader-list" style={{ maxHeight }}>
    <div className="related-reader-heading"><span>关联 · {items.length}</span>
      {data?.canManage && <div className="related-reader-actions">
        {data.version > 0 && <button type="button" title="权限与分享" aria-label="权限与分享" onClick={onPermissions}>{data.hasPermissionDifferences ? <ShieldAlert size={14} /> : <ShieldCheck size={14} />}</button>}
        <button type="button" title="管理关联" aria-label="管理关联" onClick={onManage}><FolderPlus size={14} /></button>
      </div>}
    </div>
    {error ? <div className="related-reader-error" role="alert">{error}<Button size="sm" onClick={onReload}>重新加载</Button></div> : <ul>
      {/* 视频排在最前，并标明是视频 */}
      {[...items].sort((a, b) => Number(!!b.isVideo) - Number(!!a.isVideo)).map(item => {
        const Link = item.href?.startsWith('/s/') ? 'a' : 'button';
        const date = item.updatedAt && new Date(item.updatedAt);
        const detail = [item.mentions?.[0]?.authorName, date && Number.isFinite(date.getTime()) ? date.toLocaleDateString('zh-CN', { month: 'long', day: 'numeric' }) : undefined].filter(Boolean).join(' · ');
        return <li key={item.id}><Link className="related-reader-link" href={Link === 'a' ? item.href : undefined}
          type={Link === 'button' ? 'button' : undefined} onClick={event => navigate(event, item, Link === 'a')}>
          <span>{item.isVideo && <b className="related-reader-kind">视频</b>}{item.title}</span>{(detail || item.description) && <small>{detail || item.description}</small>}
        </Link></li>;
      })}
    </ul>}
    {!error && data?.canManage && data.readerPreviewPending
      ? <ReaderPreviewConsent key={siteId} siteId={siteId} data={data} onReload={onReload} />
      : !error && <footer>{data?.canManage && data.version > 0 && data.readerPreviewPending === false ? '已允许读者预览，受保护资料除外' : '当前文档不计入关联'}</footer>}
  </section>;
}

export function RelatedDocumentContent({ siteId, data, error = '', loading, source, compact = true, maxHeight, includeCurrent = false, onReload, onManage, onPermissions, onTagEdit, onNavigate, onClose, heading = '关联文档' }: {
  siteId: string; data: RelatedDocuments | null; error?: string; loading: boolean; source?: RelatedDocumentSource; compact?: boolean; maxHeight?: number; includeCurrent?: boolean;
  onReload: () => void; onManage: () => void; onPermissions: () => void; onTagEdit: (item: RelatedDocument) => void;
  onNavigate?: (item: RelatedDocument) => void; onClose: () => void; heading?: string;
}) {
  const [page, setPage] = useState(0);
  const { navigate, siteWindow } = useRelatedNavigation(onNavigate, onClose);
  const [referenceScope, setReferenceScope] = useState<'all' | 'members' | 'references'>('all');
  const [view, setView] = useState<'cards' | 'list'>(() => {
    try { return localStorage.getItem('hosted-related-view') === 'list' ? 'list' : 'cards'; } catch { return 'cards'; }
  });
  const changeView = (next: 'cards' | 'list') => {
    setView(next); try { localStorage.setItem('hosted-related-view', next); } catch { /* 私密浏览仍可切换。 */ }
  };
  const token = source?.token;
  const password = source?.password;
  const close = onClose;
  const openManager = onManage;
  const openPermissions = onPermissions;
  const setTagTarget = onTagEdit;
  const refresh = onReload;
  const displayed = data?.items.filter(item => (includeCurrent || item.id !== siteId)).filter(item => referenceScope === 'all' || (referenceScope === 'members' ? item.isManual !== false : item.isManual === false)) ?? [];
  const pages = Math.max(1, Math.ceil(displayed.length / 9));
  const currentPage = Math.min(page, pages - 1);
  return <section className="related-document-content" aria-label={heading} style={{ minHeight: 0, maxHeight: maxHeight ?? 'calc(100dvh - 44px)' }}>
    <div className="related-panel-heading"><div><strong>{heading}</strong></div>
      <div className="related-heading-actions"><div className="related-view-switch" aria-label="关联文档展示方式">
        <button type="button" aria-label="卡片视图" aria-pressed={view === 'cards'} onClick={() => changeView('cards')}><Grid2X2 size={14} /></button>
        <button type="button" aria-label="列表视图" aria-pressed={view === 'list'} onClick={() => changeView('list')}><List size={15} /></button>
      </div>{compact && data?.canManage && data.version > 0 && <button type="button" className="related-text-button" aria-label={data.hasPermissionDifferences ? '权限不一致' : '权限与分享'} title={data.hasPermissionDifferences ? '权限不一致' : '权限与分享'} onClick={openPermissions}>{data.hasPermissionDifferences ? <ShieldAlert size={14} /> : <ShieldCheck size={14} />}</button>}{data?.canManage && <button className="related-text-button" type="button" onClick={openManager}><FolderPlus size={14} />管理关联</button>}</div>
    </div>
    {!loading && !error && data?.canManage && data.readerPreviewPending && <ReaderPreviewConsent key={siteId} siteId={siteId} data={data} onReload={onReload} />}
        {data?.items.some(item => item.isManual === false) && <div className="related-tag-filters" aria-label="按关联来源筛选">
          <button type="button" aria-pressed={referenceScope === 'all'} onClick={() => { setReferenceScope('all'); setPage(0); }}>全部</button>
          <button type="button" aria-pressed={referenceScope === 'members'} onClick={() => { setReferenceScope('members'); setPage(0); }}>{data.contextLabel || '手动关联'}</button>
          <button type="button" aria-pressed={referenceScope === 'references'} onClick={() => { setReferenceScope('references'); setPage(0); }}>评论引用</button>
        </div>}
        <div className="related-documents-scroll" style={{ minHeight: 0, overflowY: 'auto', maxHeight: 'calc(100dvh - 220px)', overscrollBehavior: 'contain' }}>
          {error ? <div className="related-empty" role="alert">{error}<Button size="sm" onClick={() => { refresh(); }}>重新加载</Button></div>
            : loading ? <div className="related-empty"><MapSpinner size={20} />正在加载关联文档…</div>
              : <div className={`related-document-grid ${view === 'list' ? 'is-list' : ''}`}>
                {displayed.slice(currentPage * 9, currentPage * 9 + 9).map((item, index) => { const Card = item.href?.startsWith('/s/') ? 'a' : 'button'; return <div key={item.id} className={`related-item${item.canEditTags ? ' can-edit-tags' : ''}`}>
                  <Card href={Card === 'a' ? item.href : undefined} type={Card === 'button' ? 'button' : undefined} className={`related-document-card ${item.id === siteId ? 'is-current' : ''}`} aria-current={item.id === siteId ? 'page' : undefined}
                    onClick={event => {
                      if (item.id === siteId) { event.preventDefault(); close(); return; }
                      navigate(event, item, Card === 'a');
                    }}>
                    <div className="related-card-preview">
                      {item.preview?.isCodeVideo ? <RelatedFilmCover item={item} />
                        : item.preview ? <SitePreview url={item.preview.siteUrl} site={{ ...item.preview,
                        shareAccess: item.preview.useShareAccess && token ? { token, password } : undefined }} className="related-live-preview" />
                        : <span className="related-no-preview">暂无预览</span>}
                      <span className="related-preview-index">{String(currentPage * 9 + index + 1).padStart(2, '0')}</span>
                      {item.isMain && <span className="related-main-badge"><Star size={10} />主文档</span>}
                    </div>
                    <div className="related-card-content"><strong title={item.title}>{item.isVideo && <b className="related-reader-kind">视频</b>}{item.title}</strong>{item.description && <p>{item.description}</p>}
                      {!!item.mentions?.length && <div className="related-tag-list">
                        {item.mentions?.slice(0, 2).map(mention => <span key={mention.commentId} className="related-mention-tag" title={`${mention.sourceTitle} · ${mention.label}`}>{mention.label}</span>)}
                      </div>}
                      {item.id === siteId && <span className="related-card-status"><span className="related-current-dot" />当前文档</span>}
                    </div>
                  </Card>
                  {item.href?.startsWith('/s/') ? <a className="related-open-new-tab" href={item.href} target="_blank" rel="noopener noreferrer" data-no-drag
                    aria-label={`在新标签页打开：${item.title}`} title="在新标签页打开" onClick={event => event.stopPropagation()}><ExternalLink size={12} /></a>
                    : !item.preview?.relatedFromSiteId && <button type="button" className="related-open-new-tab" data-no-drag disabled={siteWindow.opening}
                      aria-label={`在新标签页打开：${item.title}`} title="在新标签页打开" onClick={event => { event.stopPropagation(); void siteWindow.open(item.id); }}>
                      {siteWindow.opening ? <MapSpinner size={12} /> : <ExternalLink size={12} />}</button>}
                  {item.canEditTags && <button type="button" className="related-tag-edit" aria-label={`编辑标签：${item.title}`} title="编辑文档标签"
                    onClick={() => { close(); setTagTarget(item); }}><Tags size={13} /></button>}
                </div>; })}
                {!displayed.length && <p className="related-small-note">{referenceScope === 'all' ? '暂无关联文档。' : '没有符合条件的关联文档。'}</p>}
              </div>}

        </div>
        {pages > 1 && <div className="related-panel-footer"><div className="related-pagination"><button aria-label="上一页" disabled={currentPage === 0} onClick={() => setPage(currentPage - 1)}><ChevronLeft size={15} /></button>
          <span>{currentPage + 1} / {pages}</span><button aria-label="下一页" disabled={currentPage + 1 === pages} onClick={() => setPage(currentPage + 1)}><ChevronRight size={15} /></button></div></div>}
  </section>;
}
