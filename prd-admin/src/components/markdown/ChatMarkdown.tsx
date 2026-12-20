import { memo, type ReactNode } from 'react';
import { Markdown } from './Markdown';
import './chatMarkdown.css';

interface ChatMarkdownProps {
  /** Markdown 内容 */
  content: string;
  /** 可选 className 透传 */
  className?: string;
}

export const ChatMarkdown = memo(function ChatMarkdown({ content, className }: ChatMarkdownProps) {
  return (
    <div className={`document-chat-markdown ${className ?? ''}`.trim()}>
      <Markdown breaks={false}
        components={{
          // 标题层级 — 三档字号 + 上下空间感
          h1: ({ children }) => <h1 className="chat-md-h1">{children}</h1>,
          h2: ({ children }) => <h2 className="chat-md-h2">{children}</h2>,
          h3: ({ children }) => <h3 className="chat-md-h3">{children}</h3>,
          h4: ({ children }) => <h4 className="chat-md-h4">{children}</h4>,

          // 段落 — 14px / line-height 1.75 / mb-3
          p: ({ children }) => <p className="chat-md-p">{children}</p>,

          // 列表 — ul 走琥珀小方块 marker；ol 走数字徽章
          ul: ({ children }) => <ul className="chat-md-ul">{children}</ul>,
          ol: ({ children }) => <ol className="chat-md-ol">{children}</ol>,
          li: ({ children }) => <li className="chat-md-li">{children}</li>,

          // 加粗 — 琥珀色高亮（与品牌呼应）
          strong: ({ children }) => <strong className="chat-md-strong">{children}</strong>,
          em: ({ children }) => <em className="chat-md-em">{children}</em>,

          // 引用块 — 左竖条琥珀色 + 斜体 + 米色背景
          blockquote: ({ children }) => <blockquote className="chat-md-blockquote">{children}</blockquote>,

          // 链接 — 紫色 + 下划线 hover + 新窗口
          a: ({ href, children }) => (
            <a
              href={href}
              target={href?.startsWith('http') ? '_blank' : undefined}
              rel={href?.startsWith('http') ? 'noopener noreferrer' : undefined}
              className="chat-md-a"
            >
              {children}
            </a>
          ),

          // 代码 — 行内代码 vs 块代码
          code: (props) => {
            const { className: cn, children, ...rest } = props as { className?: string; children?: ReactNode };
            const isBlock = /language-/.test(cn || '');
            if (isBlock) {
              const lang = (cn || '').replace(/^language-/, '');
              return (
                <span className="chat-md-codeblock">
                  {lang && <span className="chat-md-codeblock-lang">{lang}</span>}
                  <code {...rest} className={cn}>{children}</code>
                </span>
              );
            }
            return <code {...rest} className="chat-md-code-inline">{children}</code>;
          },
          pre: ({ children }) => <pre className="chat-md-pre">{children}</pre>,

          // 分隔线 — 渐隐 hairline
          hr: () => <hr className="chat-md-hr" />,
        }}
      >
        {content}
      </Markdown>
    </div>
  );
});
