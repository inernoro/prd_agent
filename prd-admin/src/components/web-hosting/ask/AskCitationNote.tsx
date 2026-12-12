import { useState } from 'react';
import { CornerUpLeft } from 'lucide-react';
import { AskCitationExcerpt } from './AskCitationExcerpt';
import { excerptText, backReferences, type CitationNode } from './citationNodes';

/** 摘录只压缩展示，不改写或丢弃保存的原文；完整片段按需查看。 */
export function AskCitationNote({ id, node, prefix, onNavigate }: {
  id: string;
  node: CitationNode;
  prefix: string;
  onNavigate: (href: string) => void;
}) {
  const [expanded, setExpanded] = useState(false);
  const backlinks = backReferences(node).filter((href) => href.startsWith(`#${prefix}fnref-`));
  return <li id={id} tabIndex={-1} className="ask-citation-note">
    <div id={`${id}-excerpt`} className={`ask-citation-excerpt${expanded ? '' : ' ask-citation-preview'}`}>
      <AskCitationExcerpt text={excerptText(node).trim()} expanded={expanded} />
    </div>
    <div className="ask-citation-actions">
      <button type="button" aria-expanded={expanded} aria-controls={`${id}-excerpt`} onClick={() => setExpanded((value) => !value)}>
        {expanded ? '收起片段' : '展开片段'}
      </button>
      {backlinks.map((href, index) => <a key={href} href={href} aria-label={index ? `返回正文第 ${index + 1} 处引用` : '返回正文'}
        title={index ? `返回正文第 ${index + 1} 处引用` : '返回正文'} onClick={(event) => { event.preventDefault(); onNavigate(href); }}>
        <CornerUpLeft size={12} aria-hidden="true" />{index > 0 && <span>{index + 1}</span>}
      </a>)}
    </div>
  </li>;
}
