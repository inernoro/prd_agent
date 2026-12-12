import '../../pages/cds-settings/account-settings.css';
import { LoadingWaitHint } from './ContentLoading';

export const AGENT_KEY_ROW_GRID = 'lg:grid lg:grid-cols-[minmax(0,1.5fr)_minmax(0,1fr)_6.5rem_8.5rem_7.5rem] lg:gap-x-4';

export function AgentKeyListSkeleton(): JSX.Element {
  return <div role="status" aria-label="读取 Key 列表" aria-busy="true" data-agent-key-list-skeleton>
    <div className="hidden border-b border-border px-2 pb-2 lg:block" aria-hidden="true">
      <div className={AGENT_KEY_ROW_GRID}>
        {[0, 1, 2, 3].map(column => <div key={column} className="cds-loading-skeleton-line h-3 w-16 max-w-full" />)}
      </div>
    </div>
    {[0, 1, 2].map(row => <div className={`flex min-h-16 flex-wrap items-center gap-3 border-b border-border px-2 py-3 ${AGENT_KEY_ROW_GRID}`}
      aria-hidden="true" key={row}>
      <div className="min-w-0 basis-full space-y-2">
        <div className="cds-loading-skeleton-line h-4 w-32 max-w-full" />
        <div className="cds-loading-skeleton-line h-3 w-24 max-w-full" />
      </div>
      <div className="cds-loading-skeleton-line h-3 w-24 max-w-full" />
      <div className="cds-loading-skeleton-line hidden h-3 w-16 lg:block" />
      <div className="cds-loading-skeleton-line h-3 w-16" />
    </div>)}
    <LoadingWaitHint label="读取 Key 列表" />
  </div>;
}

export function AgentKeySettingsSkeleton(): JSX.Element {
  return <div className="space-y-4" data-settings-content-skeleton>
    <div className="flex min-h-10 items-center justify-between gap-3" aria-hidden="true">
      <div className="min-w-0 space-y-2">
        <div className="cds-loading-skeleton-line h-4 w-24" />
        <div className="cds-loading-skeleton-line h-3 w-40 max-w-full" />
      </div>
      <div className="cds-loading-skeleton-panel h-[3.25rem] w-28 shrink-0 rounded-md lg:h-10" />
    </div>
    <div className="space-y-3">
      <div className="flex flex-wrap items-center gap-2" aria-hidden="true">
        <div className="cds-loading-skeleton-panel h-[3.25rem] w-36 rounded-md lg:h-10" />
        <div className="cds-loading-skeleton-panel h-[3.25rem] min-w-0 flex-1 basis-48 rounded-md lg:h-10" />
        <div className="cds-loading-skeleton-panel h-[3.25rem] min-w-0 flex-1 basis-36 rounded-md lg:h-10 lg:max-w-[12rem]" />
        <div className="cds-loading-skeleton-panel h-[3.25rem] min-w-0 flex-1 basis-32 rounded-md lg:h-10 lg:max-w-[11rem]" />
        <div className="cds-loading-skeleton-panel size-[3.25rem] rounded-md lg:size-10" />
      </div>
      <AgentKeyListSkeleton />
    </div>
  </div>;
}

export function AccountMembersSkeleton(): JSX.Element {
  return <div role="status" aria-label="读取成员" aria-busy="true" data-account-members-skeleton>
    <div className="mb-4 grid grid-cols-2 gap-2 sm:grid-cols-3 xl:grid-cols-5" aria-hidden="true">
      {[0, 1, 2, 3, 4].map(tile => <div className="rounded-lg border border-border bg-card p-3 space-y-2" key={tile}>
        <div className="cds-loading-skeleton-line h-3 w-20 max-w-full" />
        <div className="cds-loading-skeleton-line h-5 w-12 max-w-full" />
      </div>)}
    </div>
    <div className="rounded-lg border border-border bg-card p-3 sm:p-4" aria-hidden="true">
      <div className="account-member-filter mb-3 flex flex-wrap items-center gap-2">
        <div className="cds-loading-skeleton-panel h-10 w-full rounded-md sm:w-64" />
        <div className="cds-loading-skeleton-panel h-10 w-24 rounded-md" />
        <div className="cds-loading-skeleton-panel h-10 w-24 rounded-md" />
      </div>
      <div className="overflow-hidden rounded-lg border border-border">
        {[0, 1, 2].map(row => <div className="account-members-grid min-h-12 items-center border-b border-border px-3 py-3 last:border-b-0" key={row}>
          <div className="min-w-0 space-y-2">
            <div className="cds-loading-skeleton-line h-3.5 w-24 max-w-full" />
            <div className="cds-loading-skeleton-line h-3 w-16 max-w-full" />
          </div>
          <div className="account-member-desktop cds-loading-skeleton-line h-3 w-16 max-w-full" />
          <div className="account-member-desktop cds-loading-skeleton-line h-3 w-20 max-w-full" />
          <div className="cds-loading-skeleton-line h-3 w-12 max-w-full" />
          <div className="account-member-desktop cds-loading-skeleton-line h-3 w-20 max-w-full" />
        </div>)}
      </div>
    </div>
    <LoadingWaitHint label="读取成员" />
  </div>;
}

export function AccountSettingsSkeleton(): JSX.Element {
  return <div className="space-y-5" data-settings-content-skeleton>
    <div className="account-access-view-select" aria-hidden="true">
      <div className="cds-loading-skeleton-panel h-[3.25rem] w-full rounded-md" />
    </div>
    <div className="space-y-3">
      <div className="flex min-h-8 flex-wrap items-start justify-between gap-3" aria-hidden="true">
        <div className="cds-loading-skeleton-line h-5 w-24" />
        <div className="cds-loading-skeleton-panel h-8 w-24 rounded-md" />
      </div>
      <div className="cds-loading-skeleton-line h-3 w-96 max-w-full" aria-hidden="true" />
      <AccountMembersSkeleton />
    </div>
  </div>;
}

export function MyAccountSkeleton(): JSX.Element {
  return <div className="space-y-6" role="status" aria-label="读取我的账号" aria-busy="true" data-settings-content-skeleton data-my-account-skeleton>
    <div className="space-y-3 border-b border-border pb-5" aria-hidden="true">
      <div className="cds-loading-skeleton-line h-5 w-24" />
      <div className="flex min-w-0 flex-wrap items-start gap-3 rounded-lg border border-border bg-card p-4">
        <div className="cds-loading-skeleton-panel size-10 shrink-0 rounded-full" />
        <div className="min-w-0 space-y-2">
          <div className="cds-loading-skeleton-line h-4 w-28 max-w-full" />
          <div className="cds-loading-skeleton-line h-3 w-20 max-w-full" />
          <div className="cds-loading-skeleton-line h-3 w-32 max-w-full" />
        </div>
      </div>
    </div>
    <div className="space-y-3" aria-hidden="true">
      <div className="cds-loading-skeleton-line h-5 w-20" />
      <div className="divide-y divide-border rounded-lg border border-border bg-card px-4">
        {[0, 1, 2].map(row => <div className="space-y-2 py-3" key={row}>
          <div className="cds-loading-skeleton-line h-4 w-24 max-w-full" />
          <div className="cds-loading-skeleton-line h-3 w-36 max-w-full" />
        </div>)}
      </div>
    </div>
    <LoadingWaitHint label="读取我的账号" />
  </div>;
}
