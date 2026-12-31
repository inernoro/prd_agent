import React, { useState, useEffect, useRef, useCallback, useMemo } from 'react';
import { Markdown } from '@/components/markdown/Markdown';
import { Button } from '@/components/design/Button';
import { PlatformLabel } from '@/components/design/PlatformLabel';
import { toast } from '@/lib/toast';
import { cn } from '@/lib/cn';
import { connectSse } from '@/lib/useSseStream';
import { StreamingText } from '@/components/streaming';
import { getAvatarUrlByModelName, getAvatarUrlByPlatformType, useAvatarUpdates } from '@/assets/model-avatars';
import {
  getArenaLineup,
  revealArenaSlots,
  listArenaBattles,
  getArenaBattle,
  listArenaGroups,
  createArenaGroup,
  updateArenaGroup,
  deleteArenaGroup,
  deleteArenaSlot,
  toggleArenaSlot,
  createArenaRun,
  getArenaRun,
  getPlatforms,
  uploadArenaAttachment,
} from '@/services';
import type { ArenaAttachmentInfo } from '@/services';
import { api } from '@/services/api';
import { Dialog } from '@/components/ui/Dialog';
import { ConfirmTip } from '@/components/ui/ConfirmTip';
import { ArenaModelPickerDialog } from '@/components/model/ArenaModelPickerDialog';
import { ArenaLineupNotice } from '@/components/model/ArenaLineupNotice';
import { arenaLineupProblem, arenaUnavailableSlots } from '@/lib/arenaModelReferences';
import { ModelReferenceStatus } from '@/components/model/ModelReferenceStatus';
import type { ArenaSlot, ArenaGroup } from '@/services/contracts/arena';
import type { Platform } from '@/types/admin';
import {
  Eye, Send, Plus, Clock, ChevronDown, ChevronRight, Brain,
  Edit3, Trash2, Settings, Power, RefreshCw, Download, Copy, Check,
  Image as ImageIcon, X, FileText, Paperclip,
} from 'lucide-react';
import { MapSpinner, MapSectionLoader } from '@/components/ui/VideoLoader';
import { PageHeader } from '@/components/design/PageHeader';
import { SearchField } from '@/components/design/ListPage';

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

interface GroupForm {
  key: string;
  name: string;
  description: string;
  sortOrder: number;
}

const EMPTY_GROUP_FORM: GroupForm = { key: '', name: '', description: '', sortOrder: 0 };

interface ArenaPanel {
  slotId: string;
  label: string;
  labelIndex: number;
  status: 'waiting' | 'streaming' | 'done' | 'error';
  text: string;
  thinking: string;
  ttftMs: number | null;
  totalMs: number | null;
  errorMessage: string | null;
  /** Timestamp when this panel started receiving data (for completion-order sorting) */
  startedAt: number | null;
}

interface RevealedInfo {
  id: string;
  displayName: string;
  platformName: string;
  avatarColor: string;
  description?: string;
}

interface BattleHistoryItem {
  id: string;
  prompt: string;
  groupKey: string;
  revealed: boolean;
  createdAt: string;
  responseCount: number;
  hasAttachments?: boolean;
}

interface BattleAttachment {
  attachmentId: string;
  url: string;
  fileName: string;
  mimeType: string;
}

interface BattleDetail {
  id: string;
  prompt: string;
  groupKey: string;
  responses: Array<{
    slotId: string;
    label: string;
    content: string;
    ttftMs: number | null;
    totalMs: number | null;
    status: string;
    errorMessage: string | null;
  }>;
  revealed: boolean;
  createdAt: string;
  attachments?: BattleAttachment[];
}

// ---------------------------------------------------------------------------
// URL helpers (match the pattern used by the working modelLab service)
// ---------------------------------------------------------------------------

function getApiBaseUrl() {
  const raw = (import.meta.env.VITE_API_BASE_URL as string | undefined) ?? '';
  return raw.trim().replace(/\/+$/, '');
}

function joinUrl(base: string, path: string) {
  const b = base.replace(/\/+$/, '');
  const p = path.replace(/^\/+/, '');
  if (!b) return `/${p}`;
  return `${b}/${p}`;
}

// ---------------------------------------------------------------------------
// Run/Worker session persistence key
// ---------------------------------------------------------------------------

const ARENA_RUN_STORAGE_KEY = 'arena_active_run';

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

/** Generate letter label: 0→A, 25→Z, 26→AA, 27→AB... */
function getLabel(idx: number): string {
  if (idx < 26) return String.fromCharCode(65 + idx);
  return String.fromCharCode(65 + Math.floor(idx / 26) - 1) + String.fromCharCode(65 + (idx % 26));
}

const PALETTE = [
  '#6366f1', '#f59e0b', '#10b981', '#ef4444', '#8b5cf6', '#ec4899',
  '#14b8a6', '#f97316', '#06b6d4', '#84cc16', '#a855f7', '#e11d48',
  '#3b82f6', '#d946ef', '#0ea5e9', '#65a30d', '#7c3aed', '#db2777',
  '#0d9488', '#ea580c', '#0891b2', '#ca8a04', '#9333ea', '#be123c',
  '#2563eb', '#c026d3',
];

function getLabelColor(idx: number): string {
  return PALETTE[idx % PALETTE.length];
}

function assignLabels(slots: ArenaSlot[]): Map<string, { label: string; index: number }> {
  const shuffled = [...slots];
  for (let i = shuffled.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [shuffled[i], shuffled[j]] = [shuffled[j], shuffled[i]];
  }
  const map = new Map<string, { label: string; index: number }>();
  shuffled.forEach((slot, idx) => {
    map.set(slot.id, { label: `助手 ${getLabel(idx)}`, index: idx });
  });
  return map;
}

function formatDate(dateStr: string): string {
  const date = new Date(dateStr);
  const now = new Date();
  const today = new Date(now.getFullYear(), now.getMonth(), now.getDate());
  const yesterday = new Date(today.getTime() - 86400000);
  const target = new Date(date.getFullYear(), date.getMonth(), date.getDate());

  if (target.getTime() === today.getTime()) return '今天';
  if (target.getTime() === yesterday.getTime()) return '昨天';
  return '更早';
}

function groupByDate(items: BattleHistoryItem[]): Map<string, BattleHistoryItem[]> {
  const groups = new Map<string, BattleHistoryItem[]>();
  const order = ['今天', '昨天', '更早'];
  for (const o of order) groups.set(o, []);
  for (const item of items) {
    const key = formatDate(item.createdAt);
    const list = groups.get(key) ?? [];
    list.push(item);
    groups.set(key, list);
  }
  for (const o of order) {
    if (groups.get(o)?.length === 0) groups.delete(o);
  }
  return groups;
}

function truncate(text: string, max: number): string {
  if (text.length <= max) return text;
  return text.slice(0, max) + '...';
}

// ---------------------------------------------------------------------------
// Component
// ---------------------------------------------------------------------------

// ---------------------------------------------------------------------------
// ThinkingBlock — collapsible reasoning/thinking display
// ---------------------------------------------------------------------------

function ThinkingBlock({ thinking, color, streaming }: { thinking: string; color: string; streaming?: boolean }) {
  const [expanded, setExpanded] = React.useState(false);
  // Auto-expand while streaming thinking (no text yet), collapse once text starts
  const isActive = streaming && thinking.length > 0;

  return (
    <div className="mb-3">
      <button
        className="flex items-center gap-1.5 text-[12px] py-1 px-1 rounded hover-bg-soft transition-colors"
        style={{ color: 'var(--text-muted)' }}
        onClick={() => setExpanded(!expanded)}
      >
        {expanded || isActive ? (
          <ChevronDown className="w-3 h-3" />
        ) : (
          <ChevronRight className="w-3 h-3" />
        )}
        <Brain className="w-3 h-3" style={{ color }} />
        <span>{isActive ? '思考中...' : '思考过程'}</span>
        {isActive && (
          <span
            className="inline-block w-[2px] h-[10px] ml-0.5 animate-pulse"
            style={{ background: color, verticalAlign: 'text-bottom' }}
          />
        )}
      </button>
      {(expanded || isActive) && (
        <div
          className="mt-1 px-3 py-2 rounded-lg text-[12px] leading-[1.6] max-h-[200px] overflow-y-auto"
          style={{
            background: 'var(--nested-block-bg)',
            color: 'var(--text-muted)',
            whiteSpace: 'pre-wrap',
            wordBreak: 'break-word',
          }}
        >
          <StreamingText text={thinking} streaming={!!isActive} cursor={false} />
        </div>
      )}
    </div>
  );
}

export function ArenaPage() {
  useAvatarUpdates();
  // --- Lineup state ---
  const [groups, setGroups] = useState<ArenaGroup[]>([]);
  const [selectedGroupKey, setSelectedGroupKey] = useState<string>('');
  const [lineupLoading, setLineupLoading] = useState(true);
  const [checkingLineup, setCheckingLineup] = useState(false);
  const lineupCheck = useRef(false);
  const [lineupError, setLineupError] = useState<string | null>(null);
  const [groupDropdownOpen, setGroupDropdownOpen] = useState(false);

  // --- Battle state ---
  const [prompt, setPrompt] = useState('');
  const [panels, setPanels] = useState<ArenaPanel[]>([]);
  const [isStreaming, setIsStreaming] = useState(false);
  const [allDone, setAllDone] = useState(false);
  const [revealed, setRevealed] = useState(false);
  const [revealedInfos, setRevealedInfos] = useState<Map<string, RevealedInfo>>(new Map());
  const [revealLoading, setRevealLoading] = useState(false);
  const [currentPrompt, setCurrentPrompt] = useState('');
  const [revealAnimating, setRevealAnimating] = useState(false);
  const [activeRunId, setActiveRunId] = useState<string | null>(null);
  void activeRunId; // used via setActiveRunId for run lifecycle tracking

  // --- Attachment state ---
  const [attachments, setAttachments] = useState<ArenaAttachmentInfo[]>([]);
  const [isUploading, setIsUploading] = useState(false);
  const [currentAttachments, setCurrentAttachments] = useState<BattleAttachment[]>([]);
  const fileInputRef = useRef<HTMLInputElement>(null);
  const [dragOver, setDragOver] = useState(false);

  // --- History state ---
  const [history, setHistory] = useState<BattleHistoryItem[]>([]);
  const [historyLoading, setHistoryLoading] = useState(false);
  const [historySearch, setHistorySearch] = useState('');
  const [activeBattleId, setActiveBattleId] = useState<string | null>(null);

  // --- Sidebar ---
  const [historyOpen, setHistoryOpen] = useState(false);

  // --- Group management state ---
  const [manageMode, setManageMode] = useState(false);
  const [adminGroups, setAdminGroups] = useState<ArenaGroup[]>([]);
  const [platforms, setPlatforms] = useState<Platform[]>([]);
  const [groupDialogOpen, setGroupDialogOpen] = useState(false);
  const [editingGroupId, setEditingGroupId] = useState<string | null>(null);
  const [groupForm, setGroupForm] = useState<GroupForm>(EMPTY_GROUP_FORM);
  const [groupSaving, setGroupSaving] = useState(false);
  const [modelPickerOpen, setModelPickerOpen] = useState(false);
  const [modelPickerTargetGroup, setModelPickerTargetGroup] = useState('');
  const [repairingSlot, setRepairingSlot] = useState<ArenaSlot | null>(null);
  const [adminLoading, setAdminLoading] = useState(false);

  const platformMap = useMemo(() => {
    const map = new Map<string, string>();
    for (const p of platforms) map.set(p.id, p.name);
    return map;
  }, [platforms]);

  // --- Refs ---
  const textareaRef = useRef<HTMLTextAreaElement>(null);
  const abortRef = useRef<AbortController | null>(null);
  const panelsRef = useRef<ArenaPanel[]>([]);
  const groupDropdownRef = useRef<HTMLDivElement>(null);
  const manageModeRef = useRef(false);
  const afterSeqRef = useRef<number>(0);

  // Keep panelsRef in sync
  useEffect(() => {
    panelsRef.current = panels;
  }, [panels]);

  // Auto-scroll each panel body to bottom during streaming
  useEffect(() => {
    document.querySelectorAll<HTMLElement>('[data-panel-body]').forEach((el) => {
      el.scrollTop = el.scrollHeight;
    });
  }, [panels]);

  // Keep manageModeRef in sync
  useEffect(() => {
    manageModeRef.current = manageMode;
  }, [manageMode]);

  // Close dropdown when clicking outside (but not during manage mode — ConfirmTip uses portals)
  useEffect(() => {
    function handleClick(e: MouseEvent) {
      if (manageModeRef.current) return;
      if (groupDropdownRef.current && !groupDropdownRef.current.contains(e.target as Node)) {
        setGroupDropdownOpen(false);
      }
    }
    document.addEventListener('mousedown', handleClick);
    return () => document.removeEventListener('mousedown', handleClick);
  }, []);

  // --- Load lineup on mount ---
  useEffect(() => {
    loadLineup();
    loadHistory();
  }, []);

  // --- Page refresh recovery: check for active run and reconnect ---
  useEffect(() => {
    const raw = sessionStorage.getItem(ARENA_RUN_STORAGE_KEY);
    if (!raw) return;

    let session: { runId: string; prompt: string; groupKey: string; slots: Array<{ slotId: string; label: string; labelIndex: number }> };
    try {
      session = JSON.parse(raw);
    } catch {
      sessionStorage.removeItem(ARENA_RUN_STORAGE_KEY);
      return;
    }

    // Check if run is still active
    (async () => {
      try {
        const res = await getArenaRun(session.runId);
        if (!res.success || !res.data) {
          sessionStorage.removeItem(ARENA_RUN_STORAGE_KEY);
          return;
        }
        const status = res.data.status as string;
        if (status === 'Done' || status === 'Error' || status === 'Cancelled') {
          sessionStorage.removeItem(ARENA_RUN_STORAGE_KEY);
          return;
        }

        // Run is still active — restore panels and reconnect
        const initialPanels: ArenaPanel[] = session.slots.map((s) => ({
          slotId: s.slotId,
          label: s.label,
          labelIndex: s.labelIndex,
          status: 'waiting' as const,
          text: '',
          thinking: '',
          ttftMs: null,
          totalMs: null,
          errorMessage: null,
          startedAt: null,
        }));
        setPanels(initialPanels);
        panelsRef.current = initialPanels;
        setCurrentPrompt(session.prompt);
        setSelectedGroupKey(session.groupKey);
        setIsStreaming(true);
        setAllDone(false);
        setRevealed(false);
        setRevealedInfos(new Map());
        setActiveRunId(session.runId);

        // Reconnect from seq 0 (snapshot will fast-forward)
        subscribeToRunStream(session.runId, 0);
      } catch {
        sessionStorage.removeItem(ARENA_RUN_STORAGE_KEY);
      }
    })();
  }, []); // eslint-disable-line react-hooks/exhaustive-deps

  async function loadLineup() {
    setLineupLoading(true);
    setLineupError(null);
    try {
      const res = await getArenaLineup();
      if (res.success) {
        const items = (res.data?.items ?? []) as ArenaGroup[];
        setGroups(items);
        if (items.length > 0 && !selectedGroupKey) {
          setSelectedGroupKey(items[0].key);
        }
      } else {
        const msg = res.error?.message ?? '请求失败';
        setLineupError(msg);
        toast.error('加载阵容失败', msg);
      }
    } catch (e) {
      const msg = e instanceof Error ? e.message : '网络错误';
      setLineupError(msg);
      toast.error('加载阵容失败', msg);
    } finally {
      setLineupLoading(false);
    }
  }

  async function loadHistory() {
    setHistoryLoading(true);
    try {
      const res = await listArenaBattles(1, 50);
      if (res.success && res.data?.items) {
        setHistory(res.data.items as BattleHistoryItem[]);
      }
    } catch {
      // silent
    } finally {
      setHistoryLoading(false);
    }
  }

  // --- Group management functions ---
  async function loadAdminGroups() {
    setAdminLoading(true);
    try {
      const [groupsRes, platformsRes] = await Promise.all([
        listArenaGroups(),
        getPlatforms(),
      ]);
      if (groupsRes.success && groupsRes.data?.items) {
        setAdminGroups(groupsRes.data.items as ArenaGroup[]);
      }
      if (platformsRes.success) {
        setPlatforms((platformsRes.data as Platform[]) ?? []);
      }
    } catch {
      toast.error('加载阵容配置失败');
    } finally {
      setAdminLoading(false);
    }
  }

  function enterManageMode() {
    setManageMode(true);
    loadAdminGroups();
  }

  function exitManageMode() {
    setManageMode(false);
    setGroupDropdownOpen(false);
    // Reload lineup to pick up changes
    loadLineup();
  }

  function openCreateGroup() {
    setEditingGroupId(null);
    setGroupForm(EMPTY_GROUP_FORM);
    setGroupDialogOpen(true);
  }

  function openEditGroup(group: ArenaGroup) {
    setEditingGroupId(group.id ?? null);
    setGroupForm({
      key: group.key,
      name: group.name,
      description: group.description ?? '',
      sortOrder: group.sortOrder ?? 0,
    });
    setGroupDialogOpen(true);
  }

  async function handleSaveGroup() {
    if (!groupForm.name.trim()) {
      toast.warning('请填写分组名称');
      return;
    }
    if (!editingGroupId && !groupForm.key.trim()) {
      toast.warning('请填写分组 Key');
      return;
    }
    setGroupSaving(true);
    try {
      if (editingGroupId) {
        const res = await updateArenaGroup(editingGroupId, {
          name: groupForm.name.trim(),
          description: groupForm.description.trim() || undefined,
          sortOrder: groupForm.sortOrder,
        });
        if (!res.success) throw new Error(res.error?.message || '更新失败');
        toast.success('分组已更新');
      } else {
        const res = await createArenaGroup({
          key: groupForm.key.trim(),
          name: groupForm.name.trim(),
          description: groupForm.description.trim() || undefined,
          sortOrder: groupForm.sortOrder,
        });
        if (!res.success) throw new Error(res.error?.message || '创建失败');
        toast.success('分组已创建');
      }
      setGroupDialogOpen(false);
      await loadAdminGroups();
    } catch (err: any) {
      toast.error(editingGroupId ? '更新分组失败' : '创建分组失败', err?.message);
    } finally {
      setGroupSaving(false);
    }
  }

  async function handleDeleteGroup(groupId: string) {
    try {
      const res = await deleteArenaGroup(groupId);
      if (!res.success) throw new Error(res.error?.message || '删除失败');
      toast.success('分组已删除');
      await loadAdminGroups();
    } catch (err: any) {
      toast.error('删除分组失败', err?.message);
    }
  }

  function openAddSlots(groupKey: string) {
    setModelPickerTargetGroup(groupKey);
    setRepairingSlot(null);
    setModelPickerOpen(true);
  }

  async function handleDeleteSlot(slotId: string) {
    try {
      const res = await deleteArenaSlot(slotId);
      if (!res.success) throw new Error(res.error?.message || '删除失败');
      toast.success('模型已删除');
      await loadAdminGroups();
    } catch (err: any) {
      toast.error('删除模型失败', err?.message);
    }
  }

  async function handleToggleSlot(slotId: string) {
    try {
      const res = await toggleArenaSlot(slotId);
      if (!res.success) throw new Error(res.error?.message || '切换失败');
      await loadAdminGroups();
    } catch (err: any) {
      toast.error('切换状态失败', err?.message);
    }
  }

  // --- Get selected group's slots ---
  const selectedGroup = groups.find((g) => g.key === selectedGroupKey);
  const slots = selectedGroup?.slots ?? [];
  const lineupBlocked = lineupLoading || checkingLineup || !!lineupError || arenaUnavailableSlots(slots).length > 0;

  // --- Start a new battle ---
  function handleNewBattle() {
    if (abortRef.current) {
      abortRef.current.abort();
      abortRef.current = null;
    }
    setPanels([]);
    setIsStreaming(false);
    setAllDone(false);
    setRevealed(false);
    setRevealedInfos(new Map());
    setCurrentPrompt('');
    setActiveBattleId(null);
    setActiveRunId(null);
    setPrompt('');
    setAttachments([]);
    setCurrentAttachments([]);
    afterSeqRef.current = 0;
    sessionStorage.removeItem(ARENA_RUN_STORAGE_KEY);
    textareaRef.current?.focus();
  }

  // --- SSE event handler (Run/Worker mode: events come as RunEventRecord with payloadJson) ---
  function handleRunEvent(payloadJson: string) {
    let data: any;
    try {
      // payloadJson is the RunEventRecord.payloadJson — parse the actual event object
      data = JSON.parse(payloadJson);
    } catch {
      return;
    }

    const type = data?.type as string;
    if (!type) return;

    // Run-level events
    if (type === 'runStart') return; // nothing to do
    if (type === 'runDone') {
      // Backend only emits runDone after Task.WhenAll — all models are guaranteed done/error.
      // Directly set allDone=true to avoid React 18 batching race where panelsRef.current
      // hasn't been updated yet by preceding modelDone setPanels updaters.
      setAllDone(true);
      setIsStreaming(false);
      // Clear persisted run
      sessionStorage.removeItem(ARENA_RUN_STORAGE_KEY);
      setActiveRunId(null);
      loadHistory();
      return;
    }
    if (type === 'error') {
      toast.error('运行失败', data.errorMessage ?? '');
      setIsStreaming(false);
      sessionStorage.removeItem(ARENA_RUN_STORAGE_KEY);
      setActiveRunId(null);
      return;
    }

    // Snapshot event (for reconnection recovery)
    if (type === 'arenaSnapshot') {
      const snapshotSlots = data.slots as Array<{ slotId: string; label: string; labelIndex: number; content: string }>;
      if (snapshotSlots) {
        setPanels((prev) => {
          const next = prev.map((p) => {
            const snap = snapshotSlots.find((s) => s.slotId === p.slotId);
            if (snap && snap.content.length > p.text.length) {
              return { ...p, text: snap.content, status: p.status === 'waiting' ? 'streaming' : p.status };
            }
            return p;
          });
          panelsRef.current = next;
          return next;
        });
        if (data.prompt) setCurrentPrompt(data.prompt);
      }
      return;
    }

    // Model-level events — use slotId directly from ArenaRunWorker
    const slotId = data.slotId as string | undefined;
    if (!slotId) return;

    const updatePanel = (updater: (p: ArenaPanel) => ArenaPanel) => {
      setPanels((prev) => {
        const next = prev.map((p) => (p.slotId === slotId ? updater(p) : p));
        panelsRef.current = next;
        return next;
      });
    };

    switch (type) {
      case 'modelStart':
        updatePanel((p) => ({ ...p, status: 'streaming', startedAt: p.startedAt ?? Date.now() }));
        break;

      case 'thinking':
        updatePanel((p) => ({
          ...p,
          status: 'streaming',
          thinking: p.thinking + (data.content ?? ''),
          startedAt: p.startedAt ?? Date.now(),
        }));
        break;

      case 'delta':
        updatePanel((p) => ({
          ...p,
          status: 'streaming',
          text: p.text + (data.content ?? ''),
        }));
        break;

      case 'firstToken':
        updatePanel((p) => ({
          ...p,
          ttftMs: typeof data.ttftMs === 'number' ? data.ttftMs : p.ttftMs,
        }));
        break;

      case 'modelDone':
        updatePanel((p) => ({
          ...p,
          status: 'done',
          ttftMs: data.ttftMs ?? p.ttftMs,
          totalMs: data.totalMs ?? p.totalMs,
        }));
        break;

      case 'modelError': {
        const msg = String(data.errorMessage ?? '').trim() || '模型响应异常';
        updatePanel((p) => ({
          ...p,
          status: 'error',
          errorMessage: msg,
        }));
        break;
      }
    }
  }

  // --- Subscribe to arena run SSE stream (supports afterSeq reconnection) ---
  async function subscribeToRunStream(runId: string, afterSeq: number = 0) {
    const abortController = new AbortController();
    abortRef.current = abortController;
    afterSeqRef.current = afterSeq;

    const streamPath = api.arena.runs.stream(runId);
    const fullUrl = joinUrl(getApiBaseUrl(), `${streamPath}?afterSeq=${afterSeq}`);

    const result = await connectSse({
      url: fullUrl,
      signal: abortController.signal,
      onEvent: (evt) => {
        if (!evt.data) return;
        // Track sequence for reconnection
        if (evt.id) {
          const seq = parseInt(evt.id, 10);
          if (!isNaN(seq)) afterSeqRef.current = seq;
        }
        // The SSE stream wraps events as RunEventRecord — data contains the full record JSON
        try {
          const record = JSON.parse(evt.data);
          const payloadJson = record.payloadJson ?? evt.data;
          handleRunEvent(payloadJson);
        } catch {
          handleRunEvent(evt.data);
        }
      },
    });

    if (!result.success && !abortController.signal.aborted) {
      // Connection lost — check if run is still active and auto-reconnect
      // Keep abortRef alive so the reconnect guard can check it
      try {
        const runRes = await getArenaRun(runId);
        if (runRes.success && runRes.data) {
          const status = runRes.data.status as string;
          if (status === 'Running' || status === 'Queued') {
            setTimeout(() => {
              // Guard: skip reconnect if user already started a new battle or aborted
              if (abortRef.current?.signal.aborted === false) {
                subscribeToRunStream(runId, afterSeqRef.current);
              }
            }, 1000);
            return;
          }
          if (status === 'Done') {
            abortRef.current = null;
            setAllDone(true);
            setIsStreaming(false);
            sessionStorage.removeItem(ARENA_RUN_STORAGE_KEY);
            setActiveRunId(null);
            loadHistory();
            return;
          }
        }
      } catch {
        // ignore
      }
      abortRef.current = null;
      toast.error('流式连接中断', result.errorMessage ?? '网络错误');
    } else {
      abortRef.current = null;
    }
  }

  // --- Core battle launcher (shared by handleSend & handleRetry) ---
  async function launchBattle(question: string, sendAttachmentIds: string[] = []) {
    if (lineupCheck.current) return false;
    lineupCheck.current = true; setCheckingLineup(true);
    let latestGroup: ArenaGroup | undefined;
    try {
      const latest = await getArenaLineup();
      if (!latest.success) throw new Error('阵容状态未确认，请重新读取后重试。');
      setGroups(latest.data.items); setLineupError(null);
      latestGroup = latest.data.items.find(group => group.key === selectedGroupKey);
      const problem = arenaLineupProblem(selectedGroup, latestGroup);
      if (problem) { toast.warning(problem); return false; }
    } catch {
      setLineupError('阵容状态未确认');
      toast.error('阵容状态未确认，请重新读取后重试。');
      return false;
    } finally { lineupCheck.current = false; setCheckingLineup(false); }
    const newLabelMap = assignLabels(latestGroup!.slots);
    const runSlots = latestGroup!.slots.map((slot) => {
      const info = newLabelMap.get(slot.id) ?? { label: '助手 ?', index: 0 };
      return {
        slotId: slot.id,
        logicalModelId: slot.logicalModelId,
        platformId: slot.platformId,
        modelId: slot.modelId,
        label: info.label,
        labelIndex: info.index,
      };
    });

    const initialPanels: ArenaPanel[] = runSlots.map((s) => ({
      slotId: s.slotId,
      label: s.label,
      labelIndex: s.labelIndex,
      status: 'waiting' as const,
      text: '',
      thinking: '',
      ttftMs: null,
      totalMs: null,
      errorMessage: null,
      startedAt: null,
    }));
    setPanels(initialPanels);
    panelsRef.current = initialPanels;
    setCurrentPrompt(question);
    setIsStreaming(true);
    setAllDone(false);
    setRevealed(false);
    setRevealedInfos(new Map());
    setActiveBattleId(null);
    afterSeqRef.current = 0;
    setPrompt('');

    try {
      const res = await createArenaRun({
        prompt: question,
        groupKey: selectedGroupKey,
        slots: runSlots,
        attachmentIds: sendAttachmentIds.length > 0 ? sendAttachmentIds : undefined,
      });

      if (!res.success || !res.data?.runId) {
        throw new Error(res.error?.message || '创建 Run 失败');
      }

      const runId = res.data.runId as string;
      setActiveRunId(runId);

      sessionStorage.setItem(ARENA_RUN_STORAGE_KEY, JSON.stringify({
        runId,
        prompt: question,
        groupKey: selectedGroupKey,
        slots: runSlots,
      }));

      await subscribeToRunStream(runId, 0);
      return true;
    } catch (e: any) {
      if (e?.name === 'AbortError') return;
      toast.error('竞技场请求失败', e?.message ?? '网络错误');
      setPanels((prev) =>
        prev.map((p) =>
          p.status === 'waiting' || p.status === 'streaming'
            ? { ...p, status: 'error', errorMessage: e?.message ?? '连接中断' }
            : p
        )
      );
      setIsStreaming(false);
      sessionStorage.removeItem(ARENA_RUN_STORAGE_KEY);
      setActiveRunId(null);
      setPrompt(question);
      return false;
    }
  }

  // --- Send question ---
  const handleSend = useCallback(async () => {
    const question = prompt.trim();
    if (!question || isStreaming) return;
    if (slots.length === 0) {
      toast.warning('暂无可用模型', '请先在管理页配置竞技场阵容');
      return;
    }

    const sendAttachmentIds = attachments.map((a) => a.attachmentId);
    setCurrentAttachments(attachments.map((a) => ({
      attachmentId: a.attachmentId,
      url: a.url,
      fileName: a.fileName,
      mimeType: a.mimeType,
    })));
    const launched = await launchBattle(question, sendAttachmentIds);
    if (launched) setAttachments([]);
  }, [prompt, isStreaming, slots, selectedGroupKey, attachments]);

  // --- Reveal models ---
  async function handleReveal() {
    if (revealLoading || revealed) return;
    const slotIds = panels.map((p) => p.slotId);
    if (slotIds.length === 0) return;

    setRevealLoading(true);
    try {
      const res = await revealArenaSlots(slotIds);
      if (res.success && res.data?.items) {
        const infos = res.data.items as RevealedInfo[];
        const infoMap = new Map<string, RevealedInfo>();
        for (const info of infos) {
          infoMap.set(info.id, info);
        }
        setRevealedInfos(infoMap);
        setRevealAnimating(true);
        setTimeout(() => {
          setRevealed(true);
          setRevealAnimating(false);
        }, 600);
      } else {
        toast.error('揭晓失败', res.error?.message);
      }
    } catch (e) {
      toast.error('揭晓失败', e instanceof Error ? e.message : '网络错误');
    } finally {
      setRevealLoading(false);
    }
  }

  // --- Retry: re-send the same question ---
  function handleRetry() {
    if (isStreaming || !currentPrompt.trim()) return;
    launchBattle(currentPrompt.trim());
  }

  // --- Copy panel text to clipboard ---
  const [copiedSlotId, setCopiedSlotId] = useState<string | null>(null);

  // --- Track panels that just completed (for attention pulse) ---
  const [justCompletedIds, setJustCompletedIds] = useState<Set<string>>(new Set());
  const prevPanelStatusRef = useRef<Map<string, string>>(new Map());
  useEffect(() => {
    const prevMap = prevPanelStatusRef.current;
    const newlyDone: string[] = [];
    const anyStillStreaming = panels.some((p) => p.status === 'streaming' || p.status === 'waiting');
    for (const p of panels) {
      const prev = prevMap.get(p.slotId);
      if (prev && prev !== 'done' && prev !== 'error' && (p.status === 'done' || p.status === 'error') && anyStillStreaming) {
        newlyDone.push(p.slotId);
      }
      prevMap.set(p.slotId, p.status);
    }
    if (newlyDone.length > 0) {
      setJustCompletedIds((prev) => {
        const next = new Set(prev);
        for (const id of newlyDone) next.add(id);
        return next;
      });
      // Clear after animation completes (matches 3s CSS duration)
      setTimeout(() => {
        setJustCompletedIds((prev) => {
          const next = new Set(prev);
          for (const id of newlyDone) next.delete(id);
          return next;
        });
      }, 3200);
    }
  }, [panels]);
  function handleCopyPanel(panel: ArenaPanel) {
    navigator.clipboard.writeText(panel.text).then(() => {
      setCopiedSlotId(panel.slotId);
      toast.success('已复制到剪贴板');
      setTimeout(() => setCopiedSlotId(null), 2000);
    }).catch(() => toast.error('复制失败'));
  }

  // --- Download panel text as markdown ---
  function handleDownloadPanel(panel: ArenaPanel) {
    const info = revealedInfos.get(panel.slotId);
    const name = revealed && info ? info.displayName : panel.label;
    const filename = `${name.replace(/[/\\?%*:|"<>\s]/g, '_')}.md`;
    const header = `# ${name}\n\n`;
    const blob = new Blob([header + panel.text], { type: 'text/markdown;charset=utf-8' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = filename;
    a.click();
    URL.revokeObjectURL(url);
  }

  // --- Load a historical battle ---
  async function handleLoadBattle(battleId: string) {
    if (isStreaming) return;
    try {
      const res = await getArenaBattle(battleId);
      if (res.success && res.data) {
        const battle = res.data as BattleDetail;
        setCurrentPrompt(battle.prompt);
        setActiveBattleId(battle.id);
        setRevealed(battle.revealed);
        setAllDone(true);
        setIsStreaming(false);
        setRevealedInfos(new Map());
        setCurrentAttachments(battle.attachments ?? []);

        const loadedPanels: ArenaPanel[] = (battle.responses || []).map((r, idx) => ({
          slotId: r.slotId,
          label: r.label,
          labelIndex: idx,
          status: r.status === 'error' ? 'error' : 'done',
          text: r.content || '',
          thinking: (r as any).thinking || '',
          ttftMs: r.ttftMs,
          totalMs: r.totalMs,
          errorMessage: r.errorMessage,
          startedAt: idx,
        }));
        setPanels(loadedPanels);
        panelsRef.current = loadedPanels;
      } else {
        toast.error('加载对战记录失败', res.error?.message);
      }
    } catch (e) {
      toast.error('加载对战记录失败', e instanceof Error ? e.message : '网络错误');
    }
  }

  // --- Textarea ---
  function handleKeyDown(e: React.KeyboardEvent<HTMLTextAreaElement>) {
    if (e.key === 'Enter' && !e.shiftKey) {
      e.preventDefault();
      handleSend();
    }
  }

  function handleTextareaInput(e: React.ChangeEvent<HTMLTextAreaElement>) {
    setPrompt(e.target.value);
    const el = e.target;
    el.style.height = 'auto';
    el.style.height = Math.min(el.scrollHeight, 200) + 'px';
  }

  // --- Attachment handlers ---
  const ACCEPTED_TYPES = [
    'image/png', 'image/jpeg', 'image/gif', 'image/webp', 'image/svg+xml',
    'text/plain', 'text/markdown', 'text/csv', 'text/html', 'text/xml',
    'application/pdf', 'application/json', 'application/xml',
  ];
  const IMAGE_TYPES = new Set(['image/png', 'image/jpeg', 'image/gif', 'image/webp', 'image/svg+xml']);
  const MAX_ATTACHMENTS = 20;

  async function uploadFiles(files: File[]) {
    const validFiles = files.filter((f) => ACCEPTED_TYPES.includes(f.type));
    if (validFiles.length === 0) {
      toast.warning('不支持的文件类型', '支持图片、文本、Markdown、PDF、JSON、CSV 等格式');
      return;
    }
    const remaining = MAX_ATTACHMENTS - attachments.length;
    if (remaining <= 0) {
      toast.warning(`最多添加 ${MAX_ATTACHMENTS} 个附件`);
      return;
    }
    const toUpload = validFiles.slice(0, remaining);
    setIsUploading(true);
    for (const file of toUpload) {
      try {
        const res = await uploadArenaAttachment(file);
        if (res.success && res.data) {
          setAttachments((prev) => [...prev, res.data!]);
        } else {
          toast.error('上传失败', res.error?.message ?? file.name);
        }
      } catch (err: any) {
        toast.error('上传失败', err?.message ?? file.name);
      }
    }
    setIsUploading(false);
  }

  function handleAttachmentClick() {
    fileInputRef.current?.click();
  }

  function handleFileInputChange(e: React.ChangeEvent<HTMLInputElement>) {
    const files = Array.from(e.target.files ?? []);
    if (files.length > 0) uploadFiles(files);
    e.target.value = '';
  }

  function handleRemoveAttachment(attachmentId: string) {
    setAttachments((prev) => prev.filter((a) => a.attachmentId !== attachmentId));
  }

  function handlePaste(e: React.ClipboardEvent) {
    const items = Array.from(e.clipboardData.items);
    const pastedFiles: File[] = [];
    for (const item of items) {
      if (item.kind === 'file') {
        const file = item.getAsFile();
        if (file) pastedFiles.push(file);
      }
    }
    if (pastedFiles.length > 0) {
      e.preventDefault();
      uploadFiles(pastedFiles);
    }
  }

  function handleDragOver(e: React.DragEvent) {
    e.preventDefault();
    e.stopPropagation();
    setDragOver(true);
  }

  function handleDragLeave(e: React.DragEvent) {
    e.preventDefault();
    e.stopPropagation();
    setDragOver(false);
  }

  function handleDrop(e: React.DragEvent) {
    e.preventDefault();
    e.stopPropagation();
    setDragOver(false);
    const files = Array.from(e.dataTransfer.files);
    if (files.length > 0) uploadFiles(files);
  }

  // --- Filter history ---
  const filteredHistory = historySearch
    ? history.filter((h) => h.prompt.toLowerCase().includes(historySearch.toLowerCase()))
    : history;
  const groupedHistory = groupByDate(filteredHistory);

  // --- Determine page state ---
  const hasBattle = panels.length > 0 || !!currentPrompt;
  const canReveal = allDone && !revealed && !revealAnimating && !revealLoading && panels.length > 0 && panels.some((p) => p.status === 'done');

  // --- Sort panels ---
  // First to produce content stays left, latecomers append right.
  // Once a panel's position is assigned it never changes — no reordering at any point.
  const sortOrderRef = useRef<Map<string, number>>(new Map());

  useEffect(() => {
    if (panels.length === 0) {
      sortOrderRef.current = new Map();
      return;
    }
    let nextOrder = sortOrderRef.current.size;
    for (const p of panels) {
      if (!sortOrderRef.current.has(p.slotId)) {
        const hasContent = (p.text?.length ?? 0) > 0 || (p.thinking?.length ?? 0) > 0 || p.status === 'error';
        if (hasContent) {
          sortOrderRef.current.set(p.slotId, nextOrder++);
        }
      }
    }
  }, [panels]);

  const sortedPanels = useMemo(() => {
    return [...panels].sort((a, b) => {
      const aOrder = sortOrderRef.current.get(a.slotId) ?? Infinity;
      const bOrder = sortOrderRef.current.get(b.slotId) ?? Infinity;
      return aOrder - bOrder;
    });
  }, [panels]);

  // --- Safety net: detect all panels done even if runDone event was missed ---
  useEffect(() => {
    if (!allDone && !isStreaming && panels.length > 0 && panels.every((p) => p.status === 'done' || p.status === 'error')) {
      setAllDone(true);
    }
  }, [panels, isStreaming, allDone]);

  // --- Progress calculation ---
  const completedCount = panels.filter((p) => p.status === 'done' || p.status === 'error').length;
  const totalCount = panels.length;
  const hasActiveProgress = hasBattle && totalCount > 0 && (isStreaming || completedCount > 0);

  // surface-tone-dark：本页是钉死的暗色画布，但内部文字走全局 token，
  // 浅色主题下变成深字压深底（实测 1.01:1）。
  const composer = (
    <div
      className={cn('relative rounded-[16px] bg-token-nested p-3', dragOver && 'ring-2 ring-inset ring-[color:var(--accent-primary)]')}
      onDragOver={handleDragOver}
      onDragLeave={handleDragLeave}
      onDrop={handleDrop}
    >
      <input
        ref={fileInputRef}
        type="file"
        multiple
        accept="image/png,image/jpeg,image/gif,image/webp,image/svg+xml,text/plain,text/markdown,text/csv,text/html,text/xml,application/pdf,application/json,application/xml,.md,.txt,.csv,.json,.pdf,.xml,.html"
        className="hidden"
        onChange={handleFileInputChange}
      />
      {(attachments.length > 0 || isUploading) && (
        <div className="flex flex-wrap gap-2 px-2 pb-2">
          {attachments.map((att) => (
            <div key={att.attachmentId} className="group relative h-16 w-16 flex-shrink-0 overflow-hidden rounded-lg bg-token-nested" title={att.fileName}>
              {IMAGE_TYPES.has(att.mimeType) ? (
                <img src={att.url} alt={att.fileName} className="h-full w-full object-cover" />
              ) : (
                <div className="flex h-full w-full items-center justify-center"><FileText size={20} className="text-token-muted" /></div>
              )}
              <button
                type="button"
                aria-label={`移除 ${att.fileName}`}
                onClick={() => handleRemoveAttachment(att.attachmentId)}
                className="absolute right-0.5 top-0.5 flex h-5 w-5 cursor-pointer items-center justify-center rounded-full opacity-0 transition-opacity focus-visible:opacity-100 group-hover:opacity-100"
                style={{ background: 'rgba(0,0,0,0.7)', color: '#fff' }}
              >
                <X size={11} />
              </button>
            </div>
          ))}
          {isUploading && <div className="flex h-16 w-16 items-center justify-center rounded-lg bg-token-nested"><MapSpinner size={16} /></div>}
        </div>
      )}
      <textarea
        ref={textareaRef}
        value={prompt}
        onChange={handleTextareaInput}
        onKeyDown={handleKeyDown}
        onPaste={handlePaste}
        placeholder={
          lineupLoading
            ? '正在加载阵容…'
            : slots.length === 0
              ? '先在右上角选一个有模型的阵容'
              : hasBattle ? '换一个问题再比一轮，每轮独立，不带上文' : '输入你的问题，多个模型会同时匿名回答'
        }
        disabled={isStreaming || slots.length === 0}
        rows={hasBattle ? 1 : 3}
        className="no-focus-ring w-full resize-none border-none bg-transparent px-2 py-1 text-[14px] leading-relaxed text-token-primary outline-none disabled:cursor-not-allowed disabled:opacity-60"
        style={{ minHeight: hasBattle ? '40px' : '72px', maxHeight: '200px', border: 'none', boxShadow: 'none' }}
      />
      <div className="toolbar-actions mt-1 flex items-center justify-between gap-2 px-1">
        <div className="flex min-w-0 items-center gap-2 text-[12px] text-token-muted">
          <button
            type="button"
            aria-label="添加附件"
            onClick={handleAttachmentClick}
            disabled={isStreaming || slots.length === 0 || attachments.length >= MAX_ATTACHMENTS}
            className="mobile-tap-target flex h-8 w-8 shrink-0 cursor-pointer items-center justify-center rounded-lg hover-bg-soft disabled:cursor-not-allowed disabled:opacity-40"
            title={`添加附件 (${attachments.length}/${MAX_ATTACHMENTS})`}
          >
            <Paperclip size={16} />
          </button>
          {hasActiveProgress ? (
            <span className="truncate">{completedCount}/{totalCount} {completedCount === totalCount && !isStreaming ? '已全部答完' : '正在回答'}</span>
          ) : slots.length > 0 && (
            <span className="truncate">{slots.length} 个模型参与</span>
          )}
        </div>
        <div className="flex shrink-0 items-center gap-2">
          {canReveal && (
            <Button size="sm" onClick={handleReveal} disabled={revealLoading}>
              {revealLoading ? <MapSpinner size={14} /> : <Eye size={14} />}揭晓身份
            </Button>
          )}
          <Button size="sm" variant="primary" onClick={handleSend} disabled={isStreaming || lineupBlocked || !prompt.trim() || slots.length === 0}>
            {isStreaming ? <MapSpinner size={14} /> : <Send size={14} />}发送
          </Button>
        </div>
      </div>
    </div>
  );

  return (
    <div className="flex h-full min-h-0 flex-col gap-4 text-token-primary">
      <PageHeader
        title="AI 竞技场"
        description="同一个问题，多个模型匿名作答，读完再揭晓是谁"
        actions={(
          <>
            <Button size="sm" className="lg:hidden" onClick={() => setHistoryOpen((open) => !open)}>{historyOpen ? '收起历史' : '历史'}</Button>
            <div className="relative" ref={groupDropdownRef}>
              <button
                onClick={() => { setGroupDropdownOpen(!groupDropdownOpen); if (!groupDropdownOpen && manageMode) loadAdminGroups(); }}
                disabled={lineupLoading || isStreaming}
                className={cn(
                  'mobile-tap-compact toolbar-fill flex items-center gap-2 h-[34px] px-3 text-[13px] text-token-primary',
                  'disabled:opacity-50 disabled:cursor-not-allowed'
                )}
              >
                {lineupLoading ? (
                  <MapSpinner size={14} />
                ) : (
                  <>
                    <span>{selectedGroup?.name ?? '选择阵容'}</span>
                    <ChevronDown className="w-3.5 h-3.5" style={{ color: 'var(--text-muted)' }} />
                  </>
                )}
              </button>
              {groupDropdownOpen && !manageMode && (
                <div
                  className="absolute right-0 top-full mt-1 z-50 rounded-[12px] py-1 min-w-[200px]"
                  style={{
                    background: 'var(--bg-elevated)',
                    border: '1px solid var(--border-subtle)',
                    boxShadow: 'var(--shadow-popover, 0 8px 32px rgba(0,0,0,0.3))',
                  }}
                >
                  {groups.length === 0 ? (
                    <div className="px-4 py-3 text-[13px] text-center" style={{ color: 'var(--text-muted)' }}>
                      {lineupError ? '加载失败，点击重试' : '暂无可用阵容'}
                      <div className="text-[11px] mt-1" style={{ color: 'var(--text-muted)' }}>
                        {lineupError ? (
                          <button className="underline hover:text-token-secondary" onClick={() => { setGroupDropdownOpen(false); loadLineup(); }}>
                            重新加载
                          </button>
                        ) : (
                          <button className="underline hover:text-token-secondary" onClick={enterManageMode}>
                            点击配置阵容
                          </button>
                        )}
                      </div>
                    </div>
                  ) : (
                    <>
                      {groups.map((g) => (
                        <button
                          key={g.key}
                          onClick={() => { setSelectedGroupKey(g.key); setGroupDropdownOpen(false); }}
                          className={cn(
                            'w-full text-left px-3 py-2 text-[13px] transition-colors',
                            'hover-bg-soft',
                            g.key === selectedGroupKey && 'bg-token-nested'
                          )}
                          style={{ color: 'var(--text-primary)' }}
                        >
                          <div>{g.name}</div>
                          <div className="text-[11px] mt-0.5" style={{ color: 'var(--text-muted)' }}>{g.slots.length} 个模型</div>
                        </button>
                      ))}
                      <div className="mx-2 my-1" style={{ borderTop: '1px solid var(--border-subtle)' }} />
                      <button
                        onClick={enterManageMode}
                        className="w-full text-left px-3 py-2 text-[12px] transition-colors hover-bg-soft flex items-center gap-1.5"
                        style={{ color: 'var(--text-muted)' }}
                      >
                        <Settings className="w-3.5 h-3.5" />
                        管理阵容
                      </button>
                    </>
                  )}
                </div>
              )}
              {/* --- Manage Mode Panel --- */}
              {groupDropdownOpen && manageMode && (
                <div
                  className="absolute right-0 top-full mt-1 z-50 rounded-[12px] min-w-[360px] max-h-[480px] flex flex-col"
                  style={{
                    background: 'var(--bg-elevated)',
                    border: '1px solid var(--border-subtle)',
                    boxShadow: 'var(--shadow-popover, 0 8px 32px rgba(0,0,0,0.3))',
                  }}
                >
                  {/* Manage header */}
                  <div className="flex items-center justify-between px-3 py-2.5 flex-shrink-0">
                    <span className="text-[13px] font-semibold" style={{ color: 'var(--text-primary)' }}>管理阵容</span>
                    <button
                      onClick={openCreateGroup}
                      className="h-7 px-2 rounded-md text-[11px] flex items-center gap-1 hover-bg-soft transition-colors"
                      style={{ color: 'var(--accent-primary)' }}
                    >
                      <Plus className="w-3 h-3" />
                      新建分组
                    </button>
                  </div>
                  {/* Group list */}
                  <div className="flex-1 overflow-y-auto px-2 pb-2" style={{ minHeight: 0 }}>
                    {adminLoading ? (
                      <div className="flex items-center justify-center py-6">
                        <MapSpinner size={16} color="var(--text-muted)" />
                      </div>
                    ) : adminGroups.length === 0 ? (
                      <div className="text-center py-6 text-[12px]" style={{ color: 'var(--text-muted)' }}>
                        暂无分组，点击"新建分组"创建
                      </div>
                    ) : (
                      adminGroups.map((ag) => (
                        <div key={ag.key} className="mb-2 rounded-[10px] overflow-hidden" style={{ background: ag.key === selectedGroupKey ? 'var(--bg-tertiary)' : 'var(--nested-block-bg)' }}>
                          {/* Group row */}
                          <div className="flex items-center justify-between px-3 py-2">
                            <button
                              className="flex-1 min-w-0 text-left"
                              onClick={() => { setSelectedGroupKey(ag.key); setGroupDropdownOpen(false); setManageMode(false); manageModeRef.current = false; }}
                              title="点击切换到此阵容"
                            >
                              <div className="flex items-center gap-1.5">
                                <div className="text-[13px] font-medium truncate" style={{ color: 'var(--text-primary)' }}>{ag.name}</div>
                                {ag.key === selectedGroupKey && (
                                  <Check className="w-3 h-3 flex-shrink-0" style={{ color: 'var(--accent-primary)' }} />
                                )}
                              </div>
                              <div className="text-[11px]" style={{ color: 'var(--text-muted)' }}>{ag.slots.length} 个模型</div>
                            </button>
                            <div className="flex items-center gap-1 flex-shrink-0">
                              <button
                                onClick={() => openEditGroup(ag)}
                                className="p-1.5 rounded-md hover-bg-soft transition-colors"
                                title="重命名分组"
                              >
                                <Edit3 className="w-3.5 h-3.5" style={{ color: 'var(--text-muted)' }} />
                              </button>
                              <ConfirmTip
                                title={`删除分组「${ag.name}」？`}
                                description="将同时删除该分组下所有模型槽位"
                                onConfirm={() => handleDeleteGroup(ag.id!)}
                              >
                                <button
                                  className="p-1.5 rounded-md hover-bg-soft transition-colors"
                                  title="删除分组"
                                >
                                  <Trash2 className="w-3.5 h-3.5" style={{ color: 'rgba(239,68,68,0.7)' }} />
                                </button>
                              </ConfirmTip>
                            </div>
                          </div>
                          {/* Slot list */}
                          <div className="px-2 pb-2">
                              {ag.slots.map((slot) => (
                                <div
                                  key={slot.id}
                                  className="flex items-center justify-between px-2 py-1.5 rounded-md"
                                  style={{ opacity: slot.enabled === false ? 0.45 : 1 }}
                                >
                                  <div className="flex-1 min-w-0">
                                    <div className="text-[12px] truncate" style={{ color: 'var(--text-primary)' }}>
                                      {slot.displayName || slot.modelId}
                                    </div>
                                    <div className="text-[10px] truncate" style={{ color: 'var(--text-muted)' }}>
                                      {slot.logicalModelId ? slot.modelId : platformMap.get(slot.platformId) || slot.platformId}
                                    </div>
                                    <ModelReferenceStatus reference={slot} />
                                    {slot.modelReferenceStatus !== 'available' ? <button className="text-xs underline mt-1" onClick={() => { setRepairingSlot(slot); setModelPickerTargetGroup(ag.key); setModelPickerOpen(true); }}>修复模型引用</button> : null}
                                  </div>
                                  <div className="flex items-center gap-0.5 flex-shrink-0">
                                    <button
                                      onClick={() => handleToggleSlot(slot.id)}
                                      className="p-1 rounded hover-bg-soft transition-colors"
                                      title={slot.enabled === false ? '启用' : '禁用'}
                                    >
                                      <Power className="w-3 h-3" style={{ color: slot.enabled === false ? 'var(--text-muted)' : '#10b981' }} />
                                    </button>
                                    <ConfirmTip
                                      title={`删除模型「${slot.displayName || slot.modelId}」？`}
                                      onConfirm={() => handleDeleteSlot(slot.id)}
                                    >
                                      <button className="p-1 rounded hover-bg-soft transition-colors" title="删除">
                                        <Trash2 className="w-3 h-3" style={{ color: 'rgba(239,68,68,0.6)' }} />
                                      </button>
                                    </ConfirmTip>
                                  </div>
                                </div>
                              ))}
                              {/* Add model button — inside slot list for clarity */}
                              <button
                                onClick={() => openAddSlots(ag.key)}
                                className="w-full flex items-center justify-center gap-1.5 mt-1 py-1.5 rounded-md text-[11px] transition-colors hover-bg-soft"
                                style={{ color: 'var(--accent-primary)', border: '1px dashed var(--border-default)' }}
                              >
                                <Plus className="w-3 h-3" />
                                添加模型
                              </button>
                          </div>
                        </div>
                      ))
                    )}
                  </div>
                  {/* Full-width bottom bar — "完成" */}
                  <div className="flex-shrink-0 px-2 pb-2 pt-1">
                    <Button size="sm" className="w-full" onClick={exitManageMode}>完成</Button>
                  </div>
                </div>
              )}
            </div>
            <Button size="sm" variant="primary" onClick={() => { setHistoryOpen(false); handleNewBattle(); }}><Plus size={14} />新建对战</Button>
          </>
        )}
      />

      <div className="grid min-h-0 flex-1 grid-cols-1 gap-8 lg:grid-cols-[240px_minmax(0,1fr)]">
        <aside className={cn('min-h-0 flex-col gap-2 lg:flex', historyOpen ? 'flex' : 'hidden')}>
          <SearchField className="sm:w-full" value={historySearch} onChange={setHistorySearch} placeholder="搜索历史对战" />
        {/* History List */}
        <div className="min-h-0 flex-1 overflow-y-auto" style={{ overscrollBehavior: 'contain' }}>
          {historyLoading ? (
            <div className="flex items-center justify-center py-8">
              <MapSpinner size={16} color="var(--text-muted)" />
            </div>
          ) : filteredHistory.length === 0 ? (
            <div className="text-center py-8 text-[13px]" style={{ color: 'var(--text-muted)' }}>
              暂无对战记录
            </div>
          ) : (
            Array.from(groupedHistory.entries()).map(([dateLabel, items]) => (
              <div key={dateLabel} className="mb-3">
                <div className="px-3 py-1.5 text-[12px] text-token-muted">
                  {dateLabel}
                </div>
                {items.map((item) => (
                  <button
                    key={item.id}
                    onClick={() => { setHistoryOpen(false); handleLoadBattle(item.id); }}
                    className={cn(
                      'w-full text-left px-3 py-2.5 rounded-[10px] mb-0.5',
                      'transition-colors duration-150 group',
                      activeBattleId === item.id ? 'bg-token-nested' : 'hover-bg-soft'
                    )}
                  >
                    <div className="flex items-start gap-2">
                      <div className="flex-1 min-w-0">
                        <div className="text-[13px] leading-snug truncate" style={{ color: 'var(--text-primary)' }}>
                          {truncate(item.prompt, 30)}
                        </div>
                        <div className="text-[11px] mt-0.5 flex items-center gap-1" style={{ color: 'var(--text-muted)' }}>
                          <span>{item.responseCount} 个模型</span>
                          {item.hasAttachments && (
                            <ImageIcon className="w-3 h-3 ml-0.5"  />
                          )}
                          {item.revealed && (
                            <span
                              className="ml-1 text-[10px] px-1 py-0.5 rounded"
                              style={{ color: 'var(--accent-fg-success)' }}
                            >
                              已揭晓
                            </span>
                          )}
                        </div>
                      </div>
                    </div>
                  </button>
                ))}
              </div>
            ))
          )}
        </div>
        </aside>

        <div className={cn('min-h-0 min-w-0 flex-col gap-4 lg:flex', historyOpen ? 'hidden' : 'flex')}>
        <ArenaLineupNotice slots={slots} error={lineupError} checking={checkingLineup} onRefresh={() => void loadLineup()} onRepair={() => { enterManageMode(); setGroupDropdownOpen(true); }} />
        {!hasBattle ? (
          <div className="flex min-h-0 flex-1 flex-col items-center justify-center">
            <div className="w-full max-w-[760px]">
              <h2 className="mb-5 text-center text-[24px] font-semibold text-token-primary">想比较哪个问题？</h2>
              {lineupLoading ? (
                <MapSectionLoader text="正在加载阵容…" />
              ) : lineupError ? null : groups.length === 0 ? (
                <p className="mb-4 text-center text-[13px] text-token-muted">还没有阵容，先在右上角新建分组并添加模型。</p>
              ) : null}
              {composer}
              <p className="mt-3 text-center text-[12px] text-token-muted">可以拖入或粘贴文件，回车发送，Shift 加回车换行</p>
            </div>
          </div>
        ) : (
          <>
            <div className="flex shrink-0 items-start justify-between gap-3">
              <div className="min-w-0">
                <p className="line-clamp-2 text-[16px] font-semibold leading-6 text-token-primary" title={currentPrompt}>{currentPrompt}</p>
                {currentAttachments.length > 0 && (
                  <div className="mt-2 flex flex-wrap gap-1.5">
                    {currentAttachments.map((att) => (
                      <div key={att.attachmentId} className="h-10 w-10 overflow-hidden rounded bg-token-nested" title={att.fileName}>
                        {IMAGE_TYPES.has(att.mimeType)
                          ? <img src={att.url} alt={att.fileName} className="h-full w-full object-cover" />
                          : <div className="flex h-full w-full items-center justify-center"><FileText size={16} className="text-token-muted" /></div>}
                      </div>
                    ))}
                  </div>
                )}
              </div>
              {allDone && !isStreaming && (
                <Button size="sm" disabled={lineupBlocked || isStreaming} onClick={handleRetry} title="用同一个问题重新对战，每轮独立，不带上文">
                  <RefreshCw size={14} />再比一次
                </Button>
              )}
            </div>
            {/* Panels Row — horizontal scroll, each card 1/3 width, sorted by activity */}
            <div className="flex min-h-0 flex-1 gap-3 overflow-x-auto">
              {sortedPanels.map((panel) => {
                const info = revealedInfos.get(panel.slotId);
                const letter = getLabel(panel.labelIndex);
                const labelColor = info?.avatarColor ?? getLabelColor(panel.labelIndex);

                // Resolve model avatar for revealed state
                const avatarUrl = revealed && info
                  ? (getAvatarUrlByModelName(info.displayName) ?? getAvatarUrlByPlatformType(info.platformName))
                  : null;
                const isSvg = avatarUrl ? /\.svg(\?|#|$)/i.test(avatarUrl) : false;
                const justCompleted = justCompletedIds.has(panel.slotId);

                return (
                  <div
                    key={panel.slotId}
                    className="flex-shrink-0 flex flex-col overflow-hidden"
                    style={{ width: 'calc(33.333% - 8px)', minWidth: '320px' }}
                  >
                    <div
                      className={cn(
                        'flex h-full flex-col overflow-hidden rounded-[14px] bg-token-nested transition-transform duration-500',
                        revealAnimating && 'scale-[0.98]',
                        justCompleted && 'arena-panel-done-pulse'
                      )}
                    >
                      {/* Header */}
                      <div
                        className="flex items-center justify-between px-4 py-3 flex-shrink-0"
                      >
                        <div className="flex items-center gap-2.5">
                          {/* Avatar: model image on reveal, letter badge before reveal */}
                          {revealed && info && avatarUrl ? (
                            <div
                              className="w-7 h-7 rounded-full flex items-center justify-center overflow-hidden flex-shrink-0"
                              style={{ background: isSvg ? 'var(--bg-tertiary)' : 'transparent' }}
                            >
                              <img
                                src={avatarUrl}
                                alt={info.displayName}
                                className={isSvg ? 'w-4 h-4 object-contain' : 'w-full h-full object-cover'}
                                style={isSvg ? { filter: 'drop-shadow(0 1px 1px rgba(0,0,0,0.35))' } : undefined}
                              />
                            </div>
                          ) : (
                            <div
                              className="flex h-7 w-7 flex-shrink-0 items-center justify-center rounded-full text-[12px] font-semibold text-token-primary"
                              style={{ background: `${labelColor}33` }}
                            >
                              {letter}
                            </div>
                          )}
                          <div className="min-w-0">
                            <div
                              className="text-[13px] font-medium truncate text-token-primary"
                            >
                              {revealed && info ? info.displayName : panel.label}
                            </div>
                            {revealed && info && (
                              <div className="mt-0.5">
                                <PlatformLabel name={info.platformName} size="sm" showIcon={false} />
                              </div>
                            )}
                          </div>
                        </div>
                        <div className="flex items-center gap-2 flex-shrink-0">
                          {panel.status === 'streaming' && (
                            <MapSpinner size={14} color={labelColor} />
                          )}
                          {panel.status === 'done' && (
                            <div className="w-2 h-2 rounded-full" style={{ background: '#10b981' }} />
                          )}
                          {panel.status === 'error' && (
                            <div className="w-2 h-2 rounded-full" style={{ background: '#ef4444' }} />
                          )}
                          {(panel.status === 'done' || panel.status === 'error') && panel.totalMs != null && (
                            <span className="text-[10px] font-mono" style={{ color: 'var(--text-muted)' }}>
                              {(panel.totalMs / 1000).toFixed(1)}s
                            </span>
                          )}
                        </div>
                      </div>

                      {/* Body — internal scroll */}
                      <div
                        className="flex-1 overflow-y-auto min-h-0 px-5 py-4"
                        data-panel-body
                      >
                        {panel.status === 'waiting' ? (
                          <div className="flex items-center gap-2 py-8 justify-center">
                            <div className="flex gap-1">
                              <div className="w-1.5 h-1.5 rounded-full animate-bounce" style={{ background: 'var(--text-muted)', animationDelay: '0ms' }} />
                              <div className="w-1.5 h-1.5 rounded-full animate-bounce" style={{ background: 'var(--text-muted)', animationDelay: '150ms' }} />
                              <div className="w-1.5 h-1.5 rounded-full animate-bounce" style={{ background: 'var(--text-muted)', animationDelay: '300ms' }} />
                            </div>
                            <span className="text-[12px]" style={{ color: 'var(--text-muted)' }}>等待响应...</span>
                          </div>
                        ) : panel.status === 'error' ? (
                          <div className="py-4">
                            {panel.thinking && (
                              <ThinkingBlock thinking={panel.thinking} color={labelColor} />
                            )}
                            <div
                              className="text-[13px] px-3 py-2 rounded-lg break-all"
                              style={{ background: 'rgba(239,68,68,0.08)', color: 'var(--accent-fg-danger)' }}
                            >
                              {panel.errorMessage ?? '响应异常'}
                            </div>
                          </div>
                        ) : (
                          <div>
                            {/* Thinking block — collapsible */}
                            {panel.thinking && (
                              <ThinkingBlock thinking={panel.thinking} color={labelColor} streaming={panel.status === 'streaming' && !panel.text} />
                            )}
                            {/* Main content - 统一流式动效 (Blur focus) */}
                            <div className="arena-markdown text-[14px] leading-[1.75] break-words" style={{ color: 'var(--text-primary)' }}>
                              <StreamingText
                                text={panel.text}
                                streaming={panel.status === 'streaming'}
                                markdown
                                renderMarkdown={(c) => (
                                  <Markdown>{c}</Markdown>
                                )}
                              />
                            </div>
                          </div>
                        )}
                      </div>

                      {/* Footer — actions + metrics */}
                      {(panel.status === 'done' || panel.status === 'error') && (
                        <div
                          className="px-4 py-2 flex items-center flex-shrink-0"
                        >
                          {/* Metrics (visible after reveal) */}
                          {revealed && (
                            <div className="flex items-center gap-4 flex-1">
                              {panel.ttftMs != null && (
                                <div className="flex items-center gap-1 text-[11px]" style={{ color: 'var(--text-muted)' }}>
                                  <Clock className="w-3 h-3" />
                                  <span>TTFT: {panel.ttftMs}ms</span>
                                </div>
                              )}
                              {panel.totalMs != null && (
                                <div className="flex items-center gap-1 text-[11px]" style={{ color: 'var(--text-muted)' }}>
                                  <Clock className="w-3 h-3" />
                                  <span>总耗时: {(panel.totalMs / 1000).toFixed(1)}s</span>
                                </div>
                              )}
                            </div>
                          )}
                          {!revealed && <div className="flex-1" />}
                          {/* Copy & Download buttons — right-aligned */}
                          {panel.text && (
                            <div className="flex items-center gap-1">
                              <button
                                onClick={() => handleCopyPanel(panel)}
                                className="flex items-center gap-1 px-2 py-1 rounded-md text-[11px] transition-colors hover-bg-soft"
                                style={{ color: 'var(--text-muted)' }}
                                title="复制内容"
                              >
                                {copiedSlotId === panel.slotId
                                  ? <Check className="w-3 h-3" style={{ color: '#10b981' }} />
                                  : <Copy className="w-3 h-3" />}
                                复制
                              </button>
                              <button
                                onClick={() => handleDownloadPanel(panel)}
                                className="flex items-center gap-1 px-2 py-1 rounded-md text-[11px] transition-colors hover-bg-soft"
                                style={{ color: 'var(--text-muted)' }}
                                title="下载 Markdown"
                              >
                                <Download className="w-3 h-3" />
                                下载
                              </button>
                            </div>
                          )}
                        </div>
                      )}
                    </div>
                  </div>
                );
              })}
            </div>
            <div className="mx-auto w-full max-w-[900px] shrink-0">{composer}</div>
          </>
        )}
        </div>
      </div>

      {/* ===================== Group Create/Edit Dialog ===================== */}
      <Dialog
        open={groupDialogOpen}
        onOpenChange={setGroupDialogOpen}
        title={editingGroupId ? '编辑分组' : '新建分组'}
        content={
          <div className="space-y-4">
            {!editingGroupId && (
              <div>
                <label className="text-[12px] font-medium mb-1 block" style={{ color: 'var(--text-muted)' }}>
                  分组 Key <span style={{ color: 'rgba(239,68,68,0.8)' }}>*</span>
                </label>
                <input
                  type="text"
                  value={groupForm.key}
                  onChange={(e) => setGroupForm((f) => ({ ...f, key: e.target.value }))}
                  placeholder="如 global-frontier"
                  className="toolbar-fill h-9 w-full px-3 text-[13px] text-token-primary"
                />
              </div>
            )}
            <div>
              <label className="text-[12px] font-medium mb-1 block" style={{ color: 'var(--text-muted)' }}>
                分组名称 <span style={{ color: 'rgba(239,68,68,0.8)' }}>*</span>
              </label>
              <input
                type="text"
                value={groupForm.name}
                onChange={(e) => setGroupForm((f) => ({ ...f, name: e.target.value }))}
                placeholder="如 世界顶尖"
                className="toolbar-fill h-9 w-full px-3 text-[13px] text-token-primary"
              />
            </div>
            <div>
              <label className="text-[12px] font-medium mb-1 block" style={{ color: 'var(--text-muted)' }}>描述</label>
              <input
                type="text"
                value={groupForm.description}
                onChange={(e) => setGroupForm((f) => ({ ...f, description: e.target.value }))}
                placeholder="可选"
                className="toolbar-fill h-9 w-full px-3 text-[13px] text-token-primary"
              />
            </div>
            <div className="flex justify-end gap-2 pt-2">
              <Button variant="secondary" size="sm" onClick={() => setGroupDialogOpen(false)}>取消</Button>
              <Button variant="primary" size="sm" onClick={handleSaveGroup} disabled={groupSaving}>
                {groupSaving ? <MapSpinner size={14} /> : null}
                {editingGroupId ? '保存' : '创建'}
              </Button>
            </div>
          </div>
        }
      />

      {/* ===================== Model Picker Dialog ===================== */}
      <ArenaModelPickerDialog open={modelPickerOpen} onOpenChange={setModelPickerOpen}
        group={adminGroups.find(group => group.key === modelPickerTargetGroup)} repairingSlot={repairingSlot}
        onSaved={async () => { await loadAdminGroups(); await loadLineup(); }} />

    </div>
  );
}
