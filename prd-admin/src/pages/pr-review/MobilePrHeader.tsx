import { useContext, useEffect, useState } from 'react';
import { createPortal } from 'react-dom';
import { Github, GitPullRequest, Plus } from 'lucide-react';
import { useSearchParams } from 'react-router-dom';
import { PageHeader } from '@/components/design/PageHeader';
import { MobileCreateSlot } from '@/components/mobile/createSlot';
import { MobileCreateSheet } from '@/components/mobile/MobileCreateSheet';
import { MobileBottomSheet } from '@/components/mobile/MobileBottomSheet';
import { usePrReviewStore } from './usePrReviewStore';
import { GitHubConnectCard } from './GitHubConnectCard';
import { AddPrForm } from './AddPrForm';

export function MobilePrHeader({ goBack }: { goBack: () => void }) {
  const slot = useContext(MobileCreateSlot);
  const [panel, setPanel] = useState<'menu' | 'add' | 'account' | null>(null);
  const [params, setParams] = useSearchParams();
  const auth = usePrReviewStore(s => s.authStatus);
  const total = usePrReviewStore(s => s.total);
  const error = usePrReviewStore(s => s.errorMessage);
  const close = () => setPanel(null);
  useEffect(() => {
    if (params.get('create') !== '1' || params.has('prUrl')) return;
    setPanel('add');
    const next = new URLSearchParams(params);
    next.delete('create');
    setParams(next, { replace: true });
  }, [params, setParams]);

  return (
    <>
      <PageHeader title="PR 审查" onBack={goBack}
        meta={<span className="pl-2 text-[16px] font-semibold">审查列表 {auth?.connected && <span className="pl-1 text-[13px] font-normal text-token-muted">{total}</span>}</span>}
        actions={<>
          {auth?.connected && (
            <button type="button" className="flex min-w-11 items-center justify-center gap-2 px-1 text-[14px] text-token-secondary active:opacity-60"
              aria-label={`GitHub 账号 ${auth.login}`} aria-haspopup="dialog" onClick={() => setPanel('account')}>
              {auth.avatarUrl ? <img src={auth.avatarUrl} alt="" className="size-6 rounded-full" /> : <Github size={18} />}
              <span className="max-w-[22vw] truncate">{auth.login}</span>
            </button>
          )}
          {!slot && <button type="button" aria-label="添加 PR" className="grid min-w-11 place-items-center" onClick={() => setPanel('add')}><Plus size={19} /></button>}
        </>}
      />
      {slot && createPortal(
        <button type="button" className="mobile-create-trigger" aria-label="PR 审查快捷操作" aria-haspopup="dialog"
          aria-expanded={panel === 'menu'} onClick={() => setPanel('menu')}><span><Plus size={21} /></span></button>,
        slot,
      )}
      <MobileCreateSheet open={panel === 'menu'} onClose={close} title="PR 审查" items={[
        { key: 'add', label: '添加 PR', icon: <GitPullRequest size={17} />, onClick: () => setPanel('add') },
        { key: 'account', label: 'GitHub 账号', icon: <Github size={17} />, onClick: () => setPanel('account') },
      ]} />
      <MobileBottomSheet open={panel === 'account' || panel === 'add'} onClose={close}
        title={panel === 'account' ? 'GitHub 账号' : '添加 PR'}>
        <div data-tour-id="pr-review-sidebar" className="space-y-4 px-5 pb-5 [overflow-wrap:anywhere]">
          {error && <p role="alert" className="text-sm text-[color:var(--semantic-danger-text)]">{error}</p>}
          {panel === 'add' && auth?.connected ? <AddPrForm onAdded={close} /> : <GitHubConnectCard />}
        </div>
      </MobileBottomSheet>
    </>
  );
}
