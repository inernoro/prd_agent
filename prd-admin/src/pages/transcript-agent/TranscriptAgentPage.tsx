import { PageHeader } from '@/components/design/PageHeader';
import { useShallow } from 'zustand/react/shallow';
import { useEffect, useMemo, useRef, useState } from 'react';
import { useTranscriptStore } from '@/stores/transcriptStore';
import { TranscriptSidebar } from '@/components/transcript/TranscriptSidebar';
import { TranscriptEditor } from '@/components/transcript/TranscriptEditor';
import { GenerateDialog } from '@/components/transcript/GenerateDialog';
import type { TranscriptItem } from '@/services/contracts/transcriptAgent';

export default function TranscriptAgentPage() {
  const { items, templates, refreshItems, fetchTemplates } = useTranscriptStore(useShallow((s) => ({ items: s.items, templates: s.templates, refreshItems: s.refreshItems, fetchTemplates: s.fetchTemplates })));
  const [selectedItemId, setSelectedItemId] = useState<string | null>(null);
  const [generateItem, setGenerateItem] = useState<TranscriptItem | null>(null);
  const [selectedRunId, setSelectedRunId] = useState<string | null>(null);

  // Derive selectedItem from store (single source of truth)
  const selectedItem = useMemo(
    () => items.find(i => i.id === selectedItemId) ?? null,
    [items, selectedItemId],
  );

  useEffect(() => { fetchTemplates(); }, []);

  // Auto-poll pending/processing items — use ref to avoid dep on items
  const itemsRef = useRef(items);
  itemsRef.current = items;
  useEffect(() => {
    const timer = setInterval(() => {
      const pending = itemsRef.current.filter(
        i => i.transcribeStatus === 'pending' || i.transcribeStatus === 'processing',
      );
      if (pending.length > 0) refreshItems();
    }, 3000);
    return () => clearInterval(timer);
  }, [refreshItems]);

  return (
    <div className="h-full min-h-0 flex flex-col gap-4">
      <PageHeader title="录音转写" />
      <div className="grid min-h-0 flex-1 gap-8 lg:grid-cols-[260px_minmax(0,1fr)]">
        {/* 左侧：工作区+素材列表 */}
        <section className="flex min-h-0 flex-col overflow-hidden">
          <TranscriptSidebar
            selectedItemId={selectedItemId}
            selectedRunId={selectedRunId}
            onSelectItem={(item) => { setSelectedItemId(item?.id ?? null); setSelectedRunId(null); }}
            onGenerate={setGenerateItem}
            onSelectRun={(runId) => setSelectedRunId(runId)}
          />
        </section>

        {/* 右侧：编辑区 */}
        <section className="flex min-h-0 flex-col overflow-hidden">
          <TranscriptEditor
            item={selectedItem}
            selectedRunId={selectedRunId}
            onItemDeleted={() => { setSelectedItemId(null); setSelectedRunId(null); }}
            onCloseRun={() => setSelectedRunId(null)}
          />
        </section>
      </div>

      {/* Generate dialog */}
      {generateItem && (
        <GenerateDialog
          open={!!generateItem}
          onOpenChange={(open) => { if (!open) setGenerateItem(null); }}
          item={generateItem}
          templates={templates}
        />
      )}
    </div>
  );
}
