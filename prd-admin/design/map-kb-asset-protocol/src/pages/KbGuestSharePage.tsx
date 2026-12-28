import { useState } from 'react';
import { ArrowRight, BookOpen, FileText, KeyRound, Lock, ShieldCheck } from 'lucide-react';
import { Badge } from '@/components/design/Badge';
import { Button } from '@/components/design/Button';
import { DEMO_ENTRIES, DEMO_GUEST_UNLOCK_CODE, DEMO_STORAGE_QUOTA } from '../fixtures';

export type GuestShareState = 'code' | 'login' | 'team' | 'readonly';

/**
 * 访客分享阅读页（/s/lib/:token）
 * 独立公开阅读页面，不挂载后台左侧导航栏；分别呈现提取码解锁、需登录拦截（401）、仅共享团队拦截（403）与禁下载只读阅读态。
 */
export function KbGuestSharePage({ initialState }: { initialState: GuestShareState }) {
  const [draftCode, setDraftCode] = useState('');
  const [codeError, setCodeError] = useState<string | null>(null);
  const [unlocked, setUnlocked] = useState(initialState === 'readonly');
  const [activeId, setActiveId] = useState(DEMO_ENTRIES[0].id);
  const [actionHint, setActionHint] = useState<string | null>(null);

  const current = DEMO_ENTRIES.find((item) => item.id === activeId) ?? DEMO_ENTRIES[0];
  const pageId = `kb-guest-${initialState}`;

  const handleUnlock = () => {
    const cleaned = draftCode.trim();
    if (!cleaned) return;
    if (cleaned === DEMO_GUEST_UNLOCK_CODE) {
      setCodeError(null);
      setUnlocked(true);
    } else {
      setCodeError('提取码不正确，请核对分享创建者提供的口令后重试');
    }
  };

  return (
    <main
      data-page={pageId}
      className="flex min-h-screen flex-col"
      style={{ background: 'var(--bg-base)', color: 'var(--text-primary)' }}
    >
      <header
        className="flex h-12 shrink-0 items-center justify-between gap-4 px-4"
        style={{ background: 'var(--panel-solid)', borderBottom: '1px solid var(--border-faint)' }}
      >
        <div className="flex min-w-0 items-center gap-2">
          {unlocked ? (
            <ShieldCheck size={16} style={{ color: 'var(--semantic-success-text)' }} />
          ) : (
            <BookOpen size={16} className="text-token-muted" />
          )}
          <span className="truncate text-[14px] font-semibold text-token-primary">
            {unlocked
              ? `示例成员甲 分享给你的「${DEMO_STORAGE_QUOTA.storeName}」`
              : `MAP 知识库分享 · ${DEMO_STORAGE_QUOTA.storeName}`}
          </span>
          {unlocked && <Badge variant="warning">仅在线阅读</Badge>}
        </div>

        {unlocked && (
          <Button
            size="sm"
            variant="secondary"
            onClick={() => setActionHint('已返回知识库列表')}
          >
            返回知识库
          </Button>
        )}
      </header>

      <div className="flex min-h-0 flex-1 flex-col overflow-y-auto px-4 py-6" style={{ overscrollBehavior: 'contain' }}>
        {initialState === 'code' && !unlocked && (
          <div className="m-auto w-full max-w-[420px] rounded-[24px] p-6" style={{ background: 'var(--bg-card)' }}>
            <div className="mx-auto flex h-14 w-14 items-center justify-center rounded-full bg-token-nested">
              <KeyRound size={24} className="text-token-primary" />
            </div>
            <div className="mt-4 text-center">
              <h1 className="text-[18px] font-semibold text-token-primary">该分享受提取码保护</h1>
              <p className="mt-1.5 text-[13px] leading-6 text-token-secondary">
                请输入分享创建者提供的提取码后继续查看
              </p>
            </div>
            <div className="mt-5 flex flex-wrap items-center gap-2">
              <input
                type="password"
                data-testid="guest-code-input"
                aria-label="输入提取码"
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
            {codeError && (
              <p
                data-testid="guest-code-error"
                className="mt-3 text-[12px] leading-5"
                style={{ color: 'var(--semantic-danger-text)' }}
              >
                {codeError}
              </p>
            )}
          </div>
        )}

        {initialState === 'login' && (
          <div
            data-testid="guest-gate-login"
            className="m-auto w-full max-w-[420px] rounded-[24px] p-6 text-center"
            style={{ background: 'var(--bg-card)' }}
          >
            <div className="mx-auto flex h-14 w-14 items-center justify-center rounded-full bg-token-nested">
              <Lock size={24} className="text-token-primary" />
            </div>
            <h1 className="mt-4 text-[18px] font-semibold text-token-primary">该分享仅限登录用户访问</h1>
            <p className="mt-2 text-[13px] leading-6 text-token-secondary">
              请先登录 MAP 账号，登录后将自动返回当前分享页面。
            </p>
            <div className="mt-5 flex justify-center">
              <Button
                size="md"
                variant="primary"
                data-testid="btn-go-login"
                onClick={() => setActionHint('已前往登录页，登录完成后将自动回到当前分享')}
              >
                前往登录
                <ArrowRight size={14} />
              </Button>
            </div>
            {actionHint && (
              <p className="mt-4 rounded-xl bg-token-nested px-3.5 py-2.5 text-[12px] text-token-secondary">
                {actionHint}
              </p>
            )}
          </div>
        )}

        {initialState === 'team' && (
          <div
            data-testid="guest-gate-team"
            className="m-auto w-full max-w-[420px] rounded-[24px] p-6 text-center"
            style={{ background: 'var(--bg-card)' }}
          >
            <div className="mx-auto flex h-14 w-14 items-center justify-center rounded-full bg-token-nested">
              <Lock size={24} className="text-token-primary" />
            </div>
            <h1 className="mt-4 text-[18px] font-semibold text-token-primary">当前账号不在该知识库的共享团队中</h1>
            <p className="mt-2 text-[13px] leading-6 text-token-secondary">
              该分享受「仅共享团队」保护，请联系分享创建者开通访问权限后重试。
            </p>
            <div className="mt-5 flex justify-center">
              <Button
                size="md"
                variant="secondary"
                data-testid="btn-back-kb"
                onClick={() => setActionHint('已返回我的知识库')}
              >
                返回我的知识库
                <ArrowRight size={14} />
              </Button>
            </div>
            {actionHint && (
              <p className="mt-4 rounded-xl bg-token-nested px-3.5 py-2.5 text-[12px] text-token-secondary">
                {actionHint}
              </p>
            )}
          </div>
        )}

        {unlocked && (
          <div
            data-testid="guest-unlocked-view"
            className="mx-auto grid w-full max-w-[1080px] grid-cols-1 gap-6 lg:grid-cols-[240px_minmax(0,1fr)]"
          >
            <nav aria-label="分享目录" className="side-nav min-w-0">
              <div className="side-nav-heading">
                <span>已分享文档</span>
                <span className="tabular-nums">{DEMO_ENTRIES.length}</span>
              </div>
              {DEMO_ENTRIES.map((item) => (
                <button
                  key={item.id}
                  type="button"
                  className="side-nav-item"
                  data-active={item.id === current.id || undefined}
                  onClick={() => setActiveId(item.id)}
                >
                  <FileText size={15} />
                  <span className="truncate">{item.title}</span>
                </button>
              ))}
            </nav>

            <article className="min-w-0 rounded-[20px] p-6" style={{ background: 'var(--bg-card)' }}>
              <div
                data-testid="guest-readonly-banner"
                className="rounded-xl bg-token-nested px-4 py-3 text-[13px] leading-6 text-token-secondary"
              >
                仅在线阅读：分享创建者已关闭原件下载，仅支持浏览正文内容。
              </div>

              {actionHint && (
                <p className="mt-3 rounded-xl bg-token-nested px-4 py-2 text-[12px] text-token-secondary">
                  {actionHint}
                </p>
              )}

              <h1 className="mt-5 text-[22px] font-semibold leading-8 text-token-primary">
                {current.title}
              </h1>
              <p className="mt-1 text-[12px] text-token-muted">
                {current.format} · {current.sizeLabel} · 更新于 {current.updatedAt}
              </p>

              <p className="mt-5 text-[14px] leading-7 text-token-primary">{current.summary}</p>

              {current.sections.map((section) => (
                <section key={section.heading} className="mt-6">
                  <h2 className="text-[15px] font-semibold text-token-primary">{section.heading}</h2>
                  <p className="mt-2 text-[14px] leading-7 text-token-secondary">{section.body}</p>
                </section>
              ))}
            </article>
          </div>
        )}
      </div>
    </main>
  );
}
