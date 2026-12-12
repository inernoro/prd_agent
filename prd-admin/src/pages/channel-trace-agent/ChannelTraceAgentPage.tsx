import { PageHeader } from '@/components/design/PageHeader';
import { useEffect, useState } from 'react';
import { useSearchParams } from 'react-router-dom';
import { BookOpen, Stethoscope, GitCompare, ListChecks } from 'lucide-react';
import { KnowledgeTab } from './KnowledgeTab';
import { CasesTab } from './CasesTab';
import { DiffTab } from './DiffTab';
import { ChecklistTab } from './ChecklistTab';

type Tab = 'knowledge' | 'cases' | 'checklist' | 'diff';

function parseTab(value: string | null): Tab | null {
  return value === 'knowledge' || value === 'cases' || value === 'checklist' || value === 'diff' ? value : null;
}

export function ChannelTraceAgentPage() {
  const [searchParams, setSearchParams] = useSearchParams();
  const [tab, setTab] = useState<Tab>(() => parseTab(searchParams.get('tab')) ?? 'knowledge');

  useEffect(() => {
    setTab(parseTab(searchParams.get('tab')) ?? 'knowledge');
  }, [searchParams]);

  const selectTab = (next: Tab) => {
    setTab(next);
    setSearchParams(
      (prev) => {
        const params = new URLSearchParams(prev);
        if (next === 'knowledge') {
          params.delete('tab');
        } else {
          params.set('tab', next);
        }
        return params;
      },
      { replace: true },
    );
  };

  return (
    <div className="flex h-full min-h-0 flex-col gap-4">
      <PageHeader
        title="商品溯源"
        tabs={[
          { key: 'knowledge', label: '业务知识', icon: <BookOpen size={14} /> },
          { key: 'cases', label: '问题排查', icon: <Stethoscope size={14} /> },
          { key: 'checklist', label: '排查清单', icon: <ListChecks size={14} /> },
          { key: 'diff', label: '代码对比', icon: <GitCompare size={14} /> },
        ]}
        activeTab={tab}
        onTabChange={(key) => selectTab(key as typeof tab)}
      />

      {/* 四个 Tab 全部常驻挂载，仅用 display 切换可见性，保证切走再切回时
          对话记录 / 输入框 / 流式结果等组件状态不被卸载清空。 */}
      <div className="flex-1 min-h-0 relative">
        <div className={tab === 'knowledge' ? 'h-full min-h-0' : 'hidden'}>
          <KnowledgeTab />
        </div>
        <div className={tab === 'cases' ? 'h-full min-h-0' : 'hidden'}>
          <CasesTab />
        </div>
        <div className={tab === 'checklist' ? 'h-full min-h-0' : 'hidden'}>
          <ChecklistTab />
        </div>
        <div className={tab === 'diff' ? 'h-full min-h-0' : 'hidden'}>
          <DiffTab />
        </div>
      </div>
    </div>
  );
}
