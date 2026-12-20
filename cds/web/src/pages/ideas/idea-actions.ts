import {
  defaultIdeaBudget, ideaDirectiveHints, ideaDirectiveTypes,
  type Idea, type IdeaBudget, type IdeaCheckItem, type IdeaDirectiveType, type IdeaGate, type IdeaSummary,
} from '../../../../src/shared/idea-flow';
import type { IdeaAction } from './IdeaActionDialog';

/** 治理动作要写一句话或填数字，走通用表单弹窗；页面上的主流程动作（选方向、收口、过门）在卡片里直接点。 */

const budgetLabels: Record<keyof IdeaBudget, string> = {
  startSessions: '开始期会话数', startDays: '开始期天数', stallRounds: '判定停滞的轮数', iterateRounds: '迭代期轮数',
};

/** 纠偏菜单的推荐项：系统按此刻卡在哪里算出最可能要发的那一条，放第一位。 */
export function recommendedDirective(summary: IdeaSummary): { type: IdeaDirectiveType; hint: string; text: string } {
  const sponsor = summary.sponsor?.label || '发起人';
  if (summary.closingRequired) return { type: '收口', hint: '替发起人定一个收法，Codex 下次开工先做', text: '只做最要紧的一件，其余写进以后再做，再申请过门' };
  if (summary.openGate && !summary.openGate.confirmation) return { type: '提醒', hint: `提醒${sponsor}确认过门`, text: `CDS 已复查通过，请${sponsor}登录 CDS 确认` };
  if (summary.phase === 'start' && summary.drafts >= 2 && !summary.direction) return { type: '提醒', hint: `提醒${sponsor}选方向`, text: `方向稿已经在画板上了，请${sponsor}选一个` };
  return { type: '提醒', hint: '发一句话，Codex 下次开工先转达', text: '' };
}

export function directiveAction(ideaId: string, preset?: { type: IdeaDirectiveType; text: string }): IdeaAction {
  const types = preset ? [preset.type] : ideaDirectiveTypes;
  return {
    key: `directive-${preset?.type ?? 'any'}`, title: preset ? `发「${preset.type}」` : '发纠偏指令', submitLabel: '发出',
    description: 'Codex 下次开工先执行，执行完回报。有待执行的指令时不能申请过门。',
    fields: [
      { name: 'type', label: '指令', kind: 'select', options: types.map(type => ({ value: type, label: type, hint: ideaDirectiveHints[type] })) },
      { name: 'text', label: '要对发起人和 Codex 说的话', kind: 'textarea', required: true, initial: preset?.text ?? '' },
    ],
    build: values => ({ type: 'directive.issue', ideaId, directiveType: values.type as IdeaDirectiveType, text: values.text.trim() }),
  };
}

export function budgetAction(idea: Idea): IdeaAction {
  const keys = Object.keys(budgetLabels) as Array<keyof IdeaBudget>;
  return {
    key: 'budget', title: '调整预算', submitLabel: '保存',
    description: `默认：开始期 ${defaultIdeaBudget.startSessions} 次会话或 ${defaultIdeaBudget.startDays} 天；迭代期 ${defaultIdeaBudget.iterateRounds} 轮，连续 ${defaultIdeaBudget.stallRounds} 轮不涨分算停滞。`,
    fields: keys.map(key => ({ name: key, label: budgetLabels[key], kind: 'number' as const, initial: String(idea.budget[key]), required: true, maxLength: 3 })),
    build: values => {
      const patch: Partial<IdeaBudget> = {};
      for (const key of keys) {
        const next = Number(String(values[key]).replace(/[^\d]/g, ''));
        if (!Number.isInteger(next) || next < 1 || next > 100) throw new Error(`${budgetLabels[key]}需要 1 到 100 的整数`);
        if (next !== idea.budget[key]) patch[key] = next;
      }
      if (!Object.keys(patch).length) throw new Error('没有改动');
      return { type: 'idea.budget', ideaId: idea.id, budget: patch };
    },
  };
}

export function waiveAction(ideaId: string, gate: IdeaGate, item: IdeaCheckItem): IdeaAction {
  return {
    key: `waive-${item.id}`, title: `豁免：${item.title}`, submitLabel: '豁免这一项',
    description: '只豁免这道门的这一项，记在记录里。上线门不能豁免。',
    fields: [{ name: 'reason', label: '豁免理由', kind: 'textarea', required: true }],
    build: values => ({ type: 'gate.waive', ideaId, gate, item: item.id, reason: values.reason.trim() }),
  };
}

export function withdrawAction(ideaId: string, directiveId: string, text: string): IdeaAction {
  return {
    key: `withdraw-${directiveId}`, title: '撤回这条指令', submitLabel: '撤回', danger: true, description: text, fields: [],
    build: () => ({ type: 'directive.withdraw', ideaId, directiveId }),
  };
}
