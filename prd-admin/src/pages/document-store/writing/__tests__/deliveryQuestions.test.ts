import { expect, it } from 'vitest';
import { deliveryQuestions, draftCitation } from '../deliveryQuestions';

const cited = '数量边界待裁定：归档说明“提交数量”段写“少于 200 条可单包提交。超过 200 条需分包。”';
const pending = '刚好等于 200 条时，执行人应采取什么行动？';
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
