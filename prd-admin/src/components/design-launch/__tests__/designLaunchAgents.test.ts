import { describe, expect, it } from 'vitest';
import { parseDesignArtifactLaunch } from '@/lib/designArtifactLaunch';
import { buildGenerateLaunchPath, contentSourceEntryId } from '../designLaunchAgents';

describe('用内容做成网页的深链', () => {
  it('入口构造的深链能被工作台原样解析回来源', () => {
    const source = { storeId: 'store-a', entryId: 'entry-b', title: '周会 & 复盘', storeName: '团队知识库' };
    const path = buildGenerateLaunchPath(source);
    expect(path.startsWith('/web-pages?')).toBe(true);
    expect(parseDesignArtifactLaunch(path.slice(path.indexOf('?')))).toEqual({
      sourceStoreId: 'store-a',
      sourceEntryId: 'entry-b',
      sourceTitle: '周会 & 复盘',
      sourceStoreName: '团队知识库',
    });
    // 已经删掉的网页 PPT 深链不再认，免得老书签打开一个空的生成页
    expect(parseDesignArtifactLaunch('?designTarget=html-ppt&sourceStore=s&sourceEntry=e&sourceTitle=t')).toBeNull();
  });
});

describe('条目正文落在哪一条', () => {
  it('音频条目取转录笔记：旧数据指向独立笔记，新数据指向自身', () => {
    expect(contentSourceEntryId({ id: 'audio', contentType: 'audio/webm', metadata: { transcribe_entry_id: 'note' } })).toBe('note');
    expect(contentSourceEntryId({ id: 'audio', contentType: 'Audio/MP4', metadata: { transcribe_entry_id: 'audio' } })).toBe('audio');
    expect(contentSourceEntryId({ id: 'video', contentType: 'video/mp4', metadata: { transcribe_entry_id: 'note-v' } })).toBe('note-v');
  });

  it('没有转录或不是音视频：就是条目自身', () => {
    expect(contentSourceEntryId({ id: 'audio', contentType: 'audio/webm' })).toBe('audio');
    expect(contentSourceEntryId({ id: 'audio', contentType: 'audio/webm', metadata: { transcribe_entry_id: '  ' } })).toBe('audio');
    // 普通文档即便带了这个键也不跟：只有音视频的正文才在转录稿上
    expect(contentSourceEntryId({ id: 'doc', contentType: 'text/markdown', metadata: { transcribe_entry_id: 'x' } })).toBe('doc');
    expect(contentSourceEntryId({ id: 'doc' })).toBe('doc');
  });
});
