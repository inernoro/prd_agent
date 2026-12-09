/**
 * 推演的五类，取《孙子兵法》的五种用兵。归类在服务端（EmergenceLensKinds），这里只管怎么显示：
 * 名字、出处、一句话说它做什么。颜色在 tokens.css 的 --emw-kind-*，动效在 ProbeFx。
 */
import type { EmergenceLens, EmergenceLensKind } from '@/services/contracts/emergence';

export const PROBE_KINDS: Record<EmergenceLensKind, { name: string; title: string; does: string; from: string }> = {
  break: { name: '崩', title: '动根基', does: '把它默认成立的前提拿掉，看会不会塌', from: '「避实而击虚」虚实篇' },
  push: { name: '推', title: '往前推演', does: '按时间一步步往下走，看走到哪一步出事', from: '「以迂为直」军争篇' },
  attack: { name: '攻', title: '找破绽', does: '站到对手那边，专找能打进来的地方', from: '「知彼知己」谋攻篇' },
  guard: { name: '守', title: '加固', does: '一层层看有没有兜住：拦住、发现、变小、恢复', from: '「先为不可胜」形篇' },
  weigh: { name: '算', title: '掂量', does: '拿一把尺子量依据够不够、结论能不能核', from: '「多算胜」计篇' },
};
export const KIND_ORDER = Object.keys(PROBE_KINDS) as EmergenceLensKind[];

/** 播哪一种动效：第一类。早先存下的追问没有类别，按「算」 */
export const kindOf = (lens?: Pick<EmergenceLens, 'kinds'>): EmergenceLensKind => lens?.kinds?.find((k) => k in PROBE_KINDS) ?? 'weigh';
/** 标签上写的：「崩 · 动根基」 */
export const kindLabel = (kind: EmergenceLensKind) => `${PROBE_KINDS[kind].name} · ${PROBE_KINDS[kind].title}`;
