import { memo, useEffect, useMemo, useRef, useState } from 'react';
import type { CSSProperties } from 'react';
import ReactMarkdown from 'react-markdown';
import remarkGfm from 'remark-gfm';
import remarkBreaks from 'remark-breaks';
import rehypeRaw from 'rehype-raw';
import MermaidBlock from './MermaidBlock';
import GithubSlugger from 'github-slugger';
import type { DocCitation } from '../../types';
import CitationChip from '../Chat/CitationChip';
import AsyncIconButton from '../ui/AsyncIconButton';
import { rehypeMarkdownTables } from './rehypeMarkdownTables';
import './markdownTable.css';
import { copyImageFromUrl, copyText, tableElementToMarkdown } from '../../lib/clipboard';

/**
 * Rehype plugin: strip inline color/background styles from raw HTML elements.
 *
 * PRD documents often contain raw HTML from document converters (Word→HTML)
 * with hardcoded dark-on-light color styles, e.g. `<font style="color:#333">`.
 * These inline styles override CSS class-based dark mode colors.
 * This plugin runs AFTER rehype-raw, removing color-related inline styles
 * so that elements inherit their colors from the prose/dark-mode CSS.
 */
function walkHast(node: any) {
  if (node.type === 'element') {
    const props = node.properties;
    if (props) {
      // Strip <font color="..."> HTML attribute
      if (node.tagName === 'font' && props.color != null) {
        delete props.color;
      }
      // Strip color/background-color from inline style
      const style = props.style;
      if (typeof style === 'string' && style.length > 0) {
        const cleaned = style
          .replace(/\b(?:color|background-color)\s*:\s*[^;]+;?/gi, '')
          .trim();
        if (cleaned) {
          props.style = cleaned;
        } else {
          delete props.style;
        }
      }
    }
  }
  if (Array.isArray(node.children)) {
    for (const child of node.children) walkHast(child);
  }
}

function rehypeStripInlineColors() {
  return (tree: any) => { walkHast(tree); };
}

/**
 * react-markdown 默认 urlTransform 只放行 http(s)/mailto/xmpp/irc 等协议，
 * 会把 Word → Markdown 转换常见的 `data:image/...;base64` 图片 src 直接置空，
 * 表现为列表里只剩一个孤零零的项目符号（• 后面什么也没有）。
 * 这里放行 data:image/ 与 blob:，其余协议仍按默认安全白名单处理。
 */
function safePrdUrlTransform(url: string): string {
  const raw = String(url || '').trim();
  if (!raw) return raw;
  if (/^data:image\//i.test(raw)) return raw;
  if (/^blob:/i.test(raw)) return raw;
  const colon = raw.indexOf(':');
  const question = raw.indexOf('?');
  const hash = raw.indexOf('#');
  const slash = raw.indexOf('/');
  if (
    colon < 0 ||
    (slash > -1 && colon > slash) ||
    (question > -1 && colon > question) ||
    (hash > -1 && colon > hash) ||
    /^(https?|ircs?|mailto|xmpp)$/i.test(raw.slice(0, colon))
  ) {
    return raw;
  }
  return '';
}

// Citation tokens 缓存（使用 WeakMap 避免内存泄漏）
const citationTokensCache = new WeakMap<DocCitation[], Array<Set<string>>>();

function CopySvg({ className }: { className?: string }) {
  return (
    <svg className={className || 'w-4 h-4'} fill="none" viewBox="0 0 24 24" stroke="currentColor">
      <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M8 5H6a2 2 0 00-2 2v12a2 2 0 002 2h10a2 2 0 002-2v-1M8 5a2 2 0 002 2h6a2 2 0 002-2M8 5a2 2 0 012-2h6a2 2 0 012 2v11a2 2 0 01-2 2h-1" />
    </svg>
  );
}

function TableWithCopy(props: React.ComponentProps<'table'>) {
  const tableRef = useRef<HTMLTableElement | null>(null);
  return (
    <div className="relative group">
      <AsyncIconButton
        title="复制表格"
        onAction={async () => {
          const el = tableRef.current;
          const md = el ? tableElementToMarkdown(el) : '';
          if (!md) return;
          await copyText(md);
        }}
        icon={<CopySvg />}
        className="absolute top-2 right-2 z-10 inline-flex items-center justify-center w-8 h-8 rounded-md ui-glass-panel text-text-secondary hover:text-primary-600 dark:hover:text-primary-300 hover:bg-black/5 dark:hover:bg-white/5 opacity-0 group-hover:opacity-100 transition-opacity"
      />
      <div className="markdown-table-scroll" role="region" aria-label="表格" tabIndex={0}>
        <table ref={tableRef} {...props} />
      </div>
    </div>
  );
}

function ImageWithCopy({ src, alt, ...props }: any) {
  const safeSrc = String(src || '').trim();
  if (!safeSrc) {
    return (
      <span
        className="inline-flex items-center gap-1 rounded border border-border px-2 py-1 text-xs align-middle text-text-secondary"
        title={alt || ''}
      >
        <span>[图片]</span>
        <span>{alt ? `：${alt}` : '（链接缺失或被清理）'}</span>
      </span>
    );
  }
  return (
    <span className="relative inline-block max-w-full group">
      <AsyncIconButton
        title="复制图片"
        onAction={async () => {
          await copyImageFromUrl(safeSrc);
        }}
        icon={<CopySvg />}
        className="absolute top-2 right-2 z-10 inline-flex items-center justify-center w-8 h-8 rounded-md ui-glass-panel text-text-secondary hover:text-primary-600 dark:hover:text-primary-300 hover:bg-black/5 dark:hover:bg-white/5 opacity-0 group-hover:opacity-100 transition-opacity"
      />
      <img
        src={safeSrc}
        alt={alt || ''}
        loading="lazy"
        {...props}
        className={`max-w-full ${props?.className || ''}`.trim()}
        onError={(e) => {
          const el = e.currentTarget;
          if (el.dataset.fallback === '1') return;
          el.dataset.fallback = '1';
          const span = document.createElement('span');
          span.textContent = alt ? `图片加载失败：${alt}` : '图片加载失败';
          span.style.cssText = 'display:inline-flex;align-items:center;gap:4px;padding:4px 8px;border:1px solid var(--border,#333);border-radius:4px;font-size:12px;color:var(--text-muted,#888);';
          el.replaceWith(span);
        }}
      />
    </span>
  );
}

function childrenToText(children: any): string {
  if (children == null) return '';
  if (typeof children === 'string') return children;
  if (Array.isArray(children)) return children.map(childrenToText).join('');
  if (typeof children === 'object' && 'props' in children) return childrenToText((children as any).props?.children);
  return '';
}

function normalizeHeadingText(raw: string) {
  let s = String(raw || '');
  // Trim trailing hashes: "Title ###" -> "Title"
  s = s.replace(/\s+#+\s*$/, '').trim();
  // Collapse inner whitespace
  s = s.replace(/\s+/g, ' ');
  return s;
}

export type MarkdownRendererProps = {
  content: string;
  className?: string;
  style?: CSSProperties;
  /**
   * 仅用于应用内“伪链接”（例如 citations），避免在桌面端触发外部跳转。
   * 返回 true 表示已消费该点击（不会继续默认行为）。
   */
  onInternalLinkClick?: (href: string) => boolean | void;
  citations?: DocCitation[] | null;
  onOpenCitation?: (citationIdx: number) => void;
};

function parseCitationIdx(href: string) {
  const h = String(href || '');
  if (!h.startsWith('prd-citation:') && !h.startsWith('prd-citation://')) return null;
  const idxStr = h.replace('prd-citation://', 'prd-citation:').slice('prd-citation:'.length);
  const idx = Number(idxStr);
  return Number.isFinite(idx) ? idx : null;
}

function tokenizeForMatch(raw: string) {
  const s = String(raw || '');
  const out = new Set<string>();
  const cjk = s.match(/[\u4e00-\u9fff]{2,}/g) || [];
  const en = s.match(/[A-Za-z]{3,}/g) || [];
  const nums = s.match(/\d+(?:\.\d+){0,3}/g) || [];
  [...cjk, ...en, ...nums].forEach((t) => {
    const k = String(t).trim().toLowerCase();
    if (k.length >= 2) out.add(k.length > 24 ? k.slice(0, 24) : k);
  });
  return out;
}

function scoreOverlap(a: Set<string>, b: Set<string>) {
  let score = 0;
  a.forEach((k) => {
    if (!b.has(k)) return;
    score += Math.min(6, k.length);
  });
  return score;
}

/**
 * 获取或计算 citation tokens（带缓存）
 */
function getCitationTokens(citations: DocCitation[]): Array<Set<string>> {
  const cached = citationTokensCache.get(citations);
  if (cached) return cached;

  const tokens = citations.map((c) =>
    tokenizeForMatch(`${c?.headingTitle || ''} ${c?.excerpt || ''}`)
  );
  citationTokensCache.set(citations, tokens);
  return tokens;
}

/**
 * 延迟匹配 Citation 的组件
 * 使用 requestIdleCallback 避免阻塞渲染
 */
const LazyCitationMatcher = memo(function LazyCitationMatcher({
  blockText,
  citationList,
  citationTokens,
  onOpenCitation,
}: {
  blockText: string;
  citationList: DocCitation[];
  citationTokens: Array<Set<string>>;
  onOpenCitation?: (citationIdx: number) => void;
}) {
  const [matched, setMatched] = useState<number[]>([]);

  useEffect(() => {
    if (!citationList.length || !onOpenCitation) {
      setMatched([]);
      return;
    }

    const t = String(blockText || '').trim();
    if (!t || t.length < 10) {
      setMatched([]);
      return;
    }

    // 使用 requestIdleCallback 延迟执行匹配
    const doMatch = () => {
      const bt = tokenizeForMatch(t);
      if (bt.size === 0) {
        setMatched([]);
        return;
      }

      const scored = citationTokens
        .map((ct, idx) => ({ idx, score: scoreOverlap(bt, ct) }))
        .filter((x) => x.score > 0)
        .sort((a, b) => b.score - a.score)
        .slice(0, 2)
        .map((x) => x.idx);

      setMatched(scored);
    };

    // 优先使用 requestIdleCallback，降级使用 setTimeout
    if ('requestIdleCallback' in window) {
      const id = requestIdleCallback(doMatch, { timeout: 150 });
      return () => cancelIdleCallback(id);
    } else {
      const id = setTimeout(doMatch, 16);
      return () => clearTimeout(id);
    }
  }, [blockText, citationList, citationTokens, onOpenCitation]);

  if (!matched.length || !onOpenCitation) return null;

  return <CitationChip citations={citationList} matchedIndices={matched} onOpen={onOpenCitation} />;
});

export default function MarkdownRenderer({ content, className, style, onInternalLinkClick, citations, onOpenCitation }: MarkdownRendererProps) {
  // slugger 需要在一次渲染周期内保持状态，用于处理重名标题的去重（a、a-1、a-2...）
  const slugger = useMemo(() => new GithubSlugger(), [content]);
  const citationList = useMemo(() => (Array.isArray(citations) ? citations.slice(0, 30) : []), [citations]);
  // 使用缓存的 citation tokens
  const citationTokens = useMemo(
    () => (citationList.length > 0 ? getCitationTokens(citationList) : []),
    [citationList]
  );

  const headingComponents = useMemo(() => {
    const make = (Tag: 'h1' | 'h2' | 'h3' | 'h4' | 'h5' | 'h6') => {
      return ({ children }: any) => {
        const text = normalizeHeadingText(childrenToText(children));
        const id = text ? slugger.slug(text) : undefined;
        return (
          <Tag id={id}>
            {children}
          </Tag>
        );
      };
    };

    return {
      h1: make('h1'),
      h2: make('h2'),
      h3: make('h3'),
      h4: make('h4'),
      h5: make('h5'),
      h6: make('h6'),
    };
  }, [slugger]);

  return (
    <div className={className} style={style}>
      <ReactMarkdown
        remarkPlugins={[remarkGfm, remarkBreaks]}
        rehypePlugins={[rehypeRaw, rehypeStripInlineColors, rehypeMarkdownTables]}
        urlTransform={safePrdUrlTransform}
        components={{
          ...headingComponents,
          p({ children }: any) {
            const text = childrenToText(children);
            return (
              <p>
                {children}
                <LazyCitationMatcher
                  blockText={text}
                  citationList={citationList}
                  citationTokens={citationTokens}
                  onOpenCitation={onOpenCitation}
                />
              </p>
            );
          },
          li({ children }: any) {
            const text = childrenToText(children);
            return (
              <li>
                {children}
                <LazyCitationMatcher
                  blockText={text}
                  citationList={citationList}
                  citationTokens={citationTokens}
                  onOpenCitation={onOpenCitation}
                />
              </li>
            );
          },
          blockquote({ children }: any) {
            const text = childrenToText(children);
            return (
              <blockquote>
                {children}
                <LazyCitationMatcher
                  blockText={text}
                  citationList={citationList}
                  citationTokens={citationTokens}
                  onOpenCitation={onOpenCitation}
                />
              </blockquote>
            );
          },
          a({ href, children, ...props }: any) {
            const h = String(href || '');
            const isInternal = !!h && (
              h.startsWith('prd-citation:') ||
              h.startsWith('prd-citation://') ||
              h.startsWith('prd-nav:') ||
              h.startsWith('prd-nav://')
            );
            if (isInternal) {
              const { title: rawTitle, href: _hrefIgnored, ...rest } = (props as any) || {};
              const isCitation = h.startsWith('prd-citation:') || h.startsWith('prd-citation://');
              const idx = isCitation ? parseCitationIdx(h) : null;
              // 旧逻辑：如果 markdown 自带 title，则仍可显示（用于 prd-nav）
              // citations 已不再通过 markdown link 注入，所以这里仅做兜底
              const mapped = (idx != null && idx >= 0 && idx < citationList.length)
                ? String(`${citationList[idx]?.headingTitle || ''} ${citationList[idx]?.excerpt || ''}` || '').trim()
                : '';
              const t = String(rawTitle || '').trim() || mapped;
              const showPopover = isCitation && !!t;
              return (
                <span className={showPopover ? 'relative inline-flex group' : 'inline-flex'}>
                  <button
                    type="button"
                    className="inline-flex items-center rounded-full px-2 py-0.5 text-[11px] leading-5 ui-chip text-text-secondary hover:text-primary-600 dark:hover:text-primary-300 hover:bg-black/5 dark:hover:bg-white/5 focus:outline-none focus:ring-2 focus:ring-primary-400/30"
                    onClick={(e) => {
                      e.preventDefault();
                      e.stopPropagation();
                      try {
                        const consumed = onInternalLinkClick?.(h);
                        if (consumed === true) return;
                      } catch {
                        // ignore
                      }
                    }}
                    // 避免系统默认 tooltip 与自定义浮层叠加
                    title={undefined}
                    {...rest}
                  >
                    {children}
                  </button>
                  {showPopover ? (
                    <span
                      className="pointer-events-none absolute z-20 left-1/2 -translate-x-1/2 bottom-full mb-2 hidden group-hover:block group-focus-within:block"
                      aria-hidden="true"
                    >
                      <span className="block max-w-[320px] rounded-lg border border-border bg-surface-light/95 dark:bg-surface-dark/95 shadow-xl px-3 py-2 text-xs text-text-primary">
                        <span className="block line-clamp-6 whitespace-pre-wrap break-words">{t}</span>
                      </span>
                    </span>
                  ) : null}
                </span>
              );
            }
            return (
              <a
                href={href}
                target="_blank"
                rel="noreferrer"
                className="underline underline-offset-2 text-primary-600 dark:text-primary-300 hover:text-primary-700 dark:hover:text-primary-200"
                {...props}
              >
                {children}
              </a>
            );
          },
          pre({ children }: any) {
            // react-markdown 的 codeBlock 通常是：<pre><code class="language-xxx">...</code></pre>
            // 我们需要：
            // 1) mermaid：直接渲染图，不要保留外层 pre（否则会出现不合法嵌套/样式问题）
            // 2) 其它：统一在这里加 not-prose + 代码块样式（避免在 code renderer 里返回 <div>/<pre> 导致嵌套错误）
            const child = Array.isArray(children) ? children[0] : children;
            const codeClassName = child?.props?.className || '';
            const m = /language-(\w+)/.exec(codeClassName);
            const lang = (m?.[1] || '').toLowerCase();
            if (lang === 'mermaid') {
              const text = childrenToText(child?.props?.children);
              return <MermaidBlock chart={text} />;
            }
            const codeText = childrenToText(child?.props?.children);
            return (
              <div className="not-prose relative group">
                <AsyncIconButton
                  title="复制代码"
                  onAction={async () => {
                    if (!codeText) return;
                    await copyText(codeText);
                  }}
                  icon={<CopySvg />}
                  className="absolute top-2 right-2 z-10 inline-flex items-center justify-center w-8 h-8 rounded-md ui-glass-panel text-text-secondary hover:text-primary-600 dark:hover:text-primary-300 hover:bg-black/5 dark:hover:bg-white/5 opacity-0 group-hover:opacity-100 transition-opacity"
                />
                <pre
                  className="overflow-x-auto rounded-md border border-border bg-gray-50 text-gray-900 dark:bg-gray-900 dark:text-gray-100 p-3"
                  style={{ fontFamily: 'var(--font-mono)', fontVariantLigatures: 'none' }}
                >
                  {children}
                </pre>
              </div>
            );
          },
          code({ inline, className: codeClassName, children, ...props }: any) {
            const text = childrenToText(children);
            if (inline) {
              return (
                <code className={codeClassName} {...props}>
                  {text}
                </code>
              );
            }

            // 块级 code：外层 <pre> 由 pre renderer 负责包裹/样式
            return (
              <code className={`whitespace-pre ${codeClassName || ''}`.trim()} {...props}>
                {text}
              </code>
            );
          },
          table({ node: _node, ...props }) {
            return <TableWithCopy {...props} />;
          },
          img({ src, alt, ...props }: any) {
            return <ImageWithCopy src={src} alt={alt} {...props} />;
          },
        }}
      >
        {content}
      </ReactMarkdown>
    </div>
  );
}
