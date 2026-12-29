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
