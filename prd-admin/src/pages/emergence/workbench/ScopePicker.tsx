import { useCallback, useEffect, useRef, useState } from 'react';
import { ArrowRight, Check, ChevronRight, Library, Plus, Search } from 'lucide-react';
import { Button } from '@/components/design/Button';
import { ResponsiveDialog } from '@/components/ui/ResponsiveDialog';
import { MapSectionLoader, MapSpinner } from '@/components/ui/VideoLoader';
import { ReadAgain } from '@/components/emergence/ReadAgain';
import type { DocumentStoreWithPreview } from '@/services/contracts/documentStore';
import { listDocumentStoresWithPreview, listKnowledgeEntriesPaged } from '@/services/real/documentStore';
import { toast } from '@/lib/toast';
import { useSession, useWorkbench } from './store';

type Entry = { id: string; title: string; summary?: string };
/** word：这一页是按哪个词读的，接着往下看时用同一个 */
type Page = { items: Entry[]; total: number; word: string; loading: boolean; error?: string };
const PAGE = 30;
/** 一次最多问这么多个库 */
const MOST = 40;
const named = (store: { name: string }, word: string) => store.name.toLowerCase().includes(word.toLowerCase());
const pageOf = (result: Awaited<ReturnType<typeof listKnowledgeEntriesPaged>>, word: string, before: Entry[] = []): Page => result.success && result.data?.items
  ? { items: [...before, ...result.data.items], total: result.data.total, word, loading: false }
  : { items: [], total: 0, word, loading: false, error: result.error?.message ?? '这个库暂时读不到' };
/** 和服务端一次最多放的份数一致 */
const MAX = 30;

/** 圈定范围：整个知识库，或者勾几篇。已经在范围里的勾着，不能在这里拿走，拿走在输入框上面点叉 */
export function ScopePicker({ onClose }: { onClose: () => void }) {
  const session = useSession();
  const addMaterials = useWorkbench(s => s.addMaterials);
  const inScope = new Set(session.materials.flatMap(m => m.entryId ? [m.entryId] : []));
  const [stores, setStores] = useState<DocumentStoreWithPreview[]>();
  const [error, setError] = useState('');
  const [turn, setTurn] = useState(0);
  const [open, setOpen] = useState<string>();
  const [pages, setPages] = useState<Record<string, Page>>({});
  const [picked, setPicked] = useState<Entry[]>([]);
  const [query, setQuery] = useState('');
  const [keyword, setKeyword] = useState('');
  const [saving, setSaving] = useState(false);
  const asked = useRef(0);
  /** 现在摆着的是哪个词的结果 */
  const [found, setFound] = useState('');
  const [again, setAgain] = useState(0);

  useEffect(() => {
    let alive = true;
    setError('');
    void Promise.all([listDocumentStoresWithPreview(1, 200), listDocumentStoresWithPreview(1, 200, { scope: 'team' })]).then(([mine, team]) => {
      if (!alive) return;
      const ok = (r: typeof mine) => r.success && Boolean(r.data?.items);
      if (!ok(mine) && !ok(team)) return setError(mine.error?.message ?? '知识库暂时读不到，请稍后再试');
      const all = [...(ok(mine) ? mine.data!.items : []), ...(ok(team) ? team.data!.items : [])];
      const unique = [...new Map(all.map(s => [s.id, s])).values()].filter(s => s.documentCount > 0);
      setStores(unique);
      if (unique.length) setOpen(current => current ?? unique[0].id);
    });
    return () => { alive = false; };
  }, [turn]);
  useEffect(() => { const timer = window.setTimeout(() => setKeyword(query.trim()), 260); return () => window.clearTimeout(timer); }, [query]);

  /** 读一个库的一页。page 大于 1 是接着往下看 */
  const load = useCallback(async (storeId: string, word: string, page = 1) => {
    const turn = asked.current;
    setPages(all => ({ ...all, [storeId]: { items: page > 1 ? all[storeId]?.items ?? [] : [], total: all[storeId]?.total ?? 0, word, loading: true } }));
    const result = await listKnowledgeEntriesPaged(storeId, { page, pageSize: PAGE, keyword: word || undefined });
    if (turn !== asked.current) return;
    setPages(all => ({ ...all, [storeId]: pageOf(result, word, page > 1 ? all[storeId]?.items : []) }));
  }, []);
  /* 查找时把每个库都问一遍，问完了一起摆出来：一个个冒出来，点的时候位置会变。库名对上的，列出它全部的文章 */
  useEffect(() => {
    if (!stores) return;
    const turn = ++asked.current;
    if (!keyword) { setPages({}); setFound(''); if (open) void load(open, ''); return; }
    /* 库太多问不完时，先问名字对上的 */
    const first = [...stores.filter(s => named(s, keyword)), ...stores.filter(s => !named(s, keyword))].slice(0, MOST);
    void Promise.all(first.map(async s => {
      const word = named(s, keyword) ? '' : keyword;
      return [s.id, pageOf(await listKnowledgeEntriesPaged(s.id, { page: 1, pageSize: PAGE, keyword: word || undefined }), word)] as const;
    })).then(all => { if (turn === asked.current) { setPages(Object.fromEntries(all)); setFound(keyword); } });
    // open 变化由点开那一下自己读，不在这里重复
  }, [stores, keyword, load, again]); // eslint-disable-line react-hooks/exhaustive-deps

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
  const searching = Boolean(stores) && query.trim() !== found;
  const shown = searching ? [] : (stores ?? []).filter(s => !found || (named(s, found) && !pages[s.id]?.error) || (pages[s.id]?.items.length ?? 0) > 0);
  /* 没读到的库里可能正好有，不能说成「没有匹配」 */
  const missed = searching || !found ? [] : (stores ?? []).filter(s => pages[s.id]?.error);

  return <ResponsiveDialog open onOpenChange={next => { if (!next) onClose(); }} title="选择材料" maxWidth={600} mobileHeight="full" content={
    <div className="emw-picker">
      <label className="emw-search"><Search size={16} aria-hidden /><span className="sr-only">查找</span><input value={query} onChange={e => setQuery(e.target.value)} placeholder="查找知识库或文章" /></label>
      <div className="emw-picker-list">
        {error && <ReadAgain text={error} onRetry={() => setTurn(turn + 1)} />}
        {searching && !error && <div className="emw-thinking" role="status" data-testid="picker-searching"><MapSpinner size={14} />正在查找</div>}
        {missed.length > 0 && <ReadAgain text={missed.length === stores?.length ? pages[missed[0].id].error! : `有 ${missed.length} 个知识库没读到，找到的可能不全`} onRetry={() => { setFound(''); setAgain(again + 1); }} />}
        {!stores && !error && <MapSectionLoader text="正在读取知识库" />}
        {shown.map(store => {
          const page = pages[store.id], expanded = Boolean(found) || open === store.id;
          return <section key={store.id} data-testid="picker-store">
            <header>
              <button type="button" aria-expanded={expanded} onClick={() => { const next = open === store.id ? undefined : store.id; setOpen(next); if (next && !pages[next]) void load(next, ''); }}>
                <ChevronRight size={15} aria-hidden data-open={expanded || undefined} /><Library size={15} aria-hidden /><strong>{store.name}</strong>{store.ownerName && <small>{store.ownerName}</small>}</button>
              <Button variant="ghost" size="sm" data-testid={`pick-store-${store.id}`} onClick={() => void toggleStore(store)}><Plus size={14} />整库 {store.documentCount} 篇</Button></header>
            {expanded && <>
              {page?.error && <ReadAgain text={page.error} onRetry={() => void load(store.id, page.word)} />}
              {page?.items.map(entry => (
                <button type="button" key={entry.id} data-testid="picker-entry" aria-pressed={has(entry.id)} disabled={inScope.has(entry.id)} className="emw-pick" onClick={() => toggle(entry)}>
                  <span className="emw-check" aria-hidden>{has(entry.id) && <Check size={13} />}</span>
                  <span><strong>{entry.title.replace(/(.)\.(md|markdown|txt)$/i, '$1')}</strong>{entry.summary && <small>{entry.summary}</small>}</span>
                </button>))}
              {page?.loading && <div className="emw-thinking"><MapSpinner size={14} />正在读取</div>}
              {page && !page.loading && !page.error && !page.items.length && <p>这个库里还没有文章。</p>}
              {page && !page.loading && page.items.length < page.total && <Button variant="ghost" size="sm" onClick={() => void load(store.id, page.word, Math.floor(page.items.length / PAGE) + 1)}>再看 {Math.min(PAGE, page.total - page.items.length)} 篇</Button>}
            </>}
          </section>;
        })}
        {stores && !searching && !missed.length && !shown.length && <p>{found ? '没有匹配的知识库或文章。' : '还没有文章。先到知识库放一篇，或者直接上传文本。'}</p>}
      </div>
      <footer><span>{inScope.size > 0 && `范围里已有 ${inScope.size} 篇，`}这次选了 {picked.length} 篇</span>
        <Button variant="primary" size="sm" data-testid="picker-apply" disabled={saving || !picked.length} onClick={() => void apply()}>{saving ? <MapSpinner size={14} /> : null}放进来<ArrowRight size={15} /></Button></footer>
    </div>} />;
}
