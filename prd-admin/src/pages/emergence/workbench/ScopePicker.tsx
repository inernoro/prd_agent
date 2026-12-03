import { useCallback, useEffect, useRef, useState } from 'react';
import { ArrowRight, Check, ChevronRight, Library, Plus, Search } from 'lucide-react';
import { Button } from '@/components/design/Button';
import { ResponsiveDialog } from '@/components/ui/ResponsiveDialog';
import { MapSectionLoader, MapSpinner } from '@/components/ui/VideoLoader';
import type { DocumentStoreWithPreview } from '@/services/contracts/documentStore';
import { listDocumentStoresWithPreview, listKnowledgeEntriesPaged } from '@/services/real/documentStore';
import { toast } from '@/lib/toast';
import { useSession, useWorkbench } from './store';

type Entry = { id: string; title: string; summary?: string };
type Page = { items: Entry[]; total: number; loading: boolean; error?: string };
/** 和服务端一次最多放的份数一致 */
const MAX = 30;

/** 圈定范围：整个知识库，或者勾几篇。已经在范围里的勾着，不能在这里拿走，拿走在输入框上面点叉 */
export function ScopePicker({ onClose }: { onClose: () => void }) {
  const session = useSession();
  const addMaterials = useWorkbench(s => s.addMaterials);
  const inScope = new Set(session.materials.flatMap(m => m.entryId ? [m.entryId] : []));
  const [stores, setStores] = useState<DocumentStoreWithPreview[]>();
  const [error, setError] = useState('');
  const [open, setOpen] = useState<string>();
  const [pages, setPages] = useState<Record<string, Page>>({});
  const [picked, setPicked] = useState<Entry[]>([]);
  const [query, setQuery] = useState('');
  const [keyword, setKeyword] = useState('');
  const [saving, setSaving] = useState(false);
  const asked = useRef(0);

  useEffect(() => {
    let alive = true;
    void Promise.all([listDocumentStoresWithPreview(1, 200), listDocumentStoresWithPreview(1, 200, { scope: 'team' })]).then(([mine, team]) => {
      if (!alive) return;
      if (!mine.success && !team.success) return setError(mine.error?.message ?? '知识库暂时读不到，请稍后再试');
      const all = [...(mine.success ? mine.data.items : []), ...(team.success ? team.data.items : [])];
      const unique = [...new Map(all.map(s => [s.id, s])).values()].filter(s => s.documentCount > 0);
      setStores(unique);
      if (unique.length) setOpen(current => current ?? unique[0].id);
    });
    return () => { alive = false; };
  }, []);
  useEffect(() => { const timer = window.setTimeout(() => setKeyword(query.trim()), 260); return () => window.clearTimeout(timer); }, [query]);

  const load = useCallback(async (storeId: string, word: string, page = 1) => {
    const turn = word ? asked.current : 0;
    setPages(all => ({ ...all, [storeId]: { items: page > 1 ? all[storeId]?.items ?? [] : [], total: all[storeId]?.total ?? 0, loading: true } }));
    const result = await listKnowledgeEntriesPaged(storeId, { page, pageSize: 30, keyword: word || undefined });
    if (word && turn !== asked.current) return;
    setPages(all => ({
      ...all, [storeId]: result.success
        ? { items: [...(page > 1 ? all[storeId]?.items ?? [] : []), ...result.data.items], total: result.data.total, loading: false }
        : { items: [], total: 0, loading: false, error: result.error?.message ?? '这个库暂时读不到' },
    }));
  }, []);
  /* 查找时把每个库都问一遍；不查找时只读打开的那个 */
  useEffect(() => {
    if (!stores) return;
    asked.current += 1;
    setPages({});
    if (keyword) stores.slice(0, 40).forEach(s => void load(s.id, keyword));
    else if (open) void load(open, '');
    // open 变化由点开那一下自己读，不在这里重复
  }, [stores, keyword, load]); // eslint-disable-line react-hooks/exhaustive-deps

  const has = (id: string) => inScope.has(id) || picked.some(p => p.id === id);
  const room = MAX - session.materials.filter(m => m.entryId || m.kind === 'upload').length;
  const toggle = (entry: Entry) => {
    if (inScope.has(entry.id)) return;
    if (picked.some(p => p.id === entry.id)) return setPicked(list => list.filter(p => p.id !== entry.id));
    if (picked.length >= room) return toast.info(`一次最多放 ${MAX} 份材料`);
    setPicked(list => [...list, entry]);
  };
  const toggleStore = async (store: DocumentStoreWithPreview) => {
    const result = await listKnowledgeEntriesPaged(store.id, { page: 1, pageSize: 100 });
    if (!result.success) return toast.error(result.error?.message ?? '这个库暂时读不到');
    const fresh = result.data.items.filter(x => !inScope.has(x.id)), ids = new Set(fresh.map(x => x.id));
    if (fresh.length && fresh.every(x => picked.some(p => p.id === x.id))) return setPicked(list => list.filter(p => !ids.has(p.id)));
    const next = [...picked, ...fresh.filter(x => !picked.some(p => p.id === x.id))];
    if (next.length > room) toast.info(`一次最多放 ${MAX} 份材料`, `「${store.name}」先放进最近更新的几篇`);
    setPicked(next.slice(0, room));
  };
  const apply = async () => {
    setSaving(true);
    const done = await addMaterials(picked.map(p => p.id));
    setSaving(false);
    if (done) onClose();
  };
  const shown = (stores ?? []).filter(s => !keyword || s.name.includes(keyword) || (pages[s.id]?.items.length ?? 0) > 0 || pages[s.id]?.loading);

  return <ResponsiveDialog open onOpenChange={next => { if (!next) onClose(); }} title="选择材料" maxWidth={600} mobileHeight="full" content={
    <div className="emw-picker">
      <label className="emw-search"><Search size={16} aria-hidden /><span className="sr-only">查找</span><input value={query} onChange={e => setQuery(e.target.value)} placeholder="查找知识库或文章" /></label>
      <div className="emw-picker-list">
        {error && <p role="alert">{error}</p>}
        {!stores && !error && <MapSectionLoader text="正在读取知识库" />}
        {shown.map(store => {
          const page = pages[store.id], expanded = Boolean(keyword) || open === store.id;
          return <section key={store.id} data-testid="picker-store">
            <header>
              <button type="button" aria-expanded={expanded} onClick={() => { const next = open === store.id ? undefined : store.id; setOpen(next); if (next && !pages[next]) void load(next, ''); }}>
                <ChevronRight size={15} aria-hidden data-open={expanded || undefined} /><Library size={15} aria-hidden /><strong>{store.name}</strong>{store.ownerName && <small>{store.ownerName}</small>}</button>
              <Button variant="ghost" size="sm" data-testid={`pick-store-${store.id}`} onClick={() => void toggleStore(store)}><Plus size={14} />整库 {store.documentCount} 篇</Button></header>
            {expanded && <>
              {page?.error && <p role="alert">{page.error}</p>}
              {page?.items.map(entry => (
                <button type="button" key={entry.id} data-testid="picker-entry" aria-pressed={has(entry.id)} disabled={inScope.has(entry.id)} className="emw-pick" onClick={() => toggle(entry)}>
                  <span className="emw-check" aria-hidden>{has(entry.id) && <Check size={13} />}</span>
                  <span><strong>{entry.title.replace(/(.)\.(md|markdown|txt)$/i, '$1')}</strong>{entry.summary && <small>{entry.summary}</small>}</span>
                </button>))}
              {page?.loading && <div className="emw-thinking"><MapSpinner size={14} />正在读取</div>}
              {page && !page.loading && !page.error && !page.items.length && <p>{keyword ? '这个库里没有匹配的文章。' : '这个库里还没有文章。'}</p>}
              {page && !page.loading && page.items.length < page.total && <Button variant="ghost" size="sm" onClick={() => void load(store.id, keyword, Math.floor(page.items.length / 30) + 1)}>再看 {Math.min(30, page.total - page.items.length)} 篇</Button>}
            </>}
          </section>;
        })}
        {stores && !shown.length && <p>{keyword ? '没有匹配的知识库或文章。' : '还没有文章。先到知识库放一篇，或者直接上传文本。'}</p>}
      </div>
      <footer><span>{inScope.size > 0 && `范围里已有 ${inScope.size} 篇，`}这次选了 {picked.length} 篇</span>
        <Button variant="primary" size="sm" data-testid="picker-apply" disabled={saving || !picked.length} onClick={() => void apply()}>{saving ? <MapSpinner size={14} /> : null}放进来<ArrowRight size={15} /></Button></footer>
    </div>} />;
}
