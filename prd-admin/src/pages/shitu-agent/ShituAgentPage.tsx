import { Button } from '@/components/design/Button';
import { PageHeader } from '@/components/design/PageHeader';
import { SegmentPills } from '@/components/design/SegmentPills';
import { useEffect, useMemo, useState } from 'react';
import {
  AlertCircle, Heart, AlertTriangle, FileText, Award,
  HelpCircle,
} from 'lucide-react';
import { getShituMeta } from '@/services';
import type { ShituCategoryKey, ShituMeta, ShituTabMeta } from '@/services';
import { MapSectionLoader } from '@/components/ui/VideoLoader';
import { ShituQaTab } from './ShituQaTab';
import { ShituKnowledgePanel } from './ShituKnowledgePanel';
import { ShituHelpDrawer } from './ShituHelpDrawer';

type SubView = 'qa' | 'knowledge';

const CATEGORY_ICONS: Record<ShituCategoryKey, React.ReactNode> = {
  culture: <Heart className="w-4 h-4" />,
  incident: <AlertTriangle className="w-4 h-4" />,
  policy: <FileText className="w-4 h-4" />,
  award: <Award className="w-4 h-4" />,
};

export function ShituAgentPage() {
  const [meta, setMeta] = useState<ShituMeta | null>(null);
  const [metaLoading, setMetaLoading] = useState(true);
  const [metaError, setMetaError] = useState<string | null>(null);
  const [categoryKey, setCategoryKey] = useState<ShituCategoryKey>('culture');
  const [subView, setSubView] = useState<SubView>('qa');
  const [activeModel, setActiveModel] = useState<{ name?: string; platform?: string } | null>(null);
  const [helpOpen, setHelpOpen] = useState(false);

  useEffect(() => {
    let cancelled = false;
    (async () => {
      setMetaLoading(true);
      const res = await getShituMeta();
      if (cancelled) return;
      if (res.success && res.data) {
        setMeta(res.data);
        setMetaError(null);
        if (res.data.tabs.length > 0) {
          setCategoryKey(res.data.tabs[0].key);
        }
      } else {
        setMetaError(res.error?.message || '元数据加载失败');
      }
      setMetaLoading(false);
    })();
    return () => { cancelled = true; };
  }, []);

  const activeTab = useMemo(
    () => meta?.tabs.find((t) => t.key === categoryKey) ?? meta?.tabs[0] ?? null,
    [meta, categoryKey],
  );

  const handleCategoryChange = (key: string) => {
    setCategoryKey(key as ShituCategoryKey);
    setActiveModel(null);
  };

  const categoryTabs = (meta?.tabs ?? []).map((t: ShituTabMeta) => ({
    key: t.key,
    label: t.label,
    icon: CATEGORY_ICONS[t.key],
  }));

  return (
    <div className="flex h-full min-h-0 flex-col gap-4 overflow-hidden">
      <PageHeader
        title="识途"
        tabs={categoryTabs}
        activeTab={categoryKey}
        onTabChange={handleCategoryChange}
        description="新人文化与制度问答"
        actions={(
          <>
            <SegmentPills ariaLabel="查看方式" options={[{ value: 'qa', label: '问答' }, { value: 'knowledge', label: '知识库' }]} value={subView} onChange={(value) => setSubView(value as SubView)} />
            <Button size="sm" onClick={() => setHelpOpen(true)}><HelpCircle size={14} />使用帮助</Button>
          </>
        )}
      />
      {activeModel?.name && (
        <p className="shrink-0 text-[12px] text-token-muted">{activeModel.name}{activeModel.platform ? ` · ${activeModel.platform}` : ''}</p>
      )}

      <div className="flex-1 min-h-0 flex flex-col">
        {metaLoading ? (
          <div className="flex-1 flex items-center justify-center">
            <MapSectionLoader />
          </div>
        ) : metaError ? (
          <div className="flex-1 flex items-center justify-center">
            <div className="text-center text-sm text-[color:var(--accent-fg-danger)] flex items-center gap-2">
              <AlertCircle className="w-4 h-4" />
              元数据加载失败：{metaError}
            </div>
          </div>
        ) : activeTab ? (
          subView === 'qa' ? (
            <ShituQaTab
              key={categoryKey}
              categoryKey={activeTab.key}
              categoryLabel={activeTab.label}
              storeId={activeTab.storeId}
              exampleQuestions={activeTab.exampleQuestions}
              onModelChange={setActiveModel}
            />
          ) : (
            <ShituKnowledgePanel
              key={`kb-${categoryKey}`}
              storeId={activeTab.storeId}
              canWrite={meta?.canManageKnowledge ?? false}
              categoryLabel={activeTab.label}
            />
          )
        ) : null}
      </div>

      <ShituHelpDrawer open={helpOpen} onClose={() => setHelpOpen(false)} />
    </div>
  );
}
