/** 首页那条河里的字只能是真实原文：断句可以，改字、补字、编一句都不行 */
import { readFileSync } from 'node:fs';
import { expect, it } from 'vitest';
import { DESK, PHONE, riverLines, sentences, SYSTEM_LINES, systemSource } from '../hero/lines';

const service = ['本月有 214 次套餐咨询，其中 131 次问的是同一句：「两个套餐到底差在哪？」', '标准答复是把价目表发过去。发完以后，仍有 58 人接着问：「那我该买哪个？」', '一次咨询平均要来回 6 条消息，客服要在聊天记录和价目表之间来回切换。'];
const pricing = ['协作套餐：在基础套餐上增加共享资料和团队审阅，适合几个人共同维护一个项目。', '套餐 | 价格', '见 https://example.com/price'];
const from = (id: string, paragraphs: string[]) => ({ id, title: id, tone: 'red', paragraphs });

it('每一句都逐字在原文里，不重复', () => {
  for (const limit of [DESK, PHONE]) {
    const lines = riverLines([from('a', service), from('b', pricing)], limit.count, limit.max);
    expect(lines).toHaveLength(limit.count);
    expect(new Set(lines.map(l => l.text)).size).toBe(lines.length);
    for (const l of lines) expect((l.materialId === 'a' ? service : pricing).some(p => p.includes(l.text)), l.text).toBe(true);
    expect(new Set(lines.map(l => l.materialId)).size, '每份材料都有份').toBe(2);
  }
});
it('断句不丢字；引号跟着句子走；太长才从逗号断，实在没有才硬断', () => {
  for (const p of [...service, pricing[0], 'One two three four five six seven eight nine ten eleven twelve', '长'.repeat(90)]) expect(sentences(p, 19).map(x => x.text).join('').replace(/ /g, '')).toBe(p.replace(/ /g, ''));
  expect(sentences(service[1], 34)).toEqual([{ text: '标准答复是把价目表发过去。', grade: 2 }, { text: '发完以后，仍有 58 人接着问：「那我该买哪个？」', grade: 2 }]);
  expect(sentences(pricing[0], 19).map(x => x.text)).toEqual(['协作套餐：', '在基础套餐上增加共享资料和团队审阅，', '适合几个人共同维护一个项目。']);
});
it('整句够用就只用整句，词不断在中间；表格行和网址不放', () => {
  expect(riverLines([from('a', [...service, '两个套餐的差异已经在价目表里逐项列出，用户可以自行对照选择，也可以发消息问客服要不要换。'])], 3, 34).every(l => /[。」]$/.test(l.text))).toBe(true);
  expect(riverLines([from('b', pricing)], 6, 34).map(l => l.text).join()).not.toMatch(/\||https/);
});
it('句子不够就少放，不凑', () => {
  expect(riverLines([from('a', ['只有这么一句话在里面。'])], 6, 34).map(l => l.text)).toEqual(['只有这么一句话在里面。']);
  expect(riverLines([from('a', [])], 6, 34)).toEqual([]);
});
it('没放材料时用的系统能力，逐字取自服务端的目录', () => {
  const code = ['AdminMenuCatalog', 'AdminPermissionCatalog'].map(f => readFileSync(`../prd-api/src/PrdAgent.Core/Security/${f}.cs`, 'utf8')).join('\n');
  for (const line of SYSTEM_LINES) { const [name, about] = line.split('：'); expect(code, line).toContain(`"${name}", "${about}"`); }
  for (const limit of [DESK, PHONE]) expect(riverLines([systemSource('red')], limit.count, limit.max)).toHaveLength(limit.count);
});
