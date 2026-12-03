import { describe, expect, it } from 'vitest';
import type { DocBrowserEntry } from '../DocBrowser';
import { commonIconKind, folderDisplayName, resolveRowSlot, rowIconKind, soleFolderId, splitDocType } from '../docBrowserRow';

const doc = (id: string, extra: Partial<DocBrowserEntry> = {}): DocBrowserEntry =>
  ({ id, title: `${id}.md`, isFolder: false, sourceType: 'upload', contentType: 'text/markdown', fileSize: 0, createdAt: '2026-12-01T00:00:00Z', ...extra });
const none = { contentMatch: false, fresh: false, verdict: false, primary: false };

describe('左侧目录的一行', () => {
  it('右边只放一样，按要紧程度取第一个', () => {
    const all = { contentMatch: true, fresh: true, verdict: true, primary: true, type: '设计' };
    expect(resolveRowSlot(doc('a'), { ...all, percent: 40 })).toEqual({ kind: 'progress', percent: 40 });
    expect(resolveRowSlot(doc('a'), all)).toEqual({ kind: 'match' });
    expect(resolveRowSlot(doc('a'), { ...all, contentMatch: false })).toEqual({ kind: 'fresh' });
    expect(resolveRowSlot(doc('a'), { ...none, primary: true, type: '设计' })).toEqual({ kind: 'primary' });
    expect(resolveRowSlot(doc('a'), none)).toBeUndefined();
  });

  it('只拆认得的类型后缀，其余标题原样保留', () => {
    expect(splitDocType('CDS 债务体系 · 设计')).toEqual({ name: 'CDS 债务体系', type: '设计' });
    expect(splitDocType('李白 · 将进酒')).toEqual({ name: '李白 · 将进酒' });
    expect(splitDocType('CDS 总体架构 · 设计.md')).toEqual({ name: 'CDS 总体架构', type: '设计' });
    expect(splitDocType('会议.m4a')).toEqual({ name: '会议.m4a' });
    expect(splitDocType(' · 设计')).toEqual({ name: ' · 设计' });
  });

  it('普通文字没有图标；整库同一种时那种图标也不重复', () => {
    const audio = doc('rec', { title: '会议.mp3', contentType: 'audio/mpeg' });
    expect(rowIconKind(doc('a'))).toBeUndefined();
    const kind = rowIconKind(audio);
    expect(kind).toBeTruthy();
    expect(commonIconKind([audio, audio, doc('a')])).toBe(kind);
    expect(commonIconKind([audio, doc('a'), doc('b')])).toBeUndefined();
  });

  it('只有一个顶层文件夹装着几乎所有文档时才展开它', () => {
    const folder = doc('repo', { title: 'owner/repo/doc', isFolder: true, sourceType: 'github_directory' });
    const inside = Array.from({ length: 18 }, (_, i) => doc(`f${i}`));
    const map = new Map([['repo', inside]]);
    expect(soleFolderId([folder, doc('x'), doc('y')], map)).toBe('repo');
    expect(soleFolderId([folder, doc('x'), doc('y'), doc('z')], map)).toBeUndefined();
    expect(soleFolderId([folder, { ...folder, id: 'other' }], map)).toBeUndefined();
    expect(soleFolderId([folder], new Map())).toBeUndefined();
    expect(folderDisplayName(folder)).toBe('doc');
  });
});
