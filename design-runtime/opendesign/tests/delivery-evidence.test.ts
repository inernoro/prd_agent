import { describe, expect, it } from 'vitest';
import { deliveryEvidenceProblem } from '../src/quality/delivery-evidence.js';

const text = '少于 200 条可单包提交。超过 200 条需分包。';
const answer = '恰好200条要分包。每包必须少于 200 条。';
const check = (body: string, course: object = {}, sources = text, replies: string[] = [answer]) =>
  deliveryEvidenceProblem('<html><body>' + body + '</body></html>', JSON.stringify({ chapters: [course] }), sources, replies);
describe('delivery reader evidence', () => {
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
