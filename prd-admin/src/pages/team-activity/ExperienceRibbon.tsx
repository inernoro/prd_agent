/**
 * 体验洞察闭环 ribbon：把「监测 → 预警 → AI 根因 → 转缺陷 → 修复追踪 → 复测回落」六阶段
 * 铺成一行数字，挂在体验全景热力图之上。有进展的阶段字重一点，没有进展的变浅。
 * 全部从已有 mapData(热力图) + insights items 现算，不额外请求后端，也不硬编码业务数字。
 */
import { useMemo } from 'react';
import type { BehaviorInsight, TeamActivityExperienceMapData, TeamActivityInsightsData } from '@/services/contracts/teamActivity';

type StepState = 'done' | 'cur' | '';
type Step = { name: string; sub: string; state: StepState };

function buildSteps(mapData: TeamActivityExperienceMapData | null, insights: TeamActivityInsightsData | null): Step[] {
  const items: BehaviorInsight[] = insights?.items ?? [];
  // 监测：路由信号 + 接口访问量 = 已采集的体验信号总量
  const behaviorCount = insights?.behaviorEventCount ?? 0;
  const totalRequests = mapData?.totalRequests ?? 0;
  const monitorTotal = behaviorCount + totalRequests;
  const monitorSub = !mapData && !insights ? '等待监测数据'
    : !insights ? `接口 ${formatCount(totalRequests)} 条 · 路由待加载`
    : !mapData ? `路由 ${formatCount(behaviorCount)} 条 · 接口待加载`
    : monitorTotal > 0
    ? `已采 ${formatCount(monitorTotal)} 条信号（路由 ${formatCount(behaviorCount)} + 接口 ${formatCount(totalRequests)}）`
    : '等待信号采集';

  // 预警：突增百分比最高的痛点端点
  let burstLabel = '';
  let burstPctMax = -1;
  mapData?.groups.forEach((g) => {
    g.leaves.forEach((l) => {
      if (l.burstPct != null && l.burstPct > burstPctMax) {
        burstPctMax = l.burstPct;
        burstLabel = l.label;
      }
    });
  });
  const hasBurst = burstPctMax >= 0;
  const warnSub = hasBurst ? `${burstLabel} 突增 +${burstPctMax}%` : '暂无突增';

  // 处理状态分布（来自 insights 闭环操作）
  const confirmed = items.filter((i) => i.status === 'confirmed').length;
  const resolved = items.filter((i) => i.status === 'resolved').length;
  // 转缺陷 + 转需求 都算「已流转」（VOC 闭环收口含需求池）
  const defectCount = items.filter((i) => !!i.defectId).length;
  const requirementCount = items.filter((i) => !!i.requirementNo).length;
  const routedCount = items.filter((i) => !!i.defectId || !!i.requirementNo).length;
  const open = items.filter((i) => i.status !== 'resolved' && i.status !== 'ignored').length;

  // 复测回落：对比修复后坏请求基线，得出真回落 / 复发（仅有 reboundPct 的条目计入）
  const reboundItems = items.filter((i) => typeof i.reboundPct === 'number');
  const reboundDown = reboundItems.filter((i) => (i.reboundPct as number) <= -20).length;
  const reboundUp = reboundItems.filter((i) => (i.reboundPct as number) >= 20).length;
  const reboundSub = reboundItems.length > 0
    ? `${reboundDown} 个已回落 / ${reboundUp} 个复发`
    : resolved > 0
      ? `已修复 ${resolved} 处`
      : '—';

  const routedSub = (() => {
    if (routedCount === 0) return '待指派';
    const parts: string[] = [];
    if (defectCount > 0) parts.push(`缺陷 ${defectCount}`);
    if (requirementCount > 0) parts.push(`需求 ${requirementCount}`);
    return `已转 ${parts.join(' · ')}`;
  })();

  return [
    { name: '监测', sub: monitorSub, state: 'done' },
    { name: '预警', sub: !mapData ? '等待监测数据' : warnSub, state: hasBurst ? 'done' : '' },
    // AI 根因：当前焦点（待诊断的痛点数）
    { name: 'AI 根因', sub: !insights ? '等待洞察数据' : open > 0 ? `待诊断 ${open} 处` : '暂无待诊断', state: 'cur' },
    { name: '转缺陷/需求', sub: !insights ? '等待洞察数据' : routedSub, state: routedCount > 0 ? 'done' : '' },
    { name: '修复追踪', sub: confirmed > 0 ? `修复中 ${confirmed} 处` : '—', state: confirmed > 0 ? 'done' : '' },
    { name: '复测回落', sub: reboundSub, state: resolved > 0 ? 'done' : '' },
  ];
}

function formatCount(n: number): string {
  if (n >= 100000) return `${(n / 10000).toFixed(1)} 万`;
  if (n >= 10000) return `${(n / 10000).toFixed(1)} 万`;
  return n.toLocaleString();
}

export function ExperienceRibbon({
  mapData,
  insights,
}: {
  mapData: TeamActivityExperienceMapData | null;
  insights: TeamActivityInsightsData | null;
}) {
  const steps = useMemo(() => buildSteps(mapData, insights), [mapData, insights]);

  return (
    <ol className="no-scrollbar m-0 mb-3 flex list-none gap-5 overflow-x-auto p-0 px-1">
      {steps.map((s) => (
        <li key={s.name} className="min-w-[110px] flex-1" title={s.sub}>
          <span className={`block truncate text-[14px] ${s.state ? 'font-semibold text-token-primary' : 'text-token-muted'}`}>{s.sub}</span>
          <span className="block text-[12px] text-token-muted">{s.name}</span>
        </li>
      ))}
    </ol>
  );
}
