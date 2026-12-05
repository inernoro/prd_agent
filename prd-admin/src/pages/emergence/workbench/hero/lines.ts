/** 首页那条河里的句子：只从真实原文里取，只断句，不改字、不补字 */
export type RiverSource = { id: string; title: string; /** 材料的颜色，CSS 值 */ tone: string; paragraphs: readonly string[] };
/** 断出来的一段。2 是一整句，1 是从逗号断出来的半句，0 是按长度硬断的，词可能断在中间 */
export type Piece = { text: string; grade: 0 | 1 | 2 };
export type RiverLine = { text: string; materialId: string; from: string; tone: string };

/**
 * 没放材料时用的「系统能力」。逐字取自服务端给模型看的那份系统能力，目录改了这里要跟着改：
 * lines.test.ts 和 EmergenceSourcesTests 各从一头核对，对不上就红。
 */
export const SYSTEM_LINES = [
  '知识库：文档存储与知识管理',
  '网页托管：创建与管理网页',
  '转录智能体：音视频转录与文案生成',
  '视频创作智能体：文章转视频教程生成',
  '通用对话智能体：打开就能聊的多轮对话入口',
  '产品评审智能体：提交方案并查看自己的评审结果',
];
export const systemSource = (tone: string): RiverSource => ({ id: 'system', title: '系统能力', tone, paragraphs: SYSTEM_LINES });

/** 排出来有多宽，单位是一个汉字 */
const wide = (text: string) => [...text].reduce((n, ch) => n + (ch.charCodeAt(0) < 0x250 ? 0.56 : 1), 0);
const END = '。！？!?；;', CLOSE = '」』”’）)';

/** 把一段原文断成句。太长的再从逗号、空格断，实在没有就按长度断 */
export function sentences(paragraph: string, max: number): Piece[] {
  const chars = [...paragraph.trim()], whole: string[] = [];
  let cur = '';
  chars.forEach((ch, i) => {
    cur += ch;
    const next = chars[i + 1];
    if ((END.includes(ch) || (CLOSE.includes(ch) && END.includes(chars[i - 1] ?? ''))) && !(next && (CLOSE + END).includes(next))) { whole.push(cur); cur = ''; }
  });
  if (cur) whole.push(cur);
  return whole.flatMap((text): Piece[] => {
    const out: string[] = [];
    if (wide(text.trim()) <= max) return [{ text: text.trim(), grade: 2 }];
    let rest = [...text.trim()], grade: 0 | 1 = 1;
    while (wide(rest.join('')) > max) {
      let fit = 0, at = 0;
      for (let n = 0; fit < rest.length && (n += wide(rest[fit])) <= max; fit++) if ('，、：,: '.includes(rest[fit])) at = fit + 1;
      const cut = at > 2 ? at : Math.max(1, fit);
      if (cut !== at) grade = 0;
      out.push(rest.slice(0, cut).join('').trim()); rest = [...rest.slice(cut).join('').trimStart()];
    }
    return [...out, rest.join('')].map(piece => ({ text: piece, grade }));
  }).filter(x => x.text);
}

/** 一眼能读懂的才往河里放：不要半句、表格行和网址 */
const reads = (text: string) => wide(text) >= 7 && !/[|\\{}<>]|https?:|www\./.test(text) && (text.match(/[\p{L}\p{N}]/gu)?.length ?? 0) > text.length / 2;

/**
 * 从几份材料里取几句。轮着取，每份材料从头到尾隔开取，整句够用就只用整句，不够再用半句；短的先进河，一开始就看得到整句。同一句只出现一次；
 * 材料少、句子不够就少放几句，不重复、不编。
 */
export function riverLines(sources: RiverSource[], count: number, max: number): RiverLine[] {
  const seen = new Set<string>();
  const pools = sources.map(source => {
    const all = source.paragraphs.flatMap(p => sentences(p, max)).filter(x => !seen.has(x.text) && seen.add(x.text)), good = all.filter(x => reads(x.text));
    return { source, list: good.length ? good : all };
  }).filter(p => p.list.length);
  /* 每份该出几句：轮着加，没有了就让给别的 */
  const take = pools.map(() => 0);
  for (let left = count, moved = true; left > 0 && moved;) { moved = false; pools.forEach((p, i) => { if (left > 0 && take[i] < p.list.length) { take[i] += 1; left -= 1; moved = true; } }); }
  const picked = pools.map((p, i) => { const from = [2, 1, 0].map(g => p.list.filter(x => x.grade >= g)).find(list => list.length >= take[i])!; return Array.from({ length: take[i] }, (_, k) => from[Math.floor((k + 0.5) * from.length / take[i])].text).sort((x, y) => wide(x) - wide(y)); });
  return Array.from({ length: Math.max(0, ...take) }, (_, k) => k).flatMap(k => pools.flatMap((p, i) => picked[i][k] ? [{ text: picked[i][k], materialId: p.source.id, from: p.source.title, tone: p.source.tone }] : []));
}
export const DESK = { count: 6, max: 30 }, PHONE = { count: 3, max: 19 };
