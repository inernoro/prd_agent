/**
 * 服务端给的一次涌现，换成画布要用的样子。只换形状，不另存状态。
 * 旧涌现树也走这里：没有的字段按旧数据补出来，依据只有一段文字的照实标明。
 */
import { WORK_REGISTRY } from '@/components/emergence/works';
import { isAssumption } from './lens';
import { locateParagraph, placeOf, refKey } from '@/components/emergence/paragraph';
import type {
  EmergenceDetail, EmergenceDrive, EmergenceMaterial, EmergenceNode, EmergenceNodeStatus, EmergenceNote, EmergenceNoteKind, EmergenceProbe, EmergenceRef, EmergenceRole, EmergenceRun, EmergenceStance, EmergenceTrialRow, EmergenceWork, EmergenceWorkKind, InheritedNote,
} from '@/services/contracts/emergence';

export const ORIGIN = 'origin';
/** 原点是哪一种。顺序就是选的时候的顺序 */
export const DRIVE_REGISTRY: Record<EmergenceDrive, { label: string; hint: string }> = {
  goal: { label: '目标', hint: '要达成的一个结果，做到没有能看出来' },
  idea: { label: '想法', hint: '想好了要用的一个做法' },
  spark: { label: '点子', hint: '还没成形的一个念头或疑问' },
};
/** 直接涌现的方向，像人讨论那样分三边 */
export const STANCE_REGISTRY: Record<EmergenceStance, { label: string; hint: string }> = {
  support: { label: '支撑', hint: '顺着原点往下做，让它最直接地成立' },
  diverge: { label: '发散', hint: '换个角度或反过来想，另找一条路' },
  expand: { label: '扩张', hint: '做成以后还能延伸到哪里、放大到多大' },
};
/** 往下拆的每一条回答上一级的一个问题（《金字塔原理》的「怎么做到」，图尔敏论证的依据与反驳） */
export const ROLE_REGISTRY: Record<EmergenceRole, { label: string; hint: string }> = {
  step: { label: '拆步骤', hint: '要做到上一级，先做哪一步' },
  evidence: { label: '补证据', hint: '凭什么相信上一级成立，去查或去证实什么' },
  counter: { label: '找反例', hint: '什么情况下上一级不成立，怎么提前挡住' },
};
export type Direction = {
  id: string;
  /** 'origin'、另一条方向的编号，或者 'mix'（由几条合起来的） */
  parentId: string;
  /** combo：两个方向接起来的新东西；dream：先不管做不做得到的设想。两种都挂在 parents 上 */
  kind?: 'combo' | 'dream';
  parents?: string[];
  title: string; description: string; task: string; audience: string; unknown: string;
  refs: EmergenceRef[];
  /** 旧方向没有逐段依据，只有一段说明 */
  grounding?: string;
  value: number; difficulty: number;
  status: EmergenceNodeStatus;
  /** 让它长出来的那句话 */
  wish?: string;
  wishKind?: EmergenceNoteKind;
  /** 自己带着的要求和限制，和从上面继承来的 */
  notes: EmergenceNote[];
  inherited: InheritedNote[];
  /** 主方向：有自己的一列、自己的行星和完整的卡 */
  main?: boolean;
  face?: number;
  /** 直接涌现的方向从哪一边入手 */
  stance?: EmergenceStance;
  /** 往下拆的这一条回答上一级哪个问题 */
  role?: EmergenceRole;
  /** 收进了「好想法」袋子 */
  kept?: boolean;
};
export type Tree = { directions: Direction[]; works: EmergenceWork[] };
export type Session = Tree & {
  id: string; title: string; focus: string; fed: number; system: boolean; legacy: boolean; canEdit: boolean;
  materials: EmergenceMaterial[];
  messages: EmergenceDetail['messages'];
  origin?: { id?: string; title: string; refs: EmergenceRef[]; /** 目标取自哪一段 */ goalRef?: EmergenceRef; /** 目标、想法还是点子；早先的没有 */ drive?: EmergenceDrive; /** 加固目标留下的，整棵树都带着 */ notes: EmergenceNote[] };
  probes: EmergenceProbe[];
  probeFailed?: NonNullable<EmergenceDetail['probeFailed']>;
  run?: EmergenceRun;
};

export const STATUS_LABEL: Record<EmergenceNodeStatus, string> = { idea: '想法', planned: '计划中', building: '在做', done: '已完成' };
export const STATUS_ORDER = Object.keys(STATUS_LABEL) as EmergenceNodeStatus[];
export const NOTE_LABEL: Record<EmergenceNoteKind, string> = { must: '要求', limit: '限制', idea: '创意' };
export const WORK_LABEL = Object.fromEntries(Object.entries(WORK_REGISTRY).map(([kind, w]) => [kind, w.label])) as Record<EmergenceWorkKind, string>;
/** 试一次里要带一句话的：有问题的写试出来怎样，要先弄清的写答案。用不上的不算，和服务端一致 */
export const isAnswer = (r: EmergenceTrialRow) => r.held === true && r.id === 'unknown';
export const needsFinding = (r: EmergenceTrialRow) => r.held === false || isAnswer(r);
export const foundOf = (r: EmergenceTrialRow) => needsFinding(r) ? r.finding?.trim() || undefined : undefined;
export const isOpenRow = (r: EmergenceTrialRow) => r.held == null || (needsFinding(r) && !foundOf(r));
/** 试过并写回方向的结果。试的是哪几件记在那一次里，方向后来改了也看得到 */
export const triedOf = (s: Pick<Tree, 'works'>, nodeId: string) => s.works.find((w) => w.nodeId === nodeId && w.kind === 'trial' && w.settledAt)?.rows ?? undefined;

/** 丁香紫（3）留给设想 */
const FACES = [0, 1, 2, 4, 5, 6, 7];

export function toSession(detail: EmergenceDetail): Session {
  const seed = detail.nodes.find((n) => n.nodeType === 'seed');
  const rest = detail.nodes.filter((n) => n !== seed);
  const byId = new Map(rest.map((n) => [n.id, n]));
  const taken = new Set(rest.map((n) => n.face).filter((f): f is number => f != null));
  const nextFace = () => { const face = FACES.find((f) => !taken.has(f)) ?? FACES[taken.size % FACES.length]; taken.add(face); return face; };
  const directions = rest.map((n) => toDirection(n, byId, nextFace, detail.inherited?.[n.id] ?? []));
  return {
    id: detail.tree.id, title: detail.tree.title, focus: detail.tree.focus ?? '', fed: detail.tree.fedCount,
    system: detail.tree.useSystem, legacy: detail.tree.legacy, canEdit: detail.canEdit,
    materials: detail.materials, messages: detail.messages, works: detail.works, run: detail.run ?? undefined,
    probes: detail.probes ?? [], probeFailed: detail.probeFailed ?? undefined,
    directions,
    origin: directions.length ? { id: seed?.id, title: seed?.title ?? detail.tree.title, refs: seed?.refs ?? [], goalRef: seed?.goalRef ?? undefined, drive: seed?.drive ?? undefined, notes: seed?.notes ?? [] } : undefined,
  };
}

function toDirection(n: EmergenceNode, byId: Map<string, EmergenceNode>, nextFace: () => number, inherited: InheritedNote[]): Direction {
  const parents = [...new Set([...n.parentIds, ...(n.parentId ? [n.parentId] : [])])].filter((id) => byId.has(id) && id !== n.id);
  const base = {
    id: n.id, title: n.title, description: n.description, refs: n.refs ?? [],
    task: n.task || n.techPlan || n.description, audience: n.audience ?? '',
    unknown: n.unknown || [...n.bridgeAssumptions, ...n.missingCapabilities].join('；'),
    ...(n.refs?.length ? {} : { grounding: n.groundingContent }),
    value: n.valueScore, difficulty: n.difficultyScore, status: n.status, wish: n.wish || undefined, wishKind: n.wishKind, stance: n.stance ?? undefined, role: n.role ?? undefined, kept: Boolean(n.kept),
    notes: n.notes ?? [], inherited,
  };
  if (n.nodeType === 'fantasy' && parents.length) return { ...base, parentId: 'mix', kind: 'dream', parents };
  if (n.nodeType === 'combination' && parents.length > 1) return { ...base, parentId: 'mix', kind: 'combo', parents };
  /* 父节点不在了的旧数据，挂回原点，不丢 */
  const up = n.parentId && byId.has(n.parentId) ? n.parentId : parents[0];
  if (up && !loops(n.id, byId)) return { ...base, parentId: up, ...(n.main ? { main: true, face: n.face ?? nextFace() } : {}) };
  return { ...base, parentId: ORIGIN, face: n.face ?? nextFace() };
}
function loops(id: string, byId: Map<string, EmergenceNode>) {
  const seen = new Set<string>();
  for (let at = byId.get(id); at?.parentId; at = byId.get(at.parentId)) { if (seen.has(at.id)) return true; seen.add(at.id); }
  return false;
}

// ── 在树上找 ──
export const rootsOf = (s: Pick<Tree, 'directions'>) => s.directions.filter((d) => d.parentId === ORIGIN);
export const kidsOf = (s: Pick<Tree, 'directions'>, id: string) => s.directions.filter((d) => d.parentId === id);
export const parentsOf = (s: Pick<Tree, 'directions'>, d: Direction) =>
  (d.parents ?? []).map((id) => s.directions.find((x) => x.id === id)).filter((x): x is Direction => Boolean(x));
/** 组合、设想只连一条线：在画布上、横向离它最近的那一条上级。都不在画布上就不连 */
export const nearestParent = (s: Pick<Tree, 'directions'>, d: Direction, xOf: (id: string) => number | undefined, x: number) =>
  parentsOf(s, d).map((p) => ({ p, at: xOf(p.id) })).filter((c): c is { p: Direction; at: number } => c.at !== undefined)
    .sort((a, b) => Math.abs(a.at - x) - Math.abs(b.at - x))[0]?.p;
export const isMain = (d: Direction) => Boolean(d.kind || d.main || d.parentId === ORIGIN);
/** 一条方向在第几个主列下面。组合和设想跟着它的第一个来处 */
export function rootIndex(s: Pick<Tree, 'directions'>, id: string, depth = 0): number {
  const roots = rootsOf(s), at = s.directions.find((d) => d.id === id), index = roots.findIndex((r) => r.id === id);
  if (index >= 0 || !at || depth > 40) return Math.max(0, index);
  return rootIndex(s, at.kind ? at.parents![0] : at.parentId, depth + 1);
}
/** 还没接起来的相邻方向。和服务端的判断一致 */
export const openPairs = (s: Pick<Tree, 'directions'>) => {
  const roots = rootsOf(s);
  return roots.slice(1).map((b, i) => [roots[i], b] as const)
    .filter(([a, b]) => !s.directions.some((d) => d.kind === 'combo' && d.parents?.includes(a.id) && d.parents.includes(b.id)));
};

// ── 引用 ──
export { refKey };
export const uniqueRefs = (refs: EmergenceRef[]) => [...new Map(refs.map((r) => [refKey(r), r])).values()];
/** 讨论里引用过的原文，去重，先后就是攒进来的先后。没有权限看的不算攒下 */
export const gathered = (s: Pick<Session, 'messages'>) => uniqueRefs(s.messages.flatMap((m) => m.role === 'assistant' ? m.refs : [])).filter((r) => r.quote);
/** 目标用到的：讨论里攒下的，加上定目标的那一段 */
export const goalRefs = (s: Pick<Session, 'origin'>) => uniqueRefs([...(s.origin?.refs ?? []), ...(s.origin?.goalRef ? [s.origin.goalRef] : [])]);
/** 一段原文现在被哪些方向用了。原文前面插了段落，也认得出来 */
export const usesAt = (s: Pick<Tree, 'directions'>, materialId: string, paragraph: number, hashes: string[]) =>
  s.directions.filter((d) => d.refs.some((r) => r.materialId === materialId && locateParagraph(r, hashes) === paragraph));

/** 材料颜色按圈定的先后给，从选材料一直用到依据的边线 */
const TONES = ['m0', 'm1', 'm2', 'm3', 'm4'];
export const toneVar = (s: Pick<Session, 'materials'>, materialId: string) => {
  const index = s.materials.findIndex((m) => m.id === materialId);
  return index < 0 ? 'var(--text-muted)' : `var(--emw-${TONES[index % TONES.length]})`;
};
export const paragraphCount = (s: Pick<Session, 'materials'>) => s.materials.reduce((n, m) => n + m.paragraphs, 0);
/** 读到了、但目标和方向都没用到的有几段 */
export const unusedCount = (s: Pick<Session, 'materials'>) => s.materials.reduce((n, m) => n + m.readTo - m.used.filter((p) => p <= m.readTo).length, 0);
/** 「用上了几段」说成一句话。没读到的照实说，不算用上也不算没人用 */
export function usageLine(s: Pick<Session, 'materials'>) {
  const total = paragraphCount(s), left = unusedCount(s), read = s.materials.reduce((n, m) => n + m.readTo, 0), unread = total - read;
  const tail = unread ? `，还有 ${unread} 段太长这次没读到` : '';
  if (!total) return '还没有能读的原文。';
  if (left) return `${total} 段。用上了 ${read - left} 段，${left} 段还没人用${tail}。`;
  return unread ? `${total} 段。读到的 ${read} 段都用上了${tail}。` : `${total} 段都用上了。`;
}
export const halfRead = (s: Pick<Session, 'materials'>) => s.materials.filter((m) => m.state === 'ok' && m.readTo < m.paragraphs);

// ── 追问 ──
export const probesOf = (s: Pick<Session, 'probes'>, nodeId?: string) => s.probes.filter((p) => p.nodeId === nodeId);
/** 行星上的缝：没处理的是黑的，处理过的用金色补上。没问出问题的没有缝 */
export const cracksOf = (s: Pick<Session, 'probes'>, nodeId?: string) =>
  probesOf(s, nodeId).map((p) => p.state).filter((x): x is 'open' | 'firm' | 'grown' => x === 'open' || x === 'firm' || x === 'grown');

/** 截断处不留半个英文词和孤零零的标点 */
export const clip = (text: string, size: number) =>
  text.length > size ? `${text.slice(0, size).replace(/[A-Za-z0-9]+$/, '').replace(/[\s，。、：；「『（《]+$/, '')}…` : text;

/** 正在写的这一条：先占好位置。没在长就是空 */
export function growingAt(s: Session): Direction | undefined {
  const run = s.run;
  if (!run || run.kind === 'discuss' || run.kind === 'launch' || run.kind === 'probe' || run.landed >= run.expected) return undefined;
  const draft: Direction = {
    id: `ghost-${run.id}-${run.landed}`, parentId: ORIGIN, title: run.draftTitle ?? '', description: run.draftDescription ?? '',
    task: '', audience: '', unknown: '', refs: [], notes: [], inherited: [], value: 0, difficulty: 0, status: 'idea',
  };
  if (run.kind === 'explore') return s.directions.some((d) => d.id === run.nodeId) ? { ...draft, parentId: run.nodeId! } : undefined;
  if (run.kind === 'combine' && run.nodeIds?.length) return { ...draft, parentId: 'mix', kind: 'combo', parents: run.nodeIds.filter((id) => s.directions.some((d) => d.id === id)) };
  if (run.kind === 'combine') { const pair = openPairs(s)[0]; return pair && { ...draft, parentId: 'mix', kind: 'combo', parents: pair.map((d) => d.id) }; }
  if (run.kind === 'dream') {
    const combos = s.directions.filter((d) => d.kind === 'combo');
    return { ...draft, parentId: 'mix', kind: 'dream', parents: (combos.length ? combos : rootsOf(s)).map((d) => d.id) };
  }
  return draft;
}

/** 整棵树写成一份 Markdown，层级和画布一致 */
export function treeMarkdown(s: Session) {
  const line = (d: Direction, depth: number): string => {
    const pad = '  '.repeat(depth + 1);
    return [
      `${'  '.repeat(depth)}- **${d.title}**（${STATUS_LABEL[d.status]}，价值 ${d.value}，难度 ${d.difficulty}）：${d.description}`,
      ...(d.parents ? [`${pad}- ${d.kind === 'dream' ? '想自' : '接自'}${parentsOf(s, d).map((p) => `「${p.title}」`).join('和')}`] : []),
      ...(d.task && d.task !== d.description ? [`${pad}- 做什么：${d.task}`] : []),
      ...(d.audience ? [`${pad}- 给谁看：${d.audience}`] : []),
      ...(d.refs.length ? [`${pad}- 依据：${d.refs.map((r) => `《${r.materialTitle}》${placeOf(r)}`).join('、')}`] : d.grounding ? [`${pad}- 依据（来自方向说明）：${d.grounding}`] : []),
      ...d.notes.map((n) => `${pad}- ${NOTE_LABEL[n.kind]}：${n.text}`),
      ...(d.unknown ? [`${pad}- ${d.kind ? '要先成立' : '要先弄清'}：${d.unknown}`] : []),
      ...s.works.filter((w) => w.nodeId === d.id && w.state === 'done').map((w) => `${pad}- 已做成${WORK_LABEL[w.kind]}：${w.title}`),
      ...kidsOf(s, d.id).map((k) => line(k, depth + 1)),
    ].join('\n');
  };
  const part = (title: string, list: Direction[]) => list.length ? `\n## ${title}\n\n${list.map((d) => line(d, 0)).join('\n')}\n` : '';
  const nameOf = (id: string) => s.directions.find((d) => d.id === id)?.title ?? '目标';
  const SETTLED = { open: '还没处理', firm: '已加固', grown: '单独做了一条', clear: '没问出问题', dropped: '不算问题' } as const;
  const asked = s.probes.map((p) => `- ${p.lens.deck}「${p.lens.title}」问「${nameOf(p.nodeId)}」：${p.title}。${p.text}${p.fix ? `${/[。！？]$/.test(p.text) ? '' : '。'}怎么加固：${p.fix}` : ''}（${SETTLED[p.state]}）`);
  /* 加固过的关键假设，写成项目约定 .quality-review.json 要的样子，可以直接抄 */
  const held = s.probes.filter((p) => isAssumption(p.lens) && p.state === 'firm');
  const agreed = [...new Set(held.map((p) => p.lens.code!))].sort().map((code) => ({ id: code, if_broken: held.filter((p) => p.lens.code === code).map((p) => p.fix.replace(/[。；]+$/, '')).join('；') }));
  const goalNotes = s.origin?.notes.length ? `\n整棵树都带着：\n\n${s.origin.notes.map((n) => `- ${NOTE_LABEL[n.kind]}：${n.text}`).join('\n')}\n` : '';
  const review = `${asked.length ? `\n## 追问\n\n${asked.join('\n')}\n` : ''}${agreed.length ? `\n## 关键假设\n\n\`\`\`json\n"assumptions": ${JSON.stringify(agreed, null, 2)}\n\`\`\`\n` : ''}`;
  return `# ${s.origin?.title ?? s.title}\n${goalNotes}${part('方向', rootsOf(s))}${part('组合', s.directions.filter((d) => d.kind === 'combo'))}${part('设想', s.directions.filter((d) => d.kind === 'dream'))}${review}`;
}
