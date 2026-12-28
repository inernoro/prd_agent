import { describe, expect, it } from 'vitest';
import { lessonEntries } from './lesson';
import type { QcAttachment } from './types';

const article: QcAttachment = {
  id: 'a', kind: 'kb', name: '实战课', meta: '教程', status: 'ready', knowledge: { storeId: 's', entryId: 'e' },
};

describe('知识库交互课', () => {
  it('只提交文档引用和服务端已保存的附件编号', () => {
    expect(lessonEntries([article])).toEqual([{ attachmentId: 'a', storeId: 's', entryId: 'e' }]);
  });
  it('不把未就绪、混合、重复和无来源材料当成课程', () => {
    expect(lessonEntries([])).toBeNull();
    expect(lessonEntries([{ ...article, status: 'reading' }])).toBeNull();
    expect(lessonEntries([article, { ...article, kind: 'doc' }])).toBeNull();
    expect(lessonEntries([article, article])).toBeNull();
    expect(lessonEntries([{ ...article, knowledge: undefined }])).toBeNull();
  });
});
