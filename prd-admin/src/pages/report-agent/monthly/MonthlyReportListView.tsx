import { useCallback, useEffect, useMemo, useState } from 'react';
import { useIsMobile } from '@/hooks/useBreakpoint';
import { ReportChoice, ReportCreate } from '../components/MobileReportControls';
import { useNavigate } from 'react-router-dom';
import { CalendarRange, FilePlus2, Link2, Users, ArrowRight, Trash2, Pencil } from 'lucide-react';
import { GlassCard } from '@/components/design/GlassCard';
import { Button } from '@/components/design/Button';
import { MapSectionLoader, MapSpinner } from '@/components/ui/VideoLoader';
import { toast } from '@/lib/toast';
import { createMonthlyReport, deleteMonthlyReport, listMonthlyReports } from '@/services';
import { useReportAgentStore } from '@/stores/reportAgentStore';
import type { MonthlyReport } from '@/services/contracts/reportAgentMonthly';
import { currentYearMonth, formatYearMonth, getMonthlyStatusMeta, recentMonths } from './monthlyMeta';
import { MonthlyTeamView } from './MonthlyTeamView';

/** 打开一份月报：自己的草稿进编辑页，其余进详情页（详情页有评论与点赞） */
export function monthlyReportPath(report: Pick<MonthlyReport, 'id' | 'status'>, viewerIsOwner: boolean) {
  return viewerIsOwner && report.status === 'draft'
    ? `/report-agent/monthly/${report.id}/edit`
    : `/report-agent/monthly/${report.id}`;
}

type ViewMode = 'mine' | 'team';

export function MonthlyReportListView() {
  const navigate = useNavigate();
  const mobile = useIsMobile();
  const [failed, setFailed] = useState(false);
  const teams = useReportAgentStore((s) => s.teams);
  const myTeams = useMemo(() => teams.filter((t) => !!t.myRole), [teams]);
  const managedTeams = useMemo(
    () => myTeams.filter((t) => t.myRole === 'leader' || t.myRole === 'deputy'),
    [myTeams]
  );

  const months = useMemo(() => recentMonths(12), []);
  const [mode, setMode] = useState<ViewMode>('mine');
  const [teamId, setTeamId] = useState<string>('');
  const [ym, setYm] = useState(currentYearMonth);
  const [items, setItems] = useState<MonthlyReport[] | null>(null);
  const [creating, setCreating] = useState(false);
  const [deletingId, setDeletingId] = useState<string | null>(null);

  useEffect(() => {
    if (!myTeams.some(team => team.id === teamId)) setTeamId(myTeams[0]?.id ?? '');
  }, [myTeams, teamId]);

  const load = useCallback(async () => {
    const res = await listMonthlyReports({ scope: 'my' });
    setFailed(!res.success || !res.data);
    if (res.success && res.data) setItems(res.data.items);
    else {
      setItems([]);
      toast.error(res.error?.message || '月报列表加载失败');
    }
  }, []);

  useEffect(() => {
    void load();
  }, [load]);

  const existing = useMemo(
    () => items?.find((r) => r.teamId === teamId && r.year === ym.year && r.month === ym.month) ?? null,
    [items, teamId, ym]
  );

  const handlePrimary = async () => {
    if (existing) {
      navigate(monthlyReportPath(existing, true));
      return;
    }
    if (!teamId) {
      toast.error('你还没有加入任何团队，加入团队后才能写月报');
      return;
    }
    setCreating(true);
    const res = await createMonthlyReport({ teamId, year: ym.year, month: ym.month });
    setCreating(false);
    if (res.success && res.data) {
      navigate(`/report-agent/monthly/${res.data.report.id}/edit`);
    } else {
      toast.error(res.error?.message || '创建月报失败');
    }
  };

  const handleDelete = async (report: MonthlyReport) => {
    if (!window.confirm(`删除 ${formatYearMonth(report.year, report.month)}的月报草稿？删除后不能恢复。`)) return;
    setDeletingId(report.id);
    const res = await deleteMonthlyReport({ id: report.id });
    setDeletingId(null);
    if (res.success) {
      // 原地移除，不整页刷新
      setItems((prev) => prev?.filter((r) => r.id !== report.id) ?? prev);
      toast.success('草稿已删除');
    } else {
      toast.error(res.error?.message || '删除失败');
    }
  };

  const primaryLabel = existing
    ? existing.status === 'draft'
      ? `继续编辑 ${ym.month} 月月报`
      : `查看 ${ym.month} 月月报`
    : `写 ${ym.month} 月月报`;

  if (mobile) {
    const team = myTeams.find(t => t.id === teamId);
    const month = `${ym.year} 年 ${ym.month} 月`;
    const canCreate = !!team && !creating && items !== null && !failed;
    const history = items?.filter(report => report.id !== existing?.id) ?? [];
    const scope = managedTeams.length ? (
      <ReportChoice title="月报范围" className="shrink-0 text-[15px]! font-semibold text-token-primary" value={mode}
        items={[{ key: 'mine', label: '我的月报' }, { key: 'team', label: '团队月报' }]}
        onChange={key => setMode(key as ViewMode)} />
    ) : null;
    const row = (report: MonthlyReport) => (
      <MonthlyReportCard key={report.id} report={report} deleting={deletingId === report.id}
        onOpen={() => navigate(monthlyReportPath(report, true))}
        onEdit={() => navigate(`/report-agent/monthly/${report.id}/edit`)}
        onDelete={() => void handleDelete(report)} />
    );
    return (
      <div className="flex h-full min-h-0 flex-col px-2" data-testid="monthly-report-list">
        {mode === 'team' && managedTeams.length ? <MonthlyTeamView managedTeams={managedTeams} scope={scope}
          period={ym} onPeriodChange={setYm} preferredTeamId={teamId} onTeamChange={setTeamId} /> : (
          <>
            <div className="flex shrink-0 items-center gap-3">
              {scope}
              {team && (myTeams.length > 1 ? (
                <ReportChoice title="选择团队" value={teamId} onChange={setTeamId}
                  items={myTeams.map(t => ({ key: t.id, label: t.name }))} className="text-token-secondary" />
              ) : <span className="truncate text-sm text-token-secondary">{team.name}</span>)}
              <ReportChoice title="选择月份" value={`${ym.year}-${ym.month}`} className="ml-auto shrink-0 text-token-secondary"
                items={months.map(m => ({ key: `${m.year}-${m.month}`, label: formatYearMonth(m.year, m.month) }))}
                onChange={key => {
                  const [year, month] = key.split('-').map(Number);
                  setYm({ year, month });
                }}>{ym.year}年{ym.month}月</ReportChoice>
            </div>
            {team && !existing && <ReportCreate label={primaryLabel} context={`${month} · ${team.name}`} onCreate={handlePrimary} disabled={!canCreate} />}
            {items === null ? <MapSectionLoader text="正在加载月报…" /> : failed ? (
              <button type="button" className="min-h-11 text-sm text-token-secondary" onClick={() => void load()}>未能读取月报，点此重试</button>
            ) : (
              <div key={teamId + month} className="min-h-0 flex-1 overflow-y-auto overscroll-contain pb-6">
                {existing ? row(existing) : (
                  <div className={`flex flex-col items-center justify-center gap-2 text-center ${history.length ? 'py-6' : 'min-h-[70%]'}`}>
                    <CalendarRange size={28} strokeWidth={1.5} className="mb-2 text-token-muted" aria-hidden />
                    <h3 className="text-[18px] font-semibold text-token-primary">{team ? `${ym.month} 月还没有月报` : '还没有加入团队'}</h3>
                    <p className="text-sm text-token-secondary">{team ? `从 ${ym.month} 月的周报整理工作成果` : '加入团队后即可撰写月报'}</p>
                    {team && <Button variant="primary" size="sm" disabled={!canCreate} onClick={handlePrimary}
                      className="mt-2 min-h-11 gap-1.5 px-4! text-sm shadow-none!">
                      {creating ? <MapSpinner size={16} /> : <Pencil size={15} />} {creating ? '正在创建' : primaryLabel}
                    </Button>}
                  </div>
                )}
                {history.length > 0 && <><h3 className="mt-4 text-sm font-semibold text-token-secondary">其他月报</h3>{history.map(row)}</>}
              </div>
            )}
          </>
        )}
      </div>
    );
  }

  const selectStyle: React.CSSProperties = {
    background: 'var(--bg-secondary)',
    color: 'var(--text-primary)',
    border: '1px solid var(--border-primary)',
  };

  return (
    <div className="h-full min-h-0 flex flex-col gap-4" data-testid="monthly-report-list">
      <GlassCard variant="subtle" className="px-4 py-3 shrink-0 max-md:p-0!">
        <div className="flex items-center gap-2 overflow-x-auto max-md:flex-wrap max-md:overflow-visible max-md:[&>select]:min-h-10 max-md:[&>button]:min-h-10">
          <CalendarRange size={16} className="shrink-0 max-md:hidden" style={{ color: 'var(--text-secondary)' }} />
          <span className="text-[14px] font-semibold shrink-0 whitespace-nowrap max-md:hidden" style={{ color: 'var(--text-primary)' }}>
            月报
          </span>
          {managedTeams.length > 0 && (
            <div className="flex items-center rounded-lg p-0.5 shrink-0 max-md:w-full" style={{ background: 'var(--bg-secondary)' }}>
              {(['mine', 'team'] as ViewMode[]).map((m) => (
                <button
                  key={m}
                  type="button"
                  className="px-2.5 py-1 text-[12px] rounded-md whitespace-nowrap max-md:min-h-9 max-md:flex-1"
                  style={{
                    background: mode === m ? 'var(--bg-elevated)' : 'transparent',
                    color: mode === m ? 'var(--text-primary)' : 'var(--text-muted)',
                    fontWeight: mode === m ? 600 : 400,
                  }}
                  onClick={() => setMode(m)}
                >
                  {m === 'mine' ? '我的月报' : '团队月报'}
                </button>
              ))}
            </div>
          )}
          <div className="flex-1 max-md:hidden" />
          {mode === 'mine' && (
            <>
              {myTeams.length > 1 && (
                <select
                  className="text-[12px] px-2 py-1.5 rounded-lg shrink-0 max-md:min-w-0 max-md:w-full"
                  style={selectStyle}
                  value={teamId}
                  onChange={(e) => setTeamId(e.target.value)}
                  aria-label="选择团队"
                >
                  {myTeams.map((t) => <option key={t.id} value={t.id}>{t.name}</option>)}
                </select>
              )}
              <select
                className="text-[12px] px-2 py-1.5 rounded-lg shrink-0 max-md:flex-1 max-md:min-w-0"
                style={selectStyle}
                value={`${ym.year}-${ym.month}`}
                onChange={(e) => {
                  const [y, m] = e.target.value.split('-').map(Number);
                  setYm({ year: y, month: m });
                }}
                aria-label="选择月份"
              >
                {months.map((m) => (
                  <option key={`${m.year}-${m.month}`} value={`${m.year}-${m.month}`}>{formatYearMonth(m.year, m.month)}</option>
                ))}
              </select>
              <Button variant="primary" size="sm" onClick={handlePrimary} disabled={creating || myTeams.length === 0}>
                {creating ? <MapSpinner size={13} /> : existing ? <ArrowRight size={13} /> : <FilePlus2 size={13} />}
                <span className="whitespace-nowrap">{primaryLabel}</span>
              </Button>
            </>
          )}
        </div>
      </GlassCard>

      {mode === 'team' ? (
        <MonthlyTeamView managedTeams={managedTeams} />
      ) : items === null ? (
        <MapSectionLoader text="正在加载月报…" />
      ) : items.length === 0 ? (
        <GlassCard variant="subtle" className="flex-1 min-h-0 flex flex-col items-center justify-center gap-3 px-6 py-10 text-center max-md:min-h-fit max-md:py-5">
          <CalendarRange size={28} style={{ color: 'var(--text-muted)' }} />
          <div className="text-[15px] font-semibold max-md:text-base" style={{ color: 'var(--text-primary)' }}>还没有写过月报</div>
          <div className="text-[12px] max-w-[420px] leading-relaxed" style={{ color: 'var(--text-muted)' }}>
            月报分四章：本月工作成果（可直接勾选这个月的周报）、问题与对策、本月印象最深刻的伙伴、对上级/团队/公司的建议。只有第一章必填。
          </div>
          <Button variant="primary" size="sm" className={myTeams.length ? 'max-md:hidden' : undefined} onClick={handlePrimary} disabled={creating || myTeams.length === 0}>
            {creating ? <MapSpinner size={13} /> : <FilePlus2 size={13} />}
            {myTeams.length === 0 ? '加入团队后才能写月报' : primaryLabel}
          </Button>
        </GlassCard>
      ) : (
        <div className="flex-1 min-h-0 overflow-y-auto" style={{ overscrollBehavior: 'contain' }}>
          <div className="grid gap-3" style={{ gridTemplateColumns: 'repeat(auto-fill, minmax(260px, 1fr))' }}>
            {items.map((r) => (
              <MonthlyReportCard
                key={r.id}
                report={r}
                deleting={deletingId === r.id}
                onOpen={() => navigate(monthlyReportPath(r, true))}
                onEdit={() => navigate(`/report-agent/monthly/${r.id}/edit`)}
                onDelete={() => void handleDelete(r)}
              />
            ))}
          </div>
        </div>
      )}
    </div>
  );
}

function MonthlyReportCard({
  report,
  deleting,
  onOpen,
  onEdit,
  onDelete,
}: {
  report: MonthlyReport;
  deleting: boolean;
  onOpen: () => void;
  onEdit: () => void;
  onDelete: () => void;
}) {
  const meta = getMonthlyStatusMeta(report.status);
  const isDraft = report.status === 'draft';
  return (
    <div
      role="button"
      tabIndex={0}
      onClick={onOpen}
      onKeyDown={(e) => {
        if (e.key === 'Enter') onOpen();
      }}
      className="group text-left rounded-xl p-4 flex flex-col gap-3 transition-colors hover-bg-soft cursor-pointer max-md:bg-transparent! max-md:border-0! max-md:px-0 max-md:min-h-0! max-md:gap-2 max-md:[&_button]:min-h-11"
      style={{ background: 'var(--bg-card)', border: '1px solid var(--border-primary)', minHeight: 148 }}
      data-testid="monthly-report-card"
    >
      <div className="flex items-start justify-between gap-2">
        <div className="min-w-0">
          <div className="text-[15px] font-semibold" style={{ color: 'var(--text-primary)' }}>
            {formatYearMonth(report.year, report.month)}
          </div>
          <div className="text-[12px] mt-0.5 truncate max-md:text-sm" style={{ color: 'var(--text-muted)' }}>{report.teamName}</div>
        </div>
        <span
          className="text-[11px] px-2 py-0.5 rounded-full shrink-0 whitespace-nowrap max-md:border-0! max-md:bg-transparent! max-md:text-sm max-md:text-[var(--text-secondary)]! max-md:font-medium"
          style={{ color: meta.color, background: meta.bg, border: `1px solid ${meta.border}` }}
        >
          {meta.label}
        </span>
      </div>
      <div className="text-[12px] leading-relaxed line-clamp-2 max-md:text-[15px]" style={{ color: 'var(--text-secondary)' }}>
        {report.achievementsText?.trim() || (report.weeklyLinks.length > 0 ? '本月成果见关联的周报' : '还没有填写本月成果')}
      </div>
      <div className="mt-auto flex items-center gap-3 text-[11px] max-md:text-[13px] max-md:flex-wrap" style={{ color: 'var(--text-muted)' }}>
        <span className="inline-flex items-center gap-1"><Link2 size={11} /> {report.weeklyLinks.length} 份周报</span>
        {report.partners.length > 0 && (
          <span className="inline-flex items-center gap-1"><Users size={11} /> {report.partners.length} 位伙伴</span>
        )}
        <span className="ml-auto">{new Date(report.updatedAt).toLocaleDateString('zh-CN')}</span>
      </div>
      {isDraft && (
        // 提交前可以修改、删除；已提交的月报不能删
        <div className="flex items-center gap-1.5 -mb-1" onClick={(e) => e.stopPropagation()}>
          <Button variant="ghost" size="sm" onClick={onEdit}>
            <Pencil size={12} /> 修改
          </Button>
          <Button variant="ghost" size="sm" onClick={onDelete} disabled={deleting} data-testid="monthly-card-delete">
            {deleting ? <MapSpinner size={12} /> : <Trash2 size={12} />} 删除
          </Button>
        </div>
      )}
    </div>
  );
}
