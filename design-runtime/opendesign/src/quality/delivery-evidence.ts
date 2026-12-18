import { decodeHtmlText, extractVisibleHtmlText } from './html.js';

const compact = (s: string) => s.normalize('NFKC').replace(/&(?:le|leq);/gi, '≤').replace(/[\s*_`]/g, '');
const split = (s: string) => s.split(/[。！？!?;；,，\n]/).map(compact).filter(Boolean);
const packageLimit = /(?:每(?:个)?|单)(?:归档|分)?包(?:条目数|数量)?(?:必须|应当|应|需)?(?:少于|小于|低于|不得达到|<)(\d{1,12})(条|件|份|个)/;
const inclusive = /(?:每(?:个)?|单)(?:归档|分)?包(?:条目数|数量)?(?:最多(?:可|包含|为)?|不(?:得|能)?超过|允许|上限(?:为)?|≤|<=)(\d{1,12})(条|件|份|个)/;
const mention = /不是|并非|不应|不能(?!超过)|错误|有误|不正确|误写|改掉|删除|移除|禁止|请勿|不得写|未经|纠正|未确定|是否|待确认|未说明/;
const qualified = /经.{1,24}(?:批准|确认|同意)|仅限|例外|特殊情况|特批|如果|若|当.{1,25}时/;

// Compare reader-facing text only. Changing a stylesheet, a receipt array, JSON
// formatting or a pending question does not apply the author's decision.
export function deliveryReaderText(html: string, course: string): string {
  let chapters: unknown = [];
  try { chapters = JSON.parse(course)?.chapters; } catch { /* Validation reports malformed JSON. */ }
  const texts = [compact(extractVisibleHtmlText(html))];
  if (Array.isArray(chapters)) {
    for (const chapter of chapters) {
      for (const value of [chapter?.title, chapter?.narration, chapter?.steps, chapter?.basis,
        chapter?.practice?.question, chapter?.practice?.answer]) {
        for (const text of Array.isArray(value) ? value : [value]) {
          if (typeof text === 'string') texts.push(compact(text));
        }
      }
    }
  }
  return JSON.stringify(texts);
}

// Only definite per-package limits count. An instruction to split a total at N implies
// nothing about the capacity of an individual package. An exception is not a new default.
function strictLimit(evidence: string[]) {
  let cap: { count: number; unit: string } | undefined;
  for (const phrase of evidence) {
    if (mention.test(phrase) || qualified.test(phrase)) continue;
    const strict = packageLimit.exec(phrase);
    if (strict) cap = { count: Number(strict[1]), unit: strict[2] };
    else if (inclusive.test(phrase)) cap = undefined;
  }
  return cap;
}

// The original evidence is captured before tools run. Reader text may quote real file names,
// but must not cite a private execution path as the location of a source.
export function deliveryEvidenceProblem(html: string, course: string, source: string, replies: string[]): string | undefined {
  // The receiving iframe intentionally has no script capability.
  for (const match of html.matchAll(/<button\b[^>]*>([\s\S]{0,512}?)<\/button\s*>/gi)) {
    if (/答案|解答|解题|解析|answer/i.test(extractVisibleHtmlText(match[1])))
      return '网页不能执行脚本。练习答案必须直接显示，或使用原生 details 和 summary 展开，不允许用按钮切换。';
  }
  const chapters = JSON.parse(course).chapters;
  const texts = [extractVisibleHtmlText(html).replace(/&(?:le|leq);/gi, '≤')];
  JSON.stringify(chapters, (_key, value) => {
    if (typeof value === 'string') texts.push(value);
    return value;
  });
  const reader = texts.join('\n');
  const internal = /\/workspace\/(?:knowledge|brief|current|assets)\/|(?:knowledge|知识)\/(?:upload-\d{2}-|\d{2}-[0-9a-f]{16,}(?:\.md|\/))/i;
  if (internal.test(decodeHtmlText(html)) || internal.test(reader.replace(/\s+/g, '')))
    return '发现工作区路径。请把网页和课程中的内部引用换成原文实际标题及小节，区分原文和作者裁定。';
  const evidence = [source, ...replies].flatMap(split);
  const cap = strictLimit(evidence);
  const known = evidence.filter(t => !mention.test(t) && !/不适用于|不包括|排除/.test(t)).join('\n');
  const sameScope = /(?:仅|只)?适用于([^,，。！？；;\n]{4,80})/g;
  for (const piece of reader.split(/[。！!;；，,\n]|(?<=[?？])/)) {
    const phrase = compact(piece);
    if (mention.test(phrase) || /[?？]/.test(phrase)) continue;
    for (const scope of phrase.matchAll(sameScope)) {
      if (!phrase.includes('不适用于') && !known.includes(scope[1])) return '适用范围缺少原文依据。请引用对应原句或作者裁定，删除自行扩大或缩小的范围。';
    }
    const claim = inclusive.exec(phrase);
    if (cap && claim && claim[2] === cap.unit && Number(claim[1]) >= cap.count
      && !(qualified.test(phrase) && known.includes(phrase)))
      return `每包必须少于 ${cap.count} ${cap.unit}。网页、每章和练习答案的容量上限均须满足严格不等式。`;
  }
}
