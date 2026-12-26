import { useContext, useEffect, useState } from 'react';
import { Check, Copy, Download, HardDrive, KeyRound, Lock, Share2 } from 'lucide-react';
import { Badge } from '@/components/design/Badge';
import { Button } from '@/components/design/Button';
import { ListRow } from '@/components/design/ListPage';
import { MobileBottomSheet } from '@/components/mobile/MobileBottomSheet';
import { MobilePageTitle } from '@/components/mobile/pageTitle';
import { SegmentPills } from '@/components/design/SegmentPills';
import type { ShareAccessLevel } from '@/services/contracts/documentStore';
import { DEMO_ENTRIES, DEMO_STORAGE_QUOTA } from '../fixtures';

const LEVEL_OPTIONS: Array<{ value: ShareAccessLevel; label: string }> = [
  { value: 'public', label: '持链接可看' },
  { value: 'authenticated', label: '仅登录用户' },
  { value: 'team', label: '仅共享团队' },
];

/**
 * 手机端山野版 · 产品研发资产库与受控分享（375px）
 * 与草稿 04-mobile-shanye-asset 对齐：顶栏接管 + 个人配额进度条 + 大文件资产清单 + 含访问门槛/提取码/原件下载/复制链接的底部面板。
 */
export function KbMobileUploadPage() {
  const setMobileHeader = useContext(MobilePageTitle);
  const [filterMode, setFilterMode] = useState<'all' | 'media'>('all');
  const [sheetOpen, setSheetOpen] = useState(false);
  const [accessLevel, setAccessLevel] = useState<ShareAccessLevel>('team');
  const [hasAccessCode, setHasAccessCode] = useState(true);
  const [allowDownload, setAllowDownload] = useState(false);
  const [copiedNotice, setCopiedNotice] = useState(false);

  useEffect(() => {
    setMobileHeader?.({ title: DEMO_STORAGE_QUOTA.storeName });
    return () => setMobileHeader?.(null);
  }, [setMobileHeader]);

  const visibleEntries = filterMode === 'all'
    ? DEMO_ENTRIES
    : DEMO_ENTRIES.filter((entry) => entry.category === 'media');

  const levelLabel = LEVEL_OPTIONS.find((item) => item.value === accessLevel)?.label ?? '仅共享团队';

  return (
    <div data-page="kb-mobile-upload" className="flex h-full min-h-0 flex-col gap-3">
      <div className="flex shrink-0 items-center justify-between gap-2">
        <SegmentPills
          ariaLabel="资产筛选"
          options={[
            { value: 'all', label: '全部资产' },
            { value: 'media', label: '音视频归档' },
          ]}
          value={filterMode}
          onChange={(v) => setFilterMode(v as 'all' | 'media')}
        />
        <Button
          size="sm"
          variant="primary"
          data-testid="mobile-open-share-sheet"
          onClick={() => {
            setCopiedNotice(false);
            setSheetOpen(true);
          }}
        >
          <Share2 size={14} />
          受控分享
        </Button>
      </div>

      <div className="rounded-xl bg-token-nested px-3.5 py-2.5">
        <div className="flex items-center justify-between gap-2 text-[12px]">
          <span className="flex items-center gap-1.5 font-medium text-token-primary">
            <HardDrive size={13} />
            个人空间 {DEMO_STORAGE_QUOTA.usedLabel} / {DEMO_STORAGE_QUOTA.totalLabel}
          </span>
          <span className="text-token-muted">单文件 2 GB</span>
        </div>
        <div className="mt-1.5 h-1.5 w-full overflow-hidden rounded-full" style={{ background: 'var(--bg-tertiary)' }}>
          <div
            className="h-full rounded-full"
            style={{ width: `${DEMO_STORAGE_QUOTA.usedPercent}%`, background: 'var(--accent-primary)' }}
          />
        </div>
        <p data-testid="mobile-policy-summary" className="mt-2 text-[12px] text-token-secondary">
          当前分享：{levelLabel} · {hasAccessCode ? '已设提取码' : '无提取码'} · {allowDownload ? '允许下载' : '仅在线阅读'}
        </p>
      </div>

      <div className="flex min-h-0 flex-1 flex-col overflow-y-auto pb-4" style={{ overscrollBehavior: 'contain' }}>
        {visibleEntries.map((entry) => (
          <ListRow
            key={entry.id}
            title={entry.title}
            meta={[entry.sizeLabel, entry.statusLabel]}
            trailing={<Badge variant={entry.statusTone}>{entry.mobileBadge}</Badge>}
            onClick={() => setSheetOpen(true)}
          />
        ))}
      </div>

      <MobileBottomSheet
        open={sheetOpen}
        onClose={() => setSheetOpen(false)}
        title="受控分享与防下载"
        note="按需设置访问门槛、提取码与原件下载权限"
      >
        <div data-testid="mobile-share-sheet" className="flex flex-col gap-3 px-4 pb-6">
          <div className="flex flex-col gap-1">
            <span className="flex items-center gap-1.5 text-[12px] font-semibold text-token-muted">
              <Lock size={13} /> 访问门槛
            </span>
            {LEVEL_OPTIONS.map((option) => (
              <button
                key={option.value}
                type="button"
                data-testid={`mobile-level-${option.value}`}
                onClick={() => setAccessLevel(option.value)}
                className="hover-bg-soft flex min-h-[44px] w-full cursor-pointer items-center justify-between rounded-xl px-3 text-[14px] text-token-primary"
              >
                <span>{option.label}</span>
                {accessLevel === option.value && <Check size={16} className="text-token-accent" />}
              </button>
            ))}
          </div>

          <button
            type="button"
            data-testid="mobile-toggle-code"
            onClick={() => setHasAccessCode((v) => !v)}
            className="hover-bg-soft flex min-h-[44px] w-full cursor-pointer items-center justify-between rounded-xl bg-token-nested px-3.5 text-[14px] text-token-primary"
          >
            <span className="flex items-center gap-2 font-medium">
              <KeyRound size={15} /> 提取码保护
            </span>
            <span className="text-[13px] text-token-muted">{hasAccessCode ? '已启用' : '未设置'}</span>
          </button>

          <button
            type="button"
            data-testid="mobile-toggle-download"
            onClick={() => setAllowDownload((v) => !v)}
            className="hover-bg-soft flex min-h-[44px] w-full cursor-pointer items-center justify-between rounded-xl bg-token-nested px-3.5 text-[14px] text-token-primary"
          >
            <span className="flex items-center gap-2 font-medium">
              <Download size={15} /> 原始文件下载
            </span>
            <span className="text-[13px] text-token-muted">{allowDownload ? '允许下载' : '仅在线阅读'}</span>
          </button>

          <div className="flex flex-col gap-2 pt-1">
            <Button
              size="md"
              variant="secondary"
              data-testid="mobile-copy-share-link"
              onClick={() => setCopiedNotice(true)}
            >
              <Copy size={15} />
              {copiedNotice ? '已复制受控分享链接' : '复制受控分享链接'}
            </Button>
            <Button
              size="md"
              variant="ghost"
              data-testid="mobile-close-share-sheet"
              onClick={() => setSheetOpen(false)}
            >
              完成
            </Button>
          </div>
        </div>
      </MobileBottomSheet>
    </div>
  );
}
