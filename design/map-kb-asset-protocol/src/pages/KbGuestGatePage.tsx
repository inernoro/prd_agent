import { useState } from 'react';
import { ArrowRight, Lock, ShieldCheck } from 'lucide-react';
import { Badge } from '@/components/design/Badge';
import { Button } from '@/components/design/Button';
import { PageHeader } from '@/components/design/PageHeader';
import { DEMO_SHARED_DOC_PARAGRAPHS } from '../fixtures';

/**
 * 页面变更 03b · 访客分享阅读页门禁状态（/s/lib/:token）
 * 独立展开 401 登录拦截、403 团队成员拦截与关闭原件下载后的只读阅读态。
 */
export function KbGuestGatePage() {
  const [gateState, setGateState] = useState<'login' | 'team' | 'readonly'>('login');
  const [navNotice, setNavNotice] = useState<string | null>(null);

  return (
    <div data-page="kb-guest-gate" className="flex h-full min-h-0 flex-col gap-4">
      <PageHeader
        title="访客分享 · 门禁状态"
        tabs={[
          { key: 'login', label: '需登录（401）' },
          { key: 'team', label: '仅共享团队（403）' },
          { key: 'readonly', label: '禁下载只读态' },
        ]}
        activeTab={gateState}
        onTabChange={(key) => {
          setGateState(key as 'login' | 'team' | 'readonly');
          setNavNotice(null);
        }}
      />

      <div className="min-h-0 flex-1 overflow-y-auto pb-8" style={{ overscrollBehavior: 'contain' }}>
        {gateState === 'login' && (
          <div
            data-testid="guest-gate-login"
            className="mx-auto mt-6 max-w-[440px] rounded-[20px] p-6 text-center"
            style={{ background: 'var(--bg-card)' }}
          >
            <div className="mx-auto flex h-14 w-14 items-center justify-center rounded-full bg-token-nested">
              <Lock size={24} className="text-token-primary" />
            </div>
            <h2 className="mt-4 text-[18px] font-semibold text-token-primary">请先登录后查看该分享</h2>
            <p className="mt-2 text-[13px] leading-6 text-token-secondary">
              创建者将此链接设为「仅登录用户」可见。登录后系统会自动回到当前分享页面，不会丢失目标文档位置。
            </p>
            <div className="mt-5 flex justify-center">
              <Button
                variant="primary"
                size="md"
                data-testid="btn-go-login"
                onClick={() => setNavNotice('已记录回跳路径 /s/lib/demo-kb-share，将在登录成功后自动返回。')}
              >
                前往登录
                <ArrowRight size={14} />
              </Button>
            </div>
            {navNotice && (
              <p className="mt-4 rounded-xl bg-token-nested px-3.5 py-2.5 text-[12px] text-token-secondary">
                {navNotice}
              </p>
            )}
          </div>
        )}

        {gateState === 'team' && (
          <div
            data-testid="guest-gate-team"
            className="mx-auto mt-6 max-w-[440px] rounded-[20px] p-6 text-center"
            style={{ background: 'var(--bg-card)' }}
          >
            <div className="mx-auto flex h-14 w-14 items-center justify-center rounded-full bg-token-nested">
              <Lock size={24} className="text-token-primary" />
            </div>
            <h2 className="mt-4 text-[18px] font-semibold text-token-primary">当前账号不在共享团队中</h2>
            <p className="mt-2 text-[13px] leading-6 text-token-secondary">
              该分享受「仅共享团队」保护（服务端返回 403 SHARE_TEAM_RESTRICTED）。请联系分享创建者或团队管理员将你加入团队后重试。
            </p>
            <div className="mt-5 flex justify-center">
              <Button
                variant="secondary"
                size="md"
                data-testid="btn-back-kb"
                onClick={() => setNavNotice('已返回我的知识库列表，未暴露受限知识库的任何文档目录。')}
              >
                返回我的知识库
                <ArrowRight size={14} />
              </Button>
            </div>
            {navNotice && (
              <p className="mt-4 rounded-xl bg-token-nested px-3.5 py-2.5 text-[12px] text-token-secondary">
                {navNotice}
              </p>
            )}
          </div>
        )}

        {gateState === 'readonly' && (
          <article
            data-testid="guest-gate-readonly"
            className="mx-auto max-w-[760px] rounded-[20px] p-6"
            style={{ background: 'var(--bg-card)' }}
          >
            <div className="flex flex-wrap items-center gap-2">
              <ShieldCheck size={16} style={{ color: 'var(--semantic-success-text)' }} />
              <span className="text-[13px] font-semibold text-token-primary">示例成员甲</span>
              <span className="text-[13px] text-token-secondary">分享给你的「2026 平台知识库协议规范」</span>
              <Badge variant="warning">仅在线阅读</Badge>
            </div>
            <div className="mt-4 rounded-xl bg-token-nested px-4 py-3 text-[13px] leading-6 text-token-secondary">
              原件下载已关闭：前端不展示原件下载按钮，且服务端内容接口将 fileUrl 字段置空，直接请求下载端点也会被 403 拦截。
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
