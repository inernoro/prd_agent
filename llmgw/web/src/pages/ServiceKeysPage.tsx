// 接入密钥（控制台 A3「安静精密」调性改版 · F13）。
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import {
  AlertTriangle,
  Check,
  ChevronDown,
  Copy,
  Download,
  KeyRound,
  MessageSquare,
  MoreHorizontal,
  Plus,
  RefreshCw,
  Trash2,
  Users,
  X,
} from 'lucide-react';
import { Link, useNavigate } from 'react-router-dom';
import {
  confirmServiceKeyClientCutover,
  createGatewayAppCaller,
  createServiceKey,
  getGatewayAppCallers,
  getLegacyKeyCutover,
  getOrganization,
  getServiceKeys,
  revokeServiceKey,
  updateLegacyKeyCutover,
} from '@/lib/api';
import { useDialogs } from '@/components/ConfirmDialog';
import { useAuth } from '@/lib/auth';
import { invalidateOnboardingCache } from '@/lib/onboarding';
import { buildServiceKeysCsv } from '@/lib/serviceKeyValidity';
import type {
  CreateServiceKeyRequest,
  CreatedServiceKey,
  LegacyKeyCutoverData,
  OrganizationData,
  ServiceKeyItem,
} from '@/lib/types';
import { HelpPopover, TutorialLink } from '@/components/PageShell';
import { readViewCache, writeViewCache } from '@/lib/viewCache';
import { InlineRefreshBadge } from '@/components/a3/PageSkeleton';
import {
  Dot,
  Drawer,
  LoadState,
  PageHead,
  SearchBox,
  Sec,
  Seg,
  Tag,
  fmtWhen,
  useQuery,
} from '@/components/a3/kit';
import {
  DEFAULT_SCOPES,
  ENV_LABELS,
  KeyDetailDrawer,
  PURPOSE_LABELS,
  SORT_LABELS,
  ServiceKeyCreateDrawer,
  ServiceKeyFilterMenu,
  ServiceKeyRowMenu,
  fmtExpiryShort,
  formatTime,
  parseEpoch,
  resolveAttention,
  resolveTeamDisplay,
  rotationLabel,
  sourceLabel,
  splitValues,
  toLocalInput,
  type SelfServiceRequestType,
  type SortKey,
  type StatusSegKey,
} from '@/components/a3/ServiceKeyDrawers';
import './ServiceKeysPage.css';
import { mutationOutcomeUnknown } from '@/lib/mutationOutcome';
import {
  legacyPolicyGoalObserved,
  LEGACY_POLICY_REJECTED,
  LEGACY_POLICY_NEEDS_READ,
  type LegacyPolicyWrite,
} from '@/lib/legacyKeyPolicy';
import { CALLER_CREATE_REJECTED, KEY_CREATE_REJECTED } from '@/lib/serviceKeyIssuance';
import { callerWorkspaceReturnHref } from '@/lib/appCallerDefaultModel';
import {
  keyLifecycleGoalObserved,
  KEY_CUTOVER_REJECTED,
  KEY_REVOKE_REJECTED,
  type KeyLifecycleIntent,
} from '@/lib/serviceKeyLifecycle';
import { serviceKeyValidity } from '@/lib/serviceKeyValidity';
import { canCreateWildcardServiceKey, canUseCapability } from '@/lib/access';

const DEFAULT_PROTOCOLS = 'gw-native, openai-compatible, claude-compatible, gemini-compatible';
const FALLBACK_FEATURE = 'access';
const FALLBACK_APP_SEGMENT = 'external-client';
const SELF_SERVICE_APP_CALLER = /^[a-z][a-z0-9-]*(\.[a-z][a-z0-9-]*)+::(chat|vision)$/;

export function ServiceKeysPage() {
  const q = useQuery();
  const navigate = useNavigate();
  const contextClient = (q.get('client') || '').trim();
  const contextCaller = (q.get('appCaller') || '').trim();
  const hasContext = Boolean(contextClient || contextCaller);
  const searchParam = q.get('search') ?? '';
  const openParam = (q.get('open') || '').trim() || null;
  const rawTab = q.get('tab');
  const detailTab = rawTab === 'rot' || rawTab === 'usage' ? 'rot' : rawTab === 'net' ? 'net' : 'scope';

  const { tenant, user } = useAuth();
  const accessScope = JSON.stringify([tenant?.id, tenant?.role, user?.username, user?.identityProvider]);
  const accessScopeRef = useRef(accessScope);
  accessScopeRef.current = accessScope;
  const { confirm } = useDialogs();

  const isInternalTenant = tenant?.isInternal === true;
  const isDeveloper = tenant?.role === 'developer';
  const canManageLegacyCutover = canUseCapability(tenant?.role, 'configWrite');
  const canWriteKey = canUseCapability(tenant?.role, 'serviceKeyWrite');

  const [validityNow, setValidityNow] = useState(Date.now);
  const keyValidity = useCallback((item: ServiceKeyItem) => serviceKeyValidity(item, validityNow), [validityNow]);

  const keysCacheKey = `service-keys:${accessScope}`;
  const [items, setItems] = useState<ServiceKeyItem[] | null>(
    () => readViewCache<ServiceKeyItem[]>(keysCacheKey)?.value ?? null,
  );
  const keysSentinelRef = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const now = Date.now();
    const upcoming = (items ?? [])
      .filter(item => item.enabled && item.expiresAt)
      .map(item => new Date(item.expiresAt!).getTime())
      .filter(time => Number.isFinite(time) && time > now);
    if (!upcoming.length) return;
    const timer = window.setTimeout(
      () => setValidityNow(Date.now()),
      Math.min(30_000, Math.max(1, Math.min(...upcoming) - now + 1)),
    );
    return () => window.clearTimeout(timer);
  }, [items, validityNow]);

  const [reading, setReading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [listError, setListError] = useState<string | null>(null);
  const [legacyReadError, setLegacyReadError] = useState<string | null>(null);

  // 搜索、筛选、排序与分页（支持 ?search=... 与 ?open=<keyId> 深链）
  const [search, setSearch] = useState(() => searchParam);
  const prevSearchParamRef = useRef(searchParam);
  const [statusFilter, setStatusFilter] = useState<StatusSegKey>(() =>
    hasContext ? 'context' : searchParam.trim() ? 'all' : 'active',
  );
  useEffect(() => {
    setStatusFilter(hasContext ? 'context' : searchParam.trim() ? 'all' : 'active');
  }, [contextClient, contextCaller, hasContext]);
  useEffect(() => {
    if (prevSearchParamRef.current === searchParam) return;
    prevSearchParamRef.current = searchParam;
    setSearch(searchParam);
    if (searchParam.trim() && !hasContext) {
      setStatusFilter('all');
    }
  }, [searchParam, hasContext]);
  const handleSearchChange = useCallback(
    (value: string) => {
      setSearch(value);
      prevSearchParamRef.current = value;
      q.set({ search: value ? value : null });
    },
    [q],
  );
  const [envFilter, setEnvFilter] = useState<string>('all');
  const [teamFilter, setTeamFilter] = useState<string>('all');
  const [sourceFilter, setSourceFilter] = useState<string>('all');
  const [sortBy, setSortBy] = useState<SortKey>('lastUsed');
  const [visibleLimit, setVisibleLimit] = useState(50);

  // 弹出菜单（筛选下拉 / 排序 / 导出 / 行更多）
  const [dropMenu, setDropMenu] = useState<{ kind: 'env' | 'team' | 'source' | 'sort' | 'export'; el: HTMLElement } | null>(null);
  const [rowMenu, setRowMenu] = useState<{ el: HTMLElement; k: ServiceKeyItem } | null>(null);
  const [picked, setPicked] = useState<Set<string>>(new Set());

  // 详情抽屉辅助状态
  const [scopeCopied, setScopeCopied] = useState(false);
  const [callerQuery, setCallerQuery] = useState('');
  const [detailFocusTick, setDetailFocusTick] = useState(0);
  const pageRootRef = useRef<HTMLDivElement>(null);
  const detailWasOpen = useRef(false);

  // 新建密钥与单次锁状态
  const [createMode, setCreateMode] = useState<'use' | 'rotate'>('use');
  const [creating, setCreating] = useState(false);
  const creatingRef = useRef(false);
  const [creationUnknown, setCreationUnknown] = useState<{
    stage: 'caller' | 'key';
    request: CreateServiceKeyRequest;
    caller: string;
    requestType: SelfServiceRequestType;
    callerTeam: string;
  } | null>(null);
  const [creationCheck, setCreationCheck] = useState<string | null>(null);
  const [checkingCreation, setCheckingCreation] = useState(false);
  const creationReadSequence = useRef(0);
  const [creationCandidates, setCreationCandidates] = useState<{
    scope: string;
    pending: typeof creationUnknown;
    items: ServiceKeyItem[];
  } | null>(null);
  const candidateReadRef = useRef(creationCandidates);
  candidateReadRef.current = creationCandidates;
  const creationUnknownRef = useRef(creationUnknown);
  creationUnknownRef.current = creationUnknown;
  const [showAdvanced, setShowAdvanced] = useState(false);
  const [created, setCreated] = useState<CreatedServiceKey | null>(null);
  const [copied, setCopied] = useState(false);

  // 生命周期（撤销 / 切换确认）单次锁状态
  const [busyId, setBusyId] = useState<string | null>(null);
  const lifecycleRef = useRef(false);
  const [lifecycleReceipt, setLifecycleReceipt] = useState<KeyLifecycleIntent | null>(null);
  const [lifecycleUnknown, setLifecycleUnknown] = useState<KeyLifecycleIntent | null>(null);
  const [lifecycleRead, setLifecycleRead] = useState<ServiceKeyItem[] | null>(null);
  const [lifecycleReadAt, setLifecycleReadAt] = useState<string | null>(null);
  const [lifecycleCheck, setLifecycleCheck] = useState<string | null>(null);
  const [checkingLifecycle, setCheckingLifecycle] = useState(false);
  const checkingLifecycleRef = useRef(false);
  const [lifecycleResolved, setLifecycleResolved] = useState<{
    intent: KeyLifecycleIntent;
    target: ServiceKeyItem;
    related: ServiceKeyItem[];
    readAt: string;
  } | null>(null);

  useEffect(() => {
    if (!lifecycleResolved) return;
    let timer: number;
    const dismissWhenIdle = () => {
      const feedback = document.querySelector('[data-lifecycle-resolved]')?.closest('[role="status"]');
      if (feedback?.contains(document.activeElement)) {
        timer = window.setTimeout(dismissWhenIdle, 8000);
        return;
      }
      setLifecycleResolved(null);
    };
    timer = window.setTimeout(dismissWhenIdle, 8000);
    return () => window.clearTimeout(timer);
  }, [lifecycleResolved]);

  // 新建表单字段
  const [name, setName] = useState('');
  const [sourceSystem, setSourceSystem] = useState('external');
  const [clientCode, setClientCode] = useState('');
  const [environment, setEnvironment] = useState('production');
  const [purpose, setPurpose] = useState<'runtime' | 'release-gate' | 'canary' | 'external-platform'>('external-platform');
  const [appCallerMode, setAppCallerMode] = useState<'generate' | 'existing'>('generate');
  const [appCallerFeature, setAppCallerFeature] = useState('');
  const [identitySlug, setIdentitySlug] = useState('');
  const [appCallerRequestType, setAppCallerRequestType] = useState<SelfServiceRequestType>('chat');
  const [appCallerCodes, setAppCallerCodes] = useState('');
  const [teams, setTeams] = useState<OrganizationData['teams']>([]);
  const [ingressProtocols, setIngressProtocols] = useState(DEFAULT_PROTOCOLS);
  const [scopes, setScopes] = useState(DEFAULT_SCOPES);
  const [expiresPreset, setExpiresPreset] = useState<'none' | '30d' | '90d' | 'custom'>('none');
  const [expiresAt, setExpiresAt] = useState('');
  const [teamId, setTeamId] = useState('');
  const [allowedCidrs, setAllowedCidrs] = useState('');
  const [rateLimitPerMinute, setRateLimitPerMinute] = useState('');
  const [rotatesKeyId, setRotatesKeyId] = useState<string | undefined>();
  const [confirmWildcardRisk, setConfirmWildcardRisk] = useState(false);

  const resetCreationDraft = useCallback(() => {
    setName('');
    setClientCode('');
    setAppCallerFeature('');
    setIdentitySlug('');
    setAppCallerCodes('');
    setTeamId('');
    setAllowedCidrs('');
    setRateLimitPerMinute('');
    setRotatesKeyId(undefined);
    setExpiresPreset('none');
    setExpiresAt('');
    setConfirmWildcardRisk(false);
    setSourceSystem('external');
    setEnvironment('production');
    setPurpose('external-platform');
    setAppCallerMode('generate');
    setAppCallerRequestType('chat');
    setIngressProtocols(DEFAULT_PROTOCOLS);
    setScopes(DEFAULT_SCOPES);
    setCreateMode('use');
  }, []);

  const [knownAppCallers, setKnownAppCallers] = useState<string[]>([]);

  // 旧共享密钥收口治理状态（完整保留 legacyKeyPolicy 并发与未知回执保护）
  const [legacy, setLegacy] = useState<LegacyKeyCutoverData | null>(null);
  const [legacyDeadline, setLegacyDeadline] = useState('');
  const [legacyAllowedCallers, setLegacyAllowedCallers] = useState('');
  const [legacySuccessorIds, setLegacySuccessorIds] = useState('');
  const [legacyRequired, setLegacyRequired] = useState('1');
  const [legacyStatus, setLegacyStatus] = useState<'observing' | 'ready' | 'revoked'>('observing');
  const [legacyBusy, setLegacyBusy] = useState(false);
  const legacyTask = useRef<{ pending: boolean; unknown: LegacyPolicyWrite | null; receipt: boolean; conflict: boolean }>({
    pending: false,
    unknown: null,
    receipt: false,
    conflict: false,
  });
  const legacyDirty = useRef(false);
  const [legacyDraftRevision, setLegacyDraftRevision] = useState<number | null>(null);
  const [legacyUnknown, setLegacyUnknown] = useState<LegacyPolicyWrite | null>(null);
  const [legacyReceipt, setLegacyReceipt] = useState(false);
  const [legacyConflict, setLegacyConflict] = useState(false);
  const [legacyChecking, setLegacyChecking] = useState(false);
  const legacyCheckingRef = useRef(false);
  const legacyReadSequence = useRef(0);
  const [legacyReadAt, setLegacyReadAt] = useState<string | null>(null);
  const [legacyFeedback, setLegacyFeedback] = useState<string | null>(null);
  const [legacySettledFeedback, setLegacySettledFeedback] = useState(false);
  const [legacyDrawerOpen, setLegacyDrawerOpen] = useState(false);
  const [legacyDrawerTab, setLegacyDrawerTab] = useState<'policy' | 'usage'>('policy');
  const legacyDeadlineInputRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    if (!legacySettledFeedback) return;
    const timer = window.setTimeout(() => setLegacyFeedback(null), 5000);
    return () => window.clearTimeout(timer);
  }, [legacySettledFeedback, legacyFeedback]);

  const adoptLegacy = useCallback((data: LegacyKeyCutoverData) => {
    setLegacyReadAt(new Date().toISOString());
    setLegacy(data);
    setLegacyDraftRevision(Number.isSafeInteger(data.policyRevision) && data.policyRevision >= 0 ? data.policyRevision : null);
    setLegacyStatus(data.status === 'not-applicable' ? 'observing' : data.status);
    setLegacyDeadline(data.deadlineAt ? toLocalInput(data.deadlineAt) : '');
    setLegacyAllowedCallers(data.allowedAppCallerCodes.join(', '));
    setLegacySuccessorIds(data.successorServiceKeyIds.join(', '));
    setLegacyRequired(String(data.requiredSuccessorObservations));
    legacyDirty.current = false;
  }, []);

  const load = useCallback(async () => {
    const scope = accessScope;
    setListError(null);
    setLegacyReadError(null);
    setReading(true);
    let keysRead = false;
    let legacyRequest = 0;
    try {
      const res = await getServiceKeys();
      if (accessScopeRef.current !== scope) return;
      if (res.success) {
        keysRead = true;
        setItems(res.data);
        writeViewCache(`service-keys:${scope}`, res.data);
        setValidityNow(Date.now());
        setLifecycleReceipt(null);
      } else {
        setListError(res.error?.message || '加载接入密钥失败');
      }
      if (canManageLegacyCutover) {
        if (legacyCheckingRef.current) return;
        legacyRequest = ++legacyReadSequence.current;
        const legacyRes = await getLegacyKeyCutover();
        if (accessScopeRef.current !== scope) return;
        if (legacyRequest !== legacyReadSequence.current) return;
        if (!legacyRes.success) setLegacyReadError(legacyRes.error?.message || '旧共享密钥状态未读取，请刷新核对。');
        if (legacyRes.success && legacyRes.data.applicable) {
          const task = legacyTask.current;
          if (!legacyDirty.current && !task.pending && !task.unknown && !task.receipt && !task.conflict) adoptLegacy(legacyRes.data);
          else {
            setLegacy(legacyRes.data);
            setLegacyReadAt(new Date().toISOString());
          }
        }
      }
    } catch {
      if (accessScopeRef.current !== scope) return;
      if (keysRead) {
        if (legacyRequest === legacyReadSequence.current) setLegacyReadError('旧共享密钥状态读取中断，请重读。');
      } else {
        setListError('密钥配置读取未完成，请重新读取后核对。');
      }
    } finally {
      if (accessScopeRef.current === scope) setReading(false);
    }
  }, [canManageLegacyCutover, adoptLegacy, accessScope]);

  useEffect(() => {
    const scope = accessScope;
    void load();
    void getGatewayAppCallers({ page: 1, pageSize: 200 }).then((res) => {
      if (accessScopeRef.current === scope && res.success) {
        const codes = Array.from(new Set(res.data.items.map((item) => item.appCallerCode))).sort();
        setKnownAppCallers(codes);
        setAppCallerCodes((current) => current || codes[0] || '');
      }
    });
    void getOrganization().then((res) => {
      if (accessScopeRef.current === scope && res.success) {
        setTeams(res.data.teams.filter((team) => team.status === 'active'));
      }
    });
  }, [load, accessScope]);

  const previousScope = useRef(accessScope);
  useEffect(() => {
    if (previousScope.current === accessScope) return;
    previousScope.current = accessScope;
    creationReadSequence.current++;
    candidateReadRef.current = null;
    creationUnknownRef.current = null;
    setCreationCandidates(null);
    setCreationUnknown(null);
    setCreationCheck(null);
    setCheckingCreation(false);
    setCreated(null);
    q.set({ open: null, tab: null });
    resetCreationDraft();
    setItems(null);
    setPicked(new Set());
    setLifecycleUnknown(null);
    setLifecycleReceipt(null);
    setLifecycleResolved(null);
    setLifecycleRead(null);
    setLifecycleReadAt(null);
    setLifecycleCheck(null);
    setBusyId(null);
    setError(null);
    creatingRef.current = false;
    lifecycleRef.current = false;
    checkingLifecycleRef.current = false;
    setCheckingLifecycle(false);
    setCreating(false);
  }, [accessScope, resetCreationDraft, q]);

  const isCreateOpen = openParam === 'create';
  const selectedKey = useMemo(() => {
    if (!openParam || openParam === 'create' || !items) return null;
    const exact = items.find((item) => item.id === openParam);
    if (exact) return exact;
    const prefixMatches = items.filter((item) => item.keyPrefix === openParam);
    return prefixMatches.length === 1 ? prefixMatches[0] : null;
  }, [items, openParam]);

  useEffect(() => {
    if (hasContext && openParam && openParam !== 'create') {
      q.set({ open: null, tab: null });
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [contextClient, contextCaller]);

  useLayoutEffect(() => {
    if (!detailFocusTick) return;
    const closeBtn = document.querySelector<HTMLButtonElement>('[data-a3="key-drawer"] [data-a3="drawer-close"]');
    closeBtn?.focus({ preventScroll: true });
  }, [detailFocusTick]);

  useLayoutEffect(() => {
    const open = Boolean(selectedKey);
    if (detailWasOpen.current && !open) {
      queueMicrotask(() => {
        if (document.activeElement === document.body && !document.querySelector('[data-a3="key-drawer"]')) {
          pageRootRef.current
            ?.querySelector<HTMLInputElement>('input[aria-label="搜索密钥名称、客户端或调用用途"]')
            ?.focus({ preventScroll: true });
        }
      });
    }
    detailWasOpen.current = open;
  }, [selectedKey]);

  const closeDrawer = useCallback(() => {
    if (isCreateOpen && (creatingRef.current || creationUnknown)) return;
    q.set({ open: null, tab: null });
  }, [isCreateOpen, creationUnknown, q]);

  const openDetailDrawer = useCallback(
    (id: string, tab: 'scope' | 'rot' | 'net' = 'scope') => {
      setScopeCopied(false);
      setCallerQuery('');
      q.set({ open: id, tab: tab === 'scope' ? null : tab });
    },
    [q],
  );

  const applyRotationTarget = useCallback((item: ServiceKeyItem) => {
    setName(`${item.name} rotation`);
    setSourceSystem(item.sourceSystem);
    setClientCode(item.clientCode);
    setEnvironment(item.environment === 'unknown' ? 'production' : item.environment);
    setPurpose(item.purpose);
    setAppCallerMode('existing');
    setAppCallerCodes(item.appCallerCodes.join(', '));
    setIngressProtocols(item.ingressProtocols.join(', '));
    setScopes(item.scopes.join(', '));
    setTeamId(item.teamId || '');
    setAllowedCidrs(item.allowedCidrs.join(', '));
    setRateLimitPerMinute(item.rateLimitPerMinute ? String(item.rateLimitPerMinute) : '');
    setRotatesKeyId(item.id);
    setConfirmWildcardRisk(false);
  }, []);

  const rotatableKeys = useMemo(
    () => (items ?? []).filter((item) => item.enabled && (item.rotationState === 'active' || item.rotationState === 'completed')),
    [items],
  );

  const openCreateDrawer = useCallback(
    (mode: 'use' | 'rotate' = 'use') => {
      if (creatingRef.current || creationUnknown) {
        q.set({ open: 'create', tab: null });
        return;
      }
      setError(null);
      setShowAdvanced(false);
      setCreateMode(mode);
      if (mode === 'rotate') {
        const first = rotatableKeys[0];
        if (first) applyRotationTarget(first);
      } else {
        setRotatesKeyId(undefined);
        if (sourceSystem.trim().toLowerCase() !== 'map') setAppCallerMode('generate');
      }
      q.set({ open: 'create', tab: null });
    },
    [creationUnknown, q, rotatableKeys, applyRotationTarget, sourceSystem],
  );

  const openCreateForMissingMapPurpose = useCallback(
    (missingPurpose: 'runtime' | 'release-gate' | 'canary') => {
      if (creatingRef.current || creationUnknown) {
        q.set({ open: 'create', tab: null });
        return;
      }
      setError(null);
      setCreateMode('use');
      setRotatesKeyId(undefined);
      setSourceSystem('map');
      setEnvironment('production');
      setPurpose(missingPurpose);
      setClientCode(`map-${missingPurpose}`);
      setName(`MAP ${PURPOSE_LABELS[missingPurpose]} 生产`);
      setAppCallerMode('existing');
      setShowAdvanced(true);
      q.set({ open: 'create', tab: null });
    },
    [creationUnknown, q],
  );

  const startRotation = useCallback(
    (item: ServiceKeyItem) => {
      if (creatingRef.current || creationUnknown || lifecycleRef.current || lifecycleUnknown || lifecycleReceipt) return;
      setError(null);
      setCreateMode('rotate');
      applyRotationTarget(item);
      setShowAdvanced(true);
      q.set({ open: 'create', tab: null });
    },
    [creationUnknown, lifecycleUnknown, lifecycleReceipt, applyRotationTarget, q],
  );

  const switchCreateTab = (nextTab: string) => {
    if (creatingRef.current || creationUnknown) return;
    const mode = nextTab === 'rotate' ? 'rotate' : 'use';
    setCreateMode(mode);
    if (mode === 'rotate') {
      const target = rotatableKeys.find((k) => k.id === rotatesKeyId) ?? rotatableKeys[0];
      if (target) applyRotationTarget(target);
    } else {
      setRotatesKeyId(undefined);
      setName('');
      setClientCode('');
      setAppCallerMode(sourceSystem.trim().toLowerCase() === 'map' ? 'existing' : 'generate');
    }
  };

  const updateExpiresPreset = (preset: 'none' | '30d' | '90d' | 'custom') => {
    setExpiresPreset(preset);
    if (preset === 'none') {
      setExpiresAt('');
    } else if (preset === '30d') {
      setExpiresAt(toLocalInput(new Date(Date.now() + 30 * 86_400_000).toISOString()));
    } else if (preset === '90d') {
      setExpiresAt(toLocalInput(new Date(Date.now() + 90 * 86_400_000).toISOString()));
    }
  };

  const generatedAppCallerCode = buildAppCallerCode(
    clientCode || normalizeClientCode(name),
    appCallerFeature,
    appCallerRequestType,
    identitySlug,
  );
  const generatedAppCallerValid =
    SELF_SERVICE_APP_CALLER.test(generatedAppCallerCode) && generatedAppCallerCode.length <= 200;
  const needsIdentitySlug = appCallerMode === 'generate' && !toAppCallerSegment(appCallerFeature);
  const effectiveAppCallerCodes =
    appCallerMode === 'generate' ? [generatedAppCallerCode] : splitValues(appCallerCodes);
  const appCallerTeamId = teamId.trim() || tenant?.teamIds[0] || teams[0]?.id || '';
  const appCallerTeamName = teams.find((team) => team.id === appCallerTeamId)?.name || '默认团队';
  const usesWildcard =
    sourceSystem.trim() === '*' ||
    effectiveAppCallerCodes.includes('*') ||
    splitValues(ingressProtocols).includes('*') ||
    splitValues(scopes).includes('*');
  const sourceIsMap = sourceSystem.trim().toLowerCase() === 'map';
  const purposeMatchesSource = sourceIsMap ? purpose !== 'external-platform' : purpose === 'external-platform';
  const purposeMatchesTenant = isInternalTenant || (!sourceIsMap && purpose === 'external-platform');
  const canCreateWildcard = canCreateWildcardServiceKey(tenant?.role);
  const canSubmit =
    Boolean(name.trim()) &&
    Boolean(sourceSystem.trim()) &&
    /^[a-z][a-z0-9._-]{1,79}$/.test(clientCode.trim().toLowerCase()) &&
    Boolean(environment) &&
    effectiveAppCallerCodes.length > 0 &&
    (appCallerMode !== 'generate' || generatedAppCallerValid) &&
    (createMode !== 'rotate' || Boolean(rotatesKeyId)) &&
    splitValues(ingressProtocols).length > 0 &&
    splitValues(scopes).length > 0 &&
    purposeMatchesSource &&
    purposeMatchesTenant &&
    (!usesWildcard || (canCreateWildcard && confirmWildcardRisk));

  const updateName = (value: string) => {
    const previousAutomaticClientCode = normalizeClientCode(name);
    setName(value);
    if (!rotatesKeyId) {
      setClientCode((current) =>
        !current || current === previousAutomaticClientCode ? normalizeClientCode(value) : current,
      );
    }
  };

  const updateSourceSystem = (value: string) => {
    setSourceSystem(value);
    const nextIsMap = value.trim().toLowerCase() === 'map';
    if (nextIsMap && purpose === 'external-platform') setPurpose('runtime');
    if (!nextIsMap && purpose !== 'external-platform') setPurpose('external-platform');
    if (nextIsMap) setAppCallerMode('existing');
  };

  const submit = async () => {
    if (
      !canUseCapability(tenant?.role, 'serviceKeyWrite') ||
      !canSubmit ||
      creatingRef.current ||
      creationUnknown ||
      Boolean(rotatesKeyId && (lifecycleRef.current || lifecycleUnknown || lifecycleReceipt))
    ) {
      return;
    }
    if (expiresAt && !Number.isFinite(Date.parse(expiresAt))) {
      setError('过期时间无效，请重新选择。');
      return;
    }
    const scope = accessScope;
    creatingRef.current = true;
    setCreating(true);
    setError(null);
    setCreationCheck(null);
    setCreated(null);
    setCreationCandidates(null);
    const request: CreateServiceKeyRequest = {
      name: name.trim(),
      sourceSystem: sourceSystem.trim(),
      clientCode: clientCode.trim().toLowerCase(),
      environment,
      purpose,
      appCallerCodes: effectiveAppCallerCodes,
      ingressProtocols: splitValues(ingressProtocols),
      scopes: splitValues(scopes),
      teamId: teamId.trim() || (isDeveloper ? appCallerTeamId : '') || undefined,
      allowedCidrs: splitValues(allowedCidrs),
      rateLimitPerMinute: rateLimitPerMinute ? Number(rateLimitPerMinute) : undefined,
      rotatesKeyId,
      expiresAt: expiresAt ? new Date(expiresAt).toISOString() : undefined,
      confirmWildcardRisk,
    };
    let stage: 'caller' | 'key' = appCallerMode === 'generate' ? 'caller' : 'key';
    const snapshot = () => ({
      stage,
      request,
      caller: generatedAppCallerCode,
      requestType: appCallerRequestType,
      callerTeam: appCallerTeamId,
    });
    try {
      if (appCallerMode === 'generate') {
        if (!appCallerTeamId) {
          setError('当前租户还没有可用团队，无法登记调用用途。请先在组织与团队里建一个团队。');
          return;
        }
        const callerRes = await createGatewayAppCaller({
          teamId: appCallerTeamId,
          appCallerCode: generatedAppCallerCode,
          requestType: appCallerRequestType,
          title: name.trim() || generatedAppCallerCode,
          ingressProtocol: 'openai-compatible',
        });
        if (accessScopeRef.current !== scope) return;
        if (!callerRes.success) {
          if (mutationOutcomeUnknown(callerRes.error?.code, CALLER_CREATE_REJECTED)) setCreationUnknown(snapshot());
          else setError(callerRes.error?.message || '调用身份登记被拒绝，密钥未签发');
          return;
        }
        setKnownAppCallers((current) =>
          current.includes(generatedAppCallerCode) ? current : [...current, generatedAppCallerCode].sort(),
        );
      }
      stage = 'key';
      const res = await createServiceKey(request);
      if (accessScopeRef.current !== scope) return;
      if (!res.success) {
        if (mutationOutcomeUnknown(res.error?.code, KEY_CREATE_REJECTED)) setCreationUnknown(snapshot());
        else setError(res.error?.message || '密钥签发请求被拒绝');
        return;
      }
      setCreated(res.data);
      invalidateOnboardingCache(tenant?.id);
      q.set({ open: null, tab: null });
      setName('');
      setClientCode('');
      setAppCallerMode(sourceIsMap ? 'existing' : 'generate');
      setAppCallerFeature('');
      setIdentitySlug('');
      setAppCallerCodes('');
      setTeamId('');
      setAllowedCidrs('');
      setRateLimitPerMinute('');
      setRotatesKeyId(undefined);
      setConfirmWildcardRisk(false);
      setExpiresPreset('none');
      setExpiresAt('');
      setCreateMode('use');
      await load();
    } catch {
      if (accessScopeRef.current === scope) setCreationUnknown(snapshot());
    } finally {
      if (accessScopeRef.current === scope) {
        creatingRef.current = false;
        setCreating(false);
      }
    }
  };

  const reconcileCreation = async () => {
    const pending = creationUnknown;
    if (!pending || checkingCreation || creatingRef.current || lifecycleRef.current || lifecycleUnknown || lifecycleReceipt) return;
    const scope = accessScope;
    const sequence = ++creationReadSequence.current;
    const current = () =>
      accessScopeRef.current === scope &&
      sequence === creationReadSequence.current &&
      creationUnknownRef.current === pending;
    candidateReadRef.current = null;
    setCreationCandidates(null);
    setCheckingCreation(true);
    try {
      if (pending.stage === 'caller') {
        const result = await getGatewayAppCallers({
          search: pending.caller,
          requestType: pending.requestType,
          page: 1,
          pageSize: 200,
        });
        if (!current()) return;
        if (!result.success) {
          setCreationCheck('调用身份核对读取失败，原提交结果仍未确认。');
          return;
        }
        const found = result.data.items.find(
          (item) =>
            item.appCallerCode.toLowerCase() === pending.caller.toLowerCase() &&
            item.requestType === pending.requestType &&
            item.teamId === pending.callerTeam,
        );
        if (found && ['discovered', 'configured', 'active'].includes(found.status.toLowerCase())) {
          setCreationUnknown(null);
          setCreationCheck('已确认同一调用身份和团队，密钥尚未签发，可继续。');
        } else {
          setCreationCheck('尚未确认可继续的调用身份；请到调用方治理核对团队、用途和管理状态。');
        }
      } else {
        const result = await getServiceKeys();
        if (!current()) return;
        if (!result.success) {
          setCreationCheck('密钥核对读取失败，签发结果仍未确认。');
          return;
        }
        setItems(result.data);
        setValidityNow(Date.now());
        const candidates = result.data.filter((item) => creationRequestMatches(item, pending.request));
        setCreationCandidates({ scope, pending, items: candidates });
        setCreationCheck(
          candidates.length
            ? `找到 ${candidates.length} 把可能相关的密钥；不能确认哪把属于本次签发，明文无法重现。请核对并撤销不再使用的候选。`
            : '尚未找到可确认的签发记录；结果仍未知，不会再次签发。',
        );
      }
    } catch {
      if (current()) setCreationCheck('核对读取中断，原提交结果仍未确认，请重试读取。');
    } finally {
      if (current()) setCheckingCreation(false);
    }
  };

  const candidateFor = useCallback(
    (item: ServiceKeyItem) =>
      creationUnknown?.stage === 'key' &&
      creationCandidates?.scope === accessScope &&
      creationCandidates.pending === creationUnknown
        ? creationCandidates.items.find(
            (candidate) =>
              candidate.id === item.id &&
              candidate.enabled &&
              candidateFingerprint(candidate) === candidateFingerprint(item),
          )
        : undefined,
    [creationUnknown, creationCandidates, accessScope],
  );

  const endCreationCheck = async () => {
    if (
      creationUnknown?.stage !== 'key' ||
      !canUseCapability(tenant?.role, 'serviceKeyWrite') ||
      creatingRef.current ||
      lifecycleRef.current ||
      lifecycleUnknown ||
      lifecycleReceipt ||
      checkingCreation
    ) {
      return;
    }
    const pending = creationUnknown;
    const scope = accessScope;
    creatingRef.current = true;
    try {
      const agreed = await confirm({
        title: '结束核对并重新准备？',
        description:
          '原签发仍未确认，可能已有或稍后出现有效密钥；结束不会撤销它们，也不能恢复明文。请先核对候选及审计。继续只清空本次表单、准备新任务，不会重发原请求。',
        tone: 'danger',
        confirmLabel: '清空并重新准备',
      });
      if (!agreed || accessScopeRef.current !== scope || creationUnknownRef.current !== pending) return;
      creationReadSequence.current++;
      candidateReadRef.current = null;
      creationUnknownRef.current = null;
      setCreationUnknown(null);
      setCreationCandidates(null);
      setCreated(null);
      resetCreationDraft();
      q.set({ open: 'create', tab: null });
      setCreationCheck('已清空表单，尚未提交新任务。原签发仍可能有效，请继续核对审计。');
    } finally {
      if (accessScopeRef.current === scope) creatingRef.current = false;
    }
  };

  const runLifecycle = async (item: ServiceKeyItem, kind: KeyLifecycleIntent['kind']) => {
    const candidate = kind === 'revoke' ? candidateFor(item) : undefined;
    if (
      !canUseCapability(tenant?.role, 'serviceKeyWrite') ||
      lifecycleRef.current ||
      lifecycleUnknown ||
      lifecycleReceipt ||
      creatingRef.current ||
      checkingCreation ||
      (creationUnknown && !candidate)
    ) {
      return;
    }
    const scope = accessScope;
    const authorizedRead = creationCandidates;
    lifecycleRef.current = true;
    setBusyId(item.id);
    setLifecycleResolved(null);
    const intent: KeyLifecycleIntent = {
      kind,
      id: item.id,
      name: item.name,
      predecessorId: item.rotatesKeyId,
      successorId: item.rotatedByKeyId,
    };
    const markUnknown = () => {
      setLifecycleUnknown(intent);
      setLifecycleRead(null);
      setLifecycleReadAt(null);
      setLifecycleCheck(null);
      setError(null);
    };
    try {
      const confirmed = await confirm(
        kind === 'revoke'
          ? {
              title: `撤销接入密钥「${item.name}」？`,
              description: candidate
                ? `候选 ID：${item.id}。范围与本次请求一致，但不能证明它属于本次签发；撤销后使用它的客户端立即收到 401，且明文无法恢复。原签发仍待核，不会重复签发。`
                : '撤销后使用它的客户端会立即收到 401。',
              tone: 'danger',
              confirmLabel: '撤销',
            }
          : {
              title: `确认「${item.name}」的客户端已经全部切换到新密钥？`,
              description: '确认后旧密钥进入可撤销状态。',
              confirmLabel: '已全部切换',
            },
      );
      if (!confirmed || accessScopeRef.current !== scope) return;
      if (candidate) {
        if (candidateReadRef.current !== authorizedRead || creationUnknownRef.current !== authorizedRead?.pending) return;
        let fresh;
        try {
          fresh = await getServiceKeys();
        } catch {
          if (accessScopeRef.current === scope) {
            candidateReadRef.current = null;
            setCreationCandidates(null);
            setCreationCheck('候选读取中断，未撤销；请重新核对本次步骤。');
          }
          return;
        }
        if (accessScopeRef.current !== scope) return;
        const target = fresh.success ? fresh.data.find((key) => key.id === item.id) : undefined;
        if (!target || candidateFingerprint(target) !== candidateFingerprint(candidate)) {
          candidateReadRef.current = null;
          setCreationCandidates(null);
          setCreationCheck(
            fresh.success
              ? '候选状态已变化，未撤销；请重新核对本次步骤并确认目标。'
              : '候选读取失败，未撤销；请重新核对本次步骤。',
          );
          return;
        }
      }
      const response =
        kind === 'revoke'
          ? await revokeServiceKey(intent.id)
          : await confirmServiceKeyClientCutover(intent.id, intent.successorId || '');
      if (accessScopeRef.current !== scope) return;
      if (!response.success) {
        if (mutationOutcomeUnknown(response.error?.code, kind === 'revoke' ? KEY_REVOKE_REJECTED : KEY_CUTOVER_REJECTED)) {
          markUnknown();
        } else {
          setError(response.error?.message || '操作在写入前被拒绝，请读取当前状态。');
        }
        return;
      }
      if (response.data.id !== intent.id || (kind === 'revoke' && (!('revoked' in response.data) || response.data.revoked !== true))) {
        markUnknown();
        return;
      }
      if (kind === 'cutover' && (!('rotationState' in response.data) || response.data.rotationState !== 'client-switched')) {
        markUnknown();
        return;
      }
      if (kind === 'cutover' && 'successorKeyId' in response.data && response.data.successorKeyId !== intent.successorId) {
        markUnknown();
        setLifecycleCheck(`服务端回报的后继 ${response.data.successorKeyId} 与操作前不同；请核对完整配对。`);
        return;
      }
      const confirmedPhase =
        'rotationState' in response.data && typeof response.data.rotationState === 'string'
          ? response.data.rotationState
          : kind === 'revoke'
            ? 'revoked'
            : 'client-switched';
      if (candidate) {
        candidateReadRef.current = null;
        setCreationCandidates(null);
      }
      setLifecycleReceipt(intent);
      setItems(
        (current) =>
          current?.map((key) =>
            key.id !== intent.id
              ? key
              : kind === 'revoke'
                ? { ...key, enabled: false, rotationState: confirmedPhase }
                : { ...key, rotationState: confirmedPhase },
          ) ?? current,
      );
      invalidateOnboardingCache(tenant?.id);
      await load();
    } catch {
      if (accessScopeRef.current === scope) markUnknown();
    } finally {
      if (accessScopeRef.current === scope) {
        lifecycleRef.current = false;
        setBusyId(null);
      }
    }
  };

  const revoke = (item: ServiceKeyItem) => runLifecycle(item, 'revoke');
  const confirmClientCutover = (item: ServiceKeyItem) => runLifecycle(item, 'cutover');

  const batchRevoke = async () => {
    if (
      !canWriteKey ||
      lifecycleRef.current ||
      lifecycleUnknown ||
      lifecycleReceipt ||
      creatingRef.current ||
      checkingCreation ||
      creationUnknown
    ) {
      return;
    }
    const revocable = (items ?? []).filter(
      (k) =>
        picked.has(k.id) &&
        k.enabled &&
        k.rotationState !== 'awaiting-client-cutover' &&
        !(k.rotationState === 'client-switched' && Boolean(k.rotatesKeyId) && !k.rotatedByKeyId),
    );
    if (!revocable.length) {
      setError('所选密钥中没有可直接撤销的有效密钥（等待切换确认中的密钥需先确认切换）。');
      return;
    }
    const scope = accessScope;
    lifecycleRef.current = true;
    try {
      const agreed = await confirm({
        title: `批量撤销 ${revocable.length} 把接入密钥？`,
        description: `将依次撤销：${revocable.slice(0, 5).map((k) => k.name).join('、')}${revocable.length > 5 ? ` 等 ${revocable.length} 把` : ''}。撤销后使用这些密钥的客户端立即收到 401。`,
        tone: 'danger',
        confirmLabel: '确认批量撤销',
      });
      if (!agreed || accessScopeRef.current !== scope) return;
      const doneIds = new Set<string>();
      for (const target of revocable) {
        setBusyId(target.id);
        const intent: KeyLifecycleIntent = {
          kind: 'revoke',
          id: target.id,
          name: target.name,
          predecessorId: target.rotatesKeyId,
          successorId: target.rotatedByKeyId,
        };
        try {
          const res = await revokeServiceKey(target.id);
          if (accessScopeRef.current !== scope) return;
          if (!res.success) {
            if (mutationOutcomeUnknown(res.error?.code, KEY_REVOKE_REJECTED)) {
              setLifecycleUnknown(intent);
              setLifecycleRead(null);
              setLifecycleReadAt(null);
              setLifecycleCheck(null);
              break;
            }
            setError(`撤销「${target.name}」被拒绝：${res.error?.message || '请刷新重试'}`);
            break;
          }
          if (res.data.id !== target.id || res.data.revoked !== true) {
            setLifecycleUnknown(intent);
            break;
          }
          doneIds.add(target.id);
        } catch {
          if (accessScopeRef.current === scope) {
            setLifecycleUnknown(intent);
            setLifecycleRead(null);
            setLifecycleReadAt(null);
            setLifecycleCheck(null);
          }
          break;
        }
      }
      if (doneIds.size > 0) {
        setPicked((prev) => {
          const next = new Set(prev);
          for (const id of doneIds) next.delete(id);
          return next;
        });
        invalidateOnboardingCache(tenant?.id);
        await load();
      }
    } finally {
      if (accessScopeRef.current === scope) {
        lifecycleRef.current = false;
        setBusyId(null);
      }
    }
  };

  const reconcileLifecycle = async () => {
    if (!lifecycleUnknown || checkingLifecycleRef.current) return;
    const intent = lifecycleUnknown;
    const scope = accessScope;
    checkingLifecycleRef.current = true;
    setCheckingLifecycle(true);
    setLifecycleRead(null);
    setLifecycleReadAt(null);
    try {
      const response = await getServiceKeys();
      if (accessScopeRef.current !== scope) return;
      if (!response.success) {
        setLifecycleCheck('读取失败，原操作结果仍未确认。');
        return;
      }
      const readAt = new Date().toISOString();
      setItems(response.data);
      setValidityNow(Date.now());
      const target = response.data.find((item) => item.id === intent.id);
      if (target && keyLifecycleGoalObserved(intent, response.data)) {
        setLifecycleResolved({
          intent,
          target,
          related: response.data.filter(
            (item) => item.id !== target.id && [intent.predecessorId, intent.successorId].includes(item.id),
          ),
          readAt,
        });
        setLifecycleUnknown(null);
        setLifecycleRead(null);
        setLifecycleCheck(null);
        invalidateOnboardingCache(tenant?.id);
        return;
      }
      setLifecycleRead(response.data);
      setLifecycleReadAt(readAt);
      setLifecycleCheck('当前读取尚未满足完整目标，或相关密钥不在可见范围；原操作仍待核，不会重提。');
    } catch {
      if (accessScopeRef.current === scope) setLifecycleCheck('读取中断，原操作结果仍未确认。');
    } finally {
      if (accessScopeRef.current === scope) {
        checkingLifecycleRef.current = false;
        setCheckingLifecycle(false);
      }
    }
  };

  const copyCreatedKey = async () => {
    if (!created) return;
    await navigator.clipboard.writeText(created.key);
    setCopied(true);
    window.setTimeout(() => setCopied(false), 1600);
  };

  const readLegacyPolicy = async (discardDraft = false) => {
    if (legacyCheckingRef.current || legacyTask.current.pending) return;
    legacyCheckingRef.current = true;
    setLegacyChecking(true);
    setLegacyReadError(null);
    setLegacySettledFeedback(false);
    const request = ++legacyReadSequence.current;
    try {
      const response = await getLegacyKeyCutover();
      if (request !== legacyReadSequence.current) return;
      if (!response.success || !response.data.applicable) {
        setLegacyFeedback(
          response.success
            ? '当前未取得适用策略，原草稿与待核状态保留。'
            : `策略读取失败，原草稿与待核状态保留：${response.error.message}`,
        );
        return;
      }
      const data = response.data;
      if (!Number.isSafeInteger(data.policyRevision) || data.policyRevision < 0) {
        setLegacyFeedback('未取得可校验的策略版本，原草稿保留；请刷新或联系管理员确认服务版本。');
        return;
      }
      setLegacy(data);
      setLegacyReadAt(new Date().toISOString());
      const task = legacyTask.current;
      const superseded = Boolean(
        task.unknown &&
          data.policyRevision > task.unknown.expectedPolicyRevision &&
          !legacyPolicyGoalObserved(task.unknown, data),
      );
      if (task.unknown && !legacyPolicyGoalObserved(task.unknown, data) && !(discardDraft && superseded)) {
        setLegacyFeedback(
          superseded
            ? '当前策略已更新为其他目标，原请求回执未确认；可保留本次草稿核对，或丢弃原草稿并按最新策略编辑。'
            : '已读取当前策略，但尚未符合本次完整目标；结果仍待核，不会重新提交。',
        );
        return;
      }
      if (task.unknown || task.receipt || discardDraft) {
        const wasUnknown = Boolean(task.unknown);
        const wasReceipt = task.receipt;
        adoptLegacy(data);
        task.unknown = null;
        task.receipt = false;
        task.conflict = false;
        setLegacyUnknown(null);
        setLegacyReceipt(false);
        setLegacyConflict(false);
        setLegacySettledFeedback(true);
        setLegacyFeedback(
          superseded
            ? '已丢弃原草稿，按最新策略开始新编辑；原请求回执仍未确认。'
            : wasUnknown
              ? '已核对当前策略符合本次目标；未确认原请求或审计回执。'
              : wasReceipt
                ? '保存已确认，已读取当前策略。'
                : '已丢弃原草稿，按最新读取版本编辑。',
        );
      }
    } catch {
      setLegacyFeedback('策略读取中断，原草稿与待核状态保留。');
    } finally {
      legacyCheckingRef.current = false;
      setLegacyChecking(false);
    }
  };

  const saveLegacyCutover = async () => {
    const task = legacyTask.current;
    if (
      !canManageLegacyCutover ||
      !legacyDeadline ||
      !Number.isSafeInteger(legacyDraftRevision) ||
      legacyDraftRevision === null ||
      task.pending ||
      task.unknown ||
      task.receipt ||
      task.conflict
    ) {
      return;
    }
    const deadline = new Date(legacyDeadline);
    if (!Number.isFinite(deadline.getTime())) {
      setLegacyFeedback('截止时间无效，请重新填写。');
      return;
    }
    const snapshot: LegacyPolicyWrite = {
      expectedPolicyRevision: legacyDraftRevision,
      status: legacyStatus,
      deadlineAt: deadline.toISOString(),
      allowedAppCallerCodes: splitValues(legacyAllowedCallers),
      successorServiceKeyIds: splitValues(legacySuccessorIds),
      requiredSuccessorObservations: Math.max(1, Number(legacyRequired) || 1),
    };
    task.pending = true;
    legacyReadSequence.current++;
    setLegacyBusy(true);
    setLegacyFeedback(null);
    setLegacySettledFeedback(false);
    let submitted = false;
    const unknown = () => {
      task.unknown = snapshot;
      setLegacyUnknown(snapshot);
      setLegacyFeedback('保存结果未确认，可能已生效；本次草稿已保留。请核对当前策略，不会重新提交。');
    };
    try {
      if (
        snapshot.status === 'revoked' &&
        !(await confirm({
          title: '确认撤销旧共享密钥？',
          description: '撤销后使用旧密钥的客户端立即收到 401，且无法恢复。',
          tone: 'danger',
          confirmLabel: '撤销旧共享密钥',
        }))
      ) {
        return;
      }
      submitted = true;
      const response = await updateLegacyKeyCutover(snapshot);
      if (!response.success) {
        if (mutationOutcomeUnknown(response.error?.code, LEGACY_POLICY_REJECTED)) unknown();
        else {
          if (LEGACY_POLICY_NEEDS_READ.some((code) => code === response.error?.code)) {
            task.conflict = true;
            setLegacyConflict(true);
          }
          setLegacyFeedback(`本次未写入，草稿保留：${response.error.message}`);
        }
        return;
      }
      if (
        !Number.isSafeInteger(response.data.policyRevision) ||
        response.data.policyRevision !== snapshot.expectedPolicyRevision + 1 ||
        response.data.status !== snapshot.status
      ) {
        unknown();
        return;
      }
      task.receipt = true;
      setLegacyReceipt(true);
      setLegacyFeedback(`已确认保存策略 v${response.data.policyRevision}，正在读取当前策略。`);
      task.pending = false;
      await readLegacyPolicy();
    } catch {
      if (submitted) unknown();
      else setLegacyFeedback('确认未完成，本次尚未发送保存请求。');
    } finally {
      task.pending = false;
      setLegacyBusy(false);
    }
  };

  const legacyLocked = legacyBusy || legacyChecking || Boolean(legacyUnknown) || legacyReceipt || legacyConflict;

  const toggleLegacyCallerAllowance = (callerCode: string | null | undefined) => {
    const code = (callerCode || '').trim();
    if (!code || legacyLocked) return;
    const list = splitValues(legacyAllowedCallers);
    const exists = list.some((c) => c.toLowerCase() === code.toLowerCase());
    const next = exists ? list.filter((c) => c.toLowerCase() !== code.toLowerCase()) : [...list, code];
    legacyDirty.current = true;
    setLegacyAllowedCallers(next.join(', '));
  };

  // 统计与筛选
  const activeKeys = useMemo(
    () => (items ?? []).filter((item) => keyValidity(item).value === 'active'),
    [items, keyValidity],
  );

  const mapCoverage = useMemo(
    () =>
      (['runtime', 'release-gate', 'canary'] as const).map((requiredPurpose) => ({
        purpose: requiredPurpose,
        ready: activeKeys.some(
          (item) =>
            item.sourceSystem.toLowerCase() === 'map' &&
            item.environment === 'production' &&
            item.purpose === requiredPurpose,
        ),
      })),
    [activeKeys],
  );

  const externalIdentities = useMemo(
    () =>
      Array.from(
        new Set(
          activeKeys
            .filter((item) => item.purpose === 'external-platform')
            .map((item) => `${item.clientCode} · ${item.environment}`),
        ),
      ),
    [activeKeys],
  );

  const matchesContext = useCallback(
    (item: ServiceKeyItem) =>
      (!contextClient || item.clientCode === contextClient) &&
      (!contextCaller || item.appCallerCodes.some((code) => code.toLowerCase() === contextCaller.toLowerCase())),
    [contextClient, contextCaller],
  );

  const isAttentionItem = useCallback(
    (item: ServiceKeyItem) => {
      if (!item.enabled) return false;
      const validity = keyValidity(item).value;
      if (validity === 'unknown') return true;
      if (validity === 'expired') return false;
      const attn = resolveAttention(item, validityNow);
      if (attn.state === 'soon' || attn.state === 'idle' || attn.state === 'legacy') return true;
      return (
        item.rotationState === 'new-key-created' ||
        item.rotationState === 'awaiting-client-cutover' ||
        item.rotationState === 'client-switched'
      );
    },
    [keyValidity, validityNow],
  );

  const counts = useMemo(() => {
    const all = items ?? [];
    return {
      context: hasContext ? all.filter(matchesContext).length : 0,
      active: all.filter((k) => keyValidity(k).value === 'active').length,
      attn: all.filter(isAttentionItem).length,
      expired: all.filter((k) => keyValidity(k).value === 'expired').length,
      all: all.length,
    };
  }, [items, hasContext, matchesContext, keyValidity, isAttentionItem]);

  const teamOptions = useMemo(() => {
    const byId = new Map<string, string>();
    for (const t of teams) {
      if (t.id && t.name) byId.set(t.id, t.name);
    }
    for (const k of items ?? []) {
      if (k.teamId && k.teamName && k.teamName.trim() !== k.teamId.trim() && !byId.has(k.teamId)) {
        byId.set(k.teamId, k.teamName.trim());
      }
    }
    return Array.from(byId.entries()).map(([id, label]) => ({ id, label }));
  }, [teams, items]);

  const sourceOptions = useMemo(() => {
    const set = new Set<string>(['map', 'external']);
    for (const k of items ?? []) {
      if (k.sourceSystem) set.add(k.sourceSystem.toLowerCase());
    }
    return Array.from(set);
  }, [items]);

  const filteredKeys = useMemo(() => {
    const all = items ?? [];
    const needle = search.trim().toLowerCase();
    const list = all.filter((k) => {
      if (statusFilter === 'context' && !matchesContext(k)) return false;
      if (statusFilter === 'active' && keyValidity(k).value !== 'active') return false;
      if (statusFilter === 'attn' && !isAttentionItem(k)) return false;
      if (statusFilter === 'expired' && keyValidity(k).value !== 'expired') return false;
      if (envFilter !== 'all' && k.environment !== envFilter) return false;
      if (teamFilter === '__none__' && k.teamId) return false;
      if (teamFilter !== 'all' && teamFilter !== '__none__' && k.teamId !== teamFilter) return false;
      if (sourceFilter !== 'all' && k.sourceSystem.toLowerCase() !== sourceFilter) return false;
      if (needle) {
        const hay = [
          k.name,
          k.keyPrefix,
          k.clientCode,
          k.environment,
          k.purpose,
          resolveTeamDisplay(k, teams),
          ...k.appCallerCodes,
        ]
          .join(' ')
          .toLowerCase();
        if (!hay.includes(needle)) return false;
      }
      return true;
    });

    return [...list].sort((a, b) => {
      if (sortBy === 'name') return a.name.localeCompare(b.name, 'zh-CN');
      if (sortBy === 'created') return parseEpoch(b.createdAt) - parseEpoch(a.createdAt);
      if (sortBy === 'expires') {
        const ea = a.expiresAt ? parseEpoch(a.expiresAt) : Number.MAX_SAFE_INTEGER;
        const eb = b.expiresAt ? parseEpoch(b.expiresAt) : Number.MAX_SAFE_INTEGER;
        return ea - eb;
      }
      const ua = parseEpoch(a.lastUsedAt);
      const ub = parseEpoch(b.lastUsedAt);
      if (ua !== ub) return ub - ua;
      return parseEpoch(b.createdAt) - parseEpoch(a.createdAt);
    });
  }, [
    items,
    search,
    statusFilter,
    matchesContext,
    keyValidity,
    isAttentionItem,
    envFilter,
    teamFilter,
    sourceFilter,
    teams,
    sortBy,
  ]);

  const shownKeys = useMemo(() => filteredKeys.slice(0, visibleLimit), [filteredKeys, visibleLimit]);

  const exportKeys = (format: 'csv' | 'json', subset?: ServiceKeyItem[]) => {
    const target = subset ?? filteredKeys;
    const safeRows = target.map((k) => ({
      id: k.id,
      name: k.name,
      keyPrefix: k.keyPrefix,
      clientCode: k.clientCode,
      environment: k.environment,
      sourceSystem: k.sourceSystem,
      purpose: k.purpose,
      teamName: resolveTeamDisplay(k, teams),
      appCallerCodes: k.appCallerCodes,
      ingressProtocols: k.ingressProtocols,
      scopes: k.scopes,
      allowedCidrs: k.allowedCidrs,
      rateLimitPerMinute: k.rateLimitPerMinute ?? null,
      status: keyValidity(k).label,
      rotationState: k.rotationState,
      attentionState: resolveAttention(k, validityNow).state,
      lastUsedAt: k.lastUsedAt ?? null,
      expiresAt: k.expiresAt ?? null,
      createdByUsername: k.createdByUsername ?? null,
      createdAt: k.createdAt ?? null,
    }));
    const dateTag = new Date().toISOString().slice(0, 10);
    let content = '';
    let mime = 'application/json;charset=utf-8';
    let ext = 'json';
    if (format === 'json') {
      content = JSON.stringify(safeRows, null, 2);
    } else {
      mime = 'text/csv;charset=utf-8';
      ext = 'csv';
      content = buildServiceKeysCsv(safeRows as Array<Record<string, unknown>>);
    }
    const blob = new Blob([content], { type: mime });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `llmgw-service-keys-${dateTag}.${ext}`;
    a.click();
    URL.revokeObjectURL(url);
  };

  const revokeDisabled = (item: ServiceKeyItem) =>
    !canWriteKey ||
    Boolean(busyId) ||
    Boolean(lifecycleUnknown) ||
    Boolean(lifecycleReceipt) ||
    creating ||
    checkingCreation ||
    (Boolean(creationUnknown) && !candidateFor(item)) ||
    item.rotationState === 'awaiting-client-cutover' ||
    (item.rotationState === 'client-switched' && Boolean(item.rotatesKeyId) && !item.rotatedByKeyId);

  const lifecycleActionDisabled =
    !canWriteKey ||
    creating ||
    Boolean(creationUnknown) ||
    Boolean(busyId) ||
    Boolean(lifecycleUnknown) ||
    Boolean(lifecycleReceipt);

  const renderStatusCell = (k: ServiceKeyItem) => {
    const validity = keyValidity(k);
    if (!k.enabled) return <span className="a3-t3">已撤销</span>;
    if (validity.value === 'expired') {
      return (
        <span className="a3-st">
          <Dot tone="err" />
          <span className="a3-err">已过期</span>
        </span>
      );
    }
    if (validity.value === 'unknown') {
      return (
        <span className="a3-st">
          <Dot tone="warn" />
          <span className="a3-warn">有效期未知</span>
        </span>
      );
    }
    if (k.rotationState === 'client-switched' && k.rotatedByKeyId) {
      return (
        <span className="a3-st">
          <Dot tone="warn" />
          <span className="a3-warn">待撤销</span>
        </span>
      );
    }
    if (
      k.rotationState === 'new-key-created' ||
      k.rotationState === 'awaiting-client-cutover' ||
      k.rotationState === 'client-switched'
    ) {
      return (
        <span className="a3-st">
          <Dot tone="acc" />
          <span>轮换中</span>
        </span>
      );
    }
    const attn = resolveAttention(k, validityNow);
    if (attn.state === 'legacy') {
      return (
        <span className="a3-st">
          <Dot tone="warn" />
          <span className="a3-warn">待撤销</span>
        </span>
      );
    }
    if (attn.state === 'soon') {
      return (
        <span className="a3-st">
          <Dot tone="warn" />
          <span className="a3-warn">即将过期</span>
        </span>
      );
    }
    if (attn.state === 'idle') {
      return (
        <span className="a3-st a3-t3">
          <Dot tone="off" />
          <span>90 天未用</span>
        </span>
      );
    }
    return <span className="a3-t2">有效</span>;
  };

  const renderCreationAlerts = () => (
    <>
      {creationUnknown ? (
        <div className="a3-notice is-err" role="alert" style={isCreateOpen ? { margin: '12px 0 0' } : undefined}>
          <AlertTriangle className="a3-ic" />
          <span className="a3-grow">
            {creationUnknown.stage === 'caller'
              ? '调用身份登记结果未确认，密钥尚未签发。'
              : '密钥签发结果未确认，可能已生效；本次表单已保留，不会重复签发。'}
          </span>
          <button
            type="button"
            className="a3-btn is-sm"
            disabled={checkingCreation || Boolean(busyId) || Boolean(lifecycleUnknown) || Boolean(lifecycleReceipt)}
            onClick={() => void reconcileCreation()}
          >
            核对本次步骤
          </button>
          {creationUnknown.stage === 'caller' ? (
            <Link
              className="a3-link is-accent"
              to={callerWorkspaceReturnHref(creationUnknown.caller, creationUnknown.requestType, '')}
            >
              查看调用方治理
            </Link>
          ) : (
            <Link
              className="a3-link is-accent"
              to={`/service-keys?${new URLSearchParams({
                client: creationUnknown.request.clientCode,
                appCaller: creationUnknown.request.appCallerCodes[0] || '',
              })}`}
            >
              查看可能相关的密钥
            </Link>
          )}
          {creationUnknown.stage === 'key' ? (
            <button
              type="button"
              className="a3-btn is-sm"
              disabled={checkingCreation || Boolean(busyId) || Boolean(lifecycleUnknown) || Boolean(lifecycleReceipt)}
              onClick={() => void endCreationCheck()}
            >
              结束核对并重新准备
            </button>
          ) : null}
        </div>
      ) : null}
      {creationCheck ? (
        <div className="a3-notice is-neutral" role="status" style={isCreateOpen ? { margin: '12px 0 0' } : undefined}>
          <span className="a3-grow">{creationCheck}</span>
        </div>
      ) : null}
      {error ? (
        <div className="a3-notice is-err" role="alert" style={isCreateOpen ? { margin: '12px 0 0' } : undefined}>
          <AlertTriangle className="a3-ic" />
          <span className="a3-grow">{error}</span>
        </div>
      ) : null}
    </>
  );

  const legacyAllowedSet = useMemo(
    () => new Set(splitValues(legacyAllowedCallers).map((c) => c.toLowerCase())),
    [legacyAllowedCallers],
  );

  useEffect(() => {
    const sentinel = keysSentinelRef.current;
    if (!sentinel || shownKeys.length >= filteredKeys.length || typeof IntersectionObserver === 'undefined') return;
    const observer = new IntersectionObserver(
      (entries) => {
        if (entries.some((entry) => entry.isIntersecting)) {
          setVisibleLimit((n) => n + 50);
        }
      },
      { root: pageRootRef.current, rootMargin: '220px 0px' },
    );
    observer.observe(sentinel);
    return () => observer.disconnect();
  }, [shownKeys.length, filteredKeys.length]);

  return (
    <div className="a3-page" data-a3="keys-page" data-ready={items !== null ? 'true' : 'false'} ref={pageRootRef}>
      <PageHead
        title="接入密钥"
        meta={
          items ? (
            <>
              <span>
                <b>{items.length}</b> 把密钥
              </span>
              <span>
                <b>{activeKeys.length}</b> 把有效
              </span>
              <span>
                <b>{externalIdentities.length}</b> 个外部身份
              </span>
              {reading ? <InlineRefreshBadge label="正在后台刷新密钥清单" /> : null}
            </>
          ) : undefined
        }
        actions={
          <>
            <HelpPopover label="密钥工作原理" align="end">
              <p style={{ margin: '0 0 8px' }}>
                MAP 等平台内部服务使用部署级内部身份，不属于当前租户的外部密钥，既不出现在本列表，也不能交给外部系统。
                轮换期间新旧密钥并行有效，只有确认客户端全部切换后才允许撤销旧密钥，避免调用中断。
              </p>
              <TutorialLink chapter="team-02-env-keys-and-rotation">查看教程：分环境授权与密钥零中断轮换</TutorialLink>
            </HelpPopover>
            <Link className="a3-btn is-ghost" to="/organization">
              <Users className="a3-ic-sm" />
              组织与团队
            </Link>
            <Link className="a3-btn is-ghost" to="/quickstart">
              <MessageSquare className="a3-ic-sm" />
              在对话中试用
            </Link>
            <button
              type="button"
              className="a3-iconbtn"
              aria-label="刷新"
              title="刷新"
              disabled={reading}
              onClick={() => void load()}
            >
              <RefreshCw className="a3-ic-sm" />
              <span style={srOnlyStyle}>刷新</span>
            </button>
            <button
              type="button"
              className="a3-btn is-primary"
              disabled={!canWriteKey}
              onClick={() => openCreateDrawer('use')}
            >
              <Plus className="a3-ic-sm" />
              新建密钥
            </button>
          </>
        }
      />

      {/* 生命周期与读取反馈提示 */}
      {lifecycleReceipt ? (
        <div className="a3-notice is-neutral" role="status">
          <span className="a3-grow">
            已确认{lifecycleReceipt.kind === 'revoke' ? '撤销' : '客户端切换'}「{lifecycleReceipt.name}」，
            {reading ? '正在刷新清单' : '当前清单待刷新，请重读'}；不会重发。
            {listError ? ` ${listError}` : ''}
          </span>
          <button type="button" className="a3-btn is-sm" disabled={reading} onClick={() => void load()}>
            重读密钥清单
          </button>
        </div>
      ) : null}

      {lifecycleResolved ? (
        <div className="a3-notice is-neutral" role="status">
          <div className="a3-grow">
            <strong data-lifecycle-resolved>
              已核对：「{lifecycleResolved.target.name}」
              {lifecycleResolved.target.enabled ? '已进入可撤销旧钥阶段' : rotationLabel(lifecycleResolved.target.rotationState)}
            </strong>
            <div className="a3-t3 a3-small">
              读取于 {formatTime(lifecycleResolved.readAt)} · 原操作回执与审计状态未确认。
            </div>
            {lifecycleResolved.related.map((key) => (
              <div key={key.id} className="a3-t2 a3-small">
                {key.id === lifecycleResolved.intent.successorId ? '后继密钥' : '前钥'}：{key.name} ·{' '}
                {keyValidity(key).label}
                {rotationLabel(key.rotationState) !== keyValidity(key).label
                  ? ` · ${rotationLabel(key.rotationState)}`
                  : ''}
              </div>
            ))}
          </div>
          <button
            type="button"
            className="a3-btn is-sm"
            onClick={() => {
              openDetailDrawer(lifecycleResolved.target.id, 'rot');
              setDetailFocusTick((v) => v + 1);
            }}
          >
            查看该密钥
          </button>
        </div>
      ) : null}

      {lifecycleUnknown ? (
        <div className="a3-notice is-err" role="alert">
          <div className="a3-grow">
            <strong data-lifecycle-summary>
              「{lifecycleUnknown.name}」的{lifecycleUnknown.kind === 'revoke' ? '撤销' : '客户端切换确认'}
              结果未确认，可能已生效；未重提。
            </strong>
            {lifecycleReadAt ? <div className="a3-t3 a3-small">读取于 {formatTime(lifecycleReadAt)}</div> : null}
            {!lifecycleRead ? <div className="a3-mono">{lifecycleUnknown.id}</div> : null}
            {lifecycleRead ? (
              <dl className="a3-kv" style={{ marginTop: 8 }}>
                {[lifecycleUnknown.id, lifecycleUnknown.predecessorId, lifecycleUnknown.successorId]
                  .filter((id): id is string => Boolean(id))
                  .map((id) => {
                    const key = lifecycleRead.find((item) => item.id === id);
                    const label =
                      id === lifecycleUnknown.id
                        ? '目标密钥'
                        : id === lifecycleUnknown.predecessorId
                          ? '前钥'
                          : '后继密钥';
                    return (
                      <div key={id} style={{ display: 'contents' }}>
                        <dt>{label}</dt>
                        <dd>
                          {key ? (
                            <span>
                              {key.name} · {keyValidity(key).label}
                              {rotationLabel(key.rotationState) !== keyValidity(key).label
                                ? ` · ${rotationLabel(key.rotationState)}`
                                : ''}
                            </span>
                          ) : (
                            <span>当前可见范围未找到，未改用同名密钥</span>
                          )}
                          <div className="a3-mono a3-t3">{id}</div>
                        </dd>
                      </div>
                    );
                  })}
              </dl>
            ) : null}
            {lifecycleCheck ? <div className="a3-small" style={{ marginTop: 4 }}>{lifecycleCheck}</div> : null}
          </div>
          <button
            type="button"
            className="a3-btn is-sm"
            disabled={checkingLifecycle}
            onClick={() => void reconcileLifecycle()}
          >
            读取相关密钥状态
          </button>
        </div>
      ) : null}

      {!isCreateOpen ? renderCreationAlerts() : null}

      {listError && !lifecycleReceipt ? (
        <div className="a3-notice is-err" role="alert">
          <AlertTriangle className="a3-ic" />
          <span className="a3-grow">{listError}</span>
          <button type="button" className="a3-btn is-sm" disabled={reading} onClick={() => void load()}>
            重新读取
          </button>
        </div>
      ) : null}

      {legacyReadError ? (
        <div className="a3-notice is-err" role="alert">
          <AlertTriangle className="a3-ic" />
          <span className="a3-grow">{legacyReadError}</span>
          <button type="button" className="a3-btn is-sm" disabled={reading} onClick={() => void load()}>
            重读旧共享密钥状态
          </button>
        </div>
      ) : null}

      {/* 一次性明文密钥回执面板（A-07 / A-41：仅生成成功后显示一次，关闭后清除明文只剩前缀） */}
      {created ? (
        <div className="a3-notice is-neutral" role="region" aria-label="一次性密钥回执" style={{ flexWrap: 'wrap' }}>
          <KeyRound className="a3-ic" />
          <div className="a3-grow" style={{ minWidth: 240 }}>
            <div>
              <b>密钥已创建，仅本次显示</b>
              <span className="a3-gap" />
              <span className="a3-t2">关闭后任何界面只保留前缀 {created.keyPrefix}</span>
            </div>
            <div className="a3-keybox" style={{ marginTop: 8, background: 'var(--bg-surface)' }}>
              <code className="a3-grow">{created.key}</code>
            </div>
          </div>
          <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
            <button type="button" className="a3-btn" onClick={() => void copyCreatedKey()}>
              {copied ? <Check className="a3-ic-sm" /> : <Copy className="a3-ic-sm" />}
              {copied ? '已复制' : '复制'}
            </button>
            <Link className="a3-link is-accent" to="/learn#existing-key">
              查看已有密钥接入说明
            </Link>
            <button type="button" className="a3-btn" onClick={() => setCreated(null)}>
              我已保存
            </button>
          </div>
        </div>
      ) : null}

      {/* MAP 生产密钥覆盖条（内部租户展示） */}
      {items && isInternalTenant ? (
        <div className="a3-cover lg-key-coverage" aria-label="MAP 生产密钥覆盖">
          <span>MAP 生产密钥</span>
          {mapCoverage.map((c) => (
            <span key={c.purpose} className="a3-st">
              <Dot tone={c.ready ? 'ok' : 'warn'} />
              <span className={c.ready ? '' : 'a3-warn'}>
                {PURPOSE_LABELS[c.purpose]}
                {c.ready ? '' : ' 缺失'}
              </span>
            </span>
          ))}
          {mapCoverage.some((c) => !c.ready) && canWriteKey ? (
            <button
              type="button"
              className="a3-inline-act"
              style={{ marginLeft: 0 }}
              onClick={() => openCreateForMissingMapPurpose(mapCoverage.find((c) => !c.ready)!.purpose)}
            >
              补齐
            </button>
          ) : null}
        </div>
      ) : null}

      {/* 旧共享密钥收敛为顶部单行轻提示摘要条（<= 44px），点击「查看与收口」滑出双 Tab 宽抽屉，释放首屏展示接入密钥列表 */}
      {legacy ? (
        <div
          className={`lg-legacy-bar${legacy.status === 'revoked' ? ' is-revoked' : ''}`}
          role="region"
          aria-label="旧共享密钥收口摘要"
          data-a3="legacy-summary-bar"
        >
          <div className="lg-legacy-bar-main">
            <Dot tone={legacy.status === 'revoked' ? 'off' : legacy.status === 'ready' ? 'warn' : 'acc'} />
            <span className="lg-legacy-bar-title">
              旧共享密钥
              {legacyBusy || legacyUnknown || legacyReceipt ? '（上次读取）' : ''}
              {legacy.status === 'revoked' ? '已撤销' : legacy.status === 'ready' ? '待撤销' : '替换中'}
            </span>
            <span className="lg-legacy-bar-stats">
              替代密钥已观测 <b>{legacy.successorObservedCount}/{legacy.requiredSuccessorObservations}</b>
              {' · '}
              <b>{legacy.usage.length}</b> 条调用方记录
              {legacy.status !== 'revoked' && legacy.deadlineAt ? ` · 截止 ${formatTime(legacy.deadlineAt)}` : ''}
            </span>
          </div>
          <button
            type="button"
            className="a3-btn is-sm lg-legacy-bar-btn"
            data-a3="open-legacy-drawer"
            onClick={() => {
              setLegacyDrawerTab('policy');
              setLegacyDrawerOpen(true);
            }}
          >
            查看与收口
          </button>
        </div>
      ) : null}

      {/* 主列表区 */}
      {!items ? (
        reading ? <LoadState error={null} variant="table" columns={6} /> : null
      ) : items.length === 0 ? (
        <div className="a3-notice is-neutral" style={{ marginTop: 20 }}>
          <KeyRound className="a3-ic" />
          <span className="a3-grow">
            <b>当前租户还没有外部接入密钥</b>
            <span className="a3-gap" />
            <span className="a3-t2">明文只在签发后显示一次。</span>
          </span>
          {canWriteKey ? (
            <button type="button" className="a3-btn" onClick={() => openCreateDrawer('use')}>
              <Plus className="a3-ic-sm" />
              创建第一把密钥
            </button>
          ) : null}
        </div>
      ) : (
        <>
          <div className="a3-toolbar">
            <SearchBox
              value={search}
              onChange={handleSearchChange}
              placeholder="搜索名称、前缀、客户端或调用用途"
              label="搜索密钥名称、客户端或调用用途"
              testid="key-search"
            />
            <Seg<StatusSegKey>
              label="状态"
              testid="key-status-seg"
              value={statusFilter}
              onChange={(v) => setStatusFilter(v)}
              items={[
                ...(hasContext ? [{ key: 'context' as const, label: '同用途（含历史）', n: counts.context }] : []),
                { key: 'active', label: '有效', n: counts.active },
                { key: 'attn', label: '需处理', n: counts.attn },
                { key: 'expired', label: '已过期', n: counts.expired },
                { key: 'all', label: '全部（含历史）', n: counts.all },
              ]}
            />
            <select
              aria-label="清单状态筛选"
              hidden
              value={statusFilter === 'all' ? '' : statusFilter}
              onChange={(e) => setStatusFilter((e.target.value || 'all') as StatusSegKey)}
            >
              {hasContext ? <option value="context">同用途（含历史）</option> : null}
              <option value="active">有效</option>
              <option value="attn">需处理</option>
              <option value="expired">已过期</option>
              <option value="">全部密钥（含历史）</option>
            </select>

            <button
              type="button"
              className="a3-drop"
              onClick={(e) => setDropMenu({ kind: 'env', el: e.currentTarget })}
            >
              环境 <b>{envFilter === 'all' ? '全部' : ENV_LABELS[envFilter] || envFilter}</b>
              <ChevronDown className="a3-ic-sm" />
            </button>
            <button
              type="button"
              className="a3-drop"
              onClick={(e) => setDropMenu({ kind: 'team', el: e.currentTarget })}
            >
              团队{' '}
              <b>
                {teamFilter === 'all'
                  ? '全部'
                  : teamFilter === '__none__'
                    ? '未分配'
                    : teamOptions.find((t) => t.id === teamFilter)?.label || '已选团队'}
              </b>
              <ChevronDown className="a3-ic-sm" />
            </button>
            <button
              type="button"
              className="a3-drop"
              onClick={(e) => setDropMenu({ kind: 'source', el: e.currentTarget })}
            >
              来源 <b>{sourceFilter === 'all' ? '全部' : sourceLabel(sourceFilter)}</b>
              <ChevronDown className="a3-ic-sm" />
            </button>

            {hasContext ? (
              <button
                type="button"
                className="a3-link is-sub a3-small"
                onClick={() => q.set({ client: null, appCaller: null })}
              >
                清除上下文
              </button>
            ) : null}

            <span className="a3-end">
              <span className="a3-t3 a3-small a3-num" data-testid="keys-loaded-count">
                {shownKeys.length < filteredKeys.length
                  ? `已载 ${shownKeys.length} / ${filteredKeys.length}（共 ${items.length} 把）`
                  : filteredKeys.length < items.length
                    ? `筛选 ${filteredKeys.length} / 共 ${items.length} 把`
                    : `共 ${items.length} 把`}
              </span>
              <button
                type="button"
                className="a3-drop"
                onClick={(e) => setDropMenu({ kind: 'sort', el: e.currentTarget })}
              >
                {SORT_LABELS[sortBy]}
                <ChevronDown className="a3-ic-sm" />
              </button>
              <button
                type="button"
                className="a3-iconbtn is-sm"
                aria-label="导出"
                title="导出元数据清单"
                onClick={(e) => setDropMenu({ kind: 'export', el: e.currentTarget })}
              >
                <Download className="a3-ic-sm" />
              </button>
            </span>
          </div>

          <div className="a3-table-wrap lg-collection-list lg-desktop-only-table" style={{ overflowX: 'auto', overflowY: 'visible' }}>
            {shownKeys.length === 0 ? (
              <div className="a3-notice is-neutral" style={{ margin: '8px 32px 16px' }}>
                <span className="a3-grow">当前筛选条件下没有匹配的接入密钥。</span>
                <button
                  type="button"
                  className="a3-link"
                  onClick={() => {
                    handleSearchChange('');
                    setStatusFilter('all');
                    setEnvFilter('all');
                    setTeamFilter('all');
                    setSourceFilter('all');
                  }}
                >
                  显示全部密钥
                </button>
              </div>
            ) : (
              <table className="a3-table a3-keys-table">
                <colgroup>
                  <col style={{ width: 52 }} />
                  <col />
                  <col className="a3-col-key-client" style={{ width: '14%' }} />
                  <col className="a3-col-key-env" style={{ width: '10%' }} />
                  <col style={{ width: '17%' }} />
                  <col className="a3-col-key-team" style={{ width: 108 }} />
                  <col style={{ width: 112 }} />
                  <col style={{ width: 104 }} />
                  <col style={{ width: 96 }} />
                  <col style={{ width: 96 }} />
                </colgroup>
                <thead>
                  <tr>
                    <th className="a3-chk">
                      <input
                        type="checkbox"
                        className="a3-cb"
                        aria-label="全选"
                        checked={shownKeys.length > 0 && shownKeys.every((k) => picked.has(k.id))}
                        onChange={(e) =>
                          setPicked(e.target.checked ? new Set(shownKeys.map((k) => k.id)) : new Set())
                        }
                      />
                    </th>
                    <th>名称</th>
                    <th className="a3-col-key-client">客户端</th>
                    <th className="a3-col-key-env">环境</th>
                    <th>调用用途</th>
                    <th className="a3-col-key-team">团队</th>
                    <th className="a3-keep">最近使用</th>
                    <th className="a3-keep">过期</th>
                    <th className="a3-keep">状态</th>
                    <th />
                  </tr>
                </thead>
                <tbody>
                  {shownKeys.map((k) => {
                    const isCandidate = Boolean(candidateFor(k));
                    const attn = resolveAttention(k, validityNow);
                    const validity = keyValidity(k);
                    const teamDisplay = resolveTeamDisplay(k, teams);
                    const isOpen = selectedKey?.id === k.id;
                    const alwaysShowAct =
                      isCandidate ||
                      (k.enabled && k.rotationState === 'awaiting-client-cutover') ||
                      (k.enabled && k.rotationState === 'client-switched' && Boolean(k.rotatedByKeyId));
                    return (
                      <tr
                        key={k.id}
                        className={`a3-row${picked.has(k.id) ? ' is-picked' : ''}${isOpen ? ' is-open' : ''}`}
                        data-a3="key-row"
                        data-id={k.id}
                        tabIndex={0}
                        aria-label={k.name}
                        aria-expanded={isOpen}
                        onClick={() => openDetailDrawer(k.id)}
                        onKeyDown={(e) => {
                          if (e.target === e.currentTarget && (e.key === 'Enter' || e.key === ' ')) {
                            e.preventDefault();
                            openDetailDrawer(k.id);
                          }
                        }}
                      >
                        <td className="a3-chk" onClick={(e) => e.stopPropagation()}>
                          <input
                            type="checkbox"
                            className="a3-cb"
                            aria-label={`选择 ${k.name}`}
                            checked={picked.has(k.id)}
                            onChange={() =>
                              setPicked((prev) => {
                                const next = new Set(prev);
                                if (next.has(k.id)) next.delete(k.id);
                                else next.add(k.id);
                                return next;
                              })
                            }
                          />
                        </td>
                        <td>
                          <div className="a3-vcell">
                            <div className="a3-cell2">
                              <span className="a3-main" style={{ flexShrink: 1 }} title={k.name}>
                                {k.name}
                              </span>
                              <span className="a3-sub a3-mono">{k.keyPrefix}</span>
                            </div>
                            <span className="a3-key-compact-meta">
                              {k.clientCode && k.clientCode !== '历史未标注' ? k.clientCode : '—'}
                              {k.environment && k.environment !== 'unknown' ? ` · ${ENV_LABELS[k.environment] || k.environment}` : ''}
                              <span className="a3-key-compact-team">{teamDisplay ? ` · ${teamDisplay}` : ''}</span>
                            </span>
                          </div>
                        </td>
                        <td className="a3-col-key-client">
                          {k.clientCode && k.clientCode !== '历史未标注' ? (
                            <span className="a3-mono-main" title={k.clientCode}>{k.clientCode}</span>
                          ) : (
                            <span className="a3-t2">多个调用方共用</span>
                          )}
                        </td>
                        <td className="a3-col-key-env">
                          {k.environment && k.environment !== 'unknown' ? (
                            <>
                              <span className="a3-t2">{ENV_LABELS[k.environment] || k.environment}</span>
                              <span className="a3-t3 a3-small"> · {sourceLabel(k.sourceSystem)}</span>
                            </>
                          ) : (
                            <span className="a3-t3">—</span>
                          )}
                        </td>
                        <td title={k.appCallerCodes.length > 0 ? k.appCallerCodes.join(', ') : undefined}>
                          {k.appCallerCodes.length === 0 ? (
                            <span className="a3-t3">未限定</span>
                          ) : k.appCallerCodes.length === 1 ? (
                            <span className="a3-mono-main">{k.appCallerCodes[0]}</span>
                          ) : (
                            <span className="a3-t2 a3-num">{k.appCallerCodes.length} 个用途</span>
                          )}
                        </td>
                        <td className="a3-t2 a3-col-key-team" title={teamDisplay}>{teamDisplay}</td>
                        <td className="a3-t2 a3-num a3-keep" title={formatTime(k.lastUsedAt)}>
                          {k.lastUsedAt ? fmtWhen(k.lastUsedAt) : '从未使用'}
                        </td>
                        <td className="a3-keep" title={formatTime(k.expiresAt)}>
                          {validity.value === 'expired' ? (
                            <span className="a3-err a3-num">{fmtExpiryShort(k.expiresAt, validityNow)}</span>
                          ) : attn.state === 'soon' || attn.state === 'legacy' ? (
                            <span className="a3-warn a3-num">{fmtExpiryShort(k.expiresAt, validityNow)}</span>
                          ) : (
                            <span className="a3-t2 a3-num">{fmtExpiryShort(k.expiresAt, validityNow)}</span>
                          )}
                        </td>
                        <td className="a3-keep">
                          <span className="lg-collection-key-status">{renderStatusCell(k)}</span>
                        </td>
                        <td className="a3-acts" onClick={(e) => e.stopPropagation()}>
                          <span className={alwaysShowAct ? 'is-always' : undefined}>
                            {isCandidate ? (
                              <button
                                type="button"
                                className="a3-btn is-ghost is-danger is-sm"
                                data-creation-candidate-revoke={k.id}
                                disabled={revokeDisabled(k)}
                                onClick={() => void revoke(k)}
                              >
                                撤销
                              </button>
                            ) : k.enabled && k.rotationState === 'awaiting-client-cutover' ? (
                              <button
                                type="button"
                                className="a3-btn is-ghost is-sm"
                                disabled={lifecycleActionDisabled}
                                onClick={() => void confirmClientCutover(k)}
                              >
                                确认已切换
                              </button>
                            ) : k.enabled && k.rotationState === 'client-switched' && k.rotatedByKeyId ? (
                              <button
                                type="button"
                                className="a3-btn is-ghost is-danger is-sm"
                                disabled={revokeDisabled(k)}
                                onClick={() => void revoke(k)}
                              >
                                撤销旧钥并完成
                              </button>
                            ) : (
                              <button
                                type="button"
                                className="a3-btn is-ghost is-sm"
                                onClick={() => openDetailDrawer(k.id)}
                              >
                                详情
                              </button>
                            )}
                            <button
                              type="button"
                              className="a3-iconbtn is-sm"
                              aria-label="更多操作"
                              onClick={(e) => setRowMenu({ el: e.currentTarget, k })}
                            >
                              <MoreHorizontal className="a3-ic-sm" />
                            </button>
                          </span>
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            )}
          </div>

          <div className="lg-mobile-only-list" data-a3="keys-mobile-list">
            {shownKeys.length === 0 ? (
              <div className="a3-notice is-neutral" style={{ margin: 0 }}>
                <span className="a3-grow">当前筛选条件下没有匹配的接入密钥。</span>
                <button
                  type="button"
                  className="a3-link"
                  onClick={() => {
                    handleSearchChange('');
                    setStatusFilter('all');
                    setEnvFilter('all');
                    setTeamFilter('all');
                    setSourceFilter('all');
                  }}
                >
                  显示全部
                </button>
              </div>
            ) : (
              shownKeys.map((k) => {
                const teamDisplay = resolveTeamDisplay(k, teams);
                const isOpen = selectedKey?.id === k.id;
                return (
                  <article
                    key={k.id}
                    className={`lg-mcard${isOpen ? ' is-open' : ''}`}
                    data-a3="key-mobile-card"
                    data-id={k.id}
                    tabIndex={0}
                    aria-label={k.name}
                    aria-expanded={isOpen}
                    onClick={(e) => {
                      e.currentTarget.focus({ preventScroll: true });
                      openDetailDrawer(k.id);
                    }}
                    onKeyDown={(e) => {
                      if (e.target === e.currentTarget && (e.key === 'Enter' || e.key === ' ')) {
                        e.preventDefault();
                        openDetailDrawer(k.id);
                      }
                    }}
                  >
                    <div className="lg-mcard-head">
                      <input
                        type="checkbox"
                        className="a3-cb"
                        aria-label={`选择 ${k.name}`}
                        checked={picked.has(k.id)}
                        onClick={(e) => e.stopPropagation()}
                        onChange={() =>
                          setPicked((prev) => {
                            const next = new Set(prev);
                            if (next.has(k.id)) next.delete(k.id);
                            else next.add(k.id);
                            return next;
                          })
                        }
                      />
                      <div className="lg-mcard-title-col">
                        <span className="lg-mcard-title">{k.name}</span>
                        <span className="lg-mcard-sub a3-mono">
                          {k.keyPrefix}
                          {k.environment && k.environment !== 'unknown' ? ` · ${ENV_LABELS[k.environment] || k.environment}` : ''}
                          {teamDisplay ? ` · ${teamDisplay}` : ''}
                        </span>
                      </div>
                      <span className="lg-collection-key-status">{renderStatusCell(k)}</span>
                      <button
                        type="button"
                        className="a3-iconbtn is-sm"
                        aria-label="更多操作"
                        data-a3="mobile-key-more"
                        onClick={(e) => {
                          e.stopPropagation();
                          setRowMenu({ el: e.currentTarget, k });
                        }}
                      >
                        <MoreHorizontal className="a3-ic-sm" />
                      </button>
                    </div>
                    <div className="lg-mcard-meta">
                      <span>
                        {k.appCallerCodes.length === 0
                          ? '用途未限定'
                          : k.appCallerCodes.length === 1
                            ? k.appCallerCodes[0]
                            : `${k.appCallerCodes.length} 个调用用途`}
                      </span>
                      <span className="a3-t3 a3-num">
                        {k.lastUsedAt ? `最近使用 ${fmtWhen(k.lastUsedAt)}` : '从未使用'}
                      </span>
                    </div>
                  </article>
                );
              })
            )}
          </div>

          {shownKeys.length < filteredKeys.length ? (
            <div className="lg-caller-scroll-footer" ref={keysSentinelRef}>
              <span>
                已加载 {shownKeys.length} / {filteredKeys.length} 把 · 下滑自动加载{' '}
                <button
                  type="button"
                  className="a3-inline-act"
                  onClick={() => setVisibleLimit((n) => n + 50)}
                >
                  立即加载
                </button>
              </span>
            </div>
          ) : null}
        </>
      )}

      {/* 工具栏下拉菜单 */}
      {dropMenu ? (
        <ServiceKeyFilterMenu
          dropMenu={dropMenu}
          teamOptions={teamOptions}
          sourceOptions={sourceOptions}
          onClose={() => setDropMenu(null)}
          onSelectEnv={setEnvFilter}
          onSelectTeam={setTeamFilter}
          onSelectSource={setSourceFilter}
          onSelectSort={setSortBy}
          onExport={(format) => exportKeys(format)}
        />
      ) : null}

      {/* 行更多操作菜单 */}
      {rowMenu ? (
        <ServiceKeyRowMenu
          anchor={rowMenu.el}
          item={rowMenu.k}
          lifecycleActionDisabled={lifecycleActionDisabled}
          revokeDisabled={revokeDisabled(rowMenu.k)}
          onClose={() => setRowMenu(null)}
          onOpenDetail={() => openDetailDrawer(rowMenu.k.id)}
          onRotate={() => startRotation(rowMenu.k)}
          onConfirmCutover={() => void confirmClientCutover(rowMenu.k)}
          onViewLogs={() => {
            const client = rowMenu.k.clientCode;
            navigate(client && client !== '历史未标注' ? `/logs?clientCode=${encodeURIComponent(client)}` : '/logs');
          }}
          onViewCallers={() => navigate('/app-callers')}
          onRevoke={() => void revoke(rowMenu.k)}
        />
      ) : null}

      {/* 底部批量操作条 */}
      {picked.size > 0 ? (
        <div className="a3-bulk" role="toolbar" aria-label="批量操作">
          <span className="a3-cnt">
            已选 <b>{picked.size}</b> 把密钥
          </span>
          <button
            type="button"
            onClick={() => exportKeys('csv', (items ?? []).filter((k) => picked.has(k.id)))}
          >
            <Download className="a3-ic-sm" />
            导出 CSV
          </button>
          <button
            type="button"
            onClick={() => exportKeys('json', (items ?? []).filter((k) => picked.has(k.id)))}
          >
            <Download className="a3-ic-sm" />
            导出 JSON
          </button>
          {canWriteKey ? (
            <button type="button" disabled={lifecycleActionDisabled} onClick={() => void batchRevoke()}>
              <Trash2 className="a3-ic-sm" />
              批量撤销
            </button>
          ) : null}
          <span className="a3-vr" />
          <button type="button" aria-label="取消选择" onClick={() => setPicked(new Set())}>
            <X className="a3-ic-sm" />
          </button>
        </div>
      ) : null}

      {/* 密钥详情抽屉（?open=<keyId>&tab=scope|rot|net，3 个分页，五段轮换进度，A-40） */}
      {selectedKey ? (
        <KeyDetailDrawer
          k={selectedKey}
          allKeys={items ?? []}
          teams={teams}
          tab={detailTab}
          now={validityNow}
          scopeCopied={scopeCopied}
          callerQuery={callerQuery}
          onCallerQuery={setCallerQuery}
          onCopyCallers={() =>
            void navigator.clipboard
              .writeText(selectedKey.appCallerCodes.join('\n'))
              .then(() => setScopeCopied(true), () => setError('复制失败，请选中调用用途后手动复制'))
          }
          onTab={(t) => q.set({ tab: t === 'scope' ? null : t })}
          onSelectRelated={(id) => openDetailDrawer(id, 'rot')}
          onClose={closeDrawer}
          onRotate={() => startRotation(selectedKey)}
          onConfirmCutover={() => void confirmClientCutover(selectedKey)}
          onRevoke={() => void revoke(selectedKey)}
          revokeDisabled={revokeDisabled(selectedKey)}
          lifecycleActionDisabled={lifecycleActionDisabled}
        />
      ) : null}

      {/* 新建密钥抽屉（?open=create，按调用用途 / 轮换已有密钥 两入口，A-41 / A-05） */}
      {isCreateOpen ? (
        <ServiceKeyCreateDrawer
          createMode={createMode}
          onTab={switchCreateTab}
          onClose={closeDrawer}
          creating={creating}
          hasCreationUnknown={Boolean(creationUnknown)}
          canWriteKey={canWriteKey}
          canSubmit={canSubmit}
          rotationSubmitLocked={Boolean(rotatesKeyId && (busyId || lifecycleUnknown || lifecycleReceipt))}
          onSubmit={() => void submit()}
          alerts={renderCreationAlerts()}
          name={name}
          onUpdateName={updateName}
          onSetName={setName}
          appCallerMode={appCallerMode}
          onSetAppCallerMode={setAppCallerMode}
          appCallerFeature={appCallerFeature}
          onSetAppCallerFeature={setAppCallerFeature}
          appCallerRequestType={appCallerRequestType}
          onSetAppCallerRequestType={setAppCallerRequestType}
          needsIdentitySlug={needsIdentitySlug}
          identitySlug={identitySlug}
          onSetIdentitySlug={setIdentitySlug}
          appCallerCodes={appCallerCodes}
          onSetAppCallerCodes={setAppCallerCodes}
          knownAppCallers={knownAppCallers}
          environment={environment}
          onSetEnvironment={setEnvironment}
          teamId={teamId}
          onSetTeamId={setTeamId}
          teams={teams}
          expiresPreset={expiresPreset}
          onUpdateExpiresPreset={updateExpiresPreset}
          expiresAt={expiresAt}
          onSetExpiresAt={setExpiresAt}
          onSetExpiresPreset={setExpiresPreset}
          clientCode={clientCode}
          onSetClientCode={setClientCode}
          generatedAppCallerCode={generatedAppCallerCode}
          appCallerTeamName={appCallerTeamName}
          sourceIsMap={sourceIsMap}
          showAdvanced={showAdvanced}
          onToggleAdvanced={() => setShowAdvanced((v) => !v)}
          isInternalTenant={isInternalTenant}
          sourceSystem={sourceSystem}
          onUpdateSourceSystem={updateSourceSystem}
          purpose={purpose}
          onSetPurpose={setPurpose}
          rateLimitPerMinute={rateLimitPerMinute}
          onSetRateLimitPerMinute={setRateLimitPerMinute}
          ingressProtocols={ingressProtocols}
          onSetIngressProtocols={setIngressProtocols}
          scopes={scopes}
          onSetScopes={setScopes}
          allowedCidrs={allowedCidrs}
          onSetAllowedCidrs={setAllowedCidrs}
          rotatableKeys={rotatableKeys}
          rotatesKeyId={rotatesKeyId}
          onSelectRotationTarget={applyRotationTarget}
          effectiveAppCallerCodes={effectiveAppCallerCodes}
          purposeMatchesSource={purposeMatchesSource}
          usesWildcard={usesWildcard}
          canCreateWildcard={canCreateWildcard}
          confirmWildcardRisk={confirmWildcardRisk}
          onSetConfirmWildcardRisk={setConfirmWildcardRisk}
          scopePlaceholder="invoke, route:read"
          wildcardDeniedNotice="Developer 只能创建明确限定 appCaller、协议和 scope 的团队密钥。"
        />
      ) : null}

      {/* 旧共享密钥收口宽抽屉（双 Tab：收口策略与撤销 / 调用方观测清单；<860px 自动转为贴底 Sheet） */}
      {legacy && legacyDrawerOpen ? (() => {
        const legacyStepIndex = legacy.status === 'revoked' ? 2 : legacy.status === 'ready' ? 1 : 0;
        const legacyStateText = legacy.status === 'revoked' ? '已撤销' : legacy.status === 'ready' ? '待撤销' : '替换中';
        return (
          <Drawer
            wide
            title={`旧共享密钥${legacyStateText}`}
            badge={
              <Tag tone={legacy.status === 'revoked' ? undefined : legacy.status === 'ready' ? 'warn' : 'acc'}>
                {legacyBusy || legacyUnknown || legacyReceipt ? '上次读取' : `策略 v${legacy.policyRevision ?? '—'}`}
              </Tag>
            }
            idline={
              <span className="a3-num">
                替代密钥已观测 {legacy.successorObservedCount} / {legacy.requiredSuccessorObservations} · {legacy.usage.length} 条调用方观测记录
              </span>
            }
            tabs={[
              { key: 'policy', label: '收口策略与撤销' },
              { key: 'usage', label: `调用方观测清单（${legacy.usage.length}）` },
            ]}
            tab={legacyDrawerTab}
            onTab={(k) => setLegacyDrawerTab(k === 'usage' ? 'usage' : 'policy')}
            onClose={() => setLegacyDrawerOpen(false)}
            testid="legacy-drawer"
          >
            <div className="lg-legacy-drawer-body lg-collection-key-legacy">
              {legacyDrawerTab === 'policy' ? (
                <Sec title="收口进度与策略配置">
                  <div className="lg-legacy-steps" role="list" aria-label="旧共享密钥收口阶段">
                    <div role="listitem" className={`lg-legacy-step ${legacyStepIndex > 0 ? 'is-done' : 'is-cur'}`}>替换观察中</div>
                    <div role="listitem" className={`lg-legacy-step ${legacyStepIndex > 1 ? 'is-done' : legacyStepIndex === 1 ? 'is-cur' : ''}`}>待撤销</div>
                    <div role="listitem" className={`lg-legacy-step ${legacyStepIndex === 2 ? 'is-cur' : ''}`}>已撤销</div>
                  </div>

                  <dl className="a3-kv">
                    <dt>
                      允许的调用方
                      <HelpPopover label="legacy 收口">
                        外部来源使用 legacy key 永远拒绝；到达截止时间或状态为 revoked 后旧 key 返回 401。
                        每把后继 key 必须是 production MAP runtime 身份，并完整覆盖调用方、四协议和运行时 scope；
                        只有真实业务调用观测达标才能显式撤销。
                      </HelpPopover>
                    </dt>
                    <dd className="a3-t2">
                      {legacy.allowedAppCallerCodes.length ? legacy.allowedAppCallerCodes.join(', ') : '尚未盘点'}
                    </dd>
                    <dt>后继密钥</dt>
                    <dd className="a3-mono-main">
                      {legacy.successorServiceKeyIds.length
                        ? legacy.successorServiceKeyIds
                            .map((id) => items?.find((k) => k.id === id)?.keyPrefix || id)
                            .join(', ')
                        : '尚未指定'}
                    </dd>
                    <dt>最低观测次数</dt>
                    <dd className="a3-num">{legacy.requiredSuccessorObservations}</dd>
                    <dt>策略版本</dt>
                    <dd className="a3-t3 a3-num">
                      {legacyBusy || legacyUnknown || legacyReceipt ? '上次读取' : '最近读取'}策略 v
                      {legacy.policyRevision ?? '未提供'} · 草稿基于 v{legacyDraftRevision ?? '未读取'} · 读取于{' '}
                      {formatTime(legacyReadAt)}
                    </dd>
                  </dl>

                  {legacyReceipt ? (
                    <div className="a3-t2 a3-small" role="status" style={{ marginTop: 10 }}>
                      已确认保存策略 v{(legacyDraftRevision ?? 0) + 1}，当前策略待读取。
                    </div>
                  ) : null}
                  {legacyFeedback ? (
                    <div
                      className={`a3-small ${legacyUnknown || legacyConflict ? 'a3-err' : 'a3-t2'}`}
                      role={legacyUnknown || legacyConflict ? 'alert' : 'status'}
                      style={{ marginTop: 10 }}
                    >
                      {legacyFeedback}
                    </div>
                  ) : null}
                  {legacyUnknown || legacyReceipt || legacyConflict ? (
                    <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap', marginTop: 10 }}>
                      {legacyUnknown || legacyReceipt ? (
                        <button
                          type="button"
                          className="a3-btn is-sm"
                          disabled={legacyBusy || legacyChecking}
                          onClick={() => void readLegacyPolicy(false)}
                        >
                          {legacyChecking ? '正在核对…' : '核对当前策略'}
                        </button>
                      ) : null}
                      {legacyConflict || (legacyUnknown && legacy.policyRevision > legacyUnknown.expectedPolicyRevision) ? (
                        <button
                          type="button"
                          className="a3-btn is-sm"
                          disabled={legacyChecking}
                          onClick={() => void readLegacyPolicy(true)}
                        >
                          {legacyUnknown ? '丢弃原草稿并按最新策略编辑' : '丢弃草稿并读取最新策略'}
                        </button>
                      ) : null}
                    </div>
                  ) : null}

                  <fieldset disabled={legacyLocked} style={{ border: 0, margin: '16px 0 0', padding: 0, minWidth: 0 }}>
                    <div className="a3-form">
                      <label className="a3-field">
                        <span>截止时间</span>
                        <input
                          ref={legacyDeadlineInputRef}
                          type="datetime-local"
                          className="a3-input"
                          value={legacyDeadline}
                          onChange={(e) => {
                            legacyDirty.current = true;
                            setLegacyDeadline(e.target.value);
                          }}
                        />
                      </label>
                      <label className="a3-field">
                        <span>状态</span>
                        <select
                          className="a3-input"
                          value={legacyStatus}
                          onChange={(e) => {
                            legacyDirty.current = true;
                            setLegacyStatus(e.target.value as 'observing' | 'ready' | 'revoked');
                          }}
                        >
                          <option value="observing" disabled={legacy.status === 'revoked'}>
                            观测中
                          </option>
                          <option value="ready" disabled={legacy.status === 'revoked'}>
                            待撤销
                          </option>
                          <option value="revoked">已撤销</option>
                        </select>
                      </label>
                      <label className="a3-field is-full">
                        <span>允许的 appCaller 清单</span>
                        <input
                          className="a3-input"
                          value={legacyAllowedCallers}
                          onChange={(e) => {
                            legacyDirty.current = true;
                            setLegacyAllowedCallers(e.target.value);
                          }}
                          placeholder="逗号分隔；空表示先盘点"
                        />
                      </label>
                      <label className="a3-field is-full">
                        <span>后继 scoped key IDs</span>
                        <input
                          className="a3-input"
                          value={legacySuccessorIds}
                          onChange={(e) => {
                            legacyDirty.current = true;
                            setLegacySuccessorIds(e.target.value);
                          }}
                          placeholder="逗号分隔"
                        />
                      </label>
                      <label className="a3-field">
                        <span>最低观测次数</span>
                        <input
                          type="number"
                          className="a3-input"
                          value={legacyRequired}
                          onChange={(e) => {
                            legacyDirty.current = true;
                            setLegacyRequired(e.target.value);
                          }}
                          placeholder="1"
                        />
                      </label>
                      <div className="a3-field" style={{ alignSelf: 'end' }}>
                        <button
                          type="button"
                          className="a3-btn is-primary"
                          disabled={legacyLocked || !legacyDeadline || legacyDraftRevision === null}
                          onClick={() => void saveLegacyCutover()}
                        >
                          {legacyBusy ? '保存中' : '保存收口策略'}
                        </button>
                      </div>
                    </div>
                  </fieldset>
                </Sec>
              ) : (
                <Sec title={`最近出现的调用方（${legacy.usage.length}）`}>
                  {legacy.usage.length ? (
                    <>
                      <div className="lg-legacy-usage-desktop">
                        <table className="lg-legacy-usage-table">
                          <colgroup>
                            <col style={{ width: '36%' }} />
                            <col style={{ width: '24%' }} />
                            <col style={{ width: '16%' }} />
                            <col style={{ width: '12%' }} />
                            <col style={{ width: '12%' }} />
                          </colgroup>
                          <thead>
                            <tr>
                              <th>调用方</th>
                              <th>来源 · 协议</th>
                              <th>决定</th>
                              <th>最后出现</th>
                              <th style={{ textAlign: 'right' }}>操作</th>
                            </tr>
                          </thead>
                          <tbody>
                            {legacy.usage.map((item) => {
                              const code = item.appCallerCode || '';
                              const inAllowed = Boolean(code && legacyAllowedSet.has(code.toLowerCase()));
                              return (
                                <tr key={`${item.sourceSystem}-${item.appCallerCode}-${item.ingressProtocol}`}>
                                  <td className="a3-mono-main" title={code || '缺失'}>{code || '缺失'}</td>
                                  <td className="a3-t2" title={`${item.sourceSystem || '—'} · ${item.ingressProtocol || '—'}`}>
                                    {item.sourceSystem || '—'} · {item.ingressProtocol || '—'}
                                  </td>
                                  <td>
                                    {item.lastDecision === 'allowed' || inAllowed ? (
                                      <Tag tone="ok">允许 ({item.allowedCount})</Tag>
                                    ) : item.rejectedCount > 0 ? (
                                      <Tag tone="warn">拒绝 ({item.rejectedCount})</Tag>
                                    ) : (
                                      <Tag>待决定</Tag>
                                    )}
                                  </td>
                                  <td className="a3-t2 a3-num">{fmtWhen(item.lastSeenAt)}</td>
                                  <td style={{ textAlign: 'right' }}>
                                    {code ? (
                                      <button
                                        type="button"
                                        className="a3-link is-sub"
                                        disabled={legacyLocked}
                                        onClick={() => toggleLegacyCallerAllowance(code)}
                                      >
                                        {inAllowed ? '待决定' : '允许'}
                                      </button>
                                    ) : (
                                      <span className="a3-t3">—</span>
                                    )}
                                  </td>
                                </tr>
                              );
                            })}
                          </tbody>
                        </table>
                      </div>

                      <div className="lg-legacy-usage-mobile">
                        {legacy.usage.map((item) => {
                          const code = item.appCallerCode || '';
                          const inAllowed = Boolean(code && legacyAllowedSet.has(code.toLowerCase()));
                          return (
                            <article key={`${item.sourceSystem}-${item.appCallerCode}-${item.ingressProtocol}:m`} className="lg-legacy-usage-card">
                              <div className="lg-legacy-usage-card-top">
                                <span className="lg-legacy-usage-card-code">{code || '缺失'}</span>
                                {item.lastDecision === 'allowed' || inAllowed ? (
                                  <Tag tone="ok">允许 ({item.allowedCount})</Tag>
                                ) : item.rejectedCount > 0 ? (
                                  <Tag tone="warn">拒绝 ({item.rejectedCount})</Tag>
                                ) : (
                                  <Tag>待决定</Tag>
                                )}
                              </div>
                              <div className="lg-legacy-usage-card-meta">
                                <span>{item.sourceSystem || '—'} · {item.ingressProtocol || '—'} · {fmtWhen(item.lastSeenAt)}</span>
                                {code ? (
                                  <button
                                    type="button"
                                    className="a3-link is-accent"
                                    disabled={legacyLocked}
                                    onClick={() => toggleLegacyCallerAllowance(code)}
                                  >
                                    {inAllowed ? '设为待决定' : '允许'}
                                  </button>
                                ) : null}
                              </div>
                            </article>
                          );
                        })}
                      </div>
                    </>
                  ) : (
                    <div className="a3-t3 a3-small">暂无旧共享密钥调用观测记录</div>
                  )}
                </Sec>
              )}
            </div>
          </Drawer>
        );
      })() : null}
    </div>
  );
}

function normalizeClientCode(value: string) {
  const normalized = value
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/g, '-')
    .replace(/^[^a-z]+/, '')
    .slice(0, 80);
  return normalized.length >= 2 ? normalized : FALLBACK_APP_SEGMENT;
}

function toAppCallerSegment(value: string) {
  const normalized = value
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/-{2,}/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 40)
    .replace(/-+$/, '');
  return /^[a-z][a-z0-9-]*$/.test(normalized) ? normalized : '';
}

function buildAppCallerCode(
  clientCode: string,
  feature: string,
  requestType: SelfServiceRequestType,
  slug: string,
) {
  const app = toAppCallerSegment(clientCode);
  const featureSegment = toAppCallerSegment(feature);
  const slugSegment = toAppCallerSegment(slug);
  if (app && featureSegment) return `${app}.${featureSegment}::${requestType}`;
  if (!slugSegment) return '';
  if (app) return `${app}.${slugSegment}::${requestType}`;
  if (featureSegment) return `${slugSegment}.${featureSegment}::${requestType}`;
  return `${slugSegment}.${FALLBACK_FEATURE}::${requestType}`;
}

function candidateFingerprint(item: ServiceKeyItem) {
  const values = (list: readonly string[]) => [...list].map((value) => value.toLowerCase()).sort();
  return JSON.stringify([
    item.id,
    item.name,
    item.keyPrefix,
    item.enabled,
    item.rotationState,
    item.rotatesKeyId || null,
    item.rotatedByKeyId || null,
    item.teamId || null,
    item.sourceSystem,
    item.clientCode,
    item.environment,
    item.purpose,
    values(item.appCallerCodes),
    values(item.ingressProtocols),
    values(item.scopes),
    values(item.allowedCidrs),
    item.rateLimitPerMinute ?? null,
    item.expiresAt ? Date.parse(item.expiresAt) : null,
  ]);
}

function creationRequestMatches(item: ServiceKeyItem, request: CreateServiceKeyRequest) {
  const sameValues = (left: readonly string[], right: readonly string[]) =>
    JSON.stringify([...left].map((value) => value.toLowerCase()).sort()) ===
    JSON.stringify([...right].map((value) => value.toLowerCase()).sort());
  return (
    item.name === request.name &&
    item.clientCode === request.clientCode &&
    item.sourceSystem === request.sourceSystem &&
    item.environment === request.environment &&
    item.purpose === request.purpose &&
    (item.teamId || '') === (request.teamId || '') &&
    (item.rotatesKeyId || '') === (request.rotatesKeyId || '') &&
    (item.rateLimitPerMinute ?? null) === (request.rateLimitPerMinute ?? null) &&
    (item.expiresAt ? Date.parse(item.expiresAt) : null) === (request.expiresAt ? Date.parse(request.expiresAt) : null) &&
    sameValues(item.appCallerCodes, request.appCallerCodes) &&
    sameValues(item.ingressProtocols, request.ingressProtocols) &&
    sameValues(item.scopes, request.scopes) &&
    sameValues(item.allowedCidrs, request.allowedCidrs)
  );
}

const srOnlyStyle: React.CSSProperties = {
  position: 'absolute',
  width: 1,
  height: 1,
  padding: 0,
  margin: -1,
  overflow: 'hidden',
  clip: 'rect(0, 0, 0, 0)',
  whiteSpace: 'nowrap',
  border: 0,
};
