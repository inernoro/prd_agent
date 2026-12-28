import { useState } from 'react';
import {
  Calendar,
  Check,
  Copy,
  Download,
  Eye,
  FileText,
  KeyRound,
  Library,
  Link as LinkIcon,
  Lock,
  QrCode,
  Trash2,
  ChevronRight,
} from 'lucide-react';
import { QRCodeSVG } from 'qrcode.react';
import type { DocumentStoreShareLink, ShareAccessLevel } from '@/services/contracts/documentStore';
import { shareLinkUrl, shareShortUrl, type ShareScope } from './shareScope';

export interface ShareSecurityPatch {
  accessLevel?: ShareAccessLevel;
  allowDownload?: boolean;
  accessCode?: string;
  clearAccessCode?: boolean;
}

const ACCESS_LEVEL_LABELS: Record<ShareAccessLevel, string> = {
  public: '持链接可看',
  authenticated: '仅登录用户',
  team: '仅共享团队',
};

const ROW_BTN_CLASS =
  'hover-bg-soft flex h-11 w-full cursor-pointer items-center gap-2 px-3.5 text-left transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-[var(--border-focus)]';

/**
 * 分享面板（已有链接时的形态）—— 清单式版式：
 * 状态一句话在最上 -> 链接框高亮（复制 + 二维码）-> 设置行只显示当前值、点开才展开 -> 底部红字撤销。
 * 本次仅在原 5 行设置清单内插入「访问门槛」「提取码」「原件下载」3 行安全控制项。
 */
export function ShareLinkPanel({
  link, activeScope, storeName, entryTitle, canPickEntry, shortLinkBusy,
  securityBusy = false,
  onCopy, onSelectScope, onShortLink, onRevoke, onUpdateSecurity,
}: {
  link: DocumentStoreShareLink;
  activeScope: ShareScope;
  storeName: string;
  entryTitle?: string;
  canPickEntry: boolean;
  shortLinkBusy: boolean;
  securityBusy?: boolean;
  onCopy: (url: string) => void;
  onSelectScope: (scope: ShareScope) => void;
  onShortLink: () => void;
  onRevoke: () => void;
  onUpdateSecurity?: (patch: ShareSecurityPatch) => void;
}) {
  const [scopeOpen, setScopeOpen] = useState(false);
  const [levelOpen, setLevelOpen] = useState(false);
  const [codeOpen, setCodeOpen] = useState(false);
  const [draftCode, setDraftCode] = useState('');
  const [showQr, setShowQr] = useState(false);

  const rawOrigin = typeof window === 'undefined' ? '' : window.location.origin;
  const origin = /^https?:\/\//i.test(rawOrigin) ? rawOrigin : 'https://map.example.com';
  const mainUrl = shareLinkUrl(origin, link);
  const shortUrl = shareShortUrl(origin, link);
  const currentLevel: ShareAccessLevel = link.accessLevel ?? 'public';
  const allowDownload = link.allowDownload ?? true;
  const hasCode = Boolean(link.hasAccessCode);

  return (
    <>
      {/* 主链高亮：对外发的就是这条不可枚举的长链 */}
      <div
        className="rounded-xl p-3"
        style={{ background: 'var(--selection-bg)', border: '1px solid var(--selection-border)' }}
      >
        <div className="flex flex-wrap items-center gap-2">
          <input
            value={mainUrl}
            readOnly
            aria-label="对外分享链接"
            onFocus={(e) => e.currentTarget.select()}
            className="prd-field h-11 min-w-[168px] flex-1 rounded-lg px-3 font-mono text-[12px] outline-none md:h-9"
          />
          <button
            type="button"
            data-testid="share-copy-btn"
            onClick={() => onCopy(mainUrl)}
            className="map-btn map-btn-secondary flex h-11 flex-shrink-0 cursor-pointer items-center gap-1.5 rounded-lg px-3.5 text-[12px] font-semibold md:h-9"
          >
            <Copy size={12} /> 复制链接
          </button>
          <button
            type="button"
            onClick={() => setShowQr((v) => !v)}
            title="二维码 — 手机扫一扫直接打开"
            aria-label="显示分享二维码"
            className={`map-btn flex h-11 w-11 flex-shrink-0 cursor-pointer items-center justify-center rounded-lg md:h-9 md:w-9 ${showQr ? 'map-btn-primary' : 'map-btn-secondary'}`}
          >
            <QrCode size={14} />
          </button>
        </div>
        {showQr && (
          <div className="mt-3 flex justify-center rounded-lg p-3" style={{ background: 'var(--bg-paper)' }}>
            <QRCodeSVG value={mainUrl} size={148} level="M" />
          </div>
        )}
      </div>

      {/* 设置行：平时只显示当前值，点开才展开选项 */}
      <div
        className="mt-3 rounded-xl"
        style={{ border: '1px solid var(--border-subtle)', background: 'var(--bg-card)' }}
      >
        <button
          type="button"
          data-testid="share-row-scope"
          onClick={() => setScopeOpen((v) => !v)}
          className={`${ROW_BTN_CLASS} rounded-t-xl`}
        >
          {activeScope === 'entry' ? <FileText size={13} className="text-token-muted" /> : <Library size={13} className="text-token-muted" />}
          <span className="text-[12px] font-semibold text-token-primary">分享范围</span>
          <span className="ml-auto truncate text-[12px] text-token-muted">
            {activeScope === 'entry' ? '只分享当前这篇' : '整个知识库'}
          </span>
          <ChevronRight size={13} className={`flex-shrink-0 text-token-muted transition-transform ${scopeOpen ? 'rotate-90' : ''}`} />
        </button>
        {scopeOpen && (
          <div className="px-3.5 pb-3" style={{ borderBottom: '1px solid var(--border-subtle)' }}>
            <button
              type="button"
              disabled={!canPickEntry}
              onClick={() => { onSelectScope('entry'); setScopeOpen(false); }}
              title={canPickEntry ? `只分享《${entryTitle ?? ''}》` : '先打开一篇文档，才能单独分享它'}
              className={`flex h-11 w-full items-center gap-2 rounded-lg px-2.5 text-[12px] md:h-9 ${!canPickEntry ? 'cursor-not-allowed opacity-45 text-token-muted' : 'hover-bg-soft cursor-pointer text-token-primary'}`}
            >
              <FileText size={12} />
              <span className="truncate">{canPickEntry ? `只分享当前这篇 · ${entryTitle}` : '只分享一篇（当前没打开文档）'}</span>
              {activeScope === 'entry' && <Check size={12} className="ml-auto text-token-accent" />}
            </button>
            <button
              type="button"
              onClick={() => { onSelectScope('store'); setScopeOpen(false); }}
              className="hover-bg-soft flex h-11 w-full cursor-pointer items-center gap-2 rounded-lg px-2.5 text-[12px] text-token-primary md:h-9"
            >
              <Library size={12} />
              <span className="truncate">整个知识库 · {storeName}</span>
              {activeScope === 'store' && <Check size={12} className="ml-auto text-token-accent" />}
            </button>
          </div>
        )}

        {/* 新增行 1：访问门槛 */}
        <button
          type="button"
          data-testid="share-row-level"
          disabled={!onUpdateSecurity || securityBusy}
          onClick={() => onUpdateSecurity && setLevelOpen((v) => !v)}
          className={`${ROW_BTN_CLASS} disabled:cursor-default`}
          style={{ borderTop: '1px solid var(--border-subtle)' }}
        >
          <Lock size={13} className="text-token-muted" />
          <span className="text-[12px] font-semibold text-token-primary">访问门槛</span>
          <span data-testid="share-level-value" className="ml-auto text-[12px] text-token-muted">
            {ACCESS_LEVEL_LABELS[currentLevel]}
          </span>
          {onUpdateSecurity && (
            <ChevronRight size={13} className={`flex-shrink-0 text-token-muted transition-transform ${levelOpen ? 'rotate-90' : ''}`} />
          )}
        </button>
        {levelOpen && onUpdateSecurity && (
          <div className="px-3.5 pb-3" style={{ borderTop: '1px solid var(--border-subtle)' }}>
            {(['public', 'authenticated', 'team'] as ShareAccessLevel[]).map((lvl) => (
              <button
                key={lvl}
                type="button"
                data-testid={`share-level-option-${lvl}`}
                disabled={securityBusy}
                onClick={() => {
                  onUpdateSecurity({ accessLevel: lvl, allowDownload });
                  setLevelOpen(false);
                }}
                className="hover-bg-soft flex h-11 w-full cursor-pointer items-center gap-2 rounded-lg px-2.5 text-[12px] text-token-primary focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-[var(--border-focus)] md:h-9"
              >
                <span>{ACCESS_LEVEL_LABELS[lvl]}</span>
                {currentLevel === lvl && <Check size={12} className="ml-auto text-token-accent" />}
              </button>
            ))}
          </div>
        )}

        {/* 新增行 2：提取码保护 */}
        <button
          type="button"
          data-testid="share-row-code"
          disabled={!onUpdateSecurity || securityBusy}
          onClick={() => onUpdateSecurity && setCodeOpen((v) => !v)}
          className={`${ROW_BTN_CLASS} disabled:cursor-default`}
          style={{ borderTop: '1px solid var(--border-subtle)' }}
        >
          <KeyRound size={13} className="text-token-muted" />
          <span className="text-[12px] font-semibold text-token-primary">提取码</span>
          <span data-testid="share-code-value" className="ml-auto text-[12px] text-token-muted">
            {hasCode ? '已启用' : '未设置'}
          </span>
          {onUpdateSecurity && (
            <ChevronRight size={13} className={`flex-shrink-0 text-token-muted transition-transform ${codeOpen ? 'rotate-90' : ''}`} />
          )}
        </button>
        {codeOpen && onUpdateSecurity && (
          <div className="flex flex-wrap items-center gap-2 px-3.5 py-2.5" style={{ borderTop: '1px solid var(--border-subtle)' }}>
            <input
              type="password"
              data-testid="share-code-input"
              aria-label="设置提取码"
              value={draftCode}
              onChange={(e) => setDraftCode(e.target.value)}
              placeholder={hasCode ? '输入新提取码（4-32 位）' : '设置提取码（4-32 位）'}
              className="prd-field h-11 min-w-[168px] flex-1 rounded-lg px-2.5 text-[12px] outline-none md:h-8"
            />
            <button
              type="button"
              data-testid="share-code-save"
              disabled={securityBusy || draftCode.trim().length < 4}
              onClick={() => {
                onUpdateSecurity({ accessLevel: currentLevel, allowDownload, accessCode: draftCode.trim() });
                setDraftCode('');
                setCodeOpen(false);
              }}
              className="map-btn map-btn-secondary h-11 flex-shrink-0 cursor-pointer rounded-lg px-3 text-[12px] font-semibold disabled:cursor-not-allowed disabled:opacity-50 md:h-8"
            >
              保存
            </button>
            {hasCode && (
              <button
                type="button"
                data-testid="share-code-clear"
                disabled={securityBusy}
                onClick={() => {
                  onUpdateSecurity({ accessLevel: currentLevel, allowDownload, clearAccessCode: true });
                  setDraftCode('');
                  setCodeOpen(false);
                }}
                className="map-btn map-btn-ghost h-11 flex-shrink-0 cursor-pointer rounded-lg px-3 text-[12px] text-token-secondary md:h-8"
              >
                清除
              </button>
            )}
          </div>
        )}

        {/* 新增行 3：原件下载控制 */}
        <button
          type="button"
          data-testid="share-row-download"
          disabled={!onUpdateSecurity || securityBusy}
          onClick={() => onUpdateSecurity && onUpdateSecurity({ accessLevel: currentLevel, allowDownload: !allowDownload })}
          className={`${ROW_BTN_CLASS} disabled:cursor-default`}
          style={{ borderTop: '1px solid var(--border-subtle)' }}
          title="关闭后访客只能在线阅读提取正文，不能下载原始附件"
        >
          <Download size={13} className="text-token-muted" />
          <span className="text-[12px] font-semibold text-token-primary">原件下载</span>
          <span data-testid="share-download-value" className="ml-auto text-[12px] text-token-muted">
            {allowDownload ? '允许下载' : '仅在线阅读'}
          </span>
        </button>

        <div className="flex h-11 items-center gap-2 px-3.5" style={{ borderTop: '1px solid var(--border-subtle)' }}>
          <Calendar size={13} className="text-token-muted" />
          <span className="text-[12px] font-semibold text-token-primary">有效期</span>
          <span className="ml-auto text-[12px] text-token-muted">
            {link.expiresAt ? `${new Date(link.expiresAt).toLocaleDateString()} 过期` : '永不过期'}
          </span>
        </div>

        <div className="flex h-11 items-center gap-2 px-3.5" style={{ borderTop: '1px solid var(--border-subtle)' }}>
          <Eye size={13} className="text-token-muted" />
          <span className="text-[12px] font-semibold text-token-primary">已被打开</span>
          <span className="ml-auto text-[12px] text-token-muted tabular-nums">{link.viewCount} 次</span>
        </div>

        <button
          type="button"
          disabled={shortLinkBusy}
          onClick={() => (shortUrl ? onCopy(shortUrl) : onShortLink())}
          className={`${ROW_BTN_CLASS} disabled:cursor-not-allowed disabled:opacity-60`}
          style={{ borderTop: '1px solid var(--border-subtle)' }}
          title="数字短链 /s/123 是全局自增号，别人可以从 1 逐个试出来，只建议自己临时用"
        >
          <LinkIcon size={13} className="text-token-muted" />
          <span className="text-[12px] font-semibold text-token-primary">数字短链</span>
          <span className="ml-auto truncate font-mono text-[12px] text-token-muted">
            {shortLinkBusy ? '生成中…' : shortUrl ? `/s/${link.shortSeq} · 点击复制` : '未生成 · 点击生成'}
          </span>
        </button>

        <button
          type="button"
          onClick={onRevoke}
          className={`${ROW_BTN_CLASS} rounded-b-xl`}
          style={{ borderTop: '1px solid var(--border-subtle)', color: 'var(--semantic-danger-text)' }}
          title="撤销后拿到链接的人立即无法打开"
        >
          <Trash2 size={13} />
          <span className="text-[12px] font-semibold">撤销这条链接</span>
        </button>
      </div>
    </>
  );
}
