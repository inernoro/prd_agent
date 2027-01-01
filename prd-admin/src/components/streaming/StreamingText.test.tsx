import { describe, expect, it } from 'vitest';
import { renderToStaticMarkup } from 'react-dom/server';
import { StreamingText } from './StreamingText';

describe('StreamingText maxTailChars (尾部窗口 + 绝对 offset key 不闪烁)', () => {
  function countTokenSpans(html: string): number {
    return (html.match(/streaming-u/g) || []).length;
  }

  it('text 短于 maxTailChars 时, 首帧不拆开同一短语', () => {
    const html = renderToStaticMarkup(
      <StreamingText text="hello world" streaming maxTailChars={100} cursor={false} />,
    );
    expect(countTokenSpans(html)).toBe(1);
    expect(html).toContain('hello world');
  });

  it('text 远大于 maxTailChars 时, span 数量被 cap 住 (防爆炸)', () => {
    // 10000 字符全英文 = ~1700 个词
    const longText = ('word '.repeat(2000)).trim();
    const html = renderToStaticMarkup(
      <StreamingText text={longText} streaming maxTailChars={100} cursor={false} />,
    );
    const count = countTokenSpans(html);
    // 100 字符尾部最多容纳 ~20 个 'word ' (每词5字符)
    // 应 << 1700 (假如未 cap 会渲染的数量)
    expect(count).toBeLessThan(50);
    expect(count).toBeGreaterThan(0);
  });

  it('text 远大于 maxTailChars 时, 输出带省略符 …', () => {
    const longText = 'a'.repeat(500);
    const html = renderToStaticMarkup(
      <StreamingText text={longText} streaming maxTailChars={100} cursor={false} />,
    );
    expect(html).toContain('…');
  });

  it('未传 maxTailChars 时保留全文', () => {
    const text = 'word '.repeat(50).trim();
    const html = renderToStaticMarkup(
      <StreamingText text={text} streaming cursor={false} />,
    );
    expect(html.replace(/<[^>]+>/g, '')).toBe(text);
    expect(countTokenSpans(html)).toBe(1);
  });

  it('CJK 以短句显示，尾部窗口不逐字创建节点', () => {
    const text = '一二三四五六七八九十一二三四五六七八九十一二三四五六七八九十一二三四五六七八九十';
    const html = renderToStaticMarkup(
      <StreamingText text={text} streaming maxTailChars={10} cursor={false} />,
    );
    expect(html.replace(/<[^>]+>/g, '')).toBe('…一二三四五六七八九十');
    expect(countTokenSpans(html)).toBe(1);
  });

  it('animateTailChars 不截断全文, 但只对尾部生成动画 span', () => {
    const longText = ['起因说明', 'word '.repeat(200), '结尾结论'].join('\n');
    const html = renderToStaticMarkup(
      <StreamingText text={longText} streaming animateTailChars={60} cursor={false} />,
    );
    const textOnly = html.replace(/<[^>]+>/g, '');

    expect(textOnly).toContain('起因说明');
    expect(textOnly).toContain('结尾结论');
    expect(countTokenSpans(html)).toBeLessThan(50);
  });

  it('block 模式输出块级换行约束类', () => {
    const html = renderToStaticMarkup(
      <StreamingText text={'第一行\n第二行'} streaming block cursor={false} />,
    );

    expect(html).toContain('streaming-text--block');
    expect(html).toContain('<br/>');
  });
});
