import { useState, type ReactNode } from 'react';
import { ChevronDown, ChevronRight, MessageSquareQuote } from 'lucide-react';
import type { DesignEntry, DesignHighlightSource, DesignVersion } from '../../../../src/shared/design-workspace';
import { designDate, designPublisherLabel } from './design-ui';
import { ReadableNotes } from './DesignMarkdown';
import { actorNames, actorOf } from './DesignConversation';
import './design-highlights.css';

type HighlightKind = 'add' | 'improve' | 'remove';
const kindNames: Record<HighlightKind, string> = { add: '新增', improve: '改善', remove: '去掉' };
const kindOrder: HighlightKind[] = ['add', 'improve', 'remove'];

export const highlightsOf = (version?: DesignVersion) => version?.highlights;
/** 这一版改到的画面 → 每一处改动。画面顺序、缩略图上的标记和「这一屏」都从这里来 */
export function changedScreens(version?: DesignVersion) {
  const map = new Map<string, { kind: HighlightKind; text: string }[]>();
  for (const change of highlightsOf(version)?.changes ?? []) for (const id of change.screens ?? []) map.set(id, [...(map.get(id) ?? []), change]);
  return map;
}
export const isNewScreen = (version: DesignVersion, id: string) => Boolean(highlightsOf(version)?.newScreens?.includes(id));
type Original = { key: string; who: string; author: { id?: string; label: string; kind?: string }; where: string; at: string; body: string; open?: string };
function uniqueReference<T extends { id: string }>(rows: readonly T[], key: string) {
  const matches = rows.filter(row => key.length >= 12 && row.id.startsWith(key + '-'));
  return matches.length === 1 ? matches[0] : undefined;
}
function originals(entry: DesignEntry, sources: DesignHighlightSource[]): Original[] {
  return sources.flatMap((source): Original[] => {
    if (source.kind === 'said') return [{ key: source.at + source.by + source.quote.slice(0, 40), who: source.by, author: { label: source.by }, where: source.excerpt ? '当面说的 · 摘录' : '当面说的', at: source.at, body: source.quote }];
    if (source.kind === 'feedback') {
      const row = entry.feedback?.find(item => item.id === source.id) ?? uniqueReference(entry.feedback ?? [], source.id);
      return row ? [{ key: row.id, who: designPublisherLabel(row.author.label), author: row.author, where: `反馈「${row.title}」`, at: row.createdAt, body: row.body || row.title, open: 'f:' + row.id }] : [];
    }
    const row = entry.comments.find(item => item.id === source.id) ?? uniqueReference(entry.comments, source.id);
    return row ? [{ key: row.id, who: designPublisherLabel(row.author.label), author: row.author, where: `V${row.version} 画面上的评论`, at: row.createdAt, body: row.body, open: 'c:' + row.id }] : [];
  });
}
function Quote({ item, onOpen }: { item: Original; onOpen: (key: string) => void }) {
  const long = item.body.length > 160 || item.body.split('\n').filter(line => line.trim()).length > 6;
  const [open, setOpen] = useState(false);
  const kind = actorOf(item.author);
  return <li className="dw-hl-quote">
    <p><strong>{item.who}</strong>{kind !== 'person' && <em>{actorNames[kind]}</em>}<span>{item.where}</span><time>{designDate(item.at)}</time></p>
    <blockquote data-clamp={long && !open ? true : undefined}><ReadableNotes source={item.body} /></blockquote>
    {(long || item.open) && <p className="dw-hl-quote-acts">
      {long && <button type="button" className="ep-link" onClick={() => setOpen(value => !value)}>{open ? '收起' : `展开原文（共 ${item.body.length.toLocaleString('zh-CN')} 字）`}</button>}
      {item.open && <button type="button" className="ep-link" data-action="open-original" onClick={() => onOpen(item.open!)}>打开这条对话</button>}</p>}
  </li>;
}

export function Highlights({ entry, version, screenId, onScreen, onOriginal, onDiscussion, onWrong, links }: {
  entry: DesignEntry; version: DesignVersion; screenId?: string;
  onScreen: (version: number, screen?: string) => void; onOriginal: (key: string) => void; onDiscussion: (version: number) => void; onWrong?: (version: number) => void; links?: ReactNode;
}) {
  const versions = entry.versions.slice().sort((a, b) => b.version - a.version);
  const [quoted, setQuoted] = useState<Record<number, boolean>>({});
  const screenName = (row: DesignVersion, id: string) => row.screens.find(screen => screen.id === id)?.name ?? row.highlightScreenNames?.[id];
  return <ol className="dw-hl" aria-label="每一版改了什么，新的在上">{versions.map((row, index) => {
    const points = highlightsOf(row), here = row.version === version.version;
    const quotes = points ? originals(entry, points.sources) : [];
    return <li key={row.version} className="dw-hl-v" data-version={row.version} data-here={here || undefined}>
      <header>
        {here ? <b>V{row.version}</b> : <button type="button" className="dw-hl-open" title={`看 V${row.version} 的画面`} onClick={() => onScreen(row.version)}>V{row.version}</button>}
        {index === 0 && <span className="dw-hl-tag" data-latest>最新</span>}{here && <span className="dw-hl-tag">正在看</span>}
        <span className="dw-hl-by">{designPublisherLabel(row.publisher.label)}{(row.publisher as { kind?: string }).kind === 'impl-agent' && '（实现方）'}发布</span><time>{designDate(row.createdAt)}</time>
      </header>
      {points ? <>
        <p className="dw-hl-why"><span>为什么有这一版{points.late && ' · 后来补写'}</span>{points.why}</p>
        <ul className="dw-hl-changes">{kindOrder.flatMap(kind => points.changes.filter(change => change.kind === kind)).map((change, at) => <li key={at}>
          <em data-kind={change.kind}>{kindNames[change.kind]}</em>
          <span>{change.text}{' '}{change.screens?.map(id => {
            const name = screenName(row, id);
            return name ? <button key={id} type="button" className="dw-hl-screen" data-screen={id}
              aria-current={here && id === screenId || undefined} title={`看画面：${name}`} onClick={() => onScreen(row.version, id)}>{name}</button>
              : <span key={id} className="dw-muted"> {id}</span>;
          })}</span></li>)}</ul>
      </> : <div className="dw-hl-none"><p>这一版没有写要点，下面是发布时写的原文。</p><blockquote><ReadableNotes source={row.note || row.title} /></blockquote></div>}
      <div className="dw-hl-more">
        {quotes.length > 0 && <button type="button" className="ep-link" data-action="originals" aria-expanded={Boolean(quoted[row.version])}
          onClick={() => setQuoted(value => ({ ...value, [row.version]: !value[row.version] }))}><MessageSquareQuote aria-hidden />{quoted[row.version] ? '收起原话' : `看原话 ${quotes.length} 条`}<ChevronDown aria-hidden data-flip={quoted[row.version] || undefined} /></button>}
        <button type="button" className="ep-link" data-action="discussion" onClick={() => onDiscussion(row.version)}>V{row.version} 的全部讨论<ChevronRight aria-hidden /></button>
      </div>
      {quoted[row.version] && <div className="dw-hl-quotes"><ol>{quotes.map(item => <Quote key={item.key} item={item} onOpen={onOriginal} />)}</ol>
        {onWrong && <button type="button" className="ep-link" data-action="highlight-wrong" onClick={() => onWrong(row.version)}>总结得不对？提出来</button>}</div>}
      {here && links}
    </li>;
  })}</ol>;
}

/** 「画面」页最上面一行：这一版为什么、改了几处，点开就是要点 */
export function HighlightStrip({ version, onOpen }: { version: DesignVersion; onOpen: () => void }) {
  const points = highlightsOf(version);
  const text = points?.why ?? version.note?.split('\n').map(line => line.trim()).find(Boolean) ?? '';
  if (!text) return null;
  return <button type="button" className="dw-hl-strip" data-action="open-points" onClick={onOpen} title={text}>
    <b>V{version.version}{points ? ` 改了 ${points.changes.length} 处` : ''}</b><span>{text}</span><ChevronRight aria-hidden /></button>;
}
export { kindNames as highlightKindNames };
