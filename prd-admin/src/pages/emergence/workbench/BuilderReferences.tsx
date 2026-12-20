import { useEffect, useState } from 'react';
import { ArrowLeft, BookOpen, Paperclip, Sparkles, X } from 'lucide-react';
import { Button } from '@/components/design/Button';
import { EmptyState, ListRow, SearchField } from '@/components/design/ListPage';
import { SegmentPills } from '@/components/design/SegmentPills';
import { ResponsiveDialog } from '@/components/ui/ResponsiveDialog';
import { MapSpinner } from '@/components/ui/VideoLoader';
import { hasEffectivePermission } from '@/lib/permissionAccess';
import { listToolboxItems } from '@/services/real/aiToolbox';
import { getDocumentContent, listRecentDocumentEntries, listReprocessAgents } from '@/services/real/documentStore';
import { searchKnowledge } from '@/services/real/knowledgeAsk';
import { listMarketplaceSkillsReal } from '@/services/real/marketplaceSkills';
import { useAuthStore } from '@/stores/authStore';
import { prepareReference, type BuilderReference } from './builderReferenceText';

export { formatBuilderReferences, type BuilderReference } from './builderReferenceText';

type Kind = BuilderReference['kind'];
type Props = {
  value: BuilderReference[];
  onChange: (next: BuilderReference[]) => void;
  disabled: boolean;
};
type Source = { id: string; name: string; source: string; guide?: string };
type Results = { items: Source[]; more?: boolean; error?: string };

async function documents(query: string, page: number, signal: AbortSignal): Promise<Results> {
  if (!query) {
    const res = await listRecentDocumentEntries(40);
    if (!res.success) throw new Error();
    return { items: res.data.items.map(d => ({ id: d.id, name: d.title, source: d.storeName })) };
  }
  const res = await searchKnowledge({ scope: 'all', query, page }, signal);
  if (!res.success) throw new Error();
  return {
    items: res.data.items.map(d => ({ id: d.entryId, name: d.title, source: d.storeName })),
    more: res.data.hasMore,
  };
}

// 只看我创建的技能。市场只取我上传的技能说明，不下载包、不执行技能。
async function skills(userId: string, canRead: boolean, canChat: boolean): Promise<Results> {
  const [personal, toolbox, market] = await Promise.all([
    canRead ? listReprocessAgents().catch(() => null) : null,
    canChat ? listToolboxItems().catch(() => null) : null,
    listMarketplaceSkillsReal({ scope: 'mine' }).catch(() => null),
  ]);
  const items: Source[] = [];
  if (personal?.success) for (const a of personal.data.items) {
    if (a.isOwn && a.visibility === 'personal' && a.systemPrompt?.trim()) {
      items.push({ id: 'personal:' + a.id, name: a.label, source: '个人技能', guide: a.systemPrompt });
    }
  }
  if (toolbox?.success) for (const t of toolbox.data.items) {
    if (t.createdByUserId === userId && t.systemPrompt?.trim()) {
      items.push({ id: 'tool:' + t.id, name: t.name, source: '我的百宝箱', guide: t.systemPrompt });
    }
  }
  if (market?.success) for (const m of market.data.items) {
    if (m.ownerUserId === userId && m.hasSkillMd && m.kind !== 'bundle' && m.description?.trim()) {
      items.push({ id: 'market:' + m.id, name: m.title, source: '我上传的技能说明', guide: m.description });
    }
  }
  const failed = (canRead && !personal?.success) || (canChat && !toolbox?.success) || !market?.success;
  return { items, error: failed ? '部分技能未能读取' : undefined };
}

function ReferencePicker({ value, onChange, userId, canRead, canChat, close }: Omit<Props, 'disabled'> & {
  userId: string; canRead: boolean; canChat: boolean; close: () => void;
}) {
  const [kind, setKind] = useState<Kind>(canRead ? 'knowledge' : 'skill');
  const [query, setQuery] = useState('');
  const [page, setPage] = useState(1);
  const [retry, setRetry] = useState(0);
  const [results, setResults] = useState<Results>();
  const [source, setSource] = useState<Source>();
  const [draft, setDraft] = useState<{ item?: BuilderReference; error?: string }>();
  const term = query.trim();
  const keyword = kind === 'knowledge' ? term : '';

  useEffect(() => {
    const controller = new AbortController();
    setResults(undefined);
    const timer = window.setTimeout(async () => {
      try {
        const found = kind === 'knowledge'
          ? await documents(keyword, page, controller.signal)
          : await skills(userId, canRead, canChat);
        if (!controller.signal.aborted) setResults(found);
      } catch {
        if (!controller.signal.aborted) setResults({ items: [], error: '暂时无法读取列表' });
      }
    }, keyword && page === 1 ? 260 : 0);
    return () => { controller.abort(); window.clearTimeout(timer); };
  }, [kind, keyword, page, userId, canRead, canChat, retry]);

  useEffect(() => {
    if (!source) return;
    let active = true;
    async function preview(row: Source) {
      try {
        let text = row.guide;
        if (kind === 'knowledge') {
          const res = await getDocumentContent(row.id);
          if (!res.success || res.data.entryId !== row.id) throw new Error();
          text = res.data.content ?? '';
        }
        if (!active) return;
        const title = [row.source, row.name].filter(Boolean).join(' · ');
        setDraft(prepareReference(value, { id: row.id, kind, title, text: text ?? '' }, term));
      } catch {
        if (active) setDraft({ error: '未能读取正文，请返回重试或另选一条。' });
      }
    }
    void preview(source);
    return () => { active = false; };
  }, [source, kind, term, value]);

  const rows = results?.items.filter(row =>
    kind === 'knowledge' || row.name.toLowerCase().includes(term.toLowerCase()));
  const waiting = <div role="status" className="flex items-center justify-center gap-2 py-12 text-sm text-token-secondary">
    <MapSpinner size={16} />{source ? '正在读取正文' : '正在查找'}
  </div>;
  const selected = draft?.item;
  return <ResponsiveDialog open onOpenChange={open => { if (!open) close(); }}
    title={source ? '确认摘录' : '添加参考'}
    description={source ? '请确认没有敏感信息。加入后，摘录会随本节点下次任务发送。' : '仅将选中的摘录随当前节点的下一次任务发给开发智能体。'}
    content={<div className="flex min-h-0 flex-col gap-3" style={{ height: 'min(420px, 54dvh)' }}>
      {source ? <>
        {!draft ? waiting : selected ? <>
          <h3 className="break-words text-sm font-medium text-token-primary">{selected.title}</h3>
          <p className="min-h-0 flex-1 overflow-auto whitespace-pre-wrap break-words text-sm leading-6 text-token-secondary">{selected.text}</p>
        </> : <EmptyState title={draft.error ?? '请选择其他参考'} />}
      </> : <>
        {canRead && <SegmentPills<Kind> ariaLabel="参考来源" value={kind} options={[
          { label: '知识库', value: 'knowledge', icon: <BookOpen size={15} /> },
          { label: '我的技能', value: 'skill', icon: <Sparkles size={15} /> },
        ]} onChange={next => { if (next !== kind) { setKind(next); setQuery(''); setPage(1); } }} />}
        <SearchField className="sm:w-full" value={query} onChange={next => { setQuery(next.slice(0, 120)); setPage(1); }}
          placeholder={kind === 'knowledge' ? '搜索有权阅读的文档' : '搜索我的技能'} />
        <div key={kind + page + keyword} className="min-h-0 flex-1 overflow-auto">
          {results?.error && <div className="flex items-center justify-between text-sm text-token-secondary" role="alert">
            {results.error}<Button size="sm" onClick={() => setRetry(n => n + 1)}>重试</Button>
          </div>}
          {!rows ? waiting : rows.length ? rows.map(row => {
            const added = value.some(item => item.kind === kind && item.id === row.id);
            return <ListRow key={row.id} title={row.name} meta={[row.source]} trailing={added ? '已加入' : undefined}
              onClick={added ? undefined : () => { setDraft(undefined); setSource(row); }} />;
          }) : !results?.error && <EmptyState title={term ? '没有符合的结果' : kind === 'knowledge' ? '暂无最近文档' : '还没有可引用的个人技能'}
            description={term ? '换个关键词试试' : kind === 'knowledge' ? '输入关键词查找其他文档' : '可以直接继续当前任务'} />}
        </div>
        {(page > 1 || results?.more) && <div className="flex items-center justify-between text-xs text-token-muted">
          <Button size="sm" variant="ghost" disabled={page === 1 || !results} onClick={() => setPage(page - 1)}>上一页</Button>
          第 {page} 页
          <Button size="sm" variant="ghost" disabled={!results?.more} onClick={() => setPage(page + 1)}>下一页</Button>
        </div>}
      </>}
    </div>}
    actions={source && <>
      <Button variant="ghost" onClick={() => setSource(undefined)}><ArrowLeft size={15} />返回</Button>
      <Button variant="primary" disabled={!selected} onClick={() => {
        if (selected) { onChange([...value, selected]); close(); }
      }}>加入本次</Button>
    </>} />;
}

export function BuilderReferences({ value, onChange, disabled }: Props) {
  const [open, setOpen] = useState(false);
  const userId = useAuthStore(s => s.user?.userId);
  const canRead = useAuthStore(s => hasEffectivePermission(s.permissions, 'document-store.read', s.isRoot));
  const canChat = useAuthStore(s => hasEffectivePermission(s.permissions, 'ai-toolbox.use', s.isRoot));
  useEffect(() => { setOpen(false); }, [userId, disabled, canRead, canChat]);
  return <section aria-label="本次任务参考" className="flex min-w-0 flex-wrap items-center gap-1">
    <Button size="sm" variant="ghost" className="!ml-0" disabled={disabled || !userId} onClick={() => setOpen(true)}>
      <Paperclip size={15} />{canRead ? '知识库与技能' : '我的技能'}
    </Button>
    {value.map(item => <Button key={item.kind + item.id} size="sm" disabled={disabled} className="!ml-0 max-w-full"
      aria-label={'移除' + item.title} title={'移除' + item.title} onClick={() => onChange(value.filter(v => v !== item))}>
      {item.kind === 'knowledge' ? <BookOpen size={14} /> : <Sparkles size={14} />}
      <span className="max-w-44 truncate">{item.title}</span><X size={14} />
    </Button>)}
    {open && !disabled && userId && <ReferencePicker value={value} onChange={onChange} close={() => setOpen(false)}
      userId={userId} canRead={canRead} canChat={canChat} />}
  </section>;
}
