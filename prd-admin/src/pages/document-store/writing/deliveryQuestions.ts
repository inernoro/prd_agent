type DeliveryQuestion = { text: string; boundary?: string };

const compact = (s: string) => s.normalize('NFKC').replace(/\s/g, '');

// 只认同一段无附加条件的两侧规则。标题、大小两侧的数值和单位都要对应，不能跨资料猜测。
function afterQuantityRule(text: string, label: string): string | undefined {
  const rule = /^《[^》]+》“(?:提交数量|数量边界)”(?:只|仅)(?:规定|说明)(归档条目)?(?:少于|小于)(\d+(?:\.\d+)?\p{L}+)可单包提交[、,]\1(?:超过|大于)\2需分包。/u.exec(text);
  if (!rule || (rule[2] !== label && rule[2] !== label + '时')) return;
  const question = text.slice(rule[0].length);
  const subject = rule[1];
  if (!subject) return question.replace(/^归档包/, '');
  // 引文重复指定了统计对象时，只有问句也指向同一对象才合并。
  return question.startsWith(subject) ? question.slice(subject.length) : undefined;
}

function asksDisposition(question: string, boundary: string): boolean {
  // 原问句可紧接来源引文。不能把引文内的问句、条件限定或其他角色的问题当作通用处置。
  const text = compact(question);
  const cited = text.replace(/“[^”]*”|「[^」]*」|『[^』]*』|"[^"]*"/g, '“”');
  // 只剥离独立的引文格式，不能把引文前的“审核人处理退件时”等限制一起删除。
  const citation = /^(?:(?:数量边界|提交数量)待裁定:)?(?:(?:《[^》]+》|[\w.-]+\.[a-z0-9]+|[\p{L}\d_-]+(?:说明|手册|规则|指南))(?:\((?:上传文件|知识库资料)\d+\))?(?:“”)?(?:段写|规定|写道)|原文(?:写|:|为))“”/iu;
  const label = compact(boundary);
  const direct = afterQuantityRule(text, label);
  // 只在匹配副本中略过无附加条件的影响说明。问号后还有适用范围时保留独立提醒。
  const sentence = direct?.replace(/([?。])(?:这|该决定)会改变执行人的(?:准备|提交)(?:动作|方式)。?$/, '$1')
    ?? cited.replace(citation, '');
  if (direct && /[?。]./.test(sentence)) return false;
  // 只跳过无条件的数量主语。保留角色、资料范围和加急等限定，不能仅凭数字相同合并。
  const quantity = sentence.replace(/^(?:当|若|如果|在)/, '')
    .replace(/^(?:提交|归档)?(?:数量|总条数|条数|总量|总数)/, '');
  const equality = /^(?:(?:恰好|刚好|正好)(?:等于|为|是)?|等于|为|是)/.exec(quantity);
  if (!equality) return false;
  const subject = quantity.slice(equality[0].length);
  if (!subject.startsWith(label)) return false;
  const action = subject.slice(label.length).replace(/^时?,?(?:执行人)?(?:应该|应|该|是)?/, '');
  return /^(?:(?:怎么|如何)(?:做|处理|提交|分包)|采取什么行动)(?:[。?]|$)/.test(action)
    || (direct !== undefined && /^可单包提交还是需分包(?:提交)?[。?]?$/.test(action))
    || /^按?(?:单包|分包)(?:提交)?(?:还是|[、,或])(?:单包|分包)(?:提交)?(?:,还是采用其他处理|,并应查哪处或找谁核实)?(?:[。?]|$)/.test(action);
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
