import { useEffect, useRef, useState } from 'react';
import { AlertTriangle, CheckCircle2, Lightbulb } from 'lucide-react';
import type { ArticleBlock, ArticleMedia } from './types';

const NOTE_ICON = { tip: Lightbulb, warn: AlertTriangle } as const;

function Block({ block }: { block: ArticleBlock }) {
  switch (block.type) {
    case 'h2': return <h2 id={block.id} data-toc={block.id}>{block.text.replace(/^[一二三四五六七八九十]+、/, '')}</h2>;
    case 'p': return <p>{block.text}</p>;
    case 'list': return <ul>{block.items.map(x => <li key={x}>{x}</li>)}</ul>;
    case 'code': return <figure className="lc-block"><div className="lc-block-head">{block.caption ?? '示例'}</div><pre><code>{block.code}</code></pre></figure>;
    case 'figure': return <figure><img src={block.imageUrl} alt={block.caption} /><figcaption>{block.caption}</figcaption></figure>;
    case 'callout': {
      const Icon = NOTE_ICON[block.tone];
      return <div className="lc-note"><div className="flex items-center gap-2 t-strong"><Icon size={16} style={{ color: block.tone === 'warn' ? 'var(--warn)' : 'var(--info)' }} />{block.title}</div><p className="t-mute" style={{ margin: '4px 0 0' }}>{block.text}</p></div>;
    }
  }
}

/* 图文：直接在正文栏里排版；读到文末（文末进入视口）或点文末记为读完。 */
export function ArticleLesson({ article, onFinished }: { article: ArticleMedia; onFinished: () => void }) {
  const [finished, setFinished] = useState(false);
  const end = useRef<HTMLButtonElement>(null);
  const done = useRef(false);
  const finish = () => { if (!done.current) { done.current = true; setFinished(true); onFinished(); } };
  useEffect(() => {
    const el = end.current; if (!el) return;
    const io = new IntersectionObserver(es => { if (es.some(e => e.isIntersecting)) finish(); }, { threshold: 0.6 });
    io.observe(el);
    return () => io.disconnect();
  });
  return (
    <article className="lc-article lc-paper lc-article-sheet" data-lc="article" data-lc-ready="article">
      {article.blocks.map((b, i) => <Block key={i} block={b} />)}
      <button ref={end} type="button" className="lc-finish" data-lc="article-end" data-finished={finished} onClick={finish}>
        <CheckCircle2 size={16} />{finished ? '本篇已读完，进度已记下' : '读到这里就算读完'}
      </button>
    </article>
  );
}
