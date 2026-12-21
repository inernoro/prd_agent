import { describe, expect, it, vi } from 'vitest';
import type { AskMessage } from '../web-hosting/ask/askTypes';
import { buildAskHistory } from '../web-hosting/ask/askHistory';
import { contextualQuestions, shownFollowUps } from './followUps';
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
  it('结论、引用和条件不能单独撑起套话，具体对象仍可沿原文追问', () => {
    const question = { ...first, content: '为什么红包的优先级那么高？' };
    const reply = { ...answer, content: '结论和依据：根据原文，红包仍在扣款。引用原文中的关键点是先暂停投放，再核对恢复条件和例外。', followUps: [
      '请总结本页最重要的结论，并给出原文依据。',
      '请展开解释刚才回答中的关键点，并引用相关原文。',
      '本页有哪些限制条件、例外或尚未说明的地方？',
      '本文的主要结论是什么？',
      '根据原文，为什么红包优先级这么高？',
      '根据原文，机票退款有什么限制条件？',
      '根据原文，恢复投放需满足哪些条件？',
      '如果红包出现重复扣款，原文建议谁负责核对？',
    ] };
    const messages = [question, reply];
    expect(contextualQuestions(reply, messages)).toEqual(reply.followUps.slice(6));
    expect(shownFollowUps(messages)).toEqual(reply.followUps.slice(6));
  });
  it('只在资料缺口里顺带提到旧话题，不能据此跳回此前未点击的操作', () => {
    const q = { ...first, content: '什么情况下需要重新评估报表问题的优先级？' };
    const reply = { ...answer, content: [
      '报表变成唯一账本时，要立即停止相关写入。',
      '原有的备份与可恢复性保障不再成立，需要重新评估优先级。',
      '文档未明确说明重新评估后，报表问题的优先级是否一定高于红包问题。',
    ].join('\n'), followUps: [
      '恢复5%的红包投放后，需要观察多久？发现异常怎么办？',
      '红包问题需要谁来处理？',
      '如何验证账本备份？',
      '如何检查报表的可恢复性？',
    ] };
    expect(contextualQuestions(reply, [q, reply])).toEqual(reply.followUps.slice(2));
    expect(shownFollowUps([q, reply])).toEqual(reply.followUps.slice(2));
  });
  it('保留实际讲到的对象和动作，标点或资料缺口不能拼出另一个主题', () => {
    const reply = { ...answer, content: '项目延期。资料没有提到机票退款方式。列车会恢复运行。明天提交报表，格外注意复核。', followUps: [
      '退款多久到账？', '表格在哪里下载？', '恢复后有哪些班次？', '列车在哪里换乘？',
    ] };
    expect(contextualQuestions(reply, [first, reply])).toEqual([
      '恢复后有哪些班次？', '列车在哪里换乘？',
    ]);
  });
  it('上一轮问复评条件，这轮仍可把演练未通过作为新的判断条件', () => {
    const before = { ...first, content: '如果红包资金可以全部追回，应该如何重新判断优先级？' };
    const prior = { ...answer, content: '应看数据能否重建，并附最近一次重建演练结果。', followUps: [
      '重建演练需要满足哪些条件才能算成功？',
    ] };
    const question = { ...first, id: '3', content: '如果发出去的钱可以马上全部追回，还能照原来的顺序处理吗？' };
    const next = { ...answer, id: '4', content: '如果资金可以马上全部追回，需要重新评估数据是否可重建，并附最近一次重建演练结果。', followUps: [
      '如果资金可以全部追回，但报表重建演练未通过，还能认定数据可重建吗？',
      '最近一次重建演练结果交给谁保管？',
      '重建演练需要满足哪些条件才能算成功？',
    ] };
    expect(contextualQuestions(next, [before, prior, question, next])).toEqual([next.followUps[0]]);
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
  it('不能把恢复时间和处理顺序拼成恢复投放的前提，但允许对损失扩散提出新做法', () => {
    const current = { ...first, id: '3', content: '如果发出去的钱可以马上全部追回，还能照原来的顺序处理吗？' };
    const relevant = ['如果红包损失仍在持续扩散，应采取哪些具体措施控制损失？', '重建演练只有余额对上，足以证明报表能恢复吗？'];
    const reply = { ...answer, id: '4', content: '需要对照重建演练、影响范围和恢复时间重新判断。损失持续扩散时也要复评，不能直接决定先处理红包还是报表。', followUps: [
      '如果恢复投放后余额仍有差额，应如何核对和处理？',
      relevant[0],
      '报表重建演练的记录由谁保管？',
      '重建演练记录由谁保管，需要保留多久？',
      '恢复红包投放后，如果余额仍有差额，应该如何处理？',
      '报表副本的重建演练在什么时间、什么环境下进行？',
      relevant[1],
    ] };
    const messages = [{ ...first, content: '什么时候恢复投放？' }, answer, current, reply];
    expect(contextualQuestions(reply, messages)).toEqual(relevant);
    expect(shownFollowUps(messages)).toEqual(relevant);
  });

  it('沿用本轮假设也不能跳到尚未发生的后续步骤，保留仍会改变当前决定的一问', () => {
    const current = { ...first, content: '如果红包资金可以全部追回，应该如何重新判断优先级？' };
    const reply = { ...answer, content: '资金可以全部追回时，对照数据是否可重建、影响范围和恢复时间重新判断。损失仍在持续扩散时需要立即复评。', followUps: [
      '如果资金可以全部追回，但恢复投放后余额仍有差额，应该怎么处理？',
      '资金可以全部追回的情况下，恢复投放以后还要核对哪些数据？',
      '如果资金可以全部追回，还需要暂停受影响的投放吗？',
    ] };
    expect(contextualQuestions(reply, [current, reply])).toEqual(reply.followUps.slice(2));
    expect(shownFollowUps([current, reply])).toEqual(reply.followUps.slice(2));
  });

  it('判断顺序时可以询问已经提到的阶段，或用新条件检验判断本身', () => {
    const current = { ...first, content: '退款和补发应该先处理哪一项？' };
    const reply = { ...answer, content: '先核实能否退款。提交申请不等于退款成功，还要核实是否已经补发。', followUps: [
      '退款时，提交申请之后还需要提供凭证吗？',
      '如果退款未到账，提交复核后应该先处理哪一项？',
    ] };
    expect(contextualQuestions(reply, [current, reply])).toEqual(reply.followUps);
  });

  it('检查完整前提而非只检索第一句，也不能跨过标点把分开的词当成同一步', () => {
    const current = { ...first, content: '如何选择直达车和环线？' };
    const reply = { ...answer, content: '直达车会恢复。运行时间与环线不同，需要比较步行距离。', followUps: [
      '直达车更快，但恢复运行后如何报销？',
      '直达车恢复运行之后，遗失物品去哪里领？',
      '直达车和环线，哪趟步行距离更短？',
    ] };
    expect(contextualQuestions(reply, [current, reply])).toEqual(reply.followUps.slice(2));
  });

  it('读者确实在问记录管理时，保留有关保管和期限的建议', () => {
    const question = { ...first, content: '重建演练后如何管理记录？' };
    const reply = { ...answer, content: '重建演练必须记录核对结果。', followUps: [
      '重建演练记录由谁保管，需要保留多久？',
    ] };
    expect(contextualQuestions(reply, [question, reply])).toEqual(reply.followUps);
  });

  it('选择乘车方案时，末班时间本身就是判断条件，不能把这类问题当作会务细节', () => {
    const question = { ...first, content: '带着折叠车，直达和环线应该怎么选？' };
    const reply = { ...answer, content: '直达车和环线都可以带装袋的折叠车，晚些出发要留意末班。', followUps: [
      '直达车和环线分别什么时间停止检票？',
      '折叠车没有装袋，还能坐环线吗？',
    ] };
    expect(contextualQuestions(reply, [question, reply])).toEqual(reply.followUps);
  });

  it('长假设不能只碰上一个普通动词，保留本轮明确的短主题、相邻新角度和独立术语', () => {
    const question = { ...first, content: '航班遇到大雾怎么办？' };
    const reply = { ...answer, content: '航班已暂停，天气好转后恢复运行。可申请改签，另有 VIP 服务。', followUps: [
      '若恢复供电后机器仍然异常，该怎么申请维修？',
      '恢复供电后机器仍有异常，应该怎么申请维修？',
      '如果航班再次取消，如何退票？',
      '如果VIP名额用完了，怎样排队？',
      '怎么联系改签柜台？',
    ] };
    expect(contextualQuestions(reply, [question, reply])).toEqual(reply.followUps.slice(2));
  });

  it('恢复投放是本轮内容时，允许追问投放中从未提过的新风险', () => {
    const question = { ...first, content: '暂停后什么时候能恢复投放？' };
    const reply = { ...answer, content: '财务确认余额一致后，恢复投放。', followUps: [
      '恢复投放后发现余额仍有差额，应该怎么处理？',
    ] };
    expect(contextualQuestions(reply, [question, reply])).toEqual(reply.followUps);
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
