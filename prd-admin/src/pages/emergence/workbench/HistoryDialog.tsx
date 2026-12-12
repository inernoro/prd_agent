import { useEffect, useRef, useState } from 'react';
import { MessageSquare, Trash2 } from 'lucide-react';
import { Button } from '@/components/design/Button';
import { SearchField } from '@/components/design/ListPage';
import { RelativeTime } from '@/components/ui/RelativeTime';
import { ResponsiveDialog } from '@/components/ui/ResponsiveDialog';
import { MapSectionLoader, MapSpinner } from '@/components/ui/VideoLoader';
import { listEmergenceTrees } from '@/services';
import type { EmergenceTreeSummary } from '@/services/contracts/emergence';
import { Slide } from './Slide';
import { HistoryCover, Planet, Sun } from './Stars';
import { WORK_LABEL } from './model';

const PAGE = 24;
/** 一屏看得完的时候不用找 */
const FEW = 8;

const PREVIEW_DIRECTIONS = 3;

function RecentCover({ item }: { item: EmergenceTreeSummary }) {
  if (item.directions === 0) {
    const question = item.question?.trim() || item.quote.trim() || item.title;
    return <span className="emw-cover emw-recent-cover emw-recent-chat" data-testid="recent-question">
      <span className="emw-recent-chat-icon"><MessageSquare size={18} aria-hidden="true" /></span>
      <span className="emw-recent-origin" title={question}>{question}</span>
    </span>;
  }

  const count = Math.min(item.directions, PREVIEW_DIRECTIONS);
  const shown = Array.from({ length: count }, (_, i) => ({
    x: (i + 0.5) * 240 / count,
    label: item.heads?.[i],
    planet: i,
  }));
  const origin = item.origin?.trim() || item.title;
  const more = item.directions - count;
  return <span className="emw-cover emw-recent-cover" data-testid="recent-canvas">
    <span className="emw-recent-hub">
      <span className="emw-recent-core"><Sun /></span>
      <span className="emw-recent-origin" title={origin}>{origin}</span>
      {more > 0 && <span className="emw-recent-more" title={`还有 ${more} 个方向`}>
        <span aria-hidden="true">+{more}</span><span className="sr-only">还有 {more} 个方向</span>
      </span>}
    </span>
    <svg viewBox="0 0 240 24" preserveAspectRatio="none" className="emw-recent-branches" aria-hidden="true">
      {shown.map(({ x, planet }) => <path key={planet} d={`M120 0 V5 C120 17 ${x} 8 ${x} 24`} stroke={`var(--emw-planet-${planet})`} />)}
    </svg>
    <span className="emw-recent-heads">
      {shown.map(({ label, planet }) => <span className="emw-recent-direction" key={planet} data-planet={planet}>
        <Planet index={planet} size={16} />
        {label && <span title={label}>{label}</span>}
      </span>)}
    </span>
  </span>;
}

export function HistoryGrid({ items, onOpen, onRemove, row }: { items: EmergenceTreeSummary[]; /** 首页那一排，手机上横着滑 */ row?: boolean; onOpen: (id: string) => void; onRemove?: (item: EmergenceTreeSummary) => void }) {
  const Box = row ? Slide : 'div';
  return <Box className="emw-history">{items.map((s) => <div key={s.id}><button type="button" data-testid="history-item" data-session={s.id} onClick={() => onOpen(s.id)}>
    {row ? <RecentCover item={s} /> : <HistoryCover item={s} />}
    <strong title={s.title}>{s.title}</strong>
    {!row && (s.origin || (s.heads?.length ?? 0) > 0) && <span className="emw-history-inside" data-testid="history-inside">
      {s.origin && <b>{s.origin}</b>}{s.heads?.map((head, i) => <i key={i}>{head}</i>)}
    </span>}
    <small><RelativeTime value={s.updatedAt} refreshIntervalMs={0} />{s.directions > 0 ? ` · ${s.directions} 个方向` : ' · 还在聊'}</small>
    {row && s.works.length > 0 && <small className="emw-recent-works">{s.works.map(kind => WORK_LABEL[kind]).join('、')}</small>}
    </button>
    {onRemove && <Button variant="ghost" size="sm" aria-label={`删除 ${s.title}`} title="删除" onClick={() => onRemove(s)}><Trash2 size={14} /></Button>}</div>)}</Box>;
}

/** 全部历史：一页一页往前翻，也能按名字、方向和问过的话找 */
export function HistoryDialog({ current, onOpen, onRemove, onClose }: { current: string; onOpen: (id: string) => void; /** 返回真的删掉了没有 */ onRemove: (item: EmergenceTreeSummary) => Promise<boolean>; onClose: () => void }) {
  const [typed, setTyped] = useState('');
  const [word, setWord] = useState('');
  const [list, setList] = useState<{ word: string; items: EmergenceTreeSummary[]; total: number; page: number }>();
  const [error, setError] = useState('');
  const [loading, setLoading] = useState(false);
  const latest = useRef(0);
  useEffect(() => { const timer = window.setTimeout(() => setWord(typed.trim()), 250); return () => window.clearTimeout(timer); }, [typed]);
  const read = async (page: number) => {
    const mine = ++latest.current;
    setLoading(true);
    const result = await listEmergenceTrees(page, PAGE, word);
    if (mine !== latest.current) return;
    setLoading(false);
    if (!result.success) { setError(result.error?.message ?? '历史暂时读不出来，请再试一次'); return; }
    setError('');
    setList((old) => {
      const before = page > 1 && old?.word === word ? old.items : [], known = new Set(before.map((x) => x.id));
      return { word, total: result.data.total, page, items: [...before, ...result.data.items.filter((x) => !known.has(x.id))] };
    });
  };
  // eslint-disable-next-line react-hooks/exhaustive-deps -- 只在换了要找的词时从头读
  useEffect(() => { void read(1); return () => { latest.current += 1; }; }, [word]);
  const remove = async (item: EmergenceTreeSummary) => {
    if (await onRemove(item)) setList((old) => old && { ...old, total: old.total - 1, items: old.items.filter((x) => x.id !== item.id) });
  };
  const shown = list?.items.filter((x) => x.id !== current) ?? [], searching = Boolean(list?.word), more = list ? list.total - list.items.length : 0;
  return <ResponsiveDialog open title="历史涌现" onOpenChange={(open) => { if (!open) onClose(); }} maxWidth={860} mobileHeight="full" content={
    <div className="emw-past" data-testid="history" data-total={list?.total}>
      {(searching || typed || (list?.total ?? 0) > FEW) && <SearchField value={typed} onChange={setTyped} placeholder="找某一次：名字、方向或问过的话" className="sm:w-full" />}
      {error ? <p role="alert">{error}<Button variant="secondary" size="sm" onClick={() => void read(1)}>再试一次</Button></p>
        : !list ? <MapSectionLoader text="正在读取" />
          : shown.length ? <HistoryGrid items={shown} onOpen={onOpen} onRemove={(item) => void remove(item)} />
            : <p>{searching ? `没有找到「${list.word}」。换一个记得的词试试。` : '做过的涌现会出现在这里。'}</p>}
      {!error && more > 0 && <Button variant="secondary" size="sm" className="emw-past-more" data-testid="history-more" disabled={loading} onClick={() => void read((list?.page ?? 0) + 1)}>{loading && <MapSpinner size={14} />}再看更早的，还有 {more} 次</Button>}
    </div>} />;
}
