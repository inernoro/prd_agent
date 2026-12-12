/**
 * 论点：用户自己的思考方法，一张卡问一件事。内置的几副从服务端来；
 * 用户放进来的文件在浏览器里当场拆成卡片，文件本身不上传，只有看过、留下的卡才存进自己名下。
 */
import type { EmergenceLens } from '@/services/contracts/emergence';

/** 还没存的卡：编号只在这个窗口里用 */
export type LensDraft = Omit<EmergenceLens, 'own' | 'kinds' | 'kindsGuessed'>;

/** 有图的牌。其余有编号用编号，没有用第一个字 */
const GLYPHS: Record<string, number> = {
  'base-0': 0, 'base-1': 1, 'base-2': 2, 'base-3': 3, 'base-4': 4, 'base-5': 5,
  'A-01': 6, 'A-02': 7, 'A-03': 8, 'A-04': 9, 'A-05': 10, 'A-06': 11, 'A-07': 12, 'A-08': 13,
  'resident-collapse': 14, 'resident-playout': 15, 'resident-attack': 16,
};
export const glyphOf = (l: Pick<EmergenceLens, 'id'>): number | undefined => GLYPHS[l.id];
export const letterOf = (l: Pick<EmergenceLens, 'code' | 'title'>) => l.code?.replace(/^.*-/, '') ?? l.title[0];
/** 悬浮时说清这张牌出自哪里、是哪一副哪一组里的观点 */
export function originOf(l: Pick<EmergenceLens, 'source' | 'deck' | 'part' | 'own'>) {
  const place = l.own ? (l.source ? `你放进来的《${l.source}》` : '你自己写的') : !l.source || l.source === '内置' ? 'MAP 内置' : l.source;
  return { place, view: [l.deck, l.part].filter(Boolean).join(' · ') };
}
/** 能直接抄进项目约定的那一类 */
export const isAssumption = (l: Pick<EmergenceLens, 'deck' | 'code'>) => l.deck === '关键假设' && Boolean(l.code);

/* ── 把一份表格或文档拆成论点 ── */
const clean = (text: string) => text.replace(/[*_`]+/g, '').replace(/^\s*(?:[-+•·]|\d+[.、)）]|[（(][一二三四五六七八九十\d]+[）)]|[一二三四五六七八九十]+[、.])\s*/, '').trim();
type Field = 'code' | 'title' | 'ask' | 'breaks' | 'see' | 'fix' | 'skip';
const FIELDS: [Field, RegExp][] = [
  ['code', /^(编号|序号)$/], ['skip', /^(分值|得分|权重|满分|备注|程度|状态|什么时候不用做)$/],
  ['title', /^(名称|名字|关键词|核心价值观|场景|方法|维度|方面|大类|层|审查项|检查项|项目|指标)$/], ['ask', /^(说明|要点|审查要点|评分标准|问什么|问的是什么|这时候要问.*|我们可能默认了|标准|要求)$/],
  ['breaks', /(会不成立|防什么|风险|后果|现实里可能发生|容易做错)/], ['see', /^(怎么验|怎么做|怎么看出来|怎么查|验证方法|检查方法)$/], ['fix', /(兜底|应该看到|最少做到|常用做法|怎么改|改法|怎么加固|对策|一句话)/],
];
const fieldOf = (cell: string) => FIELDS.find(([, re]) => re.test(cell))?.[0];
const isScore = (cell: string) => /^[\d.]+\s*(分|%|％)?$/.test(cell);
const isRule = (line: string) => /^[|\s:-]+$/.test(line);
type Card = Partial<Record<Exclude<Field, 'skip'>, string>>;

/** 一次最多放这么多张，和服务端一致 */
export const MAX_CARDS = 120;

/**
 * 三种写法都认：表格（有表头就按表头对，没有就猜）、「编号 名字：说明」的小标题加几条带名字的要点、一行一条。
 */
export function toLenses(text: string, source: string): LensDraft[] {
  const name = source.replace(/\.[^.]+$/, '').slice(0, 24) || '我的论点';
  const out: LensDraft[] = [];
  let part: string | undefined, header: (Field | undefined)[] | undefined, open: Card | undefined;
  const solid = new Set<string>();
  const push = (card: Card, sure = false) => {
    const title = clean(card.title ?? '').replace(/^\d+\s+/, ''), ask = clean(card.ask ?? card.see ?? card.breaks ?? card.fix ?? '');
    if (title.length < 1 || ask.length < 4 || out.some((l) => l.title === title)) return;
    out.push({ ...card, id: `lens-${source}-${out.length}`, title: title.length > 18 ? `${title.slice(0, 17)}…` : title, ask, deck: name, part, source: source.includes('.') ? source : undefined });
    if (sure) solid.add(out[out.length - 1].id);
  };
  const close = () => { if (open) push(open, true); open = undefined; };
  const lines = text.split(/\r?\n/).map((l) => l.trim());
  lines.forEach((line, i) => {
    if (!line || isRule(line) || /^<!-{2}/.test(line)) return;
    const coded = line.match(/^#{2,6}\s*([A-Za-z]{1,3}-\d+)\s*(.+)$/), heading = line.match(/^#{1,6}\s*(.+)$/) ?? line.match(/^(附录\s*[A-Za-z一二三四五六\d]+.{0,24})$/);
    if (coded) { close(); header = undefined; const [title, ...rest] = coded[2].split(/[：:]/); open = { code: coded[1], title, ask: rest.join('：') || undefined }; return; }
    if (heading) { close(); header = undefined; part = clean(heading[1]); return; }
    if (/[|\t]/.test(line)) {
      const cells = line.replace(/^\||\|$/g, '').split(/[|\t]/).map(clean);
      const found = cells.map(fieldOf), titled = (Boolean(lines[i + 1]) && isRule(lines[i + 1])) || (cells.every((c) => c.length <= 12) && found.filter(Boolean).length >= 2);
      if (titled) { header = found.some(Boolean) ? found : undefined; return; }
      if (header?.includes('title')) {
        const card: Card = {};
        header.forEach((f, k) => { if (f && f !== 'skip' && cells[k]) card[f] = cells[k]; });
        push(card, true);
        return;
      }
      const rest = cells.filter((c) => c && !isScore(c)), title = rest.find((c) => c.length >= 2 && c.length <= 20), ask = rest.filter((c) => c !== title).sort((x, y) => y.length - x.length)[0];
      if (title && ask) push({ title, ask });
      return;
    }
    const pair = clean(line).match(/^(.{1,20}?)\s*[：:]\s*(.{2,})$/), field = pair && fieldOf(pair[1]);
    if (open) { if (pair && field && field !== 'skip' && !open[field]) open[field] = pair[2]; return; }
    if (pair) push({ title: pair[1], ask: pair[2] });
    /* 没有名字的一句话：要像一个问题或一条判断，单独的标题不算 */
    else if (line.length <= 160 && (/[？?，。；]/.test(line) ? line.length >= 8 : line.length >= 12)) { const head = clean(line).split(/[？?，。；！!]/)[0]; push({ title: head.length > 9 ? `${head.slice(0, 8)}…` : head, ask: line }); }
  });
  close();
  /* 认出了条目和表格，旁边的说明文字就不当成论点 */
  return (solid.size >= 3 ? out.filter((l) => solid.has(l.id)) : out).slice(0, MAX_CARDS);
}

/* ── docx 和 xlsx 是压缩包，里面是 XML ── */
async function unzip(buffer: ArrayBuffer): Promise<(path: string) => Promise<Document | undefined>> {
  const view = new DataView(buffer), bytes = new Uint8Array(buffer), utf8 = new TextDecoder();
  let end = buffer.byteLength - 22;
  while (end >= 0 && view.getUint32(end, true) !== 0x06054b50) end -= 1;
  if (end < 0) throw new Error('不是可以读取的 Office 文件');
  const files = new Map<string, { method: number; size: number; at: number }>();
  let at = view.getUint32(end + 16, true);
  for (let i = view.getUint16(end + 10, true); i > 0; i -= 1) {
    const nameSize = view.getUint16(at + 28, true);
    files.set(utf8.decode(bytes.subarray(at + 46, at + 46 + nameSize)), { method: view.getUint16(at + 10, true), size: view.getUint32(at + 20, true), at: view.getUint32(at + 42, true) });
    at += 46 + nameSize + view.getUint16(at + 30, true) + view.getUint16(at + 32, true);
  }
  return async (path) => {
    const f = files.get(path);
    if (!f) return undefined;
    const from = f.at + 30 + view.getUint16(f.at + 26, true) + view.getUint16(f.at + 28, true);
    const body = new Blob([bytes.slice(from, from + f.size)]);
    const xml = f.method ? await new Response(body.stream().pipeThrough(new DecompressionStream('deflate-raw'))).text() : await body.text();
    return new DOMParser().parseFromString(xml, 'application/xml');
  };
}
const tags = (node: Document | Element, name: string) => Array.from(node.getElementsByTagNameNS('*', name));
const textOf = (node: Element) => tags(node, 't').map((t) => t.textContent ?? '').join('');
const cellRow = (cells: string[]) => cells.map((v) => v.replace(/\s*\n\s*/g, ' ').replace(/\|/g, '，')).join(' | ');

async function readOffice(file: File): Promise<string> {
  const open = await unzip(await file.arrayBuffer());
  const doc = await open('word/document.xml');
  if (doc) return Array.from(tags(doc, 'body')[0]?.children ?? []).flatMap((el) => el.localName === 'tbl' ? tags(el, 'tr').map((tr) => cellRow(tags(tr, 'tc').map(textOf))) : [textOf(el)]).join('\n');
  const shared = await open('xl/sharedStrings.xml');
  const strings = shared ? tags(shared, 'si').map(textOf) : [];
  const rows: string[] = [];
  for (let i = 1; i <= 12; i += 1) {
    const sheet = await open(`xl/worksheets/sheet${i}.xml`);
    if (!sheet) break;
    for (const row of tags(sheet, 'row')) {
      /* 空格子在文件里不占位，按格子的列号补回来，不然后面的列会错到别的表头下面 */
      const cells: string[] = [];
      for (const c of tags(row, 'c')) {
        const letters = c.getAttribute('r')?.match(/^[A-Z]+/)?.[0], column = letters ? [...letters].reduce((n, ch) => n * 26 + ch.charCodeAt(0) - 64, 0) - 1 : cells.length;
        while (cells.length < column) cells.push('');
        cells.push(c.getAttribute('t') === 's' ? strings[Number(tags(c, 'v')[0]?.textContent)] ?? '' : c.getAttribute('t') === 'inlineStr' ? textOf(c) : tags(c, 'v')[0]?.textContent ?? '');
      }
      rows.push(cellRow(cells));
    }
  }
  return rows.join('\n');
}

/** 中文版 Excel 另存的 csv 多半不是 UTF-8，按 UTF-8 读不通就换一种 */
async function decode(file: File) {
  const buffer = await file.arrayBuffer();
  try { return new TextDecoder('utf-8', { fatal: true }).decode(buffer); } catch { return new TextDecoder('gb18030').decode(buffer); }
}
/** 逗号分的表格：引号里的逗号和换行是内容 */
export function csvRows(text: string): string {
  const rows: string[][] = [[]];
  let cell = '', quoted = false;
  const next = () => { rows[rows.length - 1].push(cell.trim()); cell = ''; };
  for (let i = 0; i < text.length; i += 1) {
    const c = text[i];
    if (quoted) { if (c !== '"') cell += c; else if (text[i + 1] === '"') { cell += '"'; i += 1; } else quoted = false; }
    else if (c === '"' && !cell.trim()) { quoted = true; cell = ''; }
    else if (c === ',') next();
    else if (c === '\n') { next(); rows.push([]); }
    else if (c !== '\r') cell += c;
  }
  next();
  return rows.map(cellRow).join('\n');
}

const MAX_BYTES = 10 * 1024 * 1024;
/** 读不了的说清是哪一份、怎么办。一份读不了不影响别的 */
export async function readLensFile(file: File): Promise<{ text: string } | { error: string }> {
  const name = `《${file.name}》`;
  if (file.size > MAX_BYTES) return { error: `${name}太大了，超过 10 MB。只留要用的那张表再放` };
  if (/\.xls$/i.test(file.name)) return { error: `${name}是旧版 xls，读不了。用 Excel 或 WPS 打开，另存为 xlsx 再放` };
  if (/\.doc$/i.test(file.name)) return { error: `${name}是旧版 doc，读不了。用 Word 或 WPS 打开，另存为 docx 再放` };
  if (/\.(pdf|png|jpe?g|webp|gif|bmp|tiff?|heic)$/i.test(file.name)) return { error: `${name}读不出文字。扫描件和图片先识别成文字，PDF 另存为 docx，或者把文字直接粘贴进来` };
  if (!/\.(docx|xlsx|txt|md|markdown|csv|tsv)$/i.test(file.name)) return { error: `${name}读不了。换成 Word、Excel 或文本，也可以直接粘贴文字` };
  try {
    const office = /\.(docx|xlsx)$/i.test(file.name);
    const text = office ? await readOffice(file) : /\.csv$/i.test(file.name) ? csvRows(await decode(file)) : await decode(file);
    if (office && !text.replace(/[|\s]/g, '')) return { error: `${name}里没有文字，多半是扫描件或贴图。先识别成文字，或者把文字直接粘贴进来` };
    return { text };
  } catch { return { error: `${name}打不开，可能加了密码或者文件坏了。去掉密码另存一份再放` }; }
}
