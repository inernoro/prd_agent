import { useMemo, useState } from 'react';
import {
  CheckCircle2,
  Download,
  FileArchive,
  FileSpreadsheet,
  FileText,
  Film,
  HardDrive,
  Share2,
  Upload,
  X,
} from 'lucide-react';
import { Badge } from '@/components/design/Badge';
import { Button } from '@/components/design/Button';
import { EmptyState, SearchField } from '@/components/design/ListPage';
import { PageHeader } from '@/components/design/PageHeader';
import { ShareLinkPanel, type ShareSecurityPatch } from '@/pages/document-store/ShareLinkPanel';
import { describeShareScope, type ShareScope } from '@/pages/document-store/shareScope';
import type { DocumentStoreShareLink } from '@/services/contracts/documentStore';
import {
  DEMO_ENTRIES,
  DEMO_STORAGE_QUOTA,
  INITIAL_CHUNK_UPLOAD,
  INITIAL_SHARE_LINK,
  INSTANT_UPLOAD_ENTRY,
  type DemoAssetEntry,
} from '../fixtures';

function AssetIcon({ entry }: { entry: DemoAssetEntry }) {
  if (entry.mimeType.startsWith('video/')) return <Film size={15} />;
  if (entry.title.endsWith('.parquet')) return <FileSpreadsheet size={15} />;
  if (entry.title.endsWith('.7z')) return <FileArchive size={15} />;
  return <FileText size={15} />;
}

/**
 * 知识库工作区（/document-store）与居中分享设置弹窗（ShareLinkPanel）
 * 纯粹呈现目标产品界面：保留既有双栏知识库骨架、个人存储配额、8 MB 分片流式上传进度、多类型正文阅读与居中分享弹窗。
 */
export function KbUploadPage({ defaultShareOpen = false }: { defaultShareOpen?: boolean }) {
  const [category, setCategory] = useState<'all' | 'docs' | 'media'>('all');
  const [keyword, setKeyword] = useState('');
  const [entries, setEntries] = useState<DemoAssetEntry[]>(DEMO_ENTRIES);
  const [activeId, setActiveId] = useState<string>(DEMO_ENTRIES[0].id);
  const [uploadDone, setUploadDone] = useState(false);
  const [shareOpen, setShareOpen] = useState(defaultShareOpen);
  const [scope, setScope] = useState<ShareScope>('entry');
  const [shareLink, setShareLink] = useState<DocumentStoreShareLink>(INITIAL_SHARE_LINK);
  const [shareNotice, setShareNotice] = useState<string | null>(null);
  const [downloadNotice, setDownloadNotice] = useState<string | null>(null);

  const filteredEntries = useMemo(() => {
    const q = keyword.trim().toLowerCase();
    return entries.filter((item) => {
      if (category !== 'all' && item.category !== category) return false;
      if (!q) return true;
      return item.title.toLowerCase().includes(q) || item.lineage.toLowerCase().includes(q);
    });
  }, [entries, category, keyword]);

  const current = entries.find((item) => item.id === activeId) ?? entries[0];

  const handleUploadFile = () => {
    setUploadDone(true);
    setEntries((prev) =>
      prev.some((item) => item.id === INSTANT_UPLOAD_ENTRY.id) ? prev : [INSTANT_UPLOAD_ENTRY, ...prev],
    );
    setActiveId(INSTANT_UPLOAD_ENTRY.id);
    setDownloadNotice(null);
  };

  const handleUpdateSecurity = (patch: ShareSecurityPatch) => {
    setShareLink((prev) => ({
      ...prev,
      accessLevel: patch.accessLevel ?? prev.accessLevel,
      allowDownload: patch.allowDownload ?? prev.allowDownload,
      hasAccessCode: patch.clearAccessCode
        ? false
        : patch.accessCode
          ? true
          : prev.hasAccessCode,
    }));
    if (patch.clearAccessCode) {
      setShareNotice('已清除提取码保护');
    } else if (patch.accessCode) {
      setShareNotice('提取码已保存');
    } else if (patch.allowDownload !== undefined && patch.allowDownload !== shareLink.allowDownload) {
      setShareNotice(patch.allowDownload ? '已允许访客下载原件' : '已切换为仅在线阅读');
    } else if (patch.accessLevel) {
      setShareNotice('访问门槛已更新');
    }
  };

  const pageId = defaultShareOpen ? 'kb-share-modal' : 'kb-upload';

  return (
    <div data-page={pageId} className="relative flex h-full min-h-0 flex-col gap-4">
      <div
        aria-hidden={shareOpen || undefined}
        className="flex h-full min-h-0 flex-col gap-4"
      >
        <PageHeader
          title={DEMO_STORAGE_QUOTA.storeName}
          tabs={[
            { key: 'all', label: '全部资产' },
            { key: 'docs', label: '文档与数据' },
            { key: 'media', label: '音视频与设计' },
          ]}
          activeTab={category}
          onTabChange={(key) => setCategory(key as 'all' | 'docs' | 'media')}
          actions={
            <>
              <Button
                size="sm"
                variant="secondary"
                data-testid="kb-open-share"
                onClick={() => setShareOpen(true)}
              >
                <Share2 size={14} />
                分享
              </Button>
              <Button
                size="sm"
                variant="primary"
                data-testid="btn-upload-file"
                onClick={handleUploadFile}
              >
                <Upload size={14} />
                上传文件
              </Button>
            </>
          }
        />

        <div className="-m-1 grid min-h-0 flex-1 grid-cols-1 auto-rows-max content-start gap-6 overflow-y-auto p-1 scroll-p-2 lg:auto-rows-auto lg:grid-cols-[296px_minmax(0,1fr)] lg:content-stretch lg:overflow-hidden">
          <aside aria-label="目录与上传状态" className="-m-1 flex min-h-0 min-w-0 flex-col gap-3 p-1 scroll-p-2 lg:overflow-y-auto">
            <SearchField value={keyword} onChange={setKeyword} placeholder="按名称或路径筛选" />

            <div className="rounded-xl bg-token-nested px-3.5 py-3">
              <div className="flex items-center justify-between gap-2 text-[12px]">
                <span className="flex items-center gap-1.5 font-semibold text-token-primary">
                  <HardDrive size={13} />
                  个人存储配额
                </span>
                <span className="tabular-nums text-token-secondary">
                  {DEMO_STORAGE_QUOTA.usedLabel} / {DEMO_STORAGE_QUOTA.totalLabel}
                </span>
              </div>
              <div className="mt-2 h-1.5 w-full overflow-hidden rounded-full" style={{ background: 'var(--bg-tertiary)' }}>
                <div
                  className="h-full rounded-full"
                  style={{ width: `${DEMO_STORAGE_QUOTA.usedPercent}%`, background: 'var(--accent-primary)' }}
                />
              </div>
              <div className="mt-2 flex items-center justify-between text-[11px] text-token-muted">
                <span>{DEMO_STORAGE_QUOTA.maxFileLabel}</span>
                <span>
                  在途会话 {uploadDone ? 0 : DEMO_STORAGE_QUOTA.activeSessions} / {DEMO_STORAGE_QUOTA.maxSessions}
                </span>
              </div>
            </div>

            <div
              data-testid="chunk-upload-card"
              className="rounded-xl px-3.5 py-3"
              style={{ background: 'var(--bg-card)' }}
            >
              <div className="flex items-center justify-between gap-2 text-[12px]">
                <span className="flex items-center gap-1.5 font-semibold text-token-primary">
                  {uploadDone ? (
                    <CheckCircle2 size={14} style={{ color: 'var(--semantic-success-text)' }} />
                  ) : (
                    <Upload size={14} className="text-token-muted" />
                  )}
                  <span data-testid="upload-progress-label">
                    {uploadDone ? '已完成 · 同户 SHA-256 秒传，0 秒入库' : '分片流式上传中'}
                  </span>
                </span>
                <span className="tabular-nums text-token-muted">
                  {uploadDone ? '100%' : `${INITIAL_CHUNK_UPLOAD.percent}%`}
                </span>
              </div>
              <p className="mt-1 truncate text-[12px] text-token-secondary">
                {uploadDone ? INSTANT_UPLOAD_ENTRY.title : INITIAL_CHUNK_UPLOAD.fileName}
              </p>
              <div className="mt-2 h-1.5 w-full overflow-hidden rounded-full" style={{ background: 'var(--bg-tertiary)' }}>
                <div
                  className="h-full rounded-full"
                  style={{
                    width: uploadDone ? '100%' : `${INITIAL_CHUNK_UPLOAD.percent}%`,
                    background: 'var(--accent-primary)',
                  }}
                />
              </div>
              <p className="mt-1.5 text-[11px] leading-4 text-token-muted">
                {uploadDone
                  ? '12.4 MB · 命中本人历史对象键，已自动完成正文提取与索引'
                  : `${INITIAL_CHUNK_UPLOAD.uploadedParts} / ${INITIAL_CHUNK_UPLOAD.totalParts} 分片 · ${INITIAL_CHUNK_UPLOAD.note}`}
              </p>
            </div>

            <nav aria-label="资产目录" className="side-nav min-h-0">
              <div className="side-nav-heading">
                <span>目录与多类型资产</span>
                <span className="tabular-nums">{filteredEntries.length}</span>
              </div>
              {filteredEntries.map((item) => (
                <button
                  key={item.id}
                  type="button"
                  className="side-nav-item"
                  data-active={item.id === current.id || undefined}
                  onClick={() => {
                    setActiveId(item.id);
                    setDownloadNotice(null);
                  }}
                >
                  <AssetIcon entry={item} />
                  <span className="truncate">{item.title}</span>
                  <span className="side-nav-count shrink-0 whitespace-nowrap">{item.sizeLabel}</span>
                </button>
              ))}
              {filteredEntries.length === 0 && (
                <EmptyState
                  title="没有匹配的资产"
                  description="清空关键词或切换全部分类查看。"
                  action={
                    <Button size="sm" onClick={() => { setKeyword(''); setCategory('all'); }}>
                      查看全部
                    </Button>
                  }
                />
              )}
            </nav>
          </aside>

          <article
            aria-label="资产正文详情"
            className="-m-1 min-h-0 min-w-0 p-1 scroll-p-2 lg:overflow-y-auto"
            style={{ overscrollBehavior: 'contain' }}
          >
            <div className="max-w-[760px] pb-10">
              <div className="flex flex-wrap items-start justify-between gap-3">
                <div className="min-w-0 flex-1">
                  <h2 className="text-[22px] font-semibold leading-8 text-token-primary">
                    {current.title}
                  </h2>
                  <p className="mt-1 text-[12px] text-token-muted">
                    {current.sizeLabel} · {current.mimeType} · 血缘 {current.lineage} · {current.updatedAt}
                  </p>
                </div>
                <div className="flex shrink-0 items-center gap-2">
                  <Badge variant={current.statusTone}>{current.statusLabel}</Badge>
                  <Button
                    size="sm"
                    variant="secondary"
                    onClick={() => setDownloadNotice(`已发起流式下载：${current.title}（附带 nosniff 与附件沙箱头）`)}
                  >
                    <Download size={14} />
                    流式下载原件
                  </Button>
                </div>
              </div>

              {downloadNotice && (
                <p className="mt-3 rounded-xl bg-token-nested px-4 py-2.5 text-[12px] text-token-secondary">
                  {downloadNotice}
                </p>
              )}

              <div className="mt-5 rounded-xl bg-token-nested px-5 py-4">
                <p className="text-[12px] text-token-muted">文档摘要</p>
                <p className="mt-1 text-[14px] font-medium leading-7 text-token-primary">{current.summary}</p>
              </div>

              {current.sections.map((section) => (
                <section key={section.heading} className="mt-7">
                  <h3 className="text-[15px] font-semibold text-token-primary">{section.heading}</h3>
                  <p className="mt-2 text-[14px] leading-7 text-token-secondary">{section.body}</p>
                </section>
              ))}
            </div>
          </article>
        </div>
      </div>

      {shareOpen && (
        <div
          className="fixed inset-0 z-40 flex items-center justify-center p-4"
          style={{ background: 'var(--dialog-overlay)', backdropFilter: 'blur(4px)' }}
        >
          <div
            role="dialog"
            aria-modal="true"
            aria-label="分享设置"
            data-testid="share-modal-dialog"
            className="flex max-h-[90vh] w-full max-w-[460px] flex-col rounded-[24px] p-5"
            style={{ background: 'var(--panel-solid)', backdropFilter: 'blur(20px)', boxShadow: 'var(--shadow-lg)' }}
          >
            <div className="mb-3 flex items-center justify-between gap-3">
              <h2 className="truncate text-[16px] font-semibold text-token-primary">
                分享「{current.title.replace(/\.[^.]+$/, '')}」
              </h2>
              <button
                type="button"
                aria-label="关闭分享弹窗"
                data-testid="share-modal-close"
                onClick={() => setShareOpen(false)}
                className="map-btn map-btn-ghost flex h-9 w-9 shrink-0 cursor-pointer items-center justify-center rounded-lg text-token-secondary"
              >
                <X size={16} />
              </button>
            </div>

            <div className="-m-1.5 min-h-0 flex-1 overflow-y-auto p-1.5 scroll-p-2" style={{ overscrollBehavior: 'contain' }}>
              <p className="mb-3 text-[13px] leading-5 text-token-secondary">
                {describeShareScope(scope, DEMO_STORAGE_QUOTA.storeName, current.title.replace(/\.[^.]+$/, ''))}
              </p>

              <ShareLinkPanel
                link={shareLink}
                activeScope={scope}
                storeName={DEMO_STORAGE_QUOTA.storeName}
                entryTitle={current.title.replace(/\.[^.]+$/, '')}
                canPickEntry
                shortLinkBusy={false}
                onCopy={() => setShareNotice('已复制对外分享长链')}
                onSelectScope={(next) => {
                  setScope(next);
                  setShareNotice(next === 'entry' ? '已切换为单篇分享' : '已切换为整个知识库分享');
                }}
                onShortLink={() => {
                  setShareLink((prev) => ({ ...prev, shortSeq: 128 }));
                  setShareNotice('已生成临时数字短链 /s/128');
                }}
                onRevoke={() => setShareNotice('该链接已撤销，外部访问立即失效')}
                onUpdateSecurity={handleUpdateSecurity}
              />

              {shareNotice && (
                <p
                  data-testid="share-modal-notice"
                  className="mt-3 rounded-lg bg-token-nested px-3 py-2 text-[12px] text-token-secondary"
                >
                  {shareNotice}
                </p>
              )}
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
