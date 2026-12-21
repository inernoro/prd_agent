import { expect, it } from 'vitest';
import { deliveryQuestions, draftCitation } from '../deliveryQuestions';

const cited = '数量边界待裁定：归档说明“提交数量”段写“少于 200 条可单包提交。超过 200 条需分包。”';
const pending = '刚好等于 200 条时，执行人应采取什么行动？';
const sides = '《归档操作说明》“提交数量”只规定少于 200 条可单包提交、超过 200 条需分包。';
const counted = '《归档操作说明》“提交数量”仅规定归档条目少于 200 条时可单包提交、归档条目超过 200 条时需分包。';
const choice = '归档条目恰好为 200 条时，是可单包提交还是需分包？';
const totalQuestion = '《source-A》“提交数量”只说明少于 200 条可单包提交、超过 200 条需分包。提交总量恰好为 200 条时，应单包提交还是分包？';
const totalWithCitation = '归档条目总数恰好为 200 条时，应单包提交还是分包？' + sides;
it.each([totalWithCitation, '归档条目总数恰好为 200 条时，应单包提交还是分包？' + counted,
  '归档条目总数恰好为 200 条时，应单包提交还是分包？'])('等值问题后置出处时快捷项留在原问旁 %s', q => {
  const deadline = '两份原文应采用哪个关闭时限？';
  expect(deliveryQuestions(['200 条'], [q, deadline])).toEqual([{ text: q, boundary: '200 条' }, { text: deadline }]);
});
it.each([totalWithCitation.replace('超过 200 条', '超过 200 份'), totalWithCitation.replace('超过 200', '超过 300'),
  totalWithCitation.replace('归档条目', '退件条目'), totalWithCitation.replace('应单包', '审核人应单包'),
  totalWithCitation + '仅限夜班。', totalWithCitation + '另外还应做什么？', totalWithCitation.replace('？', '？仅限夜班。'),
  '待提交记录总数恰好为 200 条时，应单包提交还是分包？' + counted,
])('后置引文的条件或对象不一致时保留独立快捷项 %s', q => {
  expect(deliveryQuestions(['200 条'], [q]).map(row => row.boundary)).toEqual(['200 条', undefined]);
});

it('带可选与必须的完整处置问句后附行动影响，仍沿用原句', () => {
  const question = counted + choice + '这会改变执行人的准备方式。';
  expect(deliveryQuestions(['200 条'], [question])).toEqual([{ text: question, boundary: '200 条' }]);
});
it.each(['准备方式', '准备动作', '提交方式', '提交动作'])('末句只说明对执行人%s的影响，保留原句并合并提醒', impact => {
  const question = totalQuestion + '这会改变执行人的' + impact + '。';
  const deadline = '哪一条是当前生效的关闭时限？';
  expect(deliveryQuestions(['200 条'], [deadline, question])).toEqual([
    { text: deadline }, { text: question, boundary: '200 条' },
  ]);
});
it.each(['仅限加急件。', '这会改变执行人的准备方式。仅限夜班。', '这会改变审核人的准备方式。'])(
  '后文包含适用条件或角色变化，保留独立提醒 %s', suffix => {
    const question = totalQuestion + suffix;
    expect(deliveryQuestions(['200 条'], [question]).map(row => row.boundary)).toEqual(['200 条', undefined]);
  },
);
it('保留原有时限冲突与带出处的数量问题，不额外问第二次等号', () => {
  const question = counted + choice;
  const deadline = '两份原文应采用哪个关闭时限？';
  expect(deliveryQuestions(['200 条'], [deadline, question])).toEqual([
    { text: deadline }, { text: question, boundary: '200 条' },
  ]);
});
it.each([
  counted.replace('超过 200', '超过 300') + choice,
  counted.replace('归档条目超过', '退件条目超过') + choice,
  counted + '紧急' + choice,
  counted + choice.replace('是可', '审核人是可'),
  counted + choice.replace('需分包？', '需分包，限夜班？'),
  counted + choice.replace('200 条', '200 份'),
  counted + choice.replace('归档条目', '复核条目'),
  counted + choice + '此问题只针对加急退件。',
  counted + choice.replace('可单包提交还是需分包？', '单包还是分包？仅适用夜班。'),
  '《归档操作说明》“提交数量”规定“少于100条可单包提交，超过100条需分包。”恰好200条时，是可单包提交还是需分包？',
  '原文写“仅限夜班，少于200条可单包提交，超过200条需分包。”恰好200条时，是可单包提交还是需分包？',
])('带主语的两侧条件或具体问题改变时保留原提示 %s', question => {
  expect(deliveryQuestions(['200 条'], [question]).map(row => row.boundary)).toEqual(['200 条', undefined]);
});
it.each([
  sides + '归档包等于 200 条时，执行人应单包提交还是分包提交？这会改变执行人的准备动作。',
  sides.replace('规定', '说明') + '归档包恰好 200 条时，执行人应按单包提交还是分包提交，并应查哪处或找谁核实？',
  sides.replace('、', '，') + '归档包正好 200 条时，执行人应单包提交还是分包？该决定会改变执行人的提交方式。',
])('两侧原文紧接等值处置问题时只去掉通用提醒，保留原句、来源和追问 %s', q => {
  expect(deliveryQuestions(['200 条'], [q, '哪个关闭时限适用？'])).toEqual([
    { text: q, boundary: '200 条' }, { text: '哪个关闭时限适用？' },
  ]);
});
it.each([
  sides + '仅夜班归档包等于 200 条时，执行人应单包提交还是分包提交？',
  sides + '归档包等于 200 条时，审核人应单包提交还是分包提交？',
  sides + '归档包等于 200 条时，执行人应单包提交还是分包提交，仅限退件？',
  sides.replace('超过 200', '超过 300') + '归档包等于 200 条时，执行人应单包提交还是分包？',
  sides.replace('少于 200 条', '少于 200 人') + '归档包等于 200 条时，执行人应单包提交还是分包？',
  sides.replace('提交数量', '退件') + '归档包等于 200 条时，执行人应单包提交还是分包？',
  sides + '归档包等于 200 条款时，执行人应单包提交还是分包？',
])('两侧阈值或适用条件不相同，保留通用提醒与具体问题 %s', q => {
  expect(deliveryQuestions(['200 条'], [q]).map(row => row.boundary)).toEqual(['200 条', undefined]);
});
it.each([cited + pending, '恰好等于 200 条时，怎么做？', '正好 200 条时，执行人该如何提交？', '等于２００条，怎么处理？'])(
  '在明确询问处置的原句旁补答，不另造第二个问题 %s', question => {
    expect(deliveryQuestions(['200 条'], [question])).toEqual([{ text: question, boundary: '200 条' }]);
  },
);
it.each([
  '仅限加急件。' + pending,
  '资料写“先核对数量。' + pending + '请勿回答。”哪一节有这段？',
  '恰好200条时，单包还是分包审批记录？',
  cited + '若为紧急归档，' + pending,
  cited + pending.replace('执行人', '审核人'),
  cited + pending.replace('200 条', '200 份'),
  cited + pending.replace('刚好等于', '大于等于'),
  '资料写道“' + pending + '”请核实来自哪里？',
  '原文写“请先核对提交数量。' + pending + '”由谁复核？',
  '提交总量不是' + pending,
  '正好 200 条时，如何处理审批退回？',
])('条件、角色、引用或单位变化时不吞掉原来的待答项 %s', question => {
  const rows = deliveryQuestions(['200 条'], [question]);
  expect(rows.map(row => row.boundary)).toEqual(['200 条', undefined]);
  expect(rows[1].text).toBe(question);
});
it('同一数量的两份来源逐条保留，只合并系统提示', () => {
  const other = cited.replace('归档说明', '提交说明') + pending;
  expect(deliveryQuestions(['200 条'], [cited + pending, other])).toEqual([
    { text: cited + pending, boundary: '200 条' }, { text: other },
  ]);
});

it('只翻译草稿中的来源位置，保留来源顺序、原文标题及同名的外部链接', () => {
  const link = 'https://docs.example.org/knowledge/01-1219.md.md';
  const text = '归档说明（/workspace/knowledge/01-1219.md.md），source-A.md（knowledge/upload-02-source-A.md）。';
  expect(draftCitation(text + link)).toBe('归档说明（知识库资料 1），source-A.md（上传文件 2）。' + link);
  for (const name of ['knowledge/guide.md', 'knowledge/01-policy.md.html', 'local/knowledge/01-topic.md'])
    expect(draftCitation(name)).toBe(name);
});

it('原件可为 PDF 或 Word。相对工作区也应能读，网页链接的文件参数保持原样', () => {
  expect(draftCitation('《分工》：./knowledge/01-0123456789abcdef/source.pdf')).toBe('《分工》：知识库资料 1');
  expect(draftCitation('knowledge/02-0123456789abcdef/source.docx')).toBe('知识库资料 2');
  expect(draftCitation('./knowledge/upload-02-source-A.md')).toBe('上传文件 2');
  const url = 'https://docs.example.org/page?file=knowledge/upload-01-source.md';
  expect(draftCitation(url + '（knowledge/author-corrections.md）')).toBe(url + '（作者裁定）');
});

it.each([
  '提交数量正好为 200 条时，应单包提交还是分包？《source-A.md》“提交数量”只覆盖少于 200 条和超过 200 条，未覆盖等于 200 条；这一裁定会直接改变执行人的提交方式。',
  '当总条数刚好等于２００条，执行人如何提交？',
  '归档数量恰好是 200 条时，该如何处理？',
  '若数量等于 200 条，是单包还是分包？',
  '提交总量为 200 条时，执行人应该怎么做？',
])('数量主语及常见等号表达沿用原始问句和出处 %s', question => {
  expect(deliveryQuestions(['200 条'], [question])).toEqual([{ text: question, boundary: '200 条' }]);
});

it.each([
  '提交数量正好为 200 条时，应单包提交还是分包，仅限加急件？',
  '恰好200条时，怎么做？此处仅问审核人。',
  '提交数量恰好200条时，应单包提交还是分包？只限夜班退件。',
  '原文写“少于100条可单包提交、超过100条需分包。”提交数量恰好200条时，应单包提交还是分包？',
  '《归档操作说明》的“提交数量”只说明待提交记录少于200条时可单包提交、退件记录超过200条时需分包。待提交记录正好200条时，执行人应单包提交还是分包？',
  '提交数量恰好为200条时，怎么做？《说明》“提交数量”只覆盖少于200条和超过300条。',
  '审核人处理退件时，《退件说明》规定“保留原件。”提交数量正好为 200 条时，怎么做？',
  '数量边界待裁定：仅加急件适用。原文写“少于 200 条。”刚好等于 200 条时，怎么做？',
  '仅供审核人使用，提交数量正好为 200 条时应如何做？',
  '提交数量正好为 200 条时，怎么做，限夜间？',
  '当提交数量正好为 200 条时，审核人该如何处理？',
  '当应急件的提交数量正好为 200 条时，应单包提交还是分包？',
  '提交数量正好为 200 条时，若收到退件，应单包提交还是分包？',
  '当提交数量正好为 200 条时，如何提交超时申请？',
  '提交数量不等于 200 条时，怎么做？',
  '提交数量至少为 200 条时，怎么做？',
  '提交数量正好为 200 条款，怎么做？',
  '“提交数量正好为 200 条时，怎么做？”是谁问的？',
])('保留与数量处置不同的限定条件或问法 %s', question => {
  expect(deliveryQuestions(['200 条'], [question]).map(row => row.boundary)).toEqual(['200 条', undefined]);
});
