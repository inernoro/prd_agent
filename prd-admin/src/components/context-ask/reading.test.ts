import { describe, expect, it, vi } from 'vitest';
import { matchesQuestion, type AskMessage } from '../web-hosting/ask/askTypes';
import { readingHistory } from '@/pages/document-store/knowledgeContext';
import { buildAskHistory } from '../web-hosting/ask/askHistory';
import { contextualQuestions, shownFollowUps } from './followUps';
import { documentChanges } from './documentChanges';
import { getDocumentContent } from '@/services/real/documentStore';

vi.mock('@/services/real/documentStore', () => ({ getDocumentContent: vi.fn() }));

const first: AskMessage = { id: '1', role: 'user', content: '首批开放多少个名额？' };
const answer: AskMessage = { id: '2', role: 'assistant', content: '首批开放 37 个名额。[^1]\n\n[^1]: 周五发布，名额 37 个。' };

describe('连续追问', () => {
  const report = { kind: 'market', id: 'm', label: '月报' } as const;
  it('只用技能时，推荐围绕主要结论，不把报告里的举例或标题月份当话题', () => {
    const request = { ...first, content: '', skill: report };
    const reply = { ...answer, content: '# 青禾计划｜12 月月报\n\n**需求交付量增长，但提醒功能延期。**\n\n典型需求：骑行路线卡的产品需求需要改写。\n\n本月另有两批试点。',
      followUps: ['如何验收骑行路线卡的产品需求？', '12 月的两批试点各有多少名额？', '提醒功能延期会影响哪次复盘？'] };
    const messages = [request, reply];
    expect(contextualQuestions(reply, messages)).toEqual(reply.followUps.slice(2));
    expect(shownFollowUps(messages)).toEqual(reply.followUps.slice(2));
  });
  it('技能附言指定的细节可以继续问，单凭相同数字不能换话题', () => {
    const request = { ...first, content: '重点看路线卡', skill: report };
    const reply = { ...answer, content: '12 月交付量增长。\n\n路线卡需要改写。', followUps: [
      '12 月的缺陷修复率是多少？', '如何验收路线卡？', '交付增长能否抵消顺延的影响？',
    ] };
    expect(contextualQuestions(reply, [request, reply])).toEqual(reply.followUps.slice(1));
  });
  it('只用技能时保留核心指标的新条件，不用正文里的同义例子补满三条', () => {
    const request = { ...first, content: '', skill: report };
    const reply = { ...answer, content: '# 目标看板\r\n\r\n首日完成率尚未达标，提醒功能延期。\r\n\r\n需要把路线卡的产品需求拆成任务。',
      followUps: ['如何把路线卡的产品需求拆成可验收的功能任务？', '如果首日完成率恰好达到 65%，需要回滚吗？'] };
    expect(contextualQuestions(reply, [request, reply])).toEqual(reply.followUps.slice(1));
  });
  it('技能范围按轮次更新，空结果不凑数，后续普通提问仍可探索相同例子', () => {
    const request = { ...first, content: '', skill: report };
    const reply = { ...answer, content: '提醒功能延期。\n\n举例说明路线卡。', followUps: ['如何验收路线卡？'] };
    expect(contextualQuestions(reply, [request, reply])).toEqual([]);
    const next = { ...reply, id: '4' };
    const messages = [request, reply, { ...first, id: '3', content: '介绍一下举例的产品' }, next];
    expect(contextualQuestions(next, messages)).toEqual(next.followUps);
    expect(shownFollowUps(messages)).toEqual(next.followUps);
  });
  it('过滤开场话题、仅出现在脚注中的话题和已问问题', () => {
    const reply = { ...answer, followUps: ['首批开放多少个名额?', '周五几点发布？', '预算分配方案？', '37 个名额怎么申请？', '37 个名额怎么申请?'] };
    expect(contextualQuestions(reply, [first, reply])).toEqual(['37 个名额怎么申请？']);
  });
  it('正文引用里给出的事实不再推荐，保留下一步的操作问题', () => {
    const reply: AskMessage = { ...answer, content: '“XM27 的报名地点在西门茶亭，**确认口令是白鹭**。” [1]', followUps: [
      'XM27 的确认口令是什么？', '报名地点在哪里？', '忘记确认口令怎么办？',
    ] };
    const messages = [first, reply];
    expect(contextualQuestions(reply, messages)).toEqual(['忘记确认口令怎么办？']);
    expect(shownFollowUps(messages)).toEqual(['忘记确认口令怎么办？']);
  });
  it('明确给出的字段不再追问，不把不同对象或未知值当成已答', () => {
    const reply: AskMessage = { ...answer, content: '周六的报名人数为 37 人。周日的报名人数尚未公布。集合地点：北门。', followUps: [
      '周六的报名人数是多少？', '周日的报名人数是多少？', '集合地点是哪里？', '报名人数临时增加怎么办？',
    ] };
    expect(contextualQuestions(reply, [first, reply])).toEqual(['周日的报名人数是多少？', '报名人数临时增加怎么办？']);
  });
  it('只在可见正文中核对事实，问题原句与折起的引用附录不算答案', () => {
    const reply = { ...answer, content: '确认口令是什么？集合地点：待确认。[^1]\n\n[^1]: 确认口令是白鹭。', followUps: [
      '确认口令是什么？', '集合地点在哪里？',
    ] };
    expect(contextualQuestions(reply, [first, reply])).toEqual(reply.followUps);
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
  it('上一轮已展示但没点击的追问不改写重推，没展示过的仍可用', () => {
    const firstAnswer = { ...answer, content: '上午只开放半天，下午仍可到市集。', followUps: [
      '下午几点收摊？', '市集有几家店？', '需要预约吗？', '上午几点开门？', '市集能带宠物吗？',
    ] };
    const next = { ...answer, id: '4', content: '周六下午可以逛市集，入口接受预约。', followUps: [
      '周六下午几点收摊？', '市集有几家店？', '需要预约吗？', '市集能带宠物吗？',
    ] };
    const messages = [first, firstAnswer, { ...first, id: '3', content: '怎么进门？' }, next];
    expect(contextualQuestions(next, messages)).toEqual(['需要预约吗？', '市集能带宠物吗？']);
    expect(contextualQuestions(next, [first, { ...firstAnswer, error: '失败' }, next])).toContain('周六下午几点收摊？');
    expect(contextualQuestions({ ...next, streaming: true }, messages)).toEqual([]);
  });
  it('相同的恢复条件换个问法不再推荐，其他阈值和恢复后的处置仍可追问', () => {
    const firstReply = { ...answer, content: '红包投放可以先恢复到 5%。',
      followUps: ['红包投放满足什么条件后可以恢复到5%？'] };
    const next = { ...answer, id: '4', content: '先确认余额，再恢复红包投放，异常时暂停。', followUps: [
      '红包投放需要满足哪些条件才能恢复到 5%？', '红包投放恢复前需要满足哪些条件？',
      '红包投放需要满足哪些条件才能恢复到 10%？',
      '红包投放恢复到 5% 后出现异常怎么办？',
    ] };
    const messages = [first, firstReply, { ...first, id: '3', content: '如何止损？' }, next];
    expect(contextualQuestions(next, messages)).toEqual(next.followUps.slice(2));
    expect(contextualQuestions(next, [{ ...first, content: firstReply.followUps[0] }, next])).toEqual(next.followUps.slice(2));
  });
  it('移动词序后，已经问过的百分比和条件不再出现', () => {
    const old = { ...answer, id: 'r1', content: '满足条件后恢复红包投放。', followUps: [
      '红包投放需要满足哪些条件才能恢复到 5%？',
    ] };
    const fresh = { ...answer, id: 'r2', content: '红包投放的进度需要核实。', followUps: [
      '恢复5%的投放需要满足哪些条件？', '恢复5%的投放后如何核实损失？', '恢复10%的投放需要满足哪些条件？',
    ] };
    expect(contextualQuestions(fresh, [first, old, { ...first, id: 'u2', content: '后来呢？' }, fresh]))
      .toEqual(fresh.followUps.slice(1));
  });
  it('同组已推荐恢复条件和观察比例，再拼成一句仍是原来的条件，真正的新比例保留', () => {
    const older = { ...answer, content: '红包活动要暂停投放，财务核对扣款。', followUps: [
      '暂停红包投放后，财务和值班经理分别要做什么？',
      '红包活动满足哪些条件才能恢复投放？', '恢复 5% 的投放后，需要观察多久？',
    ] };
    const question = { ...first, id: 'u2', content: older.followUps[0] };
    const newer = { ...answer, id: 'r2', content: '财务按活动编号核对，值班经理每十分钟复核。', followUps: [
      '财务确认余额一致后，还需要满足什么条件才能恢复 5% 的投放？',
      '财务确认余额一致后，还需要满足什么条件才能恢复 10% 的投放？',
      '若恢复 5% 的投放后又出现异常，财务如何处理？',
    ] };
    expect(contextualQuestions(newer, [first, older, question, newer])).toEqual(newer.followUps.slice(1));
    // 没有展示过这个比例时，问具体比例仍是新信息。
    const earlier = { ...older, followUps: older.followUps.slice(0, 2) };
    expect(contextualQuestions(newer, [first, earlier, question, newer])).toEqual(newer.followUps);
  });
  it('从同组问题提取已知目标和参数，不混用其他轮次、日期和不同的目标', () => {
    const general = '门店满足哪些条件才能增加库存？';
    const specific = '增加 30% 的库存后需要观察多久？';
    const related = '市民在门店如何取号？';
    const prior = { ...answer, content: '门店可以增加库存，市民需取号。', followUps: [general, specific] };
    const ask = { ...first, id: 'u2', content: '取号怎么操作？' };
    const again = { ...answer, id: 'r2', content: '请先在门店完成登记。', followUps: [
      '门店完成登记后，还需要满足哪些条件才能增加 30% 的库存？',
      '门店完成登记后，还需要满足哪些条件才能增加 30% 的人手？',
      '门店周日要满足哪些条件才能增加 30% 的库存？',
    ] };
    expect(contextualQuestions(again, [first, prior, ask, again])).toEqual(again.followUps.slice(1));
    const separate = { ...prior, id: 'r3', followUps: [related, specific] };
    expect(contextualQuestions(again, [first, { ...prior, followUps: [general] }, ask, separate, again]))
      .toEqual(again.followUps);
  });
  it('不吞掉相似句子里不同的数字条件和明确的日期', () => {
    const question = { ...first, content: '周六下午几点收摊？' };
    const reply = { ...answer, content: '周日下午有折扣，市集减免 5% 或 10%。', followUps: [
      '周日下午几点收摊？', '市集减免 5% 需要什么条件？', '市集减免 10% 需要什么条件？',
    ] };
    expect(contextualQuestions(reply, [question, reply])).toEqual(reply.followUps);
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

it('网页和知识库的后续历史都排除主动停止的半轮，保留之前的完整问答', () => {
  const stopped = { ...answer, id: '4', content: '未完成内容', stopped: true, phase: 'stopped' };
  const turns = [first, answer, { ...first, id: '3' }, stopped];
  expect(buildAskHistory(turns)).toEqual(buildAskHistory([first, answer]));
  expect(readingHistory(turns, 'document', [])).toEqual(readingHistory([first, answer], 'document', []));
});

it('停止后只复用同一次提问，改字、换技能、移除技能都另起一轮', () => {
  const skill = { kind: 'market' as const, id: 'report', label: '月报' };
  const question = { ...first, content: '', skill };
  expect(matchesQuestion(question, '  ', { ...skill })).toBe(true);
  expect(matchesQuestion(question, '看看', skill)).toBe(false);
  expect(matchesQuestion(question, '', { ...skill, kind: 'quick' })).toBe(false);
  expect(matchesQuestion(question, '', { ...skill, id: 'other' })).toBe(false);
  expect(matchesQuestion(question, '')).toBe(false);
  expect(matchesQuestion(answer, answer.content)).toBe(false);
});
