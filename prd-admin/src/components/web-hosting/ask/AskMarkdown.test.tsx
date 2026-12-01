// @vitest-environment jsdom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { AskMarkdown } from './AskMarkdown';

let root: Root;
let container: HTMLDivElement;
beforeEach(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  HTMLElement.prototype.scrollIntoView = vi.fn();
  container = document.createElement('div'); document.body.appendChild(container); root = createRoot(container);
});
afterEach(() => {
  act(() => root.unmount()); container.remove(); vi.restoreAllMocks(); vi.unstubAllGlobals();
  Reflect.deleteProperty(HTMLElement.prototype, 'scrollIntoView');
});
const badge = () => container.querySelector<HTMLAnchorElement>('.ask-citation-badge')!;
const popup = () => document.querySelector<HTMLElement>('[role="dialog"][aria-label="引用原文"]')!;
const content = '结论[^1]。\n\n再次引用[^1]。\n\n[^1]: 原文条件。';

describe('问答来源小标', () => {
  it('中文标签紧邻正文或粗体内部留空格时不外露星号，保留时间与来源小标', () => {
    act(() => root.render(<AskMarkdown content={'- **周二至周五：**14:00—19:00[^1]\n- **周六至周日： **09:30—17:30[^1]\n- **每周一：**闭馆整理[^1]\n- **节假日： **开放安排尚未确定，请勿以本页为准。[^1]\n\n[^1]: 图书角开放时间原文。'} />));
    expect(container.querySelectorAll('li strong')).toHaveLength(4);
    expect(container.textContent).not.toContain('**');
    expect(container.textContent).toContain('14:00—19:00');
    expect(container.textContent).toContain('09:30—17:30');
    expect(container.querySelectorAll('[data-citation-badge]')).toHaveLength(4);
  });

  it('转义星号、代码、未成对星号及原有粗体不被兼容处理改坏', () => {
    act(() => root.render(<AskMarkdown content={'\\*\\*原样：\\*\\*文字\n\n`**代码：**文字`\n\n```text\n**块代码：**文字\n```\n\n**未闭合\n\n**正常加粗** 与 ***粗斜体***'} />));
    expect(container.textContent).toContain('**原样：**文字');
    expect(container.querySelector('code')?.textContent).toBe('**代码：**文字');
    expect(container.querySelector('pre')?.textContent).toContain('**块代码：**文字');
    expect(container.textContent).toContain('**未闭合');
    expect([...container.querySelectorAll('strong')].map((node) => node.textContent)).toEqual(['正常加粗', '粗斜体']);
  });
  it('段末显示短编号，点击就地查看带网页名称的短摘录，完整片段按需展开', () => {
    const quote = '原文开头。' + '用于核对的原文内容。'.repeat(70) + '仅适用于已审核订单。';
    act(() => root.render(<AskMarkdown sourceTitle="扫码风控架构设计演示文稿" content={`结论[^1]。\n\n[^1]: ${quote}`} />));
    const citations = container.querySelector<HTMLDetailsElement>('.ask-citations')!;
    expect(citations.open).toBe(false);
    expect(badge().textContent).toBe('1');
    expect(container.querySelector('sup')).toBeNull();
    expect(popup()).toBeNull();
    const hash = window.location.hash;
    act(() => badge().click());
    expect(popup()?.textContent).toContain('扫码风控架构设计演示文稿');
    expect(citations.open).toBe(false);
    const excerpt = popup().querySelector('.ask-citation-excerpt')!;
    const toggle = popup().querySelector<HTMLButtonElement>('.ask-citation-card > button')!;
    expect(excerpt.classList.contains('ask-citation-preview')).toBe(true);
    expect(toggle.getAttribute('aria-expanded')).toBe('false');
    act(() => toggle.click());
    expect(popup().querySelector('p')!.textContent).toBe(quote);
    expect(excerpt.classList.contains('ask-citation-preview')).toBe(false);
    act(() => toggle.click());
    expect(excerpt.classList.contains('ask-citation-preview')).toBe(true);
    act(() => popup().querySelector<HTMLButtonElement>('[aria-label="关闭引用"]')!.click());
    expect(popup()).toBeNull(); expect(document.activeElement).toBe(badge());
    expect(window.location.hash).toBe(hash);
  });

  it('同段不同句的引用合并到段末，真实片段去重', () => {
    act(() => root.render(<AskMarkdown sourceTitle="本页标题" content={'合并结论[^1] [^2]。另一句[^1]。\n\n[^1]: 第一处原文。\n\n[^2]: 第二处原文。'} />));
    expect(container.querySelectorAll('.ask-citation-badge')).toHaveLength(1);
    expect(badge().textContent).toBe('1+1');
    expect(badge().parentElement?.parentElement?.textContent).toBe('合并结论 。另一句。1+1');
    act(() => badge().click());
    expect(popup().querySelectorAll('.ask-citation-card')).toHaveLength(2);
    expect(popup().textContent).toContain('第一处原文。');
    expect(popup().textContent).toContain('第二处原文。');
    act(() => popup().dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true })));
    expect(popup()).toBeNull(); expect(document.activeElement).toBe(badge());
    act(() => root.render(<AskMarkdown content={'重复[^1][^1]。\n\n[^1]: 相同原文。'} />));
    expect(container.querySelectorAll('.ask-citation-badge')).toHaveLength(1);
    expect(container.querySelector('.ask-citation-badge-count')).toBeNull();
  });

  it('多条回答的引用独立，重复及合并引用返回正确的小标而不改变路由', () => {
    act(() => root.render(<><AskMarkdown content={content} /><AskMarkdown content={content} /></>));
    const answers = container.querySelectorAll('.ask-md');
    const ids = [...container.querySelectorAll('[id]')].map((node) => node.id);
    expect(new Set(ids).size).toBe(ids.length);
    const hash = window.location.hash;
    for (const answer of answers) {
      const citations = answer.querySelector<HTMLDetailsElement>('.ask-citations')!;
      act(() => citations.querySelector('summary')!.click());
      const refs = answer.querySelectorAll<HTMLAnchorElement>('.ask-citation-badge');
      const backs = answer.querySelectorAll<HTMLAnchorElement>('.ask-citation-actions a');
      expect(backs).toHaveLength(2);
      act(() => backs[1].click());
      expect(document.activeElement).toBe(refs[1]);
      expect(window.location.hash).toBe(hash);
      expect(answer.querySelector('[id$="footnote-label"]')?.textContent).toBe('引用原文');
    }
    act(() => root.render(<AskMarkdown content={'结论[^1][^2]。\n\n[^1]: 原文一。\n\n[^2]: 原文二。'} />));
    act(() => container.querySelector('summary')!.click());
    act(() => container.querySelectorAll<HTMLAnchorElement>('.ask-citation-actions a')[1].click());
    expect(document.activeElement).toBe(badge());
  });

  it('末尾引用栏仍可按需展开，压缩预览不丢弃原文尾部条件', () => {
    const quote = '正文内容。'.repeat(50) + '不适用于已开票订单。';
    act(() => root.render(<AskMarkdown content={`结论[^1]。\n\n[^1]: ${quote}`} />));
    const citations = container.querySelector<HTMLDetailsElement>('.ask-citations')!;
    expect(citations.querySelector('summary')?.textContent).toBe('引用 · 1');
    const full = citations.querySelector<HTMLElement>('.ask-citation-excerpt')!;
    expect(full.classList.contains('ask-citation-preview')).toBe(true);
    act(() => citations.querySelector('summary')!.click());
    act(() => citations.querySelector('button')!.click());
    expect(full.classList.contains('ask-citation-preview')).toBe(false);
    expect(full.textContent?.trim()).toBe(quote);
  });

  it('把服务端转义过的原文标题、加粗和表格在浮层及引用列表里渲染为 Markdown', () => {
    const excerpt = [
      '\\#\\# 结论',
      '\\*\\*优先整改\\*\\*',
      '',
      '\\| 项目 \\| 标准 \\|',
      '\\| \\-\\-\\- \\| \\-\\-\\- \\|',
      '\\| MAP \\| 合并门禁 \\|',
    ].join('\n    ');
    act(() => root.render(<AskMarkdown content={`依据[^1]。\n\n[^1]: ${excerpt}`} />));
    act(() => badge().click());
    for (const source of [popup(), container.querySelector('.ask-citation-note')!]) {
      expect(source.querySelector('.ask-citation-excerpt h2')?.textContent).toBe('结论');
      expect(source.querySelector('.ask-citation-excerpt strong')?.textContent).toBe('优先整改');
      expect(source.querySelector('.ask-citation-excerpt td')?.textContent).toBe('MAP');
    }
  });

  it('原文二次渲染保留泛型和 HTML 示例的字面内容', () => {
    const excerpt = String.raw`支持 List\<T\> 和 \<div\>容器\</div\>。`;
    act(() => root.render(<AskMarkdown content={`依据[^1]。\n\n[^1]: ${excerpt}`} />));
    act(() => badge().click());
    for (const source of [popup(), container.querySelector('.ask-citation-note')!]) {
      expect(source.querySelector('.ask-citation-excerpt p')?.textContent).toBe('支持 List<T> 和 <div>容器</div>。');
      expect(source.querySelector('.ask-citation-excerpt p div, .ask-citation-excerpt t')).toBeNull();
    }
  });

  it('引用中的原文脚注标记和定义完整可读，且不会生成新的跳转链接', () => {
    const excerpt = '信息来自资料\\[^原注\\]。\n    \n    \\[^原注\\]: 记录了备案日期。';
    act(() => root.render(<AskMarkdown content={`依据[^1]。\n\n[^1]: ${excerpt}`} />));
    act(() => badge().click());
    for (const source of [popup(), container.querySelector('.ask-citation-note')!]) {
      const contentNode = source.querySelector('.ask-citation-excerpt')!;
      expect(contentNode.textContent).toContain('信息来自资料[^原注]。');
      expect(contentNode.textContent).toContain('[^原注]: 记录了备案日期。');
      expect(contentNode.querySelector('a[href^="#"]')).toBeNull();
    }
  });

  it('小标和浮层不执行原始HTML或危险链接，正常外链仍安全打开', () => {
    act(() => root.render(<AskMarkdown sourceTitle={'<img src=x onerror=alert(1)>'} content={'结论[^1]。[来源](https://example.com)\n\n[^1]: 引文 [危险](javascript:alert(1)) <script>alert(1)</script>'} />));
    act(() => badge().click());
    expect(document.querySelector('script')).toBeNull();
    expect(document.querySelector('img')).toBeNull();
    expect(document.querySelector('a[href^="javascript:"]')).toBeNull();
    const external = container.querySelector<HTMLAnchorElement>('a[href="https://example.com"]')!;
    expect(external.target).toBe('_blank'); expect(external.rel).toBe('noopener noreferrer');
    act(() => window.dispatchEvent(new Event('blur')));
    expect(popup()).toBeNull();
  });

  it('普通答案和未引用的定义不出现空小标或引用栏', () => {
    act(() => root.render(<AskMarkdown content={'1. 风险分\n2. 置信度\n3. 业务价值\n\n[^unused]: 未使用的原文。'} />));
    expect(container.querySelector('.ask-citations')).toBeNull();
    expect(container.querySelector('.ask-citation-badge')).toBeNull();
    expect(container.querySelectorAll('ol li')).toHaveLength(3);
    expect(container.textContent).toContain('业务价值');
    expect(container.textContent).not.toContain('未使用的原文');
  });
});
