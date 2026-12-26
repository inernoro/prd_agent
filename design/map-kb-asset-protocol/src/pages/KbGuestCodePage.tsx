import { useState } from 'react';
import { KeyRound, RotateCcw, ShieldCheck } from 'lucide-react';
import { Badge } from '@/components/design/Badge';
import { Button } from '@/components/design/Button';
import { PageHeader } from '@/components/design/PageHeader';
import { DEMO_GUEST_UNLOCK_CODE, DEMO_SHARED_DOC_PARAGRAPHS } from '../fixtures';

/**
 * 页面变更 03a · 访客分享阅读页提取码解锁态（/s/lib/:token）
 * 展示 SHARE_CODE_REQUIRED 解锁卡片及输入 8848 后的禁下载只读阅读态。
 */
export function KbGuestCodePage() {
  const [draftCode, setDraftCode] = useState('');
  const [errorText, setErrorText] = useState<string | null>(null);
  const [unlocked, setUnlocked] = useState(false);

  const handleUnlock = () => {
    const cleaned = draftCode.trim();
    if (!cleaned) return;
    if (cleaned === DEMO_GUEST_UNLOCK_CODE) {
      setErrorText(null);
      setUnlocked(true);
    } else {
      setErrorText('提取码不正确，请核对分享创建者提供的口令后重试（演示口令为 8848）。');
    }
  };

  const handleRelock = () => {
    setUnlocked(false);
    setDraftCode('');
    setErrorText(null);
  };

  return (
    <div data-page="kb-guest-code" className="flex h-full min-h-0 flex-col gap-4">
      <PageHeader
        title="访客分享 · 提取码解锁"
        actions={
          <Button size="sm" variant="secondary" data-testid="btn-relock-guest" onClick={handleRelock}>
            <RotateCcw size={14} />
            重置锁定态
          </Button>
        }
      />

      <div className="min-h-0 flex-1 overflow-y-auto pb-8" style={{ overscrollBehavior: 'contain' }}>
        {!unlocked ? (
          <div className="mx-auto mt-6 max-w-[440px] rounded-[20px] p-6" style={{ background: 'var(--bg-card)' }}>
            <div className="mx-auto flex h-14 w-14 items-center justify-center rounded-full bg-token-nested">
              <KeyRound size={24} className="text-token-primary" />
            </div>

            <div className="mt-4 text-center">
              <h2 className="text-[18px] font-semibold text-token-primary">该分享受提取码保护</h2>
              <p className="mt-1.5 text-[13px] leading-6 text-token-secondary">
                请输入分享创建者提供的提取码后继续查看（演示口令：8848）
              </p>
            </div>

            <div className="mt-5 flex flex-wrap items-center gap-2">
              <input
                type="password"
                data-testid="guest-code-input"
                aria-label="分享提取码"
                value={draftCode}
                onChange={(e) => setDraftCode(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === 'Enter') handleUnlock();
                }}
                placeholder="输入提取码"
                className="prd-field h-11 min-w-[180px] flex-1 rounded-xl px-3 text-[13px] outline-none"
              />
              <Button
                type="button"
                size="md"
                variant="primary"
                data-testid="guest-code-submit"
                disabled={!draftCode.trim()}
                onClick={handleUnlock}
              >
                解锁查看
              </Button>
            </div>

            {errorText && (
              <p
                data-testid="guest-code-error"
                className="mt-3 text-[12px] leading-5"
                style={{ color: 'var(--semantic-danger-text)' }}
              >
                {errorText}
              </p>
            )}

            <p className="mt-5 rounded-xl bg-token-nested px-3.5 py-2.5 text-[12px] leading-5 text-token-muted">
              提取码通过请求头 X-Share-Code 发送至后端，服务端按 PBKDF2 慢哈希与常量时间比对校验，不暴露明文或哈希值。
            </p>
          </div>
        ) : (
          <article
            data-testid="guest-unlocked-view"
            className="mx-auto max-w-[760px] rounded-[20px] p-6"
            style={{ background: 'var(--bg-card)' }}
          >
            <div className="flex flex-wrap items-center gap-2">
              <ShieldCheck size={16} style={{ color: 'var(--semantic-success-text)' }} />
              <span className="text-[13px] font-semibold text-token-primary">示例成员甲</span>
              <span className="text-[13px] text-token-secondary">分享给你的「2026 平台知识库协议规范」</span>
              <Badge variant="success">提取码已验证</Badge>
            </div>

            <div
              data-testid="guest-readonly-banner"
              className="mt-4 rounded-xl bg-token-nested px-4 py-3 text-[13px] leading-6 text-token-secondary"
            >
              仅在线阅读：创建者已关闭原件下载，服务端已屏蔽原件下载地址，当前页面不提供下载按钮。
            </div>

            <h2 className="mt-6 text-[22px] font-semibold leading-8 text-token-primary">
              2026 平台知识库协议规范
            </h2>
            <div className="mt-4 flex flex-col gap-4">
              {DEMO_SHARED_DOC_PARAGRAPHS.map((paragraph, index) => (
                <p key={index} className="text-[14px] leading-7 text-token-secondary">
                  {paragraph}
                </p>
              ))}
            </div>
          </article>
        )}
      </div>
    </div>
  );
}
