import { describe, expect, it } from 'vitest';
import { csvRows, readLensFile, toLenses } from '../lens';

const file = (name: string, body: BlobPart = '内容') => new File([body], name);

describe('把自己的表格拆成论点', () => {
  it('有表头就按表头对，分值不当成内容', () => {
    const cards = toLenses('| 编号 | 场景 | 分值 | 要求 | 怎么验 |\n|---|---|---|---|---|\n| B-01 | 给谁用 | 5 | 写清第一个用的人是谁 | 找一个人说得出名字 |\n| B-02 | 不做什么 | 5 | 写清哪些不在范围里 | 看有没有不做清单 |', '评分表.md');
    expect(cards.map((c) => [c.deck, c.code, c.title, c.ask, c.see])).toEqual([
      ['评分表', 'B-01', '给谁用', '写清第一个用的人是谁', '找一个人说得出名字'],
      ['评分表', 'B-02', '不做什么', '写清哪些不在范围里', '看有没有不做清单'],
    ]);
  });
  it('「编号 名字：问什么」加几条要点也认', () => {
    const [card] = toLenses('### T-01 夜里没人：这时候谁来处理\n- 防什么：告警发出去没人看\n- 怎么做：晚上十点断一次\n- 应该看到：十分钟内有人响应', '场景.md');
    expect(card).toMatchObject({ code: 'T-01', title: '夜里没人', ask: '这时候谁来处理', breaks: '告警发出去没人看', see: '晚上十点断一次', fix: '十分钟内有人响应' });
  });
  it('一行一条：有冒号的取名字，没有的取开头', () => {
    expect(toLenses('反着想：如果一开始就不做，会怎样\n1. 谁会因为这件事多干活？说得出是谁吗', '我写的').map((c) => c.title)).toEqual(['反着想', '谁会因为这件事多…']);
  });
  it('逗号表格里带引号、逗号和换行的格子不串列', () => {
    expect(csvRows('名称,说明\n给谁用,"第一个用的人,\n说得出名字"')).toBe('名称 | 说明\n给谁用 | 第一个用的人, 说得出名字');
  });
});

describe('读不了的文件说清怎么办，不影响别的', () => {
  it.each([
    ['旧表.xls', '另存为 xlsx'], ['旧文档.doc', '另存为 docx'], ['扫描件.pdf', '先识别成文字'], ['照片.jpg', '先识别成文字'],
    ['加密.xlsx', '去掉密码'], ['程序.exe', '换成 Word、Excel 或文本'],
  ])('%s', async (name, hint) => {
    const got = await readLensFile(file(name));
    expect('error' in got && got.error).toContain(`《${name}》`);
    expect('error' in got && got.error).toContain(hint);
  });
  it('中文 Excel 另存的 csv 不是乱码', async () => {
    /* 「名称,说明」的 GBK 字节 */
    const gbk = new Uint8Array([0xc3, 0xfb, 0xb3, 0xc6, 0x2c, 0xcb, 0xb5, 0xc3, 0xf7]);
    expect(await readLensFile(file('表.csv', gbk))).toEqual({ text: '名称 | 说明' });
  });
});
