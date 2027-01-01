import { memo, type ComponentProps } from 'react';
import { Markdown } from '@/components/markdown/Markdown';
import { closeOpenMarkdown } from './streamingMarkdown';
import { remarkLooseStrong } from './remarkLooseStrong';
import { rehypeStreamingText, StreamingMarkdownSpan } from './rehypeStreamingText';
import { useReadableStream } from './useReadableStream';
import './aiAnswer.css';

type Props = Omit<ComponentProps<typeof Markdown>, 'children'> & {
  text: string;
  streaming?: boolean;
  className?: string;
};

/** 一个入口接收原始累计文本。专业编辑器可以保留图表、引用、代码复制等渲染器。 */
export const AiAnswer = memo(function AiAnswer({ text, streaming = false, ...props }: Props) {
  const shown = useReadableStream(text, streaming);
  return <AnswerBody text={shown} streaming={streaming} {...props} />;
});

// 输入事件比人能看清的短句多得多。没有新句子时也不要重新解析整篇 Markdown。
const AnswerBody = memo(function AnswerBody({
  text, streaming, className, components, remarkPlugins, rehypePlugins, ...props
}: Props) {
  return <div className={`ai-answer ${className ?? ''}`.trim()}>
    <Markdown {...props}
      remarkPlugins={[remarkLooseStrong, ...(remarkPlugins ?? [])]}
      rehypePlugins={[...(rehypePlugins ?? []), [rehypeStreamingText, { streaming }]]}
      components={{ span: StreamingMarkdownSpan, ...components }}>
      {streaming ? closeOpenMarkdown(text) : text}
    </Markdown>
  </div>;
});
