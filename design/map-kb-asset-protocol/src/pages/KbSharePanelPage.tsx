import { useState } from 'react';
import { RotateCcw, ShieldCheck } from 'lucide-react';
import { Badge } from '@/components/design/Badge';
import { Button } from '@/components/design/Button';
import { PageHeader } from '@/components/design/PageHeader';
import { ShareLinkPanel, type ShareSecurityPatch } from '@/pages/document-store/ShareLinkPanel';
import { describeShareScope, type ShareScope } from '@/pages/document-store/shareScope';
import type { DocumentStoreShareLink, ShareAccessLevel } from '@/services/contracts/documentStore';
import { INITIAL_SHARE_LINK } from '../fixtures';

const LEVEL_TEXT: Record<ShareAccessLevel, string> = {
  public: '持链接可看（公开匿名）',
  authenticated: '仅登录用户（未登录返回 401）',
  team: '仅共享团队（非成员返回 403）',
};

const LEGACY_ROWS = [
  { label: '分享范围', value: '只分享当前这篇' },
  { label: '有效期', value: '永不过期' },
  { label: '已被打开', value: '14 次' },
  { label: '数字短链', value: '未生成 · 点击生成' },
  { label: '撤销这条链接', value: '撤销后立即失效' },
];

/**
 * 页面变更 02 · 分享设置弹窗（ShareLinkPanel）
 * 在现有 5 行清单内精准插入「访问门槛」「提取码」「原件下载」3 行折叠设置，原 5 行与不可枚举长链保持不变。
 */
export function KbSharePanelPage() {
  const [viewMode, setViewMode] = useState<'after' | 'before'>('after');
  const [scope, setScope] = useState<ShareScope>('entry');
  const [link, setLink] = useState<DocumentStoreShareLink>(INITIAL_SHARE_LINK);
  const [feedback, setFeedback] = useState('修改任意安全项后将实时生效，旧链接默认兼容为公开、无提取码、允许下载。');

  const handleUpdateSecurity = (patch: ShareSecurityPatch) => {
    setLink((prev) => ({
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
      setFeedback('已清除提取码保护，访客将不再需要输入口令。');
    } else if (patch.accessCode) {
      setFeedback('已使用 PBKDF2 慢哈希保存提取码，旧口令立即失效。');
    } else if (patch.allowDownload !== undefined && patch.allowDownload !== link.allowDownload) {
      setFeedback(
        patch.allowDownload
          ? '已开启原件下载，访客可下载受沙箱头保护的原始附件。'
          : '已切换为仅在线阅读，服务端将从分享接口彻底隐藏原件地址。',
      );
    } else if (patch.accessLevel) {
      setFeedback(`已将访问门槛更新为「${LEVEL_TEXT[patch.accessLevel]}」。`);
    }
  };

  const handleReset = () => {
    setScope('entry');
    setLink(INITIAL_SHARE_LINK);
    setFeedback('已恢复默认演示配置。');
  };

  const level: ShareAccessLevel = link.accessLevel ?? 'public';
  const allowDownload = link.allowDownload ?? true;
  const hasCode = Boolean(link.hasAccessCode);

  return (
    <div data-page="kb-share-panel" className="flex h-full min-h-0 flex-col gap-4">
      <PageHeader
        title="分享设置弹窗"
        tabs={[
          { key: 'after', label: '改后（8 行安全控制）' },
          { key: 'before', label: '改前（原有 5 行）' },
        ]}
        activeTab={viewMode}
        onTabChange={(key) => setViewMode(key as 'after' | 'before')}
        actions={
          <Button size="sm" variant="secondary" data-testid="btn-reset-share" onClick={handleReset}>
            <RotateCcw size={14} />
            恢复默认
          </Button>
        }
      />

      <div className="grid min-h-0 flex-1 auto-rows-max content-start gap-6 overflow-y-auto pb-8 lg:grid-cols-[minmax(0,460px)_minmax(0,1fr)]">
        <section
          aria-label="分享弹窗主面板"
          className="rounded-[20px] p-5"
          style={{ background: 'var(--bg-card)' }}
        >
          <p className="mb-3 text-[13px] leading-5 text-token-secondary">
            {describeShareScope(scope, '产品研发资产库', '2026 平台知识库协议规范')}
          </p>

          {viewMode === 'after' ? (
            <ShareLinkPanel
              link={link}
              activeScope={scope}
              storeName="产品研发资产库"
              entryTitle="2026 平台知识库协议规范"
              canPickEntry
              shortLinkBusy={false}
              onCopy={(url) => setFeedback(`已复制对外长链：${url}`)}
              onSelectScope={(next) => {
                setScope(next);
                setFeedback(next === 'entry' ? '已切换为单篇文档分享。' : '已切换为整个知识库分享。');
              }}
              onShortLink={() => {
                setLink((prev) => ({ ...prev, shortSeq: 128 }));
                setFeedback('已按需生成临时数字短链 /s/128（对外默认仍发不可枚举长链）。');
              }}
              onRevoke={() => setFeedback('已演练撤销动作：实际场景中链接立即失效且不可恢复。')}
              onUpdateSecurity={handleUpdateSecurity}
            />
          ) : (
            <div data-testid="share-before-list" className="rounded-xl bg-token-nested p-3.5">
              <p className="text-[12px] font-semibold text-token-primary">改前仅保留以下 5 行设置（无安全门禁）</p>
              <div className="mt-2 flex flex-col">
                {LEGACY_ROWS.map((row) => (
                  <div
                    key={row.label}
                    className="flex h-11 items-center justify-between text-[12px]"
                    style={{ borderTop: '1px solid var(--border-faint)' }}
                  >
                    <span className="font-semibold text-token-primary">{row.label}</span>
                    <span className="text-token-muted">{row.value}</span>
                  </div>
                ))}
              </div>
            </div>
          )}
        </section>

        <aside aria-label="实时策略与改动说明" className="flex flex-col gap-4">
          <div
            data-testid="share-policy-summary"
            className="rounded-[16px] p-5"
            style={{ background: 'var(--bg-card)' }}
          >
            <div className="flex items-center gap-2">
              <ShieldCheck size={16} style={{ color: 'var(--semantic-success-text)' }} />
              <h2 className="text-[15px] font-semibold text-token-primary">当前生效的服务端安全策略</h2>
            </div>

            <div className="mt-4 flex flex-col gap-3 text-[13px]">
              <div className="flex items-center justify-between gap-3">
                <span className="text-token-muted">访问门槛</span>
                <span data-testid="summary-level" className="font-medium text-token-primary">
                  {LEVEL_TEXT[level]}
                </span>
              </div>
              <div className="flex items-center justify-between gap-3">
                <span className="text-token-muted">提取码校验</span>
                <Badge variant={hasCode ? 'success' : 'subtle'}>
                  {hasCode ? '已启用（PBKDF2 慢哈希）' : '未设置'}
                </Badge>
              </div>
              <div className="flex items-center justify-between gap-3">
                <span className="text-token-muted">原件下载与 fileUrl</span>
                <span data-testid="summary-download" className="font-medium text-token-primary">
                  {allowDownload ? '允许下载（附带 nosniff 与沙箱头）' : '仅在线阅读（接口已隐藏 fileUrl）'}
                </span>
              </div>
            </div>

            <p data-testid="share-feedback" className="mt-4 rounded-lg bg-token-nested px-3.5 py-2.5 text-[12px] leading-5 text-token-secondary">
              {feedback}
            </p>
          </div>

          <div className="rounded-[16px] bg-token-nested p-5">
            <h3 className="text-[14px] font-semibold text-token-primary">仅改动此弹窗的 3 行折叠设置</h3>
            <p className="mt-2 text-[13px] leading-6 text-token-secondary">
              不新增独立安全中心页签，不打乱原有分享范围、有效期、阅读次数、数字短链与红色撤销项的顺序。存量旧链接零迁移成本，自动保持原有行为。
            </p>
          </div>
        </aside>
      </div>
    </div>
  );
}
