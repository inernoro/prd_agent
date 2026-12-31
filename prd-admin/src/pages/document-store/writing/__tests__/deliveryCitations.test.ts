import { expect, it } from 'vitest';
import { resolveCitations } from '../deliveryCitations';

const doc = (title: string, content: string) => ({ title, content, kind: 'upload', contentHash: 'hash' });
const a = doc('说明.md', '# 提交\r\n## 数量\r\n分批提交。\r\n## 时限\r\n当天关闭。\r\n');
const b = doc('审核.md', '# 审核\n## 时限\n次日关闭。\n## 备忘\n只做记录。');
const cite = (...basis: string[]) => resolveCitations([b, a], basis);

it('仅截取所引用的相应文档原段，按引文去重并能用文件别名查回', () => {
  const ranges = cite('《提交》“时限”：当天关闭。', '《说明.md》「时限」', '《审核》时限', '《提交》数量');
  expect(ranges.map(x => x.heading)).toEqual(['时限', '时限', '数量']);
  expect(ranges.map(x => [b,a][x.source].content.slice(x.start,x.end).trim())).toEqual([
    '当天关闭。', '次日关闭。', '分批提交。',
  ]);
  expect(cite('作者裁定已替代《审核》“时限”的旧要求')).toHaveLength(1);
});
it('同名、子串、无指向和空节不能拿来证明原话，不从题目或另一篇猜测', () => {
  expect(cite('《提交》时限表', '《提交》', '《未知》“时限”', '「时限」', '《审核》数量')).toEqual([]);
  expect(resolveCitations([a, doc('提交.md', '# 另一份\n## 时限\n明天关闭。')], ['《提交》时限'])).toEqual([]);
  expect(resolveCitations([doc('a', '## 前置\n做完\n## 前置\n不用做')], ['《a》前置'])).toEqual([]);
  expect(resolveCitations([doc('a', '## 前置\n\n## 结束\n返回')], ['《a》前置'])).toEqual([]);
});
it('不认代码示例内的伪标题，也不把后面的独立条款当作示例', () => {
  const s = doc('规则.md', '# 规则\n## 开始\n只查验。\n~~~md\n## 操作\n这是示例。\n~~~\n## 结束\n通知。');
  expect(resolveCitations([s], ['《规则》操作'])).toEqual([]);
  expect(resolveCitations([s], ['《规则》结束'])).toHaveLength(1);
});

it('只在真实小节内按原句抓完整编号条款，保留换行后的例外并把证据排在宽泛引用前面', () => {
  const text = '# 流程\r\n## 目标\r\n快速提交。\r\n## 操作\r\n1、上传\r\n2、可附备注\r\n  例外是经办人可以留空。\r\n3、归档\r\n## 说明\r\n可以留空。';
  const hits = resolveCitations([doc('交接.md', text)], ['《流程》目标', '《流程》操作，原句「可以留空」', '《交接.md》操作']);
  expect(hits.map(h => text.slice(h.start, h.end).trim())).toEqual(['2、可附备注\r\n  例外是经办人可以留空。', '快速提交。']);
});
it('精确引用保留整段条件，不靠编号或相似词猜测，重复、不实、代码中的片段安全退回原小节', () => {
  const section = '仅供参考。\n\n附件齐全时，可以跳过本项。\n有更正的请先联系审核人。\n\n不齐不能跳过。\n';
  const raw = '# 档案\n## 处理\n' + section;
  const pick = (s: string, b: string) => resolveCitations([doc('档案.md', s)], ['《档案》「处理」，原句「' + b + '」'])
    .map(h => s.slice(h.start, h.end).trim());
  expect(pick(raw, '可以跳过本项')).toEqual(['附件齐全时，可以跳过本项。\n有更正的请先联系审核人。']);
  for (const q of ['跳过', '不可以跳过', '齐全时，可以跳过本项。\n有']) expect(pick(raw, q)).toEqual([section.trim()]);
  const twice = raw + '\n\n可以跳过本项。';
  expect(pick(twice, '可以跳过本项')).toEqual([(section + '\n\n可以跳过本项。').trim()]);
  const fence = raw + '\n~~~\n这是假材料\n~~~';
  expect(pick(fence, '这是假材料')).toEqual([(section + '\n~~~\n这是假材料\n~~~').trim()]);
});
it('同一级条目划分范围，引用任一子项都必须保留它的前提和其他嵌套例外', () => {
  const item = '3、添加附件后，输入提示词再开始。\n   - 也可以不输入。\n   - 选填内容保留原样。';
  const s = '# 流程\n## 操作\n2、查看资料。\n' + item + '\n4、可查看流式输出。';
  for (const phrase of ['输入提示词再开始', '也可以不输入', '选填内容保留原样']) {
    const hits = resolveCitations([doc('手册.md', s)], ['《流程》操作，原句「' + phrase + '」']);
    expect(hits.map(x => s.slice(x.start, x.end).trim())).toEqual([item]);
  }
});
