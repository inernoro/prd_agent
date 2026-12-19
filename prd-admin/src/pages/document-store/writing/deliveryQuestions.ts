type DeliveryQuestion = { text: string; boundary?: string };

const compact = (s: string) => s.normalize('NFKC').replace(/\s/g, '');

function asksDisposition(question: string, boundary: string): boolean {
  // 原问句可紧接来源引文。不能把引文内的问句、条件限定或其他角色的问题当作通用处置。
  const text = compact(question);
  const cited = text.replace(/“[^”]*”|「[^」]*」|『[^』]*』|"[^"]*"/g, '“”');
  const actionQuestion = /(?:段写|原文写|写道|规定|原文:|原文为)“”/.exec(cited);
  const sentence = actionQuestion && !/[。!?]|仅限|如果|若为/.test(cited.slice(0, actionQuestion.index))
    ? cited.slice(actionQuestion.index + actionQuestion[0].length) : text;
  const equality = /^(?:(?:恰好|刚好|正好)(?:等于|为)?|等于)/.exec(sentence);
  if (!equality) return false;
  const label = compact(boundary);
  const subject = sentence.slice(equality[0].length);
  if (!subject.startsWith(label)) return false;
  const action = subject.slice(label.length).replace(/^时?,?(?:执行人)?(?:应该|应|该)?/, '');
  return /^(?:(?:怎么|如何)(?:做|处理|提交|分包)|采取什么行动)(?:[,。?]|$)/.test(action)
    || /^(?:单包|分包)(?:提交)?(?:还是|[、,或])(?:单包|分包)(?:提交)?(?:[,。?]|$)/.test(action);
}

// 草稿可能晚于原文检查到达。只合并明确询问同一边界的通用提示，完整保留草稿里的问题和来源。
export function deliveryQuestions(boundaries: string[], questions: string[]): DeliveryQuestion[] {
  const pending = new Set(boundaries);
  const rows = questions.map(text => {
    for (const boundary of pending) {
      if (!asksDisposition(text, boundary)) continue;
      pending.delete(boundary);
      return { text, boundary };
    }
    return { text };
  });
  return [
    ...Array.from(pending, boundary => ({
      text: `原文只说明了小于和大于两种情况。恰好 ${boundary} 时怎么做？`, boundary,
    })),
    ...rows,
  ];
}

// 仅供草稿展示。保留标题、原句、段落和来源序号，不改文件、用户输入、外部链接或已确认版本。
const draftLocation = /https?:\/\/[^\s<>"'“”‘’（）【】。；，、)]+|(?<![a-z0-9_./-])(?:\.\/|\/workspace\/)?(?:knowledge|知识)\/(?:author-corrections\.md|(upload-)?(\d{2})-(?:[0-9a-f]{16,}\/source\.[a-z0-9]{1,10}|[a-z0-9._-]+\.md))(?![a-z0-9_/-]|\.[a-z0-9])/gi;
export function draftCitation(text: string): string {
  return text.replace(draftLocation, (match, upload, number) => {
    if (/^https?:/i.test(match)) return match;
    if (!number) return '作者裁定';
    return (upload ? '上传文件 ' : '知识库资料 ') + Number(number);
  });
}

// 用脱离页面的文档读取文字节点。只替换草稿中的可读引用，绝不重写 href、样式或脚本。
export function draftPageCitations(html: string): string {
  if (!/(?:knowledge|知识)\//i.test(html)) return html;
  const doc = new DOMParser().parseFromString(html, 'text/html');
  const texts = doc.createTreeWalker(doc.documentElement, NodeFilter.SHOW_TEXT);
  let changed = false;
  for (let node = texts.nextNode(); node; node = texts.nextNode()) {
    if (!node.nodeValue || node.parentElement?.closest('style,script,template,noscript')) continue;
    const next = draftCitation(node.nodeValue);
    if (next === node.nodeValue) continue;
    node.nodeValue = next;
    changed = true;
  }
  if (!changed) return html;
  return (doc.doctype ? '<!doctype html>' : '') + doc.documentElement.outerHTML;
}
