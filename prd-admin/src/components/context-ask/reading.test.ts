import { describe, expect, it, vi } from 'vitest';
import type { AskMessage } from '../web-hosting/ask/askTypes';
import { buildAskHistory } from '../web-hosting/ask/askHistory';
import { contextualQuestions } from './followUps';
import { documentChanges } from './documentChanges';
import { getDocumentContent } from '@/services/real/documentStore';

vi.mock('@/services/real/documentStore', () => ({ getDocumentContent: vi.fn() }));

const first: AskMessage = { id: '1', role: 'user', content: '首批开放多少个名额？' };
const answer: AskMessage = { id: '2', role: 'assistant', content: '首批开放 37 个名额。[^1]\n\n[^1]: 周五发布，名额 37 个。' };

describe('连续追问', () => {
  it('过滤开场话题、仅出现在脚注中的话题和已问问题', () => {
    const reply = { ...answer, followUps: ['首批开放多少个名额?', '周五几点发布？', '预算分配方案？', '37 个名额怎么申请？', '37 个名额怎么申请?'] };
    expect(contextualQuestions(reply, [first, reply])).toEqual(['37 个名额怎么申请？']);
  });
  it('红包案例沿回答的新线索展开，不换个说法问同一个原因', () => {
    const question = { ...first, content: '为什么红包的优先级那么高？' };
    const reply = { ...answer, content: '红包活动还在发钱，应先暂停发放。报表副本可以重建，客户账本却可能无法恢复。', followUps: [
      '为何红包优先级这么高？', '为什么红包要优先处理？', '请总结本页最重要的结论，并给出原文依据。',
      '暂停发放后怎么验证止损？', '什么情况下要先修报表？', '怎么确认账本可以恢复？',
    ] };
    expect(contextualQuestions(reply, [question, reply])).toEqual([
      '暂停发放后怎么验证止损？', '什么情况下要先修报表？', '怎么确认账本可以恢复？',
    ]);
  });
  it('没有结构化追问时不拼模板，不把引用附录传回模型', () => {
    const questions = contextualQuestions(answer, [first, answer]);
    expect(questions).toEqual([]);
    expect(buildAskHistory([first, answer, first, { ...answer, error: '中断' }, first, { ...answer, streaming: true }]))
      .toEqual([{ role: 'user', content: first.content }, { role: 'assistant', content: '首批开放 37 个名额。' }]);
  });
});

describe('知识库局部改写', () => {
  it('同名选区只修改第二处，撤回使用保存后的版本，保留正文外的头部', async () => {
    const content = '---\ntitle: 首批\n---\n首批 37 人\n首批 37 人';
    vi.mocked(getDocumentContent).mockResolvedValue({ success: true, error: null, data: {
      entryId: 'doc', content, title: '示例.md', contentType: 'text/markdown', updatedAt: 'v1', fileUrl: null, hasContent: true,
    } });
    const write = vi.fn().mockResolvedValueOnce({ updatedAt: 'v2' }).mockResolvedValueOnce({ updatedAt: 'v3' });
    const fragment = { offset: content.lastIndexOf('37'), text: '37' };
    const snapshot = await documentChanges('doc', fragment, write, vi.fn());
    const undo = await snapshot.apply(fragment, 0, 2, '55');
    const changed = content.slice(0, -4) + '55 人';
    expect(write).toHaveBeenCalledWith('doc', changed, 'v1', expect.objectContaining({ undo: false, offset: fragment.offset }));
    await expect(undo.undo('v2')).rejects.toThrow('已有新版本');
    expect(write).toHaveBeenCalledTimes(1);
    vi.mocked(getDocumentContent).mockResolvedValue({ success: true, error: null, data: {
      entryId: 'doc', content: changed, title: '示例.md', contentType: 'text/markdown', updatedAt: 'v2', fileUrl: null, hasContent: true,
    } });
    await expect(undo.undo('v2')).resolves.toBe('v3');
    expect(write).toHaveBeenLastCalledWith('doc', content, 'v2', expect.objectContaining({ undo: true, offset: fragment.offset }));
  });
});
