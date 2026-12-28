import { formatLatency, formatRelative, proberLiveness, type UptimeSummary, type UptimeTargetSummary } from './monitorCenter';
import { explainTarget, homeState, targetStory, type HomeState } from './statusHome';
import { assessFreshness } from './ownerBoard';

export type WorkspaceState = 'ok' | 'bad' | 'warn' | 'none';
export interface WorkspaceService {
  id: string;
  name: string;
  categoryId: string;
  state: WorkspaceState;
  custom: boolean;
  fresh: boolean;
  target: UptimeTargetSummary;
  latency: string;
  rate: string;
  ago: string;
  reason: string;
  /** A real observer/subject location; absence is explicitly unlabelled. */
  region: string;
}
export interface WorkspaceCategory {
  id: string;
  name: string;
  custom: boolean;
  services: WorkspaceService[];
  counts: Record<WorkspaceState, number>;
}
export interface WorkspaceModel {
  categories: WorkspaceCategory[];
  services: WorkspaceService[];
  counts: Record<WorkspaceState, number>;
}
const STATES: Record<HomeState, WorkspaceState> = { up: 'ok', down: 'bad', overdue: 'warn', unknown: 'none', paused: 'none' };
const counts = (): Record<WorkspaceState, number> => ({ ok: 0, bad: 0, warn: 0, none: 0 });

/** The minimap has its own bounded height; measured canvas pixels are only proportions. */
export function workspaceMinimapRows(template: string): string {
  const tracks = template.trim().split(/\s+/).filter(Boolean);
  const weights = tracks.map(track => Number.parseFloat(track)).filter(weight => Number.isFinite(weight) && weight > 0);
  const fallback = weights.length ? weights.reduce((sum, weight) => sum + weight, 0) / weights.length : 1;
  return tracks.map(track => {
    const weight = Number.parseFloat(track);
    return `${Number.isFinite(weight) && weight > 0 ? weight : fallback}fr`;
  }).join(' ');
}

/** Preserve API order and identity across polling: a status change never moves a tile. */
export function buildWorkspaceModel(targets: readonly UptimeTargetSummary[], now: number, summary?: UptimeSummary): WorkspaceModel {
  const result: WorkspaceModel = { categories: [], services: [], counts: counts() };
  const categories = new Map<string, WorkspaceCategory>();
  const stopped = summary && (!summary.enabled || proberLiveness(summary)?.stalled);
  for (const target of targets) {
    const categoryId = target.projectId || 'unassigned';
    let category = categories.get(categoryId);
    if (!category) {
      category = { id: categoryId, name: target.projectName || target.projectId || '我的服务', custom: true, services: [], counts: counts() };
      categories.set(categoryId, category);
      result.categories.push(category);
    } else if (target.projectName) category.name = target.projectName;
    const custom = target.source === 'custom' && target.addedBy?.origin !== 'discovered' && !target.id.startsWith('monitor@self-');
    if (!custom) category.custom = false;
    const confirmedState = homeState(target, now);
    const freshness = assessFreshness(target, now);
    // A failed observation can precede the backend's consecutive-failure threshold.
    // Keep the confirmed alarm unchanged, but never present that current failure as healthy.
    const pendingFailure = (confirmedState === 'up' || confirmedState === 'unknown')
      && target.lastSample?.up === false && !target.lastSample.noData
      && (freshness === 'fresh' || freshness === 'late');
    let state = pendingFailure ? 'warn' as const : STATES[confirmedState];
    if (state === 'ok' && stopped) state = 'warn';
    const story = target.healthCheck?.guidance ? targetStory(target, now) : undefined;
    const reason = story?.evidence ? story.evidence : state === 'bad' ? target.lastSample?.err || explainTarget(target).impact
      : state === 'warn' ? pendingFailure ? '最近一次检查未通过，等待连续失败确认' : '检查未持续更新，当前状态待确认'
      : state === 'none' ? target.pausedReason || (target.lastSample?.noData ? '本轮没有可用观测数据' : target.lastSample ? '检查暂停或已排除' : '等待首次观测') : '最近检查通过';
    const service: WorkspaceService = {
      id: target.id, name: story?.title ?? target.name, categoryId, state, custom,
      fresh: state === 'none' && !target.lastSample && target.status !== 'paused' && target.enabled !== false && !target.excluded,
      target,
      latency: formatLatency(target.lastSample && !target.lastSample.noData ? target.lastSample.ms : null),
      rate: target.availability24h === null ? '—' : `${(target.availability24h * 100).toFixed(2)}%`,
      ago: target.lastSample ? formatRelative(target.lastSample.t, now) : '尚无观测', reason,
      region: target.alarmIdentity?.subject.location?.trim() || target.alarmIdentity?.observer.location?.trim() || '未标注区域',
    };
    category.services.push(service);
    category.counts[state]++;
    result.services.push(service);
    result.counts[state]++;
  }
  for (const category of result.categories) {
    disambiguateDuplicateServiceNames(category.services);
  }
  return result;
}

const GENERIC_URL_SEGMENTS = new Set(['api', 'v1', 'v2', 'health', 'healthz', 'ready', 'readyz', 'live', 'livez', 'status', 'metrics', 'self', 'check', 'self-check']);

function parseProbeUrlParts(rawUrl?: string): { host: string; port: string; segments: string[]; query: string } | null {
  if (!rawUrl?.trim()) return null;
  try {
    const parsed = new URL(rawUrl.trim());
    const segments = parsed.pathname.split('/').map(seg => seg.trim()).filter(Boolean);
    const query = [...parsed.searchParams.entries()]
      .filter(([, v]) => v.trim().length > 0)
      .map(([k, v]) => `${k}=${v.trim()}`)
      .join('&');
    return { host: parsed.hostname, port: parsed.port, segments, query };
  } catch {
    return null;
  }
}

function extractUrlCues(group: readonly WorkspaceService[]): string[] {
  const parsed = group.map(s => parseProbeUrlParts(s.target.probeUrl));
  if (parsed.every(p => !p)) return group.map(() => '');

  const hostPorts = parsed.map(p => (p ? (p.port ? `${p.host}:${p.port}` : p.host) : ''));
  const distinctHosts = new Set(hostPorts.filter(Boolean));
  if (distinctHosts.size > 1) {
    const splitHosts = parsed.map(p => (p ? p.host.split('.') : []));
    const sharedTail = (() => {
      const nonEmpty = splitHosts.filter(parts => parts.length > 1);
      if (nonEmpty.length < 2) return 0;
      let shared = 0;
      const minLen = Math.min(...nonEmpty.map(parts => parts.length));
      while (shared < minLen - 1) {
        const candidate = nonEmpty[0][nonEmpty[0].length - 1 - shared];
        if (nonEmpty.every(parts => parts[parts.length - 1 - shared] === candidate)) shared++;
        else break;
      }
      return shared;
    })();
    return parsed.map(p => {
      if (!p) return '';
      const parts = p.host.split('.');
      const shortHost = sharedTail > 0 && parts.length > sharedTail
        ? parts.slice(0, parts.length - sharedTail).join('.')
        : p.host;
      return p.port ? `${shortHost}:${p.port}` : shortHost;
    });
  }

  const paths = parsed.map(p => p?.segments ?? []);
  const pathStrings = paths.map(segs => segs.join('/'));
  if (new Set(pathStrings.filter(Boolean)).size > 1) {
    const nonEmptyPaths = paths.filter(segs => segs.length > 0);
    let commonPrefix = 0;
    if (nonEmptyPaths.length >= 2) {
      const minLen = Math.min(...nonEmptyPaths.map(segs => segs.length));
      while (commonPrefix < minLen && nonEmptyPaths.every(segs => segs[commonPrefix] === nonEmptyPaths[0][commonPrefix])) {
        commonPrefix++;
      }
    }
    return paths.map(segs => {
      if (!segs.length) return '';
      const tail = segs.slice(commonPrefix);
      const meaningful = tail.filter(seg => !GENERIC_URL_SEGMENTS.has(seg.toLowerCase()));
      const picked = (meaningful.length ? meaningful : tail.length ? tail : segs.slice(-1)).slice(-2);
      return picked.join('/');
    });
  }

  const queries = parsed.map(p => p?.query ?? '');
  if (new Set(queries.filter(Boolean)).size > 1) return queries;
  return group.map(() => '');
}

function extractCollectionMemberCues(group: readonly WorkspaceService[]): string[] {
  const memberLists = group.map(s => s.target.collectionMembers ?? []);
  if (memberLists.every(list => list.length === 0)) return group.map(() => '');
  const firstNames = memberLists.map(list => list[0]?.name?.trim() ?? '');
  if (new Set(firstNames.filter(Boolean)).size > 1) {
    return memberLists.map((list, idx) => {
      const first = firstNames[idx];
      if (!first) return '';
      return list.length > 1 ? `${first} 等${list.length}项` : first;
    });
  }
  const counts = memberLists.map(list => (list.length ? `${list.length} 项检查` : ''));
  if (new Set(counts.filter(Boolean)).size > 1) return counts;
  return group.map(() => '');
}

function shortIdSuffixes(group: readonly WorkspaceService[]): string[] {
  const ids = group.map(s => s.id);
  let prefix = 0;
  const minLen = Math.min(...ids.map(id => id.length));
  while (prefix < minLen && ids.every(id => id[prefix] === ids[0][prefix])) prefix++;
  const rawTails = ids.map(id => id.slice(prefix).replace(/^[@:/_-]+/, ''));

  const pickDistinct = (candidates: string[]): string[] | null =>
    candidates.every(c => c.length > 0) && new Set(candidates).size === candidates.length ? candidates : null;

  // Prefer short trailing slice when unique, then leading slice of differing tail, then wider slices, then full differing tail.
  const trailing6 = rawTails.map(tail => (tail.length > 8 ? tail.slice(-6) : tail));
  const uniqueTrailing6 = pickDistinct(trailing6);
  if (uniqueTrailing6) return uniqueTrailing6;

  // Strip shared suffix as well so IDs like `monitor@alpha-123456` / `monitor@beta-123456` reduce cleanly to `alpha` / `beta`.
  let sharedEnd = 0;
  const minTailLen = Math.min(...rawTails.map(t => t.length));
  while (
    sharedEnd < minTailLen &&
    rawTails.every(t => t[t.length - 1 - sharedEnd] === rawTails[0][rawTails[0].length - 1 - sharedEnd])
  ) {
    sharedEnd++;
  }
  if (sharedEnd > 0) {
    const sharedSuffix = rawTails[0].slice(rawTails[0].length - sharedEnd);
    const delimIdx = sharedSuffix.search(/[@:/_-]/);
    const stripLengths = delimIdx >= 0 ? [sharedEnd - delimIdx, sharedEnd] : [sharedEnd];
    for (const stripLen of stripLengths) {
      if (stripLen <= 0) continue;
      const trimmed = rawTails.map(t => t.slice(0, t.length - stripLen).replace(/[@:/_-]+$/, ''));
      const uniqueTrimmed = pickDistinct(trimmed.map(t => (t.length > 12 ? t.slice(0, 12) : t)));
      if (uniqueTrimmed) return uniqueTrimmed;
      const uniqueFullTrimmed = pickDistinct(trimmed);
      if (uniqueFullTrimmed) return uniqueFullTrimmed;
    }
  }

  for (const width of [8, 12, 16]) {
    const leading = pickDistinct(rawTails.map(tail => (tail.length > width ? tail.slice(0, width) : tail)));
    if (leading) return leading;
    const trailing = pickDistinct(rawTails.map(tail => (tail.length > width ? tail.slice(-width) : tail)));
    if (trailing) return trailing;
  }

  const fullUnique = pickDistinct(rawTails);
  if (fullUnique) return fullUnique;

  const fullIdUnique = pickDistinct(ids);
  if (fullIdUnique) return fullIdUnique;

  // Defensive final guarantee when malformed input repeats identical IDs.
  const seen = new Map<string, number>();
  return rawTails.map((tail, idx) => {
    const base = tail || ids[idx] || `#${idx + 1}`;
    const count = (seen.get(base) ?? 0) + 1;
    seen.set(base, count);
    return count === 1 ? base : `${base} #${count}`;
  });
}

function ensurePairwiseUnique(labels: string[], fallbacks: readonly string[]): string[] {
  const counts = new Map<string, number>();
  for (const label of labels) counts.set(label, (counts.get(label) ?? 0) + 1);
  if ([...counts.values()].every(c => c === 1) && labels.every(l => l.length > 0)) return labels;

  const resolved = labels.map((label, idx) => {
    if (!label) return fallbacks[idx];
    return (counts.get(label) ?? 0) > 1 ? `${label} · ${fallbacks[idx]}` : label;
  });

  const finalSeen = new Map<string, number>();
  return resolved.map((label, idx) => {
    const base = label || `#${idx + 1}`;
    const count = (finalSeen.get(base) ?? 0) + 1;
    finalSeen.set(base, count);
    return count === 1 ? base : `${base} #${count}`;
  });
}

/**
 * Computes concise, metadata-backed distinguishing suffixes for services that
 * share an identical display name within the same monitoring group.
 */
export function computeDuplicateServiceSuffixes(group: readonly WorkspaceService[]): string[] {
  if (group.length <= 1) return group.map(() => '');
  const dimensions: string[][] = [
    group.map(s => s.target.healthCheck?.componentId?.trim() ?? ''),
    extractUrlCues(group),
    group.map(s => s.target.branchName?.trim() ?? ''),
    group.map(s => s.target.environmentLabel?.trim() ?? ''),
    extractCollectionMemberCues(group),
    group.map(s => s.target.probeKind ? s.target.probeKind.toUpperCase() : ''),
  ];

  const isUnique = (labels: readonly string[]): boolean =>
    labels.every(label => label.length > 0) && new Set(labels).size === labels.length;

  for (const dim of dimensions) {
    if (isUnique(dim)) return dim;
  }

  // Combine up to two informative dimensions (e.g. environment + URL cue) when no single field separates all duplicates.
  const informative = dimensions.filter(dim => new Set(dim.filter(Boolean)).size > 1);
  for (let i = 0; i < informative.length; i++) {
    for (let j = i + 1; j < informative.length; j++) {
      const combined = group.map((_, idx) => [informative[i][idx], informative[j][idx]].filter(Boolean).join(' · '));
      if (isUnique(combined)) return combined;
    }
  }

  const bestSingle = informative[0];
  const fallbacks = shortIdSuffixes(group);
  if (!bestSingle) return ensurePairwiseUnique(fallbacks, fallbacks);
  return ensurePairwiseUnique(bestSingle, fallbacks);
}

export function disambiguateDuplicateServiceNames(services: WorkspaceService[]): void {
  const byName = new Map<string, WorkspaceService[]>();
  for (const service of services) {
    const bucket = byName.get(service.name);
    if (bucket) bucket.push(service);
    else byName.set(service.name, [service]);
  }
  for (const [baseName, group] of byName) {
    if (group.length <= 1) continue;
    const suffixes = computeDuplicateServiceSuffixes(group);
    group.forEach((service, index) => {
      const suffix = suffixes[index];
      if (suffix) service.name = `${baseName} · ${suffix}`;
    });
  }
}

/** Initial truncation prioritizes attention; subsequent polling preserves existing slots. */
export function visibleWorkspaceServices(services: readonly WorkspaceService[], capacity: number, pinnedIds?: readonly string[]): WorkspaceService[] {
  const limit = Math.max(0, Math.floor(capacity));
  const byId = new Map(services.map(service => [service.id, service]));
  const pinned = pinnedIds?.flatMap(id => byId.has(id) ? [byId.get(id)!] : []).slice(0, limit) ?? [];
  const selected = new Set(pinned.map(service => service.id));
  const remaining = services.filter(service => !selected.has(service.id));
  const rank = { bad: 0, warn: 1, none: 2, ok: 2 };
  const candidates = [...remaining].sort((a, b) => rank[a.state] - rank[b.state]);
  const chosen = new Set(candidates.slice(0, limit - pinned.length).map(service => service.id));
  const additions = remaining.filter(service => chosen.has(service.id));
  return pinnedIds ? [...pinned, ...additions] : services.filter(service => chosen.has(service.id));
}

export interface WorkspaceHealthCell {
  region: string;
  state: WorkspaceState | 'empty';
  counts: Record<WorkspaceState, number>;
  total: number;
  title: string;
  serviceId?: string;
}
export function workspaceHealthCell(category: WorkspaceCategory, region: string, dimension: 'region' | 'environment' = 'region'): WorkspaceHealthCell {
  const entries = category.services.filter(service => (dimension === 'region' ? service.region : service.target.environmentLabel) === region), summary = counts();
  entries.forEach(service => summary[service.state]++);
  const state = !entries.length ? 'empty' : summary.bad ? 'bad' : summary.warn ? 'warn' : summary.none ? 'none' : 'ok';
  const parts = ([['ok', '正常'], ['bad', '异常'], ['warn', '待确认'], ['none', '无观测']] as const).filter(([key]) => summary[key]).map(([key, name]) => `${summary[key]} ${name}`);
  const attention = entries.find(service => service.state === 'bad') ?? entries.find(service => service.state === 'warn');
  return { region, state, counts: summary, total: entries.length, title: `${category.name} · ${region}：${entries.length ? `${entries.length} 项，${parts.join('，')}` : '未配置此区域'}`, serviceId: attention?.id };
}
