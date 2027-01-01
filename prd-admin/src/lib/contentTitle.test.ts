import { describe, expect, it } from 'vitest';
import { resolveEntryTitle, usesContentTitle } from './contentTitle';

describe('知识库的对话笔记标题', () => {
  const note = { id: 'note', title: '骑行清单', isFolder: false, metadata: { kind: 'chat-note' } };
  const article = { id: 'text', title: '演示.md', isFolder: false };
  const lines = new Map([['note', '集合点：青松桥'], ['text', '共享文档']]);

  it('混合目录默认保留笔记名，其他文档仍可从正文提取标题', () => {
    expect(resolveEntryTitle(note, undefined, lines)).toBe('骑行清单');
    expect(resolveEntryTitle(article, undefined, lines)).toBe('共享文档');
    expect(resolveEntryTitle({ ...note, title: '新名字' }, undefined, lines)).toBe('新名字');
    expect(resolveEntryTitle({ ...note, title: '  ' }, undefined, lines)).toBe('集合点：青松桥');
  });

  it('明确选择的正文或文件名优先，按钮和实际文字一致', () => {
    expect(usesContentTitle(note, undefined)).toBe(false);
    expect(usesContentTitle(note, true)).toBe(true);
    expect(resolveEntryTitle(note, true, lines)).toBe('集合点：青松桥');
    expect(resolveEntryTitle(article, false, lines)).toBe('演示.md');
    expect(resolveEntryTitle(note, true, new Map())).toBe('骑行清单');
    expect(resolveEntryTitle({ ...article, isFolder: true }, true, lines)).toBe('演示.md');
  });
});
