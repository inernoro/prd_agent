import { copyableAskAnswer } from '../web-hosting/ask/askAnswerText';
import type { AskMessage } from '../web-hosting/ask/askTypes';

function key(text: string) {
  return text.normalize('NFKC').toLowerCase().replace(/[\s\p{P}\p{S}]/gu, '');
}

// 只消去礼貌词、语气词和常见同义问法。保留条件、动作、数字，避免误删同一对象的新问题。
function focus(text: string) {
  return key(text)
    .replace(/^(?:请)?(?:根据|依据|结合|按照)(?:刚才的?)?(?:回答|答案|文档|原文|本页|上文|资料|本文)/, '')
    .replace(/请问|请告诉我|能否|能不能|请说明|请解释|一下|这么|那么|到底|具体|的|了|呢|吗/g, '')
    .replace(/为什么|为何|原因是什么|是何原因|出于什么原因/g, '为何')
    .replace(/优先级最?高|高优先级|排在[最前第]+一?|要?优先处理|需要先处理|要先修/g, '优先')
    .replace(/如何|怎么样|怎样/g, '怎么')
    // “满足什么条件后可以”和“需要满足哪些条件才能”问同一个准入条件。
    // 只在条件问句里处理助词，保留“恢复前 / 后”的动作顺序。
    .replace(/(?:需要|必须|要)(?=满足|具备|符合)/g, '')
    .replace(/哪些/g, '什么')
    .replace(/(条件|要求|标准)(?:后|时)?(?:才?可以|才?能|方可)/g, '$1');
}

function subject(text: string) {
  const normalized = focus(text);
  const numbers = text.normalize('NFKC').replace(/\s+%/g, '%').match(/\d+(?:\.\d+)?%?/g)?.join('|');
  const periods = normalized.match(/早上|上午|中午|下午|晚上|周[一二三四五六日天]/g) ?? [];
  const pairs = new Set(Array.from({ length: normalized.length - 1 }, (_, i) => normalized.slice(i, i + 2)));
  // 抽出条件问句的对象和动作，忽略“满足条件”放在动作之前还是之后。
  const condition = /前?(?:满足|具备|符合)?什么(?:条件|要求|标准)/;
  const goal = condition.test(normalized) ? normalized.replace(condition, '').replace(/到\d+$/, '') : '';
  // 相同数字也可能位于动作与对象之间（“恢复 5% 的投放”）。只在相同门槛的问句内比较。
  const inverted = goal.match(/^(\D{2,})\d+(\D{2,})$/);
  const reordered = inverted && inverted[2] + inverted[1];
  const outcome = normalized.split(condition, 2)[1] ?? '';
  return { normalized, numbers, periods, pairs, goal, reordered, outcome };
}

function isRewording(a: ReturnType<typeof subject>, b: ReturnType<typeof subject>) {
  // a 是新问题。已问过具体阈值后不退回同一泛问，反方向补充阈值则是新问题。
  if (a.goal.length >= 4 && a.goal === b.goal && (!a.numbers || a.numbers === b.numbers)) return true;
  if (a.numbers !== b.numbers) return false;
  if (a.normalized === b.normalized) return true;
  if (a.reordered && b.goal.endsWith(a.reordered)) return true;
  // 共用很长的前提时，要比较真正被询问的目标，不能只看全文重叠率。
  if (a.outcome && b.outcome && a.outcome !== b.outcome) return false;
  if (Math.min(a.normalized.length, b.normalized.length) < 4) return false;
  // 同一句补上星期或地点仍可能是重复。两个明确且不同的条件要保留。
  if (a.periods.some(t => b.periods.some(u => t !== u && t.startsWith('周') === u.startsWith('周')))) return false;
  let common = 0;
  for (const pair of a.pairs) if (b.pairs.has(pair)) common++;
  return 2 * common / (a.pairs.size + b.pairs.size) >= .76;
}

type Topic = ReturnType<typeof subject>;

// 两条已展示建议分别给出了同一目标的准入问题、具体数值。把两者再拼成一个准入问题没有增量。
// 只在同组内匹配，不能拿别轮的数字、不同时间或未展示的候选来排除新问题。
function combinesShownTopics(next: Topic, groups: Topic[][]) {
  if (!next.numbers || !next.outcome || next.periods.length) return false;
  const general = next.outcome.replace(/\d+/g, '');
  if (general.length < 4 || general === next.outcome) return false;
  return groups.some(group =>
    group.some(t => !t.numbers && !t.periods.length && t.outcome === general)
    && group.some(t => t.numbers === next.numbers && !t.periods.length && t.normalized.includes(next.outcome)));
}

// 保留句读边界，避免把“报表，格外……”连成“表格”。资料缺口中顺带点名的对象没有得到解释。
function answerTopics(body: string) {
  return body.normalize('NFKC').toLowerCase()
    .replace(/[*_`]/g, '')
    .replace(/(?:文档|原文|资料|文中|页面|本页|材料)(?:中|里)?(?:并|尚|也)?(?:没有|未|无法)(?:明确|直接|具体)?(?:说明|提到|提及|给出|提供|判断|确认)[^。！？!?;\n]*/gu, ' ')
    .replace(/[\s\p{P}\p{S}]+/gu, ' ');
}

// 正在权衡取舍时，回答里顺带出现的凭证不能把话题引向归档或排期。
// 如果本轮已经在处理这些细节，仍允许沿用它们。只比较当前问答，不借用历史主题。
function skipsDecision(question: string, topics: string, current: string) {
  const decision = /优先|顺序|先后|取舍|先处理|先做|怎么选|如何选|哪个更|重新判断|重新评估/;
  if (!decision.test(current) || decision.test(question)) return false;
  const context = current + ' ' + topics;
  // 仅排除新引入的保管、会务细节。“几点停止检票”一类实际影响决策的时间仍可问。
  const custody = /保管|保留多久|保存多久|留存|归档|存档/;
  const logistics = /(?:何时|什么时间|什么时候|什么环境|什么地点|哪里|哪儿|何地).{0,14}(?:进行|举行|举办|组织|开展)/;
  if ((custody.test(question) && !custody.test(context)) || (logistics.test(question) && !logistics.test(context))) return true;
  // 前半句复述原问题时，也要检查后面的条件。比如只谈到“恢复时间”，
  // 不能据此假设已“恢复投放”。逐个看动作，不能跨过标点拼出一个新阶段。
  const phases = question.matchAll(/((?:恢复|重启|结束|完成|提交|启动|发布|上线)\p{Script=Han}{2,10}?)(?:之|以)?[前后]/gu);
  for (const [, phase] of phases) {
    if (!context.includes(phase)) return true;
  }
  return false;
}

// 指向资料时，去掉“根据原文”“刚才回答中的”等引导语和标题常用词。
// 保留原有的字词边界，让“恢复投放”而非“限制条件”决定是否与回答相关。
function questionTopic(text: string) {
  const stripped = text.replace(/(?:根据|依据|结合|按照)?(?:本页|这页|本文|上文|原文|文档|资料|回答|刚才的?(?:回答|答案))(?:中|里)?的?/gu, ' ');
  if (stripped === text) return text;
  return stripped.replace(/总结|概括|展开|解释|最?重要|主要|结论|关键点?|引用|相关|依据|给出|限制条件|限制|例外|尚未|说明|地方/gu, ' ');
}

function refersToAnswer(question: string, topics: string, latestQuestion: string) {
  // “可恢复性”指一种属性，不足以支持“恢复投放”这个动作。仍保留追问该属性的入口。
  const source = topics.replace(/可\p{Script=Han}{2}性/gu, term => question.includes(term) ? term : ' ');
  // “若……，该怎么处理？”的主题在前提里，后半句的泛用动词不能给前提作证。
  // 长前提至少命中两个不同字对，或一个本轮双方都提过的对象。保留独立的型号、数字等。
  const normalized = question.normalize('NFKC').toLowerCase().trim();
  if (skipsDecision(normalized, topics, latestQuestion)) return false;
  const premise = normalized.match(/^(?:如果|若)?([^,]{6,}),\s*(?:应当|应该|应|该|要)?(?:如何|怎么|怎样)/u)?.[1];
  const tokens = questionTopic(premise ?? normalized).match(/[a-z0-9]+|[\p{Script=Han}]{2,}/gu) ?? [];
  const matched = new Set<string>();
  return tokens.some(token => {
    if (/^[a-z0-9]/.test(token)) return token.length > 1 && source.includes(token);
    for (let i = 0; i < token.length - 1; i++) {
      const pair = token.slice(i, i + 2);
      if (!/哪些|什么|怎么|如何|为何|这个|这些|原文|页面|本页|可以|是否|还有|没有|提到|回答|内容|文档|说明|需要|问题|情况|相关|如果|因为|所以/.test(pair)
        && source.includes(pair)) {
        if (!premise || latestQuestion.includes(pair)) return true;
        matched.add(pair);
        if (matched.size >= 2) return true;
      }
    }
    return false;
  });
}

// 只拦截正文（含可见引文）已明确给值的简单问句。保留不同对象、未给值和询问做法的建议。
function alreadyStatesValue(question: string, answer: string) {
  const fact = key(question).replace(/^请问/, '').match(/^(.{2,48}?)(是什么|是多少|在哪里|在哪儿|是哪里)$/);
  if (!fact) return false;
  const name = fact[1];
  const boundary = name.lastIndexOf('的');
  const field = name.slice(boundary + 1);
  if (field.length < 2) return false;
  return answer.split(/[。！？!?；;\n]/u).some(sentence => {
    const line = sentence.normalize('NFKC').toLowerCase().replace(/[\s*_`“”"「」]/gu, '');
    // “甲的地点在东门，口令是白鹭”可以回答甲的口令，不能据此删除乙的口令。
    let at = line.indexOf(name);
    if (at >= 0) at += name.length;
    else if (boundary > 0 && line.startsWith(name.slice(0, boundary + 1))) {
      const next = line.indexOf(',' + field);
      if (next >= 0) at = next + field.length + 1;
    }
    if (at < 0) return false;
    const suffix = line.slice(at);
    const value = /在哪|哪里/.test(fact[2])
      ? suffix.match(/^(?:是|为|:|在|位于)([^,;]+)/)?.[1]
      : suffix.match(/^(?:是|为|:)([^,;]+)/)?.[1];
    return !!value && !/^(?:什么|哪里|多少|哪儿|否|未知|不详|待定|未定|尚未|不确定|未说明|未提及|未公布|没有|未提供|待确认)/.test(value);
  });
}

/** 按顺序还原每轮能展示的建议，过滤已答事实和重复问题，未入选的候选不占名额。 */
function suggestions(messages: AskMessage[], answer?: AskMessage, allowed?: Set<string>) {
  const displayed: string[] = [];
  const seen: Topic[] = [];
  const groups: Topic[][] = [];
  let latestQuestion = '';
  const select = (message: AskMessage) => {
    if (!seen.length || !message.followUps?.length || message.streaming || message.error) return [];
    const body = copyableAskAnswer(message.content).replace(/\[引用:\d+\]/g, '');
    const source = answerTopics(body);
    const result: string[] = [];
    const topics: Topic[] = [];
    for (const q of message.followUps) {
      if (typeof q !== 'string' || q.length > 100 || /[\r\n]/.test(q) || !refersToAnswer(q, source, latestQuestion) || alreadyStatesValue(q, body)) continue;
      const proposal = subject(q);
      if (seen.some(other => isRewording(proposal, other)) || combinesShownTopics(proposal, groups)) continue;
      result.push(q.trim());
      seen.push(proposal);
      topics.push(proposal);
      if (result.length === 3) break;
    }
    if (topics.length > 1) groups.push(topics);
    return result;
  };
  for (const message of messages) {
    if (message.id === answer?.id) break;
    if (message.role === 'user') {
      seen.push(subject(message.content));
      latestQuestion = message.content.normalize('NFKC').toLowerCase();
    } else {
      const items = select(message);
      if (!answer && (!allowed || allowed.has(message.id))) displayed.push(...items);
    }
  }
  return answer ? select(answer) : displayed.slice(-6);
}

export function contextualQuestions(answer: AskMessage, messages: AskMessage[]): string[] {
  if (!answer.followUps?.length || answer.streaming || answer.error) return [];
  return suggestions(messages, answer);
}

/** 只传近期面板实际采用的建议，不把候选或建议拼入用户提问、答案和对话历史。 */
export function shownFollowUps(messages: AskMessage[], allowed?: Set<string>) {
  const shown = suggestions(messages, undefined, allowed);
  return shown.length ? shown : undefined;
}
