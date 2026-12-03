import { PageHeader } from '@/components/design/PageHeader';
import { EmptyState, ListRow } from '@/components/design/ListPage';
import { Button } from '@/components/design/Button';
import { useCallback, useEffect, useState } from 'react';
import { useNavigate } from 'react-router-dom';
import { Mic, Plus, Trash2, } from 'lucide-react';
import { speechAgentApi } from '@/services/real/speechAgent';
import type { SpeechDeck } from '@/services/contracts/speechAgent';
import { MapSectionLoader, MapSpinner } from '@/components/ui/VideoLoader';

const STATUS_LABEL: Record<SpeechDeck['status'], { label: string; color: string }> = {
  draft: { label: '草稿', color: 'text-token-secondary' },
  generating: { label: '生成中', color: 'text-[color:var(--accent-fg-amber)]' },
  ready: { label: '已就绪', color: 'text-[color:var(--accent-fg-emerald)]' },
  failed: { label: '失败', color: 'text-rose-400' },
};

export default function SpeechAgentListPage() {
  const navigate = useNavigate();
  const [items, setItems] = useState<SpeechDeck[]>([]);
  const [loading, setLoading] = useState(true);

  const load = useCallback(async () => {
    setLoading(true);
    try {
      const res = await speechAgentApi.listDecks(1, 50);
      if (res.success && res.data) setItems(res.data.items);
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => { load(); }, [load]);

  const handleDelete = useCallback(async (deckId: string, title: string) => {
    if (!confirm(`确认删除「${title}」？此操作不可撤销。`)) return;
    const res = await speechAgentApi.deleteDeck(deckId);
    if (res.success) {
      setItems((prev) => prev.filter((it) => it.id !== deckId));
    }
  }, []);

  const create = () => navigate('/speech-agent/new');

  return (
    <div className="flex h-full min-h-0 flex-col gap-4">
      <PageHeader title="演讲" description="把一段长文拆成思维导图大纲，一节一图，直接上台讲" actions={<Button size="sm" variant="primary" onClick={create}><Plus size={14} />新建演讲</Button>} />
      <div className="flex min-h-0 flex-1 flex-col overflow-y-auto" style={{ overscrollBehavior: 'contain' }}>
        {loading ? <MapSectionLoader text="加载中…" /> : items.length === 0 ? (
          <EmptyState icon={<Mic size={28} />} title="还没有演讲" description="粘贴一段文章、报告或笔记，AI 会把它拆成一节一图的演讲大纲。" action={<Button size="sm" variant="primary" onClick={create}><Plus size={14} />新建演讲</Button>} />
        ) : items.map((d) => <DeckCard key={d.id} deck={d} onOpen={() => navigate(`/speech-agent/${d.id}`)} onDelete={() => handleDelete(d.id, d.title)} />)}
      </div>
    </div>
  );
}

function DeckCard({
  deck,
  onOpen,
  onDelete,
}: {
  deck: SpeechDeck;
  onOpen: () => void;
  onDelete: () => void;
}) {
  const meta = STATUS_LABEL[deck.status] ?? STATUS_LABEL.draft;
  return (
    <div className="flex items-center">
      <ListRow
        title={deck.title || '未命名'}
        meta={[deck.audience && `受众 ${deck.audience}`, deck.style, deck.depth, `${deck.nodeCount} 个节点`]}
        trailing={(
          <>
            <span className={`inline-flex items-center gap-1.5 ${meta.color}`}>{deck.status === 'generating' && <MapSpinner size={12} />}{meta.label}</span>
            <span className="tabular-nums text-token-muted">{new Date(deck.updatedAt).toLocaleDateString('zh-CN', { month: 'numeric', day: 'numeric' })}</span>
          </>
        )}
        onClick={onOpen}
      />
      <Button size="xs" variant="ghost" onClick={onDelete} aria-label={`删除 ${deck.title || '未命名'}`} title="删除"><Trash2 size={14} /></Button>
    </div>
  );
}
