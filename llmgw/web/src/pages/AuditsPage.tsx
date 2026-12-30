// GW 操作审计：只读展示 llm_gateway.llmgw_operation_audits，默认隐藏系统会话巡检噪音，支持每栏点击即筛选与右侧抽屉详情。
import { useEffect, useMemo, useState } from 'react';
import { useSearchParams } from 'react-router-dom';
import { SlidersHorizontal, X } from 'lucide-react';
import { getOperationAudits } from '@/lib/api';
import type { OperationAuditItem, OperationAuditsData } from '@/lib/types';
import { Button, SectionLoader } from '@/components/ui';
import { Dot, Seg } from '@/components/a3/kit';
import { MobileBottomSheet } from '@/components/a3/MobileBottomSheet';
import {
  AuditDetailDrawer,
  auditActionLabel,
  auditTargetTypeLabel,
  formatAuditTime,
} from '@/components/a3/AuditDetailDrawer';
import './AuditsPage.css';
import { TOOLBAR_CONTROL } from '@/lib/typography';

const PAGE_SIZE = 50;
const SINCE_OPTIONS = [
  { label: '全部时间', value: '' },
  { label: '最近 1 小时', value: '1' },
  { label: '最近 24 小时', value: '24' },
  { label: '最近 7 天', value: '168' },
];

export function AuditsPage() {
  const [searchParams] = useSearchParams();
  const [data, setData] = useState<OperationAuditsData | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [page, setPage] = useState(() => Math.max(1, Number(searchParams.get('page') || '1') || 1));
  const [includeSystem, setIncludeSystem] = useState(() => searchParams.get('includeSystem') === 'true');
  const [action, setAction] = useState(() => searchParams.get('action') || '');
  const [targetType, setTargetType] = useState(() => searchParams.get('targetType') || '');
  const [actor, setActor] = useState(() => searchParams.get('actor') || '');
  const [success, setSuccess] = useState(() => searchParams.get('success') || '');
  const [search, setSearch] = useState(() => searchParams.get('search') || '');
  const [sinceHours, setSinceHours] = useState(() => searchParams.get('sinceHours') || '');
  const [refresh, setRefresh] = useState(0);
  const [selectedItem, setSelectedItem] = useState<OperationAuditItem | null>(null);
  const [mobileFiltersOpen, setMobileFiltersOpen] = useState(false);
  const [desktopFiltersOpen, setDesktopFiltersOpen] = useState(false);

  const activeFilters = useMemo(() => {
    const list: Array<{ key: string; label: string; valueText: string; clear: () => void }> = [];
    if (action) list.push({ key: 'action', label: '动作', valueText: auditActionLabel(action), clear: () => { setPage(1); setAction(''); } });
    if (targetType) list.push({ key: 'targetType', label: '对象', valueText: auditTargetTypeLabel(targetType), clear: () => { setPage(1); setTargetType(''); } });
    if (actor) list.push({ key: 'actor', label: '操作者', valueText: actor, clear: () => { setPage(1); setActor(''); } });
    if (success) list.push({ key: 'success', label: '结果', valueText: success === 'true' ? '成功' : '失败', clear: () => { setPage(1); setSuccess(''); } });
    if (sinceHours) {
      const label = SINCE_OPTIONS.find((x) => x.value === sinceHours)?.label || `最近 ${sinceHours} 小时`;
      list.push({ key: 'sinceHours', label: '时间', valueText: label, clear: () => { setPage(1); setSinceHours(''); } });
    }
    return list;
  }, [action, targetType, actor, success, sinceHours]);

  const activeFilterCount = activeFilters.length;

  useEffect(() => {
    let alive = true;
    setData(null);
    setError(null);
    getOperationAudits({
      page,
      pageSize: PAGE_SIZE,
      action: action || undefined,
      targetType: targetType || undefined,
      actor: actor || undefined,
      success: success === '' ? undefined : success === 'true',
      search: search || undefined,
      sinceHours: sinceHours ? Number(sinceHours) : undefined,
      includeSystem,
    }).then((res) => {
      if (!alive) return;
      if (res.success) setData(res.data);
      else setError(res.error?.message || '加载失败');
    }).catch(() => { if (alive) setError('连接失败，请重试。'); });
    return () => {
      alive = false;
    };
  }, [page, action, targetType, actor, success, search, sinceHours, includeSystem, refresh]);

  const pages = useMemo(() => Math.max(1, Math.ceil((data?.total ?? 0) / PAGE_SIZE)), [data?.total]);
  const configTotal = data?.configTotal ?? (includeSystem ? undefined : data?.total);
  const allTotal = data && data.configTotal != null && data.systemTotal != null
    ? data.configTotal + data.systemTotal
    : (includeSystem ? data?.total : undefined);

  const clearAllFilters = () => {
    setPage(1);
    setAction('');
    setTargetType('');
    setActor('');
    setSuccess('');
    setSinceHours('');
    setSearch('');
  };

  return (
    <div className="lg-audits-shell" data-a3="audits-page">
      <header className="lg-page-heading">
        <div>
          <h1>操作审计</h1>
          <p>点击表中任意动作、对象、操作者或结果可直接筛选，点整行在右侧查看变更详情。</p>
          <details><summary>记录与隐私范围</summary><p>请求内容和提示词正文不会出现在这里；提示词策略只记录策略 id、版本和 hash，其他配置只展示排查所需的状态差异。</p></details>
        </div>
      </header>

      <div className="lg-audits-toolbar">
        <Seg
          label="审计范围"
          testid="audits-scope-seg"
          value={includeSystem ? 'all' : 'config'}
          onChange={(v) => {
            setPage(1);
            setIncludeSystem(v === 'all');
          }}
          items={[
            { key: 'config', label: '配置与人工变更', n: configTotal },
            { key: 'all', label: '全部含系统巡检', n: allTotal },
          ]}
        />
        <input
          aria-label="搜索审计记录"
          value={search}
          onChange={(e) => {
            setPage(1);
            setSearch(e.target.value);
          }}
          placeholder="搜索动作、对象或操作者"
          className="lg-audits-search"
          style={selectStyle}
        />
        <button
          type="button"
          className="lg-mobile-filter-trigger"
          data-a3="audits-mobile-filter"
          onClick={() => setMobileFiltersOpen(true)}
        >
          <SlidersHorizontal size={15} aria-hidden="true" />
          <span>筛选</span>
          {activeFilterCount > 0 ? <span className="lg-mobile-filter-badge">{activeFilterCount}</span> : null}
        </button>
        <div className="lg-audits-desktop-filters">
          <select aria-label="审计时间范围" value={sinceHours} onChange={(e) => { setPage(1); setSinceHours(e.target.value); }} style={selectStyle}>
            {SINCE_OPTIONS.map((x) => <option key={x.value || 'all'} value={x.value}>{x.label}</option>)}
          </select>
          <button
            type="button"
            className={`lg-audits-desktop-filter-btn${desktopFiltersOpen || activeFilterCount > 0 ? ' is-active' : ''}`}
            data-a3="audits-desktop-filter"
            aria-expanded={desktopFiltersOpen}
            onClick={() => setDesktopFiltersOpen((v) => !v)}
          >
            <SlidersHorizontal size={14} aria-hidden="true" />
            <span>筛选</span>
            {activeFilterCount > 0 ? <span className="lg-mobile-filter-badge">{activeFilterCount}</span> : null}
          </button>
        </div>
        <span className="lg-audits-count">
          {data ? `共 ${data.total} 条` : error ? '读取失败' : '加载中'}
        </span>
      </div>

      {desktopFiltersOpen ? (
        <div className="lg-audits-desktop-panel" data-a3="audits-desktop-filter-panel">
          <FilterSelect label="全部动作" value={action} options={data?.actions ?? []} format={auditActionLabel} onChange={(v) => { setPage(1); setAction(v); }} />
          <FilterSelect label="全部对象" value={targetType} options={data?.targetTypes ?? []} format={auditTargetTypeLabel} onChange={(v) => { setPage(1); setTargetType(v); }} />
          <FilterSelect label="全部操作者" value={actor} options={data?.actors ?? []} onChange={(v) => { setPage(1); setActor(v); }} />
          <select aria-label="执行结果" value={success} onChange={(e) => { setPage(1); setSuccess(e.target.value); }} style={selectStyle}>
            <option value="">全部结果</option>
            <option value="true">成功</option>
            <option value="false">失败</option>
          </select>
          {activeFilterCount > 0 ? (
            <button type="button" className="a3-link a3-small" onClick={clearAllFilters}>
              重置筛选
            </button>
          ) : null}
        </div>
      ) : null}

      {activeFilterCount > 0 ? (
        <div className="lg-audit-chips" data-a3="audits-active-chips">
          {activeFilters.map((f) => (
            <span key={f.key} className="lg-audit-chip">
              <span>{f.label}：{f.valueText}</span>
              <button type="button" aria-label={`移除${f.label}筛选`} onClick={f.clear}>
                <X size={12} aria-hidden="true" />
              </button>
            </span>
          ))}
          <button type="button" className="a3-link a3-small" onClick={clearAllFilters}>
            清除全部
          </button>
        </div>
      ) : null}

      <MobileBottomSheet
        open={mobileFiltersOpen}
        onClose={() => setMobileFiltersOpen(false)}
        title="筛选操作审计"
        testid="audits-filter-sheet"
      >
        <div style={{ display: 'grid', gap: 10 }}>
          <FilterSelect label="全部动作" value={action} options={data?.actions ?? []} format={auditActionLabel} onChange={(v) => { setPage(1); setAction(v); }} />
          <FilterSelect label="全部对象" value={targetType} options={data?.targetTypes ?? []} format={auditTargetTypeLabel} onChange={(v) => { setPage(1); setTargetType(v); }} />
          <FilterSelect label="全部操作者" value={actor} options={data?.actors ?? []} onChange={(v) => { setPage(1); setActor(v); }} />
          <select aria-label="手机端执行结果" value={success} onChange={(e) => { setPage(1); setSuccess(e.target.value); }} style={selectStyle}>
            <option value="">全部结果</option>
            <option value="true">成功</option>
            <option value="false">失败</option>
          </select>
          <select aria-label="手机端审计时间范围" value={sinceHours} onChange={(e) => { setPage(1); setSinceHours(e.target.value); }} style={selectStyle}>
            {SINCE_OPTIONS.map((x) => <option key={x.value || 'all'} value={x.value}>{x.label}</option>)}
          </select>
          <div style={{ display: 'flex', gap: 8, paddingTop: 4 }}>
            {activeFilterCount > 0 ? (
              <Button variant="ghost" onClick={clearAllFilters}>清除筛选</Button>
            ) : null}
            <Button variant="primary" style={{ flex: 1 }} onClick={() => setMobileFiltersOpen(false)}>完成</Button>
          </div>
        </div>
      </MobileBottomSheet>

      {error ? (
        <div role="alert">{error} <Button variant="ghost" onClick={() => setRefresh((value) => value + 1)}>重新读取</Button></div>
      ) : !data ? (
        <SectionLoader text="正在加载操作审计…" />
      ) : data.items.length === 0 ? (
        <div className="lg-audits-empty">
          <span>
            {activeFilterCount > 0 || search.trim().length > 0
              ? '当前筛选条件下暂无匹配的操作审计记录'
              : includeSystem
                ? '暂无匹配的操作审计记录'
                : '当前范围内暂无人工与配置变更'}
          </span>
          {activeFilterCount > 0 || search.trim().length > 0 ? (
            <button type="button" className="a3-link is-accent" onClick={clearAllFilters}>
              清除筛选条件
            </button>
          ) : !includeSystem ? (
            <button type="button" className="a3-link is-accent" onClick={() => { setPage(1); setIncludeSystem(true); }}>
              查看含系统巡检的全部记录
            </button>
          ) : null}
        </div>
      ) : (
        <div className="lg-audits-list-wrap">
          <table className="a3-table lg-audits-desktop">
            <colgroup>
              <col style={{ width: '16%' }} />
              <col style={{ width: '24%' }} />
              <col style={{ width: '28%' }} />
              <col style={{ width: '13%' }} />
              <col style={{ width: '10%' }} />
              <col style={{ width: '9%' }} />
            </colgroup>
            <thead>
              <tr>
                <th>时间</th>
                <th>动作</th>
                <th>影响对象</th>
                <th>操作者</th>
                <th>结果</th>
                <th className="a3-r">详情</th>
              </tr>
            </thead>
            <tbody>
              {data.items.map((item) => {
                const selected = selectedItem?.id === item.id;
                return (
                  <tr
                    key={item.id}
                    className={`a3-row${selected ? ' is-open' : ''}`}
                    data-a3="audit-row"
                    onClick={() => setSelectedItem(item)}
                  >
                    <td className="a3-mono a3-t3" style={{ whiteSpace: 'nowrap' }}>{formatAuditTime(item.createdAt)}</td>
                    <td>
                      <button
                        type="button"
                        className="lg-audit-cell-btn"
                        title="点击按此动作筛选"
                        onClick={(e) => {
                          e.stopPropagation();
                          if (!item.action) return;
                          setPage(1);
                          setAction(item.action);
                        }}
                      >
                        <strong>{auditActionLabel(item.action)}</strong>
                        {item.action && auditActionLabel(item.action) !== item.action ? (
                          <small className="a3-mono">{item.action}</small>
                        ) : null}
                      </button>
                    </td>
                    <td>
                      <button
                        type="button"
                        className="lg-audit-cell-btn"
                        title="点击按此类对象筛选"
                        onClick={(e) => {
                          e.stopPropagation();
                          if (!item.targetType) return;
                          setPage(1);
                          setTargetType(item.targetType);
                        }}
                      >
                        <span>{item.targetName || item.targetId || '未记录对象'}</span>
                        <small>{auditTargetTypeLabel(item.targetType)}</small>
                      </button>
                    </td>
                    <td>
                      <button
                        type="button"
                        className="lg-audit-cell-btn is-inline"
                        title="点击按此操作者筛选"
                        onClick={(e) => {
                          e.stopPropagation();
                          if (!item.actorUsername) return;
                          setPage(1);
                          setActor(item.actorUsername);
                        }}
                      >
                        {item.actorUsername || item.actorUserId || '—'}
                      </button>
                    </td>
                    <td>
                      <button
                        type="button"
                        className="lg-audit-cell-btn is-inline"
                        title="点击按执行结果筛选"
                        onClick={(e) => {
                          e.stopPropagation();
                          setPage(1);
                          setSuccess(item.success ? 'true' : 'false');
                        }}
                      >
                        <Dot tone={item.success ? 'ok' : 'err'} />
                        <span className={item.success ? '' : 'a3-err'}>{item.success ? '成功' : '失败'}</span>
                      </button>
                    </td>
                    <td className="a3-r" style={{ whiteSpace: 'nowrap' }}>
                      <button
                        type="button"
                        className={`a3-link${selected ? ' is-accent' : ''}`}
                        data-a3="audit-open-detail"
                        onClick={(e) => {
                          e.stopPropagation();
                          setSelectedItem(item);
                        }}
                      >
                        详情
                      </button>
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>

          <div className="lg-audits-mobile">
            {data.items.map((item) => (
              <article key={item.id} onClick={() => setSelectedItem(item)}>
                <div className="lg-audit-mobile-heading">
                  <strong>{auditActionLabel(item.action)}</strong>
                  <span className="a3-st a3-small">
                    <Dot tone={item.success ? 'ok' : 'err'} />
                    <span className={item.success ? '' : 'a3-err'}>{item.success ? '成功' : '失败'}</span>
                  </span>
                </div>
                <div>{item.targetName || item.targetId || auditTargetTypeLabel(item.targetType)}</div>
                <div className="lg-audit-mobile-meta">
                  {item.actorUsername || item.actorUserId || '系统'} · {formatAuditTime(item.createdAt)}
                </div>
                <button type="button" onClick={(e) => { e.stopPropagation(); setSelectedItem(item); }}>
                  查看变更详情
                </button>
              </article>
            ))}
          </div>
        </div>
      )}

      {pages > 1 ? (
        <div className="lg-audits-pager">
          <Button size="sm" variant="ghost" disabled={page <= 1} onClick={() => setPage((p) => Math.max(1, p - 1))}>上一页</Button>
          <span className="a3-num a3-t3 a3-small">{page} / {pages}</span>
          <Button size="sm" variant="ghost" disabled={page >= pages} onClick={() => setPage((p) => Math.min(pages, p + 1))}>下一页</Button>
        </div>
      ) : null}

      {selectedItem ? (
        <AuditDetailDrawer
          item={selectedItem}
          onClose={() => setSelectedItem(null)}
          onFilterAction={(v) => { setPage(1); setAction(v); }}
          onFilterTargetType={(v) => { setPage(1); setTargetType(v); }}
          onFilterActor={(v) => { setPage(1); setActor(v); }}
        />
      ) : null}
    </div>
  );
}

function FilterSelect({
  label,
  value,
  options,
  format,
  onChange,
}: {
  label: string;
  value: string;
  options: string[];
  format?: (v: string) => string;
  onChange: (value: string) => void;
}) {
  // 确保 URL 或点表单元格传入的已选值不在元数据列表里时仍可正常回显选中态；
  // 多个不同原始编码映射到同一中文名时（如 logical_model.create 与 logical-model.create），
  // 追加括号原始编码区分，避免下拉中出现同名重复选项导致漏选别名记录。
  const mergedOptions = value && !options.includes(value) ? [value, ...options] : options;
  const labelCounts = new Map<string, number>();
  if (format) {
    for (const x of mergedOptions) {
      const text = format(x);
      labelCounts.set(text, (labelCounts.get(text) ?? 0) + 1);
    }
  }
  return (
    <select aria-label={label} value={value} onChange={(e) => onChange(e.target.value)} style={selectStyle}>
      <option value="">{label}</option>
      {mergedOptions.map((x) => {
        const text = format ? format(x) : x;
        const display = format && (labelCounts.get(text) ?? 0) > 1 && text !== x ? `${text} (${x})` : text;
        return <option key={x} value={x}>{display}</option>;
      })}
    </select>
  );
}

const selectStyle: React.CSSProperties = TOOLBAR_CONTROL;
