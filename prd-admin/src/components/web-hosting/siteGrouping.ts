import type { HostedSite, HostedSiteTraffic, WebPageGroup } from '@/services/real/webPages';
import { siteSourceLabel } from './siteFormRegistry';

/**
 * 主控台列表的「组织方式」。设计稿屏 1·A 的工具条给了四档：
 * 按时间 / 按文件夹 / 按分组 / 按来源。
 *
 * 其中「按文件夹」（个人空间的 folder 字段）与「按分组」（团队空间的专题/分类实体）
 * 在同一空间里只有一档成立，所以 UI 按空间只露成立的那一档 —— 不摆没得选的按钮
 * （`.claude/rules/chief-designer-usability.md` 第二原则）。
 */
export type GroupMode = 'time' | 'folder' | 'group' | 'source';

export interface SiteGroup {
  key: string;
  label: string;
  items: HostedSite[];
}

/**
 * 时间分节由近到远逐级放粗：近 7 天、近 30 天，再往前按月。
 * 一天一节时，大多数节里只有一张卡，一行摆得下三四张的屏就空着大半；
 * 今天新建的已经排在最前面并带「新」标记，不需要再单占一节。
 */
export function toDateBucketLabel(iso: string, now = new Date()): string {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return '未知时间';
  const startOfDay = (x: Date) => new Date(x.getFullYear(), x.getMonth(), x.getDate()).getTime();
  const dayDiff = Math.round((startOfDay(now) - startOfDay(d)) / 86400000);
  if (dayDiff >= 0 && dayDiff < 7) return '近 7 天';
  if (dayDiff >= 7 && dayDiff < 30) return '近 30 天';
  if (d.getFullYear() === now.getFullYear()) return `${d.getMonth() + 1} 月`;
  return `${d.getFullYear()} 年 ${d.getMonth() + 1} 月`;
}

/** 按界面上显示的访问次数从多到少排；没有统计的排最后，次数相同保持原来的顺序 */
export function orderByVisits(items: HostedSite[], traffic: Record<string, HostedSiteTraffic>): HostedSite[] {
  const visits = (site: HostedSite) => traffic[site.id]?.all.visits ?? -1;
  return [...items].sort((a, b) => visits(b) - visits(a));
}

/** 按分组方式把（已排序的）站点列表切成分节。
 * 关键：保持传入数组的顺序（= 排序结果），只按 first-seen 顺序建组，
 * 因此「分组」与「排序」互不干扰 —— 排序决定顺序，分组只插标题。 */
export function buildSiteGroups(
  items: HostedSite[],
  mode: GroupMode,
  teamGroups?: WebPageGroup[],
  now = new Date(),
): SiteGroup[] {
  const groupById = new Map((teamGroups ?? []).map((g) => [g.id, g]));
  const map = new Map<string, SiteGroup>();
  for (const site of items) {
    let key: string;
    let label: string;
    if (mode === 'group') {
      const g = site.groupId ? groupById.get(site.groupId) : undefined;
      key = g ? `g:${g.id}` : 'g:__none__';
      label = g ? `${g.kind === 'topic' ? '专题' : '分类'} · ${g.name}` : '未分组';
    } else if (mode === 'folder') {
      key = site.folder ? `f:${site.folder}` : 'f:__none__';
      label = site.folder || '未分类';
    } else if (mode === 'source') {
      // 来源标签走注册表，不在这里再抄一份中文名
      key = `s:${site.sourceType || 'upload'}`;
      label = siteSourceLabel(site.sourceType || 'upload');
    } else {
      label = toDateBucketLabel(site.createdAt, now);
      key = `t:${label}`;
    }
    let g = map.get(key);
    if (!g) {
      g = { key, label, items: [] };
      map.set(key, g);
    }
    g.items.push(site);
  }
  return [...map.values()];
}

/** 当前空间里成立的档位。不成立的不摆：一个点不动的选项只会让人停下来猜原因。 */
export function availableGroupModes(spaceKind: 'personal' | 'team'): GroupMode[] {
  return spaceKind === 'team'
    ? ['time', 'group', 'source']
    : ['time', 'folder', 'source'];
}

export const GROUP_MODE_LABELS: Record<GroupMode, string> = {
  time: '时间',
  folder: '文件夹',
  group: '分组',
  source: '来源',
};

/** 空间切换后旧档位可能不成立（个人的「按文件夹」到团队就没有了），落回按时间 */
export function normalizeGroupMode(mode: GroupMode, spaceKind: 'personal' | 'team'): GroupMode {
  return availableGroupModes(spaceKind).includes(mode) ? mode : 'time';
}
