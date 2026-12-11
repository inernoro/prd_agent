import { describe, expect, it } from 'vitest';
import { answerPoints, revisionMarkdown, revisionsOf, type Session } from '../model';

describe('回答拆成要点', () => {
  it('按句号和分号断开，引用跟着前面那句走', () => {
    const text = '事故先止损[1]，再按七步认定过错，指定一名整改责任人；按规定执行的不认定过错[2][3][4]。防复发要追到流程或设计缺口[5][6]。整改上线30天后复查，复查前不关闭[9]。';
    expect(answerPoints(text)).toEqual([
      { text: '事故先止损，再按七步认定过错，指定一名整改责任人', refs: [1] },
      { text: '按规定执行的不认定过错', refs: [2, 3, 4] },
      { text: '防复发要追到流程或设计缺口', refs: [5, 6] },
      { text: '整改上线30天后复查，复查前不关闭', refs: [9] },
    ]);
  });

  it('句号后面才写的角标算前一句的', () => {
    expect(answerPoints('先止损。[1] 再追责。[2]')).toEqual([{ text: '先止损', refs: [1] }, { text: '再追责', refs: [2] }]);
  });

  it('去掉列表符号，小标题和引出句不算一条，一两个字的半句并进上一条', () => {
    expect(answerPoints('## 结论\n建议如下：\n1. 先止损[1]\n2. 再追责；好。\n\n- 最后复查[2]')).toEqual([
      { text: '先止损', refs: [1] },
      { text: '再追责，好', refs: [] },
      { text: '最后复查', refs: [2] },
    ]);
  });

  it('角标前面的空格一起去掉，不在逗号前留空', () => {
    expect(answerPoints('看不出哪一行有关 [2]，说明却写着可以对照 [3]。')).toEqual([{ text: '看不出哪一行有关，说明却写着可以对照', refs: [2, 3] }]);
  });

  it('同一句里重复的角标只算一次', () => {
    expect(answerPoints('先止损[1][1]。')).toEqual([{ text: '先止损', refs: [1] }]);
  });
});

describe('改回原文的修订清单', () => {
  const ref = (materialTitle: string, paragraph: number) => ({ materialId: materialTitle, paragraph, materialTitle, quote: '', hash: `${materialTitle}${paragraph}` });
  const session = {
    title: '树', origin: { title: '复盘报告', refs: [ref('报告', 2)], notes: [], asked: '想要能查的证据', stated: '写一份复盘结论', gap: '要结论还是要可查的证据？' },
    directions: [
      { id: 'a', title: '证据对照图', description: '左列部署版本，右列排查表', refs: [ref('报告', 3), ref('报告', 3), ref('排查表', 1)], kept: true },
      { id: 'b', title: '不收的方向', description: '', refs: [], kept: false },
    ],
    probes: [
      { id: 'p1', nodeId: 'a', lens: { title: '打破关键假设' }, title: '没有唯一标识', fix: '每条触发路径给一个编号', state: 'firm' },
      { id: 'p2', nodeId: 'a', lens: { title: '谁会吃亏' }, title: '还没处理', fix: '不该进清单', state: 'open' },
    ],
  } as unknown as Session;

  it('先对齐目标，再补漏洞，最后加新方向；没处理的追问不进清单', () => {
    const items = revisionsOf(session);
    expect(items.map((r) => [r.kind, r.title])).toEqual([['goal', '要结论还是要可查的证据？'], ['fix', '每条触发路径给一个编号'], ['idea', '证据对照图']]);
    expect(items[2].where).toEqual(['《报告》第 3 段', '《排查表》第 1 段']);
  });

  it('只写选中的几条', () => {
    const items = revisionsOf(session).filter((r) => r.kind !== 'goal');
    const text = revisionMarkdown(session, items);
    expect(text).toContain('# 修订清单：复盘报告');
    expect(text).toContain('## 原文要补上的\n\n1. **每条触发路径给一个编号**');
    expect(text).not.toContain('先对齐目标');
  });
});
