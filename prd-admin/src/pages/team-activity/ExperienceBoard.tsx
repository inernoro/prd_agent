/**
 * 声道看板（行为洞察视图之一）：双声道并排，回答「机器说的 + 人说的，两边对齐」。
 *  - 左「行为之声」：遥测自动发现的痛点（apirequestlogs 聚合，即 insights），按严重度排序，从 insights.items 现算
 *  - 右「用户之声」：用户主动提交的真实缺陷（DefectReport，人写的吐槽），拉最近提交按时间倒序
 * 点行为之声卡片 → onSelectTarget 下钻（与热力图同一抽屉联动）；点用户之声卡片 → 跳缺陷管理页。
 * 冷色海主题，禁止 emoji，图标用 lucide。
 */
import { useEffect, useMemo, useState } from 'react';
import { useNavigate } from 'react-router-dom';
import { Bug, Users, Clock } from 'lucide-react';
import { GlassCard } from '@/components/design';
import { MapSpinner } from '@/components/ui/VideoLoader';
import { listDefects } from '@/services';
import type { DefectReport } from '@/services/contracts/defectAgent';
import type { BehaviorInsight } from '@/services/contracts/teamActivity';
import { getInsightKindMeta } from './insightKinds';
import { ActivitySectionState } from './ActivitySectionState';

const RED = 'var(--semantic-danger-text)';
const AMBER = 'var(--semantic-warning-text)';

/** 真实缺陷严重度 → 标签 + 色（与缺陷管理一致口径） */
const SEVERITY_META: Record<string, { label: string; color: string }> = {
  critical: { label: '致命', color: RED },
  major: { label: '严重', color: RED },
  minor: { label: '一般', color: AMBER },
  trivial: { label: '轻微', color: 'var(--text-muted)' },
};

/** 严重度近似：报错 > 秒退 > 慢/横跳 > 停留；同档按影响人数 × log(频次) */
function score(i: BehaviorInsight): number {
  const w: Record<string, number> = { 'api-error': 3, 'quick-exit': 2.5, 'slow-endpoint': 2, 'route-oscillation': 2, 'long-dwell': 1.5 };
  return (w[i.kind] ?? 2) * Math.max(1, i.userCount) * Math.log10(Math.max(10, i.eventCount + 10));
}

function fmtRelTime(iso?: string): string {
  if (!iso) return '';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return '';
  const diff = Date.now() - d.getTime();
  const min = Math.floor(diff / 60000);
  if (min < 1) return '刚刚';
  if (min < 60) return `${min} 分钟前`;
  const h = Math.floor(min / 60);
  if (h < 24) return `${h} 小时前`;
  const day = Math.floor(h / 24);
  if (day < 30) return `${day} 天前`;
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}

export function ExperienceBoard({
  items,
  loading = false,
  error,
  onRetry = () => {},
  onSelectTarget,
  onSwitchHeatmap,
  from,
  to,
}: {
  items: BehaviorInsight[];
  loading?: boolean;
  error?: string | null;
  onRetry?: () => void;
  onSelectTarget?: (target: string, fallback: { label: string; metric: string; kind?: string }) => void;
  onSwitchHeatmap?: () => void;
  /** 当前选中时间窗：用户之声（真实缺陷）也按此窗口对齐，与左侧行为之声同口径 */
  from?: string;
  to?: string;
}) {
  const navigate = useNavigate();
  // 行为之声：遥测痛点（未忽略），按严重度排序
  const behaviorVoice = useMemo(
    () => items.filter((i) => i.status !== 'ignored').sort((a, b) => score(b) - score(a)),
    [items]
  );

  // 用户之声：用户主动提交的真实缺陷（按创建时间倒序取前若干条）。
  // 随时间窗变化重新拉取（捕获新提交），并按 [from,to] 过滤，避免与左侧行为之声窗口不一致。
  const [defects, setDefects] = useState<DefectReport[] | null>(null);
  const [defectsErr, setDefectsErr] = useState<string | null>(null);
  useEffect(() => {
    let alive = true;
    setDefectsErr(null);
    setDefects(null);
    // 不传 filter：管理员拿到全员缺陷的全局列表（filter:'all' 会被后端解释为"我提交的∪派给我的"，
    // 触发 forceMineScope，VOC 用户之声会漏掉其他人提交的缺陷，不再代表全员真实反馈）。
    void listDefects({ limit: 30 }).then((res) => {
      if (!alive) return;
      if (res.success) {
        const sorted = [...res.data.items].sort(
          (a, b) => new Date(b.createdAt).getTime() - new Date(a.createdAt).getTime()
        );
        setDefects(sorted);
      } else {
        setDefectsErr(res.error?.message ?? '缺陷数据加载失败');
        setDefects([]);
      }
    });
    return () => {
      alive = false;
    };
  }, [from, to]);

  // 按选中时间窗过滤（from/to 为空则不设对应边界）
  const windowedDefects = useMemo(() => {
    if (defects === null) return null;
    const fromMs = from ? new Date(from).getTime() : undefined;
    const toMs = to ? new Date(to).getTime() : undefined;
    return defects.filter((d) => {
      const t = new Date(d.createdAt).getTime();
      if (fromMs !== undefined && t < fromMs) return false;
      if (toMs !== undefined && t > toMs) return false;
      return true;
    });
  }, [defects, from, to]);

  const empty = behaviorVoice.length === 0 && (windowedDefects?.length ?? 0) === 0 && windowedDefects !== null;

  if (empty && !defectsErr && !loading && !error) {
    return (
      <GlassCard className="overflow-hidden h-full flex flex-col voc-board-card" style={{ padding: 0, minHeight: 0 }}>
        <Header />
        <div className="flex-1 min-h-0 flex flex-col items-center justify-center gap-2.5 text-center">
          <span className="text-sm text-semantic-success">两个声道都很安静</span>
          <span className="text-[12px] text-token-muted">既无遥测痛点也无用户提交的缺陷。可换时间范围，或</span>
          {onSwitchHeatmap ? (
            <button
              type="button"
              onClick={onSwitchHeatmap}
              className="mt-1 inline-flex items-center gap-1.5 px-3 h-8 rounded-lg border border-token-subtle bg-token-nested text-[11px] text-token-secondary hover-text-primary hover-border-token transition-colors cursor-pointer"
            >
              切回体验全景热力图
            </button>
          ) : null}
        </div>
      </GlassCard>
    );
  }

  return (
    <GlassCard className="overflow-hidden h-full flex flex-col min-h-[320px] lg:min-h-0" style={{ padding: 0 }}>
      <Header />
      <div className="px-3 pb-3 grid grid-cols-1 sm:grid-cols-2 gap-3 flex-1 min-h-0" style={{ overflowY: 'auto', overscrollBehavior: 'contain' }}>
        {/* 左声道：行为之声 = 遥测自动发现的痛点 */}
        {loading || error ? <ActivitySectionState title="行为之声" loading={loading} error={error} onRetry={onRetry} /> : <BehaviorChannel items={behaviorVoice} onSelectTarget={onSelectTarget} />}
        {/* 右声道：用户之声 = 用户主动提交的真实缺陷 */}
        <UserChannel defects={windowedDefects} error={defectsErr} onOpenDefect={() => navigate('/defect-agent')} />
      </div>
      <style>{`
        /* Bento 桌面：本格 row-span-1（≈220px），卡撑满格高、内容区内部滚动，不给硬 min-height 撑破矮格；
           窄屏单图视图无 grid 撑高，给 min-height 让声道看板有足够展开高度。 */
        @media (max-width: 1023px) { .voc-board-card { min-height: 320px; } }
        `}</style>
    </GlassCard>
  );
}

function ChannelHead({ title, subtitle }: { title: string; subtitle: string }) {
  return (
    <div className="viz-sticky-surface flex items-center gap-2 px-1 sticky top-0 z-[1] py-1.5">
      {/* 标题不折叠（如「行为之声」四字），副标过窄时截断让位 */}
      <span className="text-[12.5px] font-semibold text-token-primary whitespace-nowrap shrink-0">{title}</span>
      <span className="text-[10.5px] text-token-muted truncate min-w-0">{subtitle}</span>
    </div>
  );
}

/** 行为之声：遥测痛点（点痛点端点下钻） */
function BehaviorChannel({
  items,
  onSelectTarget,
}: {
  items: BehaviorInsight[];
  onSelectTarget?: (target: string, fallback: { label: string; metric: string; kind?: string }) => void;
}) {
  return (
    <div className="flex flex-col gap-2 min-w-0">
      <ChannelHead title="行为之声" subtitle={`遥测自动发现 · ${items.length} 项`} />
      {items.length === 0 ? (
        <div className="text-[11px] text-token-muted px-2 py-4 text-center">
          遥测暂无痛点
        </div>
      ) : (
        items.map((it) => {
          const meta = getInsightKindMeta(it.kind);
          const KIcon = meta.icon;
          const clickable = (it.kind === 'api-error' || it.kind === 'slow-endpoint') && !!onSelectTarget;
          return (
            <button
              key={`${it.kind}|${it.target}`}
              type="button"
              disabled={!clickable}
              onClick={clickable ? () => onSelectTarget!(it.target, { label: `${it.kindLabel} · ${it.target}`, metric: it.metric, kind: it.kind }) : undefined}
              title={clickable ? `下钻 ${it.target}` : it.target}
              className="flex flex-col gap-0.5 rounded-lg px-2 py-1.5 text-left transition-colors hover-bg-soft"
              style={{ cursor: clickable ? 'pointer' : 'default' }}
            >
              <div className="flex items-center gap-1.5 min-w-0">
                <KIcon size={12} className="shrink-0" style={{ color: meta.accent }} />
                <span className="shrink-0 text-[13px] text-token-primary">{it.kindLabel}</span>
                <span className="truncate text-[12px] text-token-muted">{it.target}</span>
              </div>
              <div className="flex items-center gap-2 flex-wrap">
                <span className="text-[10.5px] text-semantic-warning font-mono tabular-nums">{it.metric}</span>
                <span className="inline-flex items-center gap-1 text-[10.5px] text-token-muted tabular-nums">
                  <Users size={10} />
                  {it.userCount} 人 · {it.eventCount} 次
                </span>
                {it.defectTitle ? (
                  <span className="inline-flex items-center gap-1 text-[10.5px] text-semantic-danger truncate">
                    <Bug size={10} />
                    {it.defectTitle}
                  </span>
                ) : null}
              </div>
            </button>
          );
        })
      )}
    </div>
  );
}

/** 用户之声：用户主动提交的真实缺陷（点击跳缺陷管理页跟进） */
function UserChannel({
  defects,
  error,
  onOpenDefect,
}: {
  defects: DefectReport[] | null;
  error: string | null;
  onOpenDefect: () => void;
}) {
  return (
    <div className="flex flex-col gap-2 min-w-0">
      <ChannelHead title="用户之声" subtitle={`真实缺陷 · ${defects?.length ?? 0} 条`} />
      {defects === null ? (
        <div className="flex items-center justify-center gap-2 py-6 text-[11px] text-token-muted">
          <MapSpinner size={12} />
          正在拉取用户提交的缺陷…
        </div>
      ) : error ? (
        <div className="text-[11px] text-semantic-warning px-2 py-4 text-center">
          需接入缺陷数据源（{error}）
        </div>
      ) : defects.length === 0 ? (
        <div className="text-[11px] text-token-muted px-2 py-4 text-center">
          暂无用户提交的缺陷
        </div>
      ) : (
        defects.map((d) => {
          const sev = SEVERITY_META[d.severity] ?? { label: d.severity, color: AMBER };
          const title = d.title || d.rawContent?.split('\n').find((l) => l.trim())?.trim() || d.defectNo;
          return (
            <button
              key={d.id}
              type="button"
              onClick={onOpenDefect}
              title={`在缺陷管理中查看 ${d.defectNo}`}
              className="flex cursor-pointer flex-col gap-0.5 rounded-lg px-2 py-1.5 text-left transition-colors hover-bg-soft"
            >
              <div className="flex items-center gap-1.5 min-w-0">
                <span aria-hidden className="h-2 w-2 shrink-0 rounded-full" style={{ background: sev.color }} title={sev.label} />
                <span className="truncate text-[13px] text-token-primary">{title}</span>
              </div>
              <div className="flex items-center gap-2 flex-wrap text-[10.5px] text-token-muted tabular-nums">
                {d.reporterName ? (
                  <span className="inline-flex items-center gap-1">
                    <Users size={10} />
                    {d.reporterName}
                  </span>
                ) : null}
                <span className="inline-flex items-center gap-1">
                  <Clock size={10} />
                  {fmtRelTime(d.createdAt)}
                </span>
              </div>
            </button>
          );
        })
      )}
    </div>
  );
}

function Header() {
  return (
    <div className="flex items-center justify-between px-4 pt-3 pb-2 shrink-0">
      <span className="text-[13px] font-semibold text-token-primary inline-flex items-center gap-2.5 min-w-0 flex-wrap">
        <span className="whitespace-nowrap">声道看板</span>
        <span className="hidden sm:inline-flex text-[11px] text-token-muted font-normal items-center gap-1.5 whitespace-nowrap">
          系统测到的，和同事提的
        </span>
      </span>
    </div>
  );
}
