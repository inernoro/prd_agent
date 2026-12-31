import { SurfaceCard } from '@/components/layout/SurfaceCard';
import { marked } from 'marked';
import { useEffect, useId, useMemo, useRef, useState, type CSSProperties, type ReactNode } from 'react';
import {
  Activity,
  AlertOctagon,
  AlertTriangle,
  Archive,
  ArrowLeft,
  ArrowUpDown,
  ArrowUpRight,
  Bell,
  BookOpen,
  Bot,
  Box,
  Bug,
  Building2,
  Camera,
  Check,
  ChevronDown,
  ChevronLeft,
  ChevronRight,
  CircleAlert,
  CircleDollarSign,
  Clock,
  Code2,
  Columns2,
  Contrast,
  Copy,
  FileClock,
  FileText,
  FolderGit2,
  Gauge,
  GitBranch,
  GitCompare,
  Github,
  Headphones,
  HelpCircle,
  Home,
  Info,
  KeyRound,
  Layers,
  Layers3,
  LayoutDashboard,
  LayoutGrid,
  List,
  Lock,
  LogOut,
  Maximize2,
  MessageSquare,
  Minus,
  Moon,
  MoreHorizontal,
  Package,
  PanelLeftClose,
  Play,
  Plus,
  QrCode,
  RefreshCw,
  Rows3,
  Search,
  SearchCode,
  Server,
  Settings,
  ShieldCheck,
  SlidersHorizontal,
  SquareTerminal,
  Sun,
  Tags,
  Target,
  Terminal,
  Trash2,
  Upload,
  User,
  WifiOff,
  X,
  Zap,
} from 'lucide-react';
import { Link, useSearchParams } from 'react-router-dom';
import { useCardGroupOrigin, useSurfaceNavigate as useNavigate } from '@/components/layout/RouteMotion';
import { CdsGem } from '@/components/brand/CdsGem';
import { AnchoredPopover } from '@/components/ui/anchored-popover';
import { Dialog, DialogContent, DialogDescription, DialogTitle } from '@/components/ui/dialog';
import { apiRequest } from '@/lib/api';
import { applyThemeMode } from '@/lib/theme';
import type {
  DesignEntry,
  DesignFramework as Framework,
  DesignMaterial,
  DesignMaterialKey,
  DesignWorkspace,
  FrameworkRevision,
} from '../../../../src/shared/design-workspace';
import { adoptedFrameworkVersion } from '../../../../src/shared/design-workspace';
import { designFrameworkRules } from '../../../../src/shared/design-framework-rules';
import {
  BUILTIN_FRAMEWORK_PROFILES,
  DEFAULT_ACTIVE_GOVERNANCE_TIER,
  ECOSYSTEM_SYNERGY_ROWS,
  GOVERNANCE_TIERS,
  PRIMARY_SYSTEM_FRAMEWORK_IDS,
  resolveFrameworkProfile,
  resolveFrameworkProfileById,
  type ArtboardStickyBrief,
  type ColorSwatchSpec,
  type ComponentSpecimenCategory,
  type ComponentSpecimenSpec,
  type CustomFrameworkBoard,
  type CustomFrameworkSection,
  type DesignFrameworkGovernance,
  type DesignFrameworkProfile,
  type FrameworkProposalItem,
  type GovernanceTierId,
  type ModuleGovernanceBinding,
  type StateSpecimenSpec,
} from '../../../../src/shared/design-framework-profile';
import { CDS_LIVE_SHOTS } from '../../../../src/shared/cds-live-shots';
import { designDate, designPath, designStatus, latestDesign, materialNames, statusNames, type DesignCommand } from './design-ui';
import { describeDesignValue } from './design-structure';
import { ReadableNotes } from './DesignMarkdown';
import { adoptionPath, FrameworkAdoption, FrameworkCopyLink } from './FrameworkAdoption';
import { COMMERCIAL_COMPONENT_DEFS, CommercialUiCatalog } from './CommercialUiCatalog';
import { charterOf, colorsOf, FrameworkBadge, FrameworkStatus, frameworkTabs, frameworkUses, typeOf } from './DesignFrameworkCards';
import './design-framework-v2.css';
export { charterOf, FrameworkBadge, FrameworkPreview, FrameworkStatus, frameworkTabs, frameworkUses } from './DesignFrameworkCards';

export type FrameworkTab = (typeof frameworkTabs)[number] | `custom-${string}`;

const PRIMARY_TABS: Array<{
  id: (typeof frameworkTabs)[number];
  group: 'spec' | 'gov';
  label: string;
}> = [
  { id: 'overview', group: 'spec', label: '初衷与范围' },
  { id: 'principles', group: 'spec', label: '交互原则' },
  { id: 'tokens', group: 'spec', label: '设计规范' },
  { id: 'components', group: 'spec', label: '组件' },
  { id: 'states', group: 'spec', label: '通用状态' },
  { id: 'adoption', group: 'gov', label: '采用与绑定' },
  { id: 'history', group: 'gov', label: '提议与版本' },
];

const diffDecision = { framework: '进入公共框架', module: '留在模块规则', pending: '待实现方确认' } as const;

export function GovernanceTierBadge({ tier }: { tier: GovernanceTierId }) {
  const spec = GOVERNANCE_TIERS.find(row => row.id === tier) ?? GOVERNANCE_TIERS[2];
  return (
    <span className="fw2-tier-badge" data-tier={spec.id} title={spec.tagline}>
      {spec.name}
    </span>
  );
}

function useDocumentTheme(): 'light' | 'dark' {
  const [docTheme, setDocTheme] = useState<'light' | 'dark'>(() =>
    typeof document !== 'undefined' && document.documentElement.dataset.theme === 'dark' ? 'dark' : 'light',
  );
  useEffect(() => {
    if (typeof document === 'undefined' || typeof MutationObserver === 'undefined') return;
    const sync = () => {
      setDocTheme(document.documentElement.dataset.theme === 'dark' ? 'dark' : 'light');
    };
    sync();
    const obs = new MutationObserver(sync);
    obs.observe(document.documentElement, { attributes: true, attributeFilter: ['data-theme'] });
    return () => obs.disconnect();
  }, []);
  return docTheme;
}

function ConstraintTriggerButton({
  activeTier,
  testId,
  compact,
  onClick,
}: {
  activeTier: GovernanceTierId;
  testId: string;
  compact?: boolean;
  onClick: () => void;
}) {
  const spec = GOVERNANCE_TIERS.find(t => t.id === activeTier) ?? GOVERNANCE_TIERS[2];
  if (compact) {
    return (
      <button
        type="button"
        className="fw2-constraint-btn"
        data-compact="true"
        data-tier={spec.id}
        data-testid={testId}
        title={`约束机制 · 当前【${spec.name}】`}
        onClick={onClick}
      >
        <span className="fw2-tier-dot" data-tier={spec.id} aria-hidden="true" />
        <span>约束 · {spec.name}</span>
      </button>
    );
  }
  return (
    <button type="button" className="fw2-constraint-btn" data-tier={spec.id} data-testid={testId} onClick={onClick}>
      <ShieldCheck size={14} />
      <span>约束机制 · 当前【{spec.name}】</span>
    </button>
  );
}

function tokenEntries(value: unknown): Array<[string, string | number]> {
  return Object.entries(value && typeof value === 'object' && !Array.isArray(value) ? value : {}).filter(
    (entry): entry is [string, string | number] =>
      typeof entry[1] === 'string' || (typeof entry[1] === 'number' && Number.isFinite(entry[1])),
  );
}

export function FrameworkOverview({
  material,
  used,
  revision,
  outdated = 0,
}: {
  material: DesignMaterial;
  used: number;
  revision?: FrameworkRevision;
  outdated?: number;
}) {
  const charter = charterOf(revision);
  const colors = colorsOf(material);
  const sizes = typeOf(material);
  const rules = designFrameworkRules(material.rules ?? '').size;
  return (
    <div className="dw-framework-overview">
      {!!colors.length && (
        <div className="dw-framework-swatches" aria-label="框架配色">
          {colors.slice(0, 8).map(color => (
            <span key={color.name} title={color.name} style={{ backgroundColor: color.light }} />
          ))}
        </div>
      )}
      <div className="dw-framework-properties">
        {!!sizes.length && (
          <span>
            <strong>Aa</strong> {sizes.slice(0, 3).map(row => row.size).join(' · ')}
          </span>
        )}
        {!!rules && <small>{rules} 条规则</small>}
      </div>
      {charter ? <p className="dw-fw-intent">{charter.intent}</p> : <p className="dw-fw-intent dw-muted">完整包含实时截图首页与四大规范画板</p>}
      {charter && <small className="dw-fw-scope">{[charter.scope.system, charter.scope.modules.join('、')].filter(Boolean).join(' · ')}</small>}
      <small>{[`${used} 份稿件使用`, outdated ? `${outdated} 份可升级` : ''].filter(Boolean).join(' · ')}</small>
    </div>
  );
}

function hasEmbeddedProfile(revision?: FrameworkRevision): boolean {
  const raw = revision?.material?.tokens?.profile;
  return Boolean(raw && typeof raw === 'object' && !Array.isArray(raw));
}

function hasRawMaterialWithoutProfile(revision?: FrameworkRevision): boolean {
  if (!revision || hasEmbeddedProfile(revision)) return false;
  const m = revision.material;
  if (!m) return false;
  return Boolean(
    (typeof m.rules === 'string' && m.rules.trim()) ||
      (typeof m.components === 'string' && m.components.trim()) ||
      (typeof m.skeleton === 'string' && m.skeleton.trim()) ||
      (m.tokens && Object.keys(m.tokens).length > 0),
  );
}

export function deriveLiveProjectBindings(
  workspace: DesignWorkspace | undefined,
  savedBindings: readonly ModuleGovernanceBinding[],
  activeTier: GovernanceTierId,
): ModuleGovernanceBinding[] {
  if (!workspace) return [...savedBindings];

  const savedById = new Map<string, ModuleGovernanceBinding>();
  const savedByDesignId = new Map<string, ModuleGovernanceBinding>();
  for (const row of savedBindings) {
    savedById.set(row.id, row);
    if (row.designId) savedByDesignId.set(row.designId, row);
  }
  const consumedIds = new Set<string>();
  const result: ModuleGovernanceBinding[] = [];

  const tierMeta = GOVERNANCE_TIERS.find(item => item.id === activeTier) ?? GOVERNANCE_TIERS[2];
  for (const sys of workspace.systems ?? []) {
    for (const mod of sys.modules ?? []) {
      const fwId = mod.framework ?? sys.framework;
      const id = `bind-mod-${sys.id}-${mod.id}`;
      const saved = savedById.get(id);
      if (saved) consumedIds.add(saved.id);
      if (!fwId) continue;
      const fw = workspace.frameworks.find(f => f.id === fwId);
      const fwVer = adoptedFrameworkVersion(fw) ?? fw?.versions.at(-1)?.version ?? 1;
      const tier = saved?.tier ?? activeTier;
      result.push({
        id,
        targetType: '模块',
        systemLabel: sys.name,
        moduleName: `${sys.name} / ${mod.name}`,
        title: mod.note ?? `${mod.name} 模块默认框架绑定`,
        versionLabel: `默认 v${fwVer}`,
        tier,
        primaryFramework: fwId,
        primaryVersion: fwVer,
        parallelFrameworks: tier === 'loose' ? (saved?.parallelFrameworks ?? []).filter(pf => pf !== fwId) : [],
        supplements: tier === 'strict' ? [] : (saved?.supplements ?? []),
        ...(tier === 'loose' && saved?.refactorScope ? { refactorScope: saved.refactorScope } : {}),
        gateSummary: saved?.gateSummary ?? `跟随工作区默认【${tierMeta.name}】约束`,
        updatedAt: saved?.updatedAt ?? '项目配置',
        owner: saved?.owner ?? sys.name,
      });
    }
  }

  for (const entry of workspace.designs ?? []) {
    const id = `bind-dsn-${entry.id}`;
    const saved = savedById.get(id) ?? savedByDesignId.get(entry.id);
    if (saved) consumedIds.add(saved.id);
    const latest = latestDesign(entry);
    const frozenVer = entry.versions.find(row => row.version === entry.frozen);
    const ver = latest.framework ? latest : frozenVer?.framework ? frozenVer : undefined;
    if (!ver?.framework) continue;
    const fwId = ver.framework;
    const fwVer = ver.frameworkVersion ?? 1;
    const tier = saved?.tier ?? activeTier;
    result.push({
      id: saved?.id ?? id,
      targetType: '稿件',
      systemLabel: entry.scope?.systemId ?? workspace.projectId,
      moduleName: entry.scope ? `${entry.scope.systemId} / ${entry.scope.moduleId}` : ver.group ?? ver.title,
      title: ver.title,
      designId: entry.id,
      versionLabel: entry.frozen === ver.version ? `V${ver.version} · 实施基线` : `V${ver.version}`,
      tier,
      primaryFramework: fwId,
      primaryVersion: fwVer,
      parallelFrameworks: tier === 'loose' ? (saved?.parallelFrameworks ?? []).filter(pf => pf !== fwId) : [],
      supplements: tier === 'strict' ? [] : (saved?.supplements ?? []),
      ...(tier === 'loose' && saved?.refactorScope ? { refactorScope: saved.refactorScope } : {}),
      gateSummary: saved?.gateSummary ?? `绑定 ${fwId} v${fwVer}`,
      updatedAt: saved?.updatedAt ?? designDate(ver.createdAt),
      owner: saved?.owner ?? ver.publisher.label,
    });
  }

  for (const row of savedBindings) {
    if (consumedIds.has(row.id)) continue;
    if (row.id.startsWith('bind-mod-') || row.id.startsWith('bind-dsn-') || row.designId) continue;
    result.push(row);
  }

  return result;
}

export async function runGuardedFrameworkCommand(
  command: DesignCommand | undefined,
  workspace: DesignWorkspace | undefined,
  type: string,
  fields: Record<string, unknown>,
): Promise<boolean> {
  if (!command) return true;
  if (workspace && !workspace.permissions.write) return false;
  return Boolean(await command(type, fields));
}

function useGovernanceState(
  workspace?: DesignWorkspace,
  command?: DesignCommand,
) {
  const remote = workspace?.frameworkGovernance;
  const [localGov, setLocalGov] = useState<DesignFrameworkGovernance>(() => ({
    activeTier: remote?.activeTier ?? DEFAULT_ACTIVE_GOVERNANCE_TIER,
    bindings: remote?.bindings ?? [],
    proposals: remote?.proposals ?? [],
  }));

  useEffect(() => {
    if (!remote) return;
    setLocalGov({
      activeTier: remote.activeTier,
      bindings: remote.bindings,
      proposals: remote.proposals,
    });
  }, [remote]);

  const setActiveTier = async (tier: GovernanceTierId): Promise<boolean> => {
    const ok = await runGuardedFrameworkCommand(command, workspace, 'framework.governance.tier', {
      tier,
      bindingId: 'bind-framework-studio',
    });
    if (!ok) return false;
    const tierMeta = GOVERNANCE_TIERS.find(item => item.id === tier) ?? GOVERNANCE_TIERS[2];
    setLocalGov(prev => ({
      ...prev,
      activeTier: tier,
      bindings: prev.bindings.map(b =>
        b.id === 'bind-framework-studio'
          ? {
              ...b,
              tier,
              parallelFrameworks: tier === 'loose' ? b.parallelFrameworks : [],
              gateSummary: `当前【${tierMeta.name}】模式 · ${tierMeta.gatePolicy}`,
              updatedAt: '刚刚',
            }
          : b,
      ),
    }));
    return true;
  };

  const saveBinding = async (updated: ModuleGovernanceBinding): Promise<boolean> => {
    const ok = await runGuardedFrameworkCommand(command, workspace, 'framework.governance.bind', {
      id: updated.id,
      targetType: updated.targetType,
      systemLabel: updated.systemLabel,
      moduleName: updated.moduleName,
      title: updated.title,
      ...(updated.designId ? { designId: updated.designId } : {}),
      versionLabel: updated.versionLabel,
      tier: updated.tier,
      primaryFramework: updated.primaryFramework,
      primaryVersion: updated.primaryVersion,
      parallelFrameworks: updated.parallelFrameworks,
      supplements: updated.supplements,
      ...(updated.refactorScope ? { refactorScope: updated.refactorScope } : {}),
      gateSummary: updated.gateSummary,
    });
    if (!ok) return false;
    setLocalGov(prev => ({
      ...prev,
      bindings: prev.bindings.some(b => b.id === updated.id)
        ? prev.bindings.map(b => (b.id === updated.id ? updated : b))
        : [updated, ...prev.bindings],
    }));
    return true;
  };

  const createProposal = async (input: {
    frameworkId: string;
    pillar: string;
    title: string;
    fromDesign: string;
    targetVersion: string;
    summary: string;
    customBoard?: CustomFrameworkBoard;
  }): Promise<boolean> => {
    const ok = await runGuardedFrameworkCommand(command, workspace, 'framework.proposal.create', {
      frameworkId: input.frameworkId,
      pillar: input.pillar,
      title: input.title,
      fromDesign: input.fromDesign,
      fromTier: 'strict',
      targetVersion: input.targetVersion,
      summary: input.summary,
      ...(input.customBoard ? { customBoard: input.customBoard } : {}),
    });
    if (!ok) return false;
    const created: FrameworkProposalItem = {
      id: `FWP-${101 + localGov.proposals.length}`,
      frameworkId: input.frameworkId,
      pillar: input.pillar,
      title: input.title,
      fromDesign: input.fromDesign,
      fromTier: 'strict',
      author: '当前成员',
      createdAt: '刚刚',
      status: 'pending',
      targetVersion: input.targetVersion,
      summary: input.summary,
      ...(input.customBoard ? { customBoard: input.customBoard } : {}),
    };
    setLocalGov(prev => ({
      ...prev,
      proposals: [created, ...prev.proposals],
    }));
    return true;
  };

  const acceptProposal = async (proposalId: string): Promise<boolean> => {
    const ok = await runGuardedFrameworkCommand(command, workspace, 'framework.proposal.status', {
      proposalId,
      status: 'accepted',
    });
    if (!ok) return false;
    setLocalGov(prev => ({
      ...prev,
      proposals: prev.proposals.map(p => (p.id === proposalId ? { ...p, status: 'accepted' } : p)),
    }));
    return true;
  };

  const effectiveBindings = useMemo(
    () => deriveLiveProjectBindings(workspace, localGov.bindings, localGov.activeTier),
    [workspace, localGov.bindings, localGov.activeTier],
  );

  return {
    activeTier: localGov.activeTier,
    bindings: effectiveBindings,
    proposals: localGov.proposals,
    setActiveTier,
    saveBinding,
    createProposal,
    acceptProposal,
  };
}

/* 标准小节显式豁免说明条（特殊框架自定义权限：允许声明某标准小节不适用并展示原因） */
function SectionExemptionBanner({
  sectionKey,
  label,
  disabledSections,
}: {
  sectionKey: string;
  label: string;
  disabledSections?: Record<string, string>;
}) {
  const reason = disabledSections?.[sectionKey];
  if (!reason) return null;
  return (
    <div className="fw2-exempt-banner" data-testid={`exempt-section-${sectionKey}`}>
      <div>
        <strong>特殊框架自定义豁免（{label}）：</strong>
        <span>{reason}</span>
      </div>
      <span className="fw2-chip">显式豁免 · 免填假数据</span>
    </div>
  );
}

/* ============================================================================
 * 按框架提取真实品牌色与纸面标本令牌（彻底消除所有框架串成 CDS 橙色与暗灰底的问题）
 * ============================================================================ */
function isMobileFramework(profile: DesignFrameworkProfile): boolean {
  if (profile.systemKey === 'mobile') return true;
  if (profile.systemKey === 'cds' || profile.systemKey === 'map' || profile.systemKey === 'llmgw') return false;
  const env = `${profile.targetEnv ?? ''} ${profile.id}`;
  return !/1440|桌面|desktop/i.test(env) && /375|mobile|移动|手机|PDA/i.test(env);
}

function frameworkBrandStyle(profile: DesignFrameworkProfile): CSSProperties {
  const brandPrimary = profile.palettes.primary.filter(sw => !/^--primary-foreground$/i.test(sw.cssVar));
  const p0 = brandPrimary[0]?.lightHex || profile.livePreview.accentHex;
  const p1 = brandPrimary[1]?.lightHex || p0;
  const p2 = brandPrimary[2]?.lightHex || profile.livePreview.accentHex || p0;
  const p3 = brandPrimary[3]?.lightHex || brandPrimary[0]?.softLightHex;
  const stageNeutral = profile.palettes.neutral.filter(sw => !/^--(?:primary-foreground|status-ink)$/i.test(sw.cssVar));
  const pickNeutral = (patterns: readonly RegExp[], fallbackIdx: number) => {
    for (const pattern of patterns) {
      const hit = stageNeutral.find(sw => pattern.test(sw.cssVar));
      if (hit) return hit.lightHex;
    }
    return stageNeutral[fallbackIdx]?.lightHex;
  };
  const n0 = pickNeutral([/^--(?:surface-base|bg-base|background)$/i], 0);
  const n1 = pickNeutral([/^--(?:surface-raised|bg-card|card)$/i], 1);
  const n2 = pickNeutral([/^--(?:hairline|border-faint|border)$/i], 2);
  const n3 = pickNeutral([/^--(?:hairline-strong|border-subtle|surface-sunken)$/i], 3);
  const n4 = pickNeutral([/^--(?:foreground|text-primary)$/i], 4);
  const n5 = pickNeutral([/^--(?:dw-muted|text-secondary)$/i, /^--muted-foreground$/i], 5);
  const n6 = pickNeutral([/^--(?:foreground-muted|text-muted)$/i, /^--muted-foreground$/i], 6);
  const sOk = profile.palettes.semantic.find(sw => /^--(?:ok|success)/i.test(sw.cssVar))?.lightHex ?? profile.palettes.semantic[0]?.lightHex;
  const sWarn = profile.palettes.semantic.find(sw => /^--(?:warn|warning)/i.test(sw.cssVar))?.lightHex ?? profile.palettes.semantic[1]?.lightHex;
  const sDanger = profile.palettes.semantic.find(sw => /^--(?:bad|danger|destructive|error)/i.test(sw.cssVar))?.lightHex ?? profile.palettes.semantic[2]?.lightHex;
  const onBrand = profile.systemKey === 'cds' ? 'rgb(16, 19, 25)' : 'rgb(255, 255, 255)';

  return {
    ...(p0 ? { '--fw-brand': p0 } : {}),
    ...(p1 ? { '--fw-brand-active': p1 } : {}),
    ...(p3 ? { '--fw-brand-soft': p3 } : {}),
    ...(p2 ? { '--fw-accent': p2 } : {}),
    '--fw-on-brand': onBrand,
    ...(n0 ? { '--fw-stage-bg': n0 } : {}),
    ...(n1 ? { '--fw-stage-card': n1 } : {}),
    ...(n2 ? { '--fw-stage-line': n2 } : {}),
    ...(n3 ? { '--fw-stage-line-strong': n3 } : {}),
    ...(n4 ? { '--fw-stage-ink': n4 } : {}),
    ...(n5 ? { '--fw-stage-sub': n5 } : {}),
    ...(n6 ? { '--fw-stage-muted': n6 } : {}),
    ...(sOk ? { '--fw-ok': sOk } : {}),
    ...(sWarn ? { '--fw-warn': sWarn } : {}),
    ...(sDanger ? { '--fw-danger': sDanger } : {}),
  } as CSSProperties;
}

function CdsTechGlyph({ kind }: { kind: string }) {
  switch (kind) {
    case 'dotnet':
      return (
        <svg viewBox="0 0 24 24" className="fw2-cds-tech-svg" aria-hidden="true">
          <circle cx="5.2" cy="15.8" r="1.9" fill="rgb(19, 132, 200)" />
          <path d="M9.4 17.5V7.2h2.2l4.8 6.8V7.2h2.2v10.3h-2.1l-4.9-6.9v6.9H9.4Z" fill="rgb(19, 132, 200)" />
        </svg>
      );
    case 'node':
      return (
        <svg viewBox="0 0 24 24" className="fw2-cds-tech-svg" aria-hidden="true">
          <path d="M12 2.4 20.3 7.2v9.6L12 21.6 3.7 16.8V7.2L12 2.4Z" fill="rgb(83, 158, 67)" />
          <path d="M9.3 15.2V8.8h1.7l3.7 4.5V8.8h1.6v6.4h-1.6l-3.8-4.6v4.6H9.3Z" fill="rgb(255, 255, 255)" opacity="0.92" />
        </svg>
      );
    case 'mongo':
      return (
        <svg viewBox="0 0 24 24" className="fw2-cds-tech-svg" aria-hidden="true">
          <path d="M12 2.5c3.5 3.6 5.2 7 5.2 10.6 0 3.3-2 5.9-4.7 7.1l-.5 1.8-.5-1.8C8.8 19 6.8 16.4 6.8 13.1 6.8 9.5 8.5 6.1 12 2.5Z" fill="rgb(71, 162, 72)" />
          <path d="M12 4.4v15.4" stroke="rgb(184, 230, 180)" strokeWidth="1.2" />
        </svg>
      );
    case 'redis':
      return (
        <svg viewBox="0 0 24 24" className="fw2-cds-tech-svg" aria-hidden="true">
          <path d="M12 13.8 3.2 17l8.8 3.5L20.8 17 12 13.8Z" fill="rgb(164, 30, 22)" />
          <path d="M12 9.4 3.2 12.6 12 16l8.8-3.4L12 9.4Z" fill="rgb(196, 36, 26)" />
          <path d="M12 4.8 3.2 8l8.8 3.4L20.8 8 12 4.8Z" fill="rgb(220, 56, 44)" />
        </svg>
      );
    case 'python':
      return (
        <svg viewBox="0 0 24 24" className="fw2-cds-tech-svg" aria-hidden="true">
          <path d="M11.8 3c-3.8 0-3.6 1.7-3.6 1.7v2h3.7v.7H6.6S3.8 7.1 3.8 11c0 3.9 2.4 3.8 2.4 3.8h1.5v-2.1s-.1-2.4 2.4-2.4h3.9s2.2 0 2.2-2.1V4.9S16.5 3 11.8 3Z" fill="rgb(55, 118, 171)" />
          <path d="M12.2 21c3.8 0 3.6-1.7 3.6-1.7v-2h-3.7v-.7h5.3s2.8.3 2.8-3.6c0-3.9-2.4-3.8-2.4-3.8h-1.5v2.1s.1 2.4-2.4 2.4h-3.9s-2.2 0-2.2 2.1v3.3S7.5 21 12.2 21Z" fill="rgb(255, 202, 40)" />
        </svg>
      );
    case 'postgres':
      return (
        <svg viewBox="0 0 24 24" className="fw2-cds-tech-svg" aria-hidden="true">
          <rect x="3.5" y="3.5" width="17" height="17" rx="4.5" fill="rgb(51, 103, 145)" />
          <path d="M8.5 16.5V7.8h3.7c2 0 3.3 1.1 3.3 2.8 0 1.8-1.3 2.9-3.3 2.9h-1.7v3H8.5Zm2-4.7h1.5c.9 0 1.5-.4 1.5-1.2 0-.7-.6-1.1-1.5-1.1h-1.5v2.3Z" fill="rgb(255, 255, 255)" />
        </svg>
      );
    case 'java':
      return (
        <svg viewBox="0 0 24 24" className="fw2-cds-tech-svg" aria-hidden="true">
          <path d="M13.2 4.2c1.2 1.5-1.5 2.7-1.1 4.2.3 1 1.8 1.5 1.1 2.9-.8-.6-2.3-1.3-2-2.7.2-1.2 2.1-2.2 2-4.4Z" fill="rgb(231, 111, 0)" />
          <path d="M7.2 13.5h9.2c0 2.3-1.8 3.8-4.6 3.8s-4.6-1.5-4.6-3.8Z" fill="rgb(83, 130, 161)" />
          <path d="M6 19.1h11.6" stroke="rgb(83, 130, 161)" strokeWidth="1.6" strokeLinecap="round" />
        </svg>
      );
    case 'mysql':
      return (
        <svg viewBox="0 0 24 24" className="fw2-cds-tech-svg" aria-hidden="true">
          <path
            d="M5.5 17.4c.7-5.3 4.1-10.2 9.8-11.8-1.3 2.6-1.4 5-.2 7.2 1.5.5 2.8 1.4 3.6 2.8-2.5-.4-4.3.2-5.5 1.8-1.6-1.8-4.2-2-7.7 0Z"
            fill="rgb(0, 117, 143)"
          />
          <circle cx="13.2" cy="9.4" r="0.8" fill="rgb(255, 255, 255)" />
        </svg>
      );
    case 'rabbit':
      return (
        <svg viewBox="0 0 24 24" className="fw2-cds-tech-svg" aria-hidden="true">
          <path d="M5 4.5h3.5v5.2h2.2V4.5h3.5v5.2H19v9.8H5V4.5Z" fill="rgb(255, 102, 0)" />
          <rect x="13.5" y="13" width="2.6" height="2.6" rx="0.6" fill="rgb(255, 255, 255)" />
        </svg>
      );
    default:
      return <Box className="fw2-cds-tech-svg" style={{ color: 'hsl(var(--muted-foreground))' }} />;
  }
}

function FrameworkBrandEmblem({
  systemKey,
  brandHex,
  accentHex,
  size = 24,
}: {
  systemKey: DesignFrameworkProfile['systemKey'];
  brandHex: string;
  accentHex: string;
  size?: number;
}) {
  if (systemKey === 'cds') {
    const remSize = `${(size / 16).toFixed(4)}rem`;
    return <CdsGem mode="brand" detail="simple" style={{ width: remSize, height: remSize }} aria-hidden />;
  }
  if (systemKey === 'mobile') {
    return (
      <svg width={size} height={size} viewBox="0 0 32 32" fill="none" aria-hidden="true">
        <rect x="2" y="2" width="28" height="28" rx="8" fill={brandHex} />
        <rect x="16" y="6.5" width="13.4" height="13.4" rx="3.2" transform="rotate(45 16 6.5)" fill="rgb(255, 255, 255)" />
        <rect x="13.2" y="13.2" width="5.6" height="5.6" rx="1.4" fill={brandHex} />
        <circle cx="23.5" cy="23.5" r="2.6" fill={accentHex} />
      </svg>
    );
  }
  if (systemKey === 'map') {
    /* 对齐 prd-admin/src/components/ui/MapBrandMark.tsx 真实折叠地图 M 字形 */
    return (
      <svg width={size} height={size} viewBox="0 0 32 32" fill={brandHex} aria-hidden="true" style={{ flexShrink: 0 }}>
        <path d="m10 12.6 6 6.2v6.6l-6-6.2ZM22 12.6l-6 6.2v6.6l6-6.2Z" opacity="0.5" />
        <path d="M5 7.4 10 12.8v12.8H5ZM27 7.4 22 12.8v12.8h5Z" stroke={brandHex} strokeWidth="1.8" strokeLinejoin="round" />
      </svg>
    );
  }
  if (systemKey === 'llmgw') {
    const remSize = `${(size / 16).toFixed(4)}rem`;
    return (
      <span
        className="fw2-lg-brand-mark"
        style={{ width: remSize, height: remSize, color: brandHex }}
        aria-hidden="true"
      >
        <Activity size={Math.max(12, Math.round(size * 0.62))} />
      </span>
    );
  }
  return (
    <svg width={size} height={size} viewBox="0 0 32 32" fill="none" aria-hidden="true">
      <rect x="2" y="2" width="28" height="28" rx="8" fill={brandHex} />
      <circle cx="16" cy="16" r="7.5" stroke="rgb(255,255,255)" strokeWidth="2.2" />
      <circle cx="16" cy="16" r="2.8" fill={accentHex} />
    </svg>
  );
}

/* ============================================================================
 * 1:1 真实源码同源系统外壳舞台（CDS 正式 AppShell / MAP 纸感 AppShell / LLMGW ConsoleLayout / 移动端三联真机）
 * ============================================================================ */
function LiveSystemShellSnapshot({
  profile,
  compact,
  activePin,
  stageTheme = 'light',
  onToggleStageTheme,
}: {
  profile: DesignFrameworkProfile;
  compact?: boolean;
  activePin?: string;
  stageTheme?: 'light' | 'dark';
  onToggleStageTheme?: () => void;
}) {
  const p = profile.livePreview;
  const mobile = isMobileFramework(profile);
  const isCds = profile.systemKey === 'cds' || p.kind === 'cds-real' || profile.id === 'FW-CDS-UI';
  const isMap = profile.systemKey === 'map' || p.kind === 'map-paper' || profile.id === 'FW-MAP-ADMIN';
  const isLlmgw = profile.systemKey === 'llmgw' || p.kind === 'llmgw-telemetry' || profile.id === 'FW-LLMGW';
  const [heroQty, setHeroQty] = useState(11800);
  const [cdsActiveNav, setCdsActiveNav] = useState('项目');

  if (compact) {
    return (
      <div
        className="fw2-shell-mockup fw2-shell-mockup--compact"
        data-sys={isCds ? 'cds' : isMap ? 'map' : isLlmgw ? 'llmgw' : mobile ? 'mobile' : 'custom'}
        style={isCds || isMap || isLlmgw || mobile ? frameworkBrandStyle(profile) : undefined}
        aria-label={`${profile.systemName} 实时外壳快照`}
      >
        {mobile ? (
          <div
            className="fw2-mobile-compact-stage"
            style={{
              display: 'grid',
              gridTemplateColumns: 'repeat(2, minmax(0, 1fr))',
              gap: '0.5rem',
              padding: '0.625rem',
              background: 'var(--fw-stage-bg)',
              color: 'var(--fw-stage-ink)',
            }}
          >
            <div className="fw2-device-card" style={{ padding: '0.4375rem 0.5rem' }}>
              <div className="fw2-btn-row" style={{ justifyContent: 'space-between' }}>
                <strong style={{ fontSize: '0.75rem' }}>{p.topBarBreadcrumb}</strong>
                <span className="fw2-stag" data-tone="info">
                  375 × 812
                </span>
              </div>
              <div style={{ fontWeight: 700, color: 'var(--fw-brand)', fontSize: '0.875rem' }}>12,000 张</div>
              <span className="fw2-brand-btn" style={{ minHeight: '1.625rem', padding: '0 0.5rem', fontSize: '0.75rem' }}>
                {p.primaryCta}
              </span>
            </div>
            <div className="fw2-device-card" style={{ padding: '0.4375rem 0.5rem', justifyContent: 'space-between' }}>
              <div style={{ fontSize: '0.75rem', fontWeight: 650 }}>{p.workspaceRows[0]?.title ?? '扫码抽检核验'}</div>
              <div style={{ fontSize: '0.75rem', color: 'var(--fw-stage-muted)' }}>底部 3.25rem (52pt) 拇指主栏</div>
              <div className="fw2-btn-row">
                {profile.palettes.primary.slice(0, 4).map(sw => (
                  <i
                    key={sw.name}
                    style={{
                      width: '0.75rem',
                      height: '0.75rem',
                      borderRadius: '50%',
                      backgroundColor: sw.lightHex,
                      border: '1px solid rgba(128,128,128,0.25)',
                    }}
                  />
                ))}
              </div>
            </div>
          </div>
        ) : isCds ? (
          <div
            className="fw2-cds-real-shell fw2-cds-real-shell--compact"
            data-compact="true"
            style={{
              minHeight: '9.5rem',
              borderRadius: 0,
              border: 0,
              boxShadow: 'none',
            }}
          >
            <div className="fw2-cds-topbar">
              <div className="fw2-cds-topbar-lead">
                <span className="fw2-cds-brand-slot">
                  <CdsGem mode="brand" detail="simple" className="fw2-cds-gem" aria-hidden />
                </span>
                <span className="fw2-cds-crumb">
                  <strong>CDS</strong>
                  <span className="fw2-cds-crumb-sep">|</span>
                  <span>项目</span>
                </span>
              </div>
              <div className="fw2-cds-topbar-actions">
                <span className="fw2-cds-ghost">主用 CDS</span>
                <span className="fw2-cds-bell">
                  <Bell size={11} />
                </span>
              </div>
            </div>
            <aside className="fw2-cds-rail" aria-label="全局导航示意">
              {[
                { label: '项目', icon: <LayoutGrid size={12} />, active: true },
                { label: '发布', icon: <Upload size={12} /> },
                { label: '监控', icon: <Activity size={12} /> },
                { label: '设计', icon: <Layers size={12} /> },
              ].map(item => (
                <span
                  key={item.label}
                  className="fw2-cds-rail-btn"
                  data-active={item.active || undefined}
                >
                  {item.icon}
                  <span>{item.label}</span>
                </span>
              ))}
            </aside>
            <div className="fw2-cds-main">
              <div className="fw2-cds-inv-head">
                <div className="fw2-cds-inv-title-row">
                  <strong>项目</strong>
                  <span className="fw2-cds-count-pill">20</span>
                </div>
                <span className="fw2-cds-primary-btn">+ 新建项目</span>
              </div>
              <div style={{ display: 'grid', gridTemplateColumns: 'repeat(2, minmax(0, 1fr))', gap: '0.375rem' }}>
                {[
                  { name: 'MAP平台', stack: '.NET · Node · Mongo' },
                  { name: '标识中台 4.0', stack: 'MySQL · Redis · MQ' },
                ].map(card => (
                  <div key={card.name} className="fw2-cds-proj-card">
                    <div className="fw2-cds-proj-head">
                      <strong>{card.name}</strong>
                      <span className="fw2-cds-run-dot" data-state="running">运行中</span>
                    </div>
                    <span style={{ color: 'hsl(var(--muted-foreground))' }}>{card.stack}</span>
                  </div>
                ))}
              </div>
            </div>
          </div>
        ) : isMap ? (
          <div
            className="fw2-map-paper-shell"
            data-compact="true"
            style={{ minHeight: '9.5rem', borderRadius: 0, border: 0, boxShadow: 'none' }}
          >
            <aside className="fw2-map-rail" aria-label="全局导航示意">
              <FrameworkBrandEmblem
                systemKey="map"
                brandHex={profile.palettes.primary[1]?.lightHex || '#D97757'}
                accentHex={profile.palettes.primary[0]?.lightHex || '#3F5D45'}
                size={20}
              />
              {['首页', '知识', '缺陷', '周报'].map((item, idx) => (
                <span key={item} className="fw2-map-rail-item" data-active={idx === 1 || undefined}>
                  {item}
                </span>
              ))}
            </aside>
            <div className="fw2-map-sheet" style={{ padding: '0.5625rem 0.6875rem', gap: '0.375rem' }}>
              <div className="fw2-map-pagehead" style={{ minHeight: '1.75rem' }}>
                <div className="fw2-btn-row" style={{ gap: '0.375rem' }}>
                  <strong style={{ fontSize: '0.7813rem' }}>{p.topBarBreadcrumb}</strong>
                  <span className="fw2-map-seg">
                    <span data-active="true">全部</span>
                    <span>已发布</span>
                  </span>
                </div>
                <span className="fw2-brand-btn" style={{ minHeight: '1.5rem', padding: '0 0.5rem', fontSize: '0.75rem' }}>
                  {p.primaryCta}
                </span>
              </div>
              <div className="fw2-map-list">
                {p.workspaceRows.slice(0, 3).map(row => (
                  <div key={row.title} className="fw2-map-row" style={{ padding: '0.3125rem 0' }}>
                    <span className="fw2-map-row-title" style={{ fontSize: '0.75rem' }}>
                      {row.title}
                    </span>
                    <span className="fw2-stag" data-tone={row.tone}>
                      {row.status}
                    </span>
                  </div>
                ))}
              </div>
            </div>
          </div>
        ) : isLlmgw ? (
          <div className="fw2-lg-real-shell" data-compact="true" style={{ minHeight: '9.5rem', borderRadius: 0, border: 0, boxShadow: 'none' }}>
            <div className="fw2-lg-header" style={{ minHeight: '2.125rem', padding: '0.25rem 0.5rem' }}>
              <div className="fw2-lg-brand-row">
                <span className="fw2-lg-brand-mark" style={{ width: '1.25rem', height: '1.25rem' }}>
                  <Activity size={11} />
                </span>
                <strong style={{ fontSize: '0.75rem' }}>LLM Gateway</strong>
              </div>
              <span className="fw2-lg-tenant-box" style={{ height: '1.375rem', fontSize: '0.6875rem' }}>
                prd-agent-prod
              </span>
            </div>
            <div className="fw2-lg-body" style={{ gridTemplateColumns: '6.25rem minmax(0, 1fr)' }}>
              <aside className="fw2-lg-sidebar" aria-label="全局导航示意" style={{ padding: '0.375rem' }}>
                {['概览', '请求记录', '公开模型', '服务网关'].map((item, idx) => (
                  <span key={item} className="fw2-lg-nav-item" data-active={idx === 1 || undefined} style={{ fontSize: '0.6875rem' }}>
                    {item}
                  </span>
                ))}
              </aside>
              <div className="fw2-lg-content" style={{ padding: '0.4375rem 0.5625rem', gap: '0.3125rem' }}>
                {p.workspaceRows.slice(0, 3).map(row => (
                  <div key={row.title} className="fw2-btn-row" style={{ justifyContent: 'space-between', fontSize: '0.6875rem' }}>
                    <span className="fw2-mono" style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                      {row.title.split(' · ')[0]} · {row.title.split(' · ')[1]}
                    </span>
                    <span className="fw2-stag" data-tone={row.tone}>
                      {row.status}
                    </span>
                  </div>
                ))}
              </div>
            </div>
          </div>
        ) : (
          <div
            className="fw2-mockup-frame fw2-mockup-frame--themed"
            style={{
              minHeight: '9.5rem',
            }}
          >
            <aside
              className="fw2-mockup-rail fw2-mockup-rail--themed"
              aria-label="全局导航示意"
            >
              <div className="fw2-mockup-sys-title">
                {profile.systemName || profile.displayTitle}
              </div>
              {p.railItems.slice(0, 4).map((item, idx) => (
                <div
                  key={item}
                  className="fw2-mockup-nav-item"
                  data-active={idx === 0 || undefined}
                >
                  {item}
                </div>
              ))}
            </aside>
            <div className="fw2-mockup-body">
              <div className="fw2-mockup-topbar fw2-mockup-topbar--themed">
                <strong style={{ fontSize: '0.75rem' }}>{p.topBarBreadcrumb}</strong>
                <span className="fw2-mockup-pill-tag">{p.topBarPills[0] ?? profile.id}</span>
              </div>
              <div className="fw2-mockup-rows">
                {p.workspaceRows.slice(0, 2).map(row => (
                  <div
                    key={row.title}
                    className="fw2-mockup-row fw2-mockup-row--themed"
                  >
                    <div style={{ fontWeight: 600, minWidth: 0 }}>{row.title}</div>
                    <span className="fw2-stag" data-tone={row.tone}>
                      {row.status}
                    </span>
                  </div>
                ))}
              </div>
            </div>
          </div>
        )}
      </div>
    );
  }

  if (mobile) {
    return (
      <div
        className="fw2-phone-trio"
        data-stage-theme={stageTheme}
        aria-label={`${profile.systemName} 实时外壳快照`}
      >
        {/* 真机 1：工作台与单手拇指主入口 */}
        <div className="fw2-device-phone">
          <div className="fw2-device-screen">
            <div className="fw2-device-statusbar">
              <span>09:41</span>
              <span className="fw2-device-notch" />
              <span>5G · 98%</span>
            </div>
            <div className="fw2-device-appbar" data-highlighted={activePin === '01' || undefined}>
              <span>{p.topBarBreadcrumb || '标识助手 · 早班工作台'}</span>
              <span className="fw2-stag" data-tone="info">
                01 顶栏 3rem
              </span>
            </div>
            <div className="fw2-device-body">
              <div className="fw2-device-kpis">
                <div className="fw2-device-kpi">
                  <b>12</b>
                  <span>待验收</span>
                </div>
                <div className="fw2-device-kpi">
                  <b style={{ color: 'var(--fw-accent)' }}>2</b>
                  <span>差异待复核</span>
                </div>
                <div className="fw2-device-kpi">
                  <b style={{ color: 'var(--fw-ok)' }}>38</b>
                  <span>今日已签</span>
                </div>
              </div>

              <div className="fw2-device-card" data-accent="true" data-highlighted={activePin === '03' || undefined}>
                <div className="fw2-btn-row" style={{ justifyContent: 'space-between' }}>
                  <span className="fw2-stag" data-tone="info">
                    03 当前焦点单
                  </span>
                  <code className="fw2-mono" style={{ fontWeight: 700 }}>
                    尾号 [8841]
                  </code>
                </div>
                <strong style={{ fontSize: '0.8438rem' }}>
                  {p.workspaceRows[0]?.title ?? '500ml 瓶标（正标）· A3 月台'}
                </strong>
                <div style={{ color: 'var(--fw-stage-sub)' }}>应收 12,000 张 · 苏州恒印包装</div>
              </div>

              <div className="fw2-device-grid2">
                <div className="fw2-device-tile">
                  <QrCode size={15} style={{ color: 'var(--fw-brand)' }} />
                  <span>包材验收</span>
                </div>
                <div className="fw2-device-tile">
                  <GitCompare size={15} style={{ color: 'var(--fw-accent)' }} />
                  <span>数量差异</span>
                </div>
                <div className="fw2-device-tile">
                  <Package size={15} style={{ color: 'var(--fw-brand)' }} />
                  <span>发码核销</span>
                </div>
                <div className="fw2-device-tile">
                  <Camera size={15} style={{ color: 'var(--fw-ok)' }} />
                  <span>现场留证</span>
                </div>
              </div>
            </div>
            <div className="fw2-device-tabbar" data-highlighted={activePin === '05' || undefined}>
              <div className="fw2-btn-row" style={{ gap: '0.625rem' }}>
                <strong style={{ color: 'var(--fw-brand)' }}>工作台</strong>
                <span style={{ color: 'var(--fw-stage-muted)' }}>待办 2</span>
                <span style={{ color: 'var(--fw-stage-muted)' }}>我的</span>
              </div>
              <span className="fw2-brand-btn" style={{ minHeight: '1.9375rem', padding: '0 0.6875rem' }}>
                05 {p.primaryCta}
              </span>
            </div>
          </div>
        </div>

        {/* 真机 2：扫码抽检、弱网驻留条与大号步进器 */}
        <div className="fw2-device-phone">
          <div className="fw2-device-screen">
            <div className="fw2-device-statusbar">
              <span>09:42</span>
              <span className="fw2-device-notch" />
              <span>车间弱网</span>
            </div>
            <div className="fw2-device-appbar">
              <span>‹ 验收单详情</span>
              <span className="fw2-stag" data-tone="active">
                验收中
              </span>
            </div>
            <div className="fw2-device-banner" data-highlighted={activePin === '02' || undefined}>
              <span>02 离线已暂存 1 单 · 联网自动补传</span>
              <WifiOff size={13} />
            </div>
            <div className="fw2-device-body">
              <div className="fw2-device-card">
                <div className="fw2-device-grid2">
                  <div>
                    <div style={{ color: 'var(--fw-stage-muted)' }}>包材应收</div>
                    <strong className="fw2-mono" style={{ fontSize: '1.0625rem', color: 'var(--fw-brand)' }}>
                      12,000 张
                    </strong>
                  </div>
                  <div>
                    <div style={{ color: 'var(--fw-stage-muted)' }}>本批实收</div>
                    <strong className="fw2-mono" style={{ fontSize: '1.0625rem' }}>
                      {heroQty.toLocaleString('zh-CN')} 张
                    </strong>
                  </div>
                </div>
              </div>

              <div className="fw2-device-card" data-accent="true">
                <strong style={{ color: 'var(--fw-accent)' }}>下一步：扫码抽检（还差 1 件）</strong>
                <span style={{ color: 'var(--fw-stage-sub)' }}>实收与应收不一致时自动展开留证格</span>
              </div>

              <div className="fw2-device-card">
                <div className="fw2-btn-row" style={{ justifyContent: 'space-between' }}>
                  <span style={{ fontWeight: 600 }}>实收数量步进（3rem / 48pt）</span>
                  <div className="fw2-btn-row">
                    <button
                      type="button"
                      className="fw2-sec-btn"
                      style={{ minHeight: '1.75rem', padding: '0 0.5rem' }}
                      onClick={() => setHeroQty(q => Math.max(11000, q - 100))}
                      aria-label="样机减少数量"
                    >
                      -
                    </button>
                    <strong className="fw2-mono">{heroQty.toLocaleString('zh-CN')}</strong>
                    <button
                      type="button"
                      className="fw2-sec-btn"
                      style={{ minHeight: '1.75rem', padding: '0 0.5rem' }}
                      onClick={() => setHeroQty(q => Math.min(12000, q + 100))}
                      aria-label="样机增加数量"
                    >
                      +
                    </button>
                  </div>
                </div>
              </div>
            </div>
            <div className="fw2-device-tabbar" data-highlighted={activePin === '05' || undefined}>
              <span className="fw2-sec-btn" style={{ flex: '1 1 0', minHeight: '2.125rem' }}>
                调减登记
              </span>
              <span className="fw2-brand-btn" style={{ flex: '1.4 1 0', minHeight: '2.125rem' }}>
                确认验收
              </span>
            </div>
          </div>
        </div>

        {/* 真机 3：75vh 圆角抽屉与 409 防重 */}
        <div className="fw2-device-phone">
          <div className="fw2-device-screen">
            <div className="fw2-device-statusbar">
              <span>09:44</span>
              <span className="fw2-device-notch" />
              <span>5G · 97%</span>
            </div>
            <div className="fw2-device-appbar">
              <span>礼盒外箱 · 抽检决定</span>
              <span className="fw2-stag" data-tone="warn">
                少 1 件
              </span>
            </div>
            <div
              className="fw2-device-body"
              style={{ background: 'rgba(15, 23, 42, 0.16)', paddingBottom: 0, paddingLeft: '0.375rem', paddingRight: '0.375rem' }}
            >
              <div className="fw2-device-card" style={{ opacity: 0.72 }}>
                <div className="fw2-btn-row" style={{ justifyContent: 'space-between' }}>
                  <span>原单据锁定快照</span>
                  <span className="fw2-stag" data-tone="muted">
                    409 乐观锁保护
                  </span>
                </div>
              </div>

              <div className="fw2-device-sheet" data-highlighted={activePin === '04' || undefined}>
                <span className="fw2-device-grabber" />
                <div className="fw2-btn-row" style={{ justifyContent: 'space-between' }}>
                  <strong>04 底部 75vh 抽屉 · 抽检方式</strong>
                  <X size={13} />
                </div>
                <div
                  className="fw2-device-card"
                  style={{
                    borderColor: 'var(--fw-brand)',
                    background: 'color-mix(in srgb, var(--fw-brand) 8%, var(--fw-stage-card))',
                  }}
                >
                  <strong style={{ color: 'var(--fw-brand)' }}>只扫外码（推荐）</strong>
                  <span style={{ color: 'var(--fw-stage-sub)' }}>扫包装外侧条码，1 个码计 1 件</span>
                </div>
                <div className="fw2-device-card">
                  <strong>会拆坏，抽完不能再用</strong>
                  <span style={{ color: 'var(--fw-danger)' }}>抽检过的码自动作废留档</span>
                </div>
                <span className="fw2-brand-btn" style={{ width: '100%', minHeight: '2.1875rem' }}>
                  保存决定并验收下一单
                </span>
              </div>
            </div>
          </div>
        </div>
      </div>
    );
  }

  if (isMap) {
    const mapDarkBrand = profile.palettes.primary[0]?.darkHex || 'rgb(217, 119, 87)';
    const mapLightBrand = profile.palettes.primary[0]?.lightHex || 'rgb(63, 93, 69)';
    const mapStageVars: CSSProperties =
      stageTheme === 'dark'
        ? ({
            '--fw-brand': mapDarkBrand,
            '--fw-on-brand': 'rgb(28, 20, 17)',
            '--fw-stage-bg': 'rgb(20, 20, 24)',
            '--fw-stage-card': 'rgb(30, 30, 36)',
            '--fw-stage-line': 'rgba(255, 255, 255, 0.1)',
            '--fw-stage-line-strong': 'rgba(255, 255, 255, 0.2)',
            '--fw-stage-ink': 'rgb(247, 247, 251)',
            '--fw-stage-sub': 'rgba(247, 247, 251, 0.84)',
            '--fw-stage-muted': 'rgba(247, 247, 251, 0.58)',
            '--fw-map-rail-bg': 'rgb(20, 20, 24)',
            '--fw-map-well-bg': 'rgba(255, 255, 255, 0.07)',
          } as CSSProperties)
        : ({
            '--fw-brand': mapLightBrand,
            '--fw-on-brand': 'rgb(254, 253, 252)',
            '--fw-stage-bg': 'rgb(236, 235, 233)',
            '--fw-stage-card': 'rgb(253, 252, 251)',
            '--fw-stage-line': 'rgba(26, 26, 31, 0.1)',
            '--fw-stage-line-strong': 'rgba(26, 26, 31, 0.2)',
            '--fw-stage-ink': 'rgb(15, 23, 42)',
            '--fw-stage-sub': 'rgba(15, 23, 42, 0.82)',
            '--fw-stage-muted': 'rgba(15, 23, 42, 0.56)',
            '--fw-map-rail-bg': 'rgb(239, 238, 236)',
            '--fw-map-well-bg': 'rgb(236, 235, 233)',
          } as CSSProperties);

    const mapRailShort = [
      { label: '首页', icon: <Home size={14} /> },
      { label: '知识', icon: <FileText size={14} />, active: true },
      { label: '缺陷', icon: <AlertTriangle size={14} /> },
      { label: '周报', icon: <Clock size={14} /> },
      { label: '托管', icon: <Layers size={14} /> },
      { label: '百宝', icon: <LayoutGrid size={14} /> },
      { label: '视觉', icon: <Camera size={14} /> },
    ];

    const mapRows: Array<{ title: string; meta: string; status: string; tone: 'active' | 'danger-soft' | 'info' | 'ok' }> = [
      { title: p.workspaceRows[0]?.title ?? '支付回调重试机制 PRD 与边界验收清单', meta: '产品知识 · 林岚 · 3 分钟前', status: '正在生成', tone: 'active' },
      { title: '支付回调幂等校验缺陷归因分析（草稿已存，点此重试本段）', meta: '缺陷闭环 · 陈默 · 11 分钟前', status: '同步失败', tone: 'danger-soft' },
      { title: p.workspaceRows[1]?.title ?? '研发与产品双周周报汇总（自动聚合 42 笔提交）', meta: '周报中心 · 自动汇总 · 25 分钟前', status: '新产出', tone: 'info' },
      { title: p.workspaceRows[2]?.title ?? '标识助手原型网页托管包剪枝规范', meta: '网页托管 · 周宁 · 1 小时前', status: '已发布', tone: 'ok' },
      { title: '多模型网关渠道熔断与回退链路评审纪要', meta: '架构评审 · 许航 · 今天 14:20', status: '已发布', tone: 'ok' },
      { title: '百宝箱新智能体上线前自测与交接核对单', meta: '交付台账 · 沈悦 · 昨天 19:05', status: '已发布', tone: 'ok' },
      { title: '移动端强光高对比度字阶与单手热区走查记录', meta: '体验走查 · 林岚 · 12-14', status: '已发布', tone: 'ok' },
    ];

    return (
      <div
        className="fw2-map-bento"
        data-stage-theme={stageTheme}
        style={mapStageVars}
        aria-label={`${profile.systemName} 实时外壳快照`}
      >
        {/* 1. MAP 桌面端 16:10 真实一叠纸外壳：退后无竖线左栏（折叠地图 M 字标 + 首页置顶 + 留白分组 + 底部铃铛与进度环头像） + 单行 SegmentPills 页头 + 无外框铺满 ListPage */}
        <div className="fw2-map-paper-shell">
          <aside className="fw2-map-rail" aria-label="全局导航示意" data-highlighted={activePin === '01' || undefined}>
            <FrameworkBrandEmblem
              systemKey="map"
              brandHex={stageTheme === 'dark' ? mapDarkBrand : 'rgb(217, 119, 87)'}
              accentHex={stageTheme === 'dark' ? 'rgb(232, 168, 124)' : mapLightBrand}
              size={24}
            />
            {mapRailShort.map((item, idx) => (
              <div
                key={item.label}
                className="fw2-map-rail-item"
                data-active={item.active || undefined}
                style={idx === 1 ? { marginTop: '0.375rem' } : undefined}
              >
                {item.icon}
                <span>{item.label}</span>
              </div>
            ))}
            <div className="fw2-map-rail-foot" title="data-app-sidebar-account">
              <span style={{ position: 'relative', display: 'inline-flex', color: 'var(--fw-stage-muted)' }}>
                <Bell size={15} />
              </span>
              <span className="fw2-map-avatar-ring">AD</span>
            </div>
          </aside>

          <div className="fw2-map-sheet">
            <div className="fw2-map-pagehead" data-highlighted={activePin === '02' || activePin === '03' || undefined}>
              <div className="fw2-btn-row" style={{ gap: '0.5rem' }}>
                <strong style={{ fontSize: '0.9375rem' }}>{p.topBarBreadcrumb || '知识库'}</strong>
                <div className="fw2-map-seg" aria-label="SegmentPills">
                  <span data-active="true">{p.topBarPills[0] ?? '全部文档'}</span>
                  <span>{p.topBarPills[1] ?? '最近更新'}</span>
                  <span>{p.topBarPills[2] ?? '已发布'}</span>
                </div>
              </div>
              <div className="fw2-btn-row" style={{ gap: '0.375rem' }}>
                <span className="fw2-map-search">
                  <Search size={12} />
                  <span>查找标题或正文</span>
                </span>
                <span
                  className="fw2-brand-btn"
                  style={{
                    minHeight: '1.75rem',
                    padding: '0 0.625rem',
                    fontSize: '0.75rem',
                    color: 'var(--fw-on-brand, rgb(255, 255, 255))',
                  }}
                >
                  {p.primaryCta || '新建资料'}
                </span>
                <span className="fw2-map-search" title="ContextMenu 更多菜单 (常用 -> 更多 -> 危险)">
                  更多
                </span>
              </div>
            </div>

            <div className="fw2-map-stream-bar">
              <div className="fw2-btn-row" style={{ justifyContent: 'space-between' }}>
                <span style={{ fontWeight: 600 }}>
                  R-08 智能体流式核对中 · 第 3/5 节《支付回调边界断言》
                </span>
                <span style={{ color: 'var(--fw-stage-muted)' }}>预计 12s · 离开不中断</span>
              </div>
              <div className="fw2-map-stream-track">
                <span className="fw2-map-stream-fill" />
              </div>
            </div>

            <div className="fw2-map-list" data-highlighted={activePin === '04' || undefined}>
              {mapRows.map(row => (
                <div key={row.title} className="fw2-map-row">
                  <span className="fw2-map-row-title">{row.title}</span>
                  <div className="fw2-btn-row" style={{ gap: '0.5rem', flexShrink: 0 }}>
                    <span style={{ fontSize: '0.6875rem', color: 'var(--fw-stage-muted)' }}>{row.meta}</span>
                    <span className="fw2-stag" data-tone={row.tone}>
                      {row.status}
                    </span>
                  </div>
                </div>
              ))}
            </div>
          </div>
        </div>

        {/* 2. MAP 移动端 375 × 812 真实手机比例五槽原生外壳 */}
        <div className="fw2-device-phone" data-stage-theme={stageTheme} data-highlighted={activePin === '05' || undefined}>
          <div className="fw2-device-screen">
            <div className="fw2-device-statusbar">
              <span>09:41</span>
              <span className="fw2-device-notch" />
              <span>MAP 移动</span>
            </div>
            <div className="fw2-device-appbar">
              <span>工位</span>
              <span className="fw2-stag" data-tone="warn">
                通知 3
              </span>
            </div>
            <div className="fw2-device-body" style={{ gap: '0.4375rem', padding: '0.5rem' }}>
              <div className="fw2-device-card" style={{ padding: '0.4375rem 0.5rem' }}>
                <div className="fw2-btn-row" style={{ justifyContent: 'space-between' }}>
                  <span style={{ fontSize: '0.6875rem', color: 'var(--fw-stage-muted)' }}>继续上次 (1 步直达)</span>
                  <span
                    className="fw2-brand-btn"
                    style={{
                      minHeight: '1.3125rem',
                      padding: '0 0.4375rem',
                      fontSize: '0.6875rem',
                      color: 'var(--fw-on-brand, rgb(255, 255, 255))',
                    }}
                  >
                    继续
                  </span>
                </div>
                <strong style={{ fontSize: '0.75rem' }}>支付回调重试机制 PRD</strong>
              </div>

              <div className="fw2-map-appicons" aria-label="AppIcon 单层淡填色宫格">
                <div className="fw2-map-appicon">
                  <FileText size={13} style={{ color: 'var(--fw-brand)' }} />
                  <span>知识</span>
                </div>
                <div className="fw2-map-appicon">
                  <Clock size={13} style={{ color: 'var(--fw-brand)' }} />
                  <span>周报</span>
                </div>
                <div className="fw2-map-appicon">
                  <AlertTriangle size={13} style={{ color: 'var(--fw-accent)' }} />
                  <span>缺陷</span>
                </div>
                <div className="fw2-map-appicon">
                  <Layers size={13} style={{ color: 'var(--fw-brand)' }} />
                  <span>托管</span>
                </div>
              </div>

              <div className="fw2-device-card" style={{ padding: '0.4375rem 0.5rem', gap: '0.25rem' }}>
                <span style={{ fontSize: '0.6875rem', color: 'var(--fw-stage-muted)' }}>今日产出动态</span>
                <div style={{ fontSize: '0.6875rem', display: 'flex', justifyContent: 'space-between' }}>
                  <span>双周周报草稿已聚合</span>
                  <span style={{ color: 'var(--fw-brand)', fontWeight: 650 }}>查看</span>
                </div>
                <div style={{ fontSize: '0.6875rem', display: 'flex', justifyContent: 'space-between', color: 'var(--fw-stage-sub)' }}>
                  <span>网页托管包剪枝就绪</span>
                  <span>1 小时前</span>
                </div>
              </div>
            </div>
            <div className="fw2-map-tab5" aria-label="五槽固定底栏">
              <strong style={{ color: 'var(--fw-brand)' }}>首页</strong>
              <span>浏览</span>
              <span className="fw2-map-plus-pill" title="2 步落地说话或打字">
                +
              </span>
              <span>资产</span>
              <span>我的</span>
            </div>
          </div>
        </div>
      </div>
    );
  }

  if (isCds) {
    const cdsRailPages = [
      { label: '项目', icon: <LayoutGrid /> },
      { label: '发布', icon: <Upload /> },
      { label: '任务', icon: <Clock /> },
      { label: '报告', icon: <FileText /> },
      { label: '监控', icon: <Activity /> },
      { label: '审查', icon: <SearchCode /> },
      { label: '规划', icon: <Target /> },
      { label: '设计', icon: <Layers /> },
    ];

    const cdsProjects: Array<{
      monogram: string;
      monogramTone?: 'map' | 'deepaudit' | 'imp';
      name: string;
      statusLabel: string;
      statusKind: 'running' | 'ready' | 'pending';
      layout: 'split' | 'dual' | 'wide-service' | 'wide-config' | 'wide-repo';
      primary?: { label: string; icon: string; sub?: string; count?: string };
      subs?: Array<{ label: string; icon: string }>;
      online: string;
      cpu: string;
      cpuHot?: boolean;
      rate: string;
      env: string;
      branch?: string;
      branches: string;
      ago: string;
    }> = [
      {
        monogram: 'M',
        monogramTone: 'map',
        name: 'MAP平台',
        statusLabel: '运行中',
        statusKind: 'running',
        layout: 'split',
        primary: { label: '.NET', icon: 'dotnet' },
        subs: [
          { label: 'Node.js', icon: 'node' },
          { label: 'MongoDB', icon: 'mongo' },
          { label: 'Redis', icon: 'redis' },
        ],
        online: '180/206 在线',
        cpu: '398%',
        cpuHot: true,
        rate: '0 次构建/时',
        env: 'production',
        branch: 'main',
        branches: '40 分支',
        ago: '16 分钟前',
      },
      {
        monogram: 'MO',
        name: 'MOS',
        statusLabel: '运行中',
        statusKind: 'running',
        layout: 'dual',
        subs: [
          { label: 'Node.js', icon: 'node' },
          { label: 'Python', icon: 'python' },
        ],
        online: '5/5 在线',
        cpu: '0%',
        rate: '0 次构建/时',
        env: '未配置发布环境',
        branch: 'main',
        branches: '1 分支',
        ago: '尚未部署',
      },
      {
        monogram: 'CD',
        name: 'CDS 批次发布隔离双目标',
        statusLabel: '运行中',
        statusKind: 'running',
        layout: 'dual',
        subs: [
          { label: '隔离演练目标A', icon: 'code' },
          { label: '隔离演练目标B', icon: 'code' },
        ],
        online: '2/2 在线',
        cpu: '0%',
        rate: '0 次构建/时',
        env: '未配置发布环境',
        branch: 'main',
        branches: '1 分支',
        ago: '12 天前',
      },
      {
        monogram: 'DA',
        monogramTone: 'deepaudit',
        name: 'DeepAudit',
        statusLabel: '运行中',
        statusKind: 'running',
        layout: 'dual',
        subs: [
          { label: 'PostgreSQL', icon: 'postgres' },
          { label: 'Redis', icon: 'redis' },
        ],
        online: '4/4 在线',
        cpu: '0%',
        rate: '0 次构建/时',
        env: '未配置发布环境',
        branch: 'v3.0.0',
        branches: '1 分支',
        ago: '37 天前',
      },
      {
        monogram: 'CO',
        name: 'CodeActivityCenter',
        statusLabel: '运行中',
        statusKind: 'running',
        layout: 'wide-service',
        primary: { label: 'Redis', icon: 'redis', sub: '缓存服务', count: '5' },
        online: '5/5 在线',
        cpu: '0%',
        rate: '0 次构建/时',
        env: '未配置发布环境',
        branch: 'main',
        branches: '1 分支',
        ago: '1 天前',
      },
      {
        monogram: 'BA',
        name: '拜耳项目工作台',
        statusLabel: '运行中',
        statusKind: 'running',
        layout: 'wide-service',
        primary: { label: 'Python', icon: 'python', sub: '应用运行时', count: '1' },
        online: '1/1 在线',
        cpu: '0%',
        rate: '0 次构建/时',
        env: '未配置发布环境',
        branch: 'main',
        branches: '2 分支',
        ago: '20 天前',
      },
      {
        monogram: 'XX',
        name: 'XXL-JOB-V2.2.0',
        statusLabel: '运行中',
        statusKind: 'running',
        layout: 'dual',
        subs: [
          { label: 'Java', icon: 'java' },
          { label: 'MySQL', icon: 'mysql' },
        ],
        online: '2/4 在线',
        cpu: '1%',
        rate: '0 次构建/时',
        env: '未配置发布环境',
        branch: 'main',
        branches: '3 分支',
        ago: '40 天前',
      },
      {
        monogram: 'ME',
        name: 'metersphere',
        statusLabel: '运行中',
        statusKind: 'running',
        layout: 'split',
        primary: { label: 'MySQL', icon: 'mysql' },
        subs: [
          { label: 'Redis', icon: 'redis' },
          { label: 'MinIO', icon: 'minio' },
        ],
        online: '4/6 在线',
        cpu: '—',
        rate: '构建频率 —',
        env: '未配置发布环境',
        branch: 'v3.x',
        branches: '1 分支',
        ago: '133 天前',
      },
      {
        monogram: 'IM',
        monogramTone: 'imp',
        name: '标识中台 4.0 (IMP)',
        statusLabel: '运行中',
        statusKind: 'running',
        layout: 'split',
        primary: { label: 'MySQL', icon: 'mysql' },
        subs: [
          { label: 'Redis', icon: 'redis' },
          { label: 'RabbitMQ', icon: 'rabbit' },
        ],
        online: '4/20 在线',
        cpu: '—',
        rate: '构建频率 —',
        env: '未配置发布环境',
        branch: 'main',
        branches: '1 分支',
        ago: '尚未部署',
      },
      {
        monogram: 'CD',
        name: 'CDS 自身',
        statusLabel: '已就绪',
        statusKind: 'ready',
        layout: 'wide-config',
        primary: { label: 'cds-self-monitor', icon: 'folder', sub: '尚未配置应用服务' },
        online: '0/0 在线',
        cpu: '—',
        rate: '构建频率 —',
        env: '未配置发布环境',
        branch: 'main',
        branches: '0 分支',
        ago: '尚未部署',
      },
      {
        monogram: 'SH',
        name: '平台阶段1 SDK临时运行池...',
        statusLabel: '已就绪',
        statusKind: 'ready',
        layout: 'wide-config',
        primary: { label: 'shared-phase1-sdk-acceptance-ru...', icon: 'folder', sub: '尚未配置应用服务' },
        online: '0/0 在线',
        cpu: '—',
        rate: '构建频率 —',
        env: '未配置发布环境',
        branch: 'main',
        branches: '0 分支',
        ago: '尚未部署',
      },
      {
        monogram: 'WO',
        name: 'WorkNote',
        statusLabel: '待克隆',
        statusKind: 'pending',
        layout: 'wide-repo',
        primary: { label: 'worknote', icon: 'github', sub: '已关联仓库' },
        online: '0/0 在线',
        cpu: '—',
        rate: '构建频率 —',
        env: '未配置发布环境',
        branches: '0 分支',
        ago: '尚未部署',
      },
    ];

    return (
      <div
        className="fw2-cds-real-shell"
        data-theme={stageTheme}
        data-stage-theme={stageTheme}
        aria-label={`${profile.systemName} 实时外壳快照`}
      >
        {/* 02 横贯全宽位置顶栏 TopBar（grid-column: 1 / -1）：最左端 CdsGem 黑洞星环标 + 面包屑；右侧无底色透明工具簇 + 1px 竖分隔 + 主用 CDS + 通知铃铛 */}
        <header className="fw2-cds-topbar" data-highlighted={activePin === '02' || undefined}>
          <div className="fw2-cds-topbar-lead">
            <span className="fw2-cds-brand-slot">
              <CdsGem mode="brand" detail="simple" className="fw2-cds-gem" aria-hidden />
            </span>
            <nav className="fw2-cds-crumb" aria-label="CDS 顶栏位置面包屑">
              <strong>CDS</strong>
              <span className="fw2-cds-crumb-sep">|</span>
              <span>{cdsActiveNav}</span>
            </nav>
          </div>
          <div className="fw2-cds-topbar-actions">
            <span className="fw2-cds-ghost">
              <Gauge />
              <span>运维</span>
            </span>
            <span className="fw2-cds-ghost">
              <Activity />
              <span>资源占用</span>
            </span>
            <span className="fw2-cds-ghost" aria-label="刷新">
              <RefreshCw />
            </span>
            <span className="fw2-cds-ghost">
              <Plus />
              <span>项目工具</span>
            </span>
            <span className="fw2-cds-topbar-divider" aria-hidden="true" />
            <span className="fw2-cds-ghost">
              <Server />
              <span>主用 CDS</span>
              <ChevronDown />
            </span>
            <span className="fw2-cds-bell" title="全局通知中心">
              <Bell />
              <i>3</i>
            </span>
          </div>
        </header>

        {/* 01 左侧 4.5rem 极简图标轨 AppRail：上 8 项一级页面（白底抬升 + 图标主色 + 左 3px 主色竖条）+ 自然留白分隔 + 下 5 项同语言无外框工具与账号 */}
        <aside className="fw2-cds-rail" aria-label="CDS 全局导航轨" data-highlighted={activePin === '01' || activePin === '05' || undefined}>
          {cdsRailPages.map(item => (
            <button
              key={item.label}
              type="button"
              className="fw2-cds-rail-btn"
              data-active={cdsActiveNav === item.label || undefined}
              onClick={() => setCdsActiveNav(item.label)}
            >
              {item.icon}
              <span>{item.label}</span>
            </button>
          ))}
          <div className="fw2-cds-rail-spacer" />
          <span className="fw2-cds-rail-btn" title="接入 Agent">
            <SquareTerminal />
            <span>Agent</span>
          </span>
          <span className="fw2-cds-rail-btn" title="提交缺陷">
            <CircleAlert />
            <span>缺陷</span>
          </span>
          <span className="fw2-cds-rail-btn" title="CDS 系统设置">
            <SlidersHorizontal />
            <span>设置</span>
          </span>
          <button
            type="button"
            className="fw2-cds-rail-btn"
            onClick={onToggleStageTheme}
            title="切换舞台白天与黑天主题"
          >
            <Contrast />
            <span>{stageTheme === 'dark' ? '白天' : '黑天'}</span>
          </button>
          <span className="fw2-cds-rail-btn" title="当前登录账号">
            <span className="fw2-cds-avatar-dot">AD</span>
            <span>账号</span>
          </span>
        </aside>

        {/* 03 + 04 内嵌 1.15rem 大圆角暖纸主工作区 .cds-main：1440×900 (16:10) 等比完整 4×3 十二卡网格 */}
        <div className="fw2-cds-main">
          <div className="fw2-cds-inv-head" data-highlighted={activePin === '03' || undefined}>
            <div>
              <div className="fw2-cds-inv-title-row">
                <strong>{cdsActiveNav}</strong>
                <span className="fw2-cds-count-pill">20</span>
              </div>
              <p className="fw2-cds-inv-sub">管理项目、分支环境与部署。</p>
            </div>
            <div className="fw2-cds-head-actions">
              <span className="fw2-cds-outline-btn">
                <KeyRound />
                <span>Agent Key</span>
              </span>
              <span className="fw2-cds-outline-btn">
                <FolderGit2 />
                <span>导入仓库</span>
              </span>
              <span className="fw2-cds-primary-btn">
                <Plus />
                <span>新建项目</span>
              </span>
            </div>
          </div>

          <div className="fw2-cds-filterbar" data-highlighted={activePin === '03' || undefined}>
            <div className="fw2-cds-filter-tabs">
              <span className="fw2-cds-filter-tab" data-active="true">
                全部项目 <i>20</i>
              </span>
              <span className="fw2-cds-filter-tab">
                运行中 <i>9</i>
              </span>
              <span className="fw2-cds-filter-tab">
                已暂停 <i>7</i>
              </span>
              <span className="fw2-cds-filter-tab">
                已就绪 <i>3</i>
              </span>
            </div>
            <div className="fw2-cds-toolbar-right">
              <span className="fw2-cds-search-slot">
                <Search />
                <span>搜索项目、服务…</span>
                <span className="fw2-cds-search-trail">
                  <kbd>/</kbd>
                  <span>全局</span>
                  <kbd>Ctrl K</kbd>
                </span>
              </span>
              <span className="fw2-cds-select-pill">
                <span>全部环境</span>
                <ChevronDown />
              </span>
              <span className="fw2-cds-select-pill">
                <span>默认排序</span>
                <ChevronDown />
              </span>
              <span className="fw2-cds-view-switch" aria-hidden="true">
                <span data-active="true">
                  <LayoutGrid />
                </span>
                <span>
                  <List />
                </span>
              </span>
            </div>
          </div>

          <div className="fw2-cds-proj-grid" data-highlighted={activePin === '04' || activePin === '06' || undefined}>
            {cdsProjects.map(proj => (
              <article key={proj.name} className="fw2-cds-proj-card">
                <div className="fw2-cds-proj-head">
                  <div className="fw2-cds-proj-name">
                    <span className="fw2-cds-monogram" data-tone={proj.monogramTone}>
                      {proj.monogramTone === 'imp' ? (
                        <svg viewBox="0 0 32 32" className="fw2-cds-mono-svg" aria-hidden="true">
                          <rect x="2" y="2" width="28" height="28" rx="8" fill="rgb(27, 58, 92)" />
                          <rect x="16" y="6.5" width="13.4" height="13.4" rx="3.2" transform="rotate(45 16 6.5)" fill="rgb(255, 255, 255)" />
                          <rect x="13.2" y="13.2" width="5.6" height="5.6" rx="1.4" fill="rgb(27, 58, 92)" />
                          <circle cx="23.5" cy="23.5" r="2.8" fill="rgb(217, 119, 6)" />
                        </svg>
                      ) : proj.monogramTone === 'deepaudit' ? (
                        <svg viewBox="0 0 24 24" className="fw2-cds-mono-svg" aria-hidden="true">
                          <path d="M7.2 17.5a4.2 4.2 0 0 1-.6-8.3A5.6 5.6 0 0 1 17.4 10a3.6 3.6 0 0 1 .4 7.5H7.2Z" fill="rgb(99, 125, 246)" />
                          <circle cx="13.5" cy="13.8" r="2.2" fill="rgb(244, 114, 150)" />
                        </svg>
                      ) : (
                        proj.monogram
                      )}
                    </span>
                    <span>{proj.name}</span>
                  </div>
                  <div className="fw2-cds-proj-status-cluster">
                    <span className="fw2-cds-run-dot" data-state={proj.statusKind}>
                      {proj.statusLabel}
                    </span>
                    <MoreHorizontal className="fw2-cds-more-ico" />
                  </div>
                </div>

                {proj.layout === 'split' && proj.primary && proj.subs && (
                  <div className="fw2-cds-stack-grid">
                    <div className="fw2-cds-stack-tile" data-tall="true">
                      <i className="fw2-cds-tile-dot" aria-hidden="true" />
                      <CdsTechGlyph kind={proj.primary.icon} />
                      <span>{proj.primary.label}</span>
                    </div>
                    <div className="fw2-cds-stack-col">
                      {proj.subs.map(svc => (
                        <div key={svc.label} className="fw2-cds-stack-tile">
                          <span className="fw2-cds-tile-row-lead">
                            <CdsTechGlyph kind={svc.icon} />
                            <span>{svc.label}</span>
                          </span>
                          <i aria-hidden="true" />
                        </div>
                      ))}
                    </div>
                  </div>
                )}

                {proj.layout === 'dual' && proj.subs && (
                  <div className="fw2-cds-stack-dual">
                    {proj.subs.map(svc => (
                      <div key={svc.label} className="fw2-cds-stack-tile" data-tall="true">
                        <i className="fw2-cds-tile-dot" aria-hidden="true" />
                        {svc.icon === 'code' ? <Code2 className="fw2-cds-tech-svg" /> : <CdsTechGlyph kind={svc.icon} />}
                        <span>{svc.label}</span>
                      </div>
                    ))}
                  </div>
                )}

                {proj.layout === 'wide-service' && proj.primary && (
                  <div className="fw2-cds-stack-wide">
                    <div className="fw2-cds-wide-lead">
                      <CdsTechGlyph kind={proj.primary.icon} />
                      <div>
                        <strong>{proj.primary.label}</strong>
                        <small>{proj.primary.sub}</small>
                      </div>
                    </div>
                    <div className="fw2-cds-wide-count">
                      <b>{proj.primary.count}</b>
                      <small>服务</small>
                    </div>
                  </div>
                )}

                {(proj.layout === 'wide-config' || proj.layout === 'wide-repo') && proj.primary && (
                  <div className="fw2-cds-stack-wide" data-muted="true">
                    <div className="fw2-cds-wide-lead">
                      {proj.layout === 'wide-repo' ? (
                        <Github className="fw2-cds-tech-svg" />
                      ) : (
                        <FolderGit2 className="fw2-cds-tech-svg" />
                      )}
                      <div style={{ minWidth: 0 }}>
                        <small>{proj.layout === 'wide-repo' ? '代码仓库' : '项目配置'}</small>
                        <strong>{proj.primary.label}</strong>
                        <small>{proj.primary.sub}</small>
                      </div>
                    </div>
                  </div>
                )}

                <div className="fw2-cds-proj-metrics">
                  <span className="fw2-cds-metric-left">
                    <Box />
                    <span>{proj.online}</span>
                    <Gauge data-hot={proj.cpuHot || undefined} />
                    <span data-hot={proj.cpuHot || undefined}>{proj.cpu}</span>
                  </span>
                  <span>{proj.rate}</span>
                </div>

                <div className="fw2-cds-proj-foot">
                  <span className="fw2-cds-foot-left">
                    <span>{proj.env}</span>
                    {proj.branch && (
                      <>
                        <GitBranch />
                        <span className="fw2-mono">{proj.branch}</span>
                      </>
                    )}
                    <span>{proj.branches}</span>
                  </span>
                  <span style={{ flexShrink: 0 }}>{proj.ago}</span>
                </div>
              </article>
            ))}
          </div>
        </div>
      </div>
    );
  }

  if (isLlmgw) {
    const lgStageVars: CSSProperties =
      stageTheme === 'dark'
        ? ({
            '--fw-brand': 'rgb(167, 139, 250)',
            '--fw-lg-page': 'rgb(3, 8, 10)',
            '--fw-lg-surface': 'rgb(12, 17, 20)',
            '--fw-lg-code': 'rgb(9, 16, 20)',
            '--fw-lg-ink': 'rgb(252, 252, 254)',
            '--fw-lg-sub': 'rgb(196, 196, 204)',
            '--fw-lg-muted': 'rgb(161, 161, 170)',
            '--fw-lg-line': 'rgba(255, 255, 255, 0.1)',
            '--fw-lg-soft': 'rgba(167, 139, 250, 0.14)',
          } as CSSProperties)
        : ({
            '--fw-brand': 'rgb(124, 58, 237)',
            '--fw-lg-page': 'rgb(248, 250, 252)',
            '--fw-lg-surface': 'rgb(255, 255, 255)',
            '--fw-lg-code': 'rgb(241, 245, 249)',
            '--fw-lg-ink': 'rgb(17, 24, 39)',
            '--fw-lg-sub': 'rgb(55, 65, 81)',
            '--fw-lg-muted': 'rgb(75, 85, 99)',
            '--fw-lg-line': 'rgb(229, 231, 235)',
            '--fw-lg-soft': 'rgba(124, 58, 237, 0.1)',
          } as CSSProperties);

    const lgGroups = [
      {
        label: '工作区',
        items: [
          { name: '对话', icon: <MessageSquare size={13} /> },
          { name: '概览', icon: <LayoutDashboard size={13} /> },
          { name: '请求记录', icon: <Activity size={13} />, active: true },
          { name: '调用方', icon: <Tags size={13} /> },
        ],
      },
      {
        label: '路由与开发者',
        items: [
          { name: '公开模型', icon: <Layers3 size={13} /> },
          { name: '上游', icon: <Server size={13} /> },
          { name: '接入密钥', icon: <KeyRound size={13} /> },
        ],
      },
      {
        label: '组织 · 治理 · 设置',
        items: [
          { name: '团队与成员', icon: <Building2 size={13} /> },
          { name: '预算与用量', icon: <CircleDollarSign size={13} /> },
          { name: '审计', icon: <FileClock size={13} /> },
          { name: '服务网关设置', icon: <SlidersHorizontal size={13} /> },
          { name: '控制台设置', icon: <Settings size={13} /> },
        ],
      },
    ];

    const lgPulse = [
      { label: '请求量', value: '18.4 万' },
      { label: '成功率', value: '99.94%' },
      { label: 'P95 耗时', value: '412 ms' },
      { label: '速率（末 15 分）', value: '128 / 分' },
      { label: 'Token（输入+输出）', value: '4,820 万' },
      { label: '调用身份（UserID）', value: '36' },
    ];

    return (
      <div
        className="fw2-lg-real-shell"
        data-stage-theme={stageTheme}
        style={lgStageVars}
        aria-label={`${profile.systemName} 实时外壳快照`}
      >
        <header className="fw2-lg-header" data-highlighted={activePin === '02' || undefined}>
          <div className="fw2-btn-row" style={{ gap: '0.625rem' }}>
            <div className="fw2-lg-brand-row">
              <span className="fw2-lg-brand-mark">
                <Activity size={14} />
              </span>
              <strong style={{ fontSize: '0.8438rem' }}>LLM Gateway</strong>
            </div>
            <span className="fw2-lg-tenant-box">
              <Building2 size={12} />
              <span style={{ color: 'var(--fw-lg-muted)' }}>组织</span>
              <strong>prd-agent-prod</strong>
              <ChevronDown size={11} />
            </span>
          </div>

          <span className="fw2-lg-global-search">
            <span className="fw2-btn-row" style={{ gap: '0.375rem' }}>
              <Search size={13} />
              <span>按 requestId 定位请求</span>
            </span>
            <kbd>Enter</kbd>
          </span>

          <div className="fw2-btn-row" style={{ gap: '0.625rem' }}>
            <span className="fw2-btn-row" style={{ gap: '0.25rem', color: 'var(--fw-lg-sub)' }}>
              <BookOpen size={13} />
              <span>相关教程</span>
              <ArrowUpRight size={11} />
            </span>
            <span className="fw2-btn-row" style={{ gap: '0.25rem', color: 'var(--fw-lg-sub)' }}>
              <BookOpen size={13} />
              <span>文档</span>
            </span>
            <span className="fw2-lg-tenant-box">
              <strong>admin</strong>
              <ChevronDown size={11} />
            </span>
          </div>
        </header>

        <div className="fw2-lg-body">
          <aside className="fw2-lg-sidebar" aria-label="LLMGW 六组语义侧栏" data-highlighted={activePin === '01' || activePin === '05' || undefined}>
            <div className="fw2-lg-side-head">
              <span>工作空间</span>
              <PanelLeftClose size={14} />
            </div>
            {lgGroups.map(group => (
              <div key={group.label} className="fw2-lg-group">
                <div className="fw2-lg-group-label">{group.label}</div>
                {group.items.map(item => (
                  <span key={item.name} className="fw2-lg-nav-item" data-active={item.active || undefined}>
                    {item.icon}
                    <span>{item.name}</span>
                  </span>
                ))}
              </div>
            ))}
            <div className="fw2-lg-bug-foot">
              <span className="fw2-btn-row" style={{ gap: '0.375rem' }}>
                <Bug size={13} />
                <span>提交缺陷</span>
              </span>
              <kbd>Ctrl+B</kbd>
            </div>
          </aside>

          <div className="fw2-lg-content">
            <div className="fw2-lg-pulse-wrap" data-highlighted={activePin === '03' || undefined}>
              <div className="fw2-btn-row" style={{ justifyContent: 'space-between' }}>
                <strong style={{ fontSize: '1rem' }}>请求记录</strong>
                <div className="fw2-btn-row" style={{ gap: '0.375rem' }}>
                  <span className="fw2-stag" data-tone="ok">
                    网关服务可连接 · 上游 12/12
                  </span>
                  <span className="fw2-lg-tenant-box" style={{ height: '1.625rem' }}>
                    <span>24 小时</span>
                    <strong style={{ color: 'var(--fw-brand)' }}>7 天</strong>
                    <span>30 天</span>
                  </span>
                </div>
              </div>
              <div className="fw2-lg-pulse-grid">
                {lgPulse.map(fact => (
                  <div key={fact.label} className="fw2-lg-pulse-cell">
                    <span>{fact.label}</span>
                    <strong>{fact.value}</strong>
                  </div>
                ))}
              </div>
            </div>

            <div className="fw2-lg-work-split" data-highlighted={activePin === '04' || undefined}>
              <div style={{ overflowX: 'auto' }}>
                <table className="fw2-lg-table">
                  <thead>
                    <tr>
                      <th>Request ID</th>
                      <th>调用方</th>
                      <th>公开模型</th>
                      <th>TTFT</th>
                      <th>状态</th>
                    </tr>
                  </thead>
                  <tbody>
                    <tr>
                      <td className="fw2-mono">req_9f3a81c2</td>
                      <td>prd-api.review</td>
                      <td>claude-sonnet-4</td>
                      <td>380 ms</td>
                      <td>
                        <span className="fw2-stag" data-tone="ok">
                          200 命中
                        </span>
                      </td>
                    </tr>
                    <tr data-selected="true">
                      <td className="fw2-mono" style={{ fontWeight: 700 }}>
                        req_9f3a81b9
                      </td>
                      <td>cds.design-audit</td>
                      <td>gemini-2.5-pro</td>
                      <td>640 ms</td>
                      <td>
                        <span className="fw2-stag" data-tone="warn">
                          2 跳 · 故障转移
                        </span>
                      </td>
                    </tr>
                    <tr>
                      <td className="fw2-mono">req_9f3a81a4</td>
                      <td>map.defect-triage</td>
                      <td>gpt-4.1</td>
                      <td>290 ms</td>
                      <td>
                        <span className="fw2-stag" data-tone="ok">
                          200 命中
                        </span>
                      </td>
                    </tr>
                    <tr>
                      <td className="fw2-mono">req_9f3a8190</td>
                      <td>prd-api.weekly</td>
                      <td>claude-sonnet-4</td>
                      <td>405 ms</td>
                      <td>
                        <span className="fw2-stag" data-tone="ok">
                          200 命中
                        </span>
                      </td>
                    </tr>
                    <tr>
                      <td className="fw2-mono">req_9f3a817c</td>
                      <td>prd-api.doc-diff</td>
                      <td>gemini-2.5-flash</td>
                      <td>165 ms</td>
                      <td>
                        <span className="fw2-stag" data-tone="ok">
                          200 命中
                        </span>
                      </td>
                    </tr>
                    <tr>
                      <td className="fw2-mono">req_9f3a8163</td>
                      <td>cds.plan-review</td>
                      <td>claude-sonnet-4</td>
                      <td>512 ms</td>
                      <td>
                        <span className="fw2-stag" data-tone="ok">
                          200 命中
                        </span>
                      </td>
                    </tr>
                    <tr>
                      <td className="fw2-mono">req_9f3a814e</td>
                      <td>map.visual-prompt</td>
                      <td>gpt-4.1-mini</td>
                      <td>218 ms</td>
                      <td>
                        <span className="fw2-stag" data-tone="ok">
                          200 命中
                        </span>
                      </td>
                    </tr>
                    <tr>
                      <td className="fw2-mono">req_9f3a812b</td>
                      <td>imp.field-ocr</td>
                      <td>gemini-2.5-flash</td>
                      <td>244 ms</td>
                      <td>
                        <span className="fw2-stag" data-tone="ok">
                          200 命中
                        </span>
                      </td>
                    </tr>
                  </tbody>
                </table>
              </div>

              <aside className="fw2-lg-drawer" aria-label="GenerationDetailsDrawer 调用链详情抽屉">
                <div className="fw2-btn-row" style={{ justifyContent: 'space-between' }}>
                  <strong>GenerationDetailsDrawer</strong>
                  <span className="fw2-stag" data-tone="info">
                    脱敏已落盘
                  </span>
                </div>
                <span style={{ color: 'var(--fw-lg-sub)' }}>
                  1. 主池 <code>anthropic-hk</code> 429 (180ms) -&gt; 2. 备池 <code>vertex-sg</code> 200 (460ms)
                </span>
                <pre className="fw2-lg-code-slot">{`{\n  "requestId": "req_9f3a81b9",\n  "upstream": "vertex-sg",\n  "status": 200,\n  "ttftMs": 640,\n  "auth": "[REDACTED]",\n  "tokens": { "in": 1820, "out": 590 }\n}`}</pre>
              </aside>
            </div>
          </div>
        </div>
      </div>
    );
  }

  /* 自定义特殊框架通用外壳兜底（不画假浏览器三圆点） */
  return (
    <div
      className="fw2-desktop-bento"
      data-stage-theme={stageTheme}
      aria-label={`${profile.systemName} 实时外壳快照`}
    >
      <div className="fw2-browser-win">
        <div className="fw2-browser-chrome" data-highlighted={activePin === '02' || undefined}>
          <strong style={{ fontSize: '0.8125rem' }}>{p.topBarBreadcrumb}</strong>
          <div className="fw2-btn-row">
            {p.topBarPills.slice(0, 2).map(pill => (
              <span key={pill} className="fw2-stag" data-tone="info">
                {pill}
              </span>
            ))}
            <span className="fw2-brand-btn" style={{ minHeight: '1.6875rem', padding: '0 0.625rem', fontSize: '0.75rem' }}>
              {p.primaryCta}
            </span>
          </div>
        </div>

        <div className="fw2-browser-layout">
          <aside className="fw2-browser-rail" aria-label="全局导航示意" data-highlighted={activePin === '01' || undefined}>
            <div style={{ fontWeight: 750, padding: '0.25rem 0.5rem', color: 'var(--fw-brand)', fontSize: '0.7813rem' }}>
              {profile.systemName}
            </div>
            {p.railItems.slice(0, 6).map((item, idx) => (
              <div key={item} className="fw2-browser-nav" data-active={idx === 0 || undefined}>
                <span>{item}</span>
              </div>
            ))}
          </aside>

          <div className="fw2-browser-main" data-highlighted={activePin === '04' || activePin === '03' || undefined}>
            <div className="fw2-browser-cards-grid">
              {p.workspaceRows.slice(0, 3).map(row => (
                <div key={row.title} className="fw2-device-card">
                  <div className="fw2-btn-row" style={{ justifyContent: 'space-between' }}>
                    <strong>{row.title}</strong>
                    <span className="fw2-stag" data-tone={row.tone}>
                      {row.status}
                    </span>
                  </div>
                  <span style={{ color: 'var(--fw-stage-muted)', fontSize: '0.75rem' }}>{row.meta}</span>
                </div>
              ))}
            </div>
          </div>
        </div>
      </div>

      <div className="fw2-bento-side">
        <div className="fw2-bento-tile" data-highlighted={activePin === '05' || undefined}>
          <div className="fw2-btn-row" style={{ justifyContent: 'space-between' }}>
            <strong style={{ fontSize: '0.8125rem' }}>核心交互控件速览</strong>
            <code style={{ fontSize: '0.75rem', color: 'var(--fw-stage-muted)' }}>{profile.agentManifest.shellMarker}</code>
          </div>
          <div className="fw2-btn-row">
            <span className="fw2-brand-btn">{p.primaryCta}</span>
            <span className="fw2-sec-btn">次要操作</span>
            <span className="fw2-danger-outline-btn">风险拦截</span>
          </div>
        </div>
      </div>
    </div>
  );
}

/* ============================================================================
 * 画板上方三段式便签导读卡（定义 / 怎么做到 / 越界代价与门禁）
 * ============================================================================ */
function StickyArtboardBriefCard({
  brief,
}: {
  brief: Pick<ArtboardStickyBrief, 'definition' | 'howTo' | 'costOfViolation'>;
}) {
  return (
    <div className="fw2-sticky-brief">
      <div className="fw2-sticky-block">
        <span className="fw2-sticky-label">定义</span>
        <p className="fw2-sticky-text">{brief.definition}</p>
      </div>
      <div className="fw2-sticky-block">
        <span className="fw2-sticky-label">怎么做到（人 + 智能体）</span>
        <p className="fw2-sticky-text">{brief.howTo}</p>
      </div>
      <div className="fw2-sticky-block">
        <span className="fw2-sticky-label" data-warn="true">
          越界代价与门禁
        </span>
        <p className="fw2-sticky-text">{brief.costOfViolation}</p>
      </div>
    </div>
  );
}

/* ============================================================================
 * 系统外层约束机制弹窗：显式展示「当前是什么约束（如【宽松】）」并支持实时切换持久化
 * ============================================================================ */
function MetaGovernanceDialog({
  open,
  activeTier,
  onChangeActiveTier,
  onClose,
  feedback,
}: {
  open: boolean;
  activeTier: GovernanceTierId;
  onChangeActiveTier: (next: GovernanceTierId) => void;
  onClose: () => void;
  feedback?: ReactNode;
}) {
  if (!open) return null;
  const currentSpec = GOVERNANCE_TIERS.find(t => t.id === activeTier) ?? GOVERNANCE_TIERS[2];

  return (
    <Dialog open onOpenChange={next => !next && onClose()}>
      <DialogContent
        className="dw-modal dw-surface fw2-meta-modal"
        data-testid="meta-governance-dialog"
        aria-label="框架外层约束机制与当前约束状态"
      >
        <DialogTitle>系统外层约束机制（框架的框架）</DialogTitle>
        <DialogDescription>
          设计框架本身纯粹定义该系统的外壳、原则、令牌、组件与通用状态；模块或稿件在引用框架时，由系统外层按以下三个等级执行约束管理。
        </DialogDescription>
        {feedback}

        <div className="fw2-current-tier-banner" data-testid="current-constraint-banner">
          <div style={{ display: 'grid', gap: '3px' }}>
            <div className="fw2-btn-row">
              <strong>当前工作区生效约束：【{currentSpec.name}】</strong>
              <GovernanceTierBadge tier={currentSpec.id} />
            </div>
            <span className="dw-muted" style={{ fontSize: '0.7813rem' }}>
              {currentSpec.tagline} — {currentSpec.gatePolicy}
            </span>
          </div>
          <div className="fw2-seg" role="group" aria-label="切换当前生效约束">
            {GOVERNANCE_TIERS.map(t => (
              <button
                key={t.id}
                type="button"
                data-testid={`switch-active-tier-${t.id}`}
                aria-pressed={activeTier === t.id}
                onClick={() => onChangeActiveTier(t.id)}
              >
                设为【{t.name}】
              </button>
            ))}
          </div>
        </div>

        <div className="fw2-tiers-grid">
          {GOVERNANCE_TIERS.map(tier => (
            <article key={tier.id} className="fw2-tier-card" data-active={activeTier === tier.id || undefined}>
              <div className="fw2-btn-row" style={{ justifyContent: 'space-between' }}>
                <GovernanceTierBadge tier={tier.id} />
                <span className="fw2-chip">{activeTier === tier.id ? '当前生效' : `等级 ${tier.order}`}</span>
              </div>
              <h3>
                {tier.order}、{tier.name}（{tier.tagline}）
              </h3>
              <p>{tier.summary}</p>
              <dl className="fw2-tier-dl">
                <dt>规范粒度</dt>
                <dd>
                  <strong>{tier.scopeBadge}</strong> — {tier.coverageSummary}
                </dd>
                <dt>缺项策略</dt>
                <dd>{tier.uncoveredPolicy}</dd>
                <dt>覆盖权限</dt>
                <dd>{tier.overridePolicy}</dd>
                <dt>多框架</dt>
                <dd>{tier.multiFrameworkPolicy}</dd>
                <dt>门禁力度</dt>
                <dd>{tier.gatePolicy}</dd>
                <dt>适用场景</dt>
                <dd>{tier.bestFor}</dd>
              </dl>
            </article>
          ))}
        </div>

        <footer style={{ display: 'flex', justifyContent: 'flex-end' }}>
          <button type="button" className="ep-button ep-button--primary" data-testid="close-meta-governance" onClick={onClose}>
            完成并收起
          </button>
        </footer>
      </DialogContent>
    </Dialog>
  );
}

/* ============================================================================
 * 特殊框架自定义权限弹窗：在线追加/编辑 05+ 专属扩展画板 & 豁免不适用的标准小节
 * ============================================================================ */
const DEFAULT_WORKBENCH_EXEMPT_REASON =
  '本特殊框架采用自由画布/单列终端承载，豁免常规桌面多区块工作台入口表。';

export function nextUnusedCustomBoardNo(existingBoards: readonly Pick<CustomFrameworkBoard, 'no'>[]): string {
  const used = new Set(
    existingBoards
      .map(item => Number.parseInt(item.no, 10))
      .filter(num => Number.isFinite(num) && num >= 5),
  );
  let candidate = used.size ? Math.max(...used) + 1 : 5;
  if (candidate > 99) {
    candidate = 5;
    while (used.has(candidate) && candidate < 99) candidate += 1;
  }
  return String(candidate).padStart(2, '0');
}

function CustomBoardEditorDialog({
  open,
  frameworkId,
  existingBoards,
  disabledSections,
  onSave,
  onClose,
  feedback,
}: {
  open: boolean;
  frameworkId: string;
  existingBoards: CustomFrameworkBoard[];
  disabledSections?: Record<string, string>;
  onSave: (payload: { board?: CustomFrameworkBoard; disabledSections?: Record<string, string> }) => Promise<boolean> | boolean;
  onClose: () => void;
  feedback?: ReactNode;
}) {
  const nextNo = nextUnusedCustomBoardNo(existingBoards);
  const [boardNo, setBoardNo] = useState(nextNo);
  const [shortTitle, setShortTitle] = useState('专属领域协议');
  const [definition, setDefinition] = useState('承载常规五画板未涵盖的特殊硬件交互、自由画布手势或专有业务协议。');
  const [howTo, setHowTo] = useState('按下方结构化规则卡与协议代码块接入，保持与主系统根令牌一致。');
  const [costOfViolation, setCostOfViolation] = useState('私自散落未登记的专有手势或协议参数将导致跨端行为失控。');
  const [sectionKind, setSectionKind] = useState<'cards' | 'kv' | 'code' | 'sandbox'>('cards');
  const [sectionTitle, setSectionTitle] = useState('特殊场景专属交互与协议约定');
  const [card1Title, setCard1Title] = useState('01 专属交互形态契约');
  const [card1Body, setCard1Body] = useState('明确特殊画布或终端硬件的主触发方式、焦点反馈与降级兜底路径。');
  const card2Title = '02 根令牌与无障碍继承';
  const card2Body = '即使豁免常规表格布局，文字对比度与双主题令牌仍须 100% 遵循系统底线。';
  const [exemptDesktopTable, setExemptDesktopTable] = useState(Boolean(disabledSections?.['01.workbench']));
  const [exemptReason, setExemptReason] = useState(
    disabledSections?.['01.workbench'] ?? DEFAULT_WORKBENCH_EXEMPT_REASON,
  );

  useEffect(() => {
    if (!open) return;
    setBoardNo(nextUnusedCustomBoardNo(existingBoards));
    setExemptDesktopTable(Boolean(disabledSections?.['01.workbench']));
    setExemptReason(disabledSections?.['01.workbench'] ?? DEFAULT_WORKBENCH_EXEMPT_REASON);
  }, [open, frameworkId, existingBoards, disabledSections]);

  if (!open) return null;

  const handleSubmit = async () => {
    if (!shortTitle.trim()) return;
    const trimmedNo = boardNo.trim();
    const resolvedNo =
      /^\d+$/.test(trimmedNo) && Number(trimmedNo) >= 5 && Number(trimmedNo) <= 99
        ? trimmedNo.padStart(2, '0')
        : nextNo;
    const section: CustomFrameworkSection =
      sectionKind === 'code'
        ? {
            id: `sec-${resolvedNo}-code`,
            kind: 'code',
            title: sectionTitle.trim() || shortTitle.trim(),
            codeLanguage: 'json',
            codeSample: JSON.stringify(
              { frameworkId, customBoard: resolvedNo, mode: 'special-extension', themeTokenDriven: true },
              null,
              2,
            ),
            ruleNote: '机器可读扩展配置示例，随 tokens.profile.customBoards 持久化。',
          }
        : sectionKind === 'kv'
          ? {
              id: `sec-${resolvedNo}-kv`,
              kind: 'kv',
              title: sectionTitle.trim() || shortTitle.trim(),
              items: [
                { label: '01 适用终端/媒介', value: card1Title.trim() + ' — ' + card1Body.trim() },
                { label: '02 令牌与门禁底线', value: card2Title.trim() + ' — ' + card2Body.trim() },
              ],
            }
          : sectionKind === 'sandbox'
            ? {
                id: `sec-${resolvedNo}-sandbox`,
                kind: 'sandbox',
                title: sectionTitle.trim() || shortTitle.trim(),
                sandboxPrompt: card1Body.trim(),
                ruleNote: card2Body.trim(),
              }
            : {
                id: `sec-${resolvedNo}-cards`,
                kind: 'cards',
                title: sectionTitle.trim() || shortTitle.trim(),
                cards: [
                  { badge: `${resolvedNo}.1`, title: card1Title.trim(), body: card1Body.trim(), rule: '特殊框架硬约束' },
                  { badge: `${resolvedNo}.2`, title: card2Title.trim(), body: card2Body.trim(), rule: '双主题根令牌对齐' },
                ],
              };

    const board: CustomFrameworkBoard = {
      no: resolvedNo,
      shortTitle: shortTitle.trim(),
      eyebrow: `${frameworkId} · 特殊框架自定义权限扩展画板`,
      headline: `${resolvedNo} · ${shortTitle.trim()}`,
      lead: definition.trim(),
      brief: {
        definition: definition.trim(),
        howTo: howTo.trim(),
        costOfViolation: costOfViolation.trim(),
      },
      sections: [section],
    };

    const nextDisabled = { ...(disabledSections ?? {}) };
    if (exemptDesktopTable && exemptReason.trim()) {
      nextDisabled['01.workbench'] = exemptReason.trim();
    } else {
      delete nextDisabled['01.workbench'];
    }

    const ok = await onSave({ board, disabledSections: nextDisabled });
    if (ok === false) return;
    onClose();
  };

  return (
    <Dialog open onOpenChange={next => !next && onClose()}>
      <DialogContent className="dw-modal dw-surface fw2-modal-box" data-testid="custom-board-dialog" aria-label="特殊框架自定义扩展画板">
        <DialogTitle>特殊框架自定义权限 · 追加扩展画板（{frameworkId}）</DialogTitle>
        <DialogDescription>
          除标准 00-04 五画板外，特殊领域框架（如自由画布、视频分镜、工业硬件终端、CLI 交互）可追加 05+ 专属画板，并显式豁免不适用的标准小节。
        </DialogDescription>
        {feedback}

        <div style={{ display: 'grid', gridTemplateColumns: '6.5rem minmax(0, 1fr)', gap: '0.625rem' }}>
          <label>
            画板编号
            <input
              data-testid="custom-board-no-input"
              value={boardNo}
              onChange={e => setBoardNo(e.target.value)}
              placeholder="05"
            />
          </label>
          <label>
            扩展画板标题
            <input
              data-testid="custom-board-title-input"
              value={shortTitle}
              onChange={e => setShortTitle(e.target.value)}
              placeholder="例如：硬件扫码与离线协议"
            />
          </label>
        </div>

        <label>
          导读便签 · 定义
          <input value={definition} onChange={e => setDefinition(e.target.value)} />
        </label>

        <div style={{ display: 'grid', gridTemplateColumns: 'repeat(2, minmax(0, 1fr))', gap: '0.625rem' }}>
          <label>
            导读便签 · 怎么做到
            <input value={howTo} onChange={e => setHowTo(e.target.value)} />
          </label>
          <label>
            导读便签 · 越界代价
            <input value={costOfViolation} onChange={e => setCostOfViolation(e.target.value)} />
          </label>
        </div>

        <label>
          内容呈现形态
          <select
            data-testid="custom-board-kind-select"
            value={sectionKind}
            onChange={e => setSectionKind(e.target.value as 'cards' | 'kv' | 'code' | 'sandbox')}
          >
            <option value="cards">结构化规则卡片组（Cards）</option>
            <option value="kv">专属参数键值对照表（Key-Value）</option>
            <option value="code">机器可读协议代码块（Code）</option>
            <option value="sandbox">交互试播沙盒标本（Sandbox）</option>
          </select>
        </label>

        <div style={{ display: 'grid', gridTemplateColumns: 'repeat(2, minmax(0, 1fr))', gap: '0.625rem' }}>
          <label>
            区块主标题
            <input value={sectionTitle} onChange={e => setSectionTitle(e.target.value)} />
          </label>
          <label>
            核心条款标题
            <input value={card1Title} onChange={e => setCard1Title(e.target.value)} />
          </label>
        </div>

        <label>
          核心条款一说明
          <textarea value={card1Body} onChange={e => setCard1Body(e.target.value)} />
        </label>

        <label className="fw2-check-row">
          <input
            type="checkbox"
            data-testid="custom-exempt-toggle"
            checked={exemptDesktopTable}
            onChange={e => setExemptDesktopTable(e.target.checked)}
          />
          <span>同时显式豁免 `01.workbench` 标准工作台区块（免填不适用假数据）</span>
        </label>

        {exemptDesktopTable && (
          <label>
            显式豁免理由
            <input value={exemptReason} onChange={e => setExemptReason(e.target.value)} />
          </label>
        )}

        <footer>
          <button type="button" className="ep-button" onClick={onClose}>
            取消
          </button>
          <button
            type="button"
            className="ep-button ep-button--primary"
            data-testid="save-custom-board-btn"
            disabled={!shortTitle.trim()}
            onClick={handleSubmit}
          >
            保存扩展画板并更新画廊
          </button>
        </footer>
      </DialogContent>
    </Dialog>
  );
}

/* ============================================================================
 * 画板 05+：特殊框架自定义扩展画板渲染器（支持 cards / table / kv / code / sandbox）
 * ============================================================================ */
function ArtboardCustomBoard({
  board,
  profile,
  standalone,
  onRemove,
}: {
  board: CustomFrameworkBoard;
  profile: DesignFrameworkProfile;
  standalone?: boolean;
  onRemove?: (no: string) => void;
}) {
  const [sandboxActive, setSandboxActive] = useState(false);
  const [copiedCode, setCopiedCode] = useState('');

  return (
    <div className="fw2-paper" style={frameworkBrandStyle(profile)} data-fw-screen={standalone ? `custom-${board.no}` : undefined} data-testid={`custom-artboard-${board.no}`}>
      <header className="fw2-sheet-hero">
        <div className="fw2-sheet-eyebrow-row">
          <span className="fw2-eyebrow-pill">{board.eyebrow ?? `${profile.systemName} · 特殊框架专属扩展画板 ${board.no}`}</span>
          <div className="fw2-btn-row">
            <span className="fw2-chip" data-ok="true">
              自定义权限扩展 · {board.no}
            </span>
            {onRemove && (
              <button
                type="button"
                className="ep-button"
                data-testid={`remove-custom-board-${board.no}`}
                onClick={() => onRemove(board.no)}
              >
                <Trash2 size={13} />
                移除此扩展板
              </button>
            )}
          </div>
        </div>
        <h2 className="fw2-sheet-title">{board.headline ?? `${board.no} · ${board.shortTitle}`}</h2>
        <p className="fw2-sheet-lead">{board.lead ?? board.brief.definition}</p>
      </header>

      {board.sections.map(sec => (
        <section key={sec.id} className="fw2-sec" aria-label={sec.title}>
          <div className="fw2-sec-heading-stack">
            <h3 className="fw2-sec-title">{sec.title}</h3>
            {sec.subtitle && <p className="fw2-sec-sub">{sec.subtitle}</p>}
          </div>

          {sec.kind === 'cards' && sec.cards && (
            <div className="fw2-custom-cards-grid">
              {sec.cards.map(card => (
                <article key={card.title} className="fw2-pcard">
                  <div className="fw2-pcard-head">
                    {card.badge && <span className="fw2-chip">{card.badge}</span>}
                    <strong>{card.title}</strong>
                  </div>
                  <p>{card.body}</p>
                  {card.rule && <small>{card.rule}</small>}
                </article>
              ))}
            </div>
          )}

          {sec.kind === 'table' && sec.columns && (
            <div className="fw2-clean-table-wrap">
              <table className="fw2-clean-table">
                <thead>
                  <tr>
                    {sec.columns.map(col => (
                      <th key={col} scope="col">
                        {col}
                      </th>
                    ))}
                  </tr>
                </thead>
                <tbody>
                  {(sec.rows ?? []).map((cells, rIdx) => (
                    <tr key={rIdx}>
                      {cells.map((cell, cIdx) => (
                        <td key={cIdx}>{cIdx === 0 ? <strong>{cell}</strong> : cell}</td>
                      ))}
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}

          {sec.kind === 'kv' && sec.items && (
            <div className="fw2-clean-table-wrap">
              <table className="fw2-clean-table">
                <tbody>
                  {sec.items.map(pair => (
                    <tr key={pair.label}>
                      <td className="fw2-kv-key">{pair.label}</td>
                      <td>{pair.value}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}

          {sec.kind === 'code' && (
            <div style={{ display: 'grid', gap: '0.5rem' }}>
              <div className="fw2-btn-row" style={{ justifyContent: 'space-between' }}>
                <span className="fw2-chip">{sec.codeLanguage ?? 'json'}</span>
                <button
                  type="button"
                  className="ep-button"
                  onClick={() => {
                    setCopiedCode(sec.id);
                    try {
                      void navigator.clipboard?.writeText(sec.codeSample ?? '');
                    } catch {
                      /* sandbox fallback */
                    }
                  }}
                >
                  <Copy size={13} />
                  {copiedCode === sec.id ? '已复制协议' : '复制协议代码'}
                </button>
              </div>
              <pre className="fw2-custom-code-box">{sec.codeSample}</pre>
            </div>
          )}

          {sec.kind === 'sandbox' && (
            <div className="fw2-custom-sandbox">
              <div>{sec.sandboxPrompt ?? '点击下方按钮验证特殊框架自定义交互状态切换。'}</div>
              <div className="fw2-btn-row">
                <button
                  type="button"
                  className="ep-button ep-button--primary"
                  aria-pressed={sandboxActive}
                  onClick={() => setSandboxActive(v => !v)}
                >
                  {sandboxActive ? '已激活自定义扩展态' : '触发自定义交互试播'}
                </button>
                <span className="fw2-stag" data-tone={sandboxActive ? 'ok' : 'info'}>
                  {sandboxActive ? '运行就绪' : '待触发'}
                </span>
              </div>
            </div>
          )}

          {sec.ruleNote && <p className="fw2-info-callout">{sec.ruleNote}</p>}
        </section>
      ))}
    </div>
  );
}

function TierScopeModeStrip({
  activeTier,
  onChangeTier,
  rightSlot,
}: {
  activeTier: GovernanceTierId;
  onChangeTier?: (next: GovernanceTierId) => void;
  rightSlot?: ReactNode;
}) {
  const spec = GOVERNANCE_TIERS.find(t => t.id === activeTier) ?? GOVERNANCE_TIERS[2];
  return (
    <div className="fw2-tier-mode-strip" data-tier={spec.id} data-testid={`tier-mode-strip-${spec.id}`}>
      <div className="fw2-tier-mode-copy">
        <div className="fw2-btn-row" style={{ gap: '0.4375rem' }}>
          <GovernanceTierBadge tier={spec.id} />
          <strong>{spec.scopeBadge}</strong>
        </div>
        <span>{spec.coverageSummary}</span>
      </div>
      <div className="fw2-btn-row">
        {rightSlot}
        {onChangeTier && (
          <div className="fw2-seg" role="group" aria-label="切换框架规范粒度等级">
            <button
              type="button"
              data-testid="tier-pill-strict"
              aria-pressed={activeTier === 'strict'}
              onClick={() => onChangeTier('strict')}
            >
              严格 (36全组件)
            </button>
            <button
              type="button"
              data-testid="tier-pill-standard"
              aria-pressed={activeTier === 'standard'}
              onClick={() => onChangeTier('standard')}
            >
              标准 (色彩+参照包)
            </button>
            <button
              type="button"
              data-testid="tier-pill-loose"
              aria-pressed={activeTier === 'loose'}
              onClick={() => onChangeTier('loose')}
            >
              宽松 (极简引导)
            </button>
          </div>
        )}
      </div>
    </div>
  );
}

/* ============================================================================
 * 画板 00（框架首页）：实时基准截图 + 01–05 外壳重要元素硬约定 + 初衷边界 + Agent 机器契约
 * ============================================================================ */
function Artboard00Home({
  profile,
  framework,
  revision,
  showAgentFirst,
  standalone,
  onNavigateTab,
  activeTier = 'loose',
  onChangeTier,
}: {
  profile: DesignFrameworkProfile;
  framework?: Framework;
  revision?: FrameworkRevision;
  showAgentFirst?: boolean;
  standalone?: boolean;
  onNavigateTab?: (tab: (typeof frameworkTabs)[number]) => void;
  activeTier?: GovernanceTierId;
  onChangeTier?: (next: GovernanceTierId) => void;
}) {
  const [copiedCli, setCopiedCli] = useState(false);
  const [copiedColor, setCopiedColor] = useState('');
  const [pinnedPin, setPinnedPin] = useState<string>('');
  const [hoveredPin, setHoveredPin] = useState<string>('');
  const activePin = hoveredPin || pinnedPin;
  const [stageTheme, setStageTheme] = useState<'light' | 'dark'>('light');
  const [stageView, setStageView] = useState<'mockup' | 'shots'>('mockup');
  const [selectedShotId, setSelectedShotId] = useState<string>('');
  const [showSkeletonCode, setShowSkeletonCode] = useState(false);
  const [showRuleSources, setShowRuleSources] = useState(false);
  const [showAgentDetail, setShowAgentDetail] = useState(false);
  useEffect(() => {
    setShowSkeletonCode(false);
    setShowRuleSources(false);
    setShowAgentDetail(false);
  }, [profile.id, revision?.version]);
  const manifest = profile.agentManifest;
  const charter = charterOf(revision);
  const rawOnly = hasRawMaterialWithoutProfile(revision);
  const mobile = isMobileFramework(profile);
  const shots = profile.livePreview.screenshots ?? (profile.id === 'FW-CDS-UI' ? CDS_LIVE_SHOTS : undefined);
  const activeShot = shots?.find(s => s.id === selectedShotId) ?? shots?.[stageTheme === 'dark' && shots.length > 1 ? 1 : 0];
  const applyStageTheme = (next: 'light' | 'dark') => {
    setStageTheme(next);
    const pairedShot = next === 'dark' ? shots?.[1] : shots?.[0];
    if (pairedShot) setSelectedShotId(pairedShot.id);
  };

  const copyScaffold = () => {
    setCopiedCli(true);
    try {
      void navigator.clipboard?.writeText(manifest.scaffoldCli);
    } catch {
      /* sandbox fallback */
    }
  };

  const selectedAnatomy = profile.shellConventions.find(item => item.pin === activePin);

  const agentExpanded = !rawOnly || Boolean(showAgentFirst) || showAgentDetail;
  const agentContractPanel = (
    <section
      className={rawOnly && !showAgentFirst ? 'fw2-fold-panel' : 'fw2-spec-panel'}
      aria-label="智能体机器接入契约"
      data-testid="agent-manifest-card"
    >
      <div className="fw2-sec-head">
        <div className="fw2-btn-row">
          <Bot size={15} style={{ color: 'var(--fw-brand)' }} />
          <h3 className="fw2-sec-title">
            给智能体的接入契约（{manifest.frameworkId} v{revision?.version ?? manifest.version}）
          </h3>
          <span className="fw2-chip" data-ok="true">
            shellMarker: {manifest.shellMarker}
          </span>
        </div>
        <div className="fw2-btn-row">
          <button type="button" className="ep-button" onClick={copyScaffold}>
            <Copy size={13} />
            {copiedCli ? '已复制口令' : '复制 Agent 脚手架'}
          </button>
          {rawOnly && !showAgentFirst && (
            <button
              type="button"
              className="ep-button"
              aria-expanded={showAgentDetail}
              onClick={() => setShowAgentDetail(v => !v)}
            >
              {showAgentDetail ? '收起接入字段' : '展开接入字段'}
              <ChevronDown size={13} style={showAgentDetail ? { transform: 'rotate(180deg)' } : undefined} />
            </button>
          )}
        </div>
      </div>
      {agentExpanded && (
        <>
          <div className="fw2-clean-table-wrap">
            <table className="fw2-clean-table">
              <tbody>
                <tr>
                  <td className="fw2-kv-key">正式模块</td>
                  <td>
                    <code>{manifest.repoModule}</code> · 壳组件 <code>{manifest.shellComponent}</code>
                  </td>
                </tr>
                <tr>
                  <td className="fw2-kv-key">唯一令牌源</td>
                  <td>
                    <code>{manifest.tokensSource}</code>（禁止硬编码私有色值）
                  </td>
                </tr>
                <tr>
                  <td className="fw2-kv-key">权威规则源</td>
                  <td>
                    <code>{manifest.rulesSource}</code>
                  </td>
                </tr>
                <tr>
                  <td className="fw2-kv-key">门禁硬判据</td>
                  <td>{manifest.hardGates.join('；')}</td>
                </tr>
              </tbody>
            </table>
          </div>
          <div className="fw2-agent-cli">
            <code>{manifest.scaffoldCli}</code>
          </div>
        </>
      )}
    </section>
  );

  const charterProblems = charter?.problems.length ? charter.problems : profile.charterSummary.problems;
  const charterNonGoals = charter?.nonGoals.length ? charter.nonGoals : profile.charterSummary.nonGoals;
  const charterPanel = (
    <section className="fw2-spec-panel" aria-label="框架初衷与适用范围">
      <div className="fw2-sec-head">
        <h3 className="fw2-sec-title">设计初衷、适用范围与系统边界（Charter）</h3>
        <span className="fw2-chip">维护：{charter?.owner ?? profile.charterSummary.owner}</span>
      </div>
      <div className="fw2-charter-grid-2">
        <div className="fw2-charter-card">
          <span className="fw2-charter-k">设计初衷</span>
          <p>{charter?.intent ?? profile.charterSummary.intent}</p>
        </div>
        <div className="fw2-charter-card">
          <span className="fw2-charter-k">适用范围</span>
          <p>
            {charter
              ? [charter.scope.system, charter.scope.modules.join('、')].filter(Boolean).join(' · ')
              : profile.charterSummary.scopeText}
            （维护：{charter?.owner ?? profile.charterSummary.owner}）
            {framework && charter?.example && (
              <>
                {' · '}
                <Link
                  className="ep-link"
                  to={`/design?project=${encodeURIComponent(framework.projectId)}&design=${encodeURIComponent(charter.example.designId)}&version=${charter.example.version}`}
                >
                  示意稿 {charter.example.designId} · V{charter.example.version}
                  <ArrowUpRight size={14} />
                </Link>
              </>
            )}
          </p>
        </div>
        <div className="fw2-charter-card">
          <span className="fw2-charter-k">解决什么</span>
          <ul className="fw2-charter-ul">
            {charterProblems.map(item => (
              <li key={item}>{item}</li>
            ))}
          </ul>
        </div>
        <div className="fw2-charter-card">
          <span className="fw2-charter-k">不解决什么</span>
          <ul className="fw2-charter-ul dw-muted">
            {charterNonGoals.map(item => (
              <li key={item}>{item}</li>
            ))}
          </ul>
        </div>
      </div>

      {!!charter?.ruleSources?.length && (
        <div className="fw2-fold-bar-wrap">
          <div className="fw2-fold-bar">
            <span className="dw-muted">
              已关联 <strong>{charter.ruleSources.length}</strong> 条规则源码出处与验收依据
            </span>
            <button
              type="button"
              className="ep-button"
              aria-expanded={showRuleSources}
              onClick={() => setShowRuleSources(v => !v)}
            >
              {showRuleSources ? '收起规则源码出处' : `查看 ${charter.ruleSources.length} 条规则源码出处`}
              <ChevronDown size={13} style={showRuleSources ? { transform: 'rotate(180deg)' } : undefined} />
            </button>
          </div>
          {showRuleSources && (
            <div className="fw2-clean-table-wrap" role="region" aria-label="规则来源" tabIndex={0}>
              <table className="fw2-clean-table">
                <thead>
                  <tr>
                    <th scope="col">规则来源条款</th>
                    <th scope="col">提炼出处</th>
                    <th scope="col">源码或测试依据</th>
                  </tr>
                </thead>
                <tbody>
                  {charter.ruleSources.map(row => (
                    <tr key={row.rule}>
                      <td className="fw2-kv-key">{row.rule}</td>
                      <td>{row.from}</td>
                      <td className="dw-muted">
                        <code>{row.evidence}</code>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </div>
      )}

      {!!charter?.moduleDiffs?.length && (
        <div className="fw2-clean-table-wrap" role="region" aria-label="模块差异" tabIndex={0}>
          <table className="fw2-clean-table">
            <thead>
              <tr>
                <th scope="col">模块</th>
                <th scope="col">与公共框架差异</th>
                <th scope="col">业务原因</th>
                <th scope="col">归属结论</th>
              </tr>
            </thead>
            <tbody>
              {charter.moduleDiffs.map(row => (
                <tr key={row.module + row.diff}>
                  <td className="fw2-kv-key">{row.module}</td>
                  <td>{row.diff}</td>
                  <td className="dw-muted">{row.reason}</td>
                  <td>
                    <span className="dw-fw-status" data-state={row.decision === 'pending' ? 'draft' : 'adopted'}>
                      {diffDecision[row.decision]}
                    </span>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </section>
  );

  const contractBentoRow = rawOnly ? (
    <div className="fw2-home-contract-stack">
      {showAgentFirst ? (
        <>
          {agentContractPanel}
          {charterPanel}
        </>
      ) : (
        <>
          {charterPanel}
          {agentContractPanel}
        </>
      )}
    </div>
  ) : (
    <div className="fw2-home-contract-grid">
      {agentContractPanel}
      {charterPanel}
    </div>
  );

  return (
    <div className="fw2-paper" style={frameworkBrandStyle(profile)} data-fw-screen={standalone ? 'overview' : undefined}>
      <header className="fw2-sheet-hero">
        <div className="fw2-sheet-eyebrow-row">
          <span className="fw2-eyebrow-pill">
            {profile.systemName} · Git 同步 {profile.livePreview.capturedCommit} · {profile.livePreview.capturedAt}
          </span>
          <div className="fw2-btn-row">
            {profile.aestheticKeywords.slice(0, 3).map(kw => (
              <span key={kw} className="fw2-chip">
                {kw}
              </span>
            ))}
          </div>
        </div>
        <h2 className="fw2-sheet-title">{profile.displayTitle}</h2>
        <p className="fw2-sheet-lead">{profile.humanRecognitionOneLiner}</p>
      </header>

      {showAgentFirst && contractBentoRow}

      {!rawOnly && (
        <section className="fw2-sec" aria-label="实时更新的系统基准画面截图">
          <div className="fw2-showcase-stage">
            <div className="fw2-showcase-bar">
              <div className="fw2-sec-heading-stack">
                <h3 className="fw2-sec-title">{profile.livePreview.workspaceHeadline}</h3>
                <p className="fw2-sec-sub">
                  点击下方 01–05 外壳编号即可在实景样机上高亮定位对应区域；样机可直接点击交互。
                </p>
              </div>
              <div className="fw2-btn-row">
                {shots && shots.length > 0 && (
                  <div className="fw2-seg" role="group" aria-label="样机与实拍切换">
                    <button type="button" aria-pressed={stageView === 'mockup'} onClick={() => setStageView('mockup')}>
                      1:1 真实壳体
                    </button>
                    <button type="button" aria-pressed={stageView === 'shots'} onClick={() => setStageView('shots')}>
                      现网实拍大图 ({shots.length})
                    </button>
                  </div>
                )}
                <div className="fw2-seg" role="group" aria-label="样机明暗实景切换">
                  <button
                    type="button"
                    aria-pressed={stageTheme === 'light'}
                    onClick={() => applyStageTheme('light')}
                  >
                    白底实景
                  </button>
                  <button
                    type="button"
                    aria-pressed={stageTheme === 'dark'}
                    onClick={() => applyStageTheme('dark')}
                  >
                    深底实景
                  </button>
                </div>
              </div>
            </div>

            {stageView === 'shots' && shots && shots.length > 0 && activeShot ? (
              <div className="fw2-live-hero-viewer" aria-label="正式壳体实拍图集">
                <div className="fw2-btn-row" style={{ justifyContent: 'space-between' }}>
                  <div>
                    <strong style={{ fontSize: '0.875rem' }}>{activeShot.title}</strong>
                    <span className="dw-muted" style={{ marginLeft: '0.5rem', fontSize: '0.7813rem' }}>
                      {activeShot.sub}
                    </span>
                  </div>
                  <button type="button" className="ep-button" onClick={() => setStageView('mockup')}>
                    返回 1:1 交互壳体
                  </button>
                </div>
                <div className="fw2-live-hero-frame">
                  <img src={activeShot.uri} alt={activeShot.alt} />
                </div>
              </div>
            ) : (
              <LiveSystemShellSnapshot
                profile={profile}
                activePin={activePin}
                stageTheme={stageTheme}
                onToggleStageTheme={() => applyStageTheme(stageTheme === 'dark' ? 'light' : 'dark')}
              />
            )}

            {shots && shots.length > 0 && (
              <div className="fw2-live-filmstrip-wrap" aria-label="现网真实实拍同步胶片条">
                <div className="fw2-live-filmstrip-head">
                  <span>现网实拍同步（{shots.length} 张 · 含白天/黑天控制台首页、分支矩阵、监控中心与 375 × 812 手机抽屉）</span>
                  <span>点击任意缩略图切换实拍原图检视</span>
                </div>
                <div className="fw2-live-filmstrip">
                  {shots.map(shot => (
                    <button
                      key={shot.id}
                      type="button"
                      className="fw2-live-film-btn"
                      data-active={(stageView === 'shots' && activeShot?.id === shot.id) || undefined}
                      onClick={() => {
                        setSelectedShotId(shot.id);
                        setStageView('shots');
                      }}
                    >
                      <span className="fw2-live-film-thumb">
                        <img src={shot.uri} alt={shot.alt} />
                      </span>
                      <strong>{shot.title}</strong>
                      <small>{shot.sub}</small>
                    </button>
                  ))}
                </div>
              </div>
            )}
          </div>
        </section>
      )}

      {!rawOnly && (
        <TierScopeModeStrip
          activeTier={activeTier}
          onChangeTier={onChangeTier}
          rightSlot={
            activeTier === 'strict' && onNavigateTab ? (
              <button type="button" className="ep-button ep-button--primary" onClick={() => onNavigateTab('components')}>
                浏览全部 {COMMERCIAL_COMPONENT_DEFS.length} 项售卖级 UI 组件
              </button>
            ) : activeTier === 'standard' && onNavigateTab ? (
              <button type="button" className="ep-button" onClick={() => onNavigateTab('tokens')}>
                查看 02 完整色彩体系
              </button>
            ) : undefined
          }
        />
      )}

      {!rawOnly && activeTier === 'standard' && (
        <section className="fw2-sec" aria-label="核心色彩体系基因速览">
          <div className="fw2-sec-head">
            <h3 className="fw2-sec-title">标准色彩体系核心令牌（点击复制，须全员统一遵守）</h3>
            {copiedColor ? (
              <span className="fw2-chip" data-ok="true">
                已复制 {copiedColor}
              </span>
            ) : onNavigateTab ? (
              <button type="button" className="ep-link" onClick={() => onNavigateTab('tokens')}>
                查看完整 20 色阶与状态色总表
              </button>
            ) : null}
          </div>
          <div className="fw2-palette-dna-strip">
            {[
              ...profile.palettes.primary.slice(0, 3),
              ...profile.palettes.neutral.slice(0, 2),
              ...profile.palettes.semantic.slice(0, 2),
            ].map(sw => (
              <button
                key={sw.name}
                type="button"
                className="fw2-dna-swatch"
                onClick={() => {
                  const val = sw.cssVar || sw.lightHex;
                  setCopiedColor(val);
                  try {
                    void navigator.clipboard?.writeText(val);
                  } catch {
                    /* ignore */
                  }
                }}
              >
                <span className="fw2-dna-chip" style={{ backgroundColor: sw.lightHex }} />
                <span className="fw2-dna-meta">
                  <strong>{sw.name}</strong>
                  <code>{sw.lightHex} · {sw.cssVar}</code>
                </span>
              </button>
            ))}
          </div>
        </section>
      )}

      {!rawOnly && activeTier === 'loose' && (
        <div className="fw2-loose-bento-2">
          <section className="fw2-spec-panel" aria-label="核心色彩体系基因速览">
            <div className="fw2-sec-head">
              <h3 className="fw2-sec-title">核心品牌色卡基因带（宽松模式锚定主色与表面基调）</h3>
              {copiedColor ? (
                <span className="fw2-chip" data-ok="true">
                  已复制 {copiedColor}
                </span>
              ) : onNavigateTab ? (
                <button type="button" className="ep-link" onClick={() => onNavigateTab('tokens')}>
                  查看完整 20 色阶
                </button>
              ) : null}
            </div>
            <div className="fw2-palette-dna-strip">
              {[
                ...profile.palettes.primary.slice(0, 3),
                ...profile.palettes.neutral.slice(0, 2),
                ...profile.palettes.semantic.slice(0, 2),
              ].map(sw => (
                <button
                  key={sw.name}
                  type="button"
                  className="fw2-dna-swatch"
                  onClick={() => {
                    const val = sw.cssVar || sw.lightHex;
                    setCopiedColor(val);
                    try {
                      void navigator.clipboard?.writeText(val);
                    } catch {
                      /* ignore */
                    }
                  }}
                >
                  <span className="fw2-dna-chip" style={{ backgroundColor: sw.lightHex }} />
                  <span className="fw2-dna-meta">
                    <strong>{sw.name}</strong>
                    <code>{sw.lightHex} · {sw.cssVar}</code>
                  </span>
                </button>
              ))}
            </div>
          </section>

          <section className="fw2-spec-panel" aria-label="宽松模式三条底线劝导">
            <h3 className="fw2-sec-title">宽松模式 · 三条体验底线（其余组件与版式自由设计）</h3>
            <div className="fw2-loose-guardrails">
              <article className="fw2-guardrail-card">
                <strong>01 双主题可读对比度底线</strong>
                <p>继承品牌主色与冷/暖中性底色基调；深浅双主题正文对比度不低于 4.5:1，白天浅色严禁暗黑硬编码块。</p>
              </article>
              <article className="fw2-guardrail-card">
                <strong>02 异常直白说人话与恢复出口</strong>
                <p>空态、弱网与报错界面给出下一步可点动作，不向用户裸露 HTTP 状态码、堆栈或英文枚举。</p>
              </article>
              <article className="fw2-guardrail-card">
                <strong>03 组件形态与多框架自由权</strong>
                <p>允许自由创造新组件、局部重构及多框架并行混搭；下方外壳与标准画板仅作灵感参考，不做阻断拦截。</p>
              </article>
            </div>
          </section>
        </div>
      )}

      {!rawOnly && (
        <section className="fw2-sec" aria-label="核心外壳与重要元素约定">
          <div className="fw2-sec-head">
            <h3 className="fw2-sec-title">
              {activeTier === 'loose'
                ? '外壳五要素定位参考（宽松模式不强制，点击可高亮样机区域）'
                : '外壳五要素结构化定位（点击高亮样机区域）'}
            </h3>
            {selectedAnatomy && (
              <span className="fw2-sec-sub">
                当前定位 <strong>{selectedAnatomy.pin} {selectedAnatomy.element}</strong> · 禁止：{selectedAnatomy.forbidden}
              </span>
            )}
          </div>
          {profile.disabledSections?.['00.shell'] ? (
            <SectionExemptionBanner sectionKey="00.shell" label="公共外壳五要素" disabledSections={profile.disabledSections} />
          ) : (
            <div className="fw2-anatomy-grid-5">
              {profile.shellConventions.map(item => (
                <button
                  key={item.pin}
                  type="button"
                  className="fw2-anatomy-tile"
                  data-active={activePin === item.pin || undefined}
                  aria-pressed={pinnedPin === item.pin}
                  onMouseEnter={() => setHoveredPin(item.pin)}
                  onMouseLeave={() => setHoveredPin(prev => (prev === item.pin ? '' : prev))}
                  onClick={() => {
                    setPinnedPin(prev => {
                      const next = prev === item.pin ? '' : item.pin;
                      if (!next) setHoveredPin('');
                      return next;
                    });
                  }}
                >
                  <div className="fw2-btn-row" style={{ justifyContent: 'space-between', width: '100%' }}>
                    <span className="fw2-pin-badge">{item.pin}</span>
                    <code style={{ fontSize: '0.75rem' }} className="dw-muted">
                      {item.selectorOrFile.split(' ')[0]}
                    </code>
                  </div>
                  <strong style={{ fontSize: '0.8125rem' }}>{item.element}</strong>
                  <small>{item.spec}</small>
                  <span className="fw2-anatomy-forbid">禁：{item.forbidden}</span>
                </button>
              ))}
            </div>
          )}
        </section>
      )}

      {!rawOnly && standalone && onNavigateTab && activeTier !== 'loose' && (
        <section className="fw2-sec" aria-label="四大规范画板视觉导航">
          <h3 className="fw2-sec-title">
            {activeTier === 'strict' ? '严格全量规范画板（含 36 项售卖级 UI 组件库）' : '标准规范画板（色彩体系与参照规范包全集）'}
          </h3>
          <div className="fw2-pillar-bento-4">
            <button type="button" className="fw2-pillar-tile" onClick={() => onNavigateTab('principles')}>
              <div className="fw2-pillar-art" aria-hidden="true">
                <span className="fw2-pcard-no">1</span>
                <span style={{ fontSize: '0.75rem', fontWeight: 650 }}>主流程</span>
                <ChevronRight size={13} />
                <span className="fw2-stag" data-tone="info">
                  Tab 1–3
                </span>
              </div>
              <div>
                <strong>01 交互原则与架构</strong>
                <div className="dw-muted" style={{ fontSize: '0.75rem' }}>
                  {profile.principles.length} 条交互铁律 · 闭环流程与信息架构
                </div>
              </div>
            </button>

            <button type="button" className="fw2-pillar-tile" onClick={() => onNavigateTab('tokens')}>
              <div className="fw2-pillar-art" aria-hidden="true">
                {profile.palettes.primary.slice(0, 4).map(sw => (
                  <i
                    key={sw.name}
                    style={{
                      width: '1.125rem',
                      height: '1.125rem',
                      borderRadius: '0.3125rem',
                      backgroundColor: sw.lightHex,
                      border: '1px solid rgba(128,128,128,0.28)',
                    }}
                  />
                ))}
                <strong className="fw2-mono" style={{ marginLeft: 'auto', fontSize: '0.875rem' }}>
                  Aa
                </strong>
              </div>
              <div>
                <strong>02 色彩体系与设计规范</strong>
                <div className="dw-muted" style={{ fontSize: '0.75rem' }}>
                  20 色令牌 · 状态色对照 · 字阶间距阴影 · 32 图标
                </div>
              </div>
            </button>

            <button type="button" className="fw2-pillar-tile" onClick={() => onNavigateTab('components')}>
              <div className="fw2-pillar-art" aria-hidden="true">
                <span
                  className="fw2-brand-btn"
                  style={{ minHeight: '1.5rem', padding: '0 0.5rem', fontSize: '0.75rem' }}
                >
                  主动作
                </span>
                <span className="fw2-stag" data-tone="ok">
                  {activeTier === 'strict' ? '6 大类 36 项' : '14 核心项'}
                </span>
              </div>
              <div>
                <strong>
                  {activeTier === 'strict'
                    ? `03 售卖级全量组件 (${COMMERCIAL_COMPONENT_DEFS.length})`
                    : `03 标准核心组件 (${profile.componentSpecimens.length})`}
                </strong>
                <div className="dw-muted" style={{ fontSize: '0.75rem' }}>
                  {activeTier === 'strict'
                    ? '对标商业 UI 组件库完整列举全部 36 项标准控件'
                    : '对齐参照规范包 14 类业务核心活体组件'}
                </div>
              </div>
            </button>

            <button type="button" className="fw2-pillar-tile" onClick={() => onNavigateTab('states')}>
              <div className="fw2-pillar-art" aria-hidden="true">
                <span style={{ width: '42%', height: '0.4375rem', borderRadius: '0.25rem', background: 'rgba(148,163,184,0.38)' }} />
                <span className="fw2-stag" data-tone="warn" style={{ marginLeft: 'auto' }}>
                  409 / 弱网
                </span>
              </div>
              <div>
                <strong>04 通用状态 ({profile.stateSpecimens.length})</strong>
                <div className="dw-muted" style={{ fontSize: '0.75rem' }}>
                  10 张微缩屏幕完整演示空态、冲突与断网恢复
                </div>
              </div>
            </button>
          </div>
        </section>
      )}

      {rawOnly && typeof revision?.material?.skeleton === 'string' && revision.material.skeleton.trim() && (
        <section className="fw2-spec-panel" aria-label="已登记页面骨架">
          <div className="fw2-sec-head">
            <h3 className="fw2-sec-title">已登记页面骨架实时沙盒（spec/skeleton.html）</h3>
            <div className="fw2-btn-row">
              <span className="fw2-chip">{mobile ? '375×812 比例框' : '全宽桌面预览'}</span>
              <button
                type="button"
                className="ep-button"
                data-testid="toggle-skeleton-source"
                aria-expanded={showSkeletonCode}
                onClick={() => setShowSkeletonCode(v => !v)}
              >
                <Code2 size={13} />
                {showSkeletonCode ? '收起骨架源码' : '查看骨架源码'}
              </button>
            </div>
          </div>
          <div className="fw2-skeleton-stage fw2-skeleton-stage--full" data-mobile={mobile || undefined}>
            <iframe
              className="dw-skeleton-preview"
              sandbox=""
              referrerPolicy="no-referrer"
              title="页面骨架"
              srcDoc={`<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; img-src data:; form-action 'none'">${revision.material.skeleton}`}
            />
          </div>
          {showSkeletonCode && <pre className="fw2-custom-code-box">{revision.material.skeleton}</pre>}
        </section>
      )}

      {!showAgentFirst && contractBentoRow}
    </div>
  );
}

/* ============================================================================
 * 画板 01：交互原则与信息架构（10 大板块全集 + 支持特殊框架显式小节豁免）
 * ============================================================================ */
interface ParsedRawRuleCard {
  id: string;
  shortCode?: string;
  title: string;
  body: string;
}

function parseRawRuleCards(markdown: string): { intro: string; cards: ParsedRawRuleCard[] } {
  const tokens = marked.lexer(markdown);
  const introChunks: string[] = [];
  const cards: ParsedRawRuleCard[] = [];
  let current: { heading: string; bodyChunks: string[] } | null = null;

  const flush = () => {
    if (!current) return;
    const rawHeading = current.heading.trim();
    const shortMatch = /^(R-\d{1,3})\s+(.+)$/i.exec(rawHeading);
    cards.push({
      id: `${cards.length}-${rawHeading}`,
      ...(shortMatch ? { shortCode: shortMatch[1].toUpperCase(), title: shortMatch[2].trim() } : { title: rawHeading }),
      body: current.bodyChunks.join('').trim(),
    });
  };

  for (const token of tokens) {
    if (token.type === 'heading' && token.depth >= 2 && token.depth <= 4) {
      flush();
      current = { heading: token.text, bodyChunks: [] };
    } else if (current) {
      current.bodyChunks.push(token.raw);
    } else {
      introChunks.push(token.raw);
    }
  }
  flush();

  if (cards.length === 0) {
    const tableRules = designFrameworkRules(markdown);
    if (tableRules.size > 0) {
      let idx = 0;
      for (const [ruleId, row] of tableRules) {
        const shortCode = /^R-\d{1,3}$/i.test(ruleId) ? ruleId.toUpperCase() : undefined;
        cards.push({
          id: `${idx++}-${ruleId}`,
          ...(shortCode ? { shortCode, title: row.name || ruleId } : { title: `${ruleId} ${row.name}`.trim() }),
          body: 'method' in row && row.method ? row.method : '',
        });
      }
      return { intro: '', cards };
    }
  }

  return { intro: introChunks.join('').trim(), cards };
}

type RawRuleCategory = 'all' | 'shell' | 'surface' | 'data';

function classifyRawRule(shortCode: string | undefined, title: string): Exclude<RawRuleCategory, 'all'> {
  const key = `${shortCode ?? ''} ${title}`.toLowerCase();
  if (/r-05|r-06|r-13|r-15|无横|表面|工具栏|留白|注意力|控件/.test(key)) return 'surface';
  if (/r-07|r-08|r-09|r-14|窄屏|对比|面板|数据|监控/.test(key)) return 'data';
  return 'shell';
}

function summarizeRawRuleBody(markdown: string): { lead: string; tags: string[]; hasMore: boolean } {
  const plain = markdown
    .replace(/```[\s\S]*?```/g, ' ')
    .replace(/\[([^\]]+)\]\([^)]+\)/g, '$1')
    .replace(/`([^`]+)`/g, '$1')
    .replace(/\*\*([^*]+)\*\*/g, '$1')
    .replace(/^\s*[-*+]\s+/gm, '')
    .replace(/\s+/g, ' ')
    .trim();

  const tags: string[] = [];
  const pushTag = (t: string) => {
    const clean = t.trim();
    if (!clean || clean.length > 26 || tags.includes(clean) || tags.length >= 3) return;
    tags.push(clean);
  };
  for (const m of markdown.matchAll(/`([^`]{2,26})`/g)) {
    pushTag(m[1]);
  }
  for (const m of plain.matchAll(/\b(?:\d+(?:\.\d+)?(?:px|rem|%|x|×)|\d+\s*(?:栏|像素|行|层|版))\b/gi)) {
    pushTag(m[0].replace(/\s+/g, ''));
  }

  const sentences = plain
    .split(/(?<=[。！？!?])\s*/)
    .map(s => s.trim())
    .filter(Boolean);
  const firstSentence = sentences[0] ?? plain;
  const hasMore = plain.length > 95 && (sentences.length > 1 || plain.length > 130);
  const lead =
    hasMore && firstSentence.length > 84
      ? `${firstSentence.slice(0, 82).replace(/[，、；：,:;\s]+$/, '')}…`
      : firstSentence;

  return { lead, tags, hasMore };
}

function Artboard01Principles({
  profile,
  revision,
  standalone,
}: {
  profile: DesignFrameworkProfile;
  revision?: FrameworkRevision;
  standalone?: boolean;
}) {
  const rawOnly = hasRawMaterialWithoutProfile(revision);
  const rawRules = typeof revision?.material?.rules === 'string' ? revision.material.rules.trim() : '';
  const parsedRawRules = useMemo(() => (rawOnly && rawRules ? parseRawRuleCards(rawRules) : null), [rawOnly, rawRules]);
  const [ruleCat, setRuleCat] = useState<RawRuleCategory>('all');
  const [expandAllRules, setExpandAllRules] = useState(false);
  const [expandedRuleIds, setExpandedRuleIds] = useState<Record<string, boolean>>({});

  useEffect(() => {
    setRuleCat('all');
    setExpandAllRules(false);
    setExpandedRuleIds({});
  }, [profile.id, revision?.version]);

  const ruleCategoryCounts = useMemo(() => {
    const counts = { shell: 0, surface: 0, data: 0 };
    for (const card of parsedRawRules?.cards ?? []) {
      counts[classifyRawRule(card.shortCode, card.title)] += 1;
    }
    return counts;
  }, [parsedRawRules]);

  const activeCategoryKinds = [ruleCategoryCounts.shell, ruleCategoryCounts.surface, ruleCategoryCounts.data].filter(
    n => n > 0,
  ).length;

  const effectiveRuleCat: RawRuleCategory =
    ruleCat !== 'all' && ruleCategoryCounts[ruleCat] > 0 ? ruleCat : 'all';

  const visibleRawCards = useMemo(() => {
    const list = parsedRawRules?.cards ?? [];
    if (effectiveRuleCat === 'all') return list;
    return list.filter(card => classifyRawRule(card.shortCode, card.title) === effectiveRuleCat);
  }, [parsedRawRules, effectiveRuleCat]);

  const anyCollapsibleRule = useMemo(
    () => (parsedRawRules?.cards ?? []).some(card => summarizeRawRuleBody(card.body).hasMore),
    [parsedRawRules],
  );

  const toggleRuleCard = (id: string, currentlyOpen: boolean) => {
    setExpandedRuleIds(prev => ({ ...prev, [id]: !currentlyOpen }));
  };

  return (
    <div
      className={rawOnly && standalone ? 'fw2-paper fw2-paper--flat' : 'fw2-paper'}
      style={frameworkBrandStyle(profile)}
      data-fw-screen={standalone ? 'principles' : undefined}
    >
      {!(rawOnly && standalone) && (
        <header className="fw2-sheet-hero">
          <div className="fw2-sheet-eyebrow-row">
            <span className="fw2-eyebrow-pill">{profile.eyebrow00}</span>
            <span className="fw2-chip">{profile.targetEnv}</span>
          </div>
          <h2 className="fw2-sheet-title">交互原则与信息架构</h2>
          <p className="fw2-sheet-lead">{profile.summary00}</p>
        </header>
      )}

      {rawOnly && (
        <section className="fw2-sec" aria-label="已登记框架规则全文">
          <div className="fw2-sec-head">
            <div className="fw2-btn-row">
              <h3 className="fw2-sec-title">已登记核心规则</h3>
              {parsedRawRules && parsedRawRules.cards.length > 0 && (
                <span className="fw2-chip">{parsedRawRules.cards.length} 条已生效</span>
              )}
            </div>
            <div className="fw2-btn-row">
              {activeCategoryKinds >= 2 && (
                <div className="fw2-seg" role="group" aria-label="按规则领域筛选">
                  <button type="button" aria-pressed={effectiveRuleCat === 'all'} onClick={() => setRuleCat('all')}>
                    全部 ({parsedRawRules?.cards.length ?? 0})
                  </button>
                  {ruleCategoryCounts.shell > 0 && (
                    <button type="button" aria-pressed={effectiveRuleCat === 'shell'} onClick={() => setRuleCat('shell')}>
                      壳体与主题 ({ruleCategoryCounts.shell})
                    </button>
                  )}
                  {ruleCategoryCounts.surface > 0 && (
                    <button type="button" aria-pressed={effectiveRuleCat === 'surface'} onClick={() => setRuleCat('surface')}>
                      无横线与注意力 ({ruleCategoryCounts.surface})
                    </button>
                  )}
                  {ruleCategoryCounts.data > 0 && (
                    <button type="button" aria-pressed={effectiveRuleCat === 'data'} onClick={() => setRuleCat('data')}>
                      窄屏与数据 ({ruleCategoryCounts.data})
                    </button>
                  )}
                </div>
              )}
              {anyCollapsibleRule && (
                <button
                  type="button"
                  className="ep-button"
                  data-testid="toggle-all-rule-details"
                  aria-pressed={expandAllRules}
                  onClick={() => {
                    setExpandAllRules(v => !v);
                    setExpandedRuleIds({});
                  }}
                >
                  {expandAllRules ? '收起为精简结论' : '展开全部细则'}
                </button>
              )}
            </div>
          </div>
          {rawRules ? (
            parsedRawRules && parsedRawRules.cards.length > 0 ? (
              <div className="fw2-raw-rules-wrap">
                {parsedRawRules.intro && (
                  <div className="dw-markdown fw2-raw-rules-intro">
                    <ReadableNotes source={parsedRawRules.intro} />
                  </div>
                )}
                <div className="fw2-raw-rules-grid">
                  {visibleRawCards.map(card => {
                    const summary = summarizeRawRuleBody(card.body);
                    const isOpen = !summary.hasMore || (card.id in expandedRuleIds ? expandedRuleIds[card.id] : expandAllRules);
                    return (
                      <article key={card.id} className="fw2-rule-card" data-expanded={isOpen || undefined}>
                        <div className="fw2-rule-card-head">
                          <div className="fw2-rule-card-title-group">
                            {card.shortCode && <span className="fw2-rule-code">{card.shortCode}</span>}
                            <strong>{card.title}</strong>
                          </div>
                          {summary.hasMore && (
                            <button
                              type="button"
                              className="fw2-rule-toggle"
                              aria-expanded={isOpen}
                              onClick={() => toggleRuleCard(card.id, isOpen)}
                            >
                              <span>{isOpen ? '收起' : '细则'}</span>
                              <ChevronDown size={13} style={isOpen ? { transform: 'rotate(180deg)' } : undefined} />
                            </button>
                          )}
                        </div>
                        {card.body &&
                          (isOpen ? (
                            <div className="dw-markdown fw2-rule-card-body">
                              <ReadableNotes source={card.body} />
                            </div>
                          ) : (
                            <div className="fw2-rule-summary">
                              <p className="fw2-rule-lead">{summary.lead}</p>
                              {summary.tags.length > 0 && (
                                <div className="fw2-rule-pills">
                                  {summary.tags.map(tag => (
                                    <code key={tag} className="fw2-rule-pill">
                                      {tag}
                                    </code>
                                  ))}
                                </div>
                              )}
                            </div>
                          ))}
                      </article>
                    );
                  })}
                </div>
              </div>
            ) : (
              <div className="dw-markdown dw-surface">
                <ReadableNotes source={rawRules} />
              </div>
            )
          ) : (
            <p className="dw-placeholder">当前框架版本尚未附加规则原文。</p>
          )}
        </section>
      )}

      {!rawOnly && (
        <section className="fw2-sec" aria-label="核心交互原则">
          <div className="fw2-principles-grid">
            {profile.principles.map((item, idx) => (
              <article key={item.no} className="fw2-pcard">
                <div className="fw2-pcard-head">
                  <span className="fw2-pcard-no">{idx + 1}</span>
                  <strong>{item.title}</strong>
                </div>
                <p>{item.body}</p>
                <small>{item.ref}</small>
              </article>
            ))}
          </div>
        </section>
      )}

      {!rawOnly && (
        <>
          <section className="fw2-sec" aria-label="核心主流程">
            <h3 className="fw2-sec-title">{profile.flowTitle}</h3>
            <div className="fw2-flow-chain">
              {profile.flowSteps.map((st, idx) => (
                <div key={st.step} className="fw2-flow-item">
                  <div className="fw2-flow-node" data-highlight={st.highlight || idx === 0 || idx === profile.flowSteps.length - 1 ? 'true' : undefined}>
                    <strong>{st.step}</strong>
                    <span>{st.sub}</span>
                  </div>
                  {idx < profile.flowSteps.length - 1 && (
                    <span className="fw2-flow-arrow" aria-hidden="true">
                      ›
                    </span>
                  )}
                </div>
              ))}
            </div>
          </section>

          <div className="fw2-split-2">
            <section className="fw2-sec" aria-label="跨端信息架构">
              <h3 className="fw2-sec-title">信息架构</h3>
              <div className="fw2-arch-cols">
                {profile.archZones.map(zone => (
                  <article key={zone.zone} className="fw2-arch-card" data-muted={zone.muted ? 'true' : undefined}>
                    <div className="fw2-arch-banner">
                      <strong>{zone.zone}</strong>
                      <small>{zone.badge}</small>
                    </div>
                    <ul>
                      {zone.items.map(line => (
                        <li key={line}>{line}</li>
                      ))}
                    </ul>
                  </article>
                ))}
              </div>
              <p className="fw2-info-callout">{profile.archFootnote}</p>
            </section>

            <section className="fw2-sec" aria-label="现行规则调整对照">
              <h3 className="fw2-sec-title">{profile.adjustmentsTitle}</h3>
              <div className="fw2-clean-table-wrap">
                <table className="fw2-clean-table">
                  <thead>
                    <tr>
                      <th scope="col">原规则 / 痛点</th>
                      <th scope="col">本框架方案</th>
                    </tr>
                  </thead>
                  <tbody>
                    {profile.adjustments.map(row => (
                      <tr key={row.no}>
                        <td className="dw-muted">
                          {row.no}. {row.before}
                        </td>
                        <td>
                          <strong>{row.after}</strong>
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
              {profile.adjustmentsFootnote && <p className="fw2-footnote">{profile.adjustmentsFootnote}</p>}
            </section>
          </div>

          {profile.disabledSections?.['01.workbench'] && (
            <SectionExemptionBanner sectionKey="01.workbench" label={profile.workbenchTitle} disabledSections={profile.disabledSections} />
          )}
          {profile.disabledSections?.['01.specialMode'] && (
            <SectionExemptionBanner sectionKey="01.specialMode" label={profile.specialModeTitle} disabledSections={profile.disabledSections} />
          )}

          {/* 结构化双列工程规范矩阵：全部默认展开平铺，供人类一眼扫读、供智能体精确对齐字段 */}
          <div className="fw2-spec-matrix-2" aria-label="实施细则与底线结构化矩阵">
            <section className="fw2-spec-panel" aria-label="系统术语与界面用语对照">
              <div className="fw2-sec-head">
                <h3 className="fw2-sec-title">用语对照：系统术语 → 界面用语</h3>
                <span className="fw2-chip">{profile.terms.length} 组人话映射</span>
              </div>
              <div className="fw2-clean-table-wrap">
                <table className="fw2-clean-table">
                  <thead>
                    <tr>
                      <th scope="col">系统术语（禁上界面）</th>
                      <th scope="col">标准界面用语</th>
                      <th scope="col">补充说明</th>
                    </tr>
                  </thead>
                  <tbody>
                    {profile.terms.map(row => (
                      <tr key={row.systemTerm}>
                        <td className="dw-muted">{row.systemTerm}</td>
                        <td>
                          <strong>{row.uiTerm}</strong>
                        </td>
                        <td className="dw-muted">{row.note}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            </section>

            <section className="fw2-spec-panel" aria-label="可读性底线">
              <div className="fw2-sec-head">
                <h3 className="fw2-sec-title">可读性底线（所有页面必须满足）</h3>
                <span className="fw2-chip">{profile.readability.length} 项硬指标</span>
              </div>
              <div className="fw2-clean-table-wrap">
                <table className="fw2-clean-table">
                  <tbody>
                    {profile.readability.map(row => (
                      <tr key={row.label}>
                        <td className="fw2-kv-key">{row.label}</td>
                        <td>{row.spec}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            </section>

            {!profile.disabledSections?.['01.workbench'] && (
              <section className="fw2-spec-panel" aria-label="工作台统一入口契约">
                <div className="fw2-sec-head">
                  <h3 className="fw2-sec-title">{profile.workbenchTitle}</h3>
                  <span className="fw2-chip">{profile.workbenchEntries.length} 个区块</span>
                </div>
                <p className="fw2-sec-sub">{profile.workbenchSubtitle}</p>
                <div className="fw2-clean-table-wrap">
                  <table className="fw2-clean-table">
                    <thead>
                      <tr>
                        <th scope="col">模块区块</th>
                        <th scope="col">结构规则</th>
                        <th scope="col">本期范围</th>
                        <th scope="col">下一阶段</th>
                      </tr>
                    </thead>
                    <tbody>
                      {profile.workbenchEntries.map(row => (
                        <tr key={row.block}>
                          <td className="fw2-kv-key">{row.block}</td>
                          <td>{row.rule}</td>
                          <td>{row.currentScope}</td>
                          <td className="dw-muted">{row.nextScope}</td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              </section>
            )}

            <section className="fw2-spec-panel" aria-label="提醒不重复规则">
              <div className="fw2-sec-head">
                <h3 className="fw2-sec-title">提醒规则：同一件事只提醒一次</h3>
                <span className="fw2-chip">{profile.reminders.length} 处出口</span>
              </div>
              <div className="fw2-clean-table-wrap">
                <table className="fw2-clean-table">
                  <thead>
                    <tr>
                      <th scope="col">位置</th>
                      <th scope="col">放什么</th>
                      <th scope="col">形式与规则</th>
                    </tr>
                  </thead>
                  <tbody>
                    {profile.reminders.map(row => (
                      <tr key={row.place}>
                        <td className="fw2-kv-key">{row.place}</td>
                        <td>{row.content}</td>
                        <td className="dw-muted">{row.rule}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            </section>

            <section className="fw2-spec-panel" aria-label="开发实现统一交互约定">
              <div className="fw2-sec-head">
                <h3 className="fw2-sec-title">{profile.conventionsTitle}</h3>
                <span className="fw2-chip">{profile.conventions.length} 条统一约定</span>
              </div>
              <div className="fw2-clean-table-wrap">
                <table className="fw2-clean-table">
                  <tbody>
                    {profile.conventions.map(row => (
                      <tr key={row.label}>
                        <td className="fw2-kv-key">{row.label}</td>
                        <td>{row.spec}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            </section>

            {!profile.disabledSections?.['01.specialMode'] && (
              <section className="fw2-spec-panel" aria-label="特定场景关怀增强模式">
                <div className="fw2-sec-head">
                  <h3 className="fw2-sec-title">{profile.specialModeTitle}</h3>
                  <span className="fw2-chip">{profile.specialModeRows.length} 项增强</span>
                </div>
                <p className="fw2-sec-sub">{profile.specialModeSubtitle}</p>
                <div className="fw2-clean-table-wrap">
                  <table className="fw2-clean-table">
                    <tbody>
                      {profile.specialModeRows.map(row => (
                        <tr key={row.label}>
                          <td className="fw2-kv-key">{row.label}</td>
                          <td>{row.spec}</td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              </section>
            )}
          </div>
        </>
      )}

      {!rawOnly && rawRules && (
        <section className="fw2-spec-panel" aria-label="已登记规则原文">
          <h3 className="fw2-sec-title">已登记规则原文（spec/rules.md）</h3>
          <div className="dw-markdown">
            <ReadableNotes source={rawRules} />
          </div>
        </section>
      )}
    </div>
  );
}

/* ============================================================================
 * 画板 02：视觉与设计规范（20 色无套框色卡 + 9 态状态表 + 3 态品牌标 + 字阶 + 32 图标 + 代码映射）
 * ============================================================================ */
const ICON_SPECIMENS_32 = [
  ['返回', ChevronLeft],
  ['关闭', X],
  ['搜索', Search],
  ['筛选', SlidersHorizontal],
  ['扫码/终端', QrCode],
  ['拍照/取证', Camera],
  ['进入', ChevronRight],
  ['展开', ChevronDown],
  ['合格/完成', Check],
  ['增加', Plus],
  ['减少', Minus],
  ['信息', Info],
  ['警告', AlertTriangle],
  ['危险', AlertOctagon],
  ['首页', Home],
  ['我的', User],
  ['产物/包材', Package],
  ['服务商/实例', Building2],
  ['时间', Clock],
  ['高亮/补光', Zap],
  ['重试', RefreshCw],
  ['无权限', Lock],
  ['离线网络', WifiOff],
  ['验收单据', FileText],
  ['说明', HelpCircle],
  ['平台支持', Headphones],
  ['退出', LogOut],
  ['分支/配对', GitBranch],
  ['归档/作废', Archive],
  ['差异对比', GitCompare],
  ['批次/框架', Layers],
  ['明细列表', List],
] as const;

function SwatchGroup({
  title,
  items,
  mode,
  onCopy,
}: {
  title: string;
  items: ColorSwatchSpec[];
  mode: 'dual' | 'light' | 'dark';
  onCopy: (cssVar: string) => void;
}) {
  if (!items.length) return null;
  return (
    <div className="fw2-palette-group">
      <h4 className="fw2-palette-label">{title}</h4>
      <div className="fw2-color-grid">
        {items.map(sw => (
          <button
            key={sw.name}
            type="button"
            className="fw2-color-tile"
            onClick={() => onCopy(sw.cssVar)}
            title={`点击复制令牌 ${sw.cssVar}`}
          >
            <span className="fw2-color-block" aria-hidden="true">
              {mode === 'light' && (
                <>
                  <i style={{ backgroundColor: sw.lightHex }} />
                  {sw.softLightHex && <i style={{ backgroundColor: sw.softLightHex }} />}
                </>
              )}
              {mode === 'dark' && (
                <>
                  <i style={{ backgroundColor: sw.darkHex }} />
                  {sw.softDarkHex && <i style={{ backgroundColor: sw.softDarkHex }} />}
                </>
              )}
              {mode === 'dual' && (
                <>
                  <i style={{ backgroundColor: sw.lightHex }} />
                  <i style={{ backgroundColor: sw.softLightHex ?? sw.darkHex }} />
                </>
              )}
            </span>
            <strong>{sw.name}</strong>
            <code>{mode === 'dark' ? `${sw.darkHex} · ${sw.cssVar}` : `${sw.lightHex} · ${sw.cssVar}`}</code>
            <small>{sw.use}</small>
          </button>
        ))}
      </div>
    </div>
  );
}

function Artboard02DesignSpec({
  profile,
  revision,
  standalone,
}: {
  profile: DesignFrameworkProfile;
  revision?: FrameworkRevision;
  standalone?: boolean;
}) {
  const docTheme = useDocumentTheme();
  const [manualSwatchMode, setManualSwatchMode] = useState<'dual' | 'light' | 'dark' | null>(null);
  const swatchMode = manualSwatchMode ?? docTheme;
  const [copiedToken, setCopiedToken] = useState('');
  const [showRawTokens, setShowRawTokens] = useState(false);
  const [inspectMobile, setInspectMobile] = useState(true);
  const [searchParams] = useSearchParams();
  useEffect(() => {
    setShowRawTokens(false);
    setManualSwatchMode(null);
  }, [profile.id, revision?.version]);
  const rawOnly = hasRawMaterialWithoutProfile(revision);
  const hasPalettes =
    profile.palettes.primary.length +
      profile.palettes.neutral.length +
      profile.palettes.semantic.length +
      profile.palettes.dedicated.length >
    0;
  const hasTypeScale = profile.typeScale.length > 0;
  const rawTokens = revision?.material?.tokens;
  const mobileSpec =
    rawTokens && typeof rawTokens === 'object' && 'mobileStandards' in rawTokens && rawTokens.mobileStandards && typeof rawTokens.mobileStandards === 'object'
      ? (rawTokens.mobileStandards as { benchmarkBoardId?: string })
      : null;
  const showMobileSpecimen = profile.id === 'FW-CDS-UI' || Boolean(mobileSpec);
  const benchmarkBoardId = typeof mobileSpec?.benchmarkBoardId === 'string' && mobileSpec.benchmarkBoardId.trim()
    ? mobileSpec.benchmarkBoardId.trim()
    : 'BRD-F7D9AE';
  const activeProjectId = searchParams.get('project') || 'prd-agent';
  const rawRadiiEntries = useMemo(() => tokenEntries(rawTokens?.radius ?? rawTokens?.radii), [rawTokens]);
  const rawFontEntries = useMemo(() => tokenEntries(rawTokens?.font), [rawTokens]);
  const rawSkeletonEntries = useMemo(() => tokenEntries(rawTokens?.skeleton), [rawTokens]);
  const hasRawMetaColumn = rawOnly && (rawRadiiEntries.length > 0 || rawFontEntries.length > 0 || rawSkeletonEntries.length > 0);

  const handleCopy = (cssVar: string) => {
    setCopiedToken(cssVar);
    try {
      void navigator.clipboard?.writeText(`var(${cssVar})`);
    } catch {
      /* sandbox fallback */
    }
  };

  const brandHex = profile.palettes.primary[0]?.lightHex || profile.livePreview.accentHex || 'rgb(29, 74, 116)';
  const accentHex = profile.palettes.primary[2]?.lightHex || profile.livePreview.accentHex || 'rgb(201, 119, 41)';

  return (
    <div
      className={rawOnly && standalone ? 'fw2-paper fw2-paper--flat' : 'fw2-paper'}
      style={frameworkBrandStyle(profile)}
      data-fw-screen={standalone ? 'tokens' : undefined}
    >
      <header className="fw2-sheet-hero">
        <div className="fw2-sheet-eyebrow-row">
          <span className="fw2-eyebrow-pill">{profile.eyebrow01}</span>
          <div className="fw2-btn-row">
            {copiedToken && (
              <span className="fw2-chip" data-ok="true" data-testid="copied-token-chip">
                已复制令牌 {copiedToken}
              </span>
            )}
            <div className="fw2-seg" role="group" aria-label="色卡展示模式">
              <button
                type="button"
                data-testid="swatch-mode-light"
                aria-pressed={swatchMode === 'light'}
                onClick={() => setManualSwatchMode('light')}
              >
                浅色
              </button>
              <button
                type="button"
                data-testid="swatch-mode-dark"
                aria-pressed={swatchMode === 'dark'}
                onClick={() => setManualSwatchMode('dark')}
              >
                深色
              </button>
              <button type="button" aria-pressed={swatchMode === 'dual'} onClick={() => setManualSwatchMode('dual')}>
                双色并排
              </button>
            </div>
          </div>
        </div>
        <h2 className="fw2-sheet-title">{profile.displayTitle} · 设计规范</h2>
        <p className="fw2-sheet-lead">{profile.summary01}</p>
      </header>

      {(hasPalettes || hasTypeScale || hasRawMetaColumn || !rawOnly) && (
      <div className={rawOnly && !hasTypeScale && !hasRawMetaColumn ? 'fw2-spec-single' : 'fw2-spec-columns'}>
        <div className="fw2-spec-col">
          {hasPalettes && (
          <section className="fw2-sec" aria-label="颜色体系">
            <div className="fw2-sec-head">
              <h3 className="fw2-sec-title">颜色</h3>
              <span className="fw2-sec-sub">点击色块复制根变量（自动跟随当前主题）</span>
            </div>
            <SwatchGroup title="主色" items={profile.palettes.primary} mode={swatchMode} onCopy={handleCopy} />
            <SwatchGroup title="表面与中性色" items={profile.palettes.neutral} mode={swatchMode} onCopy={handleCopy} />
            <SwatchGroup title="语义状态色" items={profile.palettes.semantic} mode={swatchMode} onCopy={handleCopy} />
            <SwatchGroup title="数据图表与专用色" items={profile.palettes.dedicated} mode={swatchMode} onCopy={handleCopy} />
          </section>
          )}

          {!rawOnly && (
          <>
          <section className="fw2-sec" aria-label="业务状态色对照总表">
            <h3 className="fw2-sec-title">{profile.statusTableTitle}</h3>
            <div className="fw2-clean-table-wrap">
              <table className="fw2-clean-table">
                <thead>
                  <tr>
                    <th scope="col">状态</th>
                    <th scope="col">色值语义</th>
                    <th scope="col">含义</th>
                    <th scope="col">规则</th>
                  </tr>
                </thead>
                <tbody>
                  {profile.statusMappings.map(row => (
                    <tr key={row.label}>
                      <td>
                        <span className="fw2-stag" data-tone={row.tone}>
                          {row.label}
                        </span>
                      </td>
                      <td className="dw-muted">{row.tokenName}</td>
                      <td>{row.meaning}</td>
                      <td className="dw-muted">{row.rule}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
            <p className="fw2-info-callout">{profile.statusNote}</p>
          </section>

          <section className="fw2-sec" aria-label="品牌与系统标识">
            <h3 className="fw2-sec-title">品牌标</h3>
            <div className="fw2-brand-showcase">
              <span className="fw2-brand-box" data-size="lg" aria-label="登录页主标">
                <FrameworkBrandEmblem systemKey={profile.systemKey} brandHex={brandHex} accentHex={accentHex} size={38} />
              </span>
              <span className="fw2-brand-box" data-size="md" aria-label="导航栏方标">
                <FrameworkBrandEmblem systemKey={profile.systemKey} brandHex={brandHex} accentHex={accentHex} size={28} />
              </span>
              <span className="fw2-brand-box" data-size="round" aria-label="圆形头像标" style={{ overflow: 'hidden' }}>
                <FrameworkBrandEmblem systemKey={profile.systemKey} brandHex={brandHex} accentHex={accentHex} size={26} />
              </span>
            </div>
            <p className="fw2-sec-sub">{profile.brandNote}</p>
          </section>
          </>
          )}
        </div>

        <div className="fw2-spec-col">
          {hasTypeScale && (
          <section className="fw2-sec" aria-label="字号与排版层级">
            <h3 className="fw2-sec-title">字号层级</h3>
            <div className="fw2-clean-table-wrap">
              <table className="fw2-clean-table">
                <tbody>
                  {profile.typeScale.map(row => {
                    const sizeRem = Number((Math.min(26, Math.max(12, row.px)) / 16).toFixed(4));
                    return (
                      <tr key={row.role}>
                        <td style={{ fontWeight: 600, whiteSpace: 'nowrap' }}>{row.role}</td>
                        <td className="dw-muted fw2-mono" style={{ whiteSpace: 'nowrap' }}>
                          {row.sizeWeight}
                        </td>
                        <td className="dw-muted" style={{ whiteSpace: 'nowrap' }}>
                          {row.lineHeight}
                        </td>
                        <td>
                          {row.isTag ? (
                            <span className="fw2-stag" data-tone="info">
                              {row.sample}
                            </span>
                          ) : (
                            <span
                              className={row.mono ? 'fw2-mono' : undefined}
                              style={{ fontSize: `${sizeRem}rem`, fontWeight: row.weight, lineHeight: 1.25 }}
                            >
                              {row.sample}
                            </span>
                          )}
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
            {!rawOnly && <p className="fw2-footnote">{profile.typeFootnote}</p>}
          </section>
          )}

          {hasRawMetaColumn && (
            <div className="fw2-token-mini-stack">
              {rawFontEntries.length > 0 && (
                <section className="fw2-spec-panel" aria-label="字体栈规范">
                  <h3 className="fw2-sec-title">字体栈</h3>
                  <div className="fw2-token-mini-grid">
                    {rawFontEntries.map(([name, val]) => (
                      <div key={name} className="fw2-token-mini-card">
                        <span className={name === 'mono' ? 'fw2-mono fw2-token-aa' : 'fw2-token-aa'}>
                          {name === 'mono' ? '01 / sha' : 'Aa 中英'}
                        </span>
                        <strong>{name === 'sans' ? '正文与标题字体' : name === 'mono' ? '等宽标识字体' : name}</strong>
                        <small className="dw-muted">{String(val)}</small>
                      </div>
                    ))}
                  </div>
                </section>
              )}

              {rawRadiiEntries.length > 0 && (
                <section className="fw2-spec-panel" aria-label="圆角令牌">
                  <h3 className="fw2-sec-title">圆角规格</h3>
                  <div className="fw2-radii-row">
                    {rawRadiiEntries.map(([name, val]) => (
                      <div key={name} className="fw2-radius-item">
                        <span
                          className="fw2-radius-box"
                          style={{ borderRadius: typeof val === 'number' ? `${(val / 16).toFixed(4)}rem` : String(val) }}
                        />
                        <strong style={{ fontSize: '0.7813rem' }}>{String(val)}</strong>
                        <small className="dw-muted" style={{ fontSize: '0.75rem' }}>
                          {name === 'control' ? '标准控件' : name}
                        </small>
                      </div>
                    ))}
                  </div>
                </section>
              )}

              {rawSkeletonEntries.length > 0 && (
                <section className="fw2-spec-panel" aria-label="骨架与尺度约定">
                  <h3 className="fw2-sec-title">尺度与表面秩序</h3>
                  <dl className="fw2-token-kv-list">
                    {rawSkeletonEntries.map(([name, val]) => (
                      <div key={name} className="fw2-token-kv-row">
                        <dt>{name}</dt>
                        <dd>{String(val)}</dd>
                      </div>
                    ))}
                  </dl>
                </section>
              )}
            </div>
          )}

          {!rawOnly && (
          <>
          <div className="fw2-token-duo">
            <section className="fw2-sec" aria-label="间距阶梯">
              <h3 className="fw2-sec-title">间距</h3>
              <div className="fw2-space-row">
                {profile.spacingScale.map(sp => {
                  const barHeightRem = Number((Math.max(8, sp * 1.15) / 16).toFixed(4));
                  return (
                    <div key={sp} className="fw2-space-item">
                      <span
                        className="fw2-space-box"
                        style={{
                          width: '1.5rem',
                          height: `${barHeightRem}rem`,
                          background: 'color-mix(in srgb, var(--fw-brand) 26%, transparent)',
                          borderTop: '2px solid var(--fw-brand)',
                        }}
                      />
                      <span className="fw2-mono dw-muted" style={{ fontSize: '0.75rem' }}>
                        {sp}
                      </span>
                    </div>
                  );
                })}
              </div>
              <p className="fw2-sec-sub">{profile.spacingRule}</p>
            </section>

            <section className="fw2-sec" aria-label="圆角规格">
              <h3 className="fw2-sec-title">圆角</h3>
              <div className="fw2-radii-row">
                {profile.radii.map(r => {
                  const radRem = Number((r.radius / 16).toFixed(4));
                  return (
                    <div key={r.px} className="fw2-radius-item">
                      <span className="fw2-radius-box" style={{ borderRadius: `${radRem}rem` }} />
                      <strong style={{ fontSize: '0.7813rem' }}>{r.px}</strong>
                      <small className="dw-muted" style={{ fontSize: '0.75rem' }}>
                        {r.target}
                      </small>
                    </div>
                  );
                })}
              </div>
            </section>
          </div>

          <section className="fw2-sec" aria-label="阴影与抬升层级">
            <h3 className="fw2-sec-title">表面与阴影</h3>
            <div className="fw2-elev-stage">
              {profile.elevations.map(el => (
                <div key={el.name} className="fw2-elev-demo" data-kind={el.kind}>
                  <strong style={{ fontSize: '0.75rem' }}>{el.name}</strong>
                  <small className="dw-muted" style={{ fontSize: '0.75rem' }}>
                    {el.spec}
                  </small>
                </div>
              ))}
            </div>
          </section>

          <section className="fw2-sec" aria-label="32枚线性图标规范">
            <div className="fw2-sec-heading-stack">
              <h3 className="fw2-sec-title">图标（32 枚标准语义集）</h3>
              <p className="fw2-sec-sub">{profile.iconSetNote}</p>
            </div>
            <div className="fw2-icon-grid-32">
              {ICON_SPECIMENS_32.map(([label, Icon]) => (
                <div key={label} className="fw2-icon-cell">
                  <Icon aria-hidden="true" />
                  <span>{label}</span>
                </div>
              ))}
            </div>
          </section>

          <section className="fw2-spec-panel" aria-label="底层代码组件对应表">
            <div className="fw2-sec-head">
              <h3 className="fw2-sec-title">{profile.codeMapTitle}</h3>
              <span className="fw2-chip">{profile.codeMappings.length} 项实现绑定</span>
            </div>
            <div className="fw2-clean-table-wrap">
              <table className="fw2-clean-table">
                <thead>
                  <tr>
                    <th scope="col">界面模式</th>
                    <th scope="col">标准代码组件</th>
                    <th scope="col">强制约束规则</th>
                  </tr>
                </thead>
                <tbody>
                  {profile.codeMappings.map(row => (
                    <tr key={row.pattern}>
                      <td style={{ fontWeight: 600, whiteSpace: 'nowrap' }}>{row.pattern}</td>
                      <td className="fw2-mono" style={{ whiteSpace: 'nowrap' }}>
                        <code>{row.component}</code>
                      </td>
                      <td className="dw-muted">{row.rule}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </section>
          </>
          )}
        </div>
      </div>
      )}

      {showMobileSpecimen && (
        <section
          className="fw2-spec-panel fw2-mobile-ruler-panel"
          data-testid="fw2-mobile-standards-specimen"
          data-cds-mobile-inspect={inspectMobile ? 'true' : undefined}
          aria-label="移动端硬刻度与热区标尺"
        >
          <div className="fw2-sec-head">
            <div className="fw2-sec-heading-stack">
              <div className="fw2-btn-row">
                <h3 className="fw2-sec-title">全仓移动端公共硬公约（M-01 ~ M-11）与三系统专属特性</h3>
                <span className="fw2-chip" data-ok="true">公共底座 SSOT · Apple HIG</span>
              </div>
              <p className="fw2-sec-sub">
                公共措施集中收口于 <code>.design/mobile-common/</code>（外观 32–36 与 44×44 透明触区分离、首屏核心 &gt;= 60%、顶栏 &lt;= 112、单搜索、横滑页签、高危隔离 Sheet），MAP / CDS / LLMGW 只维护各自差异特性。
              </p>
            </div>
            <div className="fw2-btn-row">
              <button
                type="button"
                className="ep-button"
                data-testid="toggle-mobile-inspect"
                aria-pressed={inspectMobile}
                onClick={() => setInspectMobile(v => !v)}
              >
                <Target size={13} />
                {inspectMobile ? '隐藏触区与基线透视' : '透视 44×44 触区与 12 基线'}
              </button>
              <Link
                className="ep-button"
                data-testid="mobile-benchmark-board-link"
                to={`/design?project=${encodeURIComponent(activeProjectId)}&board=${encodeURIComponent(benchmarkBoardId)}`}
              >
                活体标杆草稿 {benchmarkBoardId} · 7 纸 30 帧
                <ArrowUpRight size={13} />
              </Link>
            </div>
          </div>

          <div className="fw2-mobile-ruler-grid">
            <div className="fw2-mobile-ruler-card">
              <div className="fw2-mobile-ruler-card-head">
                <strong>外观 vs 透明触区解剖（M-03）</strong>
                <span className="fw2-mono dw-muted">32–36 / 44×44</span>
              </div>
              <p className="fw2-sec-sub">
                行内按钮靠 <code>.cds-touch-target</code> 伪元素补齐 44×44 触区，严禁直接拉成 48 肥砖块。
              </p>
              <div className="fw2-mobile-anatomy-stage">
                <div className="fw2-mobile-anatomy-row">
                  <span className="dw-muted">行内主动作（外观 34）</span>
                  <button type="button" className="fw2-mobile-demo-cta cds-touch-target">
                    <Play aria-hidden="true" />
                    执行
                  </button>
                </div>
                <div className="fw2-mobile-anatomy-row">
                  <span className="dw-muted">紧凑分页（外观 32）</span>
                  <span className="fw2-mobile-demo-pager">
                    <button type="button" className="fw2-mobile-demo-icon cds-touch-target" aria-label="上一页示例">
                      <ChevronLeft aria-hidden="true" />
                    </button>
                    <span className="fw2-mono dw-muted">1/3</span>
                    <button type="button" className="fw2-mobile-demo-icon cds-touch-target" aria-label="下一页示例">
                      <ChevronRight aria-hidden="true" />
                    </button>
                  </span>
                </div>
                <div className="fw2-mobile-anatomy-row">
                  <span className="dw-muted">工具图标（外观 34）</span>
                  <button type="button" className="fw2-mobile-demo-icon cds-touch-target" aria-label="刷新示例">
                    <RefreshCw aria-hidden="true" />
                  </button>
                </div>
              </div>
            </div>

            <div className="fw2-mobile-ruler-card fw2-mobile-baseline-card">
              <div className="fw2-mobile-ruler-card-head">
                <strong>单调字阶与单左基线（M-04 / M-05）</strong>
                <span className="fw2-mono dw-muted">16 &gt; 14 &gt;= 13 &gt; 11.5</span>
              </div>
              <p className="fw2-sec-sub">
                子指标与按钮字号严禁大于区块标题；全页单层外距 0.75rem（12），间距走 4 / 8 / 12 / 16。
              </p>
              <div className="fw2-mobile-type-stack">
                <div className="fw2-mobile-type-row">
                  <span className="fw2-mobile-type-h1">主标题 · MongoDB :27017</span>
                  <span className="fw2-mono dw-muted">16 · 650</span>
                </div>
                <div className="fw2-mobile-type-row">
                  <span className="fw2-mobile-type-h2">区块标题 · 命令 / 结果</span>
                  <span className="fw2-mono dw-muted">14 · 650</span>
                </div>
                <div className="fw2-mobile-type-row">
                  <span className="fw2-mobile-type-body">正文与控件 · 执行 / 列表行</span>
                  <span className="fw2-mono dw-muted">13 · 500</span>
                </div>
                <div className="fw2-mobile-type-row">
                  <span className="fw2-mobile-type-meta">辅助元信息 · 04:07:39 · 第 1–50 条</span>
                  <span className="fw2-mono dw-muted">11.5 · 400</span>
                </div>
              </div>
            </div>

            <div className="fw2-mobile-ruler-card">
              <div className="fw2-mobile-ruler-card-head">
                <strong>公共秩序红线与三拆法（M-01 / M-07~M-10）</strong>
                <span className="fw2-mono dw-muted">9 项机检</span>
              </div>
              <p className="fw2-sec-sub">
                禁止桌面侧栏硬竖排、双搜索框套娃、折行页签与多橙砖；按场景选用三拆法：
              </p>
              <div className="fw2-mobile-budget-pills">
                <span className="fw2-chip" data-ok="true">顶栏 &lt;= 112</span>
                <span className="fw2-chip" data-ok="true">唯一搜索框</span>
                <span className="fw2-chip" data-ok="true">页签无滚横滑</span>
                <span className="fw2-chip" data-ok="true">告警 &lt;= 36 折行</span>
                <span className="fw2-chip" data-ok="true">单屏 CTA &lt;= 1</span>
                <span className="fw2-chip" data-ok="true">高危隔离 Sheet</span>
              </div>
              <div className="fw2-mobile-split-list">
                <div className="fw2-mobile-split-item">
                  <strong>A 顶栏胶囊 + 分段 Tab</strong>
                  <span className="dw-muted">数据库工作台、监控详情、编辑器</span>
                </div>
                <div className="fw2-mobile-split-item">
                  <strong>B 底部半屏抽屉 Sheet</strong>
                  <span className="dw-muted">侧栏提醒、目录切换、多维筛选与高危确认</span>
                </div>
                <div className="fw2-mobile-split-item">
                  <strong>C 1 列媒体卡 / 2 行黄金流水钻取</strong>
                  <span className="dw-muted">设计画廊、验收报告、代码审查与遥测日志</span>
                </div>
              </div>
            </div>
          </div>

          <div className="fw2-mobile-ruler-grid" data-testid="fw2-mobile-system-specialties">
            <div className="fw2-mobile-ruler-card">
              <div className="fw2-mobile-ruler-card-head">
                <strong>CDS 专属移动特性</strong>
                <span className="fw2-mono dw-muted">FW-CDS-UI · R-07</span>
              </div>
              <p className="fw2-sec-sub">
                三档尺度补偿 <code>.cds-touch-target</code>；<code>TopBar.mobilePrimary</code> 直达新建/预览；生产发布与强制更新物理隔离进二次确认 Sheet。
              </p>
            </div>
            <div className="fw2-mobile-ruler-card">
              <div className="fw2-mobile-ruler-card-head">
                <strong>MAP 专属移动特性</strong>
                <span className="fw2-mono dw-muted">FW-MAP-ADMIN · 第四节</span>
              </div>
              <p className="fw2-sec-sub">
                山野白纸面与手作插画；五槽镜片底栏 <code>MobileTabBar</code> + 中央加号两步直达；嵌套卡片自动去框；AI 流式任务切页不断连。
              </p>
            </div>
            <div className="fw2-mobile-ruler-card">
              <div className="fw2-mobile-ruler-card-head">
                <strong>LLMGW 专属移动特性</strong>
                <span className="fw2-mono dw-muted">FW-LLMGW · G-11</span>
              </div>
              <p className="fw2-sec-sub">
                窄屏侧栏切 <code>inert</code> 抽屉护焦；纯冷碳黑无阴影纯平；顶栏唯一 requestId 检索；2 行等宽遥测日志 + 贴底 <code>.a3-drawer</code> 查上游审计。
              </p>
            </div>
          </div>
        </section>
      )}

      {rawOnly && (
        <section className="fw2-fold-panel" aria-label="已登记原始设计令牌">
          <div className="fw2-sec-head">
            <div className="fw2-btn-row">
              <h3 className="fw2-sec-title">已登记原始设计令牌（spec/tokens.json）</h3>
              {revision?.material?.tokens && <span className="fw2-chip">机器可读原文</span>}
            </div>
            {revision?.material?.tokens && (
              <button
                type="button"
                className="ep-button"
                data-testid="toggle-raw-tokens-json"
                aria-expanded={showRawTokens}
                onClick={() => setShowRawTokens(v => !v)}
              >
                <Code2 size={13} />
                {showRawTokens ? '收起原始令牌原文' : '展开完整原始令牌 JSON'}
              </button>
            )}
          </div>
          {revision?.material?.tokens ? (
            showRawTokens ? (
              <div className="dw-surface">{describeDesignValue(revision.material.tokens)}</div>
            ) : (
              <p className="dw-muted" style={{ margin: 0, fontSize: '0.7813rem' }}>
                上方色卡与尺度卡片已从该文件实时解析；如需核对原始 JSON 字段与示意稿清单，点击右侧展开原文。
              </p>
            )
          ) : (
            <p className="dw-placeholder">当前框架版本尚未附加设计令牌（spec/tokens.json）。</p>
          )}
        </section>
      )}
    </div>
  );
}

/* ============================================================================
 * 画板 03：按框架独立结构化的 14 类活体组件标本（profile.componentSpecimens 驱动）
 * ============================================================================ */
type CompCategoryFilter = 'all' | ComponentSpecimenCategory;

function ComponentSpecimenCard({
  spec,
  profileId,
  stageTheme = 'light',
}: {
  spec: ComponentSpecimenSpec;
  profileId: string;
  stageTheme?: 'light' | 'dark';
}) {
  const [scanMode, setScanMode] = useState<'outer' | 'pair'>('outer');
  const [destructMode, setDestructMode] = useState<'keep' | 'void'>('void');
  const initialQty = spec.stepperData?.initial ?? 11800;
  const minQty = spec.stepperData?.min ?? 11600;
  const maxQty = spec.stepperData?.max ?? 12000;
  const stepQty = spec.stepperData?.step ?? 100;
  const unitSuffix = spec.stepperData?.unitSuffix ? ` ${spec.stepperData.unitSuffix}` : '';
  const [qty, setQty] = useState(initialQty);
  const [density, setDensity] = useState<'compact' | 'standard' | 'loose'>('standard');
  const [activeFilter, setActiveFilter] = useState<'active' | 'all'>('active');
  const [photos, setPhotos] = useState<string[]>(() => spec.uploaderData?.initialItems ?? ['证据 01', '证据 02']);

  useEffect(() => {
    setQty(spec.stepperData?.initial ?? 11800);
    setPhotos(spec.uploaderData?.initialItems ?? ['证据 01', '证据 02']);
  }, [profileId, spec.id, spec.stepperData?.initial, spec.uploaderData?.initialItems]);

  return (
    <article className="fw2-comp-card" data-specimen-kind={spec.kind}>
      <div className="fw2-comp-head">
        <h3>
          {spec.title} <code>{spec.codeRef}</code>
        </h3>
        <small>{spec.subtitle}</small>
      </div>

      <div className="fw2-comp-stage" data-authentic="true" data-stage-theme={stageTheme}>
        {spec.kind === 'button' && spec.buttonData && (
          <>
            <div className="fw2-btn-row">
              <button type="button" className="fw2-brand-btn">
                {spec.buttonData.primaryLabel}
              </button>
              <button type="button" className="fw2-sec-btn">
                {spec.buttonData.secondaryLabel}
              </button>
              <button type="button" className="fw2-danger-btn">
                {spec.buttonData.dangerSolidLabel}
              </button>
            </div>
            <div className="fw2-btn-row">
              <button type="button" className="fw2-danger-outline-btn">
                {spec.buttonData.dangerOutlineLabel}
              </button>
              <button type="button" className="fw2-sec-btn" disabled>
                {spec.buttonData.disabledLabel}
              </button>
              <button type="button" className="fw2-text-link-btn">
                {spec.buttonData.linkLabel}
              </button>
            </div>
          </>
        )}

        {spec.kind === 'object-card' && spec.objectCards && (
          <>
            {spec.objectCards.map(card => (
              <div key={card.title} className="fw2-mini-obj">
                <div className="fw2-mini-obj-top">
                  <strong>{card.title}</strong>
                  <span className="fw2-stag" data-tone={card.tone}>
                    {card.status}
                  </span>
                </div>
                <div className="fw2-mini-obj-mid">
                  <span className="fw2-mini-metric">{card.metric}</span>
                  <span className="dw-muted">{card.progressHint}</span>
                </div>
              </div>
            ))}
          </>
        )}

        {spec.kind === 'next-step-card' && spec.nextStepData && (
          <>
            <div className="fw2-mini-obj" style={{ gap: '0.5rem' }}>
              <div className="fw2-mini-obj-top">
                <span className="fw2-stag" data-tone="info">
                  {spec.nextStepData.statusLabel}
                </span>
                <code className="fw2-mono dw-muted" style={{ fontSize: '0.75rem' }}>
                  {spec.nextStepData.codeId}
                </code>
              </div>
              <strong>{spec.nextStepData.cardTitle}</strong>
              <div className="fw2-summary-pair">
                <div>
                  <div className="dw-muted" style={{ fontSize: '0.75rem' }}>
                    {spec.nextStepData.metricLeftLabel}
                  </div>
                  <span className="fw2-mini-metric">{spec.nextStepData.metricLeftValue}</span>
                </div>
                <div>
                  <div className="dw-muted" style={{ fontSize: '0.75rem' }}>
                    {spec.nextStepData.metricRightLabel}
                  </div>
                  <span className="fw2-mini-metric">{spec.nextStepData.metricRightValue}</span>
                </div>
              </div>
            </div>
            <div className="fw2-next-card">
              <small>下一步焦点</small>
              <strong>{spec.nextStepData.nextActionTitle}</strong>
              <span className="dw-muted" style={{ fontSize: '0.75rem' }}>
                {spec.nextStepData.nextActionReason}
              </span>
            </div>
          </>
        )}

        {spec.kind === 'field-row' && spec.fieldRows && (
          <dl className="fw2-field-dl">
            {spec.fieldRows.map(row => (
              <div key={row.label} style={{ display: 'contents' }}>
                <dt>{row.label}</dt>
                <dd className={row.mono ? 'fw2-mono' : undefined}>{row.value}</dd>
              </div>
            ))}
          </dl>
        )}

        {spec.kind === 'status-tag' && spec.statusTagGroups && (
          <>
            <div className="fw2-btn-row">
              {spec.statusTagGroups.primary.map(tag => (
                <span key={tag.label} className="fw2-stag" data-tone={tag.tone}>
                  {tag.label}
                </span>
              ))}
            </div>
            <div className="fw2-btn-row">
              {spec.statusTagGroups.secondary.map(tag => (
                <span key={tag.label} className="fw2-stag" data-tone={tag.tone}>
                  {tag.label}
                </span>
              ))}
            </div>
            <div className="fw2-btn-row">
              <GovernanceTierBadge tier="strict" />
              <GovernanceTierBadge tier="standard" />
              <GovernanceTierBadge tier="loose" />
            </div>
          </>
        )}

        {spec.kind === 'notice-bar' && spec.notices && (
          <>
            <div className="fw2-notice" data-tone="info">
              <Info aria-hidden="true" />
              <span>{spec.notices.info}</span>
            </div>
            <div className="fw2-notice" data-tone="warn">
              <AlertTriangle aria-hidden="true" />
              <span>{spec.notices.warn}</span>
            </div>
            <div className="fw2-notice" data-tone="danger">
              <AlertOctagon aria-hidden="true" />
              <span>{spec.notices.danger}</span>
            </div>
          </>
        )}

        {spec.kind === 'option-cards' && spec.optionCardsData && (
          <>
            <div className="fw2-opt-list" role="radiogroup" aria-label="模式选项卡片">
              <button
                type="button"
                role="radio"
                data-testid="demo-opt-outer"
                className="fw2-opt-card"
                aria-checked={scanMode === 'outer'}
                onClick={() => setScanMode('outer')}
              >
                <span className="fw2-opt-dot" />
                <span className="fw2-opt-body">
                  <strong>{spec.optionCardsData.modeChoices[0].title}</strong>
                  <small>{spec.optionCardsData.modeChoices[0].desc}</small>
                </span>
              </button>
              <button
                type="button"
                role="radio"
                data-testid="demo-opt-pair"
                className="fw2-opt-card"
                aria-checked={scanMode === 'pair'}
                onClick={() => setScanMode('pair')}
              >
                <span className="fw2-opt-dot" />
                <span className="fw2-opt-body">
                  <strong>{spec.optionCardsData.modeChoices[1].title}</strong>
                  <small>{spec.optionCardsData.modeChoices[1].desc}</small>
                </span>
              </button>
            </div>
            <div className="fw2-opt-pair" role="radiogroup" aria-label="后果选项卡片">
              <button
                type="button"
                role="radio"
                className="fw2-opt-card"
                aria-checked={destructMode === 'keep'}
                onClick={() => setDestructMode('keep')}
              >
                <span className="fw2-opt-dot" />
                <span className="fw2-opt-body">
                  <strong>{spec.optionCardsData.consequenceChoices[0].title}</strong>
                  <small>{spec.optionCardsData.consequenceChoices[0].desc}</small>
                </span>
              </button>
              <button
                type="button"
                role="radio"
                data-testid="demo-opt-void"
                className="fw2-opt-card"
                data-danger="true"
                aria-checked={destructMode === 'void'}
                onClick={() => setDestructMode('void')}
              >
                <span className="fw2-opt-dot" />
                <span className="fw2-opt-body">
                  <strong>{spec.optionCardsData.consequenceChoices[1].title}</strong>
                  <small>{spec.optionCardsData.consequenceChoices[1].desc}</small>
                </span>
              </button>
            </div>
          </>
        )}

        {spec.kind === 'quantity-stepper' && (
          <div className="fw2-stepper" aria-label="数量步进器标本">
            <button
              type="button"
              aria-label="减少数量"
              disabled={qty <= minQty}
              onClick={() => setQty(v => Math.max(minQty, v - stepQty))}
            >
              <Minus size={16} />
            </button>
            <strong className="fw2-mono" data-testid="demo-stepper-value">
              {qty.toLocaleString('zh-CN')}
              {unitSuffix}
            </strong>
            <button
              type="button"
              data-testid="demo-stepper-plus"
              aria-label="增加数量"
              disabled={qty >= maxQty}
              onClick={() => setQty(v => Math.min(maxQty, v + stepQty))}
            >
              <Plus size={16} />
            </button>
          </div>
        )}

        {spec.kind === 'action-bar' && spec.actionBarData && (
          <>
            <div className="fw2-mini-obj">
              <button type="button" className="fw2-brand-btn" style={{ width: '100%' }}>
                {spec.actionBarData.singlePrimary}
              </button>
            </div>
            <div className="fw2-mini-obj" style={{ display: 'grid', gridTemplateColumns: '1fr 1.5fr', gap: '0.5rem' }}>
              <button type="button" className="fw2-sec-btn">
                {spec.actionBarData.pairSecondary}
              </button>
              <button type="button" className="fw2-brand-btn">
                {spec.actionBarData.pairPrimary}
              </button>
            </div>
            <div className="fw2-mini-obj">
              <div className="fw2-mini-obj-mid" style={{ fontSize: '0.75rem' }}>
                <span className="dw-muted">{spec.actionBarData.summaryHint}</span>
                <strong className="fw2-mono">{spec.actionBarData.summaryMetric}</strong>
              </div>
              <button type="button" className="fw2-brand-btn" style={{ width: '100%' }}>
                {spec.actionBarData.confirmPrimary}
              </button>
            </div>
          </>
        )}

        {spec.kind === 'sheet-dialog' && spec.sheetDialogData && (
          <div className="fw2-sheet-mini">
            <div className="fw2-sheet-mini-head">
              <span>{spec.sheetDialogData.sheetTitle}</span>
              <span className="dw-muted" aria-hidden="true">
                <X size={13} />
              </span>
            </div>
            <div className="fw2-sheet-mini-scroll" style={{ padding: '0 0.625rem', textAlign: 'center' }}>
              {spec.sheetDialogData.scrollHint}
            </div>
            <div className="fw2-sheet-mini-foot">
              <button
                type="button"
                className={spec.sheetDialogData.danger !== false ? 'fw2-danger-btn' : 'fw2-brand-btn'}
                style={{ width: '100%' }}
              >
                {spec.sheetDialogData.confirmLabel}
              </button>
            </div>
          </div>
        )}

        {spec.kind === 'filter-bar' && spec.filterBarData && (
          <>
            <div className="fw2-btn-row" style={{ justifyContent: 'space-between' }}>
              <div className="fw2-btn-row">
                <button
                  type="button"
                  className="fw2-sec-btn"
                  style={activeFilter === 'active' ? { borderColor: 'var(--fw-brand)', color: 'var(--fw-brand)' } : undefined}
                  onClick={() => setActiveFilter(curr => (curr === 'active' ? 'all' : 'active'))}
                >
                  {activeFilter === 'active' ? spec.filterBarData.activeLabel : spec.filterBarData.allLabel} <ChevronDown size={13} />
                </button>
                <button type="button" className="fw2-sec-btn">
                  {spec.filterBarData.secondDimension} <ChevronDown size={13} />
                </button>
              </div>
              <button type="button" className="fw2-sec-btn" aria-label="切换排序">
                <ArrowUpDown size={14} />
              </button>
            </div>
            {activeFilter === 'active' && (
              <div className="fw2-btn-row">
                <span className="fw2-chip">
                  {spec.filterBarData.chipPrefix}：{spec.filterBarData.activeLabel}
                </span>
                <button type="button" className="fw2-text-link-btn" onClick={() => setActiveFilter('all')}>
                  清除筛选
                </button>
              </div>
            )}
          </>
        )}

        {spec.kind === 'evidence-uploader' && spec.uploaderData && (
          <div className="fw2-upload-row">
            {photos.map(name => (
              <div key={name} className="fw2-upload-thumb">
                <span style={{ padding: '0 0.25rem', textAlign: 'center', overflow: 'hidden', textOverflow: 'ellipsis' }}>{name}</span>
                <button
                  type="button"
                  className="fw2-upload-del"
                  aria-label={`移除${name}`}
                  onClick={() => setPhotos(prev => prev.filter(p => p !== name))}
                >
                  <X size={11} />
                </button>
              </div>
            ))}
            {photos.length < spec.uploaderData.maxCount && (
              <button
                type="button"
                className="fw2-upload-add"
                onClick={() => setPhotos(prev => [...prev, `${spec.uploaderData!.itemPrefix} 0${prev.length + 1}`])}
              >
                <Camera size={15} />
                <span>
                  {spec.uploaderData.addLabel} {photos.length}/{spec.uploaderData.maxCount}
                </span>
              </button>
            )}
          </div>
        )}

        {spec.kind === 'step-progress' && spec.stepProgressData && (
          <div className="fw2-step-rows">
            <div className="fw2-step-line">
              <span className="fw2-step-dot" data-state="active">
                1
              </span>
              <strong>{spec.stepProgressData.steps[0]}</strong>
              <span className="fw2-step-bar" />
              <span className="fw2-step-dot">2</span>
              <span className="dw-muted">{spec.stepProgressData.steps[1]}</span>
              <span className="fw2-step-bar" />
              <span className="fw2-step-dot">3</span>
              <span className="dw-muted">{spec.stepProgressData.steps[2]}</span>
            </div>
            <div className="fw2-step-line">
              <span className="fw2-step-dot" data-state="done" aria-label="已完成">
                <Check size={11} />
              </span>
              <span className="dw-muted">{spec.stepProgressData.steps[0]}</span>
              <span className="fw2-step-bar" data-done="true" />
              <span className="fw2-step-dot" data-state="active">
                2
              </span>
              <strong>{spec.stepProgressData.steps[1]}</strong>
              <span className="fw2-step-bar" />
              <span className="fw2-step-dot">3</span>
              <span className="dw-muted">{spec.stepProgressData.steps[2]}</span>
            </div>
            <div className="fw2-step-line">
              <span className="fw2-step-dot" data-state="done" aria-label="已完成">
                <Check size={11} />
              </span>
              <span className="dw-muted">{spec.stepProgressData.steps[0]}</span>
              <span className="fw2-step-bar" data-done="true" />
              <span className="fw2-step-dot" data-state="done" aria-label="已完成">
                <Check size={11} />
              </span>
              <span className="dw-muted">{spec.stepProgressData.steps[1]}</span>
              <span className="fw2-step-bar" data-done="true" />
              <span className="fw2-step-dot" data-state="done" aria-label="已完成">
                <Check size={11} />
              </span>
              <strong>{spec.stepProgressData.steps[2]}</strong>
            </div>
          </div>
        )}

        {spec.kind === 'segmented-control' && spec.segmentedData && (
          <>
            <div className="fw2-seg" role="group" aria-label="分段视图切换标本">
              {spec.segmentedData.options.map(opt => (
                <button key={opt.id} type="button" aria-pressed={density === opt.id} onClick={() => setDensity(opt.id)}>
                  {opt.label}
                </button>
              ))}
            </div>
            <small className="dw-muted">
              {spec.segmentedData.options.find(opt => opt.id === density)?.desc}
            </small>
          </>
        )}
      </div>

      <div className="fw2-comp-spec-open" aria-label={`${spec.title} 规格与层级约束`}>
        <div>
          <dt>契约</dt>
          <dd>{spec.rule}</dd>
        </div>
        {spec.kind === 'button' && spec.buttonData && (
          <table className="fw2-clean-table" style={{ fontSize: '0.75rem', marginTop: '0.25rem' }}>
            <tbody>
              {spec.buttonData.hierarchyRows.map(row => (
                <tr key={row.role}>
                  <td>
                    <strong>{row.role}</strong>
                  </td>
                  <td className="dw-muted">{row.desc}</td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
      </div>
    </article>
  );
}

const LOOSE_SEED_SPECIMEN_KINDS = new Set([
  'button',
  'object-card',
  'field-row',
  'status-tag',
  'notice-bar',
  'sheet-dialog',
]);

function Artboard03Components({
  profile,
  revision,
  standalone,
  activeTier = 'loose',
  onChangeTier,
}: {
  profile: DesignFrameworkProfile;
  revision?: FrameworkRevision;
  standalone?: boolean;
  activeTier?: GovernanceTierId;
  onChangeTier?: (next: GovernanceTierId) => void;
}) {
  const docTheme = useDocumentTheme();
  const [cat, setCat] = useState<CompCategoryFilter>('all');
  const [manualStageTheme, setManualStageTheme] = useState<'light' | 'dark' | null>(null);
  const stageTheme = manualStageTheme ?? docTheme;
  const [looseShowAll14, setLooseShowAll14] = useState(false);
  const rawOnly = hasRawMaterialWithoutProfile(revision);
  const rawComponents = typeof revision?.material?.components === 'string' ? revision.material.components.trim() : '';
  const isShortRawComponents = rawComponents.length <= 450;
  const [showRawComponentsDoc, setShowRawComponentsDoc] = useState(false);
  useEffect(() => {
    setShowRawComponentsDoc(false);
    setManualStageTheme(null);
  }, [profile.id, revision?.version]);
  const rawComponentsExpanded = isShortRawComponents || showRawComponentsDoc;
  const specimens = profile.componentSpecimens;
  const basePool =
    activeTier === 'loose' && !looseShowAll14
      ? specimens.filter(item => LOOSE_SEED_SPECIMEN_KINDS.has(item.kind))
      : specimens;
  const visible = cat === 'all' ? basePool : basePool.filter(item => item.category === cat);

  const headingSuffix =
    activeTier === 'strict'
      ? `售卖级全量 UI 组件目录（6 大类 ${COMMERCIAL_COMPONENT_DEFS.length} 项）`
      : activeTier === 'standard'
        ? `标准核心组件规范（${specimens.length} 项参照基准）`
        : '基础组件灵感参考（宽松模式不限制新组件）';

  return (
    <div
      className={rawOnly && standalone ? 'fw2-paper fw2-paper--flat' : 'fw2-paper'}
      style={frameworkBrandStyle(profile)}
      data-fw-screen={standalone ? 'components' : undefined}
    >
      <header className="fw2-sheet-hero">
        <div className="fw2-sheet-eyebrow-row">
          <span className="fw2-eyebrow-pill">{profile.eyebrow03 || profile.eyebrow02}</span>
          {activeTier !== 'strict' && (
          <div className="fw2-btn-row">
            <div className="fw2-seg" role="group" aria-label="组件样张底色">
              <button type="button" aria-pressed={stageTheme === 'light'} onClick={() => setManualStageTheme('light')}>
                白底实景
              </button>
              <button type="button" aria-pressed={stageTheme === 'dark'} onClick={() => setManualStageTheme('dark')}>
                深底实景
              </button>
            </div>
            <div className="fw2-seg" role="group" aria-label="组件分类筛选">
              <button type="button" aria-pressed={cat === 'all'} onClick={() => setCat('all')}>
                全部 ({basePool.length})
              </button>
              <button type="button" aria-pressed={cat === 'action'} onClick={() => setCat('action')}>
                动作栏
              </button>
              <button type="button" aria-pressed={cat === 'card'} onClick={() => setCat('card')}>
                卡片字段
              </button>
              <button type="button" aria-pressed={cat === 'form'} onClick={() => setCat('form')}>
                表单上传
              </button>
              <button type="button" aria-pressed={cat === 'feedback'} onClick={() => setCat('feedback')}>
                状态弹窗
              </button>
            </div>
          </div>
          )}
        </div>
        <h2 className="fw2-sheet-title">{profile.displayTitle} · {headingSuffix}</h2>
        <p className="fw2-sheet-lead">
          {activeTier === 'strict'
            ? '严格模式执行商业售卖级前端 UI 组件库标准：完整列举通用动作、导航外壳、表单录入、数据展示、筛选命令、反馈浮层共 6 大类 36 项活体控件，未列举组件严禁私造。'
            : activeTier === 'standard'
              ? profile.summary03
              : '宽松模式下精选 6 项高频活体种子控件展示品牌色与质感倾向，业务稿件可自由创造专属新组件形态。'}
        </p>
      </header>

      {!rawOnly && (
        <TierScopeModeStrip
          activeTier={activeTier}
          onChangeTier={onChangeTier}
          rightSlot={
            activeTier === 'loose' ? (
              <button type="button" className="ep-button" onClick={() => setLooseShowAll14(v => !v)}>
                {looseShowAll14 ? '收起为 6 项种子参考' : `展开标准 ${specimens.length} 项参考`}
              </button>
            ) : undefined
          }
        />
      )}

      {profile.disabledSections?.['03.components'] ? (
        <SectionExemptionBanner sectionKey="03.components" label="标准业务组件集" disabledSections={profile.disabledSections} />
      ) : activeTier === 'strict' ? (
        <CommercialUiCatalog profile={profile} stageTheme={stageTheme} onChangeStageTheme={setManualStageTheme} />
      ) : (
        <div className="fw2-comp-grid">
          {visible.map(spec => (
            <ComponentSpecimenCard key={`${profile.id}-${spec.id}`} spec={spec} profileId={profile.id} stageTheme={stageTheme} />
          ))}
        </div>
      )}

      {rawComponents && (
        <section className="fw2-fold-panel" aria-label="已登记组件规范全文">
          <div className="fw2-sec-head">
            <div className="fw2-btn-row">
              <h3 className="fw2-sec-title">已登记组件规范全文（spec/components.md）</h3>
              <span className="fw2-chip">源码出处与模块差异</span>
            </div>
            {!isShortRawComponents && (
              <button
                type="button"
                className="ep-button"
                data-testid="toggle-raw-components-doc"
                aria-expanded={rawComponentsExpanded}
                onClick={() => setShowRawComponentsDoc(v => !v)}
              >
                {rawComponentsExpanded ? '收起组件规范全文' : '展开组件来源与差异全文'}
                <ChevronDown size={13} style={rawComponentsExpanded ? { transform: 'rotate(180deg)' } : undefined} />
              </button>
            )}
          </div>
          {rawComponentsExpanded ? (
            <div className="dw-markdown">
              <ReadableNotes source={rawComponents} />
            </div>
          ) : (
            <p className="dw-muted" style={{ margin: 0, fontSize: '0.7813rem' }}>
              包含正式源码路径、无横线原语清单、示意稿固定链接与监控差异样例，点击右侧按需展开。
            </p>
          )}
        </section>
      )}
    </div>
  );
}

/* ============================================================================
 * 画板 04：按框架独立结构化的 10 种通用状态与异常恢复契约（profile.stateSpecimens 驱动）
 * ============================================================================ */
function StateSpecimenViewport({
  state,
  mobile = false,
  stageTheme = 'light',
}: {
  state: StateSpecimenSpec;
  mobile?: boolean;
  stageTheme?: 'light' | 'dark';
}) {
  const statusStrip = (
    <div className="fw2-mini-status-strip">
      <span>{mobile ? '09:41' : 'Workspace'}</span>
      <span>{state.kind}</span>
    </div>
  );

  if (state.kind === 'loading') {
    return (
      <div className="fw2-phone-viewport" data-authentic="true" data-stage-theme={stageTheme}>
        {statusStrip}
        <div style={{ padding: '0.625rem 0.75rem 0.75rem', display: 'flex', flexDirection: 'column', gap: '0.5rem', flex: 1 }}>
          <div className="fw2-skel-card" aria-busy="true">
            <span className="fw2-skel-line cds-loading-skeleton-line" style={{ width: '62%' }} />
            <span className="fw2-skel-line cds-loading-skeleton-line" style={{ width: '40%' }} />
            <span className="fw2-skel-line cds-loading-skeleton-line" style={{ width: '82%' }} />
          </div>
          <div className="fw2-skel-card" aria-busy="true">
            <span className="fw2-skel-line cds-loading-skeleton-line" style={{ width: '54%' }} />
            <span className="fw2-skel-line cds-loading-skeleton-line" style={{ width: '75%' }} />
          </div>
          <div className="dw-muted" style={{ textAlign: 'center', fontSize: '0.75rem', marginTop: 'auto' }}>
            {state.headline}
          </div>
        </div>
      </div>
    );
  }

  if (state.kind === 'conflict-409' || state.kind === 'single-btn-error') {
    const isConflict = state.kind === 'conflict-409';
    return (
      <div className="fw2-phone-viewport" data-authentic="true" data-stage-theme={stageTheme}>
        {statusStrip}
        <div className="fw2-phone-scrim">
          <div className="fw2-phone-dialog">
            {isConflict ? (
              <RefreshCw size={20} style={{ color: 'var(--fw-brand)' }} />
            ) : (
              <AlertTriangle size={20} style={{ color: 'var(--fw-danger)' }} />
            )}
            <strong>{state.headline}</strong>
            <p>{state.description}</p>
            {state.actionLabel && (
              <button
                type="button"
                className={isConflict ? 'fw2-brand-btn' : 'fw2-sec-btn'}
                style={{ width: '100%', marginTop: '0.25rem' }}
              >
                {state.actionLabel}
              </button>
            )}
            {state.secondaryLabel && (
              <button type="button" className="fw2-text-link-btn" style={{ fontSize: '0.75rem' }}>
                {state.secondaryLabel}
              </button>
            )}
          </div>
        </div>
      </div>
    );
  }

  if (state.kind === 'uncertain-timeout') {
    return (
      <div className="fw2-phone-viewport" data-authentic="true" data-stage-theme={stageTheme}>
        {statusStrip}
        <div style={{ padding: '0.625rem', display: 'flex', flexDirection: 'column', justifyContent: 'space-between', gap: '0.5rem', flex: 1 }}>
          <div style={{ display: 'grid', gap: '0.5rem' }}>
            <div className="fw2-notice" data-tone="warn">
              <AlertTriangle aria-hidden="true" />
              <span>{state.headline}</span>
            </div>
            <div className="fw2-skel-card" style={{ fontSize: '0.75rem' }}>
              <span>{state.description}</span>
            </div>
          </div>
          <div style={{ display: 'grid', gap: '0.375rem' }}>
            {state.actionLabel && (
              <button type="button" className="fw2-brand-btn" style={{ width: '100%' }}>
                {state.actionLabel}
              </button>
            )}
            <button type="button" className="fw2-sec-btn" disabled style={{ width: '100%' }}>
              写会话已锁止防重提
            </button>
          </div>
        </div>
      </div>
    );
  }

  if (state.kind === 'weak-network') {
    return (
      <div className="fw2-phone-viewport" data-authentic="true" data-stage-theme={stageTheme}>
        {statusStrip}
        <div
          className="fw2-notice"
          data-tone="warn"
          style={{ borderRadius: 0, borderLeft: 0, borderRight: 0, borderTop: 0 }}
        >
          <WifiOff aria-hidden="true" />
          <span>{state.headline}</span>
        </div>
        <div style={{ padding: '0.5rem 0.75rem 0.75rem', display: 'grid', gap: '0.5rem', fontSize: '0.75rem' }}>
          <div className="fw2-skel-card">
            <span className="dw-muted">{state.description}</span>
          </div>
          <div className="fw2-skel-card">
            <span className="fw2-skel-line" style={{ width: '58%' }} />
            <span className="fw2-skel-line" style={{ width: '76%' }} />
          </div>
        </div>
      </div>
    );
  }

  if (state.kind === 'toast-receipt') {
    return (
      <div className="fw2-phone-viewport" data-authentic="true" data-stage-theme={stageTheme}>
        {statusStrip}
        <div style={{ padding: '0.625rem 0.75rem 0.75rem', display: 'flex', flexDirection: 'column', justifyContent: 'space-between', gap: '0.5rem', flex: 1 }}>
          <div className="fw2-skel-card">
            <span className="fw2-skel-line" style={{ width: '60%' }} />
            <span className="fw2-skel-line" style={{ width: '42%' }} />
          </div>
          <div style={{ display: 'grid', placeItems: 'center' }}>
            <span className="fw2-toast-pill">
              <Check size={14} /> {state.toastText ?? state.headline}
            </span>
          </div>
          <div className="fw2-skel-card">
            <span className="dw-muted" style={{ fontSize: '0.75rem' }}>
              {state.description}
            </span>
          </div>
        </div>
      </div>
    );
  }

  const IconComp =
    state.kind === 'filter-empty'
      ? Search
      : state.kind === 'load-error'
        ? WifiOff
        : state.kind === 'forbidden'
          ? Lock
          : FileText;

  return (
    <div className="fw2-phone-viewport" data-authentic="true" data-stage-theme={stageTheme}>
      {statusStrip}
      <div className="fw2-phone-center">
        <span className="fw2-state-icon-circle" data-tone={state.kind === 'load-error' ? 'danger' : undefined}>
          <IconComp size={18} />
        </span>
        <strong>{state.headline}</strong>
        <p>{state.description}</p>
        {state.actionLabel && (
          <button
            type="button"
            className={state.kind === 'load-error' || state.kind === 'empty' ? 'fw2-brand-btn' : 'fw2-sec-btn'}
          >
            {state.actionLabel}
          </button>
        )}
      </div>
    </div>
  );
}

const LOOSE_CORE_STATE_KINDS = new Set(['loading', 'empty', 'load-error', 'toast-receipt']);

function Artboard04UniversalStates({
  profile,
  revision,
  standalone,
  activeTier = 'loose',
}: {
  profile: DesignFrameworkProfile;
  revision?: FrameworkRevision;
  standalone?: boolean;
  activeTier?: GovernanceTierId;
}) {
  const docTheme = useDocumentTheme();
  const [manualStageTheme, setManualStageTheme] = useState<'light' | 'dark' | null>(null);
  const stageTheme = manualStageTheme ?? docTheme;
  const [looseShowAllStates, setLooseShowAllStates] = useState(false);
  useEffect(() => {
    setManualStageTheme(null);
  }, [profile.id, revision?.version]);
  const mobile = isMobileFramework(profile);
  const rawOnly = hasRawMaterialWithoutProfile(revision);
  const visibleStates =
    activeTier === 'loose' && !looseShowAllStates
      ? profile.stateSpecimens.filter(s => LOOSE_CORE_STATE_KINDS.has(s.kind))
      : profile.stateSpecimens;

  return (
    <div
      className={rawOnly && standalone ? 'fw2-paper fw2-paper--flat' : 'fw2-paper'}
      style={frameworkBrandStyle(profile)}
      data-fw-screen={standalone ? 'states' : undefined}
    >
      <header className="fw2-sheet-hero">
        <div className="fw2-sheet-eyebrow-row">
          <span className="fw2-eyebrow-pill">{profile.eyebrow04}</span>
          <div className="fw2-btn-row">
            <div className="fw2-seg" role="group" aria-label="状态样张底色">
              <button type="button" aria-pressed={stageTheme === 'light'} onClick={() => setManualStageTheme('light')}>
                白底实景
              </button>
              <button type="button" aria-pressed={stageTheme === 'dark'} onClick={() => setManualStageTheme('dark')}>
                深底实景
              </button>
            </div>
            {activeTier === 'loose' ? (
              <button type="button" className="ep-button" onClick={() => setLooseShowAllStates(v => !v)}>
                {looseShowAllStates ? '收起为 4 项基础状态' : `展开标准全部 ${profile.stateSpecimens.length} 态`}
              </button>
            ) : (
              <span className="fw2-chip" data-ok="true">
                {profile.stateSpecimens.length} 态全覆盖 · 零错误码裸露
              </span>
            )}
          </div>
        </div>
        <h2 className="fw2-sheet-title">
          {profile.displayTitle} · {activeTier === 'loose' && !looseShowAllStates ? '核心反馈四态（宽松精简参考）' : '通用状态'}
        </h2>
        <p className="fw2-sheet-lead">
          {rawOnly
            ? '基于当前框架令牌与「01 交互原则与架构」状态契约渲染的交互样张，自动跟随双主题，零裸露错误码。'
            : profile.summary04}
        </p>
      </header>

      {profile.disabledSections?.['04.states'] ? (
        <SectionExemptionBanner sectionKey="04.states" label="标准十态异常恢复" disabledSections={profile.disabledSections} />
      ) : (
        <div className="fw2-states-grid">
          {visibleStates.map(st => (
            <article key={`${profile.id}-${st.kind}`} className="fw2-state-col">
              <div className="fw2-state-caption">
                <strong>{st.captionTitle}</strong>
                <small>{st.captionNote}</small>
              </div>
              <StateSpecimenViewport state={st} mobile={mobile} stageTheme={stageTheme} />
              <small className="dw-muted" style={{ fontSize: '0.75rem' }}>
                {st.ruleContract}
              </small>
            </article>
          ))}
        </div>
      )}
    </div>
  );
}

/* ============================================================================
 * 100vw 大气多画板全景舞台（/design?project=...&framework=...&mode=canvas）
 * 支持项目下全部已发布框架 + 内置四套框架 + 05+ 特殊框架自定义扩展画板！
 * ============================================================================ */
export function FrameworkFullscreenCanvas({
  workspace,
  command,
  feedback,
}: {
  workspace?: DesignWorkspace;
  command?: DesignCommand;
  feedback?: ReactNode;
}) {
  const [params, setParams] = useSearchParams();
  const navigate = useNavigate();
  const projectId = params.get('project') || workspace?.projectId || 'prd-agent';
  const fwId = params.get('framework') || workspace?.frameworks[0]?.id || 'FW-CDS-UI';
  const canvasOrigin = useCardGroupOrigin(`framework:${fwId}:`);

  const catalog = useMemo(() => {
    const map = new Map<string, { id: string; label: string; framework?: Framework }>();
    const shortLabels: Record<string, string> = {
      'FW-CDS-UI': 'CDS 交付平台',
      'FW-MAP-ADMIN': 'MAP 产品平台',
      'FW-LLMGW': 'LLMGW 模型网关',
      'FW-FIELD-MOBILE': '标识助手移动端',
    };
    if (!workspace) {
      for (const id of ['FW-CDS-UI', 'FW-MAP-ADMIN', 'FW-LLMGW', 'FW-FIELD-MOBILE']) {
        map.set(id, { id, label: shortLabels[id] ?? id });
      }
      if (!map.has(fwId)) {
        map.set(fwId, { id: fwId, label: shortLabels[fwId] ?? fwId });
      }
      return [...map.values()];
    }
    const order = [...PRIMARY_SYSTEM_FRAMEWORK_IDS, 'FW-FIELD-MOBILE'];
    const sorted = [...workspace.frameworks].sort((a, b) => {
      const ia = order.indexOf(a.id as never);
      const ib = order.indexOf(b.id as never);
      if (ia === -1 && ib === -1) return a.id.localeCompare(b.id);
      if (ia === -1) return 1;
      if (ib === -1) return -1;
      return ia - ib;
    });
    for (const fw of sorted) {
      const latest = fw.versions.at(-1);
      map.set(fw.id, {
        id: fw.id,
        label: shortLabels[fw.id] ?? latest?.title ?? fw.id,
        framework: fw,
      });
    }
    return [...map.values()];
  }, [workspace, fwId]);

  const currentFw = workspace?.frameworks.find(f => f.id === fwId);
  const versionParamRaw = params.get('version');
  const requestedVersion =
    versionParamRaw !== null && /^\d+$/.test(versionParamRaw) ? Number(versionParamRaw) : undefined;
  const currentRev = useMemo(
    () =>
      currentFw
        ? (requestedVersion !== undefined ? currentFw.versions.find(v => v.version === requestedVersion) : undefined) ??
          currentFw.versions.at(-1)
        : undefined,
    [currentFw, requestedVersion],
  );
  const latestRev = currentFw?.versions.at(-1);
  const isLatestRevision = !currentFw || !currentRev || currentRev.version === latestRev?.version;

  useEffect(() => {
    if (!isLatestRevision) setCustomModalOpen(false);
  }, [isLatestRevision]);

  const switchToLatestRevision = () => {
    const next = new URLSearchParams(params);
    next.delete('version');
    setParams(next);
  };

  const baseProfile = useMemo(
    () => (currentFw ? resolveFrameworkProfile(currentFw, currentRev) : resolveFrameworkProfileById(fwId)),
    [currentFw, currentRev, fwId],
  );

  const [localOverrides, setLocalOverrides] = useState<
    Record<string, { customBoards?: CustomFrameworkBoard[]; disabledSections?: Record<string, string> }>
  >({});

  useEffect(() => {
    setLocalOverrides({});
  }, [workspace?.frameworks]);

  const overrideKey = `${baseProfile.id}@${currentRev?.version ?? 'latest'}`;
  const override = localOverrides[overrideKey];
  const profile: DesignFrameworkProfile = useMemo(
    () => ({
      ...baseProfile,
      customBoards: override?.customBoards ?? baseProfile.customBoards,
      disabledSections: override?.disabledSections ?? baseProfile.disabledSections,
    }),
    [baseProfile, override],
  );

  const customBoards = profile.customBoards ?? [];
  const totalBoards = 5 + customBoards.length;

  const [isMobileCanvas, setIsMobileCanvas] = useState(() =>
    typeof window !== 'undefined' && window.innerWidth < 768,
  );
  const prevMobileCanvasRef = useRef(isMobileCanvas);
  const [viewMode, setViewMode] = useState<'board' | 'single' | 'scroll'>(() =>
    typeof window !== 'undefined' && window.innerWidth < 768 ? 'single' : 'board',
  );
  const [boardScale, setBoardScale] = useState<'wall' | 'mid' | 'wide'>('wall');
  const [focusedBoard, setFocusedBoard] = useState<string>('00');
  const [agentFirst, setAgentFirst] = useState(false);
  const [metaGovOpen, setMetaGovOpen] = useState(false);
  const [customModalOpen, setCustomModalOpen] = useState(false);
  const [fwMenuOpen, setFwMenuOpen] = useState(false);
  const [canvasMoreOpen, setCanvasMoreOpen] = useState(false);
  const [mobileSheetOpen, setMobileSheetOpen] = useState(false);
  useEffect(() => {
    const sync = () => {
      const mobile = window.innerWidth < 768;
      if (mobile !== prevMobileCanvasRef.current) {
        prevMobileCanvasRef.current = mobile;
        setIsMobileCanvas(mobile);
        setMobileSheetOpen(false);
        setFwMenuOpen(false);
        setCanvasMoreOpen(false);
        if (mobile) {
          setViewMode(prev => (prev === 'board' ? 'single' : prev));
        }
      }
    };
    sync();
    window.addEventListener('resize', sync);
    return () => window.removeEventListener('resize', sync);
  }, []);
  const fwMenuWrapRef = useRef<HTMLDivElement>(null);
  const fwMenuBtnRef = useRef<HTMLButtonElement>(null);
  const canvasMoreBtnRef = useRef<HTMLButtonElement>(null);
  const fwMenuId = useId();
  const canvasMoreId = useId();

  useEffect(() => {
    if (!fwMenuOpen) return;
    const onPointerDown = (e: PointerEvent) => {
      if (fwMenuWrapRef.current && !fwMenuWrapRef.current.contains(e.target as Node)) {
        setFwMenuOpen(false);
      }
    };
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        setFwMenuOpen(false);
        fwMenuBtnRef.current?.focus();
      }
    };
    document.addEventListener('pointerdown', onPointerDown);
    document.addEventListener('keydown', onKeyDown);
    return () => {
      document.removeEventListener('pointerdown', onPointerDown);
      document.removeEventListener('keydown', onKeyDown);
    };
  }, [fwMenuOpen]);
  const { activeTier, setActiveTier } = useGovernanceState(workspace, command);
  const urlTier = params.get('tier');
  const effectiveTier: GovernanceTierId =
    urlTier === 'strict' || urlTier === 'standard' || urlTier === 'loose' ? urlTier : activeTier;
  const changeEffectiveTier = (nextTier: GovernanceTierId) => {
    void setActiveTier(nextTier);
    if (params.has('tier')) {
      const next = new URLSearchParams(params);
      next.set('tier', nextTier);
      setParams(next);
    }
  };

  const [theme, setTheme] = useState<'light' | 'dark'>(() =>
    typeof document !== 'undefined' && document.documentElement.dataset.theme === 'dark' ? 'dark' : 'light',
  );
  const [grabbing, setGrabbing] = useState(false);
  const stageRef = useRef<HTMLDivElement>(null);
  const dragState = useRef<{ startX: number; startY: number; left: number; top: number } | null>(null);

  const toggleTheme = () => {
    const next = theme === 'dark' ? 'light' : 'dark';
    applyThemeMode(next);
    setTheme(next);
  };

  const changeFramework = (nextFw: string) => {
    const next = new URLSearchParams(params);
    next.set('framework', nextFw);
    next.delete('version');
    setParams(next);
    setFocusedBoard('00');
  };

  const openSingleBoard = (no: string) => {
    setFocusedBoard(no);
    setViewMode('single');
    stageRef.current?.scrollTo({ top: 0, left: 0 });
  };

  const exitCanvas = () => {
    if (canvasOrigin) { navigate(canvasOrigin); return; }
    if (workspace && !currentFw) {
      navigate(`/design?project=${encodeURIComponent(projectId)}&view=frameworks`);
      return;
    }
    const verSuffix =
      requestedVersion !== undefined && currentRev?.version === requestedVersion
        ? `&version=${encodeURIComponent(String(requestedVersion))}`
        : '';
    navigate(`/design?project=${encodeURIComponent(projectId)}&framework=${encodeURIComponent(profile.id)}${verSuffix}&tab=overview`);
  };

  const handleSaveCustomBoard = async ({
    board,
    disabledSections,
  }: {
    board?: CustomFrameworkBoard;
    disabledSections?: Record<string, string>;
  }): Promise<boolean> => {
    if (!isLatestRevision) return false;
    const ok = await runGuardedFrameworkCommand(command, workspace, 'framework.custom.board', {
      frameworkId: profile.id,
      baseVersion: currentFw ? (currentRev?.version ?? 0) : 0,
      ...(board ? { board } : {}),
      ...(disabledSections !== undefined ? { disabledSections } : {}),
    });
    if (!ok) return false;
    if (params.has('version')) {
      const next = new URLSearchParams(params);
      next.delete('version');
      setParams(next);
    }
    const nextBoards = [...customBoards];
    if (board) {
      const idx = nextBoards.findIndex(b => b.no === board.no);
      if (idx < 0) nextBoards.push(board);
      else nextBoards[idx] = board;
      nextBoards.sort((a, b) => a.no.localeCompare(b.no));
    }
    const nextKey = `${profile.id}@latest`;
    setLocalOverrides(prev => ({
      ...prev,
      [overrideKey]: {
        customBoards: nextBoards,
        disabledSections: disabledSections ?? profile.disabledSections,
      },
      [nextKey]: {
        customBoards: nextBoards,
        disabledSections: disabledSections ?? profile.disabledSections,
      },
    }));
    return true;
  };

  const handleRemoveCustomBoard = async (removeNo: string): Promise<boolean> => {
    if (!isLatestRevision) return false;
    const ok = await runGuardedFrameworkCommand(command, workspace, 'framework.custom.board', {
      frameworkId: profile.id,
      baseVersion: currentFw ? (currentRev?.version ?? 0) : 0,
      removeNo,
    });
    if (!ok) return false;
    if (params.has('version')) {
      const next = new URLSearchParams(params);
      next.delete('version');
      setParams(next);
    }
    const nextBoards = customBoards.filter(b => b.no !== removeNo);
    const nextKey = `${profile.id}@latest`;
    setLocalOverrides(prev => ({
      ...prev,
      [overrideKey]: {
        customBoards: nextBoards,
        disabledSections: profile.disabledSections,
      },
      [nextKey]: {
        customBoards: nextBoards,
        disabledSections: profile.disabledSections,
      },
    }));
    if (focusedBoard === removeNo) setFocusedBoard('00');
    return true;
  };

  const boards: Array<{
    no: string;
    brief: Pick<ArtboardStickyBrief, 'shortTitle' | 'definition' | 'howTo' | 'costOfViolation'>;
    render: () => JSX.Element;
  }> = [
    {
      no: '00',
      brief: profile.artboardBriefs['00'],
      render: () => (
        <Artboard00Home
          profile={profile}
          framework={currentFw}
          revision={currentRev}
          showAgentFirst={agentFirst}
          activeTier={effectiveTier}
          onChangeTier={changeEffectiveTier}
          onNavigateTab={targetTab => {
            const map: Record<string, string> = { principles: '01', tokens: '02', components: '03', states: '04' };
            const b = map[targetTab];
            if (b) openSingleBoard(b);
          }}
        />
      ),
    },
    {
      no: '01',
      brief: profile.artboardBriefs['01'],
      render: () => <Artboard01Principles profile={profile} revision={currentRev} />,
    },
    {
      no: '02',
      brief: profile.artboardBriefs['02'],
      render: () => <Artboard02DesignSpec profile={profile} revision={currentRev} />,
    },
    {
      no: '03',
      brief: profile.artboardBriefs['03'],
      render: () => (
        <Artboard03Components
          profile={profile}
          revision={currentRev}
          activeTier={effectiveTier}
          onChangeTier={changeEffectiveTier}
        />
      ),
    },
    {
      no: '04',
      brief: profile.artboardBriefs['04'],
      render: () => <Artboard04UniversalStates profile={profile} revision={currentRev} activeTier={effectiveTier} />,
    },
    ...customBoards.map(cb => ({
      no: cb.no,
      brief: { shortTitle: cb.shortTitle, ...cb.brief },
      render: () => (
        <ArtboardCustomBoard
          board={cb}
          profile={profile}
          onRemove={isLatestRevision ? handleRemoveCustomBoard : undefined}
        />
      ),
    })),
  ];

  const visibleBoards = viewMode === 'single' ? boards.filter(b => b.no === focusedBoard) : boards;
  const activeCatalogItem = catalog.find(item => item.id === profile.id) ?? catalog[0];

  return (
    <main className="fw2-canvas-page" data-fw-screen="canvas" data-mobile={isMobileCanvas ? 'true' : undefined} style={frameworkBrandStyle(profile)}>
      {isMobileCanvas ? (
        <header className="fw2-studio-bar fw2-studio-bar--mobile" data-testid="canvas-mobile-topbar">
          <button
            type="button"
            className="ep-button fw2-studio-icon-btn"
            data-testid="canvas-exit-btn"
            aria-label="返回工作台"
            title="返回工作台"
            onClick={exitCanvas}
          >
            <ArrowLeft size={15} />
          </button>

          <button
            type="button"
            className="ep-button fw2-studio-mobile-picker"
            data-testid="canvas-mobile-picker-btn"
            aria-expanded={mobileSheetOpen}
            onClick={() => setMobileSheetOpen(true)}
          >
            <span className="fw2-studio-mobile-picker-text">
              {activeCatalogItem?.label ?? profile.id} · {viewMode === 'single' ? `${focusedBoard} 板` : viewMode === 'scroll' ? '长卷' : `全部 ${totalBoards} 板`}
            </span>
            <ChevronDown size={13} />
          </button>

          <button
            type="button"
            className="ep-button fw2-studio-icon-btn"
            data-testid="canvas-mobile-more-btn"
            aria-label="展开画板工具"
            aria-expanded={mobileSheetOpen}
            onClick={() => setMobileSheetOpen(true)}
          >
            <MoreHorizontal size={15} />
          </button>
        </header>
      ) : (
        <header className="fw2-studio-bar fw2-studio-bar--desktop">
          <div className="fw2-studio-left">
            <button
              type="button"
              className="ep-button fw2-studio-back-btn"
              data-testid="canvas-exit-btn"
              aria-label="返回工作台"
              title="返回工作台"
              onClick={exitCanvas}
            >
              <ArrowLeft size={14} />
              <span>返回工作台</span>
            </button>

            <div ref={fwMenuWrapRef} className="fw2-more-menu" data-open={fwMenuOpen || undefined}>
              <button
                type="button"
                ref={fwMenuBtnRef}
                className="ep-button fw2-studio-fw-trigger"
                data-testid="canvas-fw-switcher"
                aria-haspopup="menu"
                aria-expanded={fwMenuOpen}
                aria-controls={fwMenuId}
                onClick={() => setFwMenuOpen(open => !open)}
              >
                <span>{activeCatalogItem?.label ?? profile.id}</span>
                {currentRev && <small className="fw2-studio-fw-ver">v{currentRev.version}</small>}
                <ChevronDown size={13} />
              </button>
              <div
                id={fwMenuId}
                role="menu"
                aria-label="切换系统设计框架"
                className="fw2-more-popover fw2-studio-dropdown"
                hidden={!fwMenuOpen}
              >
                {catalog.map(item => (
                  <button
                    key={item.id}
                    type="button"
                    role="menuitem"
                    className="fw2-more-item"
                    data-testid={`canvas-sys-${item.id}`}
                    data-active={profile.id === item.id ? 'true' : undefined}
                    aria-pressed={profile.id === item.id}
                    onClick={() => {
                      changeFramework(item.id);
                      setFwMenuOpen(false);
                    }}
                  >
                    <span>{item.label}</span>
                  </button>
                ))}
              </div>
            </div>
          </div>

          <div className="fw2-studio-center">
            <div className="fw2-seg" role="group" aria-label="画板陈列模式">
              <button
                type="button"
                data-testid="canvas-view-board"
                aria-pressed={viewMode === 'board'}
                onClick={() => setViewMode('board')}
              >
                <LayoutGrid size={13} style={{ display: 'inline', marginRight: '0.25rem', verticalAlign: '-2px' }} />
                全部 {totalBoards} 板
              </button>
              <button
                type="button"
                data-testid="canvas-view-single"
                aria-pressed={viewMode === 'single'}
                onClick={() => setViewMode('single')}
              >
                单板精读
              </button>
              <button
                type="button"
                data-testid="canvas-view-scroll"
                aria-pressed={viewMode === 'scroll'}
                onClick={() => setViewMode('scroll')}
              >
                <Rows3 size={13} style={{ display: 'inline', marginRight: '0.25rem', verticalAlign: '-2px' }} />
                长卷连读
              </button>
            </div>

            {viewMode === 'board' && (
              <div className="fw2-seg" role="group" aria-label="画板尺度适应">
                <button
                  type="button"
                  data-testid="canvas-scale-wall"
                  aria-pressed={boardScale === 'wall'}
                  onClick={() => setBoardScale('wall')}
                >
                  <Columns2 size={13} style={{ display: 'inline', marginRight: '0.25rem', verticalAlign: '-2px' }} />
                  55%
                </button>
                <button
                  type="button"
                  data-testid="canvas-scale-mid"
                  aria-pressed={boardScale === 'mid'}
                  onClick={() => setBoardScale('mid')}
                >
                  75%
                </button>
                <button
                  type="button"
                  data-testid="canvas-scale-wide"
                  aria-pressed={boardScale === 'wide'}
                  onClick={() => setBoardScale('wide')}
                >
                  100%
                </button>
              </div>
            )}

            {viewMode === 'single' && (
              <div className="fw2-seg" role="group" aria-label="选择精读画板">
                {boards.map(b => (
                  <button key={b.no} type="button" aria-pressed={focusedBoard === b.no} onClick={() => setFocusedBoard(b.no)}>
                    {b.no}
                  </button>
                ))}
              </div>
            )}
          </div>

          <div className="fw2-studio-right">
            <ConstraintTriggerButton activeTier={effectiveTier} compact testId="canvas-open-meta-gov" onClick={() => setMetaGovOpen(true)} />

            <button
              type="button"
              className="ep-button fw2-studio-icon-btn"
              onClick={toggleTheme}
              aria-label="切换画布主题"
              title={theme === 'dark' ? '切换浅色主题' : '切换深色主题'}
            >
              {theme === 'dark' ? <Sun size={14} /> : <Moon size={14} />}
            </button>

            <div className="fw2-more-menu" data-open={canvasMoreOpen || undefined}>
              <button
                type="button"
                ref={canvasMoreBtnRef}
                className="ep-button fw2-more-trigger"
                data-testid="canvas-more-tools"
                aria-label="更多画板工具"
                aria-haspopup="menu"
                aria-expanded={canvasMoreOpen}
                aria-controls={canvasMoreOpen ? canvasMoreId : undefined}
                onClick={() => setCanvasMoreOpen(open => !open)}
              >
                <MoreHorizontal size={14} />
                <span>更多</span>
              </button>
              <AnchoredPopover
                id={canvasMoreId}
                role="menu"
                aria-label="更多画板工具"
                className="fw2-more-popover"
                open={canvasMoreOpen}
                anchorRef={canvasMoreBtnRef}
                align="end"
                widthRem={15}
                onDismiss={() => setCanvasMoreOpen(false)}
              >
                {isLatestRevision ? (
                  <button
                    type="button"
                    role="menuitem"
                    className="fw2-more-item"
                    data-testid="open-custom-board-modal"
                    onClick={() => {
                      setCanvasMoreOpen(false);
                      setCustomModalOpen(true);
                    }}
                  >
                    <Plus size={14} />
                    <span>自定义扩展画板</span>
                  </button>
                ) : (
                  <button
                    type="button"
                    role="menuitem"
                    className="fw2-more-item"
                    data-testid="canvas-more-switch-latest"
                    onClick={() => {
                      setCanvasMoreOpen(false);
                      switchToLatestRevision();
                    }}
                  >
                    <RefreshCw size={14} />
                    <span>切换到最新 v{latestRev?.version} 后编辑扩展板</span>
                  </button>
                )}

                <button
                  type="button"
                  role="menuitem"
                  className="fw2-more-item"
                  data-testid="toggle-agent-view"
                  aria-pressed={agentFirst}
                  onClick={() => {
                    setAgentFirst(v => !v);
                    setCanvasMoreOpen(false);
                  }}
                >
                  <Bot size={14} />
                  <span>{agentFirst ? '切回人 + Agent 并排' : '切为 Agent 契约置顶'}</span>
                </button>
              </AnchoredPopover>
            </div>
          </div>
        </header>
      )}

      {isMobileCanvas && mobileSheetOpen && (
        <div
          className="fw2-mobile-sheet-backdrop"
          role="presentation"
          onClick={e => {
            if (e.target === e.currentTarget) setMobileSheetOpen(false);
          }}
        >
          <div className="fw2-mobile-sheet" role="dialog" aria-label="画板控制面板" data-testid="canvas-mobile-sheet">
            <div className="fw2-mobile-sheet-handle" aria-hidden="true" />
            <div className="fw2-mobile-sheet-head">
              <strong>画板工具</strong>
              <button
                type="button"
                className="ep-button fw2-studio-icon-btn"
                aria-label="关闭画板工具"
                onClick={() => setMobileSheetOpen(false)}
              >
                <X size={14} />
              </button>
            </div>

            <div className="fw2-mobile-sheet-group">
              <span className="fw2-mobile-sheet-label">切换系统框架</span>
              <div className="fw2-mobile-sheet-chips">
                {catalog.map(item => (
                  <button
                    key={item.id}
                    type="button"
                    className="ep-button"
                    data-testid={`canvas-sys-${item.id}`}
                    data-active={profile.id === item.id ? 'true' : undefined}
                    aria-pressed={profile.id === item.id}
                    onClick={() => {
                      changeFramework(item.id);
                      setMobileSheetOpen(false);
                    }}
                  >
                    {item.label}
                  </button>
                ))}
              </div>
            </div>

            <div className="fw2-mobile-sheet-group">
              <span className="fw2-mobile-sheet-label">选择精读画板</span>
              <div className="fw2-mobile-sheet-chips">
                {boards.map(b => (
                  <button
                    key={b.no}
                    type="button"
                    className="ep-button"
                    data-active={viewMode === 'single' && focusedBoard === b.no ? 'true' : undefined}
                    aria-pressed={viewMode === 'single' && focusedBoard === b.no}
                    onClick={() => {
                      setFocusedBoard(b.no);
                      setViewMode('single');
                      setMobileSheetOpen(false);
                    }}
                  >
                    {b.no} {b.brief.shortTitle}
                  </button>
                ))}
              </div>
            </div>

            <div className="fw2-mobile-sheet-group">
              <span className="fw2-mobile-sheet-label">视图与操作</span>
              <div className="fw2-mobile-sheet-chips">
                <button
                  type="button"
                  className="ep-button"
                  data-testid="canvas-view-single"
                  aria-pressed={viewMode === 'single'}
                  onClick={() => { setViewMode('single'); setMobileSheetOpen(false); }}
                >
                  单板精读
                </button>
                <button
                  type="button"
                  className="ep-button"
                  data-testid="canvas-view-scroll"
                  aria-pressed={viewMode === 'scroll'}
                  onClick={() => { setViewMode('scroll'); setMobileSheetOpen(false); }}
                >
                  长卷连读
                </button>
                <button
                  type="button"
                  className="ep-button"
                  data-testid="canvas-open-meta-gov"
                  onClick={() => { setMobileSheetOpen(false); setMetaGovOpen(true); }}
                >
                  约束 · {GOVERNANCE_TIERS.find(t => t.id === effectiveTier)?.name ?? '宽松'}
                </button>
                <button
                  type="button"
                  className="ep-button"
                  data-testid="toggle-agent-view"
                  aria-pressed={agentFirst}
                  onClick={() => { setAgentFirst(v => !v); setMobileSheetOpen(false); }}
                >
                  <Bot size={14} />
                  {agentFirst ? 'Agent 契约置顶' : '人 + Agent'}
                </button>
                <button
                  type="button"
                  className="ep-button"
                  onClick={() => { toggleTheme(); setMobileSheetOpen(false); }}
                >
                  {theme === 'dark' ? <Sun size={14} /> : <Moon size={14} />}
                  {theme === 'dark' ? '浅色主题' : '深色主题'}
                </button>
                {isLatestRevision && (
                  <button
                    type="button"
                    className="ep-button"
                    data-testid="open-custom-board-modal"
                    onClick={() => { setMobileSheetOpen(false); setCustomModalOpen(true); }}
                  >
                    <Plus size={14} />
                    自定义扩展画板
                  </button>
                )}
              </div>
            </div>
          </div>
        </div>
      )}

      <div
        ref={stageRef}
        className="fw2-studio-stage"
        data-mobile-single={isMobileCanvas && viewMode !== 'board' ? 'true' : undefined}
        data-grabbing={grabbing || undefined}
        onMouseDown={e => {
          const target = e.target as HTMLElement;
          if (target.closest('button, a, select, input, textarea, code, table')) return;
          const box = stageRef.current;
          if (!box) return;
          dragState.current = { startX: e.clientX, startY: e.clientY, left: box.scrollLeft, top: box.scrollTop };
          setGrabbing(true);
        }}
        onMouseMove={e => {
          if (!dragState.current || !stageRef.current) return;
          stageRef.current.scrollLeft = dragState.current.left - (e.clientX - dragState.current.startX);
          stageRef.current.scrollTop = dragState.current.top - (e.clientY - dragState.current.startY);
        }}
        onMouseUp={() => {
          dragState.current = null;
          setGrabbing(false);
        }}
        onMouseLeave={() => {
          dragState.current = null;
          setGrabbing(false);
        }}
      >
        {!metaGovOpen && !customModalOpen && feedback}
        <section className="fw2-canvas-thesis" aria-label="当前系统设计框架总览宣言">
          <div className="fw2-canvas-thesis-top">
            <span className="fw2-canvas-index-box">{profile.id}</span>
            <h1 data-testid="canvas-hero-title">{profile.canvasHeroTitle}</h1>
            {profile.aestheticKeywords.map(tag => (
              <span key={tag} className="fw2-chip">
                {tag}
              </span>
            ))}
            {!isLatestRevision && (
              <button
                type="button"
                className="ep-button"
                data-testid="switch-latest-for-custom-board"
                onClick={switchToLatestRevision}
              >
                <RefreshCw size={13} />
                切换到最新 v{latestRev?.version} 后编辑扩展板
              </button>
            )}
          </div>
          <p>{profile.canvasHeroThesis}</p>
        </section>

        <div
          data-testid="canvas-track"
          data-layout={viewMode}
          data-scale={viewMode === 'board' ? boardScale : viewMode}
          className={
            viewMode === 'board' ? 'fw2-board-track' : viewMode === 'single' ? 'fw2-single-track' : 'fw2-scroll-track'
          }
        >
          {visibleBoards.map(({ no, brief, render }) => (
            <section key={no} id={`artboard-${no}`} className="fw2-artboard-col" aria-label={`${no} ${brief.shortTitle}`}>
              <div className="fw2-artboard-float-head">
                <span className="fw2-artboard-float-title">
                  <span className="fw2-artboard-pill-no">{no}</span>
                  {brief.shortTitle}
                </span>
                {viewMode === 'board' ? (
                  <button type="button" className="ep-link" onClick={() => openSingleBoard(no)}>
                    单板精读
                  </button>
                ) : viewMode === 'single' ? (
                  <button
                    type="button"
                    className="ep-button"
                    onClick={() => setViewMode(isMobileCanvas ? 'scroll' : 'board')}
                  >
                    {isMobileCanvas ? `长卷看全部 ${totalBoards} 板` : `返回全部 ${totalBoards} 板`}
                  </button>
                ) : null}
              </div>
              <StickyArtboardBriefCard brief={brief} />
              {render()}
            </section>
          ))}
        </div>
      </div>

      <MetaGovernanceDialog
        open={metaGovOpen}
        activeTier={effectiveTier}
        onChangeActiveTier={changeEffectiveTier}
        onClose={() => setMetaGovOpen(false)}
        feedback={feedback}
      />

      <CustomBoardEditorDialog
        open={customModalOpen}
        frameworkId={profile.id}
        existingBoards={customBoards}
        disabledSections={profile.disabledSections}
        onSave={handleSaveCustomBoard}
        onClose={() => setCustomModalOpen(false)}
        feedback={feedback}
      />
    </main>
  );
}

/* ============================================================================
 * 框架总览主屏（?view=frameworks）：
 * 严格渲染当前项目真实登记的 frameworks（兼容单测 1 张 FW-fixture 卡片计数与 .dw-fwc-meta em 断言），
 * 当包含多套系统框架时完整呈现三大系统协同分工对照表与外层约束绑定速览！
 * ============================================================================ */
export function DesignFrameworkHub({
  workspace,
  frameworks,
  designs,
  command,
  onSelectFramework,
}: {
  workspace?: DesignWorkspace;
  frameworks: Framework[];
  designs: DesignEntry[];
  command?: DesignCommand;
  onSelectFramework: (id: string, tab?: (typeof frameworkTabs)[number]) => void;
}) {
  const navigate = useNavigate();
  const [params] = useSearchParams();
  const projectId = params.get('project') || workspace?.projectId || frameworks[0]?.projectId || 'prd-agent';
  const [metaGovOpen, setMetaGovOpen] = useState(false);
  const [tierFilter, setTierFilter] = useState<GovernanceTierId | 'all'>('all');
  const [showFullSynergy, setShowFullSynergy] = useState(false);
  const [showAllHubBindings, setShowAllHubBindings] = useState(false);
  const { activeTier, bindings, setActiveTier } = useGovernanceState(workspace, command);
  const filteredBindings = tierFilter === 'all' ? bindings : bindings.filter(b => b.tier === tierFilter);
  const hubOverrideCount = useMemo(
    () =>
      bindings.filter(
        b => b.tier !== activeTier || b.supplements.length > 0 || b.parallelFrameworks.length > 0 || Boolean(b.refactorScope),
      ).length,
    [bindings, activeTier],
  );
  const activeTierName = GOVERNANCE_TIERS.find(t => t.id === activeTier)?.name ?? '宽松';
  const collapseHubBindings =
    hubOverrideCount === 0 && bindings.length > 0 && tierFilter === 'all' && !showAllHubBindings;

  const openCanvas = (fwId: string) => {
    navigate(`/design?project=${encodeURIComponent(projectId)}&framework=${encodeURIComponent(fwId)}&mode=canvas`);
  };

  const orderedFrameworks = useMemo(() => {
    const order = [...PRIMARY_SYSTEM_FRAMEWORK_IDS, 'FW-FIELD-MOBILE'];
    return [...frameworks].sort((a, b) => {
      const ia = order.indexOf(a.id as never);
      const ib = order.indexOf(b.id as never);
      if (ia === -1 && ib === -1) return a.id.localeCompare(b.id);
      if (ia === -1) return 1;
      if (ib === -1) return -1;
      return ia - ib;
    });
  }, [frameworks]);

  const primaryCanvasTarget = orderedFrameworks[0]?.id ?? 'FW-CDS-UI';
  const hasCoreEcosystemTrio = PRIMARY_SYSTEM_FRAMEWORK_IDS.every(id =>
    orderedFrameworks.some(f => f.id === id),
  );
  const hubHeadingText = hasCoreEcosystemTrio
    ? '设计框架体系总览（MAP 产品平台 · CDS 交付平台 · LLMGW 模型网关）'
    : orderedFrameworks.length > 0
      ? `本项目设计标准与框架总览（${orderedFrameworks.map(f => f.versions.at(-1)?.title ?? f.id).join(' · ')}）`
      : '本项目设计标准与框架总览';

  return (
    <div className="fw2-root" data-fw-screen="hub">
      <div className="fw2-toolbar-row">
        <div className="fw2-toolbar-heading">
          <strong>{hubHeadingText}</strong>
          <span className="dw-muted">
            既是给人一眼认出系统气质的实时视觉画册，也是给智能体零偏差落稿的机器契约；支持外层三级约束与 05+ 特殊框架自定义画板。
          </span>
        </div>
        <div className="fw2-btn-row">
          <ConstraintTriggerButton activeTier={activeTier} testId="hub-open-meta-gov" onClick={() => setMetaGovOpen(true)} />
          <button
            type="button"
            className="ep-button ep-button--primary"
            data-testid="hub-open-canvas-primary"
            onClick={() => openCanvas(primaryCanvasTarget)}
          >
            <Maximize2 size={14} />
            打开全屏五画板工作台
          </button>
        </div>
      </div>

      <section className="fw2-sec" aria-label="本项目设计框架卡片">
        <div className="fw2-fw-gallery">
          {orderedFrameworks.map(fw => {
            const latest = fw.versions.at(-1)!;
            const prof = resolveFrameworkProfile(fw, latest);
            const used = frameworkUses(fw.id, designs);
            const adopted = adoptedFrameworkVersion(fw);
            const outdated =
              adopted === undefined
                ? 0
                : used.filter(({ binding }) => binding.frameworkVersion !== undefined && binding.frameworkVersion < adopted).length;
            const boardTotal = 5 + (prof.customBoards?.length ?? 0);

            return (
              <SurfaceCard surfaceId={`framework:${fw.id}:catalog`}
                key={fw.id}
                className="fw2-fw-card dw-framework-card"
                data-framework={fw.id}
                data-testid={`fw-card-${fw.id}`}
                style={frameworkBrandStyle(prof)}
              >
                <div className="fw2-btn-row" style={{ justifyContent: 'space-between' }}>
                  <FrameworkBadge id={fw.id} version={latest.version} compact />
                  <FrameworkStatus revision={latest} />
                </div>

                <button
                  type="button"
                  className="fw2-fw-card-hit"
                  onClick={() => openCanvas(fw.id)}
                  aria-label={`打开 ${latest.title} 全屏五画板工作台`}
                >
                  <LiveSystemShellSnapshot profile={prof} compact />
                  <div>
                    <h3>{latest.title}</h3>
                    <p style={{ marginTop: '0.25rem' }}>{prof.humanRecognitionOneLiner}</p>
                  </div>
                </button>

                <div className="fw2-hub-meta-line">
                  <span>{boardTotal} 张规范画板</span>
                  <span>·</span>
                  <span>{prof.componentSpecimens.length} 类组件</span>
                  <span>·</span>
                  <code>{prof.agentManifest.shellMarker}</code>
                </div>

                <div className="fw2-fw-foot">
                  <span className="dw-fwc-meta">
                    <em>
                      {used.length} 份稿件{outdated ? ` · ${outdated} 份可升级` : ''}
                    </em>
                  </span>
                  <div className="fw2-btn-row">
                    {latest.adoption === null && (
                      <button
                        type="button"
                        className="ep-button fw2-soft-accent-btn"
                        onClick={() => onSelectFramework(fw.id, 'adoption')}
                      >
                        查看 v{latest.version} 变更
                      </button>
                    )}
                    <button type="button" className="ep-button" onClick={() => onSelectFramework(fw.id, 'overview')}>
                      查看详情
                    </button>
                    <button type="button" className="ep-button" onClick={() => openCanvas(fw.id)}>
                      <Maximize2 size={13} />
                      全屏 {boardTotal} 画板
                    </button>
                  </div>
                </div>
              </SurfaceCard>
            );
          })}
        </div>
      </section>

      {hasCoreEcosystemTrio && (
      <section className="fw2-sec" aria-label="三大系统设计基因与协同分工对照">
        <div className="fw2-sec-head">
          <div className="fw2-sec-heading-stack">
            <h2 className="fw2-sec-title">三大系统如何相得益彰：MAP × CDS × LLMGW 设计基因与边界对照</h2>
            <p className="fw2-sec-sub">
              三套系统按业务心智差异化分工，同守双主题无障碍、脱敏审计与零 Emoji 底线。
            </p>
          </div>
          <button
            type="button"
            className="ep-button"
            data-testid="hub-toggle-synergy-matrix"
            aria-expanded={showFullSynergy}
            onClick={() => setShowFullSynergy(v => !v)}
          >
            {showFullSynergy ? '收起 9 维对照矩阵' : `展开完整 9 维工程对照矩阵 (${ECOSYSTEM_SYNERGY_ROWS.length})`}
            <ChevronDown size={13} style={showFullSynergy ? { transform: 'rotate(180deg)' } : undefined} />
          </button>
        </div>

        <div className="fw2-sys-trio" data-testid="hub-system-identity-trio">
          {[
            {
              id: 'FW-MAP-ADMIN',
              tone: 'map',
              name: 'MAP 产品平台',
              tagline: '温润一叠纸 · 内容占最大一块',
              shell: '退后一层无竖线左栏 + 单行无框 PageHeader + 移动端五槽「+」直达',
              tokens: '靛蓝主动作 / 浅色暖赤陶焦点 · 6 档同心圆角 · 一面最多一圈边',
            },
            {
              id: 'FW-CDS-UI',
              tone: 'cds',
              name: 'CDS 交付平台',
              tagline: '85% 精密工程台 · 2 秒定行动焦点',
              shell: '全宽 TopBar + 4.5rem 极简左轨 + 同面无横竖线与紧凑边缘留白',
              tokens: '行动炽橙 + Inter / JetBrains Mono · 浅底无框工具栏与唯一主按钮',
            },
            {
              id: 'FW-LLMGW',
              tone: 'llmgw',
              name: 'LLMGW 模型网关',
              tagline: '高对比遥测中枢 · 毫秒链路深潜',
              shell: '全宽租户与 RequestID 检索顶栏 + 六组语义侧栏 + 右侧深投影抽屉',
              tokens: '星云紫强调色 + Plus Jakarta Sans 七档字阶 · 贴边日志表零阴影',
            },
          ].map(sys => (
            <article key={sys.id} className="fw2-sys-card" data-sys={sys.tone}>
              <div className="fw2-sys-card-head">
                <strong>{sys.name}</strong>
                <code>{sys.id}</code>
              </div>
              <p className="fw2-sys-tagline">{sys.tagline}</p>
              <dl className="fw2-sys-dl">
                <div>
                  <dt>外壳</dt>
                  <dd>{sys.shell}</dd>
                </div>
                <div>
                  <dt>基因</dt>
                  <dd>{sys.tokens}</dd>
                </div>
              </dl>
            </article>
          ))}
        </div>

        {showFullSynergy && (
          <div className="fw2-table-wrap fw2-table-wrap--borderless">
            <table className="fw2-table fw2-table--responsive">
              <thead>
                <tr>
                  <th scope="col">对比维度</th>
                  <th scope="col">MAP 产品平台（FW-MAP-ADMIN）</th>
                  <th scope="col">CDS 交付平台（FW-CDS-UI）</th>
                  <th scope="col">LLMGW 模型网关（FW-LLMGW）</th>
                  <th scope="col">全仓共用工程不变量</th>
                </tr>
              </thead>
              <tbody>
                {ECOSYSTEM_SYNERGY_ROWS.map(row => (
                  <tr key={row.dimension}>
                    <td data-label="对比维度">
                      <strong>{row.dimension}</strong>
                    </td>
                    <td data-label="MAP 产品平台">{row.mapSpec}</td>
                    <td data-label="CDS 交付平台">{row.cdsSpec}</td>
                    <td data-label="LLMGW 模型网关">{row.llmgwSpec}</td>
                    <td data-label="全仓共用不变量" className="dw-muted">{row.sharedInvariant}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </section>
      )}

      <section className="fw2-sec" aria-label="模块与稿件框架采用速览">
        {collapseHubBindings ? (
          <div className="fw2-fold-bar fw2-fold-bar--surface" data-testid="hub-bindings-collapsed-bar">
            <div className="fw2-btn-row" style={{ gap: '0.5rem 0.75rem' }}>
              <h2 className="fw2-sec-title">跨系统模块与稿件外层约束台账 ({bindings.length})</h2>
              <GovernanceTierBadge tier={activeTier} />
              <span className="dw-muted">
                全部 {bindings.length} 项均跟随全局默认【{activeTierName}】约束 · 0 项特殊覆写
              </span>
            </div>
            <button
              type="button"
              className="ep-button"
              data-testid="hub-expand-bindings"
              onClick={() => setShowAllHubBindings(true)}
            >
              展开 {bindings.length} 项明细
              <ChevronDown size={13} />
            </button>
          </div>
        ) : (
          <>
            <div className="fw2-sec-head">
              <h2 className="fw2-sec-title">跨系统模块与稿件外层约束台账 ({filteredBindings.length})</h2>
              <div className="fw2-btn-row">
                <div className="fw2-seg" role="group" aria-label="按约束等级过滤绑定">
                  <button type="button" aria-pressed={tierFilter === 'all'} onClick={() => setTierFilter('all')}>
                    全部 ({bindings.length})
                  </button>
                  <button type="button" aria-pressed={tierFilter === 'strict'} onClick={() => setTierFilter('strict')}>
                    严格 ({bindings.filter(b => b.tier === 'strict').length})
                  </button>
                  <button type="button" aria-pressed={tierFilter === 'standard'} onClick={() => setTierFilter('standard')}>
                    标准 ({bindings.filter(b => b.tier === 'standard').length})
                  </button>
                  <button
                    type="button"
                    data-testid="hub-filter-loose"
                    aria-pressed={tierFilter === 'loose'}
                    onClick={() => setTierFilter('loose')}
                  >
                    宽松 ({bindings.filter(b => b.tier === 'loose').length})
                  </button>
                </div>
                {hubOverrideCount === 0 && bindings.length > 0 && (
                  <button
                    type="button"
                    className="ep-button"
                    onClick={() => {
                      setTierFilter('all');
                      setShowAllHubBindings(false);
                    }}
                  >
                    收起明细
                  </button>
                )}
              </div>
            </div>
            <div className="fw2-table-wrap fw2-table-wrap--borderless">
              <table className="fw2-table fw2-table--responsive">
                <thead>
                  <tr>
                    <th scope="col">所属系统与模块</th>
                    <th scope="col">绑定框架（含并行）</th>
                    <th scope="col">当前约束</th>
                    <th scope="col">门禁状态 · 增补 / 重构说明</th>
                    <th scope="col">操作</th>
                  </tr>
                </thead>
                <tbody>
                  {filteredBindings.map(row => (
                    <tr key={row.id}>
                      <td data-label="所属系统与模块">
                        <strong>{row.moduleName}</strong>
                        <div className="dw-muted">
                          {row.title} · {row.versionLabel}
                        </div>
                      </td>
                      <td data-label="绑定框架">
                        <div className="fw2-btn-row">
                          <code>
                            {row.primaryFramework} v{row.primaryVersion}
                          </code>
                          {row.parallelFrameworks.map(pf => (
                            <code key={pf}>+ {pf}</code>
                          ))}
                        </div>
                      </td>
                      <td data-label="当前约束">
                        <GovernanceTierBadge tier={row.tier} />
                      </td>
                      <td data-label="门禁状态">
                        <div>{row.gateSummary}</div>
                        {row.refactorScope && <small className="dw-muted">重构说明：{row.refactorScope}</small>}
                      </td>
                      <td data-label="操作">
                        {frameworks.some(f => f.id === row.primaryFramework) ? (
                          <button type="button" className="ep-button" onClick={() => onSelectFramework(row.primaryFramework, 'adoption')}>
                            管理绑定
                          </button>
                        ) : (
                          <span className="dw-muted">{row.primaryFramework}</span>
                        )}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </>
        )}
      </section>

      <MetaGovernanceDialog
        open={metaGovOpen}
        activeTier={activeTier}
        onChangeActiveTier={setActiveTier}
        onClose={() => setMetaGovOpen(false)}
      />
    </div>
  );
}

/* ============================================================================
 * 采用与绑定页（?tab=adoption）：
 * 同时完整呈现真实项目的「采用框架 vX / 采用情况（已绑定稿件 + 未绑定稿件）」与「外层三级约束配置台账」！
 * ============================================================================ */
function GovernanceAndAdoptionView({
  framework,
  current,
  designs,
  busy,
  onAdopt,
  allFrameworks,
  bindings,
  activeTier,
  onSaveBinding,
  onOpenProposalModal,
}: {
  framework: Framework;
  current: FrameworkRevision;
  designs: DesignEntry[];
  busy?: boolean;
  onAdopt?: (version: number) => Promise<boolean>;
  allFrameworks: Framework[];
  bindings: ModuleGovernanceBinding[];
  activeTier: GovernanceTierId;
  onSaveBinding: (updated: ModuleGovernanceBinding) => Promise<boolean> | boolean;
  onOpenProposalModal: (fromDesign?: string) => void;
}) {
  const [adoptFilter, setAdoptFilter] = useState<'all' | 'failed' | 'review' | 'attention' | 'severe'>('all');
  const [govScope, setGovScope] = useState<'framework' | 'overrides' | 'all'>(() =>
    bindings.some(b => b.primaryFramework === framework.id && b.targetType === '模块') ? 'framework' : 'all',
  );
  const [tierFilter, setTierFilter] = useState<GovernanceTierId | 'all'>('all');
  const [editing, setEditing] = useState<ModuleGovernanceBinding | null>(null);
  const [draftTier, setDraftTier] = useState<GovernanceTierId>('standard');
  const [draftParallel, setDraftParallel] = useState<string[]>([]);
  const [draftSupplement, setDraftSupplement] = useState('');
  const [draftRefactor, setDraftRefactor] = useState('');
  const [savedNotice, setSavedNotice] = useState('');

  const adopted = adoptedFrameworkVersion(framework);
  const latestVer = framework.versions.at(-1)!;
  const isCurrentActiveAdopted = current.version === adopted && !(current.adoption === null && current.version === latestVer.version);

  const exampleDesignIds = useMemo(() => {
    const ids = new Set<string>();
    for (const rev of framework.versions) {
      if (rev.charter?.example?.designId) ids.add(rev.charter.example.designId);
    }
    return ids;
  }, [framework.versions]);

  const bound = useMemo(() => {
    const list = frameworkUses(framework.id, designs);
    const statusRank = (entry: DesignEntry) => {
      const s = designStatus(entry);
      if (s === 'failed') return 0;
      if (s === 'review') return 1;
      if (s === 'draft') return 2;
      return 3;
    };
    return [...list].sort((a, b) => {
      const ra = statusRank(a.entry);
      const rb = statusRank(b.entry);
      if (ra !== rb) return ra - rb;
      const gapA = adopted !== undefined && a.binding.frameworkVersion !== undefined ? adopted - a.binding.frameworkVersion : -1;
      const gapB = adopted !== undefined && b.binding.frameworkVersion !== undefined ? adopted - b.binding.frameworkVersion : -1;
      if (gapA !== gapB) return gapB - gapA;
      return a.binding.title.localeCompare(b.binding.title, 'zh-CN');
    });
  }, [framework.id, designs, adopted]);

  const adoptStats = useMemo(() => {
    let matched = 0;
    let outdated = 0;
    let ahead = 0;
    let unknown = 0;
    let failed = 0;
    let review = 0;
    let severe = 0;
    let oldestVer: number | undefined;
    let exampleCount = 0;
    for (const { entry, binding } of bound) {
      if (exampleDesignIds.has(entry.id) && !entry.reviewRequested && !entry.pullRequest && entry.frozen === undefined) {
        exampleCount += 1;
      }
      const st = designStatus(entry);
      if (st === 'failed') failed += 1;
      else if (st === 'review') review += 1;
      const v = binding.frameworkVersion;
      if (v === undefined) {
        unknown += 1;
      } else if (adopted !== undefined && v < adopted) {
        outdated += 1;
        if (adopted - v >= 5) severe += 1;
        if (oldestVer === undefined || v < oldestVer) oldestVer = v;
      } else if (adopted !== undefined && v === adopted) {
        matched += 1;
      } else if (adopted !== undefined && v > adopted) {
        ahead += 1;
      }
    }
    return {
      total: bound.length,
      matched,
      ahead,
      unknown,
      businessCount: bound.length - exampleCount,
      exampleCount,
      outdated,
      failed,
      review,
      attention: failed + review,
      severe,
      oldestVer,
    };
  }, [bound, adopted, exampleDesignIds]);

  const visibleBound = useMemo(() => {
    if (adoptFilter === 'failed') {
      return bound.filter(({ entry }) => designStatus(entry) === 'failed');
    }
    if (adoptFilter === 'review') {
      return bound.filter(({ entry }) => designStatus(entry) === 'review');
    }
    if (adoptFilter === 'attention') {
      return bound.filter(({ entry }) => {
        const st = designStatus(entry);
        return st === 'failed' || st === 'review';
      });
    }
    if (adoptFilter === 'severe') {
      return bound.filter(({ binding }) =>
        adopted !== undefined && binding.frameworkVersion !== undefined && adopted - binding.frameworkVersion >= 5,
      );
    }
    return bound;
  }, [bound, adoptFilter, adopted]);

  const unbound = designs.filter(
    entry => !latestDesign(entry).framework && !entry.versions.find(row => row.version === entry.frozen)?.framework,
  );
  const designLink = (entry: DesignEntry) =>
    `/design?project=${encodeURIComponent(entry.projectId)}&design=${encodeURIComponent(entry.id)}`;

  const openEditor = (row: ModuleGovernanceBinding) => {
    setEditing(row);
    setDraftTier(row.tier);
    setDraftParallel(row.parallelFrameworks);
    setDraftSupplement(row.supplements.join('；'));
    setDraftRefactor(row.refactorScope ?? '');
  };

  const toggleParallel = (fwId: string) => {
    setDraftParallel(prev => (prev.includes(fwId) ? prev.filter(x => x !== fwId) : [...prev, fwId]));
  };

  const commitEdit = async () => {
    if (!editing) return;
    const nextSupplements =
      draftTier === 'strict'
        ? []
        : draftSupplement
            .split(/[；;\n]+/)
            .map(s => s.trim())
            .filter(Boolean);
    const nextParallel = draftTier === 'loose' ? draftParallel : [];
    const gateSummary =
      draftTier === 'strict'
        ? '严格门禁已启用 · 锁定单一框架零越界，未覆盖诉求统一走补充框架提议'
        : draftTier === 'standard'
          ? `标准门禁已启用 · 外壳与根令牌不可覆盖，已登记 ${nextSupplements.length} 项模块专属增补`
          : `宽松规劝模式 · 并行 ${1 + nextParallel.length} 套系统框架，框架作为审美引导不阻断局部重构`;

    const next: ModuleGovernanceBinding = {
      ...editing,
      tier: draftTier,
      parallelFrameworks: nextParallel,
      supplements: nextSupplements,
      refactorScope: draftTier === 'loose' ? draftRefactor.trim() || undefined : undefined,
      gateSummary,
      updatedAt: '刚刚',
    };
    const ok = await onSaveBinding(next);
    if (ok === false) return;
    setEditing(null);
    setSavedNotice(`已将「${next.moduleName}」更新为「${GOVERNANCE_TIERS.find(t => t.id === next.tier)?.name}」约束类别`);
  };

  const isOverriddenBinding = (row: ModuleGovernanceBinding) =>
    row.tier !== activeTier || row.supplements.length > 0 || row.parallelFrameworks.length > 0 || Boolean(row.refactorScope);

  const frameworkModuleBindings = useMemo(
    () => bindings.filter(b => b.primaryFramework === framework.id && b.targetType === '模块'),
    [bindings, framework.id],
  );
  const overrideBindings = useMemo(() => bindings.filter(isOverriddenBinding), [bindings, activeTier]);
  const frameworkOverrideCount = useMemo(
    () => frameworkModuleBindings.filter(isOverriddenBinding).length,
    [frameworkModuleBindings, activeTier],
  );

  const effectiveGovScope =
    govScope === 'framework' && frameworkModuleBindings.length === 0 ? 'all' : govScope;
  const scopedBindings =
    effectiveGovScope === 'framework'
      ? frameworkModuleBindings
      : effectiveGovScope === 'overrides'
        ? overrideBindings
        : bindings;
  const visibleRows = scopedBindings.filter(b => tierFilter === 'all' || b.tier === tierFilter);
  const otherFrameworks = allFrameworks.map(f => f.id).filter(id => id !== (editing?.primaryFramework ?? framework.id));
  const activeTierName = GOVERNANCE_TIERS.find(t => t.id === activeTier)?.name ?? '宽松';
  const versionCopyUrl = adoptionPath(framework, current.version);

  return (
    <div className="fw2-root" data-fw-screen="adoption">
      <FrameworkAdoption
        framework={framework}
        current={current}
        count={bound.length}
        busy={busy}
        onAdopt={onAdopt}
        suppressAdoptedCard
      />

      {isCurrentActiveAdopted && (
        <section className="fw2-adopt-summary" aria-label="采用情况结论摘要">
          <div className="fw2-adopt-summary-lead">
            <strong className="fw2-adopt-headline">
              {bound.length === 0
                ? `已采用 v${adopted} · 当前暂无已绑定稿件`
                : adoptStats.outdated > 0
                  ? `${adoptStats.outdated} / ${adoptStats.total} 份稿件落后于 v${adopted}`
                  : adoptStats.matched === adoptStats.total
                    ? `全部 ${adoptStats.total} 份稿件已对齐 v${adopted}`
                    : [
                        `已对齐 v${adopted}：${adoptStats.matched} / ${adoptStats.total} 份`,
                        adoptStats.ahead > 0 ? `${adoptStats.ahead} 份试用新版` : '',
                        adoptStats.unknown > 0 ? `${adoptStats.unknown} 份版本未登记` : '',
                      ]
                        .filter(Boolean)
                        .join(' · ')}
            </strong>
            <div className="fw2-adopt-pills">
              {adoptStats.failed > 0 && (
                <button
                  type="button"
                  className="fw2-risk-chip"
                  data-tone="danger"
                  aria-pressed={adoptFilter === 'failed'}
                  onClick={() => setAdoptFilter(prev => (prev === 'failed' ? 'all' : 'failed'))}
                >
                  {adoptStats.failed} 份未通过
                </button>
              )}
              {adoptStats.review > 0 && (
                <button
                  type="button"
                  className="fw2-risk-chip"
                  data-tone="warn"
                  aria-pressed={adoptFilter === 'review'}
                  onClick={() => setAdoptFilter(prev => (prev === 'review' ? 'all' : 'review'))}
                >
                  {adoptStats.review} 份待评审
                </button>
              )}
              {adoptStats.severe > 0 && (
                <button
                  type="button"
                  className="fw2-risk-chip"
                  data-tone="muted"
                  aria-pressed={adoptFilter === 'severe'}
                  onClick={() => setAdoptFilter(prev => (prev === 'severe' ? 'all' : 'severe'))}
                >
                  {adoptStats.severe} 份大跨度落后 (&gt;= 5 版{adoptStats.oldestVer !== undefined ? ` · 最旧 v${adoptStats.oldestVer}` : ''})
                </button>
              )}
              <span className="fw2-adopt-sub-note">
                新稿默认选用 v{adopted}
                {adoptStats.exampleCount > 0
                  ? ` · 含 ${adoptStats.businessCount} 份业务稿件 + ${adoptStats.exampleCount} 份示例稿`
                  : ' · 已有稿件保留原版本'}
              </span>
            </div>
          </div>
          <div className="fw2-adopt-summary-right">
            {bound.length > 0 && (
              <div className="fw2-seg" role="group" aria-label="按风险筛选稿件">
                <button type="button" aria-pressed={adoptFilter === 'all'} onClick={() => setAdoptFilter('all')}>
                  全部 {adoptStats.total}
                </button>
                {adoptStats.attention > 0 && (
                  <button type="button" aria-pressed={adoptFilter === 'attention'} onClick={() => setAdoptFilter('attention')}>
                    待关注 {adoptStats.attention}
                  </button>
                )}
                {adoptStats.severe > 0 && (
                  <button type="button" aria-pressed={adoptFilter === 'severe'} onClick={() => setAdoptFilter('severe')}>
                    落后 &gt;= 5 版 {adoptStats.severe}
                  </button>
                )}
              </div>
            )}
            <FrameworkCopyLink key={versionCopyUrl} path={versionCopyUrl} />
          </div>
        </section>
      )}

      <div className="dw-fw-charter">
        <section className="fw2-adopt-section">
          <div className="fw2-adopt-section-head">
            <h3>
              采用情况 <small>{visibleBound.length}{adoptFilter !== 'all' ? ` / ${bound.length}` : ''}</small>
            </h3>
            {bound.length > 0 && (
              <span className="dw-muted">按风险优先级排序（未通过 → 待评审 → 落后幅度）</span>
            )}
          </div>
          {visibleBound.length ? (
            <div className="dw-notes-table fw-adopt-bindings fw2-adopt-table-borderless" role="region" aria-label="采用情况" tabIndex={0}>
              <table>
                <thead>
                  <tr>
                    <th scope="col">稿件与编号</th>
                    <th scope="col">当前阶段</th>
                    <th scope="col">框架版本落差</th>
                    <th scope="col">实施基线</th>
                    <th scope="col" className="fw2-col-right">操作</th>
                  </tr>
                </thead>
                <tbody>
                  {visibleBound.map(({ entry, binding }) => {
                    const v = binding.frameworkVersion;
                    const stage = designStatus(entry);
                    const gap = adopted !== undefined && v !== undefined ? adopted - v : 0;
                    const isCharterExample =
                      exampleDesignIds.has(entry.id) && !entry.reviewRequested && !entry.pullRequest && entry.frozen === undefined;
                    const targetHref = designLink(entry) + '&version=' + binding.version;
                    return (
                      <tr key={entry.id} data-risk={stage === 'failed' ? 'failed' : stage === 'review' ? 'review' : undefined}>
                        <td>
                          <div className="fw2-adopt-title-cell">
                            <Link className="fw2-adopt-title-link" to={targetHref}>
                              {binding.title}
                            </Link>
                            <code className="fw2-code-pill">{entry.id}</code>
                            {isCharterExample && <span className="fw2-example-tag">框架示例稿</span>}
                          </div>
                        </td>
                        <td>
                          <span className="fw2-stage-pill" data-stage={stage}>
                            {statusNames[stage]}
                          </span>
                        </td>
                        <td>
                          {v === undefined ? (
                            <span className="dw-muted">版本未登记</span>
                          ) : adopted !== undefined && v < adopted ? (
                            <span
                              className="fw2-drift-pill"
                              data-drift={gap >= 5 ? 'high' : 'mild'}
                              title={`当前绑定 v${v}，项目采用 v${adopted}，可升级`}
                            >
                              v{v} → v{adopted} · {gap >= 5 ? `落后 ${gap} 版` : `差 ${gap} 版`} · 可升级
                            </span>
                          ) : (
                            <span className="dw-fw-status" data-state={v === adopted ? 'adopted' : 'unknown'}>
                              v{v}
                              {v === adopted ? ' · 项目采用' : ''}
                            </span>
                          )}
                        </td>
                        <td>
                          <span className="fw-adopt-baseline">实施基线 </span>
                          <span className="fw2-mono">{entry.frozen ? `V${entry.frozen}` : '未定稿'}</span>
                        </td>
                        <td className="fw2-col-right">
                          <Link className="fw2-row-action" to={targetHref}>
                            查看稿件 <ArrowUpRight size={13} aria-hidden="true" />
                          </Link>
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
          ) : bound.length > 0 ? (
            <div className="fw2-empty-bar">
              <span>当前筛选条件下无匹配稿件。</span>
              <button type="button" className="ep-button" onClick={() => setAdoptFilter('all')}>
                查看全部 {bound.length} 份
              </button>
            </div>
          ) : (
            <p className="dw-muted">
              当前项目还没有设计稿直接绑定 <code>{framework.id}</code>。发布稿件时可在清单填写 <code>framework</code> 与{' '}
              <code>frameworkVersion</code>。
            </p>
          )}
        </section>

        {!!unbound.length && (
          <section className="fw2-adopt-section fw2-unbound-section">
            <div className="fw2-adopt-section-head">
              <h3>
                同项目里未绑定框架的稿件 <small>{unbound.length}</small>
              </h3>
            </div>
            <ul className="fw2-unbound-list">
              {unbound.map(entry => (
                <li key={entry.id}>
                  <Link className="fw2-adopt-title-link" to={designLink(entry)}>
                    {latestDesign(entry).title}
                  </Link>
                  <code className="fw2-code-pill">{entry.id}</code>
                  <span className="dw-muted">下一版发布时可以绑定</span>
                </li>
              ))}
            </ul>
          </section>
        )}
      </div>

      {savedNotice && (
        <div className="fw2-notice" data-tone="info" role="status" data-testid="governance-saved-notice">
          <Check aria-hidden="true" />
          <span>{savedNotice}</span>
        </div>
      )}

      <section className="fw2-sec" aria-label="模块约束配置">
        <div className="fw2-toolbar-row fw2-toolbar-row--borderless">
          <div className="fw2-toolbar-heading">
            <div className="fw2-btn-row">
              <strong>
                {effectiveGovScope === 'framework'
                  ? `模块约束配置 (${visibleRows.length})`
                  : `模块与稿件外层约束配置台账 (${visibleRows.length})`}
              </strong>
              {frameworkModuleBindings.length > 0 && (
                <span className="fw2-chip">
                  本框架 {frameworkModuleBindings.length} 模块 · {frameworkOverrideCount} 项特殊覆写
                </span>
              )}
            </div>
            <span className="dw-muted">
              {frameworkModuleBindings.length > 0 && frameworkOverrideCount === 0
                ? `当前全部模块跟随工作区全局【${activeTierName}】约束，仅在需要单独收紧某个模块时调整。`
                : `工作区默认约束为【${activeTierName}】；可按范围或约束等级快速定位需要单独配置的模块与稿件。`}
            </span>
          </div>
          <div className="fw2-btn-row">
            {frameworkModuleBindings.length > 0 && (
              <div className="fw2-seg" role="group" aria-label="按归属范围筛选">
                <button
                  type="button"
                  aria-pressed={effectiveGovScope === 'framework'}
                  onClick={() => {
                    setGovScope('framework');
                    setTierFilter('all');
                  }}
                >
                  本框架模块 {frameworkModuleBindings.length}
                </button>
                <button
                  type="button"
                  aria-pressed={effectiveGovScope === 'overrides'}
                  onClick={() => {
                    setGovScope('overrides');
                    setTierFilter('all');
                  }}
                >
                  仅有覆写 {overrideBindings.length}
                </button>
                <button
                  type="button"
                  aria-pressed={effectiveGovScope === 'all'}
                  onClick={() => {
                    setGovScope('all');
                    setTierFilter('all');
                  }}
                >
                  全项目 {bindings.length}
                </button>
              </div>
            )}
            <button type="button" className="ep-button" onClick={() => onOpenProposalModal()}>
              补充框架提议
            </button>
          </div>
        </div>

        {effectiveGovScope === 'all' && (
          <div className="fw2-btn-row">
            <div className="fw2-seg" role="group" aria-label="按约束等级筛选">
              <button type="button" aria-pressed={tierFilter === 'all'} onClick={() => setTierFilter('all')}>
                全部 ({scopedBindings.length})
              </button>
              <button type="button" aria-pressed={tierFilter === 'strict'} onClick={() => setTierFilter('strict')}>
                严格 ({scopedBindings.filter(b => b.tier === 'strict').length})
              </button>
              <button type="button" aria-pressed={tierFilter === 'standard'} onClick={() => setTierFilter('standard')}>
                标准 ({scopedBindings.filter(b => b.tier === 'standard').length})
              </button>
              <button type="button" aria-pressed={tierFilter === 'loose'} onClick={() => setTierFilter('loose')}>
                宽松 ({scopedBindings.filter(b => b.tier === 'loose').length})
              </button>
            </div>
          </div>
        )}

        {visibleRows.length > 0 ? (
          <div className="fw2-table-wrap fw2-table-wrap--borderless">
            <table className="fw2-table fw2-table--responsive">
              <thead>
                <tr>
                  <th scope="col">对象与版本</th>
                  <th scope="col">主框架与并行框架</th>
                  <th scope="col">当前约束</th>
                  <th scope="col">门禁状态 · 增补清单 / 重构范围</th>
                  <th scope="col">负责人</th>
                  <th scope="col" className="fw2-col-right">操作</th>
                </tr>
              </thead>
              <tbody>
                {visibleRows.map(row => (
                  <tr key={row.id} data-testid={`binding-row-${row.id}`}>
                    <td data-label="对象与版本">
                      <strong>{row.moduleName}</strong>
                      <div className="dw-muted">
                        {row.title}
                        {row.designId && (
                          <>
                            {' · '}
                            <code>{row.designId}</code>
                          </>
                        )}{' '}
                        ({row.versionLabel})
                      </div>
                    </td>
                    <td data-label="主框架与并行框架">
                      <div className="fw2-btn-row">
                        <code>
                          {row.primaryFramework} v{row.primaryVersion}
                        </code>
                        {row.parallelFrameworks.map(pf => (
                          <span key={pf} className="fw2-chip">
                            并行 + {pf}
                          </span>
                        ))}
                      </div>
                    </td>
                    <td data-label="当前约束">
                      <GovernanceTierBadge tier={row.tier} />
                    </td>
                    <td data-label="门禁状态">
                      <div>{row.gateSummary}</div>
                      {row.supplements.length > 0 && <small className="dw-muted">登记项：{row.supplements.join('；')}</small>}
                      {row.refactorScope && (
                        <div>
                          <small className="dw-muted">重构与细节调整：{row.refactorScope}</small>
                        </div>
                      )}
                    </td>
                    <td data-label="负责人" className="fw2-mono">
                      <span>{row.owner}</span>
                      <div className="dw-muted fw2-nowrap">{row.updatedAt}</div>
                    </td>
                    <td data-label="操作" className="fw2-col-right">
                      <div className="fw2-btn-row fw2-btn-row--end">
                        <button
                          type="button"
                          className="ep-button"
                          data-testid={`configure-tier-${row.id}`}
                          onClick={() => openEditor(row)}
                        >
                          配置约束
                        </button>
                        {row.tier === 'strict' && (
                          <button
                            type="button"
                            className="ep-link"
                            onClick={() => onOpenProposalModal(`${row.designId ?? row.moduleName}（严格模式）`)}
                          >
                            提议扩充
                          </button>
                        )}
                      </div>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        ) : (
          <div className="fw2-empty-bar">
            <span>
              {effectiveGovScope === 'overrides'
                ? `当前无单独覆写项，所有对象均遵循工作区默认【${activeTierName}】约束。`
                : '当前筛选条件下暂无匹配约束记录。'}
            </span>
            {effectiveGovScope !== 'all' && (
              <button type="button" className="ep-button" onClick={() => setGovScope('all')}>
                查看全项目 ({bindings.length})
              </button>
            )}
          </div>
        )}
      </section>

      {editing && (
        <Dialog open onOpenChange={open => !open && setEditing(null)}>
          <DialogContent className="dw-modal dw-surface fw2-modal-box" aria-label="配置框架外层约束">
            <DialogTitle>配置外层约束等级 · {editing.moduleName}</DialogTitle>
            <DialogDescription>
              主绑定框架：{editing.primaryFramework} v{editing.primaryVersion} · 对象：{editing.title}
            </DialogDescription>

            <div className="fw2-opt-list" role="radiogroup" aria-label="选择三级约束类别">
              {GOVERNANCE_TIERS.map(tier => (
                <button
                  key={tier.id}
                  type="button"
                  role="radio"
                  data-testid={`modal-tier-${tier.id}`}
                  className="fw2-opt-card"
                  aria-checked={draftTier === tier.id}
                  onClick={() => setDraftTier(tier.id)}
                >
                  <span className="fw2-opt-dot" />
                  <span className="fw2-opt-body">
                    <strong>
                      {tier.order}、{tier.name}（{tier.tagline}）
                    </strong>
                    <small>
                      {tier.uncoveredPolicy}；{tier.overridePolicy}
                    </small>
                  </span>
                </button>
              ))}
            </div>

            {draftTier === 'strict' && (
              <div className="fw2-notice" data-tone="info">
                <ShieldCheck aria-hidden="true" />
                <div>
                  <strong>严格模式零越界保护已开启：</strong>
                  自动锁定单一系统框架并禁止覆盖。遇到框架未包含的场景时，请直接发起「补充框架提议」。
                  <div style={{ marginTop: '0.375rem' }}>
                    <button
                      type="button"
                      className="ep-button"
                      onClick={() => {
                        const target = `${editing.designId ?? editing.moduleName}（严格模式）`;
                        setEditing(null);
                        onOpenProposalModal(target);
                      }}
                    >
                      转去发起补充框架提议
                    </button>
                  </div>
                </div>
              </div>
            )}

            {draftTier === 'standard' && (
              <label>
                模块专属增补声明（框架未覆盖部分允许增补，既有框架不可覆盖，以分号分隔）
                <textarea
                  value={draftSupplement}
                  onChange={e => setDraftSupplement(e.target.value)}
                  placeholder="例如：新增时间线甘特里程碑条；新增提案差异并排折叠卡"
                />
              </label>
            )}

            {draftTier === 'loose' && (
              <>
                <div>
                  <span style={{ fontSize: '0.8125rem', fontWeight: 600 }}>并行绑定多套系统框架（宽松模式专属）</span>
                  <div className="fw2-check-list" style={{ marginTop: '0.3125rem' }}>
                    {otherFrameworks.map(fwId => (
                      <label key={fwId} className="fw2-check-row">
                        <input
                          type="checkbox"
                          data-testid={`parallel-fw-${fwId}`}
                          checked={draftParallel.includes(fwId)}
                          onChange={() => toggleParallel(fwId)}
                        />
                        <span>
                          并行引入 <code>{fwId}</code>（{BUILTIN_FRAMEWORK_PROFILES[fwId]?.systemName ?? '扩展框架'}）
                        </span>
                      </label>
                    ))}
                  </div>
                </div>
                <label>
                  框架细节调整或局部重构范围说明（框架作为审美引导与规劝，不阻断交付）
                  <textarea
                    data-testid="loose-refactor-input"
                    value={draftRefactor}
                    onChange={e => setDraftRefactor(e.target.value)}
                    placeholder="例如：重构单页签容器为 100vw 全屏五画板画廊舞台"
                  />
                </label>
              </>
            )}

            <footer>
              <button type="button" className="ep-button" onClick={() => setEditing(null)}>
                取消
              </button>
              <button type="button" className="ep-button ep-button--primary" data-testid="save-tier-config" onClick={commitEdit}>
                保存约束配置
              </button>
            </footer>
          </DialogContent>
        </Dialog>
      )}
    </div>
  );
}

/* ============================================================================
 * 提议与版本演进（?tab=history）
 * ============================================================================ */
function humanizePublisher(by: string): string {
  const trimmed = by.trim();
  if (/^project-key:/i.test(trimmed)) return '项目授权密钥';
  if (/^basic:admin$/i.test(trimmed)) return '管理员';
  if (/^basic:/i.test(trimmed)) return trimmed.slice('basic:'.length);
  if (trimmed === 'steward') return '框架维护者';
  return trimmed || '系统';
}

function summarizeVersionNote(rawNote: string): { headline: string; tags: string[]; hasMore: boolean } {
  const clean = rawNote.replace(/\s+/g, ' ').trim();
  const tags: string[] = [];
  const pushTag = (t: string) => {
    if (!t || tags.includes(t) || tags.length >= 4) return;
    tags.push(t);
  };
  for (const m of clean.matchAll(/R-\d{1,3}/g)) {
    pushTag(m[0]);
  }
  if (/无横线|去横线/.test(clean)) pushTag('无横线');
  const mentionsPhoneWidth = [...clean.matchAll(/(\d+(?:\.\d+)?)\s*px\b/gi)]
    .some(([, width]) => Number(width) === 375);
  if (mentionsPhoneWidth || /窄屏|mobilePrimary/i.test(clean)) pushTag('窄屏可达');
  if (/16:10|实拍/.test(clean)) pushTag('16:10 实拍');
  if (/画板|沙盒/.test(clean)) pushTag('多画板');

  const clauses = clean
    .split(/(?<=[；;。])\s*/)
    .map(s => s.trim())
    .filter(Boolean);
  const firstClause = clauses[0] ?? clean;
  const needsClip = firstClause.length > 74;
  const headline = needsClip
    ? `${firstClause.slice(0, 72).replace(/[（(，、:\s]+$/, '')}…`
    : firstClause;
  const hasMore = needsClip || clauses.length > 1;
  return { headline, tags, hasMore };
}

function ProposalsAndHistoryView({
  framework,
  proposals,
  onAcceptProposal,
  onOpenProposalModal,
}: {
  framework: Framework;
  proposals: FrameworkProposalItem[];
  onAcceptProposal: (id: string) => void;
  onOpenProposalModal: () => void;
}) {
  const activeAdopted = adoptedFrameworkVersion(framework);
  const latestVersion = framework.versions.at(-1)?.version;
  const [expandedVers, setExpandedVers] = useState<Record<number, boolean>>({});
  useEffect(() => {
    setExpandedVers({});
  }, [framework.id]);

  return (
    <div className="fw2-root" data-fw-screen="history">
      <section className="fw2-sec" aria-label="补充框架提议队列">
        {proposals.length === 0 ? (
          <div className="fw2-inline-proposal-bar fw2-empty-bar" data-testid="empty-proposal-inline-bar">
            <div className="fw2-btn-row" style={{ gap: '0.5rem 0.75rem' }}>
              <h2 className="fw2-sec-title">补充框架提议队列 (0)</h2>
              <span className="dw-muted">当前无待审提议 · 严格模式遇到未覆盖场景或需扩充 05+ 画板时可发起补充</span>
            </div>
            <button type="button" className="ep-button" data-testid="new-proposal-btn" onClick={onOpenProposalModal}>
              <Plus size={14} />
              提交补充框架提议
            </button>
          </div>
        ) : (
          <>
            <div className="fw2-sec-head">
              <div className="fw2-sec-heading-stack">
                <h2 className="fw2-sec-title">补充框架提议队列 ({proposals.length})</h2>
                <p className="fw2-sec-sub">严格模式下遇到框架未包含的场景，或需为特殊框架提议 05+ 专属画板时在此登记，评审采纳后进入下一版规范</p>
              </div>
              <button type="button" className="ep-button" data-testid="new-proposal-btn" onClick={onOpenProposalModal}>
                <Plus size={14} />
                提交补充框架提议
              </button>
            </div>
            <div className="fw2-table-wrap fw2-table-wrap--borderless">
              <table className="fw2-table fw2-table--responsive">
                <thead>
                  <tr>
                    <th scope="col">提议编号与标题</th>
                    <th scope="col">归属画板</th>
                    <th scope="col">来源稿件</th>
                    <th scope="col">状态</th>
                    <th scope="col" className="fw2-col-right">动作</th>
                  </tr>
                </thead>
                <tbody>
                  {proposals.map(prop => (
                    <tr key={prop.id}>
                      <td data-label="提议编号与标题">
                        <strong>
                          <code>{prop.id}</code> {prop.title}
                        </strong>
                        <div className="dw-muted">{prop.summary}</div>
                      </td>
                      <td data-label="归属画板">
                        <span className="fw2-chip">{prop.pillar}</span>
                      </td>
                      <td data-label="来源稿件">
                        <div>{prop.fromDesign}</div>
                        <small className="dw-muted fw2-nowrap">
                          {prop.author} · {prop.createdAt}
                        </small>
                      </td>
                      <td data-label="状态">
                        <span
                          className="fw2-stag"
                          data-tone={prop.status === 'merged' ? 'ok' : prop.status === 'accepted' ? 'info' : 'warn'}
                        >
                          {prop.status === 'merged' ? prop.targetVersion : prop.status === 'accepted' ? '已采纳待发版' : '待评审'}
                        </span>
                      </td>
                      <td data-label="动作" className="fw2-col-right">
                        {prop.status === 'pending' ? (
                          <button
                            type="button"
                            className="ep-button"
                            data-testid={`accept-proposal-${prop.id}`}
                            onClick={() => onAcceptProposal(prop.id)}
                          >
                            采纳进下一版
                          </button>
                        ) : (
                          <span className="dw-muted">{prop.targetVersion}</span>
                        )}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </>
        )}
      </section>

      <section className="fw2-sec" aria-label="框架历史版本记录">
        <div className="fw2-sec-head">
          <h2 className="fw2-sec-title">框架版本演进记录 ({framework.versions.length})</h2>
          {activeAdopted !== undefined && (
            <span className="dw-muted">仅当前生效的 v{activeAdopted} 以绿色高亮，其余历史版本静默归档</span>
          )}
        </div>
        <div className="fw2-ver-list" data-testid="framework-version-timeline">
          {[...framework.versions].reverse().map(ver => {
            const isCurrent = ver.version === activeAdopted;
            const isEverAdopted = ver.adoption !== null && (!ver.charter || ver.charter.status === 'adopted');
            const isHistoricalAdopted = isEverAdopted && !isCurrent;
            const isPendingCandidate = ver.adoption === null && ver.version === latestVersion;
            const fullNote = ver.note ?? (ver.from ? '从已定稿的稿件提取' : '框架规范更新');
            const noteSummary = summarizeVersionNote(fullNote);
            const isExpanded = Boolean(expandedVers[ver.version]);
            const authorLabel = humanizePublisher(ver.by);
            const verifyLabel = ver.sourceVerification === 'git' ? 'Git 已核验' : '发布声明';

            return (
              <article key={ver.version} className="fw2-ver-row" data-current={isCurrent || undefined}>
                <span className="fw2-ver-badge fw2-mono" data-current={isCurrent || undefined}>
                  v{ver.version}
                </span>

                <div className="fw2-ver-main">
                  <div className="fw2-ver-head-line">
                    <strong className="fw2-ver-headline">{isExpanded ? fullNote : noteSummary.headline}</strong>
                    {noteSummary.tags.length > 0 && !isExpanded && (
                      <span className="fw2-ver-tags">
                        {noteSummary.tags.map(tag => (
                          <span key={tag} className="fw2-ver-tag">
                            {tag}
                          </span>
                        ))}
                      </span>
                    )}
                  </div>
                  <div className="fw2-ver-meta">
                    <span className="fw2-mono">{designDate(ver.at)}</span>
                    <span aria-hidden="true">·</span>
                    <span title={ver.by}>{authorLabel}</span>
                    <span aria-hidden="true">·</span>
                    <code>{ver.sourceCommit.slice(0, 8)}</code>
                    <span>{verifyLabel}</span>
                    {ver.from && (
                      <>
                        <span aria-hidden="true">·</span>
                        <Link
                          className="ep-link"
                          to={`/design?project=${encodeURIComponent(ver.from.projectId ?? framework.projectId)}&design=${encodeURIComponent(ver.from.designId)}&version=${ver.from.version}`}
                        >
                          {ver.from.designId} · V{ver.from.version}
                        </Link>
                      </>
                    )}
                    {noteSummary.hasMore && (
                      <button
                        type="button"
                        className="fw2-ver-expand-btn"
                        aria-expanded={isExpanded}
                        onClick={() => setExpandedVers(prev => ({ ...prev, [ver.version]: !prev[ver.version] }))}
                      >
                        {isExpanded ? '收起说明' : '展开全文'}
                      </button>
                    )}
                  </div>
                </div>

                <div className="fw2-ver-status">
                  {isCurrent ? (
                    <span className="dw-fw-status" data-state="adopted">当前采用</span>
                  ) : isPendingCandidate ? (
                    <span className="dw-fw-status" data-state="draft">待采用</span>
                  ) : isHistoricalAdopted ? (
                    <span className="fw2-ver-archived">历史已采用</span>
                  ) : (
                    <span className="fw2-ver-archived">未采用</span>
                  )}
                </div>
              </article>
            );
          })}
        </div>
      </section>
    </div>
  );
}

/* 保留导出供稿件规范面板（DesignRationale）调用：完整保留稿件自身令牌与原始材料，不混入无关默认框架模板 */
export function DesignMaterialView({ material, tab }: { material: DesignMaterial; tab: DesignMaterialKey }) {
  const rawEmbedded = material.tokens?.profile;
  const validEmbedded =
    rawEmbedded && typeof rawEmbedded === 'object' && !Array.isArray(rawEmbedded)
      ? resolveFrameworkProfile({
          id: typeof (rawEmbedded as Record<string, unknown>).id === 'string' ? ((rawEmbedded as Record<string, unknown>).id as string) : 'FW-CUSTOM',
          projectId: 'draft',
          versions: [{ version: 1, title: '规范档案', sourceCommit: '0'.repeat(40), at: '', by: '', material }],
        })
      : undefined;

  if (tab === 'tokens') {
    if (!material.tokens) return <p className="dw-placeholder">没有附加令牌。</p>;
    const nonProfileEntries = Object.entries(material.tokens).filter(([key]) => key !== 'profile');
    if (validEmbedded && nonProfileEntries.length === 0) {
      return <Artboard02DesignSpec profile={validEmbedded} />;
    }
    const colors = colorsOf(material);
    const typography = typeOf(material);
    const spacing = material.tokens.space ?? material.tokens.spacing;
    const gaps: number[] = Array.isArray(spacing)
      ? spacing.filter(value => typeof value === 'number' && Number.isFinite(value) && value >= 0)
      : [];
    const radii = tokenEntries(material.tokens.radius ?? material.tokens.radii);
    const fonts = tokenEntries(material.tokens.font);
    const layout = tokenEntries(material.tokens.skeleton);
    const hasStructuredDraftTokens = Boolean(
      colors.length || typography.length || fonts.length || gaps.length || radii.length || layout.length,
    );
    return (
      <div className="dw-material">
        {!!colors.length && (
          <section>
            <h3>颜色</h3>
            <div className="dw-token-grid">
              {colors.map(color => (
                <article className="dw-surface dw-token" key={color.name}>
                  <div>
                    <i style={{ backgroundColor: color.light }} />
                    <i style={{ backgroundColor: color.dark }} />
                  </div>
                  <strong>{color.name}</strong>
                  <small>{color.use}</small>
                  <code>
                    {color.light} / {color.dark}
                  </code>
                </article>
              ))}
            </div>
          </section>
        )}
        <div className="dw-token-properties">
          {(!!typography.length || !!fonts.length) && (
            <section>
              <h3>字阶</h3>
              <div className="dw-surface dw-token-list">
                {typography.map(row => (
                  <div key={row.use}>
                    <small>{row.use}</small>
                    <span style={{ fontSize: `${Number((Math.min(42, Math.max(12, row.size)) / 16).toFixed(4))}rem`, fontWeight: row.weight }}>
                      成员与权限
                    </span>
                    <code>
                      {row.size} / {row.weight}
                    </code>
                  </div>
                ))}
                {fonts.map(([name, value]) => (
                  <div key={name}>
                    <small>{name === 'sans' ? '正文' : name === 'mono' ? '等宽' : name}</small>
                    <code>{value}</code>
                  </div>
                ))}
              </div>
            </section>
          )}
          {(!!gaps.length || !!radii.length) && (
            <section>
              <h3>间距与圆角</h3>
              <div className="dw-surface dw-token-list">
                {gaps.map((gap, index) => (
                  <div className="dw-token-gap" key={`${gap}-${index}`}>
                    <i style={{ width: `${Number((Math.min(120, gap * 2) / 16).toFixed(4))}rem` }} />
                    <code>{gap}</code>
                  </div>
                ))}
                {!!radii.length && (
                  <div className="dw-token-radii">
                    {radii.map(([name, value]) => (
                      <span key={name}>
                        <i
                          style={{
                            borderRadius:
                              typeof value === 'number' ? `${Number((Math.max(0, value) / 16).toFixed(4))}rem` : value,
                          }}
                        />
                        <small>
                          {({ control: '控件', card: '卡片', gallery: '稿件' } as Record<string, string>)[name] ?? name} {value}
                        </small>
                      </span>
                    ))}
                  </div>
                )}
              </div>
            </section>
          )}
        </div>
        {!!layout.length && (
          <section>
            <h3>页面骨架</h3>
            <dl className="dw-surface dw-token-list">
              {layout.map(([name, value]) => (
                <div key={name}>
                  <dt>{name === 'pageHeader' ? '页头' : name === 'scrollbarGutter' ? '滚动条留白' : name}</dt>
                  <dd>{value}</dd>
                </div>
              ))}
            </dl>
          </section>
        )}
        {!hasStructuredDraftTokens && nonProfileEntries.length > 0 && (
          <dl className="dw-surface dw-token-list">
            {nonProfileEntries.map(([name, value]) => (
              <div key={name}>
                <dt>{name}</dt>
                <dd>{describeDesignValue(value)}</dd>
              </div>
            ))}
          </dl>
        )}
        {validEmbedded && <Artboard02DesignSpec profile={validEmbedded} />}
      </div>
    );
  }
  if (tab === 'components') {
    const detail = material.components;
    if (typeof detail === 'string' && detail.trim()) {
      return (
        <div className="dw-markdown dw-surface">
          <ReadableNotes source={detail} />
        </div>
      );
    }
    if (validEmbedded) return <Artboard03Components profile={validEmbedded} />;
    return <p className="dw-placeholder">没有附加{materialNames[tab]}。</p>;
  }
  if (tab === 'skeleton') {
    const detail = material.skeleton;
    if (typeof detail === 'string' && detail.trim()) {
      return (
        <section className="dw-surface">
          <h3>页面骨架</h3>
          <iframe
            className="dw-skeleton-preview"
            sandbox=""
            referrerPolicy="no-referrer"
            title="页面骨架"
            srcDoc={`<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; img-src data:; form-action 'none'">${detail}`}
          />
          <pre className="fw2-custom-code-box">{detail}</pre>
        </section>
      );
    }
    const layout = tokenEntries(material.tokens?.skeleton);
    if (layout.length) {
      return (
        <section className="dw-surface dw-markdown">
          <h3>页面骨架</h3>
          <dl className="dw-token-list">
            {layout.map(([name, value]) => (
              <div key={name}>
                <dt>{name === 'pageHeader' ? '页头' : name === 'scrollbarGutter' ? '滚动条留白' : name}</dt>
                <dd>{value}</dd>
              </div>
            ))}
          </dl>
        </section>
      );
    }
    if (validEmbedded) return <Artboard00Home profile={validEmbedded} />;
    return <p className="dw-placeholder">没有附加{materialNames[tab]}。</p>;
  }
  const detail = material[tab];
  if (!detail) return <p className="dw-placeholder">没有附加{materialNames[tab]}。</p>;
  if (typeof detail === 'string') {
    return (
      <div className="dw-markdown dw-surface">
        <ReadableNotes source={detail} />
      </div>
    );
  }
  return <div className="dw-surface">{describeDesignValue(detail)}</div>;
}

/* ============================================================================
 * 框架详情壳内主视图（DesignFrameworkView）
 * ============================================================================ */
export function DesignFrameworkView({
  framework,
  revision,
  tab,
  onTab,
  designs = [],
  busy,
  onAdopt,
  workspace,
  command,
}: {
  framework: Framework;
  revision?: FrameworkRevision;
  tab: FrameworkTab;
  onTab: (tab: (typeof frameworkTabs)[number]) => void;
  designs?: DesignEntry[];
  busy?: boolean;
  onAdopt?: (version: number) => Promise<boolean>;
  workspace?: DesignWorkspace;
  command?: DesignCommand;
}) {
  const [params, setParams] = useSearchParams();
  const navigate = useNavigate();
  const [copied, setCopied] = useState(false);
  const [showCli, setShowCli] = useState(false);
  const [toolsFocus, setToolsFocus] = useState<'first' | 'last' | false>(false);
  const moreToolsOpen = Boolean(toolsFocus);
  const toolsButton = useRef<HTMLButtonElement>(null);
  const toolsMenuId = useId();
  const [metaGovOpen, setMetaGovOpen] = useState(false);
  const [customModalOpen, setCustomModalOpen] = useState(false);
  const [selectedCustomNo, setSelectedCustomNo] = useState<string | null>(null);
  const [localCustom, setLocalCustom] = useState<{
    customBoards?: CustomFrameworkBoard[];
    disabledSections?: Record<string, string>;
  }>({});

  const {
    activeTier,
    bindings,
    proposals,
    setActiveTier,
    saveBinding,
    createProposal,
    acceptProposal,
  } = useGovernanceState(workspace, command);
  const urlTier = params.get('tier');
  const effectiveTier: GovernanceTierId =
    urlTier === 'strict' || urlTier === 'standard' || urlTier === 'loose' ? urlTier : activeTier;
  const changeEffectiveTier = (nextTier: GovernanceTierId) => {
    void setActiveTier(nextTier);
    if (params.has('tier')) {
      const next = new URLSearchParams(params);
      next.set('tier', nextTier);
      setParams(next);
    }
  };

  const [proposalModalOpen, setProposalModalOpen] = useState(false);
  const [propPillar, setPropPillar] = useState('00 外壳与截图');
  const [propFrom, setPropFrom] = useState(() => (designs[0]?.id ? `${designs[0].id}` : `${framework.id} 关联模块`));
  const [propTitle, setPropTitle] = useState('');
  const [propSummary, setPropSummary] = useState('');
  const [moveOpen, setMoveOpen] = useState(false);
  const [moveTargets, setMoveTargets] = useState<Array<{ id: string; name: string; slug?: string }>>([]);
  const [moveTargetId, setMoveTargetId] = useState('');
  const [moveBusy, setMoveBusy] = useState(false);
  const [moveError, setMoveError] = useState('');
  const [mcpCopied, setMcpCopied] = useState(false);

  useEffect(() => {
    setSelectedCustomNo(null);
    setLocalCustom({});
    setToolsFocus(false);
    setPropFrom(designs[0]?.id ? `${designs[0].id}` : `${framework.id} 关联模块`);
  }, [framework.id, revision?.version, designs]);

  useEffect(() => {
    const trigger = toolsButton.current;
    if (!moreToolsOpen || !trigger) return;
    // 采用页的工具栏会随布局收起，挂到 body 的菜单不会跟着隐藏。
    const observer = new ResizeObserver(() => {
      if (!trigger.getClientRects().length) setToolsFocus(false);
    });
    observer.observe(trigger);
    return () => observer.disconnect();
  }, [moreToolsOpen]);

  const allFrameworks = useMemo<Framework[]>(() => {
    const map = new Map<string, Framework>();
    for (const fw of workspace?.frameworks ?? []) map.set(fw.id, fw);
    map.set(framework.id, framework);
    if (!workspace) {
      for (const [id, builtin] of Object.entries(BUILTIN_FRAMEWORK_PROFILES)) {
        if (!map.has(id)) {
          map.set(id, {
            id,
            projectId: framework.projectId,
            versions: [
              {
                version: builtin.agentManifest.version,
                title: builtin.displayTitle,
                sourceCommit: '1f5abd00c5f371eed56dbd1fc3a0e9c17b581f8d',
                at: '2026-12-13T02:00:00.000Z',
                by: 'CDS 平台',
                material: {},
                adoption: null,
              },
            ],
          });
        }
      }
    }
    return [...map.values()];
  }, [workspace, framework]);

  const latest = framework.versions.at(-1)!;
  const current = revision ?? latest;
  const isLatestRevision = current.version === latest.version;

  useEffect(() => {
    if (!isLatestRevision) setCustomModalOpen(false);
  }, [isLatestRevision]);

  const switchToLatestRevision = () => {
    const next = new URLSearchParams(params);
    next.delete('version');
    setParams(next);
  };

  const baseProfile = useMemo(() => resolveFrameworkProfile(framework, current), [framework, current]);
  const profile: DesignFrameworkProfile = useMemo(
    () => ({
      ...baseProfile,
      customBoards: localCustom.customBoards ?? baseProfile.customBoards,
      disabledSections: localCustom.disabledSections ?? baseProfile.disabledSections,
    }),
    [baseProfile, localCustom],
  );

  const customBoards = profile.customBoards ?? [];
  const totalBoardCount = 5 + customBoards.length;
  const normalizedTab = tab === 'skeleton' ? 'overview' : tab === 'rules' ? 'principles' : tab;
  const activeCustomBoard = selectedCustomNo ? customBoards.find(b => b.no === selectedCustomNo) : undefined;
  const reviewing = normalizedTab === 'adoption' && !activeCustomBoard;
  const pendingVersion = latest.adoption === null;
  const unknownVersion = params.has('version') && !revision;
  const [showTools, setShowTools] = useState(false);
  const tabBar = useRef<HTMLElement>(null);
  useEffect(() => {
    const nav = tabBar.current;
    const item = nav?.querySelector<HTMLElement>('[aria-current="true"]');
    if (!nav || !item) return;
    // 只滚动标签栏，避免从版本直达链接进入时带动正文。
    const centerTab = () => {
      if (nav.scrollWidth <= nav.clientWidth) return;
      const left = item.getBoundingClientRect().left - nav.getBoundingClientRect().left;
      nav.scrollLeft += left - (nav.clientWidth - item.offsetWidth) / 2;
    };
    centerTab();
    const observer = new ResizeObserver(centerTab);
    observer.observe(nav);
    return () => observer.disconnect();
  }, [normalizedTab, activeCustomBoard?.no]);

  const used = frameworkUses(framework.id, designs);
  const frameworkProposals = useMemo(
    () => proposals.filter(p => p.frameworkId === framework.id),
    [proposals, framework.id],
  );
  const pendingProposals = frameworkProposals.filter(p => p.status === 'pending').length;
  const cli = `cdscli design scaffold --framework ${framework.id} --framework-version ${current.version} --dir design/new-draft --title "新稿件"`;
  const mcpTemplatePayload = useMemo(() => {
    const origin = typeof window !== 'undefined' && window.location?.origin ? window.location.origin : '';
    return JSON.stringify(
      {
        endpoint: `${origin}/api/projects/${encodeURIComponent(framework.projectId)}/design/boards-mcp`,
        tool: 'cds_framework_get_template',
        arguments: {
          frameworkId: framework.id,
          target: 'all',
        },
        validateTool: 'cds_framework_validate',
      },
      null,
      2,
    );
  }, [framework.id, framework.projectId]);

  const switchFramework = (nextId: string) => {
    const next = new URLSearchParams(params);
    next.set('framework', nextId);
    next.delete('version');
    setParams(next);
  };

  const openCanvas = () => {
    const pinnedVersion = params.get('version') ? current.version : revision?.version;
    const verSuffix = pinnedVersion !== undefined ? `&version=${encodeURIComponent(String(pinnedVersion))}` : '';
    navigate(`/design?project=${encodeURIComponent(framework.projectId)}&framework=${encodeURIComponent(framework.id)}${verSuffix}&mode=canvas`);
  };

  const hasHistoricalOrSystemBlocker = useMemo(() => {
    const allDesigns = workspace?.designs ?? designs;
    if (allDesigns.some(entry => entry.versions.some(v => v.framework === framework.id))) return true;
    if (
      (workspace?.systems ?? []).some(
        sys => sys.framework === framework.id || sys.modules.some(m => m.framework === framework.id),
      )
    ) {
      return true;
    }
    return false;
  }, [workspace?.designs, workspace?.systems, designs, framework.id]);

  const canMoveFramework = Boolean(
    used.length === 0 &&
      !hasHistoricalOrSystemBlocker &&
      workspace?.permissions.write &&
      workspace?.permissions.review,
  );

  const openMoveDialog = async () => {
    setMoveError('');
    setMoveOpen(true);
    try {
      const res = await apiRequest<{ projects?: Array<{ id: string; name?: string; slug?: string }> }>('/api/projects');
      const others = (res?.projects ?? [])
        .filter(item => item.id && item.id !== framework.projectId)
        .map(item => ({ id: item.id, name: item.name || item.slug || item.id, slug: item.slug }));
      setMoveTargets(others);
      if (others.length > 0 && !others.some(o => o.id === moveTargetId)) {
        const preferred = others.find(o => /imp/i.test(`${o.slug ?? ''} ${o.name}`)) ?? others[0];
        setMoveTargetId(preferred.id);
      }
    } catch (err) {
      setMoveError(err instanceof Error ? err.message : '读取目标项目列表失败');
    }
  };

  const handleMoveFramework = async () => {
    if (!moveTargetId || moveBusy) return;
    setMoveBusy(true);
    setMoveError('');
    try {
      await apiRequest(`${designPath(framework.projectId)}/commands`, {
        method: 'POST',
        body: {
          type: 'framework.move',
          requestId: `move-${framework.id}-${Date.now()}`,
          frameworkId: framework.id,
          targetProjectId: moveTargetId,
        },
      });
      setMoveOpen(false);
      setMoveBusy(false);
      navigate(`/design?project=${encodeURIComponent(moveTargetId)}&framework=${encodeURIComponent(framework.id)}&mode=canvas`);
    } catch (err) {
      setMoveError(err instanceof Error ? err.message : '跨项目迁移框架失败');
      setMoveBusy(false);
    }
  };
  const openProposalModal = (fromDesign?: string) => {
    if (fromDesign) setPropFrom(fromDesign);
    setProposalModalOpen(true);
  };

  const submitProposal = async () => {
    if (!propTitle.trim()) return;
    const ok = await createProposal({
      frameworkId: framework.id,
      pillar: propPillar,
      title: propTitle.trim(),
      fromDesign: propFrom,
      targetVersion: `v${current.version + 1} 候选`,
      summary: propSummary.trim() || '严格模式下发现框架尚未覆盖的通用场景，提议纳入公共框架统一维护。',
    });
    if (!ok) return;
    setPropTitle('');
    setPropSummary('');
    setProposalModalOpen(false);
    setSelectedCustomNo(null);
    onTab('history');
  };

  const handleSaveCustomBoard = async ({
    board,
    disabledSections,
  }: {
    board?: CustomFrameworkBoard;
    disabledSections?: Record<string, string>;
  }): Promise<boolean> => {
    if (!isLatestRevision) return false;
    const ok = await runGuardedFrameworkCommand(command, workspace, 'framework.custom.board', {
      frameworkId: framework.id,
      baseVersion: current.version,
      ...(board ? { board } : {}),
      ...(disabledSections !== undefined ? { disabledSections } : {}),
    });
    if (!ok) return false;
    if (params.has('version')) {
      const next = new URLSearchParams(params);
      next.delete('version');
      setParams(next);
    }
    const nextBoards = [...customBoards];
    if (board) {
      const idx = nextBoards.findIndex(b => b.no === board.no);
      if (idx < 0) nextBoards.push(board);
      else nextBoards[idx] = board;
      nextBoards.sort((a, b) => a.no.localeCompare(b.no));
      setSelectedCustomNo(board.no);
    }
    setLocalCustom({
      customBoards: nextBoards,
      disabledSections: disabledSections ?? profile.disabledSections,
    });
    return true;
  };

  const handleRemoveCustomBoard = async (removeNo: string): Promise<boolean> => {
    if (!isLatestRevision) return false;
    const ok = await runGuardedFrameworkCommand(command, workspace, 'framework.custom.board', {
      frameworkId: framework.id,
      baseVersion: current.version,
      removeNo,
    });
    if (!ok) return false;
    if (params.has('version')) {
      const next = new URLSearchParams(params);
      next.delete('version');
      setParams(next);
    }
    const nextBoards = customBoards.filter(b => b.no !== removeNo);
    setLocalCustom({
      customBoards: nextBoards,
      disabledSections: profile.disabledSections,
    });
    if (selectedCustomNo === removeNo) setSelectedCustomNo(null);
    return true;
  };

  const compactHeaderMeta = useMemo(() => {
    const rawSegs = profile.subtitle
      .split(/\s*·\s*/)
      .map(s => s.trim())
      .filter(Boolean)
      .filter(s => !s.toUpperCase().startsWith(framework.id.toUpperCase()));
    const systemSeg = rawSegs[0] ?? profile.systemName;
    const detailSeg = rawSegs.slice(1).join(' · ');
    const moduleList = detailSeg ? detailSeg.split(/[、,，]+/).map(s => s.trim()).filter(Boolean) : [];
    const scopeLabel =
      moduleList.length > 3 ? `${systemSeg} · ${moduleList.length} 个模块` : rawSegs.join(' · ') || profile.systemName;
    const fullScopeTitle = rawSegs.join(' · ') || profile.subtitle;
    const exampleIds = new Set(framework.versions.map(v => v.charter?.example?.designId).filter(Boolean));
    const exampleInUse = used.filter(
      ({ entry }) => exampleIds.has(entry.id) && !entry.reviewRequested && !entry.pullRequest && entry.frozen === undefined,
    ).length;
    const bizCount = used.length - exampleInUse;
    const usageLabel =
      exampleInUse > 0 ? `${bizCount} 份业务稿 + ${exampleInUse} 份示例稿` : `${used.length} 份稿件在用`;
    return { scopeLabel, fullScopeTitle, usageLabel };
  }, [profile.subtitle, profile.systemName, framework.id, framework.versions, used]);

  return (
    <div className="fw2-shell" data-reviewing={reviewing || undefined} style={frameworkBrandStyle(profile)}>
      <header className="fw2-head">
        <div className="fw2-head-main">
          <div className="fw2-head-title">
            <FrameworkBadge id={framework.id} version={current.version} compact />
            <h1>{current.title}</h1>
            {allFrameworks.length > 1 && (
              <select
                className="fw2-title-switcher"
                aria-label="切换查看系统框架"
                value={framework.id}
                onChange={e => switchFramework(e.target.value)}
              >
                {allFrameworks.map(fw => {
                  const head = fw.versions.at(-1)!;
                  return (
                    <option key={fw.id} value={fw.id}>
                      {fw.id === framework.id ? '切换框架' : `${fw.id} v${head.version} · ${head.title}`}
                    </option>
                  );
                })}
              </select>
            )}
            {pendingVersion && !reviewing ? (
              <Link className="ep-button ep-button--primary fw-adopt-open" to={adoptionPath(framework, latest.version)}
                onClick={() => setSelectedCustomNo(null)}>
                查看 v{latest.version} 变更 <ArrowUpRight size={15} />
              </Link>
            ) : <FrameworkStatus revision={current} />}
          </div>
          <p className="fw2-head-sub">
            <span className="fw2-sub-seg" title={compactHeaderMeta.fullScopeTitle}>
              {compactHeaderMeta.scopeLabel}
            </span>
            <span className="fw2-sub-seg"> · {compactHeaderMeta.usageLabel}</span>
            <span className="fw2-sub-seg"> · {designDate(current.at)} 更新</span>
            {' · '}
            <Link className="ep-link fw2-sub-seg" to={`/design?project=${encodeURIComponent(framework.projectId)}&view=frameworks`}>
              返回框架总览
            </Link>
            {reviewing && <button type="button" className="fw-adopt-tools" aria-expanded={showTools}
              aria-controls="framework-tools" onClick={() => setShowTools(open => !open)}>
              框架工具 <ChevronDown size={14} />
            </button>}
          </p>
        </div>

        <div className="fw2-head-actions" id="framework-tools" data-expanded={showTools}>
          <ConstraintTriggerButton activeTier={effectiveTier} compact testId="detail-open-meta-gov" onClick={() => setMetaGovOpen(true)} />

          <div className="fw2-more-menu" data-open={moreToolsOpen || undefined}>
            <button
              type="button"
              ref={toolsButton}
              className="ep-button fw2-more-trigger"
              aria-label="更多工具"
              title="更多工具"
              aria-haspopup="menu"
              aria-expanded={moreToolsOpen}
              aria-controls={moreToolsOpen ? toolsMenuId : undefined}
              onClick={() => setToolsFocus(edge => edge ? false : 'first')}
              onKeyDown={event => {
                if (event.key !== 'ArrowDown' && event.key !== 'ArrowUp') return;
                event.preventDefault();
                setToolsFocus(event.key === 'ArrowDown' ? 'first' : 'last');
              }}
            >
              <MoreHorizontal size={14} />
              更多
              <ChevronDown size={13} />
            </button>
            <AnchoredPopover
              id={toolsMenuId}
              role="menu"
              aria-label="更多工具"
              className="fw2-more-popover"
              open={moreToolsOpen}
              anchorRef={toolsButton}
              align="end"
              widthRem={15}
              autoFocus={toolsFocus}
              onDismiss={() => setToolsFocus(false)}
            >
              {isLatestRevision ? (
                <button
                  type="button"
                  role="menuitem"
                  className="fw2-more-item"
                  data-testid="detail-open-custom-board"
                  onClick={() => {
                    setToolsFocus(false);
                    setCustomModalOpen(true);
                  }}
                >
                  <Plus size={14} />
                  <span>自定义扩展板</span>
                </button>
              ) : params.has('version') ? (
                <button
                  type="button"
                  role="menuitem"
                  className="fw2-more-item"
                  data-testid="detail-switch-latest-custom-board"
                  onClick={() => {
                    setToolsFocus(false);
                    switchToLatestRevision();
                  }}
                >
                  <RefreshCw size={14} />
                  <span>切换到最新 v{latest.version} 后编辑扩展板</span>
                </button>
              ) : (
                <button
                  type="button"
                  role="menuitem"
                  className="fw2-more-item"
                  disabled
                  title="当前查看历史快照，请切换到最新版本后编辑扩展板"
                >
                  <Lock size={14} />
                  <span>历史版本只读（最新 v{latest.version}）</span>
                </button>
              )}

              <button
                type="button"
                role="menuitem"
                className="fw2-more-item"
                aria-expanded={showCli}
                onClick={() => {
                  setToolsFocus(false);
                  setShowCli(v => !v);
                }}
              >
                <Terminal size={14} />
                <span>{showCli ? '收起脚手架命令' : '生成脚手架 / MCP 配置'}</span>
              </button>

              {canMoveFramework && (
                <button
                  type="button"
                  role="menuitem"
                  className="fw2-more-item"
                  data-testid="detail-move-framework-project"
                  onClick={() => {
                    setToolsFocus(false);
                    void openMoveDialog();
                  }}
                >
                  <Building2 size={14} />
                  <span>迁移归属项目</span>
                </button>
              )}
            </AnchoredPopover>
          </div>

          <button type="button" className={pendingVersion ? 'ep-button' : 'ep-button ep-button--primary'} data-testid="detail-open-canvas" onClick={openCanvas}>
            <Maximize2 size={14} />
            全屏 {totalBoardCount} 画板工作台
          </button>
        </div>
      </header>

      {showCli && (
        <div className="fw2-cli-banner">
          <code>{cli}</code>
          <button
            type="button"
            className="ep-button"
            onClick={async () => {
              try {
                await navigator.clipboard?.writeText(cli);
              } catch {
                /* ignore */
              }
              setCopied(true);
            }}
          >
            <Copy size={13} />
            {copied ? '已复制命令' : '复制命令'}
          </button>
          <button
            type="button"
            className="ep-button"
            data-testid="copy-framework-mcp-template"
            onClick={async () => {
              try {
                await navigator.clipboard?.writeText(mcpTemplatePayload);
              } catch {
                /* ignore */
              }
              setMcpCopied(true);
            }}
          >
            <Copy size={13} />
            {mcpCopied ? '已复制 MCP 模板配置' : '复制 MCP 模板配置'}
          </button>
        </div>
      )}

      {/* A-20 回归契约：aria-label="框架标签"，且首项文本以「初衷与范围」开头；双区暖石分段槽紧凑左对齐，窄屏自动动态边缘渐隐 */}
      <nav ref={tabBar} className="fw2-tabs dw-tabrow dw-tablinks" data-cds-scroll-fade="true" aria-label="框架标签">
        {(['spec', 'gov'] as const).map(groupKey => {
          const groupTabs = PRIMARY_TABS.filter(item => item.group === groupKey);
          return (
            <div
              key={groupKey}
              className="fw2-tab-track"
              role="group"
              aria-label={groupKey === 'spec' ? '规范视图' : '治理与版本'}
            >
              {groupTabs.map(item => {
                const isCurrent = !activeCustomBoard && normalizedTab === item.id;
                const label =
                  item.id === 'components'
                    ? effectiveTier === 'strict'
                      ? '组件全集'
                      : effectiveTier === 'loose'
                        ? '核心组件'
                        : '组件'
                    : item.id === 'states'
                      ? effectiveTier === 'loose'
                        ? '核心状态'
                        : '通用状态'
                      : item.label;
                const count =
                  item.id === 'components'
                    ? effectiveTier === 'strict'
                      ? COMMERCIAL_COMPONENT_DEFS.length
                      : effectiveTier === 'loose'
                        ? 6
                        : profile.componentSpecimens.length
                    : item.id === 'states'
                      ? effectiveTier === 'loose'
                        ? 4
                        : profile.stateSpecimens.length
                      : item.id === 'adoption'
                        ? used.length
                        : item.id === 'history'
                          ? pendingProposals
                          : 0;
                return (
                  <button
                    key={item.id}
                    type="button"
                    className="fw2-tab dw-tab"
                    data-testid={`fw-tab-${item.id}`}
                    aria-current={isCurrent}
                    onClick={() => {
                      setSelectedCustomNo(null);
                      onTab(item.id);
                    }}
                  >
                    <span>{label}</span>
                    {count > 0 && <span className="fw2-tab-count">{count}</span>}
                  </button>
                );
              })}

              {groupKey === 'spec' &&
                customBoards.map(cb => (
                  <button
                    key={cb.no}
                    type="button"
                    className="fw2-tab dw-tab"
                    data-testid={`fw-tab-custom-${cb.no}`}
                    aria-current={activeCustomBoard?.no === cb.no}
                    onClick={() => setSelectedCustomNo(cb.no)}
                  >
                    <span>{cb.shortTitle}</span>
                  </button>
                ))}
            </div>
          );
        })}
      </nav>

      <div style={{ marginTop: '0.875rem' }}>
        {activeCustomBoard ? (
          <ArtboardCustomBoard
            board={activeCustomBoard}
            profile={profile}
            standalone
            onRemove={isLatestRevision ? handleRemoveCustomBoard : undefined}
          />
        ) : (
          <>
            {normalizedTab === 'overview' && (
              <Artboard00Home
                profile={profile}
                framework={framework}
                revision={current}
                standalone
                onNavigateTab={onTab}
                activeTier={effectiveTier}
                onChangeTier={changeEffectiveTier}
              />
            )}
            {normalizedTab === 'principles' && <Artboard01Principles profile={profile} revision={current} standalone />}
            {normalizedTab === 'tokens' && <Artboard02DesignSpec profile={profile} revision={current} standalone />}
            {normalizedTab === 'components' && (
              <Artboard03Components
                profile={profile}
                revision={current}
                standalone
                activeTier={effectiveTier}
                onChangeTier={changeEffectiveTier}
              />
            )}
            {normalizedTab === 'states' && (
              <Artboard04UniversalStates profile={profile} revision={current} standalone activeTier={effectiveTier} />
            )}
            {normalizedTab === 'adoption' && (unknownVersion ? (
              <p role="alert">找不到链接指定的框架版本。<Link className="ep-link" to={adoptionPath(framework, latest.version)}>查看最新 v{latest.version}</Link></p>
            ) : (
              <GovernanceAndAdoptionView
                framework={framework}
                current={current}
                designs={designs}
                busy={busy}
                onAdopt={onAdopt}
                allFrameworks={allFrameworks}
                bindings={bindings}
                activeTier={effectiveTier}
                onSaveBinding={saveBinding}
                onOpenProposalModal={openProposalModal}
              />
            ))}
            {normalizedTab === 'history' && (
              <ProposalsAndHistoryView
                framework={framework}
                proposals={frameworkProposals}
                onAcceptProposal={acceptProposal}
                onOpenProposalModal={() => openProposalModal()}
              />
            )}
          </>
        )}
      </div>

      <MetaGovernanceDialog
        open={metaGovOpen}
        activeTier={effectiveTier}
        onChangeActiveTier={changeEffectiveTier}
        onClose={() => setMetaGovOpen(false)}
      />

      <CustomBoardEditorDialog
        open={customModalOpen}
        frameworkId={framework.id}
        existingBoards={customBoards}
        disabledSections={profile.disabledSections}
        onSave={handleSaveCustomBoard}
        onClose={() => setCustomModalOpen(false)}
      />

      {proposalModalOpen && (
        <Dialog open onOpenChange={open => !open && setProposalModalOpen(false)}>
          <DialogContent className="dw-modal dw-surface fw2-modal-box" aria-label="提交补充框架提议">
            <DialogTitle>提交补充框架提议 · {framework.id}</DialogTitle>
            <DialogDescription>
              在「严格」约束模式下，若框架尚未涵盖业务所需的组件、令牌、状态或特殊领域画板，请在此提交补充提议扩充框架，避免在业务稿件中私自越界。
            </DialogDescription>
            <label>
              扩充画板
              <select value={propPillar} onChange={e => setPropPillar(e.target.value)}>
                <option value="00 外壳与截图">00 初衷与范围 · 实时截图与外壳重要元素约定</option>
                <option value="01 原则与架构">01 交互原则与信息架构</option>
                <option value="02 设计规范">02 设计规范（色彩 / 状态映射 / 字阶 / 图标）</option>
                <option value="03 组件规范">03 组件（新增公共组件或状态变体）</option>
                <option value="04 通用状态">04 通用状态（新增标准异常或反馈契约）</option>
                <option value="05 特殊领域扩展画板">05+ 特殊框架专属扩展画板</option>
              </select>
            </label>
            <label>
              来源模块或稿件
              <input value={propFrom} onChange={e => setPropFrom(e.target.value)} />
            </label>
            <label>
              提议标题
              <input
                data-testid="proposal-title-input"
                value={propTitle}
                onChange={e => setPropTitle(e.target.value)}
                placeholder="例如：为特殊视频分镜框架补充 05 时间轴音轨画板"
              />
            </label>
            <label>
              规范缺口与建议方案
              <textarea
                data-testid="proposal-summary-input"
                value={propSummary}
                onChange={e => setPropSummary(e.target.value)}
                placeholder="说明现有框架缺了什么、建议的令牌/尺寸/交互规则及适用模块范围"
              />
            </label>
            <footer>
              <button type="button" className="ep-button" onClick={() => setProposalModalOpen(false)}>
                取消
              </button>
              <button
                type="button"
                className="ep-button ep-button--primary"
                data-testid="submit-proposal-btn"
                disabled={!propTitle.trim()}
                onClick={submitProposal}
              >
                提交提议
              </button>
            </footer>
          </DialogContent>
        </Dialog>
      )}

      {moveOpen && (
        <Dialog open onOpenChange={open => !open && !moveBusy && setMoveOpen(false)}>
          <DialogContent className="dw-modal dw-surface fw2-modal-box" aria-label="迁移框架归属项目">
            <DialogTitle>迁移设计标准归属项目 · {framework.id}</DialogTitle>
            <DialogDescription>
              将当前未绑定本地稿件的设计标准完整迁移至目标项目（保留全部修订历史、五画板结构化数据与已采用状态），并从当前项目中移除。
            </DialogDescription>
            <label>
              目标项目
              <select
                data-testid="move-framework-target-select"
                value={moveTargetId}
                onChange={e => setMoveTargetId(e.target.value)}
                disabled={moveBusy || moveTargets.length === 0}
              >
                {moveTargets.length === 0 ? (
                  <option value="">正在读取可选项目...</option>
                ) : (
                  moveTargets.map(proj => (
                    <option key={proj.id} value={proj.id}>
                      {proj.name} ({proj.slug || proj.id})
                    </option>
                  ))
                )}
              </select>
            </label>
            {moveError && <p className="fw2-info-callout">{moveError}</p>}
            <footer>
              <button type="button" className="ep-button" disabled={moveBusy} onClick={() => setMoveOpen(false)}>
                取消
              </button>
              <button
                type="button"
                className="ep-button ep-button--primary"
                data-testid="confirm-move-framework-btn"
                disabled={!moveTargetId || moveBusy}
                onClick={() => void handleMoveFramework()}
              >
                {moveBusy ? '正在迁移...' : '确认迁移至目标项目'}
              </button>
            </footer>
          </DialogContent>
        </Dialog>
      )}
    </div>
  );
}
