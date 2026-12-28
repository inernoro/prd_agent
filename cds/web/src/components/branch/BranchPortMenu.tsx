import { useState } from 'react';
import { ChevronDown, ChevronRight } from 'lucide-react';
import { ResourceIcon, resourceStatusLabel, type BranchResourceCard } from '@/lib/resources';

/** Port presence alone says nothing about liveness. Keep errors and transitions visible. */
export function BranchPortMenu({ applications, shared, onSelect }: {
  applications: BranchResourceCard[];
  shared: BranchResourceCard[];
  onSelect: (resource: BranchResourceCard) => void;
}) {
  const [expanded, setExpanded] = useState(false);
  const inactive = shared.filter(r => r.status === 'stopped' || r.status === 'idle');
  const summary = (rows: BranchResourceCard[]) => `运行中 ${rows.filter(r => r.status === 'running').length}/${rows.length}`;
  const renderPort = (resource: BranchResourceCard) => {
    const { id, runtime, serviceName, status, port, source } = resource;
    const state = resourceStatusLabel(status);
    const name = serviceName || runtime;
    const showKind = source === 'infra' && name !== runtime && !name.toLowerCase().includes(runtime.toLowerCase());
    const fullName = showKind ? `${runtime} · ${name}` : name;
    const label = `${source === 'infra' ? '项目共享' : '本分支'} · ${fullName} :${port} · ${state}`;
    return (
      <button
        key={id} type="button" role="menuitem" data-port-group={source} data-port-state={status}
        className="flex min-h-8 w-full min-w-0 items-center gap-2 rounded px-1.5 text-left text-xs text-foreground hover:bg-muted focus-visible:bg-muted focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-inset focus-visible:ring-primary"
        aria-label={label} title={`${label}\n点击打开资源面板`} onClick={() => onSelect(resource)}
      >
        <ResourceIcon resource={resource} className="h-3.5 w-3.5 shrink-0" />
        <span className="min-w-0 flex-1 truncate font-medium">{fullName}</span>
        <span className="shrink-0 font-mono tabular-nums text-muted-foreground">:{port}</span>
        <span className={`flex shrink-0 items-center gap-1 ${status === 'error' ? 'font-semibold text-destructive' : status === 'running' ? 'text-foreground' : 'text-muted-foreground'}`}>
          {status === 'running' && <span aria-hidden className="size-1.5 rounded-full bg-ok" />}
          {state}
        </span>
      </button>
    );
  };
  return (
    <div className="min-w-0 rounded-md border border-[hsl(var(--hairline-strong))] bg-[hsl(var(--surface-raised))] p-1.5 shadow-2xl">
      {applications.length > 0 && (
        <div role="group" aria-label="本分支服务">
          <div className="flex items-center justify-between px-1.5 py-1 text-xs font-medium text-muted-foreground">
            <span>本分支服务</span><span className="tabular-nums">{summary(applications)}</span>
          </div>
          {applications.map(renderPort)}
        </div>
      )}
      {shared.length > 0 && (
        <div role="group" aria-label="项目共享设施" className={applications.length ? 'mt-1 border-t border-[hsl(var(--hairline))] pt-1' : ''}>
          <div className="flex items-center justify-between px-1.5 py-1 text-xs font-medium text-muted-foreground">
            <span>项目共享设施</span><span className="tabular-nums">{summary(shared)}</span>
          </div>
          {shared.filter(r => r.status !== 'stopped' && r.status !== 'idle').map(renderPort)}
          {inactive.length > 0 && (
            <>
              <button type="button" role="menuitem" aria-expanded={expanded} data-inactive-ports
                className="flex min-h-8 w-full items-center gap-1.5 rounded px-1.5 text-xs text-muted-foreground hover:bg-muted focus-visible:bg-muted"
                onClick={() => setExpanded(v => !v)}>
                {expanded ? <ChevronDown aria-hidden className="h-3.5 w-3.5" /> : <ChevronRight aria-hidden className="h-3.5 w-3.5" />}
                未运行的共享设施 · {inactive.length}
              </button>
              {expanded && inactive.map(renderPort)}
            </>
          )}
        </div>
      )}
    </div>
  );
}
