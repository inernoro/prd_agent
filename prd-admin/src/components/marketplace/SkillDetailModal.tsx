import { useEffect } from 'react';
import { createPortal } from 'react-dom';
import { Download, X, Share2 } from 'lucide-react';
import { useSystemDialogStore } from '@/lib/systemDialog';
import { Button } from '@/components/design/Button';
import { useIsMobile } from '@/hooks/useBreakpoint';
import type { MarketplaceSkillDto } from '@/services/contracts/marketplaceSkills';
import { SkillContentBrowser } from './SkillContentBrowser';
import { skillShareDialog, useSkillShareDialogStore } from './skillShareDialogStore';

/**
 * 技能详情弹窗 —— 近全屏（82vw / 85vh），左文件树 + 右内容，默认 SKILL.md。
 * 遵守 .claude/rules/frontend-modal.md：createPortal、inline 关键尺寸、min-h-0 滚动区、ESC + 蒙版关闭。
 */
export function SkillDetailModal({
  open,
  skill,
  downloading,
  onDownload,
  onClose,
}: {
  open: boolean;
  skill: MarketplaceSkillDto;
  downloading: boolean;
  onDownload: () => Promise<void>;
  onClose: () => void;
}) {
  const isMobile = useIsMobile();
  useEffect(() => {
    if (!open) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== 'Escape' || e.defaultPrevented) return;
      // 下载和分享弹窗在详情上层，Esc 只关闭最上面的一层。
      if (useSkillShareDialogStore.getState().target || useSystemDialogStore.getState().current) return;
      onClose();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [open, onClose]);

  if (!open) return null;

  const modal = (
    <div
      className="fixed inset-0 z-[100] flex items-center justify-center"
      style={{ background: 'var(--modal-overlay)', backdropFilter: 'blur(4px)' }}
      onClick={(e) => {
        // createPortal 下 React 合成事件仍沿组件树冒泡回卡片 onClick，
        // 不 stop 的话点遮罩关闭后会立刻被卡片 onClick 重新打开
        e.stopPropagation();
        onClose();
      }}
    >
      <div
        onClick={(e) => e.stopPropagation()}
        className="surface-popover flex flex-col md:rounded-3xl"
        style={{
          // 手机上占满整屏，不做四边留缝的小弹窗
          width: isMobile ? '100vw' : '82vw',
          maxWidth: '1400px',
          height: isMobile ? '100dvh' : '85vh',
          maxHeight: isMobile ? '100dvh' : '85vh',
          color: 'var(--text-primary)',
        }}
      >
        {/* Header */}
        <div
          className="shrink-0 flex items-center gap-2 px-3 py-4 sm:gap-3 sm:px-5 border-b"
          style={{ borderColor: 'var(--border-subtle)' }}
        >
          {skill.iconEmoji && <span className="text-[20px] leading-none">{skill.iconEmoji}</span>}
          <div className="min-w-0 flex-1">
            <div className="truncate text-[15px] font-semibold" style={{ color: 'var(--text-primary)' }}>
              {skill.title}
            </div>
            <div className="truncate text-[11px]" style={{ color: 'var(--text-muted)' }}>
              {skill.originalFileName}
            </div>
          </div>
          <Button size="sm" variant="primary" disabled={downloading} onClick={onDownload} title="下载技能包">
            <Download size={13} />
            {downloading ? '下载中' : '下载'}
          </Button>
          <Button
            size="sm"
            variant="secondary"
            onClick={() => skillShareDialog.open({ id: skill.id, title: skill.title })}
            aria-label="分享"
            title="生成公开分享链接"
          >
            <Share2 size={13} />
            <span className="hidden sm:inline">分享</span>
          </Button>
          <button
            type="button"
            onClick={onClose}
            className="flex h-7 w-7 items-center justify-center rounded-md transition-colors hover-bg-soft"
            style={{ color: 'var(--text-muted)' }}
            aria-label="关闭"
            title="关闭 (Esc)"
          >
            <X size={16} />
          </button>
        </div>

        {/* Body */}
        <div className="flex-1" style={{ minHeight: 0 }}>
          {/* 官方技能：zipUrl 是同源 AllowAnonymous 的 /api/official-skills/{key}/download
              （后端动态打完整 zip），直接用，不走需要鉴权 + 查 DB 的 zip-content 代理（官方不在 DB）。
              用户技能：zipUrl 是 COS/R2 外链，走同源代理避开 CORS。 */}
          <SkillContentBrowser
            zipUrl={
              skill.ownerUserId === 'official'
                ? skill.zipUrl
                : `/api/marketplace/skills/${skill.id}/zip-content`
            }
            sizeBytes={skill.zipSizeBytes}
          />
        </div>
      </div>
    </div>
  );

  return createPortal(modal, document.body);
}

export default SkillDetailModal;
