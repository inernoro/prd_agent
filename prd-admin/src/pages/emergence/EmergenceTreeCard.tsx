import { GlassCard } from '@/components/design/GlassCard';
import { RelativeTime } from '@/components/ui/RelativeTime';

export interface TreeSummary {
  id: string;
  title: string;
  description?: string;
  nodeCount: number;
  updatedAt: string;
}

export function EmergenceTreeCard({ tree, onOpen }: { tree: TreeSummary; onOpen: (id: string) => void }) {
  return (
    <GlassCard interactive className="flex min-h-[132px] flex-col" onClick={() => onOpen(tree.id)}>
      <h3 className="line-clamp-2 text-[15px] font-semibold leading-6 text-token-primary">{tree.title}</h3>
      {tree.description && <p className="mt-1 line-clamp-2 text-[13px] leading-5 text-token-muted">{tree.description}</p>}
      <p className="mt-auto flex items-center justify-between pt-4 text-[12px] text-token-muted">
        <span>{tree.nodeCount} 个想法</span>
        <RelativeTime value={tree.updatedAt} refreshIntervalMs={0} />
      </p>
    </GlassCard>
  );
}
