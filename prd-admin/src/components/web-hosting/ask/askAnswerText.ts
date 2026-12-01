// WebPageAskEvidence 生成连续编号的附录，并转义原文里的 Markdown 标点。
// 模型写出的字面脚注也已转义，正文里的这类写法应保留。
const citations = /(?<!\\)\[\^([1-9]\d*)\]/g;
const appendix = /\r?\n\r?\n\[\^1\]: [^\r\n]*(?:\r?\n(?: {4}[^\r\n]*|\[\^[1-9]\d*\]: [^\r\n]*))*(?=\s*$)/;
// 正文与第一条提示之间是一处换行，提示之间或引用附录之后有空行。
const citationNotice = /(?:(?:\r?\n){1,2}> (?:部分引用无法对应已读取的原文，已移除无效编号。|本次回答未提供可核对的原文引用。))+(?=\s*$)/;

export function copyableAskAnswer(content: string): string {
  return content.replace(citationNotice, '').replace(appendix, '').replace(citations, '').trimEnd();
}

export function namespaceAskCitations(content: string, round: number): string {
  return content.replace(citations, (_, number: string) => `[^${round}-${number}]`);
}
