import { useMemo, useState, useEffect } from 'react';
import { ChevronDown, ChevronRight, CalendarDays, CheckCircle2, Clock, AlertCircle } from 'lucide-react';
import { useIsMobile } from '@/hooks/useBreakpoint';
import { MapSpinner } from '@/components/ui/VideoLoader';
import type { TeamDashboardMember } from '@/services/contracts/reportAgent';
import { useDataTheme } from '../hooks/useDataTheme';
import { useStatusChipConfig } from '../hooks/useStatusChipConfig';
import { WeeklyReportStatus, ReportTeamRole } from '@/services/contracts/reportAgent';

const ISO_WEEK_MS = 7 * 24 * 60 * 60 * 1000;
const INITIAL_VISIBLE = 8;
const LOAD_MORE_STEP = 8;
const CN_NUM = ['一', '二', '三', '四', '五', '六', '七'];

function getISOWeek(date: Date): { weekYear: number; weekNumber: number } {
  const d = new Date(Date.UTC(date.getFullYear(), date.getMonth(), date.getDate()));
  const dayNum = d.getUTCDay() || 7;
  d.setUTCDate(d.getUTCDate() + 4 - dayNum);
  const yearStart = new Date(Date.UTC(d.getUTCFullYear(), 0, 1));
  const weekNumber = Math.ceil(((d.getTime() - yearStart.getTime()) / 86400000 + 1) / 7);
  return { weekYear: d.getUTCFullYear(), weekNumber };
}

function getISOWeekMonday(year: number, week: number): Date {
  const jan4 = new Date(Date.UTC(year, 0, 4));
  const jan4Dow = jan4.getUTCDay() || 7;
  const week1Monday = new Date(jan4);
  week1Monday.setUTCDate(jan4.getUTCDate() - jan4Dow + 1);
  const result = new Date(week1Monday);
  result.setUTCDate(week1Monday.getUTCDate() + (week - 1) * 7);
  return result;
}

// ISO 周年的总周数：12月28日一定在该年最后一个 ISO 周内
function getISOWeeksInYear(year: number): number {
  const dec28 = new Date(Date.UTC(year, 11, 28));
  return getISOWeek(dec28).weekNumber;
}

function formatDateShort(d: Date): string {
  const mm = String(d.getUTCMonth() + 1).padStart(2, '0');
  const dd = String(d.getUTCDate()).padStart(2, '0');
  return `${mm}/${dd}`;
}

// 中文周名：取周一所在月份 + Math.ceil(day/7)，例：周一 4/20 → "4月第三周"
function formatChineseWeekName(monday: Date): string {
  const month = monday.getUTCMonth() + 1;
  const weekOfMonth = Math.ceil(monday.getUTCDate() / 7);
  const cn = CN_NUM[weekOfMonth - 1] ?? String(weekOfMonth);
  return `${month}月第${cn}周`;
}

export interface WeekEntry {
  weekYear: number;
  weekNumber: number;
  periodStart: Date;
  periodEnd: Date;
  isCurrent: boolean;
  chineseName: string;
}

function listISOWeeksBackFrom(
  anchor: { weekYear: number; weekNumber: number },
  count: number,
  nowIso: { weekYear: number; weekNumber: number }
): WeekEntry[] {
  const out: WeekEntry[] = [];
  const anchorMonday = getISOWeekMonday(anchor.weekYear, anchor.weekNumber);
  for (let i = 0; i < count; i++) {
    const monday = new Date(anchorMonday.getTime() - i * ISO_WEEK_MS);
    const { weekYear, weekNumber } = getISOWeek(monday);
    const periodEnd = new Date(monday.getTime() + 6 * 24 * 60 * 60 * 1000);
    out.push({
      weekYear,
      weekNumber,
      periodStart: monday,
      periodEnd,
      isCurrent: weekYear === nowIso.weekYear && weekNumber === nowIso.weekNumber,
      chineseName: formatChineseWeekName(monday),
    });
  }
  return out;
}

interface YearGroup {
  year: number;
  weeks: WeekEntry[];
}

function groupWeeksByYear(weeks: WeekEntry[]): YearGroup[] {
  const map = new Map<number, WeekEntry[]>();
  for (const w of weeks) {
    const arr = map.get(w.weekYear);
    if (arr) arr.push(w);
    else map.set(w.weekYear, [w]);
  }
  // 年降序；年内周号降序（最新在前）
  return Array.from(map.entries())
    .sort((a, b) => b[0] - a[0])
    .map(([year, ws]) => ({
      year,
      weeks: ws.slice().sort((a, b) => b.weekNumber - a.weekNumber),
    }));
}

// 仅 label / icon 在此自管(WeekNavRail 文案与其他页面不同 — "待审阅 / 已打回 / 逾期 / 已查看");
// 颜色统一走 useStatusChipConfig() — SSOT,避免与 ReportMainView/MyReportsList 的 alpha 不一致。
const MEMBER_STATUS_LABELS: Record<string, { label: string; icon: typeof CheckCircle2 }> = {
  [WeeklyReportStatus.Submitted]:  { label: '待审阅', icon: AlertCircle },
  [WeeklyReportStatus.Reviewed]:   { label: '已审阅', icon: CheckCircle2 },
  [WeeklyReportStatus.Viewed]:     { label: '已查看', icon: CheckCircle2 },
  [WeeklyReportStatus.Returned]:   { label: '已打回', icon: AlertCircle },
  [WeeklyReportStatus.Overdue]:    { label: '逾期',   icon: AlertCircle },
  [WeeklyReportStatus.Draft]:      { label: '草稿',   icon: Clock },
  [WeeklyReportStatus.NotStarted]: { label: '未开始', icon: Clock },
};

const SUBMITTED_STATUSES = new Set<string>([
  WeeklyReportStatus.Submitted,
  WeeklyReportStatus.Reviewed,
  WeeklyReportStatus.Viewed,
]);

function getMemberRoleLabel(role?: string | null): string {
  if (role === ReportTeamRole.Leader) return '负责人';
  if (role === ReportTeamRole.Deputy) return '副负责人';
  return '成员';
}

export interface WeekNavRailProps {
  selectedYear: number;
  selectedWeek: number;
  selectedMemberUserId: string | null;
  currentWeekMembers: TeamDashboardMember[];
  currentWeekLoading: boolean;
  hasTeam: boolean;
  teamName?: string;
  onSelectWeek: (year: number, week: number) => void;
  onSelectMember: (member: TeamDashboardMember) => void;
}

export function WeekNavRail({
  selectedYear,
  selectedWeek,
  selectedMemberUserId,
  currentWeekMembers,
  currentWeekLoading,
  hasTeam,
  teamName,
  onSelectWeek,
  onSelectMember,
}: WeekNavRailProps) {
  const dataTheme = useDataTheme();
  const isLight = dataTheme === 'light';
  const memberStatusColors = useStatusChipConfig(isLight);
  const nowIso = useMemo(() => getISOWeek(new Date()), []);
  const [visibleCount, setVisibleCount] = useState(INITIAL_VISIBLE);

  // 展开状态：Set 缺席 = 折叠，有则展开（allow-list 语义，保证新加载的年/周默认折叠）
  const [expandedYears, setExpandedYears] = useState<Set<number>>(
    () => new Set([getISOWeek(new Date()).weekYear])
  );
  const [expandedWeeks, setExpandedWeeks] = useState<Set<string>>(
    () => new Set([`${selectedYear}-${selectedWeek}`])
  );

  // 跳转选择器状态
  const [jumpYear, setJumpYear] = useState<number>(selectedYear);
  const [jumpWeek, setJumpWeek] = useState<number>(selectedWeek);
  // 手机端周树折叠态：默认收起，年/周下拉承担导航；点「周列表」展开限高树
  const isMobile = useIsMobile();
  const [mobileTreeOpen, setMobileTreeOpen] = useState(false);

  // 锚点：max(当前选中周, 当前 ISO 周)，保证跳到未来周时列表也能覆盖
  const anchor = useMemo(() => {
    const selectedMonday = getISOWeekMonday(selectedYear, selectedWeek).getTime();
    const nowMonday = getISOWeekMonday(nowIso.weekYear, nowIso.weekNumber).getTime();
    return selectedMonday > nowMonday ? { weekYear: selectedYear, weekNumber: selectedWeek } : nowIso;
  }, [selectedYear, selectedWeek, nowIso]);

  const weeks = useMemo(
    () => listISOWeeksBackFrom(anchor, visibleCount, nowIso),
    [anchor, visibleCount, nowIso]
  );

  const yearGroups = useMemo(() => groupWeeksByYear(weeks), [weeks]);

  // 保证已选中周在可见范围内
  useEffect(() => {
    const inList = weeks.some((w) => w.weekYear === selectedYear && w.weekNumber === selectedWeek);
    if (!inList) {
      const anchorMonday = getISOWeekMonday(anchor.weekYear, anchor.weekNumber).getTime();
      const selMonday = getISOWeekMonday(selectedYear, selectedWeek).getTime();
      const diffWeeks = Math.max(0, Math.round((anchorMonday - selMonday) / ISO_WEEK_MS));
      setVisibleCount((prev) => Math.max(prev, diffWeeks + 1));
    }
  }, [weeks, selectedYear, selectedWeek, anchor]);

  // 选中周变化时：自动把该年 + 该周加入 expanded Set，保证跳转后立刻可见
  useEffect(() => {
    setExpandedYears((prev) => {
      if (prev.has(selectedYear)) return prev;
      return new Set(prev).add(selectedYear);
    });
    const weekKey = `${selectedYear}-${selectedWeek}`;
    setExpandedWeeks((prev) => {
      if (prev.has(weekKey)) return prev;
      return new Set(prev).add(weekKey);
    });
  }, [selectedYear, selectedWeek]);

  // 跳转选择器：跟随选中周变化
  useEffect(() => {
    setJumpYear(selectedYear);
    setJumpWeek(selectedWeek);
  }, [selectedYear, selectedWeek]);

  const currentWeekSubmittedMembers = useMemo(() => {
    return currentWeekMembers
      .filter((m) => SUBMITTED_STATUSES.has(m.reportStatus))
      .slice()
      .sort((a, b) => {
        // 按 submittedAt 倒序；无时间的 fallback 按 userName
        const ta = a.submittedAt ? new Date(a.submittedAt).getTime() : 0;
        const tb = b.submittedAt ? new Date(b.submittedAt).getTime() : 0;
        if (ta !== tb) return tb - ta;
        return (a.userName || '').localeCompare(b.userName || '');
      });
  }, [currentWeekMembers]);

  // 年下拉候选：当前可见范围内的所有年 + 当前 ISO 年 + 当前 ISO 年+1
  const yearOptions = useMemo(() => {
    const years = new Set<number>();
    for (const w of weeks) years.add(w.weekYear);
    years.add(nowIso.weekYear);
    years.add(nowIso.weekYear + 1);
    return Array.from(years).sort((a, b) => b - a);
  }, [weeks, nowIso]);

  // 周下拉候选:取决于 jumpYear（该年全部周）
  const weekOptions = useMemo(() => {
    const maxWeek = getISOWeeksInYear(jumpYear);
    const list: { weekNumber: number; label: string }[] = [];
    for (let w = maxWeek; w >= 1; w--) {
      const monday = getISOWeekMonday(jumpYear, w);
      list.push({
        weekNumber: w,
        label: formatChineseWeekName(monday),
      });
    }
    return list;
  }, [jumpYear]);

  // 当年变化导致 jumpWeek 超出范围时夹紧
  useEffect(() => {
    const maxWeek = getISOWeeksInYear(jumpYear);
    if (jumpWeek > maxWeek) setJumpWeek(maxWeek);
    if (jumpWeek < 1) setJumpWeek(1);
  }, [jumpYear, jumpWeek]);

  const toggleYearExpanded = (year: number) => {
    setExpandedYears((prev) => {
      const next = new Set(prev);
      if (next.has(year)) next.delete(year);
      else next.add(year);
      return next;
    });
  };

  // 整条周点击 = toggle 展开 + 同步选中
  // - 已选中且已展开 → 收起（selectedWeek 保持）
  // - 否则 → 切到该周 + 加入 expanded
  const handleWeekClick = (year: number, week: number) => {
    const key = `${year}-${week}`;
    const isSelectedNow = year === selectedYear && week === selectedWeek;
    const isExpandedNow = expandedWeeks.has(key);

    if (isSelectedNow && isExpandedNow) {
      setExpandedWeeks((prev) => {
        const next = new Set(prev);
        next.delete(key);
        return next;
      });
      return;
    }

    if (!isSelectedNow) {
      onSelectWeek(year, week);
    }
    setExpandedWeeks((prev) => {
      if (prev.has(key)) return prev;
      return new Set(prev).add(key);
    });
  };

  return (
    // 手机端全宽紧凑卡：年/周下拉承担导航，周树默认收起（可展开）；lg 起恢复 280px 侧栏 + 常驻周树。
    // 曾因固定 280px 宽把手机端团队内容挤成竖条（2026-07-12 用户真机截图），禁止再回定宽。
    <aside
      className="flex-none flex flex-col min-h-0 overflow-hidden w-full lg:w-[280px]"
      style={isMobile ? undefined : { border: '1px solid var(--border-primary)' }}
    >
      {/* 顶部：年/周选择器 */}
      <div
        className="shrink-0 px-3 py-3 flex flex-col gap-2 max-md:px-0 max-md:py-1 max-md:flex-row-reverse"
        style={{ borderBottom: isMobile && !mobileTreeOpen ? 'none' : '1px solid var(--border-primary)' }}
      >
        <div className="flex items-center gap-1.5">
          <CalendarDays className="max-md:hidden" size={14} style={{ color: 'var(--text-muted)' }} />
          <span className="text-[12px] font-semibold max-md:hidden" style={{ color: 'var(--text-primary)' }}>周导航</span>
          {isMobile ? (
            <button
              type="button"
              onClick={() => setMobileTreeOpen((v) => !v)}
              aria-expanded={mobileTreeOpen}
              className="ml-auto inline-flex min-h-11 items-center gap-1 rounded-lg px-2 text-sm font-medium text-token-secondary"
            >
              周列表
              {mobileTreeOpen ? <ChevronDown size={12} /> : <ChevronRight size={12} />}
            </button>
          ) : null}
        </div>
        <div className="flex items-center gap-1.5 max-md:min-w-0 max-md:flex-1 max-md:[&>select]:min-h-11 max-md:[&>select]:min-w-0 max-md:[&>select]:text-base max-md:[&>select]:border-0! max-md:[&>select]:bg-transparent! max-md:[&>select]:shadow-none!">
          <select
            aria-label="年份"
            value={jumpYear}
            onChange={(e) => setJumpYear(Number.parseInt(e.target.value, 10))}
            className="shrink-0 rounded-lg px-2 py-1.5 text-[12px] surface-inset"
            style={{ border: '1px solid var(--border-primary)', width: 84 }}
          >
            {yearOptions.map((y) => (
              <option key={y} value={y}>{y}</option>
            ))}
          </select>
          <select
            aria-label="周次"
            value={jumpWeek}
            onChange={(e) => {
              const newWeek = Number.parseInt(e.target.value, 10);
              setJumpWeek(newWeek);
              onSelectWeek(jumpYear, newWeek);
            }}
            className="flex-1 min-w-0 rounded-lg px-2 py-1.5 text-[12px] surface-inset"
            style={{ border: '1px solid var(--border-primary)' }}
          >
            {weekOptions.map((opt) => (
              <option key={opt.weekNumber} value={opt.weekNumber}>{opt.label}</option>
            ))}
          </select>
        </div>
      </div>

      {/* 年/周两级列表：手机端默认收起（年/周下拉已覆盖跳转），展开时限高内滚不吃整屏 */}
      <div
        className={`${isMobile && !mobileTreeOpen ? 'hidden' : ''} flex-1 min-h-0 overflow-y-auto px-2 py-2 max-h-[320px] max-md:max-h-[32dvh] lg:max-h-none`}
        style={{ overscrollBehavior: 'contain' }}
      >
        {yearGroups.map((group) => {
          const isYearExpanded = expandedYears.has(group.year);
          return (
            <div key={group.year} className="mb-2">
              {/* 年标题 */}
              <button
                type="button"
                onClick={() => toggleYearExpanded(group.year)}
                className="w-full flex items-center gap-1.5 px-2 py-2 rounded-lg text-left hover-bg-soft max-md:min-h-11 max-md:text-sm"
                style={{ background: 'transparent' }}
              >
                {isYearExpanded ? (
                  <ChevronDown size={14} style={{ color: 'var(--text-muted)' }} />
                ) : (
                  <ChevronRight size={14} style={{ color: 'var(--text-muted)' }} />
                )}
                <span
                  className="text-[13px] font-semibold"
                  style={{ color: 'var(--text-primary)' }}
                >
                  【{group.year}】 – {teamName || '团队工作周报'}
                </span>
              </button>

              {/* 周列表 */}
              {isYearExpanded && (
                <div className="mt-0.5">
                  {group.weeks.map((week) => {
                    const weekKey = `${week.weekYear}-${week.weekNumber}`;
                    const isSelected = week.weekYear === selectedYear && week.weekNumber === selectedWeek;
                    const isExpanded = expandedWeeks.has(weekKey);
                    return (
                      <div key={weekKey} className="mb-1 ml-4">
                        {/* 周头部：整条点击 = toggle 展开 + 同步选中 */}
                        <button
                          type="button"
                          onClick={() => handleWeekClick(week.weekYear, week.weekNumber)}
                          className="w-full flex items-center gap-1.5 py-2 px-2 rounded-lg text-left hover-bg-soft"
                          style={{
                            background: isSelected ? (isLight ? 'rgba(29,78,216,.12)' : 'rgba(59,130,246,.12)') : 'transparent',
                            border: isSelected ? '1px solid rgba(59,130,246,.35)' : '1px solid transparent',
                          }}
                        >
                          {isExpanded ? (
                            <ChevronDown size={12} style={{ color: isSelected ? (isLight ? 'rgba(29,78,216,1)' : 'rgba(59,130,246,.95)') : 'var(--text-muted)', flexShrink: 0 }} />
                          ) : (
                            <ChevronRight size={12} style={{ color: 'var(--text-muted)', flexShrink: 0 }} />
                          )}
                          <div className="flex-1 min-w-0">
                            <div
                              className="text-[12px] font-medium flex items-center gap-1.5 max-md:text-[15px]"
                              style={{ color: isSelected ? (isLight ? 'rgba(29,78,216,1)' : 'rgba(59,130,246,.95)') : 'var(--text-primary)' }}
                            >
                              <span className="truncate">{week.chineseName}</span>
                              {week.isCurrent && (
                                <span
                                  className="shrink-0 text-[10px] px-1.5 py-0.5 rounded-full"
                                  style={{ color: isLight ? 'rgba(22,101,52,1)' : 'rgba(34,197,94,.95)', background: isLight ? 'rgba(22,101,52,.14)' : 'rgba(34,197,94,.12)' }}
                                >
                                  本周
                                </span>
                              )}
                            </div>
                            <div className="text-[10px] mt-0.5 max-md:text-[13px]" style={{ color: 'var(--text-muted)' }}>
                              {formatDateShort(week.periodStart)} - {formatDateShort(week.periodEnd)}
                            </div>
                          </div>
                        </button>

                        {/* 已提交成员列表（仅选中周会拉数据） */}
                        {isExpanded && (
                          <div className="mt-1 ml-6 pl-2" style={{ borderLeft: '1px solid var(--border-primary)' }}>
                            {!isSelected ? (
                              <div className="text-[11px] py-2" style={{ color: 'var(--text-muted)' }}>
                                点击本周名称加载提交记录
                              </div>
                            ) : !hasTeam ? (
                              <div className="text-[11px] py-2" style={{ color: 'var(--text-muted)' }}>请先选择团队</div>
                            ) : currentWeekLoading ? (
                              <div className="flex items-center gap-1.5 py-2 text-[11px]" style={{ color: 'var(--text-muted)' }}>
                                <MapSpinner size={12} />
                                加载中...
                              </div>
                            ) : currentWeekSubmittedMembers.length === 0 ? (
                              <div className="text-[11px] py-2" style={{ color: 'var(--text-muted)' }}>
                                本周暂无已提交周报
                              </div>
                            ) : (
                              currentWeekSubmittedMembers.map((member) => {
                                const colors = memberStatusColors[member.reportStatus] || memberStatusColors[WeeklyReportStatus.Submitted];
                                const meta = MEMBER_STATUS_LABELS[member.reportStatus] || MEMBER_STATUS_LABELS[WeeklyReportStatus.Submitted];
                                const StatusIcon = meta.icon;
                                const isMemberSelected = selectedMemberUserId === member.userId;
                                return (
                                  <button
                                    key={member.userId}
                                    type="button"
                                    onClick={() => onSelectMember(member)}
                                    className="w-full flex items-start gap-1.5 px-2 py-1.5 rounded-lg text-left hover-bg-soft max-md:min-h-11"
                                    style={{
                                      background: isMemberSelected ? (isLight ? 'rgba(126,34,206,.14)' : 'rgba(168,85,247,.14)') : 'transparent',
                                      border: isMemberSelected ? '1px solid rgba(168,85,247,.35)' : '1px solid transparent',
                                    }}
                                  >
                                    <StatusIcon size={10} style={{ color: colors.color, marginTop: 3 }} />
                                    <div className="flex-1 min-w-0">
                                      <div
                                        className="text-[11.5px] font-medium truncate"
                                        style={{ color: isMemberSelected ? (isLight ? 'rgba(126,34,206,1)' : 'rgba(168,85,247,.95)') : 'var(--text-primary)' }}
                                      >
                                        {member.userName || member.userId}
                                      </div>
                                      <div className="text-[10px] mt-0.5 flex items-center gap-1" style={{ color: 'var(--text-muted)' }}>
                                        <span>{getMemberRoleLabel(member.role)}</span>
                                        <span style={{ color: colors.color }}>· {meta.label}</span>
                                      </div>
                                    </div>
                                  </button>
                                );
                              })
                            )}
                          </div>
                        )}
                      </div>
                    );
                  })}
                </div>
              )}
            </div>
          );
        })}

        <button
          type="button"
          onClick={() => setVisibleCount((c) => c + LOAD_MORE_STEP)}
          className="w-full mt-2 py-2 rounded-lg text-[11px] surface-inset hover-bg-soft max-md:min-h-11 max-md:text-sm"
          style={{ color: 'var(--text-secondary)' }}
        >
          加载更早 {LOAD_MORE_STEP} 周
        </button>
      </div>
    </aside>
  );
}
