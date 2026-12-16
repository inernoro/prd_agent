import { copyableAskAnswer } from '../web-hosting/ask/askAnswerText';
import type { AskMessage } from '../web-hosting/ask/askTypes';

function key(text: string) {
  return text.toLowerCase().replace(/[\s\p{P}\p{S}]/gu, '');
}

// 只消去礼貌词、语气词和常见同义问法。保留条件、动作、数字，避免误删同一对象的新问题。
function focus(text: string) {
  return key(text)
    .replace(/请问|请告诉我|能否|能不能|请说明|请解释|一下|这么|那么|到底|具体|的|了|呢|吗/g, '')
    .replace(/为什么|为何|原因是什么|是何原因|出于什么原因/g, '为何')
    .replace(/优先级最?高|高优先级|排在[最前第]+一?|要?优先处理|需要先处理|要先修/g, '优先')
    .replace(/如何|怎么样|怎样/g, '怎么');
}

function isRewording(candidate: string, previous: string) {
  const a = focus(candidate), b = focus(previous);
  if (a === b) return true;
  if (Math.min(a.length, b.length) < 4) return false;
  // 双字片段的 Dice 相似度也能识别调换语序的复述。
  const pairs = (s: string) => new Set(Array.from({ length: s.length - 1 }, (_, i) => s.slice(i, i + 2)));
  const left = pairs(a), right = pairs(b);
  let common = 0;
  for (const pair of left) if (right.has(pair)) common++;
  return 2 * common / (left.size + right.size) >= .76;
}

function refersToAnswer(question: string, source: string) {
  const tokens = question.toLowerCase().match(/[a-z0-9]+|[\p{Script=Han}]{2,}/gu) ?? [];
  return tokens.some(token => {
    if (/^[a-z0-9]/.test(token)) return token.length > 1 && source.includes(token);
    for (let i = 0; i < token.length - 1; i++) {
      const pair = token.slice(i, i + 2);
      if (!/哪些|什么|怎么|如何|为何|这个|这些|原文|页面|本页|可以|是否|还有|没有|提到|回答|内容|文档|说明|需要|如果|因为|所以/.test(pair)
        && source.includes(pair)) return true;
    }
    return false;
  });
}

/** 只采纳本轮生成的追问。来源脚注、开场题库和固定模板都不能为推荐凑数。 */
export function contextualQuestions(answer: AskMessage, messages: AskMessage[]): string[] {
  if (!answer.followUps?.length) return [];
  const asked = messages.filter(m => m.role === 'user').map(m => m.content);
  const source = key(copyableAskAnswer(answer.content).replace(/\[引用:\d+\]/g, ''));
  if (!source || !asked.length) return [];
  const result: string[] = [];
  for (const q of answer.followUps) {
    if (typeof q !== 'string' || q.length > 100 || /[\r\n]/.test(q)) continue;
    if (!refersToAnswer(q, source) || asked.some(other => isRewording(q, other))) continue;
    result.push(q.trim());
    asked.push(q);
    if (result.length === 3) break;
  }
  return result;
}
