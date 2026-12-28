import { questionText, type AskMessage } from './askTypes';

/** 与服务端 AskHistoryBudget 一致；显示文本保留，发请求前限制历史体积。 */
export function buildAskHistory(messages: AskMessage[]) {
  const kept: { role: AskMessage['role']; content: string }[] = [];
  let used = 0;
  for (let i = messages.length - 1; i > 0 && kept.length < 8; i--) {
    const reply = messages[i], question = messages[i - 1];
    if (reply.role !== 'assistant' || question.role !== 'user' || reply.error || reply.stopped || reply.streaming) continue;
    const q = questionText(question.content, question.skill).slice(0, 2000);
    const a = assistantHistoryText(reply.content).trim().slice(0, 2000);
    if (!a || !q) continue;
    if (used + q.length + a.length > 6000) break;
    kept.unshift({ role: 'user', content: q }, { role: 'assistant', content: a });
    used += q.length + a.length;
  }
  return kept;
}

/** 仅移除服务端生成的数字脚注附录与编号；不能把上一轮编号解释成当前原文来源。 */
function assistantHistoryText(content: string) {
  return content.split(/\r?\n\r?\n\[\^1\]: /, 1)[0]
    .replace(/(?<!\\)\[\^[1-9]\d*\]/g, '')
    .replace(/\[引用:\d+\]/g, '');
}
