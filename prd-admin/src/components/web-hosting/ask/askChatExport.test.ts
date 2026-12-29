// @vitest-environment jsdom
import { expect, it, vi } from 'vitest';
import { formatAskChat } from './askChatExport';
import type { AskMessage } from './askTypes';

vi.mock('@/components/markdown/markdownTable.css?inline', async () => {
  const { readFileSync } = await import('node:fs');
  const { resolve } = await import('node:path');
  return { default: readFileSync(resolve(__dirname, '../../markdown/markdownTable.css'), 'utf8') };
});

const title = '安全 <项目>';
const messages: AskMessage[] = [
  { id: 'u1', role: 'user', content: '<script>读者原话</script>' },
  {
    id: 'a1', role: 'assistant', ratingToken: 'private-rating-token', thinking: 'internal-thinking',
    content: '### 检查项\n\n| 项目 | 结果 |\n| --- | --- |\n| MAP | **完成**[^1] |\n\n[^1]: \\#\\# 发布记录\n    支持 List\\<T\\>。 [危险](javascript:alert%281%29) ![远程图片](https://example.com/tracker.png)',
  },
  { id: 'u2', role: 'user', content: '下一步是什么？' },
  { id: 'a2', role: 'assistant', content: '查看回归[^1]。支持 List<T>。\n\n<script>原文标签示例</script>\n\n[^1]: 回归记录。' },
];

it('HTML 是独立文档，保留对话、表格与来源，链接定位只命中各自回答', () => {
  const markup = formatAskChat(title, messages, 'html');
  const document = new DOMParser().parseFromString(markup, 'text/html');
  expect(markup).toMatch(/^<!DOCTYPE html>/);
  expect(document.querySelector('h1')?.textContent).toBe(title);
  expect([...document.querySelectorAll('article')].map((turn) => turn.className)).toEqual([
    'chat-message user', 'chat-message assistant', 'chat-message user', 'chat-message assistant',
  ]);
  expect(document.querySelector('td strong')?.textContent).toBe('完成');
  expect(document.querySelector('details h2:not(.sr-only)')?.textContent).toBe('发布记录');
  expect(document.querySelector('details')?.textContent).toContain('支持 List<T>。');
  expect(document.querySelectorAll('.assistant .bubble')[1]?.textContent).toContain('支持 List<T>。');
  expect(document.querySelectorAll('.assistant .bubble')[1]?.textContent).toContain('<script>原文标签示例</script>');
  expect(document.querySelectorAll('img, script, a[href^="javascript:"]')).toHaveLength(0);
  expect(document.querySelector('.user .bubble')?.textContent).toBe(messages[0].content);
  expect(markup).not.toMatch(/private-rating-token|internal-thinking/);
  const refs = [...document.querySelectorAll<HTMLAnchorElement>('sup a')];
  expect(refs).toHaveLength(2);
  expect(new Set(refs.map((ref) => ref.hash)).size).toBe(2);
  for (const ref of refs) expect(document.getElementById(ref.hash.slice(1))?.closest('article')).toBe(ref.closest('article'));
});

it('独立 HTML 保留表格样式选择器与短列不换行规则', () => {
  const document = new DOMParser().parseFromString(formatAskChat(title, messages, 'html'), 'text/html');
  const css = document.querySelector('style')?.textContent ?? '';

  expect(css).not.toContain('&gt;');
  expect(css).toMatch(/\.markdown-table-scroll\s*>\s*table\s*>\s*thead\s*\{/);
  expect(css).toMatch(/\[data-markdown-column="short"\][^{]*\{\s*white-space:\s*nowrap/);
});

it('Markdown 保留各轮正文和独立的脚注，保留中断前的内容并标明状态', () => {
  const markdown = formatAskChat(title, [
    ...messages,
    { id: 'a3', role: 'assistant', content: '未完成的正文[引用:2]', error: '已停止回答' },
  ], 'md');
  expect(markdown).toContain('## 我\n\n下一步是什么？');
  expect(markdown).toContain('**完成**[^2-1]');
  expect(markdown).toContain('[^2-1]: \\#\\# 发布记录');
  expect(markdown).toContain('查看回归[^4-1]。支持 List<T>。');
  expect(markdown).toContain('[^4-1]: 回归记录。');
  expect(markdown).toContain('AI 助手（回答未完成）\n\n未完成的正文');
  expect(markdown).not.toMatch(/\[引用:|private-rating-token|internal-thinking/);
});

it('导出区分主动停止和实际错误，保留可读的片段', () => {
  for (const format of ['html', 'md'] as const) {
    const text = formatAskChat('读本', [{ id: 'a', role: 'assistant', content: '交付 24 项[引用:4][引用:5', stopped: true }], format);
    expect(text).toContain('已停止');
    expect(text).toContain('交付 24 项');
    expect(text).not.toMatch(/回答未完成|\[引用:/);
  }
});
