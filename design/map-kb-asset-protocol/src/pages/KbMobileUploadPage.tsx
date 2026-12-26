import { useContext, useEffect, useState } from 'react';
import { Check, Download, Lock, Share2 } from 'lucide-react';
import { Badge } from '@/components/design/Badge';
import { Button } from '@/components/design/Button';
import { ListRow } from '@/components/design/ListPage';
import { MobileBottomSheet } from '@/components/mobile/MobileBottomSheet';
import { MobilePageTitle } from '@/components/mobile/pageTitle';
import { SegmentPills } from '@/components/design/SegmentPills';
import type { ShareAccessLevel } from '@/services/contracts/documentStore';
import { DEMO_ENTRIES } from '../fixtures';

const LEVEL_OPTIONS: Array<{ value: ShareAccessLevel; label: string }> = [
  { value: 'public', label: '持链接可看' },
  { value: 'authenticated', label: '仅登录用户' },
  { value: 'team', label: '仅共享团队' },
];

/**
 * 手机端 · 知识库资产与受控分享（山野版 375px）
 * 共用 AppShell 顶栏与 MobileTabBar 五格底栏；短选项收进 MobileBottomSheet，无鼠标或快捷键文案。
 */
export function KbMobileUploadPage() {
  const setMobileHeader = useContext(MobilePageTitle);
  const [filterMode, setFilterMode] = useState<'all' | 'chunked'>('all');
  const [sheetOpen, setSheetOpen] = useState(false);
  const [accessLevel, setAccessLevel] = useState<ShareAccessLevel>('authenticated');
  const [allowDownload, setAllowDownload] = useState(false);

  useEffect(() => {
    setMobileHeader?.({ title: '知识库' });
    return () => setMobileHeader?.(null);
  }, [setMobileHeader]);

  const visibleEntries = filterMode === 'all'
    ? DEMO_ENTRIES
    : DEMO_ENTRIES.filter((entry) => entry.mode === 'chunked');

  const levelLabel = LEVEL_OPTIONS.find((item) => item.value === accessLevel)?.label ?? '仅登录用户';

  return (
    <div data-page="kb-mobile-upload" className="flex h-full min-h-0 flex-col gap-3">

      <div className="flex shrink-0 items-center justify-between gap-2">
        <SegmentPills
          ariaLabel="资产筛选"
          options={[
            { value: 'all', label: '全部资产' },
            { value: 'chunked', label: '分片大文件' },
          ]}
          value={filterMode}
          onChange={(v) => setFilterMode(v as 'all' | 'chunked')}
        />
        <Button
          size="sm"
          variant="primary"
          data-testid="mobile-open-share-sheet"
          onClick={() => setSheetOpen(true)}
        >
          <Share2 size={14} />
          受控分享
        </Button>
      </div>

      <div
        data-testid="mobile-policy-summary"
        className="rounded-xl bg-token-nested px-3.5 py-2.5 text-[12px] leading-5 text-token-secondary"
      >
        当前分享策略：{levelLabel} · {allowDownload ? '允许下载原件' : '仅在线阅读'}
      </div>

      <div className="flex min-h-0 flex-1 flex-col overflow-y-auto pb-4" style={{ overscrollBehavior: 'contain' }}>
        {visibleEntries.map((entry) => (
          <ListRow
            key={entry.id}
            title={entry.title}
            meta={[entry.format, entry.sizeLabel]}
            trailing={<Badge variant="subtle">{entry.updatedAt}</Badge>}
            onClick={() => setSheetOpen(true)}
          />
        ))}
      </div>

      <MobileBottomSheet
        open={sheetOpen}
        onClose={() => setSheetOpen(false)}
        title="受控分享设置"
        note="不改变原有链接入口，按需配置访问门槛与原件下载"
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
            data-testid="mobile-toggle-download"
            onClick={() => setAllowDownload((v) => !v)}
            className="hover-bg-soft flex min-h-[44px] w-full cursor-pointer items-center justify-between rounded-xl bg-token-nested px-3.5 text-[14px] text-token-primary"
          >
            <span className="flex items-center gap-2 font-medium">
              <Download size={15} /> 原件下载
            </span>
            <span className="text-[13px] text-token-muted">{allowDownload ? '允许下载' : '仅在线阅读'}</span>
          </button>

          <Button
            size="md"
            variant="secondary"
            data-testid="mobile-close-share-sheet"
            onClick={() => setSheetOpen(false)}
          >
            完成并关闭
          </Button>
        </div>
      </MobileBottomSheet>
    </div>
  );
}
