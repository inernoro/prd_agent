import { copyableAskAnswer } from '../web-hosting/ask/askAnswerText';
import type { AskMessage } from '../web-hosting/ask/askTypes';

function key(text: string) {
  return text.normalize('NFKC').toLowerCase().replace(/[\s\p{P}\p{S}]/gu, '');
}

// 只消去礼貌词、语气词和常见同义问法。保留条件、动作、数字，避免误删同一对象的新问题。
function focus(text: string) {
  return key(text)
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

function refersToAnswer(question: string, source: string, topic?: string) {
  const tokens = question.toLowerCase().match(/[a-z0-9]+|[\p{Script=Han}]{2,}/gu) ?? [];
  const matches = new Set<string>();
  for (const token of tokens) {
    if (/^[a-z0-9]/.test(token)) {
      if (token.length > 1 && source.includes(token)) matches.add(token);
      continue;
    }
    for (let i = 0; i < token.length - 1; i++) {
      const pair = token.slice(i, i + 2);
      if (!/哪些|什么|怎么|如何|为何|这个|这些|原文|页面|本页|可以|是否|还有|没有|提到|回答|内容|文档|说明|需要|如果|因为|所以/.test(pair)
        && source.includes(pair)) matches.add(pair);
    }
  }
  if (topic === undefined) return matches.size > 0;
  // 仅月份相同、或只与结论碰巧重合一个词的长示例，都不足以支持推荐。
  const clues = [...matches].filter(word => !/^\d+$/.test(word));
  return clues.length > 0 && clues.filter(word => topic.includes(word)).length * 2 >= clues.length;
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

// 技能结果可能附带很长的示例。按共用的「先给结论」约定取首段，再纳入读者明确指定的细节。
// 去掉 Markdown 标题，避免把报告名、项目名和日期当成这次任务的主题。
function skillTopic(request: AskMessage | undefined, body: string) {
  if (!request?.skill) return;
  const [lead] = body.replace(/^#{1,6}[ \t]+.*$/gm, '').trimStart().split(/\r?\n\s*\r?\n/, 1);
  return `${key(request.content)}\n${key(lead)}`;
}

/** 按顺序还原每轮能展示的建议，过滤已答事实和重复问题，未入选的候选不占名额。 */
function suggestions(messages: AskMessage[], answer?: AskMessage, allowed?: Set<string>) {
  const displayed: string[] = [];
  const seen: Topic[] = [];
  const groups: Topic[][] = [];
  let request: AskMessage | undefined;
  const select = (message: AskMessage) => {
    if (!seen.length || !message.followUps?.length || message.streaming || message.error) return [];
    const body = copyableAskAnswer(message.content).replace(/\[引用:\d+\]/g, '');
    const source = key(body);
    const topic = skillTopic(request, body);
    const result: string[] = [];
    const topics: Topic[] = [];
    for (const q of message.followUps) {
      if (typeof q !== 'string' || q.length > 100 || /[\r\n]/.test(q) || !refersToAnswer(q, source, topic) || alreadyStatesValue(q, body)) continue;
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
      request = message;
      seen.push(subject(message.content));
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
