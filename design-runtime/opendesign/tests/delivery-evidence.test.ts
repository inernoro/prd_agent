import { describe, expect, it } from 'vitest';
import { deliveryEvidenceProblem, deliveryReaderText } from '../src/quality/delivery-evidence.js';

const text = '少于 200 条可单包提交。超过 200 条需分包。';
const answer = '恰好200条要分包。每包必须少于 200 条。';
const check = (body: string, course: object = {}, sources = text, replies: string[] = [answer]) =>
  deliveryEvidenceProblem('<html><body>' + body + '</body></html>', JSON.stringify({ chapters: [course] }), sources, replies);
describe('delivery reader evidence', () => {
  it.each(['./knowledge/upload-01-source-A.md', './knowledge/01-0123456789abcdef/source.pdf',
    'knowledge/upload-01-source-A.md', 'knowledge/01-0123456789abcdef/source.md',
    'knowledge/01-1219.md.md', 'knowledge/author-corrections.md', '/workspace/knowledge/01-.md.md'])(
    'asks for source titles instead of local citation %s without changing public links', location => {
      expect(check('审核', { basis: ['归档规则（' + location + '）'] })).toContain('工作区路径');
      expect(check('<p>来源：' + location.replaceAll('/', '&#47;') + '</p>')).toContain('工作区路径');
      expect(check('审核', { basis: ['source-A.md 见 https://docs.example.org/guide/' + location.replace(/^\//, '')] })).toBeUndefined();
    },
  );
  it('does not turn remote links, query parameters or different file extensions into working paths', () => {
    const url = 'https://docs.example.org/page?file=knowledge/upload-01-source.md';
    expect(check(url, { basis: ['knowledge/01-policy.md.html'] })).toBeUndefined();
    expect(check(url + '（knowledge/author-corrections.md）')).toContain('工作区路径');
  });
  it('keeps the correction prompt out of the attributed facts in both files', () => {
    const unsupported = '角色数量不代表人数';
    expect(check(answer, { basis: ['作者裁定—' + unsupported + '。'] })).toContain('作者裁定');
    expect(check('<p>作者裁定—角色数量<b>不代表</b>人数。</p>')).toContain('作者裁定');
    expect(check(answer, { narration: '只保留原文与裁定直接支持的要求和算例。' })).toContain('作者裁定');
    expect(check('作者裁定—' + unsupported, {}, text, [unsupported])).toBeUndefined();
    expect(check(unsupported, { basis: ['《分工》'] }, unsupported, [])).toBeUndefined();
    expect(check('作者裁定—' + unsupported, {}, unsupported, [])).toContain('作者裁定');
    expect(check('作者裁定：“' + unsupported + '”', {}, unsupported, [])).toContain('作者裁定');
    const revoked = '请删除“' + unsupported + '”，这不是我的裁定。';
    expect(check('作者裁定—' + unsupported, {}, text, [unsupported, revoked])).toContain('作者裁定');
    expect(check('作者裁定—' + unsupported, {}, text, [revoked, unsupported])).toBeUndefined();
    const both = check('每包最多 200 条。', { basis: ['作者裁定—' + unsupported] });
    expect(both).toContain('每包');
    expect(both).toContain('作者裁定');
  });

  it.each(['每包条目数控制在200条以内', '单包需控制在 200 条以内', '每个归档包不得超过200条', '每包条目数最多200条'])('checks inclusive upper bounds stated inside individual steps: %s', rule => {
    expect(check(answer, { steps: [rule] })).toContain('每包');
  });
  it('distinguishes an inclusive limit from a total, a stricter bound or an explicit replacement', () => {
    for (const rule of ['每包控制在199条以内', '每包必须少于200条', '每包控制在200条以内（不含200条）', '共200条以内也能分包', '每包控制在200条以内吗？'])
      expect(check(rule)).toBeUndefined();
    expect(check('每包200条以内', {}, text, [answer,'改为每包控制在200条以内。'])).toBeUndefined();
  });
  it('only exempts the excluded endpoint, and only treats an assertion as a new limit', () => {
    for (const phrase of ['每包200条以内（不包括200条）', '每包200条以内，不含200条'])
      expect(check(phrase)).toBeUndefined();
    for (const phrase of ['每包200条以内（不含附件）', '每包201条以内（不含201条）', '每包的条目数控制在200条以内'])
      expect(check(phrase)).toContain('每包');
    expect(check('每包最多200条', {}, text, [answer,'每包控制在200条以内吗？'])).toContain('每包');
  });
  it('checks exactly matched receipt abbreviations in author citations without banning ordinary reference numbers', () => {
    const ref = (basis: string) => deliveryEvidenceProblem('', JSON.stringify({
      chapters:[{basis:[basis]}],appliedCorrections:['c1552c9d-1274-4453-8dd5-16f89f1b3864'],
    }), '', []);
    expect(ref('作者裁定 c1552c9d、f0633acb')).toContain('回执');
    expect(ref('作者裁定 1　《操作说明》提交数量')).toBeUndefined();
    expect(ref('原文单号 c1552c9d')).toBeUndefined();
    expect(ref('作者裁定 20261218')).toBeUndefined();
  });
  it('reports the independent mistakes from one real draft together for one repair turn', () => {
    const issues = check('', { steps: ['每包条目数控制在200条以内','审核人负责逐包明确确认归档内容合规性','在当天16:00前完成所有审核并关闭任务'] },
      '审核人确认。首次提交当天16:00前关闭。');
    expect(issues).toContain('时限');
    expect(issues).toContain('合规');
    expect(issues).toContain('每包');
    const multiple = check('仅适用于内部归档平台。', { steps: ['每包条目数控制在200条以内'] });
    expect(multiple).toContain('每包');
    expect(multiple?.startsWith('适用范围')).toBe(true);
  });
  it('keeps content checks when assigned but does not expand confirmation into new work', () => {
    const source = '执行人准备并提交，审核人确认。';
    const rule = '逐包核对内容完整性';
    expect(check(rule, {}, source)).toContain('完整性');
    expect(check(rule, {}, source, ['无需核对内容完整性。'])).toContain('完整性');
    expect(check(rule, {}, source, ['要求核对材料的完整性。'])).toBeUndefined();
    expect(check('核对材料完整性', {}, source + '检查内容完整性。')).toBeUndefined();
    expect(check('确认归档内容合规性', {}, source, ['请确认内容是否合规。'])).toBeUndefined();
    expect(check('核对内容完整性吗？', {}, source)).toBeUndefined();
    expect(check('逐包明确确认', {}, source)).toBeUndefined();
    expect(check('逐包核对内容完整性', {}, '审核人应核对每个包的内容是否完整。')).toBeUndefined();
    expect(check('审核人需检查内容合规性', {}, '审核人需核对材料是否合规。')).toBeUndefined();
    expect(check('审核人需确认归档内容的合规性', {}, source)).toContain('合规');
  });
  it.each(['每包不得超过200条','每包不能超过200条','每包 &le; 200 条','每包最多多少？答：每包最多200条','每包最多200条','单包不超过200条','每包≤200条','每个归档包最多包含 200 条','每包允许200条','每包不超过 201 条'])('rejects inclusive capacity that contradicts an explicit limit: %s', rule => {
    expect(check(rule)).toContain('每包');
  });
  it.each(['每包不得达到200条','每包最多199条','“每包最多200条”是错误说法','不是每包最多200条','每包最多200条吗？答：不行','总量200条分两包','200 条可拆 199 + 1，单包必须小于 200 条'])('does not turn a question, a negation or a batch size into a false positive: %s', rule => {
    expect(check(rule)).toBeUndefined();
  });
  it('distinguishes an author-specified exception and a later replacement', () => {
    const exception = '经审核人书面批准时每包最多200条';
    expect(check(exception, {}, text, [answer, exception])).toBeUndefined();
    expect(check('每包最多200条', {}, text, [answer, exception])).toContain('每包');
    expect(check('每包最多200条', {}, text, [answer, '改为每包最多200条。'])).toBeUndefined();
    expect(check('每包最多200条', {}, text, ['恰好200条需分包。'])).toBeUndefined();
  });
  it('checks steps, speech, practice answers and citations even when the webpage is valid', () => {
    for (const data of [{ narration: '每包最多200条' }, { steps: ['每包最多200条'] }, { practice: { answer: '每包最多200条' } }])
      expect(check('每包少于200条', data)).toContain('每包');
    expect(check('正确内容', { basis: ['/workspace/knowledge/01-.md.md'] })).toContain('路径');
  });
  it('rejects private working paths in mark-up, including escaped and split labels', () => {
    for (const s of ['&#47;workspace/knowledge/01.txt','/workspace/<b>knowledge</b>/file','<span title="/workspace/knowledge/a.txt">资料</span>'])
      expect(check(s)).toContain('路径');
    expect(check('《说明.pdf》第2节')).toBeUndefined();
  });
  it('requires exercises to function in the no-script reader', () => {
    expect(check('<button onclick="showAnswer()">查看答案</button>')).toContain('答案');
    expect(check('<button>显示参考答案</button>')).toContain('答案');
    expect(check('<details><summary>查看答案</summary>审核人确认</details>')).toBeUndefined();
  });
  it('catches invented administrative scope without blocking matching source text or an explicit author decision', () => {
    const claim = '本规则仅适用于团队内部正式项目归档需求。';
    expect(check(claim)).toContain('适用范围');
    expect(check(claim, {}, claim)).toBeUndefined();
    expect(check(claim, {}, text, [claim])).toBeUndefined();
    expect(check(claim, {}, '本规则不适用于团队内部正式项目归档需求。')).toContain('适用范围');
    expect(check('每包最多200条，不能重复提交。', {}, text, ['每包必须少于200条，不能超限。'])).toContain('每包');
    expect(check('适用范围未说明，请作者确认。')).toBeUndefined();
  });
});

it('rejects internal source keys but accepts ordinary document titles and sections', () => {
  expect(check('依据《知识/01-bd55776944f347c48c2b9c5e548a154a.md》')).toContain('工作区');
  expect(check('操作', { basis: ['knowledge/upload-01-source-A.md'] })).toContain('工作区');
  expect(check('依据《归档审核规则》分工，参见 source-A.md')).toBeUndefined();
});

it('does not accept an unchecked action in a course with a closed question list', () => {
  expect(check('值班长逐件签收', { narration: '签收人待定' }, '', ['值班长逐件签收'])).toContain('待定');
  expect(check('签收人待定', { narration: '值班长逐件签收' }, '', ['值班长逐件签收'])).toContain('待定');
  expect(check('状态为待定时联络值班长', { narration: '状态为待定时联络值班长' }, '状态为待定时联络值班长。', ['逐件签收'])).toBeUndefined();
});

it('checks an explicit chapter count in the latest author decision and honors later changes', () => {
  expect(check('逐件签收', {}, '', ['请按以下三章讲解'])).toContain('3 章');
  expect(check('逐件签收', {}, '', ['请按以下三章讲解', '改为一章'])).toBeUndefined();
  expect(check('逐件签收', {}, '', ['引用第三章的数据'])).toBeUndefined();
});

it('rejects a chapter label used as the entire spoken instruction', () => {
  const steps = ['核对工单并签字'];
  expect(check('核对工单并签字', { narration: '本章说明需要完成的操作步骤，无额外前提条件。', steps })).toContain('讲稿');
  expect(check('核对工单并签字', { narration: '本章介绍签收。请先核对工单并签字。', steps })).toBeUndefined();
});

describe('the action that a deadline governs', () => {
  const close = '归档任务必须在首次提交当天 16:00 前关闭。';
  const reply = '关闭以首次提交当天 16:00 前为准。超时须审核人明确批准并记录原因。';
  it.each([
    '在当天16:00前完成全部审核并关闭归档任务',
    '在首次提交当天16:00前完成所有归档包的审核和关闭工作',
    '在首次提交当天16:00前完成所有归档包审核和关闭工作',
    '当天16:00前完成每个包的审核并关闭任务',
    '16:00前关闭归档任务并完成全部审核',
  ])('does not let a second action inherit a close-only deadline: %s', rule => {
    expect(check(rule, {}, close, [reply])).toContain('审核');
    expect(check(close, { steps: [rule] }, close, [reply])).toContain('审核');
  });
  it('distinguishes an explicit joint deadline from a role or an unrelated action', () => {
    const both = '在首次提交当天16:00前完成所有归档包的审核和关闭工作';
    expect(check(both, {}, both, [])).toBeUndefined();
    expect(check('16:00前关闭任务', {}, both, [])).toBeUndefined();
    expect(check('16:00前关闭归档任务', {}, '16:00前完成全部审核与关闭工作', [])).toBeUndefined();
    expect(check(both, {}, close, ['另要求16:00前完成审核。'])).toBeUndefined();
    for (const statement of ['16:00前完成全部关闭工作', '16:00前关闭归档任务并由审核人记录原因', '16:00前完成审核人指派', '无需在16:00前完成全部审核', '16:00前完成全部审核吗？', '16:00前关闭。审核另行办理。'])
      expect(check(statement, {}, close, [reply])).toBeUndefined();
  });
  it.each(['超过 16:00 提交的归档包，必须批准后受理。', '对于超时提交的归档包，提前向审核人说明原因。', '请在16：00前逐包提交。', '16:00 前必须完成审核。'])('rejects a deadline applied to a different step: %s', rule => {
    expect(check(rule, {}, close, [reply])).toContain('关闭');
    expect(check(close, { practice: { answer: rule } }, close, [reply])).toContain('关闭');
    expect(check(close, { narration: rule }, close, [reply])).toContain('关闭');
  });
  it('respects distinct deadlines, author exceptions, questions and the event used to start the clock', () => {
    for (const statement of [close, '首次提交后在当天16:00前关闭', '到16:00仍未关闭，需要审核人批准。', '16:00前提交吗？不是，必须按时关闭。', '不要误写为超时提交。', '16:00 前审核人须确认是否已关闭。'])
      expect(check(statement, {}, close, [reply])).toBeUndefined();
    expect(check('16:00前提交', {}, close, [reply, '另有提交期限，必须在 16:00 前提交。'])).toBeUndefined();
    expect(check('超时提交需批准。', {}, close + '材料在15:00前提交。', [reply])).toBeUndefined();
    expect(check('超时提交需批准。', {}, close, ['不要写成超时提交。'])).toContain('关闭');
    expect(check('超时提交需批准。', {}, '任务在规定日期内完成。', [])).toBeUndefined();
  });
});

describe('reader-facing decisions', () => {
  const receipt = '9c580407-be68-4dc6-8a8d-333d94e9a266';
  const review = (body: string, basis: string) => deliveryEvidenceProblem(
    body, JSON.stringify({chapters:[{basis:[basis]}],appliedCorrections:[receipt]}), text, [answer],
  );
  it('keeps internal identifiers in the receipt array only', () => {
    expect(review('依据：作者裁定 ' + receipt, '提交数量')).toContain('回执');
    expect(review('作者裁定', receipt.toUpperCase())).toContain('回执');
    expect(review('作者裁定', '《归档操作说明》提交数量')).toBeUndefined();
  });
  it('does not make the reader perform an unsupported compliance review', () => {
    const source = '审核人逐包明确确认。';
    expect(check('收到归档包后逐包审核内容合规性', {}, source)).toContain('合规');
    expect(check('审核内容合规性', {}, source, ['请删除合规检查'])).toContain('合规');
    expect(check('收到后逐包审核内容合规性', {}, source, ['审核人需要检查合规性'])).toBeUndefined();
    expect(check('不要求合规检查', {}, source)).toBeUndefined();
  });
});

it('includes the published title in quality review, even when the source contains negated instructions', () => {
  const receipt = '1c40a6f1-b7b4-4a14-9df5-937f7c80f4fe';
  const review = (title: string, body: string) => deliveryEvidenceProblem(
    '<head><title>' + title + '</title></head><body>' + body + '</body>',
    JSON.stringify({chapters:[{}],appliedCorrections:[receipt]}),
    '首次提交当天16:00前关闭。', ['不要增加合规检查。'],
  );
  expect(review(receipt, '按时关闭')).toContain('回执');
  expect(review('提交截止时间为16:00', '按时关闭')).toContain('关闭');
  expect(review('时限', '16:00之后提交需批准')).toContain('关闭');
  expect(review('时限', '无需在16:00前提交。')).toBeUndefined();
  expect(review('时限', '按要求进行合规检查。')).toContain('合规');
});

it('recognizes title-only author updates and keeps negated deadlines out of the source', () => {
  const revised = (title: string) => deliveryReaderText('<title>' + title + '</title><p>正文</p>', '{}');
  expect(revised('作者确认版')).not.toBe(revised('草稿'));
  expect(revised('作者确认版')).toBe(revised(' 作者确认版 '));
  expect(check('16:00前提交', {}, '关闭以首次提交当天16:00前为准。', ['无需在16:00前提交。'])).toContain('关闭');
  expect(check('16:00前提交', {}, '提交截止时间为16:00。', [])).toBeUndefined();
});

it('separates a mandated compliance decision from an open question about it', () => {
  const basis = '审核人逐包明确确认';
  const imposed = '逐包确认内容是否合规';
  expect(check('确认每个包', {steps: [imposed]}, basis)).toContain('合规');
  expect(check('是否合规？请作者裁定。', {}, basis)).toBeUndefined();
  expect(check('是否需要逐包确认内容是否合规？', {}, basis)).toBeUndefined();
  expect(check(imposed, {}, basis, ['请逐包确认内容是否合规。'])).toBeUndefined();
  expect(check(imposed, {}, basis, ['请勿逐包确认内容是否合规。'])).toContain('合规');
  expect(check('无需逐包确认内容是否合规。', {}, basis)).toBeUndefined();
  expect(check('逐包确认内容是否符合分包数量要求。', {}, basis)).toBeUndefined();
});

it('rejects a spoken exercise that promises an answer but stops at the introduction', () => {
  const question = '周三已提交，当天16:10仍未关闭，怎么办？';
  const solution = '审核人须明确批准并记录超时原因。';
  const review = (narration: string) => check('练习与参考答案', {
    steps: ['对照答案核对处理方法'], practice: {question, answer: solution}, narration,
  });
  expect(review('周三已提交，仍未关闭的处理方式如下。')).toContain('讲稿');
  expect(review(question + '参考答案：')).toContain('讲稿');
  expect(review(question)).toContain('讲稿');
  expect(review(question + '处理方式如下。' + solution)).toBeUndefined();
  expect(review(question + '请审核人明确批准，还要记录超时原因。')).toBeUndefined();
});

describe('reviewing questions separately from operational instructions', () => {
  const action = '逐包确认内容是否合规';
  const review = (input: string) => check('审核人逐包明确确认', {steps:[action]}, '逐包明确确认', [input]);
  it('does not make the subject of a question or a rejected addition an instruction', () => {
    expect(review('审核人是否需要逐包确认内容是否合规？')).toContain('合规');
    expect(review('不新增合规审查。')).toContain('合规');
    expect(review('审核人须逐包确认内容是否合规。')).toBeUndefined();
  });
  it('does not read a false practice statement as an order or exempt identical instructions', () => {
    const practice = {question:'判断题：请逐包确认内容是否合规。',answer:'不需要'};
    expect(check('审核人逐包明确确认', {practice})).toBeUndefined();
    expect(check('审核人逐包明确确认', {practice,steps:[action]})).toContain('合规');
    expect(check(action, {practice})).toContain('合规');
  });
  it('requires an answer after question labels and incomplete answer transitions', () => {
    const practice = {question:'周三已提交，当天未关闭，怎么办？',answer:'审核人明确批准并记录超时原因。'};
    for (const narration of ['练习题：'+practice.question, practice.question+'参考答案是。'])
      expect(check('审核人逐包明确确认', {practice,narration,steps:['找出例外']})).toContain('讲稿');
    expect(check('审核人逐包明确确认', {practice, narration:practice.question+practice.answer, steps:['找出例外']})).toBeUndefined();
  });
});

describe('practice narration must do more than restate the scenario', () => {
  const practice = {
    question: '练习题：周三上午已逐包提交归档任务，当天16:10仍未关闭，应该如何处理？',
    answer: '审核人必须明确批准归档超时，并记录超时原因。',
  };
  const review = (narration: string) => check('规则练习', {practice, narration, steps:['判断应执行的操作']});
  it('rejects a scene description disguised as a complete exercise even when it ends in a period', () => {
    expect(review('通过给定场景练习规则应用：周三上午已逐包提交归档任务，当天16:10仍未关闭的处理方式。')).toContain('讲稿');
  });
  it('detects an abbreviated prompt after spacing and punctuation changes', () => {
    expect(review('练习：当天 １６：１０ 仍未关闭，怎么办？')).toContain('讲稿');
  });
  it('keeps an actual answer, including a paraphrase or a quote of the chosen option', () => {
    expect(review(practice.question + practice.answer)).toBeUndefined();
    expect(review('周三上午已逐包提交归档任务，当天16:10仍未关闭。审核人应批准并留因，这是正确的处理方式。')).toBeUndefined();
    expect(check('核对示例', {practice: {question:'应选择立即停止工作还是继续？',answer:'立即停止工作'}, steps:['选择'], narration:'立即停止工作。'})).toBeUndefined();
    expect(check('说明', {practice:{question:'',answer:''}, steps:['阅读'],narration:'介绍时间冲突的处理方式。'})).toBeUndefined();
  });
});

describe('interactive exercises', () => {
  it('does not mistake a distractor for an instruction but still detects private paths in it', () => {
    const checkChoice = (choice:string, body = '逐包确认') => deliveryEvidenceProblem(body, JSON.stringify({
      lessonVersion: 2, chapters: [{ narration:'审核人逐包确认。', steps:['逐包确认'], practice: {
        question:'执行人交来后如何处理？', answer:'审核人逐包确认。', choices:[choice, '审核人逐包确认'], correct:1,
      }}],
    }), '执行人提交，审核人逐包确认。', []);
    expect(checkChoice('审核人审查内容是否合规。')).toBeUndefined();
    expect(checkChoice('打开 /workspace/knowledge/author-corrections.md')).toContain('工作区路径');
    expect(checkChoice('不处理', '审核人审查内容是否合规。')).toContain('合规');
  });
});
