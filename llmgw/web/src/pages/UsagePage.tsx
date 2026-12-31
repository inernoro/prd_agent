// 财务与双层治理：平台级治理（硬限制/供应方额度/全量密钥全景/对账）+ 用户与团队级治理（团队预算/密钥申请审批/团队 MCP 接入）。
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { ArrowRight, Check, CheckCircle2, CircleDollarSign, Copy, FileSearch, Plus, X } from 'lucide-react';
import { createPortal } from 'react-dom';
import { Link, useLocation } from 'react-router-dom';
import { buildLogRequestHref } from '@/lib/logNavigation';
import { getCostReconciliations, getLogsSummary, getTenantGovernance, importCostReconciliation, updateTenantGovernance } from '@/lib/api';
import {
  createTeamKeyRequest,
  getPlatformGovernance,
  getTeamGovernance,
  reviewTeamKeyRequest,
  updateTeamBudget,
  type PlatformGovernanceResponse,
  type ReviewTeamKeyResponse,
  type TeamGovernanceResponse,
} from '@/lib/platformOpsApi';
import type { CostReconciliationItem, CostReconciliationSummary, LogsSummaryData, TenantGovernanceData } from '@/lib/types';
import { Button, InlineAlert, ReadOnlyNotice } from '@/components/ui';
import { Seg, Tag } from '@/components/a3/kit';
import { TableSkeleton } from '@/components/a3/PageSkeleton';
import { MobileBottomSheet } from '@/components/a3/MobileBottomSheet';
import { DetailsBlock, FormGrid, HelpPopover, PageBody, PageHeader, PageShell, Prose, TutorialLink } from '@/components/PageShell';
import { QuickPricingFillPanel } from '@/components/a3/QuickPricingFillPanel';
import { fmtCost, fmtCompact, fmtShortTime } from '@/lib/logsHelpers';
import { useAuth } from '@/lib/auth';
import { useDialogFocus } from '@/lib/useDialogFocus';
import { canUseCapability } from '@/lib/access';
import { GAP } from '@/lib/surface';
import { FIELD_INPUT, FIELD_LABEL, SECTION_TITLE } from '@/lib/typography';
import './UsagePage.css';

function riskFlagLabel(flag: string): string {
  switch (flag) {
    case 'wildcard_scope': return '通配范围';
    case 'key_mcp_enabled': return 'MCP';
    case 'over_budget': return '超预算';
    case 'high_spend': return '高消费';
    case 'no_expiry': return '无到期';
    case 'expiring_soon': return '将到期';
    case 'unused_30d': return '30天未用';
    default: return flag;
  }
}

export function UsagePage() {
  const { tenant } = useAuth();
  const location = useLocation();
  const isPlatformRole = tenant?.role === 'owner' || tenant?.role === 'admin' || tenant?.role === 'billing';
  const [govTab, setGovTab] = useState<'platform' | 'teams'>(() => {
    const q = new URLSearchParams(location.search).get('tab');
    if (q === 'teams') return 'teams';
    return isPlatformRole ? 'platform' : 'teams';
  });

  const [windowRange, setWindowRange] = useState(() => usageWindow(location.search));
  const restoredBillingAnchor = useRef('');
  const [returnNotice, setReturnNotice] = useState<string | null>(null);
  const [summary, setSummary] = useState<LogsSummaryData | null>(null);
  const [summaryLoading, setSummaryLoading] = useState(true);
  const [reconciliation, setReconciliation] = useState<CostReconciliationSummary | null>(null);
  const [governance, setGovernance] = useState<TenantGovernanceData | null>(null);
  const [governanceError, setGovernanceError] = useState<string | null>(null);
  const governanceRead = useRef(0);
  const [governanceUncertain, setGovernanceUncertain] = useState(false);
  const [governanceDraftNotice, setGovernanceDraftNotice] = useState<string | null>(null);
  const [governanceSavedAt, setGovernanceSavedAt] = useState<number | null>(null);
  const [governanceLoading, setGovernanceLoading] = useState(true);
  const [refresh, setRefresh] = useState(0);
  const [governanceSaving, setGovernanceSaving] = useState(false);
  const [monthlyBudget, setMonthlyBudget] = useState('');
  const [budgetReservation, setBudgetReservation] = useState('');
  const [tenantRateLimit, setTenantRateLimit] = useState('');
  const [reconciliationLoading, setReconciliationLoading] = useState(true);
  const reconciliationRead = useRef(0);
  const nextBillCheck = useRef(false);
  const [reconciliationError, setReconciliationError] = useState<string | null>(null);
  const [importResult, setImportResult] = useState<CostReconciliationItem | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [showImport, setShowImport] = useState(false);
  const [importError, setImportError] = useState<string | null>(null);
  const [importing, setImporting] = useState(false);
  const [importUncertain, setImportUncertain] = useState(false);
  const [importConfirmed, setImportConfirmed] = useState(false);
  const [importChecking, setImportChecking] = useState(false);
  const [importNotice, setImportNotice] = useState<string | null>(null);
  const importSubmission = useRef<Parameters<typeof importCostReconciliation>[0] | null>(null);
  const importDialog = useRef<HTMLElement>(null);
  useDialogFocus(importDialog, () => setShowImport(false), importing, '[data-import-billing]', showImport);

  // 平台级全景与团队级治理状态
  const [platformGov, setPlatformGov] = useState<PlatformGovernanceResponse | null>(null);
  const [keyFilterTeam, setKeyFilterTeam] = useState('');
  const [keyFilterStatus, setKeyFilterStatus] = useState('all');
  const [keyFilterRisk, setKeyFilterRisk] = useState('all');

  const [teamGov, setTeamGov] = useState<TeamGovernanceResponse | null>(null);
  const [teamGovError, setTeamGovError] = useState<string | null>(null);
  const [reqOpen, setReqOpen] = useState(false);
  const [reqTeamId, setReqTeamId] = useState('');
  const [reqPurpose, setReqPurpose] = useState('');
  const [reqBudget, setReqBudget] = useState('');
  const [reqRpm, setReqRpm] = useState('60');
  const [reqModels, setReqModels] = useState('');
  const [reqAllowMcp, setReqAllowMcp] = useState(true);
  const [reqSubmitting, setReqSubmitting] = useState(false);
  const [reqNotice, setReqNotice] = useState<{ tone: 'ok' | 'error'; text: string } | null>(null);
  const [reviewResult, setReviewResult] = useState<ReviewTeamKeyResponse | null>(null);
  const [budgetDrafts, setBudgetDrafts] = useState<Record<string, { budget: string; rpm: string }>>({});
  const [copiedMcp, setCopiedMcp] = useState<string | null>(null);

  const [provider, setProvider] = useState('');
  const [externalRecordId, setExternalRecordId] = useState('');
  const [providerRequestId, setProviderRequestId] = useState('');
  const [serviceKeyId, setServiceKeyId] = useState('');
  const [windowFrom, setWindowFrom] = useState('');
  const [windowTo, setWindowTo] = useState('');
  const [actualCost, setActualCost] = useState('');
  const [actualCurrency, setActualCurrency] = useState('USD');
  const [fxSnapshotId, setFxSnapshotId] = useState('');
  const [fxRate, setFxRate] = useState('');
  const canImportActual = canUseCapability(tenant?.role, 'configWrite');
  const canReadLogs = canUseCapability(tenant?.role, 'logsRead');

  useEffect(() => {
    if (showImport || !importResult) return;
    const receipt = document.getElementById(`billing-${importResult.id}`);
    receipt?.focus({ preventScroll: true }); receipt?.scrollIntoView?.({ block: 'nearest', behavior: 'smooth' });
  }, [showImport, importResult]);

  useEffect(() => {
    const marker = `${location.key}|${location.hash}`;
    if (!location.hash.startsWith('#billing-') || marker === restoredBillingAnchor.current || reconciliationLoading || !reconciliation || reconciliationError) return;
    let id: string;
    try { id = decodeURIComponent(location.hash.slice('#billing-'.length)); } catch { return; }
    if (!id || id.length > 256 || /[\u0000-\u001f]/.test(id)) return;
    restoredBillingAnchor.current = marker;
    const target = document.getElementById(`billing-${id}`);
    if (target) { target.focus({ preventScroll: true }); target.scrollIntoView?.({ block: 'nearest' }); }
    else setReturnNotice('刚才的账单不在当前时间范围最新500条可见记录中，请核对时间与权限范围。');
  }, [location.key, location.hash, reconciliationLoading, reconciliation, reconciliationError]);

  const loadGovernance = useCallback(async (preserveDraft = false) => {
    const seq = ++governanceRead.current;
    setGovernanceSavedAt(null);
    setGovernanceLoading(true); setGovernanceError(null);
    const res = await getTenantGovernance().catch(() => ({ success: false as const, data: null, error: { code: 'NETWORK_ERROR', message: '租户硬限制连接失败' } }));
    if (seq !== governanceRead.current) return;
    setGovernanceLoading(false);
    if (!res.success || !res.data) {
      setGovernanceError(res.error?.message || '租户硬限制读取失败');
      return;
    }
    setGovernance(res.data);
    setGovernanceUncertain(false);
    if (preserveDraft) { setGovernanceDraftNotice('已重新读取服务端限制。本次草稿仍保留，请核对后再保存。'); return; }
    setGovernanceDraftNotice(null);
    setMonthlyBudget(res.data.monthlyBudgetUsd != null ? String(res.data.monthlyBudgetUsd) : '');
    setBudgetReservation(res.data.budgetReservationUsd != null ? String(res.data.budgetReservationUsd) : '');
    setTenantRateLimit(res.data.rateLimitPerMinute != null ? String(res.data.rateLimitPerMinute) : '');
  }, [tenant?.id]);

  const loadPlatformGov = useCallback(async () => {
    if (!isPlatformRole) return;
    const res = await getPlatformGovernance().catch(() => null);
    if (res?.success && res.data) setPlatformGov(res.data);
  }, [isPlatformRole]);

  const loadTeamGov = useCallback(async () => {
    setTeamGovError(null);
    const res = await getTeamGovernance().catch(() => null);
    if (res?.success && res.data) {
      setTeamGov(res.data);
      setReqTeamId((curr) => curr || res.data!.teams[0]?.teamId || '');
      const drafts: Record<string, { budget: string; rpm: string }> = {};
      for (const t of res.data.teams) {
        drafts[t.teamId] = {
          budget: t.monthlyBudgetUsd != null ? String(t.monthlyBudgetUsd) : '',
          rpm: t.rateLimitPerMinute != null ? String(t.rateLimitPerMinute) : '',
        };
      }
      setBudgetDrafts(drafts);
    } else if (res && !res.success) {
      setTeamGovError(res.error?.message || '团队治理数据读取失败');
    }
  }, []);

  useEffect(() => { void loadGovernance(); return () => { ++governanceRead.current; }; }, [loadGovernance]);
  useEffect(() => { void loadPlatformGov(); }, [loadPlatformGov, refresh]);
  useEffect(() => {
    if (govTab === 'teams') void loadTeamGov();
  }, [govTab, loadTeamGov, refresh]);

  useEffect(() => {
    let active = true;
    const params = windowRange;
    setError(null); setSummaryLoading(true); setReconciliationLoading(true); setReconciliationError(null);
    getLogsSummary({ ...params, view: 'logical' }).catch(() => ({ success: false as const, data: null, error: { code: 'NETWORK_ERROR', message: '业务用量读取中断' } })).then((res) => {
      if (!active) return;
      setSummaryLoading(false);
      if (res.success && res.data) setSummary(res.data);
      else setError(res.error?.message || '业务用量响应不完整');
    });
    const billSeq = ++reconciliationRead.current;
    const checkSubmitted = nextBillCheck.current; nextBillCheck.current = false;
    setImportChecking(checkSubmitted);
    getCostReconciliations(params).catch(err => ({ success: false as const, data: null, error: { code: 'NETWORK_ERROR', message: err instanceof Error ? err.message : '供应商账单读取中断' } })).then((res) => {
      if (!active || billSeq !== reconciliationRead.current) return;
      if (res.success) {
        setReconciliation(res.data);
        if (checkSubmitted && importSubmission.current) {
          const match = res.data.items.find(item => importedBillMatches(item, importSubmission.current!));
          if (match) { setImportResult(match); setImportUncertain(false); setImportConfirmed(true); setImportError(null); setImportNotice('已找到与本次提交内容匹配的账单记录，请核对金额与关联请求。'); }
          else setImportError('当前近30天可见记录中尚未找到匹配账单，不能据此认定导入未生效。已保留提交内容，请核对供应商流水及账单范围，暂不重复导入。');
        }
      } else {
        setReconciliation(null); setReconciliationError(res.error.message || '供应商账单读取失败');
        if (checkSubmitted) setImportError('账单核对未完成，导入结果仍未确认。提交内容已保留，请稍后重新读取。');
      }
      setReconciliationLoading(false); setImportChecking(false);
    });
    return () => { active = false; };
  }, [refresh, windowRange]);

  const saveTenantGovernance = async () => {
    if (!governance || governanceUncertain || governanceLoading || governanceSaving || !canImportActual) return;
    setGovernanceSaving(true);
    setGovernanceSavedAt(null);
    setGovernanceDraftNotice(null);
    setGovernanceError(null);
    let res: Awaited<ReturnType<typeof updateTenantGovernance>>;
    try {
      res = await updateTenantGovernance({
        monthlyBudgetUsd: monthlyBudget ? Number(monthlyBudget) : null,
        budgetReservationUsd: budgetReservation ? Number(budgetReservation) : null,
        rateLimitPerMinute: tenantRateLimit ? Number(tenantRateLimit) : null,
      });
    } catch {
      res = { success: false, data: null, error: { code: 'NETWORK_ERROR', message: '保存响应读取中断' } };
    } finally { setGovernanceSaving(false); }
    if (!res.success) {
      const rejected = ['INVALID_INPUT', 'TENANT_NOT_FOUND', 'FORBIDDEN', 'UNAUTHORIZED'].includes(res.error.code);
      if (!rejected) {
        setGovernanceUncertain(true); setGovernance(null);
        setGovernanceError('保存结果未确认，服务端可能已更新。草稿已保留，请重新读取限制核对。');
      } else setGovernanceError(res.error.message || '租户硬限制保存被拒绝');
      return;
    }
    setGovernanceSavedAt(Date.now());
    setGovernance((current) => current ? {
      ...current,
      monthlyBudgetUsd: res.data.monthlyBudgetUsd,
      budgetReservationUsd: res.data.budgetReservationUsd,
      rateLimitPerMinute: res.data.rateLimitPerMinute,
    } : res.data);
  };

  const readImportedBill = (checkSubmitted = false) => {
    if (importChecking) return;
    nextBillCheck.current = checkSubmitted;
    setImportChecking(true); setReconciliationLoading(true); setReconciliationError(null);
    setWindowRange(usageWindow(''));
  };

  const openImport = () => {
    if (importConfirmed) {
      setImportConfirmed(false); setImportResult(null); setImportError(null); setImportNotice(null);
      setExternalRecordId(''); setProviderRequestId(''); setActualCost(''); importSubmission.current = null;
    }
    setShowImport(true);
  };
  const submitActual = async () => {
    if (importing || importUncertain || importConfirmed || !canImportActual) return;
    const payload: Parameters<typeof importCostReconciliation>[0] = {
      provider: provider.trim(), externalRecordId: externalRecordId.trim(),
      providerRequestId: providerRequestId.trim() || undefined, serviceKeyId: serviceKeyId.trim() || undefined,
      windowFrom: providerRequestId.trim() || !windowFrom ? undefined : new Date(windowFrom).toISOString(),
      windowTo: providerRequestId.trim() || !windowTo ? undefined : new Date(windowTo).toISOString(),
      providerReportedCost: Number(actualCost), providerCostCurrency: actualCurrency.trim().toUpperCase(),
      fxSnapshotId: fxSnapshotId.trim() || undefined, providerToEstimatedFxRate: fxRate ? Number(fxRate) : undefined,
    };
    importSubmission.current = payload;
    setImporting(true); setImportError(null); setImportNotice(null);
    try {
      const res = await importCostReconciliation(payload);
      if (!res.success) {
        if (IMPORT_REJECTIONS.has(res.error.code)) setImportError(res.error.message || '账单导入被拒绝');
        else { setImportUncertain(true); setImportError('导入结果未确认，服务端可能已记录账单。提交内容已保留，请重新读取账单核对，暂不重复导入。'); }
        return;
      }
      setImportResult(res.data); setImportConfirmed(true);
      setImportNotice('供应商账单已导入。请核对下方回执；列表读取失败不会改变本次已确认结果。');
      await readImportedBill();
      setShowImport(false);
    } catch {
      setImportUncertain(true); setImportError('导入结果未确认，响应读取中断，服务端可能已记录账单。提交内容已保留，请重新读取账单核对。');
    } finally { setImporting(false); }
  };

  const handleSubmitKeyRequest = async () => {
    if (!reqTeamId || !reqPurpose.trim() || reqSubmitting) return;
    setReqSubmitting(true);
    setReqNotice(null);
    const res = await createTeamKeyRequest({
      teamId: reqTeamId,
      purpose: reqPurpose.trim(),
      monthlyBudgetUsd: reqBudget ? Number(reqBudget) : null,
      rateLimitPerMinute: reqRpm ? Number(reqRpm) : 60,
      allowedModels: reqModels.split(/[,，\s]+/).map((s) => s.trim()).filter(Boolean),
      allowTeamMcp: reqAllowMcp,
    });
    setReqSubmitting(false);
    if (!res.success) {
      setReqNotice({ tone: 'error', text: res.error?.message || '提交申请失败' });
      return;
    }
    setReqNotice({ tone: 'ok', text: '团队密钥申请已提交，等待管理员审批。' });
    setReqPurpose('');
    setReqBudget('');
    setReqModels('');
    setReqOpen(false);
    void loadTeamGov();
  };

  const handleReviewRequest = async (id: string, decision: 'approve' | 'reject') => {
    const res = await reviewTeamKeyRequest(id, { decision });
    if (!res.success || !res.data) {
      setReqNotice({ tone: 'error', text: res.error?.message || '审批失败' });
      return;
    }
    setReviewResult(res.data);
    setReqNotice({ tone: 'ok', text: res.data.message });
    void loadTeamGov();
    void loadPlatformGov();
  };

  const handleSaveTeamBudget = async (teamId: string) => {
    const draft = budgetDrafts[teamId];
    if (!draft) return;
    const res = await updateTeamBudget(teamId, {
      monthlyBudgetUsd: draft.budget.trim() ? Number(draft.budget) : null,
      rateLimitPerMinute: draft.rpm.trim() ? Number(draft.rpm) : null,
    });
    if (!res.success) {
      setReqNotice({ tone: 'error', text: res.error?.message || '团队预算保存失败' });
      return;
    }
    setReqNotice({ tone: 'ok', text: '团队预算与速率上限已保存并写入审计链。' });
    void loadTeamGov();
  };

  const filteredPanoramaKeys = useMemo(() => {
    const list = platformGov?.serviceKeys ?? [];
    return list.filter((k) => {
      if (keyFilterTeam && k.teamId !== keyFilterTeam) return false;
      if (keyFilterStatus === 'active' && !k.enabled) return false;
      if (keyFilterStatus === 'revoked' && k.enabled) return false;
      if (keyFilterRisk === 'high' && !k.riskFlags.some((f) => f === 'wildcard_scope' || f === 'high_spend' || f === 'over_budget')) return false;
      if (keyFilterRisk === 'mcp' && !k.riskFlags.includes('key_mcp_enabled')) return false;
      return true;
    });
  }, [platformGov?.serviceKeys, keyFilterTeam, keyFilterStatus, keyFilterRisk]);

  const teamOptions = useMemo(() => {
    const m = new Map<string, string>();
    for (const k of platformGov?.serviceKeys ?? []) {
      if (k.teamId) m.set(k.teamId, k.teamName || k.teamId);
    }
    return [...m.entries()];
  }, [platformGov?.serviceKeys]);

  const mcpOrigin = typeof window !== 'undefined' ? window.location.origin : 'https://<gateway-host>';
  const mcpUrl = `${mcpOrigin}/gw/mcp`;
  const mcpCurlSnippet = `curl -X POST ${mcpUrl} \\\n  -H "Authorization: Bearer <team-mcp-key>" \\\n  -H "Content-Type: application/json" \\\n  -d '{"jsonrpc":"2.0","id":1,"method":"tools/list"}'`;

  const copyMcp = async (key: string, text: string) => {
    try { await navigator.clipboard.writeText(text); } catch { /* ignore */ }
    setCopiedMcp(key);
    window.setTimeout(() => setCopiedMcp((c) => (c === key ? null : c)), 1500);
  };

  const reconciledCount = countReconciliationStatus(reconciliation, 'reconciled');
  const summaryStrip = (
    <>
      <span>业务请求 <strong>{summary ? fmtCompact(summary.total) : summaryLoading ? '正在读取' : '未知'}</strong></span>
      {reconciliationLoading ? <span>账单正在读取</span> : reconciliation ? (
        <span>
          {importUncertain ? '上次读取账单 ' : '账单 '}<strong>{fmtCompact(reconciliation.totalRecords)}</strong> 条
          （逐请求 {fmtCompact(reconciliation.requestRecords)} · 时间窗 {fmtCompact(reconciliation.windowRecords)}）
        </span>
      ) : null}
      {!reconciliationLoading && reconciliation?.actualUnavailableRequests ? (
        <span>{importUncertain ? '上次读取：未标记对账的调用日志 ' : '未标记对账的调用日志 '}<strong>{fmtCompact(reconciliation.actualUnavailableRequests)}</strong> 条<HelpPopover label="调用日志对账范围">此处统计同时间范围内未标记对账的非历史汇总调用日志，包含查询、下载及探测等操作；口径与业务请求量不同，不能相减。未标记对账不等于未返回实际费用。</HelpPopover></span>
      ) : null}
    </>
  );

  const primaryCost = summary?.estimatedCosts?.find((c) => c.currency === 'USD') ?? summary?.estimatedCosts?.[0] ?? null;
  const secondaryCosts = (summary?.estimatedCosts ?? []).filter((c) => primaryCost && c.currency !== primaryCost.currency);
  const primaryBill = reconciliation?.providerActualCosts?.find((c) => c.currency === 'USD')
    ?? reconciliation?.providerActualCosts?.[0]
    ?? null;
  const secondaryBills = (reconciliation?.providerActualCosts ?? []).filter(
    (c) => primaryBill && c.currency !== primaryBill.currency,
  );
  const pendingPriceCount = summary ? Math.max(0, summary.unknownCostRequests - (summary.noUsageRequests ?? 0)) : null;

  return (
    <PageShell className="lg-usage-page">
      <PageHeader
        title="预算与用量"
        subtitle={<><time dateTime={windowRange.from}>{fmtShortTime(windowRange.from)}</time> — <time dateTime={windowRange.to}>{fmtShortTime(windowRange.to)}</time></>}
        summary={summaryStrip}
        actions={(
          <>
            {canReadLogs ? <Link className="lg-text-link" to="/logs">请求记录 <ArrowRight size={14} /></Link> : null}
            {govTab === 'platform' && isPlatformRole ? (
              <a className="lg-text-link" href="#tenant-governance-title" onClick={() => document.getElementById('tenant-governance-title')?.focus({ preventScroll: true })}>租户限制</a>
            ) : null}
            {govTab === 'teams' ? (
              <Button size="sm" variant="primary" data-a3="team-key-request-open" onClick={() => setReqOpen(true)}><Plus size={14} /> 申请团队密钥</Button>
            ) : canImportActual ? (
              <Button size="sm" variant="primary" data-import-billing onClick={openImport}>{importUncertain ? '核对未确认账单' : '导入供应商账单'}</Button>
            ) : null}
          </>
        )}
      />
      <PageBody>
        <div className="lg-usage-seg-bar">
          <Seg
            label="治理视角"
            testid="usage-gov-seg"
            value={govTab}
            onChange={(v) => setGovTab(v)}
            items={[
              ...(isPlatformRole ? [{ key: 'platform' as const, label: '平台级治理' }] : []),
              { key: 'teams' as const, label: '用户与团队治理', n: teamGov?.pendingRequestCount || undefined },
            ]}
          />
        </div>

        {govTab === 'teams' ? (
          <section className="lg-team-gov" data-a3="team-governance-panel">
            {reqNotice ? <InlineAlert tone={reqNotice.tone}>{reqNotice.text}</InlineAlert> : null}
            {teamGovError ? <InlineAlert tone="error">{teamGovError}</InlineAlert> : null}
            {reviewResult?.issuedKeyPlaintext ? (
              <div className="lg-issued-key-box" role="status" data-a3="issued-team-key-box">
                <div className="lg-issued-key-head">
                  <strong>已签发（仅显一次）</strong>
                  <button type="button" className="a3-btn is-sm" onClick={() => void copyMcp('issued', reviewResult.issuedKeyPlaintext!)}>
                    {copiedMcp === 'issued' ? <Check size={13} /> : <Copy size={13} />}
                    {copiedMcp === 'issued' ? '已复制' : '复制明文'}
                  </button>
                </div>
                <code className="a3-mono">{reviewResult.issuedKeyPlaintext}</code>
              </div>
            ) : null}

            <div className="lg-team-grid">
              {(teamGov?.teams ?? []).map((t) => {
                const pct = t.utilizationPercent ?? 0;
                const draft = budgetDrafts[t.teamId] ?? { budget: '', rpm: '' };
                return (
                  <article key={t.teamId} className="lg-team-card" data-a3="team-gov-card">
                    <div className="lg-team-card-head">
                      <strong>{t.teamName}</strong>
                      <span className="a3-t3 a3-small">{t.memberCount} 成员 · {t.activeKeyCount}/{t.keyCount} 密钥 · {t.mcpKeyCount} MCP</span>
                    </div>
                    <div className="lg-team-card-spend">
                      <span className="a3-mono">${t.spentUsd30d.toFixed(4)}</span>
                      <span className="a3-t3 a3-small">
                        {t.monthlyBudgetUsd != null ? `/ $${t.monthlyBudgetUsd}` : '/ 不限额'}
                        {t.spentCny30d > 0 ? ` · ¥${t.spentCny30d.toFixed(4)}` : ''}
                      </span>
                    </div>
                    {t.monthlyBudgetUsd ? (
                      <div className="a3-meter" style={{ height: 4 }} aria-hidden="true">
                        <i style={{ width: `${Math.min(100, pct)}%`, background: pct > 95 ? 'var(--err)' : pct > 75 ? 'var(--warn)' : 'var(--ok)' }} />
                      </div>
                    ) : null}
                    {canImportActual ? (
                      <div className="lg-team-budget-edit">
                        <input
                          type="number"
                          min="0"
                          placeholder="月预算 USD"
                          aria-label={`${t.teamName} 月预算`}
                          value={draft.budget}
                          onChange={(e) => setBudgetDrafts((p) => ({ ...p, [t.teamId]: { ...draft, budget: e.target.value } }))}
                          style={inputStyle}
                        />
                        <input
                          type="number"
                          min="1"
                          placeholder="RPM"
                          aria-label={`${t.teamName} RPM 上限`}
                          value={draft.rpm}
                          onChange={(e) => setBudgetDrafts((p) => ({ ...p, [t.teamId]: { ...draft, rpm: e.target.value } }))}
                          style={inputStyle}
                        />
                        <Button size="sm" variant="secondary" onClick={() => void handleSaveTeamBudget(t.teamId)}>保存</Button>
                      </div>
                    ) : null}
                  </article>
                );
              })}
              {teamGov && teamGov.teams.length === 0 ? (
                <div className="a3-t3 a3-small">无活跃团队</div>
              ) : null}
            </div>

            <div className="lg-usage-flat-sec">
              <div style={cardHeadStyle}>
                <h2 style={SECTION_TITLE}>申请与审批</h2>
                <span style={countStyle}>{teamGov?.pendingRequestCount ?? 0} 条待审批</span>
              </div>
              {(teamGov?.keyRequests ?? []).length === 0 ? (
                <div className="a3-t3 a3-small">暂无申请</div>
              ) : (
                <div className="lg-req-list">
                  {teamGov!.keyRequests.map((r) => (
                    <article key={r.id} className="lg-req-row" data-a3="team-key-request-row">
                      <div style={{ flex: 1, minWidth: 0, display: 'grid', gap: 3 }}>
                        <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
                          <strong>{r.teamName}</strong>
                          <Tag tone={r.status === 'approved' ? 'ok' : r.status === 'rejected' ? 'err' : 'warn'}>
                            {r.status === 'approved' ? '已批准' : r.status === 'rejected' ? '已驳回' : '待审批'}
                          </Tag>
                          {r.allowTeamMcp ? <Tag tone="acc">含 MCP</Tag> : null}
                        </div>
                        <span className="a3-small a3-t2">{r.purpose}</span>
                        <span className="a3-mono a3-t3">
                          申请人 {r.requesterUsername} · {r.monthlyBudgetUsd != null ? `$${r.monthlyBudgetUsd}/月` : '不限额'} · {r.rateLimitPerMinute} RPM
                          {r.issuedKeyPrefix ? ` · 前缀 ${r.issuedKeyPrefix}` : ''}
                        </span>
                      </div>
                      {canImportActual && r.status === 'pending' ? (
                        <div style={{ display: 'flex', gap: 8 }}>
                          <Button size="sm" variant="secondary" onClick={() => void handleReviewRequest(r.id, 'reject')}>驳回</Button>
                          <Button size="sm" variant="primary" onClick={() => void handleReviewRequest(r.id, 'approve')}>批准发 Key</Button>
                        </div>
                      ) : null}
                    </article>
                  ))}
                </div>
              )}
            </div>

            <div className="lg-mcp-card" data-a3="team-mcp-access-card">
              <div className="lg-mcp-card-head">
                <div>
                  <h2 style={SECTION_TITLE}>Agent MCP 接入</h2>
                  <span className="a3-t3 a3-small">JSON-RPC 2.0 · initialize / tools/list / tools/call</span>
                </div>
                <button type="button" className="a3-btn is-sm" onClick={() => void copyMcp('curl', mcpCurlSnippet)}>
                  {copiedMcp === 'curl' ? <Check size={13} /> : <Copy size={13} />}
                  {copiedMcp === 'curl' ? '已复制' : '复制 cURL'}
                </button>
              </div>
              <div className="a3-mono a3-t2">POST {mcpUrl}</div>
              <pre className="lg-mcp-pre">{mcpCurlSnippet}</pre>
            </div>
          </section>
        ) : (
          <>
      {error ? <InlineAlert tone="error">用量暂不可用：{error} <Button size="sm" variant="ghost" onClick={() => setRefresh(value => value + 1)}>重新读取用量</Button></InlineAlert> : null}

      <section className="lg-usage-finance" aria-labelledby="usage-finance-title">
        <div className="lg-usage-sec-head">
          <h2 id="usage-finance-title" style={SECTION_TITLE}>费用概览</h2>
          <span style={countStyle}>
            分币种
            <HelpPopover label="金额证据四状态" align="end">
              <dl>
                <dt>可估算</dt><dd>优先使用上游回报金额，其余采用请求时估算或适用的公开价。</dd>
                <dt>供应商实际</dt><dd>来自供应商响应或账单导入，不覆盖估算；本页账单金额统计已导入记录。</dd>
                <dt>估算未知</dt><dd>缺 token 或价格保持未知，不显示为金额 0。</dd>
                <dt>已对账</dt><dd>同币种或具备明确 FX 凭证才计算差额。</dd>
              </dl>
            </HelpPopover>
          </span>
        </div>

        <div className="lg-usage-kpis" data-a3="usage-kpis">
          <div className="lg-usage-kpi">
            <small>业务消费估算{primaryCost ? `（${primaryCost.currency}）` : ''}</small>
            <strong className="a3-mono">
              {!summary ? (summaryLoading ? '正在读取' : '未知') : primaryCost ? fmtCost(primaryCost.amount, primaryCost.currency) : summary.total ? '未返回金额' : '暂无请求'}
            </strong>
            <div className="lg-usage-kpi-sub">
              {primaryCost ? `${fmtCompact(primaryCost.requests)} 次请求` : '按模型单价估算'}
              {secondaryCosts.map((item) => ` · 另有 ${item.currency} ${fmtCost(item.amount, item.currency)}`).join('')}
            </div>
          </div>

          <div className="lg-usage-kpi">
            <small>计价覆盖率</small>
            <strong className="a3-mono">
              {!summary ? (summaryLoading ? '正在读取' : '未知') : summary.total ? `${summary.priceCoveragePercent}%` : '暂无请求'}
            </strong>
            <div className="lg-usage-kpi-sub">
              {summary ? (
                <>
                  已计价 {fmtCompact(summary.pricedRequests)}
                  {pendingPriceCount ? <> · <span className="a3-warn">{fmtCompact(pendingPriceCount)} 次待补价</span></> : null}
                  {summary.noUsageRequests != null ? ` · 无用量 ${fmtCompact(summary.noUsageRequests)}` : ''}
                </>
              ) : '按已登记单价统计'}
            </div>
          </div>

          <div className="lg-usage-kpi">
            <small>
              缓存节省
              <HelpPopover label="缓存节省">按记录的缓存命中价格与输入全价差额估算，不是供应商结算折扣。</HelpPopover>
            </small>
            <strong className="a3-mono">
              {!summary ? (summaryLoading ? '正在读取' : '未知') : summary.cacheSavingsUsd != null ? fmtCost(summary.cacheSavingsUsd, 'USD') : '—'}
            </strong>
            <div className="lg-usage-kpi-sub">
              累计 Token {summary ? fmtCompact(summary.totalTokens) : summaryLoading ? '正在读取' : '未知'}
            </div>
          </div>

          <div className="lg-usage-kpi">
            <small>
              供应商实付账单{primaryBill ? `（${primaryBill.currency}）` : ''}
              {importUncertain ? <span className="lg-usage-last-read">上次读取</span> : null}
            </small>
            <strong className="a3-mono">
              {reconciliationLoading ? '正在读取' : reconciliationError || !reconciliation ? '未知' : primaryBill ? fmtCost(primaryBill.amount, primaryBill.currency) : reconciliation.totalRecords ? '未返回金额' : '尚无账单'}
            </strong>
            <div className="lg-usage-kpi-sub">
              可比较账单 {reconciliationStateValue(reconciliation, reconciliationLoading, reconciliationError, () => reconciledCount)}
              {secondaryBills.map((item) => ` · 另有 ${item.currency} ${fmtCost(item.amount, item.currency)}`).join('')}
            </div>
          </div>
        </div>
      </section>

      <nav className="lg-usage-anchors" aria-label="本页区块跳转">
        <a href="#unpriced-fill">补价</a>
        {(summary?.topUnpricedModels?.length ?? 0) > 0 ? <a href="#unpriced-title">缺价</a> : null}
        <a href="#panorama-keys-title">密钥</a>
        <a href="#reconciliation-title">对账</a>
        <a href="#tenant-governance-title">限制</a>
      </nav>

      <QuickPricingFillPanel onApplied={() => setRefresh((value) => value + 1)} />

      {platformGov && platformGov.providerQuotas.length > 0 ? (
        <section className="lg-usage-flat-sec" aria-labelledby="provider-quota-title">
          <div style={cardHeadStyle}>
            <h2 id="provider-quota-title" style={SECTION_TITLE}>供应方额度</h2>
            <span style={countStyle}>{platformGov.providerQuotas.length} 家</span>
          </div>
          <div className="a3-table-wrap">
            <table className="a3-table">
              <thead>
                <tr>
                  <th>供应方</th>
                  <th>模型数</th>
                  <th>口袋健康</th>
                  <th>30天调用</th>
                  <th className="a3-r">30天估算 USD</th>
                </tr>
              </thead>
              <tbody>
                {platformGov.providerQuotas.slice(0, 12).map((p) => (
                  <tr key={p.platformId}>
                    <td><strong>{p.name}</strong></td>
                    <td className="a3-num a3-t2">{p.modelCount}</td>
                    <td className="a3-t2">{p.totalPockets > 0 ? `${p.healthyPockets}/${p.totalPockets} 就绪` : p.hasKey ? '单密钥' : '缺密钥'}</td>
                    <td className="a3-num a3-t2">{fmtCompact(p.calls30d)}{p.failed30d > 0 ? <span className="a3-err"> ({p.failed30d} 败)</span> : null}</td>
                    <td className="a3-r a3-mono">${p.estimatedCostUsd30d.toFixed(4)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </section>
      ) : null}

      {platformGov ? (
        <section className="lg-usage-flat-sec" aria-labelledby="panorama-keys-title" data-a3="platform-keys-panorama">
          <div style={cardHeadStyle}>
            <h2 id="panorama-keys-title" style={SECTION_TITLE}>密钥全景</h2>
            <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap', alignItems: 'center' }}>
              <select aria-label="按团队筛选密钥" value={keyFilterTeam} onChange={(e) => setKeyFilterTeam(e.target.value)} style={inputStyle}>
                <option value="">团队</option>
                {teamOptions.map(([id, name]) => <option key={id} value={id}>{name}</option>)}
              </select>
              <select aria-label="按状态筛选密钥" value={keyFilterStatus} onChange={(e) => setKeyFilterStatus(e.target.value)} style={inputStyle}>
                <option value="all">状态</option>
                <option value="active">启用</option>
                <option value="revoked">撤销</option>
              </select>
              <select aria-label="按风险筛选密钥" value={keyFilterRisk} onChange={(e) => setKeyFilterRisk(e.target.value)} style={inputStyle}>
                <option value="all">风险</option>
                <option value="high">高危</option>
                <option value="mcp">MCP</option>
              </select>
            </div>
          </div>
          <div className="lg-panorama-list">
            {filteredPanoramaKeys.slice(0, 40).map((k) => (
              <article key={k.id} className="lg-panorama-row">
                <div style={{ flex: 1, minWidth: 0, display: 'grid', gap: 3 }}>
                  <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
                    <strong>{k.name}</strong>
                    <span className="a3-mono a3-t3">{k.keyPrefix}</span>
                    {!k.enabled ? <Tag>已撤销</Tag> : null}
                    {k.riskFlags.map((f) => (
                      <Tag key={f} tone={f === 'wildcard_scope' || f === 'over_budget' ? 'err' : f === 'high_spend' ? 'warn' : undefined}>
                        {riskFlagLabel(f)}
                      </Tag>
                    ))}
                  </div>
                  <span className="a3-t3 a3-small">
                    {k.teamName || '未分团队'} · {k.createdByUsername || 'system'} · {k.rateLimitPerMinute ? `${k.rateLimitPerMinute} RPM` : '不限速'}
                    {k.monthlyBudgetUsd != null ? ` · 预算 $${k.monthlyBudgetUsd}` : ''}
                  </span>
                </div>
                <div className="lg-panorama-metrics">
                  <span className="a3-mono">{fmtCompact(k.calls30d)} 次</span>
                  <span className="a3-mono">${k.estimatedCostUsd30d.toFixed(4)}</span>
                  <Link className="a3-link is-accent" to={`/service-keys?search=${encodeURIComponent(k.keyPrefix)}`}>管理</Link>
                </div>
              </article>
            ))}
            {filteredPanoramaKeys.length === 0 ? <div className="a3-t3 a3-small">无匹配密钥</div> : null}
          </div>
        </section>
      ) : null}

      {(summary?.topUnpricedModels?.length ?? 0) > 0 ? (
        <section className="lg-usage-flat-sec" aria-labelledby="unpriced-title">
          <div style={cardHeadStyle}>
            <h2 id="unpriced-title" style={SECTION_TITLE}>待补价</h2>
            <span style={countStyle}>
              {fmtCompact(summary?.unpricedRequests)} 次缺价 · {fmtCompact(summary?.staleCurrencyRequests)} 次币种待换算
            </span>
          </div>
          <div className="lg-usage-unpriced-list">
            {(summary?.topUnpricedModels ?? []).map((item) => (
              <div key={`${item.model}:${item.provider ?? ''}:${item.status}`} className="lg-usage-unpriced-row">
                <div className="a3-vcell" style={{ flex: 1, minWidth: 0 }}>
                  <strong>{item.model}</strong>
                  <small>
                    {item.provider || '未知供应方'}
                    {item.reason ? ` · ${item.reason}` : ''}
                  </small>
                </div>
                <span className="a3-mono a3-t2" style={{ whiteSpace: 'nowrap' }}>{fmtCompact(item.requests)} 次</span>
                <Link to={`/models?${new URLSearchParams({ search: item.model })}`} className="a3-link is-accent" style={{ whiteSpace: 'nowrap' }}>
                  查看模型 <ArrowRight size={13} style={{ verticalAlign: 'middle' }} />
                </Link>
              </div>
            ))}
          </div>
        </section>
      ) : null}
      {importUncertain && !showImport ? <InlineAlert tone="info">导入未确认，已保留内容<Button size="sm" variant="ghost" onClick={() => setShowImport(true)}>继续核对</Button></InlineAlert> : null}
      {importNotice && !showImport ? <div role="status">{importNotice}</div> : null}
      {importResult && (reconciliationError || !reconciliation?.items.some(item => item.id === importResult.id)) ? <ImportResult item={importResult} canReadLogs={canReadLogs} windowRange={windowRange} /> : null}
      <section className="lg-usage-ledger" aria-labelledby="reconciliation-title">
        {returnNotice ? <InlineAlert tone="info">{returnNotice}</InlineAlert> : null}
        <div style={cardHeadStyle}>
          <h2 id="reconciliation-title" style={SECTION_TITLE}>
            最近对账记录
            <HelpPopover label="对账记录">
              逐条查看 Gateway 估算、供应商实际、差额依据和匹配粒度。这里只展示当前租户与当前团队权限范围内的数据。
            </HelpPopover>
          </h2>
          <span style={countStyle}>{reconciliationLoading ? '正在读取' : reconciliationError ? '读取失败' : `${fmtCompact(reconciliation?.items.length ?? 0)} 条可见`}</span>
        </div>
        {reconciliation && reconciliation.totalRecords > reconciliation.items.length ? <div style={countStyle}>当前范围仅列最新 {reconciliation.items.length} 条，金额与状态按权限内全量统计。</div> : null}
        {reconciliationLoading ? (
          <TableSkeleton rows={4} columns={4} label="正在读取供应商账单" />
        ) : reconciliationError ? (
          <InlineAlert tone="error">{reconciliationError}。{summary ? '估算仍可查看，供应商对账状态未知。' : '业务用量也未读取，金额保持未知。'} <Button size="sm" variant="ghost" onClick={() => setRefresh(value => value + 1)}>重读账单</Button></InlineAlert>
        ) : reconciliation && reconciliation.items.length > 0 ? (
          <div className="lg-reconciliation-list">
            {reconciliation.items.map((item) => <ReconciliationRecord key={item.id} item={item} canReadLogs={canReadLogs} selected={item.id === importResult?.id} windowRange={windowRange} />)}
          </div>
        ) : (
          <div className="lg-empty-guidance"><FileSearch size={20} /><div><strong>暂无账单</strong><p>{canImportActual ? '点击“导入供应商账单”，有请求编号时按单条请求对账；没有编号时选择明确时间窗。' : '当前角色可以查看费用；请由 Owner 或 Admin 导入供应商账单后再回来核对。'}</p></div></div>
        )}
      </section>

      <section className="lg-usage-budget" aria-labelledby="tenant-governance-title">
        <div style={cardHeadStyle}>
          <h2 id="tenant-governance-title" tabIndex={-1} style={SECTION_TITLE}>
            租户硬限制
            <HelpPopover label="租户硬限制">
              跨全部团队、Service Key 和 appCaller 聚合执行。租户层与 appCaller 层任一触顶都会拒绝请求，
              预占在服务端原子完成。清空三项并保存即可关闭租户总限制，已有 appCaller 与 Service Key 限制不受影响。
            </HelpPopover>
          </h2>
          <span style={countStyle}>服务端窗口</span>
        </div>
        {governanceError ? <InlineAlert tone="error">{governanceError}{!governance && !governanceUncertain ? '。当前限制未知，不能按空值保存。' : ''} <Button size="sm" variant="ghost" disabled={governanceLoading || governanceSaving} onClick={() => void loadGovernance(governanceUncertain)}>重新读取限制</Button></InlineAlert> : null}
        <dl className="lg-usage-limit-facts">
          <div><dt>本月预算占用</dt><dd>{!governance ? (governanceLoading ? '正在读取' : '未知') : governance.monthlyBudgetUsd ? `${fmtCost(governance.spentUsd, 'USD')} / ${fmtCost(governance.monthlyBudgetUsd, 'USD')}` : '未设上限'}</dd><span>{governance?.monthlyBudgetUsd ? `剩余 ${fmtCost(governance.remainingBudgetUsd, 'USD')}` : '不代表供应商结算'}</span></div>
          <div><dt>并发预占</dt><dd>{!governance ? (governanceLoading ? '正在读取' : '未知') : governance.monthlyBudgetUsd ? fmtCost(governance.reservedUsd, 'USD') : '未启用'}</dd><span>{governance?.budgetReservationUsd ? `每请求预占 ${fmtCost(governance.budgetReservationUsd, 'USD')}` : '设置月预算时须一并设置'}</span></div>
          <div><dt>当前分钟调用</dt><dd>{!governance ? (governanceLoading ? '正在读取' : '未知') : governance.rateLimitPerMinute ? `${fmtCompact(governance.currentMinuteCount)} / ${fmtCompact(governance.rateLimitPerMinute)}` : '未设上限'}</dd><span>全租户调用</span></div>
        </dl>
        {canImportActual ? <DetailsBlock title="调整租户硬限制">
          {governanceDraftNotice ? <div role="status">{governanceDraftNotice}</div> : null}
          <fieldset disabled={!governance || governanceUncertain || governanceLoading || governanceSaving} style={{ margin: 0, padding: 0, border: 0, minWidth: 0 }}>
          <FormGrid>
            <label style={labelStyle}>租户总月预算（USD）<input type="number" min="0" step="any" value={monthlyBudget} onChange={(e) => { setMonthlyBudget(e.target.value); setGovernanceSavedAt(null); }} style={inputStyle} placeholder="留空表示不限制" /></label>
            <label style={labelStyle}>单请求原子预占（USD）<input type="number" min="0" step="any" value={budgetReservation} onChange={(e) => { setBudgetReservation(e.target.value); setGovernanceSavedAt(null); }} style={inputStyle} placeholder="总预算启用时必填" /></label>
            <label style={labelStyle}>租户每分钟总请求数<input type="number" min="0" step="1" value={tenantRateLimit} onChange={(e) => { setTenantRateLimit(e.target.value); setGovernanceSavedAt(null); }} style={inputStyle} placeholder="留空表示不限制" /></label>
            <Button variant="primary" size="sm" disabled={!governance || governanceUncertain || governanceLoading || governanceSaving || (!!monthlyBudget !== !!budgetReservation)} onClick={() => void saveTenantGovernance()}>{governanceSaving ? '保存中' : '保存硬限制'}</Button>
            {governanceSavedAt ? <span role="status">已保存 · {new Date(governanceSavedAt).toLocaleTimeString('zh-CN', { hourCycle: 'h23' })}</span> : null}
          </FormGrid>
          </fieldset>
        </DetailsBlock> : <div style={{ marginTop: GAP.section }}><ReadOnlyNotice>只读权限</ReadOnlyNotice></div>}
      </section>

      <DetailsBlock title="工作原理：费用为什么不会被算成 0">
        <Prose>
          消费优先计入上游金额，其余按请求单价或公开价估算。账单单独保留。
          缺价格保持“未知”，不会显示成 0；CNY 与 USD 只有在提供汇率凭证编号和明确汇率时才计算差额。
        </Prose>
        <TutorialLink chapter="daily-04-budget-pricing-and-billing">查看教程：查成本、补价与月底对账</TutorialLink>
      </DetailsBlock>
          </>
        )}
      </PageBody>

      <MobileBottomSheet
        open={reqOpen}
        onClose={() => setReqOpen(false)}
        title="申请团队密钥"
        testid="team-key-request-sheet"
      >
        <div style={{ display: 'grid', gap: 10 }}>
          <label style={labelStyle}>
            团队
            <select value={reqTeamId} onChange={(e) => setReqTeamId(e.target.value)} style={inputStyle}>
              {(teamGov?.teams ?? []).map((t) => <option key={t.teamId} value={t.teamId}>{t.teamName}</option>)}
            </select>
          </label>
          <label style={labelStyle}>
            用途
            <input value={reqPurpose} onChange={(e) => setReqPurpose(e.target.value)} placeholder="如：客服机器人接入" style={inputStyle} />
          </label>
          <label style={labelStyle}>
            预算 USD
            <input type="number" min="0" step="any" value={reqBudget} onChange={(e) => setReqBudget(e.target.value)} placeholder="留空不限" style={inputStyle} />
          </label>
          <label style={labelStyle}>
            RPM 上限
            <input type="number" min="1" step="1" value={reqRpm} onChange={(e) => setReqRpm(e.target.value)} style={inputStyle} />
          </label>
          <label style={labelStyle}>
            允许范围
            <input value={reqModels} onChange={(e) => setReqModels(e.target.value)} placeholder="如：bot.qa::chat" style={inputStyle} />
          </label>
          <label style={{ display: 'flex', alignItems: 'center', gap: 8, fontSize: 'var(--fs-secondary)' }}>
            <input type="checkbox" checked={reqAllowMcp} onChange={(e) => setReqAllowMcp(e.target.checked)} />
            开启 MCP
          </label>
          <Button variant="primary" disabled={!reqTeamId || !reqPurpose.trim() || reqSubmitting} onClick={() => void handleSubmitKeyRequest()}>
            {reqSubmitting ? '提交中…' : '提交申请'}
          </Button>
        </div>
      </MobileBottomSheet>

      {showImport && canImportActual ? createPortal(
        <div className="lg-side-drawer-portal">
          <button className="lg-side-drawer-backdrop" type="button" aria-label="关闭" disabled={importing} onClick={() => setShowImport(false)} />
          <aside ref={importDialog} tabIndex={-1} className="lg-side-drawer" role="dialog" aria-modal="true" aria-label="导入供应商账单">
            <header className="lg-side-drawer-header">
              <div className="lg-side-drawer-title">
                <span className="lg-side-drawer-icon"><CircleDollarSign size={17} /></span>
                <div><small>导入账单</small><h2>对账</h2></div>
              </div>
              <button type="button" aria-label="关闭" disabled={importing} onClick={() => setShowImport(false)}><X size={18} /></button>
            </header>
            <div className="lg-side-drawer-body">
        {importError ? <InlineAlert tone="error">{importError}</InlineAlert> : null}
        {importNotice ? <div role="status">{importNotice}</div> : null}
        <fieldset disabled={importing || importUncertain || importConfirmed} style={{ border: 0, padding: 0, margin: 0, minWidth: 0, display: 'flex', flexDirection: 'column', gap: GAP.normal }}>
        <label style={labelStyle}>
          供应商名称
          <HelpPopover label="匹配方式">
            <strong>先选一种匹配方式：</strong>供应商给了请求编号，就按单条请求对账；没有编号，就选择账单时间范围。系统只会查当前租户的数据，找不到、命中多条或时间范围重叠都会拒绝写入。
          </HelpPopover>
          <input value={provider} onChange={(e) => setProvider(e.target.value)} style={inputStyle} placeholder="例如 OpenRouter" /></label>
        <label style={labelStyle}>供应商账单唯一流水号<input value={externalRecordId} onChange={(e) => setExternalRecordId(e.target.value)} style={inputStyle} placeholder="用于防止重复导入" /></label>
        <label style={labelStyle}>供应商请求编号（有则填）<input value={providerRequestId} onChange={(e) => setProviderRequestId(e.target.value)} style={inputStyle} placeholder="填写后按单条请求对账" /></label>
        <label style={labelStyle}>密钥编号<input value={serviceKeyId} onChange={(e) => setServiceKeyId(e.target.value)} style={inputStyle} placeholder="汇总账单可限定一把 key" /></label>
        {!providerRequestId.trim() ? <><label style={labelStyle}>开始<input type="datetime-local" value={windowFrom} onChange={(e) => setWindowFrom(e.target.value)} style={inputStyle} /></label><label style={labelStyle}>结束<input type="datetime-local" value={windowTo} onChange={(e) => setWindowTo(e.target.value)} style={inputStyle} /></label></> : null}
        <label style={labelStyle}>供应商实际金额<input type="number" min="0" step="any" value={actualCost} onChange={(e) => setActualCost(e.target.value)} style={inputStyle} /></label>
        <label style={labelStyle}>币种<input value={actualCurrency} onChange={(e) => setActualCurrency(e.target.value)} style={inputStyle} maxLength={3} /></label>
        <label style={labelStyle}>汇率凭证<input value={fxSnapshotId} onChange={(e) => setFxSnapshotId(e.target.value)} style={inputStyle} placeholder="跨币种时必填" /></label>
        <label style={labelStyle}>
          汇率
          <HelpPopover label="汇率与币种" align="end">
            供应商账单唯一流水号不是 Gateway requestId。CNY 与 USD 不会直接相加；没有汇率凭证时只分别展示，不计算差额。
          </HelpPopover>
          <input type="number" min="0" step="any" value={fxRate} onChange={(e) => setFxRate(e.target.value)} style={inputStyle} placeholder="跨币种时必填" /></label>
        </fieldset>
            </div>
            <div className="lg-side-drawer-footer">
              <Button variant="primary" size="sm" disabled={importing || importUncertain || importConfirmed || !provider.trim() || !externalRecordId.trim() || !actualCost || (!providerRequestId.trim() && (!windowFrom || !windowTo))} onClick={() => void submitActual()}>{importing ? '导入中' : '确认导入'}</Button>
              {importUncertain ? <Button size="sm" variant="secondary" disabled={importChecking} onClick={() => void readImportedBill(true)}>{importChecking ? '正在核对' : '重新读取账单核对'}</Button> : null}
              {importConfirmed ? <Button size="sm" variant="secondary" onClick={() => setShowImport(false)}>查看账单回执</Button> : null}
            </div>
          </aside>
        </div>,
        document.body,
      ) : null}
    </PageShell>
  );
}

const cardHeadStyle: React.CSSProperties = {
  display: 'flex',
  alignItems: 'center',
  justifyContent: 'space-between',
  gap: GAP.section,
  flexWrap: 'wrap',
  marginBottom: GAP.normal,
};
const countStyle: React.CSSProperties = { color: 'var(--text-muted)', fontSize: 'var(--fs-secondary)' };

function ImportResult({ item, canReadLogs, windowRange }: { item: CostReconciliationItem; canReadLogs: boolean; windowRange: UsageWindow }) {
  const status = reconciliationStatusMeta(item.reconciliationStatus);
  return (
    <div id={`billing-${item.id}`} tabIndex={-1} className="lg-reconciliation-result" role="status">
      <CheckCircle2 size={18} />
      <div><strong>供应商账单已导入</strong><span>{item.granularity === 'request' ? '已按单条请求匹配' : '已按明确时间窗记录为汇总账单'} · {item.provider} · {item.externalRecordId}</span></div>
      <div className="lg-reconciliation-result-values"><span>估算 {formatKnownCost(item.estimatedCost, item.estimatedCostCurrency, '未知')}</span><span>实际 {formatKnownCost(item.providerReportedCost, item.providerCostCurrency, '缺失')}</span><span style={{ color: status.color }}>{status.label}</span><span>差额 {formatDelta(item)}</span></div>
      {canReadLogs && item.requestId ? <Link className="lg-text-link" to={buildLogRequestHref(item.requestId)} onClick={event => rememberBillingAnchor(event, item.id, windowRange)}>打开 requestId <ArrowRight size={13} /></Link> : null}
    </div>
  );
}

function ReconciliationRecord({ item, canReadLogs, selected = false, windowRange }: { item: CostReconciliationItem; canReadLogs: boolean; selected?: boolean; windowRange: UsageWindow }) {
  const status = reconciliationStatusMeta(item.reconciliationStatus);
  const sameCurrency = !!item.estimatedCostCurrency && !!item.providerCostCurrency && item.estimatedCostCurrency.toUpperCase() === item.providerCostCurrency.toUpperCase();
  const matchLabel = item.granularity === 'request'
    ? item.providerRequestId ? `Provider ${item.providerRequestId}` : '未记录供应商请求编号'
    : `${fmtShortTime(item.windowFrom)} 至 ${fmtShortTime(item.windowTo)}`;
  return (
    <article id={`billing-${item.id}`} tabIndex={-1} className="lg-reconciliation-card" aria-label={selected ? `本次核对账单 ${item.externalRecordId}` : undefined}>
      <div className="lg-reconciliation-card-head">
        <div><strong>{item.provider}{selected ? ' · 本次核对' : ''}</strong><span>{item.externalRecordId}</span></div>
        <span className="lg-reconciliation-status" style={{ color: status.color, background: status.background }}>{status.label}</span>
      </div>
      <div className="lg-reconciliation-match"><span>{item.granularity === 'request' ? '逐请求' : '时间窗'}</span><strong>{matchLabel}</strong></div>
      <div className="lg-reconciliation-metrics">
        <CostMetric label="Gateway 估算" value={formatKnownCost(item.estimatedCost, item.estimatedCostCurrency, '未知')} note={item.estimatedCost == null ? '缺 token 或价格快照' : '请求时价格快照'} />
        <CostMetric label="供应商实际" value={formatKnownCost(item.providerReportedCost, item.providerCostCurrency, '实际金额缺失')} note="供应商账单证据" />
        <CostMetric label="对账差额" value={formatDelta(item)} note={status.explanation} />
        <CostMetric label="汇率凭证" value={item.fxSnapshotId || (sameCurrency ? '同币种无需换算' : '未提供')} note={item.providerToEstimatedFxRate ? `汇率 ${item.providerToEstimatedFxRate}` : sameCurrency ? '按原币种比较' : item.estimatedCostCurrency ? '前端不猜测汇率' : '估算币种未知'} />
      </div>
      <div className="lg-reconciliation-footer">
        <span>{item.model || '未限定模型'} · {item.serviceKeyId ? `Key ${item.serviceKeyId}` : '未限定接入密钥'} · 账单时间 {fmtShortTime(item.billedAt || item.createdAt)}</span>
        {canReadLogs && item.requestId ? <Link className="lg-text-link" to={buildLogRequestHref(item.requestId)} onClick={event => rememberBillingAnchor(event, item.id, windowRange)}>回查请求 {item.requestId} <ArrowRight size={13} /></Link> : <span>{item.granularity === 'window' ? '汇总记录没有单条 requestId' : '当前角色不读取请求内容'}</span>}
      </div>
    </article>
  );
}

function CostMetric({ label, value, note }: { label: string; value: string; note: string }) {
  return <div><small>{label}</small><strong>{value}</strong><span>{note}</span></div>;
}

function countReconciliationStatus(summary: CostReconciliationSummary | null, status: string) {
  if (summary?.totalRecords === 0) return 0;
  if (!summary?.statusDistribution?.length) return null;
  return summary.statusDistribution.filter(item => item.key.toLowerCase() === status).reduce((total, item) => total + item.count, 0);
}

function reconciliationStateValue(
  reconciliation: CostReconciliationSummary | null,
  loading: boolean,
  error: string | null,
  read: (data: CostReconciliationSummary) => number | null,
) {
  if (loading) return '正在读取';
  if (error) return '不可用';
  if (!reconciliation) return '暂无账单';
  const value = read(reconciliation);
  return value == null ? '未知' : fmtCompact(value);
}

function formatKnownCost(value: number | null | undefined, currency: string | null | undefined, unknownLabel: string) {
  return value == null ? unknownLabel : fmtCost(value, currency);
}

function formatDelta(item: CostReconciliationItem) {
  if (item.reconciliationStatus !== 'reconciled' || item.reconciliationDelta == null) return '不计算';
  const value = fmtCost(item.reconciliationDelta, item.deltaCurrency);
  return item.reconciliationDelta > 0 ? `+${value}` : value;
}

function reconciliationStatusMeta(status: string) {
  if (status === 'reconciled') return { label: '已对账', explanation: '相同币种，或已使用可审计 FX 凭证', color: 'var(--ok)', background: 'var(--ok-bg)' };
  if (status === 'estimated-unavailable') return { label: '估算未知', explanation: '缺少完整 token 或价格快照，差额保持未知', color: 'var(--warn)', background: 'var(--warn-bg)' };
  if (status === 'fx-unavailable') return { label: '缺汇率凭证', explanation: '币种不同且没有可审计 FX，禁止计算差额', color: 'var(--warn)', background: 'var(--warn-bg)' };
  if (status === 'actual-invalid') return { label: '金额无效', explanation: '供应商币种或金额证据无效', color: 'var(--err)', background: 'var(--err-bg)' };
  return { label: status || '未知状态', explanation: '状态尚未形成可比较差额', color: 'var(--text-muted)', background: 'var(--bg-elevated)' };
}

const labelStyle: React.CSSProperties = FIELD_LABEL;
const inputStyle: React.CSSProperties = FIELD_INPUT;

const IMPORT_REJECTIONS = new Set(['INVALID_PROVIDER_COST', 'INVALID_FX_SNAPSHOT', 'PROVIDER_REQUEST_NOT_FOUND', 'PROVIDER_REQUEST_AMBIGUOUS', 'PROVIDER_REQUEST_COVERED_BY_WINDOW', 'INVALID_BILLING_WINDOW', 'SERVICE_KEY_NOT_FOUND', 'BILLING_WINDOW_EMPTY', 'BILLING_WINDOW_TOO_LARGE', 'BILLING_WINDOW_TEAM_AMBIGUOUS', 'BILLING_WINDOW_CONTAINS_RECONCILED_REQUEST', 'BILLING_WINDOW_OVERLAP', 'COST_IMPORT_SCOPE_BUSY']);
function importedBillMatches(item: CostReconciliationItem, submitted: Parameters<typeof importCostReconciliation>[0]) {
  const sameInstant = (actual: string | null | undefined, expected: string | undefined) => !expected ? !actual : !!actual && new Date(actual).getTime() === new Date(expected).getTime();
  return item.provider === submitted.provider && item.externalRecordId === submitted.externalRecordId
    && item.providerReportedCost === submitted.providerReportedCost && item.providerCostCurrency === submitted.providerCostCurrency
    && (item.providerRequestId || '') === (submitted.providerRequestId || '')
    && (!submitted.serviceKeyId || item.serviceKeyId === submitted.serviceKeyId)
    && (item.fxSnapshotId || '') === (submitted.fxSnapshotId || '')
    && (item.providerToEstimatedFxRate ?? null) === (submitted.providerToEstimatedFxRate ?? null)
    && (submitted.providerRequestId ? item.granularity === 'request' : item.granularity === 'window' && sameInstant(item.windowFrom, submitted.windowFrom) && sameInstant(item.windowTo, submitted.windowTo));
}

type UsageWindow = { from: string; to: string };
function usageWindow(search: string): UsageWindow {
  const query = new URLSearchParams(search);
  const from = Date.parse(query.get('from') || ''); const to = Date.parse(query.get('to') || '');
  if (Number.isFinite(from) && Number.isFinite(to) && to > from && to - from <= 31 * 86_400_000) return { from: new Date(from).toISOString(), to: new Date(to).toISOString() };
  const now = Date.now(); return { from: new Date(now - 30 * 86_400_000).toISOString(), to: new Date(now).toISOString() };
}
function rememberBillingAnchor(event: React.MouseEvent<HTMLAnchorElement>, id: string, windowRange: UsageWindow) {
  if (event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
  const query = new URLSearchParams(window.location.search); query.set('from', windowRange.from); query.set('to', windowRange.to);
  window.history.replaceState(window.history.state, '', `${window.location.pathname}?${query}#billing-${encodeURIComponent(id)}`);
}
