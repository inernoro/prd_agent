/**
 * 将 CDS 设计稿（如 DSN-0E5D8912）中的真实目标、里程碑和讨论决策整理为工程规划记录。
 *
 * 所有产出条目一律显式标记 captureOrigin: 'curated' 与 provenance.level: 'backfilled'，
 * 让界面清楚区分「历史整理」与「开发中自然沉淀」，避免首屏被历史记录淹没。
 */
import type { DesignEntry } from '../shared/design-workspace.js';
import type {
  DecisionCategory,
  DecisionDraft,
  PlanningMilestoneDraft,
  PlanningSource,
} from '../shared/engineering-planning.js';
import { cleanPlainHeadline } from './engineering-planning-plain-language.js';

export interface CuratedDecisionInput {
  source: PlanningSource;
  draft: DecisionDraft;
}

export interface CuratedMilestoneInput {
  source: PlanningSource;
  draft: PlanningMilestoneDraft;
}

export interface CuratedDesignPlanningBundle {
  designId: string;
  designTitle: string;
  latestVersion: number;
  milestones: CuratedMilestoneInput[];
  decisions: CuratedDecisionInput[];
}

function inferCategory(text: string): DecisionCategory {
  if (/视觉|画布|留白|字体|配色|横线|纸张|布局|卡片|手机|窄屏|宽屏|对比度|动效|暗色|浅色|侧栏|缩略图/.test(text)) {
    return 'visual';
  }
  if (/容器|缓存|接口|门禁|程序判|协议|存储|部署|哈希|同步|架构|权限|鉴权|隔离|脚本|性能|超时/.test(text)) {
    return 'tech';
  }
  return 'product';
}

function conciseSentence(raw: string | undefined, max = 140): string {
  const cleaned = String(raw || '')
    .replace(/```[\s\S]*?```/g, ' ')
    .replace(/`([^`]+)`/g, '$1')
    .replace(/\[([^\]]+)\]\([^)]+\)/g, '$1')
    .replace(/^[#>*-\s]+/gm, '')
    .replace(/\s+/g, ' ')
    .trim();
  if (!cleaned) return '';
  if (cleaned.length <= max) return cleaned;
  const cut = cleaned.slice(0, max);
  const boundary = cut.search(/[。！？；][^。！？；]*$/u);
  return (boundary >= 36 ? cut.slice(0, boundary + 1) : cut.trimEnd() + '…');
}

function dayFromIso(iso: string | undefined): string | undefined {
  if (!iso) return undefined;
  const ts = Date.parse(iso);
  if (!Number.isFinite(ts)) return undefined;
  return new Date(ts).toISOString().slice(0, 10);
}

/**
 * 从真实 DesignEntry 提取高价值、去噪后的历史里程碑与关键决策。
 * 只提炼明确的目标与已形成讨论/结论的关键线程，不把全部 200+ 琐碎发言机械灌入。
 */
export function extractCuratedPlanningFromDesign(
  entry: DesignEntry,
  projectId: string,
  publicOrigin = '',
): CuratedDesignPlanningBundle {
  const latest = entry.versions.at(-1);
  const latestVersion = latest?.version ?? 1;
  const designTitle = latest?.title || entry.id;
  const baseUrl = publicOrigin ? publicOrigin.replace(/\/+$/, '') : '';
  const designLogUrl = baseUrl
    ? `${baseUrl}/design?project=${encodeURIComponent(projectId)}&design=${encodeURIComponent(entry.id)}&tab=log&version=${latestVersion}`
    : `https://cds.local/design?project=${encodeURIComponent(projectId)}&design=${encodeURIComponent(entry.id)}&tab=log&version=${latestVersion}`;

  const milestones: CuratedMilestoneInput[] = [];
  const decisions: CuratedDecisionInput[] = [];
  const seenTitles = new Set<string>();

  // 1. 为该设计稿建立一个汇总里程碑（记录从 V1 到最新版的演进锚点，避免把每个小目标拆成 20 个碎片里程碑）
  const latestDate = dayFromIso(latest?.createdAt) ?? dayFromIso(entry.versions[0]?.createdAt);
  const goalCount = latest?.goals?.length ?? 0;
  const latestMilestoneRef = `design:${entry.id}:v${latestVersion}`;
  milestones.push({
    source: { type: 'import', ref: latestMilestoneRef, url: designLogUrl },
    draft: {
      title: `${designTitle} · V${latestVersion} 演进档案`,
      goalSummary: goalCount > 0
        ? `从 ${entry.id}（共 ${entry.versions.length} 版、${goalCount} 项产品目标）整理归集的历史阶段里程碑。`
        : `从 ${entry.id}（共 ${entry.versions.length} 版）整理归集的历史阶段里程碑。`,
      targetDate: latestDate,
      status: entry.frozen ? 'reached' : 'active',
      reachedAt: entry.frozen ? latestDate : undefined,
      branchIds: [],
      owners: [{ name: latest?.publisher?.label || '设计协作组', role: '历史整理来源' }],
      captureOrigin: 'curated',
    },
  });

  // 2. 从最新版的明确目标（goals）提炼代表性产品/视觉/技术决策（保留原目标与达成标准）
  for (const goal of (latest?.goals ?? []).slice(0, 12)) {
    const clean = cleanPlainHeadline(goal.goal);
    const title = conciseSentence(clean.headline, 110);
    if (!title || seenTitles.has(title)) continue;
    seenTitles.add(title);
    const doneWhen = conciseSentence(goal.doneWhen, 260);
    const category = inferCategory(`${title} ${doneWhen}`);
    decisions.push({
      source: {
        type: 'import',
        ref: `design:${entry.id}:v${latestVersion}:goal:${goal.id}`,
        url: designLogUrl,
      },
      draft: {
        title,
        summary: doneWhen || `确立「${title}」为 ${designTitle} 的核心约束。`,
        rationale: doneWhen ? `达成判据：${doneWhen}` : `源自 ${entry.id} 目标 ${goal.id} 的长期约定。`,
        category,
        track: 'main',
        branch: 'main',
        branchTitle: `${designTitle} · 历史演进`,
        owner: latest?.publisher?.label || '团队共议',
        agent: '设计延续整理',
        humanQuote: `“${title}”`,
        tradeoff: '需随后续版本演进持续对照验收，避免回归。',
        rejectedOption: '放弃临时口头约定与零散文档分散记录。',
        revisitWhen: `${designTitle} 核心交互或目标范围发生重大调整时重议。`,
        engScope: `${entry.id} V${latestVersion} · 目标 ${goal.id}${goal.items?.length ? ` · 验收项 ${goal.items.slice(0, 4).join('、')}` : ''}`,
        captureOrigin: 'curated',
        provenance: {
          level: 'backfilled',
          url: designLogUrl,
          occurredOn: latestDate,
          decidedBy: latest?.publisher?.label || '项目成员',
          basis: `从设计稿 ${entry.id}（V${latestVersion} 目标 ${goal.id}）整理归集，并非手工作废或补造。`,
        },
        aliases: [entry.id, goal.id],
      },
    });
  }

  // 3. 从已有结论或有实质变更记录的反馈线程提炼历史取舍（限制上限防止淹没）
  const meaningfulThreads = (entry.feedback ?? [])
    .filter(thread => thread.status === 'closed' || thread.status === 'responded' || (thread.replies?.length ?? 0) > 0)
    .slice(0, 10);

  for (const thread of meaningfulThreads) {
    const clean = cleanPlainHeadline(thread.title || thread.body || '');
    const title = conciseSentence(clean.headline, 110);
    if (!title || seenTitles.has(title)) continue;
    seenTitles.add(title);
    const bodySummary = conciseSentence(thread.body, 220);
    const lastReply = thread.replies?.at(-1);
    const replySummary = conciseSentence(lastReply?.body, 220);
    const occurredOn = dayFromIso(lastReply?.at || thread.createdAt) ?? latestDate;
    const category = inferCategory(`${title} ${bodySummary} ${replySummary}`);

    decisions.push({
      source: {
        type: 'import',
        ref: `design:${entry.id}:thread:${thread.id}`,
        url: designLogUrl,
      },
      draft: {
        title,
        summary: replySummary || bodySummary || `记录自 ${entry.id} V${thread.version} 讨论线程。`,
        rationale: bodySummary || `针对 V${thread.version} 反馈形成明确处理结论。`,
        category,
        track: 'main',
        branch: 'main',
        branchTitle: `${designTitle} · V${thread.version}`,
        owner: thread.author?.label || '项目成员',
        agent: lastReply?.author?.kind === 'agent' ? lastReply.author.label : '设计协作整理',
        humanQuote: bodySummary ? `“${conciseSentence(bodySummary, 88)}”` : undefined,
        tradeoff: replySummary ? conciseSentence(replySummary, 90) : '以实际版本验证记录为准。',
        revisitWhen: '原讨论涉及的交互约束或页面结构发生变化时复核。',
        engScope: `${entry.id} V${thread.version} · 线程 ${thread.id}${clean.metaTags.length ? ` · ${clean.metaTags.join(' ')}` : ''}`,
        captureOrigin: 'curated',
        provenance: {
          level: 'backfilled',
          url: designLogUrl,
          occurredOn,
          decidedBy: thread.author?.label || '项目成员',
          basis: `从设计稿 ${entry.id} V${thread.version} 记录页整理归集。`,
        },
        aliases: [entry.id, `V${thread.version}`],
      },
    });
  }

  return {
    designId: entry.id,
    designTitle,
    latestVersion,
    milestones,
    decisions,
  };
}
