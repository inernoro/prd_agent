import { useMemo, useRef, useState } from 'react';
import {
  AlertOctagon,
  AlertTriangle,
  Archive,
  ArrowLeft,
  ArrowUpDown,
  Bot,
  Building2,
  Camera,
  Check,
  ChevronDown,
  ChevronLeft,
  ChevronRight,
  Clock,
  Columns2,
  Copy,
  FileText,
  GitBranch,
  GitCompare,
  Headphones,
  HelpCircle,
  Home,
  Info,
  Layers,
  LayoutGrid,
  List,
  Lock,
  LogOut,
  Maximize2,
  Minus,
  Moon,
  Package,
  Plus,
  QrCode,
  RefreshCw,
  Rows3,
  Search,
  ShieldCheck,
  SlidersHorizontal,
  Sun,
  Terminal,
  User,
  WifiOff,
  X,
  Zap,
} from 'lucide-react';
import { Link, useNavigate, useSearchParams } from 'react-router-dom';
import { Dialog, DialogContent, DialogDescription, DialogTitle } from '@/components/ui/dialog';
import { applyThemeMode } from '@/lib/theme';
import type {
  DesignEntry,
  DesignFramework as Framework,
  DesignMaterial,
  DesignMaterialKey,
  FrameworkRevision,
} from '../../../../src/shared/design-workspace';
import { designFrameworkRules } from '../../../../src/shared/design-framework-rules';
import { designDate, latestDesign, materialNames } from './design-ui';
import { describeDesignValue } from './design-structure';
import { ReadableNotes } from './DesignMarkdown';
import {
  ECOSYSTEM_SYNERGY_ROWS,
  FRAMEWORK_PROFILES,
  GOVERNANCE_TIERS,
  PRIMARY_SYSTEM_FRAMEWORK_IDS,
  type ArtboardStickyBrief,
  type ColorSwatchSpec,
  type FrameworkRichProfile,
  type GovernanceTierId,
} from './framework-spec-data';
import {
  DEFAULT_ACTIVE_GOVERNANCE_TIER,
  INITIAL_FRAMEWORK_PROPOSALS,
  INITIAL_GOVERNANCE_BINDINGS,
  type FrameworkProposalItem,
  type ModuleGovernanceBinding,
} from './framework-governance-data';
import { CDS_LIVE_SHOTS } from './framework-live-shots';
import './design-framework-v2.css';

/* 00 首页（实时截图与外壳约定）+ 01 原则架构 + 02 设计规范 + 03 组件 + 04 通用状态 + 采用绑定 + 提议版本 */
export const frameworkTabs = [
  'overview',
  'principles',
  'tokens',
  'components',
  'states',
  'adoption',
  'history',
  'skeleton',
  'rules',
] as const;
export type FrameworkTab = (typeof frameworkTabs)[number];

const PRIMARY_TABS: Array<{ id: FrameworkTab; no?: string; label: string }> = [
  { id: 'overview', no: '00', label: '首页 · 截图与外壳' },
  { id: 'principles', no: '01', label: '交互原则与架构' },
  { id: 'tokens', no: '02', label: '设计规范' },
  { id: 'components', no: '03', label: '组件 (14)' },
  { id: 'states', no: '04', label: '通用状态 (10)' },
  { id: 'adoption', label: '采用与绑定' },
  { id: 'history', label: '提议与版本' },
];

export const charterOf = (revision?: FrameworkRevision) => revision?.charter;
const statusLabel = { adopted: '已采用', draft: '草案', deprecated: '已停用' } as const;

export function GovernanceTierBadge({ tier }: { tier: GovernanceTierId }) {
  const spec = GOVERNANCE_TIERS.find(row => row.id === tier) ?? GOVERNANCE_TIERS[2];
  return (
    <span className="fw2-tier-badge" data-tier={spec.id} title={spec.tagline}>
      {spec.name}
    </span>
  );
}

/** 显式展示当前约束等级的触发按钮：「约束机制 · 当前【宽松】」 */
function ConstraintTriggerButton({
  activeTier,
  testId,
  onClick,
}: {
  activeTier: GovernanceTierId;
  testId: string;
  onClick: () => void;
}) {
  const spec = GOVERNANCE_TIERS.find(t => t.id === activeTier) ?? GOVERNANCE_TIERS[2];
  return (
    <button type="button" className="fw2-constraint-btn" data-testid={testId} onClick={onClick}>
      <ShieldCheck size={14} />
      <span>约束机制 · 当前【{spec.name}】</span>
    </button>
  );
}

export function FrameworkBadge({
  id,
  version,
  adopted,
  compact,
}: {
  id: string;
  version?: number;
  adopted?: number;
  compact?: boolean;
}) {
  const outdated = version !== undefined && adopted !== undefined && version < adopted;
  return (
    <span className="dw-fw-badge" data-outdated={outdated || undefined} title={outdated ? `绑定 v${version}，项目采用 v${adopted}` : undefined}>
      <Layers aria-hidden />
      <span className="dw-fw-badge-kind">框架</span>
      <code>{id}</code>
      {version !== undefined && <span>v{version}</span>}
      {outdated && !compact && <em>可升级到 v{adopted}</em>}
    </span>
  );
}

export function FrameworkStatus({ revision }: { revision?: FrameworkRevision }) {
  const charter = charterOf(revision);
  if (revision?.adoption === null) return <span className="dw-fw-status" data-state="draft">待采用</span>;
  if (revision?.adoption) return <span className="dw-fw-status" data-state="adopted">已采用</span>;
  return <span className="dw-fw-status" data-state={charter?.status ?? 'unknown'}>{charter ? statusLabel[charter.status] : '已登记'}</span>;
}

function colorsOf(material: DesignMaterial) {
  return Array.isArray(material.tokens?.colors)
    ? material.tokens.colors.filter(
        (color): color is { name: string; light: string; dark: string; use?: string } =>
          Boolean(color && typeof color.name === 'string' && typeof color.light === 'string' && typeof color.dark === 'string'),
      )
    : [];
}

function typeOf(material: DesignMaterial) {
  const values = material.tokens?.type ?? material.tokens?.typography;
  return Array.isArray(values)
    ? values.filter(
        (row): row is { use: string; size: number; weight: number } =>
          Boolean(row && typeof row.use === 'string' && Number.isFinite(row.size) && Number.isFinite(row.weight)),
      )
    : [];
}

export function FrameworkPreview({ material }: { material: DesignMaterial }) {
  const colors = colorsOf(material);
  const sizes = typeOf(material);
  const rules = designFrameworkRules(material.rules ?? '').size;
  return (
    <span className="dw-fwc-sample">
      {colors.length ? (
        <span className="dw-fwc-swatches" aria-label="框架配色">
          {colors.slice(0, 6).map(color => (
            <i key={color.name} title={color.name} style={{ backgroundColor: color.light }} />
          ))}
        </span>
      ) : (
        <span className="dw-muted">已配置根主题令牌</span>
      )}
      <span className="dw-fwc-type">
        {sizes.length ? (
          <>
            <b>Aa</b>
            {sizes.slice(0, 3).map(row => row.size).join(' · ')}
          </>
        ) : (
          <b>Aa</b>
        )}
        <small>{rules ? `${rules} 条核心规则 · 5 大规范画板` : '5 大规范画板齐全'}</small>
      </span>
    </span>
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
      <small>{[`${used} 份稿件使用`, outdated ? `${outdated} 份可升级` : ''].filter(Boolean).join(' · ')}</small>
    </div>
  );
}

export function frameworkUses(id: string, designs: DesignEntry[]) {
  return designs.flatMap(entry => {
    const current = latestDesign(entry);
    const baseline =
      entry.versions.find(row => row.version === entry.frozen) ??
      (entry.frozen && entry.librarySummary?.baselineFramework
        ? { ...current, ...entry.librarySummary.baselineFramework, version: entry.frozen }
        : undefined);
    const binding = current.framework === id ? current : baseline?.framework === id ? baseline : undefined;
    return binding ? [{ entry, binding }] : [];
  });
}

function profileOf(frameworkId: string): FrameworkRichProfile {
  return FRAMEWORK_PROFILES[frameworkId] ?? FRAMEWORK_PROFILES['FW-CDS-UI'];
}

/* ============================================================================
 * 1:1 真实源码特征渲染的系统外壳实时快照（让人类一眼分辨 MAP / CDS / LLMGW！）
 * ============================================================================ */
function LiveSystemShellSnapshot({
  profile,
  compact,
}: {
  profile: FrameworkRichProfile;
  compact?: boolean;
}) {
  const p = profile.livePreview;
  return (
    <div className="fw2-shell-mockup" data-sys={profile.systemKey} aria-label={`${profile.systemName} 实时外壳快照`}>
      <div className="fw2-mockup-frame" style={compact ? { minHeight: '158px' } : undefined}>
        <aside className="fw2-mockup-rail" aria-label="全局导航示意">
          <div style={{ fontWeight: 700, padding: '2px 6px', color: p.accentHex }}>{profile.systemKey.toUpperCase()}</div>
          {p.railItems.slice(0, compact ? 5 : 7).map((item, idx) => (
            <div key={item} className="fw2-mockup-nav-item" data-active={idx === 1 || undefined}>
              {item}
            </div>
          ))}
        </aside>
        <div className="fw2-mockup-body">
          <div className="fw2-mockup-topbar">
            <strong style={{ fontSize: '12px' }}>01/02 {p.topBarBreadcrumb}</strong>
            <div className="fw2-btn-row">
              {!compact &&
                p.topBarPills.slice(0, 2).map(pill => (
                  <span key={pill} style={{ fontSize: '12px', opacity: 0.78, padding: '1px 6px', borderRadius: '5px', background: 'rgba(128,128,128,0.14)' }}>
                    {pill}
                  </span>
                ))}
              <span className="fw2-mockup-cta" style={{ backgroundColor: p.accentHex }}>
                {p.primaryCta}
              </span>
            </div>
          </div>
          <div className="fw2-mockup-rows">
            {p.workspaceRows.slice(0, compact ? 2 : 3).map(row => (
              <div key={row.title} className="fw2-mockup-row">
                <div style={{ minWidth: 0 }}>
                  <div style={{ fontWeight: 600 }}>{row.title}</div>
                  {!compact && <div style={{ opacity: 0.68 }}>{row.meta}</div>}
                </div>
                <span className="fw2-stag" data-tone={row.tone}>
                  {row.status}
                </span>
              </div>
            ))}
          </div>
        </div>
      </div>
    </div>
  );
}

/* ============================================================================
 * 画板上方三段式便签导读卡（定义 / 怎么做到 / 越界代价与门禁）
 * ============================================================================ */
function StickyArtboardBriefCard({ brief }: { brief: ArtboardStickyBrief }) {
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
 * 系统外层约束机制弹窗：显式展示「当前是什么约束（如【宽松】）」并支持实时切换
 * ============================================================================ */
function MetaGovernanceDialog({
  open,
  activeTier,
  onChangeActiveTier,
  onClose,
}: {
  open: boolean;
  activeTier: GovernanceTierId;
  onChangeActiveTier: (next: GovernanceTierId) => void;
  onClose: () => void;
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

        {/* 显式展示当前生效约束 + 实时切换器 */}
        <div className="fw2-current-tier-banner" data-testid="current-constraint-banner">
          <div style={{ display: 'grid', gap: '3px' }}>
            <div className="fw2-btn-row">
              <strong>当前工作区生效约束：【{currentSpec.name}】</strong>
              <GovernanceTierBadge tier={currentSpec.id} />
            </div>
            <span className="dw-muted" style={{ fontSize: '12.5px' }}>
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
 * 画板 00（框架首页）：实时基准截图 + 01–05 外壳重要元素硬约定 + 初衷边界 + Agent 机器契约
 * ============================================================================ */
function Artboard00Home({
  profile,
  showAgentFirst,
  standalone,
}: {
  profile: FrameworkRichProfile;
  showAgentFirst?: boolean;
  standalone?: boolean;
}) {
  const [copiedCli, setCopiedCli] = useState(false);
  const manifest = profile.agentManifest;

  const copyScaffold = () => {
    setCopiedCli(true);
    try {
      void navigator.clipboard?.writeText(manifest.scaffoldCli);
    } catch {
      /* sandbox fallback */
    }
  };

  return (
    <div className="fw2-paper" data-fw-screen={standalone ? 'overview' : undefined}>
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
        <h2 className="fw2-sheet-title">{profile.displayTitle} · 实时概览与外壳约定</h2>
        <p className="fw2-sheet-lead">
          <strong>3 秒辨识特征：</strong>
          {profile.humanRecognitionOneLiner}。本页既是人类一眼认出系统骨架的视觉首页，也是智能体落稿前必读的外壳挂载契约。
        </p>
      </header>

      {/* 智能体接入契约盒（当开启 Agent 优先或常规置于首页第 2/3 段，始终清晰可读） */}
      {showAgentFirst && (
        <section className="fw2-agent-box" aria-label="智能体机器接入契约" data-testid="agent-manifest-card">
          <div className="fw2-btn-row" style={{ justifyContent: 'space-between' }}>
            <strong>
              <Bot size={15} style={{ display: 'inline', verticalAlign: '-2px', marginRight: '6px' }} />
              Agent 机器可读契约（{manifest.frameworkId} v{manifest.version}）
            </strong>
            <span className="fw2-chip" data-ok="true">
              shellMarker: {manifest.shellMarker}
            </span>
          </div>
          <dl className="fw2-field-dl">
            <dt>正式模块</dt>
            <dd>
              <code>{manifest.repoModule}</code> · 壳组件 <code>{manifest.shellComponent}</code>
            </dd>
            <dt>唯一令牌源</dt>
            <dd>
              <code>{manifest.tokensSource}</code>
            </dd>
            <dt>权威规则源</dt>
            <dd>
              <code>{manifest.rulesSource}</code>
            </dd>
            <dt>自动门禁</dt>
            <dd>{manifest.hardGates.join('；')}</dd>
          </dl>
          <div className="fw2-agent-cli">
            <code>{manifest.scaffoldCli}</code>
            <button type="button" className="ep-button" onClick={copyScaffold}>
              <Copy size={13} />
              {copiedCli ? '已复制口令' : '复制 Agent 脚手架'}
            </button>
          </div>
        </section>
      )}

      {/* 1. 实时更新的系统基准截图墙 + 1:1 真实外壳快照 */}
      <section className="fw2-sec" aria-label="实时更新的系统基准画面截图">
        <div className="fw2-sec-heading-stack">
          <h3 className="fw2-sec-title">实时画面截图（随主干构建自动刷新）</h3>
          <p className="fw2-sec-sub">{profile.livePreview.workspaceHeadline}</p>
        </div>

        <LiveSystemShellSnapshot profile={profile} />

        {profile.id === 'FW-CDS-UI' && (
          <div className="fw2-shots-hero-grid" aria-label="正式壳体实拍图集">
            {CDS_LIVE_SHOTS.map(shot => (
              <article key={shot.id} className="fw2-live-shot-card">
                <div className="fw2-live-shot-img-wrap">
                  <img src={shot.uri} alt={shot.alt} />
                </div>
                <div className="fw2-live-shot-meta">
                  <strong>{shot.title}（实拍）</strong>
                  <small>{shot.sub}</small>
                </div>
              </article>
            ))}
          </div>
        )}
      </section>

      {/* 2. 核心外壳与重要元素硬约定（导航、顶部菜单、分区切换、主内容面、移动壳） */}
      <section className="fw2-sec" aria-label="核心外壳与重要元素约定">
        <div className="fw2-sec-heading-stack">
          <h3 className="fw2-sec-title">重要元素硬约定（全局导航 · 顶部菜单 · 视图切换 · 主内容面 · 移动壳）</h3>
          <p className="fw2-sec-sub">任何新页面或设计原型只准在 04 主内容面内创作，01–03 与 05 必须原样复用系统公共壳。</p>
        </div>
        <div className="fw2-anatomy-list">
          {profile.shellConventions.map(item => (
            <article key={item.pin} className="fw2-anatomy-card">
              <span className="fw2-pin-badge">{item.pin}</span>
              <div style={{ display: 'grid', gap: '4px', minWidth: 0 }}>
                <div className="fw2-btn-row" style={{ justifyContent: 'space-between' }}>
                  <strong>{item.element}</strong>
                  <code style={{ fontSize: '12px' }} className="dw-muted">
                    {item.selectorOrFile}
                  </code>
                </div>
                <div style={{ fontSize: '12.5px' }}>{item.spec}</div>
                <div style={{ fontSize: '12px', color: 'var(--dw-bad-ink)' }}>禁止：{item.forbidden}</div>
              </div>
            </article>
          ))}
        </div>
      </section>

      {/* 3. 继承自现行框架的「设计初衷与适用边界（Charter）」 */}
      <section className="fw2-sec" aria-label="框架初衷与适用范围">
        <h3 className="fw2-sec-title">设计初衷与系统边界（Charter）</h3>
        <div className="fw2-clean-table-wrap">
          <table className="fw2-clean-table">
            <tbody>
              <tr>
                <td className="fw2-kv-key">设计初衷</td>
                <td>{profile.charterSummary.intent}</td>
              </tr>
              <tr>
                <td className="fw2-kv-key">适用范围</td>
                <td>
                  {profile.charterSummary.scopeText}（维护：{profile.charterSummary.owner}）
                </td>
              </tr>
              <tr>
                <td className="fw2-kv-key">解决什么</td>
                <td>{profile.charterSummary.problems.join('；')}</td>
              </tr>
              <tr>
                <td className="fw2-kv-key">不解决什么</td>
                <td className="dw-muted">{profile.charterSummary.nonGoals.join('；')}</td>
              </tr>
            </tbody>
          </table>
        </div>
      </section>

      {/* 4. 默认底部的智能体接入契约 */}
      {!showAgentFirst && (
        <section className="fw2-agent-box" aria-label="智能体机器接入契约" data-testid="agent-manifest-card">
          <div className="fw2-btn-row" style={{ justifyContent: 'space-between' }}>
            <strong>
              <Bot size={15} style={{ display: 'inline', verticalAlign: '-2px', marginRight: '6px' }} />
              给智能体的接入契约（{manifest.frameworkId} v{manifest.version}）
            </strong>
            <span className="fw2-chip" data-ok="true">
              壳标记: {manifest.shellMarker}
            </span>
          </div>
          <dl className="fw2-field-dl">
            <dt>源码与壳体</dt>
            <dd>
              <code>{manifest.repoModule}</code> · <code>{manifest.shellComponent}</code>
            </dd>
            <dt>唯一令牌源</dt>
            <dd>
              <code>{manifest.tokensSource}</code>
            </dd>
            <dt>权威规则源</dt>
            <dd>
              <code>{manifest.rulesSource}</code>
            </dd>
            <dt>门禁硬判据</dt>
            <dd>{manifest.hardGates.join('；')}</dd>
          </dl>
          <div className="fw2-agent-cli">
            <code>{manifest.scaffoldCli}</code>
            <button type="button" className="ep-button" onClick={copyScaffold}>
              <Copy size={13} />
              {copiedCli ? '已复制口令' : '复制 Agent 脚手架'}
            </button>
          </div>
        </section>
      )}
    </div>
  );
}

/* ============================================================================
 * 画板 01：交互原则与信息架构（10 大板块全集）
 * ============================================================================ */
function Artboard01Principles({
  profile,
  standalone,
}: {
  profile: FrameworkRichProfile;
  standalone?: boolean;
}) {
  return (
    <div className="fw2-paper" data-fw-screen={standalone ? 'principles' : undefined}>
      <header className="fw2-sheet-hero">
        <div className="fw2-sheet-eyebrow-row">
          <span className="fw2-eyebrow-pill">{profile.eyebrow00}</span>
          <span className="fw2-chip">{profile.targetEnv}</span>
        </div>
        <h2 className="fw2-sheet-title">交互原则与信息架构</h2>
        <p className="fw2-sheet-lead">{profile.summary00}</p>
      </header>

      <section className="fw2-sec" aria-label="核心交互原则">
        <div className="fw2-principles-grid">
          {profile.principles.map(item => (
            <article key={item.no} className="fw2-pcard">
              <div className="fw2-pcard-head">
                <span className="fw2-pcard-no">{item.no}</span>
                <strong>{item.title}</strong>
              </div>
              <p>{item.body}</p>
              <small>{item.ref}</small>
            </article>
          ))}
        </div>
      </section>

      <section className="fw2-sec" aria-label="核心主流程">
        <h3 className="fw2-sec-title">{profile.flowTitle}</h3>
        <div className="fw2-flow-chain">
          {profile.flowSteps.map((st, idx) => (
            <div key={st.step} style={{ display: 'inline-flex', alignItems: 'center', gap: '6px' }}>
              <div className="fw2-flow-node" data-highlight={st.highlight ? 'true' : undefined}>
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
                  <th scope="col">原规则 / 历史痛点</th>
                  <th scope="col">本框架方案</th>
                </tr>
              </thead>
              <tbody>
                {profile.adjustments.map(row => (
                  <tr key={row.no}>
                    <td className="dw-muted">
                      {row.no} {row.before}
                    </td>
                    <td>
                      <strong>{row.after}</strong>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
          <p className="fw2-footnote">{profile.adjustmentsFootnote}</p>
        </section>
      </div>

      <section className="fw2-sec" aria-label="系统术语与界面用语对照">
        <div className="fw2-sec-heading-stack">
          <h3 className="fw2-sec-title">用语对照：系统术语 → 界面用语</h3>
          <p className="fw2-sec-sub">界面只出现中间一列的人话说法；底层接口字段与枚举值保持不变。</p>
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

      <section className="fw2-sec" aria-label="可读性底线">
        <h3 className="fw2-sec-title">可读性底线（所有页面必须满足）</h3>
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

      <section className="fw2-sec" aria-label="工作台统一入口契约">
        <div className="fw2-sec-heading-stack">
          <h3 className="fw2-sec-title">{profile.workbenchTitle}</h3>
          <p className="fw2-sec-sub">{profile.workbenchSubtitle}</p>
        </div>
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

      <section className="fw2-sec" aria-label="提醒不重复规则">
        <h3 className="fw2-sec-title">提醒规则：同一件事只提醒一次</h3>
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

      <section className="fw2-sec" aria-label="开发实现统一交互约定">
        <h3 className="fw2-sec-title">{profile.conventionsTitle}</h3>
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

      <section className="fw2-sec" aria-label="特定场景关怀增强模式">
        <div className="fw2-sec-heading-stack">
          <h3 className="fw2-sec-title">{profile.specialModeTitle}</h3>
          <p className="fw2-sec-sub">{profile.specialModeSubtitle}</p>
        </div>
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
  standalone,
}: {
  profile: FrameworkRichProfile;
  standalone?: boolean;
}) {
  const [swatchMode, setSwatchMode] = useState<'dual' | 'light' | 'dark'>('light');
  const [copiedToken, setCopiedToken] = useState('');

  const handleCopy = (cssVar: string) => {
    setCopiedToken(cssVar);
    try {
      void navigator.clipboard?.writeText(`var(${cssVar})`);
    } catch {
      /* sandbox fallback */
    }
  };

  return (
    <div className="fw2-paper" data-fw-screen={standalone ? 'tokens' : undefined}>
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
                onClick={() => setSwatchMode('light')}
              >
                浅色
              </button>
              <button
                type="button"
                data-testid="swatch-mode-dark"
                aria-pressed={swatchMode === 'dark'}
                onClick={() => setSwatchMode('dark')}
              >
                深色
              </button>
              <button type="button" aria-pressed={swatchMode === 'dual'} onClick={() => setSwatchMode('dual')}>
                双色并排
              </button>
            </div>
          </div>
        </div>
        <h2 className="fw2-sheet-title">{profile.displayTitle} · 设计规范</h2>
        <p className="fw2-sheet-lead">{profile.summary01}</p>
      </header>

      <div className="fw2-spec-columns">
        <div className="fw2-spec-col">
          <section className="fw2-sec" aria-label="颜色体系">
            <div className="fw2-sec-head">
              <h3 className="fw2-sec-title">颜色</h3>
              <span className="fw2-sec-sub">点击色块复制根变量</span>
            </div>
            <SwatchGroup title="主色" items={profile.palettes.primary} mode={swatchMode} onCopy={handleCopy} />
            <SwatchGroup title="中性色" items={profile.palettes.neutral} mode={swatchMode} onCopy={handleCopy} />
            <SwatchGroup title="语义色（实色 / 浅底）" items={profile.palettes.semantic} mode={swatchMode} onCopy={handleCopy} />
            <SwatchGroup title="专用色" items={profile.palettes.dedicated} mode={swatchMode} onCopy={handleCopy} />
          </section>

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
                <Layers size={26} />
                <i className="fw2-brand-dot" style={{ backgroundColor: profile.livePreview.accentHex }} />
              </span>
              <span className="fw2-brand-box" data-size="md" aria-label="导航栏方标">
                <Layers size={20} />
                <i className="fw2-brand-dot" style={{ backgroundColor: profile.livePreview.accentHex }} />
              </span>
              <span className="fw2-brand-box" data-size="round" aria-label="圆形头像标">
                <Layers size={18} />
              </span>
            </div>
            <p className="fw2-sec-sub">{profile.brandNote}</p>
          </section>
        </div>

        <div className="fw2-spec-col">
          <section className="fw2-sec" aria-label="字号与排版层级">
            <h3 className="fw2-sec-title">字号层级</h3>
            <div className="fw2-clean-table-wrap">
              <table className="fw2-clean-table">
                <tbody>
                  {profile.typeScale.map(row => (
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
                            style={{ fontSize: `${Math.min(26, Math.max(12, row.px))}px`, fontWeight: row.weight, lineHeight: 1.25 }}
                          >
                            {row.sample}
                          </span>
                        )}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
            <p className="fw2-footnote">{profile.typeFootnote}</p>
          </section>

          <section className="fw2-sec" aria-label="间距阶梯">
            <h3 className="fw2-sec-title">间距</h3>
            <div className="fw2-space-row">
              {profile.spacingScale.map(sp => (
                <div key={sp} className="fw2-space-item">
                  <span className="fw2-space-box" style={{ width: `${Math.max(10, sp * 1.1)}px`, height: `${Math.max(10, sp * 1.1)}px` }} />
                  <span className="fw2-mono dw-muted" style={{ fontSize: '12px' }}>
                    {sp}
                  </span>
                </div>
              ))}
            </div>
            <p className="fw2-sec-sub">{profile.spacingRule}</p>
          </section>

          <section className="fw2-sec" aria-label="圆角规格">
            <h3 className="fw2-sec-title">圆角</h3>
            <div className="fw2-radii-row">
              {profile.radii.map(r => (
                <div key={r.px} className="fw2-radius-item">
                  <span className="fw2-radius-box" style={{ borderRadius: `${r.radius}px` }} />
                  <strong style={{ fontSize: '12.5px' }}>{r.px}</strong>
                  <small className="dw-muted" style={{ fontSize: '12px' }}>
                    {r.target}
                  </small>
                </div>
              ))}
            </div>
          </section>

          <section className="fw2-sec" aria-label="阴影与抬升层级">
            <h3 className="fw2-sec-title">表面与阴影</h3>
            <div className="fw2-elev-stage">
              {profile.elevations.map(el => (
                <div key={el.name} className="fw2-elev-demo" data-kind={el.kind}>
                  <strong style={{ fontSize: '12px' }}>{el.name}</strong>
                  <small className="dw-muted" style={{ fontSize: '12px' }}>
                    {el.spec}
                  </small>
                </div>
              ))}
            </div>
          </section>

          <section className="fw2-sec" aria-label="32枚线性图标规范">
            <div className="fw2-sec-heading-stack">
              <h3 className="fw2-sec-title">图标（32 枚标准语义集）</h3>
              <p className="fw2-sec-sub">Lucide 线性图标，描边 1.8px，颜色跟随文字，全仓零 Emoji。</p>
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

          <section className="fw2-sec" aria-label="底层代码组件对应表">
            <h3 className="fw2-sec-title">{profile.codeMapTitle}</h3>
            <div className="fw2-clean-table-wrap">
              <table className="fw2-clean-table">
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
        </div>
      </div>
    </div>
  );
}

/* ============================================================================
 * 画板 03：标准组件活标本（14 类全量可交互 DOM 标本）
 * ============================================================================ */
type CompCategory = 'all' | 'action' | 'card' | 'form' | 'feedback';

function Artboard03Components({
  profile,
  standalone,
}: {
  profile: FrameworkRichProfile;
  standalone?: boolean;
}) {
  const [cat, setCat] = useState<CompCategory>('all');
  const [scanMode, setScanMode] = useState<'outer' | 'pair'>('outer');
  const [destructMode, setDestructMode] = useState<'keep' | 'void'>('void');
  const [qty, setQty] = useState(11800);
  const [density, setDensity] = useState<'compact' | 'standard' | 'loose'>('standard');
  const [activeFilter, setActiveFilter] = useState<'signed' | 'all'>('signed');
  const [photos, setPhotos] = useState<string[]>(['证据 01', '证据 02']);

  const show = (c: Exclude<CompCategory, 'all'>) => cat === 'all' || cat === c;

  return (
    <div className="fw2-paper" data-fw-screen={standalone ? 'components' : undefined}>
      <header className="fw2-sheet-hero">
        <div className="fw2-sheet-eyebrow-row">
          <span className="fw2-eyebrow-pill">{profile.eyebrow02}</span>
          <div className="fw2-seg" role="group" aria-label="组件分类筛选">
            <button type="button" aria-pressed={cat === 'all'} onClick={() => setCat('all')}>
              全部 (14)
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
        <h2 className="fw2-sheet-title">组件</h2>
        <p className="fw2-sheet-lead">
          14 类核心组件全部由真实 DOM 与根令牌实时渲染，支持直接点击操作单选卡片、数量步进器、证据增删与筛选栏。
        </p>
      </header>

      <div className="fw2-comp-grid">
        {show('action') && (
          <article className="fw2-comp-card">
            <div className="fw2-comp-head">
              <h3>
                按钮 <code>Button</code>
              </h3>
              <small>主 / 次 / 危险 / 文字，四级严格分工</small>
            </div>
            <div className="fw2-comp-stage">
              <div className="fw2-btn-row">
                <button type="button" className="ep-button ep-button--primary">
                  确认签收
                </button>
                <button type="button" className="ep-button">
                  调减复核
                </button>
                <button type="button" className="ep-button fw2-btn-danger-solid">
                  拒绝退回
                </button>
              </div>
              <div className="fw2-btn-row">
                <button type="button" className="ep-button fw2-btn-danger-outline">
                  退回修改
                </button>
                <button type="button" className="ep-button" disabled>
                  等待前序
                </button>
                <button type="button" className="ep-link">
                  查看明细
                </button>
              </div>
              <table className="fw2-clean-table" style={{ fontSize: '12px' }}>
                <tbody>
                  <tr>
                    <td>
                      <strong>主 Primary</strong>
                    </td>
                    <td className="dw-muted">每屏最多 1 个；当前唯一推进动作</td>
                  </tr>
                  <tr>
                    <td>
                      <strong>次 Secondary</strong>
                    </td>
                    <td className="dw-muted">继续核验、关闭差异等辅助操作</td>
                  </tr>
                  <tr>
                    <td>
                      <strong>危险 Danger</strong>
                    </td>
                    <td className="dw-muted">实底仅限不可逆最终确认提交</td>
                  </tr>
                  <tr>
                    <td>
                      <strong>文字 Text</strong>
                    </td>
                    <td className="dw-muted">展开、查看明细、清除筛选</td>
                  </tr>
                </tbody>
              </table>
            </div>
            <p className="fw2-comp-rule">桌面高 32–34px / 移动高 44（底栏 48）· 无权限动作由服务端控制不渲染。</p>
          </article>
        )}

        {show('card') && (
          <article className="fw2-comp-card">
            <div className="fw2-comp-head">
              <h3>
                业务单据卡片 <code>ObjectCard</code>
              </h3>
              <small>常规 / 双行长标题 / 已完结三态</small>
            </div>
            <div className="fw2-comp-stage">
              <div className="fw2-mini-obj">
                <div className="fw2-mini-obj-top">
                  <strong>500ml 瓶标（正标）· 账号鉴权底座</strong>
                  <span className="fw2-stag" data-tone="info">
                    待评审
                  </span>
                </div>
                <div className="fw2-mini-obj-mid">
                  <span className="fw2-mini-metric">12,000 张</span>
                  <span className="dw-muted">尚未走查 ›</span>
                </div>
              </div>
              <div className="fw2-mini-obj">
                <div className="fw2-mini-obj-top">
                  <strong>礼盒外箱（大号 · 双层瓦楞 · 长标题双行自然换行绝不硬截断）</strong>
                  <span className="fw2-stag" data-tone="active">
                    正在实施
                  </span>
                </div>
                <div className="fw2-mini-obj-mid">
                  <span className="fw2-mini-metric">8,000 张</span>
                  <span className="dw-muted">已核验 · 待决定 ›</span>
                </div>
              </div>
              <div className="fw2-mini-obj">
                <div className="fw2-mini-obj-top">
                  <strong>三大系统框架全景工作台 V3</strong>
                  <span className="fw2-stag" data-tone="ok">
                    已签收
                  </span>
                </div>
                <div className="fw2-mini-obj-mid">
                  <span className="fw2-mini-metric">52 项</span>
                  <span className="dw-muted">实核 52 项 ›</span>
                </div>
              </div>
            </div>
            <p className="fw2-comp-rule">整卡可点，内部不堆零碎小按钮；右侧写明当前卡在哪一步。</p>
          </article>
        )}

        {show('card') && (
          <article className="fw2-comp-card">
            <div className="fw2-comp-head">
              <h3>
                详情摘要卡 · 下一步卡 <code>NextStepCard</code>
              </h3>
              <small>双指标并排对照 + 唯一行动引导</small>
            </div>
            <div className="fw2-comp-stage">
              <div className="fw2-mini-obj" style={{ gap: '8px' }}>
                <div className="fw2-mini-obj-top">
                  <span className="fw2-stag" data-tone="info">
                    待评审
                  </span>
                  <code className="fw2-mono dw-muted" style={{ fontSize: '12px' }}>
                    DSN-18841FB8
                  </code>
                </div>
                <strong>MAP · CDS · LLMGW 框架体系 V3</strong>
                <div className="fw2-summary-pair">
                  <div>
                    <div className="dw-muted" style={{ fontSize: '12px' }}>
                      计划检查项
                    </div>
                    <span className="fw2-mini-metric">12,000 张</span>
                  </div>
                  <div>
                    <div className="dw-muted" style={{ fontSize: '12px' }}>
                      本批已回传
                    </div>
                    <span className="fw2-mini-metric">11,800 张</span>
                  </div>
                </div>
              </div>
              <div className="fw2-next-card">
                <small>下一步</small>
                <strong>四视口状态走查</strong>
                <span className="dw-muted" style={{ fontSize: '12px' }}>
                  至少跑通 6 个交互场景，通过后即可定为实施基线。
                </span>
              </div>
            </div>
            <p className="fw2-comp-rule">下一步卡主色左竖标 + 人话动作 + 原因，标题与主按钮严格同名。</p>
          </article>
        )}

        {show('card') && (
          <article className="fw2-comp-card">
            <div className="fw2-comp-head">
              <h3>
                字段行 <code>FieldRow</code>
              </h3>
              <small>长文本与完整路径左对齐折行</small>
            </div>
            <div className="fw2-comp-stage">
              <dl className="fw2-field-dl">
                <dt>所属系统</dt>
                <dd>{profile.systemName}</dd>
                <dt>令牌源</dt>
                <dd className="fw2-mono">{profile.agentManifest.tokensSource}</dd>
                <dt>来源提交</dt>
                <dd className="fw2-mono">20fd404f · Git 已核验</dd>
                <dt>长归属项</dt>
                <dd>支持多行自然折行展示完整路径与分厂名称，绝不做右对齐单行省略号截断。</dd>
              </dl>
            </div>
            <p className="fw2-comp-rule">字段名固定左对齐；值左对齐自然换行，标识码用等宽字体。</p>
          </article>
        )}

        {show('feedback') && (
          <article className="fw2-comp-card">
            <div className="fw2-comp-head">
              <h3>
                状态标签 <code>StatusTag</code>
              </h3>
              <small>单一映射表输出，双维度正交并列</small>
            </div>
            <div className="fw2-comp-stage">
              <div className="fw2-btn-row">
                <span className="fw2-stag" data-tone="info">
                  待评审
                </span>
                <span className="fw2-stag" data-tone="active">
                  正在实施
                </span>
                <span className="fw2-stag" data-tone="ok">
                  已签收
                </span>
                <span className="fw2-stag" data-tone="danger-soft">
                  未通过
                </span>
                <span className="fw2-stag" data-tone="danger-solid">
                  阻断异常
                </span>
              </div>
              <div className="fw2-btn-row">
                <span className="fw2-stag" data-tone="warn">
                  待补证据
                </span>
                <span className="fw2-stag" data-tone="ok">
                  已处理
                </span>
                <span className="fw2-stag" data-tone="muted">
                  已关闭
                </span>
              </div>
              <div className="fw2-btn-row">
                <GovernanceTierBadge tier="strict" />
                <GovernanceTierBadge tier="standard" />
                <GovernanceTierBadge tier="loose" />
              </div>
            </div>
            <p className="fw2-comp-rule">高 22px · 12px/600 · 浅底深墨字双主题对比度 &gt;= 5:1；实心红底仅限阻断异常。</p>
          </article>
        )}

        {show('feedback') && (
          <article className="fw2-comp-card">
            <div className="fw2-comp-head">
              <h3>
                提示条 <code>NoticeBar</code>
              </h3>
              <small>信息 / 警告 / 危险三级</small>
            </div>
            <div className="fw2-comp-stage">
              <div className="fw2-notice" data-tone="info">
                <Info aria-hidden="true" />
                <span>跑通 6 个交接场景后自动解锁基线签收。</span>
              </div>
              <div className="fw2-notice" data-tone="warn">
                <AlertTriangle aria-hidden="true" />
                <span>检测到 1 项模块专属增补组件，请确认增补说明。</span>
              </div>
              <div className="fw2-notice" data-tone="danger">
                <AlertOctagon aria-hidden="true" />
                <span>确认后将作废剩余未回传批次记录，不可恢复。</span>
              </div>
            </div>
            <p className="fw2-comp-rule">同一屏最多 1 条常驻提示条；严禁在页头叠放多条彩色横幅。</p>
          </article>
        )}

        {show('form') && (
          <article className="fw2-comp-card">
            <div className="fw2-comp-head">
              <h3>
                选项卡片 <code>OptionCards</code>
              </h3>
              <small>替代 2–5 项下拉框，破坏性后果标红</small>
            </div>
            <div className="fw2-comp-stage">
              <div className="fw2-opt-list" role="radiogroup" aria-label="核验方式选择">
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
                    <strong>只核主画面（只扫外码）</strong>
                    <small>1 个主路由算 1 屏，快速完成冒烟核验</small>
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
                    <strong>主画面 + 弹层配对核验（外码 + 内码）</strong>
                    <small>先核主屏，再点开模态框逐一配对取证</small>
                  </span>
                </button>
              </div>
              <div className="fw2-opt-pair" role="radiogroup" aria-label="破坏性后果选择">
                <button
                  type="button"
                  role="radio"
                  className="fw2-opt-card"
                  aria-checked={destructMode === 'keep'}
                  onClick={() => setDestructMode('keep')}
                >
                  <span className="fw2-opt-dot" />
                  <span className="fw2-opt-body">
                    <strong>不会，核完还能用</strong>
                    <small>原基线继续保留</small>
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
                    <strong>会作废，不能再用</strong>
                    <small>旧候选码永久作废</small>
                  </span>
                </button>
              </div>
            </div>
            <p className="fw2-comp-rule">写成现场能对上号的「动作 + 后果」，不可逆分支选中亮红框。</p>
          </article>
        )}

        {show('form') && (
          <article className="fw2-comp-card">
            <div className="fw2-comp-head">
              <h3>
                数量步进器 <code>QuantityStepper</code>
              </h3>
              <small>直接键入 + 上下限自动置灰</small>
            </div>
            <div className="fw2-comp-stage">
              <div className="fw2-stepper" aria-label="数量步进器标本">
                <button type="button" aria-label="减少数量" disabled={qty <= 11600} onClick={() => setQty(v => Math.max(11600, v - 100))}>
                  <Minus size={16} />
                </button>
                <strong className="fw2-mono" data-testid="demo-stepper-value">
                  {qty.toLocaleString('zh-CN')}
                </strong>
                <button
                  type="button"
                  data-testid="demo-stepper-plus"
                  aria-label="增加数量"
                  disabled={qty >= 12000}
                  onClick={() => setQty(v => Math.min(12000, v + 100))}
                >
                  <Plus size={16} />
                </button>
              </div>
            </div>
            <p className="fw2-comp-rule">高 44px；触达上限（12,000）或下限时对应按钮自动置灰防越界。</p>
          </article>
        )}

        {show('action') && (
          <article className="fw2-comp-card">
            <div className="fw2-comp-head">
              <h3>
                受控动作栏 <code>ActionBar</code>
              </h3>
              <small>单主动作 / 次+主并排 / 带汇总确认三态</small>
            </div>
            <div className="fw2-comp-stage">
              <div className="fw2-mini-obj">
                <button type="button" className="ep-button ep-button--primary" style={{ width: '100%', justifyContent: 'center' }}>
                  开始全屏走查
                </button>
              </div>
              <div className="fw2-mini-obj" style={{ display: 'grid', gridTemplateColumns: '1fr 1.5fr', gap: '8px' }}>
                <button type="button" className="ep-button" style={{ justifyContent: 'center' }}>
                  继续取证
                </button>
                <button type="button" className="ep-button ep-button--primary" style={{ justifyContent: 'center' }}>
                  作出决定
                </button>
              </div>
              <div className="fw2-mini-obj">
                <div className="fw2-mini-obj-mid" style={{ fontSize: '12px' }}>
                  <span className="dw-muted">确认后保存实核数</span>
                  <strong className="fw2-mono">11,800 张</strong>
                </div>
                <button type="button" className="ep-button ep-button--primary" style={{ width: '100%', justifyContent: 'center' }}>
                  确认签收
                </button>
              </div>
            </div>
            <p className="fw2-comp-rule">严格按服务端 actions 允许集渲染，为空时整条底栏不出现。</p>
          </article>
        )}

        {show('feedback') && (
          <article className="fw2-comp-card">
            <div className="fw2-comp-head">
              <h3>
                抽屉与确认弹窗 <code>BottomSheet & Dialog</code>
              </h3>
              <small>固定标题 + 独立滚动区 + 首屏固定底栏</small>
            </div>
            <div className="fw2-comp-stage">
              <div className="fw2-sheet-mini">
                <div className="fw2-sheet-mini-head">
                  <span>拒绝签收并退回</span>
                  <span className="dw-muted" aria-hidden="true">
                    ×
                  </span>
                </div>
                <div className="fw2-sheet-mini-scroll">内容区 · 独立纵向滚动</div>
                <div className="fw2-sheet-mini-foot">
                  <button type="button" className="ep-button fw2-btn-danger-solid" style={{ width: '100%', justifyContent: 'center' }}>
                    确认拒绝签收
                  </button>
                </div>
              </div>
            </div>
            <p className="fw2-comp-rule">最大高度不超过屏高减 52px；提交底栏固定，确保按钮永远在首屏内。</p>
          </article>
        )}

        {show('form') && (
          <article className="fw2-comp-card">
            <div className="fw2-comp-head">
              <h3>
                筛选与排序栏 <code>FilterBar</code>
              </h3>
              <small>选中值主色高亮 + 一键清除</small>
            </div>
            <div className="fw2-comp-stage">
              <div className="fw2-btn-row" style={{ justifyContent: 'space-between' }}>
                <div className="fw2-btn-row">
                  <button
                    type="button"
                    className="ep-button"
                    style={activeFilter === 'signed' ? { borderColor: 'hsl(var(--primary))', color: 'var(--dw-link-ink)' } : undefined}
                    onClick={() => setActiveFilter(curr => (curr === 'signed' ? 'all' : 'signed'))}
                  >
                    {activeFilter === 'signed' ? '已签收' : '全部状态'} <ChevronDown size={13} />
                  </button>
                  <button type="button" className="ep-button">
                    时间 <ChevronDown size={13} />
                  </button>
                </div>
                <button type="button" className="ep-button" aria-label="切换排序">
                  <ArrowUpDown size={14} />
                </button>
              </div>
              {activeFilter === 'signed' && (
                <div className="fw2-btn-row">
                  <span className="fw2-chip">已筛选：已签收</span>
                  <button type="button" className="ep-link" onClick={() => setActiveFilter('all')}>
                    清除筛选
                  </button>
                </div>
              )}
            </div>
            <p className="fw2-comp-rule">同屏条件 &lt;= 4 项，低频项收进更多筛选；编号/名称统一走搜索框。</p>
          </article>
        )}

        {show('form') && (
          <article className="fw2-comp-card">
            <div className="fw2-comp-head">
              <h3>
                照片与证据上传 <code>EvidenceUploader</code>
              </h3>
              <small>实拍截图 / 现场照片（选填，可点击增删）</small>
            </div>
            <div className="fw2-comp-stage">
              <div className="fw2-upload-row">
                {photos.map(name => (
                  <div key={name} className="fw2-upload-thumb">
                    <span>{name}</span>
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
                {photos.length < 9 && (
                  <button
                    type="button"
                    className="fw2-upload-add"
                    onClick={() => setPhotos(prev => [...prev, `证据 0${prev.length + 1}`])}
                  >
                    <Camera size={15} />
                    <span>上传 {photos.length}/9</span>
                  </button>
                )}
              </div>
            </div>
            <p className="fw2-comp-rule">选填项注明「（选填）」；上传中不阻塞填表，单张失败支持原地重传。</p>
          </article>
        )}

        {show('feedback') && (
          <article className="fw2-comp-card">
            <div className="fw2-comp-head">
              <h3>
                流程进度条 <code>StepProgress</code>
              </h3>
              <small>初始 / 进行中 / 全完成三态对照</small>
            </div>
            <div className="fw2-comp-stage">
              <div className="fw2-step-rows">
                <div className="fw2-step-line">
                  <span className="fw2-step-dot" data-state="active">
                    1
                  </span>
                  <strong>取证</strong>
                  <span className="fw2-step-bar" />
                  <span className="fw2-step-dot">2</span>
                  <span className="dw-muted">决定</span>
                  <span className="fw2-step-bar" />
                  <span className="fw2-step-dot">3</span>
                  <span className="dw-muted">完成</span>
                </div>
                <div className="fw2-step-line">
                  <span className="fw2-step-dot" data-state="done">
                    ✓
                  </span>
                  <span className="dw-muted">取证</span>
                  <span className="fw2-step-bar" data-done="true" />
                  <span className="fw2-step-dot" data-state="active">
                    2
                  </span>
                  <strong>决定</strong>
                  <span className="fw2-step-bar" />
                  <span className="fw2-step-dot">3</span>
                  <span className="dw-muted">完成</span>
                </div>
                <div className="fw2-step-line">
                  <span className="fw2-step-dot" data-state="done">
                    ✓
                  </span>
                  <span className="dw-muted">取证</span>
                  <span className="fw2-step-bar" data-done="true" />
                  <span className="fw2-step-dot" data-state="done">
                    ✓
                  </span>
                  <span className="dw-muted">决定</span>
                  <span className="fw2-step-bar" data-done="true" />
                  <span className="fw2-step-dot" data-state="done">
                    ✓
                  </span>
                  <strong>完成</strong>
                </div>
              </div>
            </div>
            <p className="fw2-comp-rule">当前环节主色圆号高亮，已完结环节翻转为对勾与绿色连杆。</p>
          </article>
        )}

        {show('form') && (
          <article className="fw2-comp-card">
            <div className="fw2-comp-head">
              <h3>
                分段视图切换器 <code>SegmentedControl</code>
              </h3>
              <small>同级视图或全局尺度瞬时切换</small>
            </div>
            <div className="fw2-comp-stage">
              <div className="fw2-seg" role="group" aria-label="尺度分段切换标本">
                <button type="button" aria-pressed={density === 'compact'} onClick={() => setDensity('compact')}>
                  80% 紧凑
                </button>
                <button type="button" aria-pressed={density === 'standard'} onClick={() => setDensity('standard')}>
                  85% 标准
                </button>
                <button type="button" aria-pressed={density === 'loose'} onClick={() => setDensity('loose')}>
                  100% 舒展
                </button>
              </div>
              <small className="dw-muted">
                已选档位：{density === 'compact' ? '80% 高密运维档' : density === 'standard' ? '85% 标准工程档' : '100% 投屏关怀档'}
              </small>
            </div>
            <p className="fw2-comp-rule">凹陷槽底 + 抬升白块，2–4 个互斥视图单行瞬切无闪烁。</p>
          </article>
        )}
      </div>
    </div>
  );
}

/* ============================================================================
 * 画板 04：通用状态契约（10 种高拟真微缩屏幕）
 * ============================================================================ */
function Artboard04UniversalStates({ standalone }: { standalone?: boolean }) {
  return (
    <div className="fw2-paper" data-fw-screen={standalone ? 'states' : undefined}>
      <header className="fw2-sheet-hero">
        <div className="fw2-sheet-eyebrow-row">
          <span className="fw2-eyebrow-pill">PageState · ErrorDialog · 三大系统统一异常恢复契约</span>
          <span className="fw2-chip" data-ok="true">
            10 态全覆盖 · 零错误码裸露
          </span>
        </div>
        <h2 className="fw2-sheet-title">通用状态</h2>
        <p className="fw2-sheet-lead">
          所有页面共用同一套状态与异常弹窗语义：界面绝不裸露内部编码、英文枚举或 HTTP 状态码；409 并发冲突与超时结果不确定态只认服务端真实回执，严禁诱导重复提交。
        </p>
      </header>

      <div className="fw2-states-grid">
        <article className="fw2-state-col">
          <div className="fw2-state-caption">
            <strong>1. 加载中</strong>
            <small>同构骨架占位，超 2 秒必给阶段进度</small>
          </div>
          <div className="fw2-phone-viewport" style={{ padding: '12px', gap: '9px' }}>
            <div className="fw2-skel-card">
              <span className="fw2-skel-line" style={{ width: '62%' }} />
              <span className="fw2-skel-line" style={{ width: '40%' }} />
              <span className="fw2-skel-line" style={{ width: '82%' }} />
            </div>
            <div className="fw2-skel-card">
              <span className="fw2-skel-line" style={{ width: '54%' }} />
              <span className="fw2-skel-line" style={{ width: '75%' }} />
            </div>
            <div className="dw-muted" style={{ textAlign: 'center', fontSize: '12px', marginTop: 'auto' }}>
              正在同步最新状态...
            </div>
          </div>
        </article>

        <article className="fw2-state-col">
          <div className="fw2-state-caption">
            <strong>2. 空列表 · 无数据</strong>
            <small>说明何时产生数据，不放无效按钮</small>
          </div>
          <div className="fw2-phone-viewport">
            <div className="fw2-phone-center">
              <span className="fw2-state-icon-circle">
                <FileText size={18} />
              </span>
              <strong>暂无待审记录</strong>
              <p>成员发布新稿件或发起提议后，待处理项会自动汇总在此。</p>
            </div>
          </div>
        </article>

        <article className="fw2-state-col">
          <div className="fw2-state-caption">
            <strong>3. 空列表 · 筛选无结果</strong>
            <small>写明已应用条件数，提供一键重置</small>
          </div>
          <div className="fw2-phone-viewport">
            <div className="fw2-phone-center">
              <span className="fw2-state-icon-circle">
                <Search size={18} />
              </span>
              <strong>没有符合条件的条目</strong>
              <p>已应用 2 个筛选条件</p>
              <button type="button" className="ep-button">
                重置筛选
              </button>
            </div>
          </div>
        </article>

        <article className="fw2-state-col">
          <div className="fw2-state-caption">
            <strong>4. 加载失败</strong>
            <small>可原地重试；不抛 502 / ECONN 代码</small>
          </div>
          <div className="fw2-phone-viewport">
            <div className="fw2-phone-center">
              <span className="fw2-state-icon-circle" data-tone="danger">
                <WifiOff size={18} />
              </span>
              <strong>加载失败</strong>
              <p>网络连接不稳定，请检查后重试。</p>
              <button type="button" className="ep-button ep-button--primary">
                重新加载
              </button>
            </div>
          </div>
        </article>

        <article className="fw2-state-col">
          <div className="fw2-state-caption">
            <strong>5. 无权限</strong>
            <small>不暴露资源存在性，指向申请路径</small>
          </div>
          <div className="fw2-phone-viewport">
            <div className="fw2-phone-center">
              <span className="fw2-state-icon-circle">
                <Lock size={18} />
              </span>
              <strong>无权查看</strong>
              <p>当前身份暂无访问权限。如需开通，请联系项目管理员。</p>
              <button type="button" className="ep-button">
                返回列表
              </button>
            </div>
          </div>
        </article>

        <article className="fw2-state-col">
          <div className="fw2-state-caption">
            <strong>6. 内容已被他人更新</strong>
            <small>409 冲突：半透明遮罩 + 刷新重核</small>
          </div>
          <div className="fw2-phone-viewport">
            <div className="fw2-phone-scrim">
              <div className="fw2-phone-dialog">
                <RefreshCw size={20} style={{ color: 'var(--dw-info-ink)' }} />
                <strong>单据内容已更新</strong>
                <p>其他成员刚刚更新了此记录。请刷新后在最新基线上重新核对。</p>
                <button type="button" className="ep-button" style={{ width: '100%', justifyContent: 'center', marginTop: '4px' }}>
                  刷新并重新核对
                </button>
              </div>
            </div>
          </div>
        </article>

        <article className="fw2-state-col">
          <div className="fw2-state-caption">
            <strong>7. 提交结果不确定</strong>
            <small>超时 / 断连：锁死原按钮防重提</small>
          </div>
          <div className="fw2-phone-viewport" style={{ padding: '10px', justifyContent: 'space-between', gap: '10px' }}>
            <div style={{ display: 'grid', gap: '8px' }}>
              <div className="fw2-notice" data-tone="warn">
                <AlertTriangle aria-hidden="true" />
                <span>暂未确认是否提交成功，请刷新查看回执，勿重复提交。</span>
              </div>
              <div className="fw2-skel-card" style={{ fontSize: '12px' }}>
                <strong>确认签收 · 实核 11,800 张</strong>
                <span className="dw-muted">等待服务端回执确认</span>
              </div>
            </div>
            <div style={{ display: 'grid', gap: '6px' }}>
              <button type="button" className="ep-button ep-button--primary" style={{ width: '100%', justifyContent: 'center' }}>
                刷新核对回执
              </button>
              <button type="button" className="ep-button" disabled style={{ width: '100%', justifyContent: 'center' }}>
                确认签收
              </button>
            </div>
          </div>
        </article>

        <article className="fw2-state-col">
          <div className="fw2-state-caption">
            <strong>8. 单按钮错误弹窗</strong>
            <small>明确告知什么没保存、原有数据完好</small>
          </div>
          <div className="fw2-phone-viewport">
            <div className="fw2-phone-scrim">
              <div className="fw2-phone-dialog">
                <AlertTriangle size={20} style={{ color: 'var(--dw-bad-ink)' }} />
                <strong>附件上传未完成</strong>
                <p>连接中断，新增截图未保存。原有单据与已填内容没有任何变化。</p>
                <button type="button" className="ep-button" style={{ width: '100%', justifyContent: 'center', marginTop: '4px' }}>
                  知道了
                </button>
              </div>
            </div>
          </div>
        </article>

        <article className="fw2-state-col">
          <div className="fw2-state-caption">
            <strong>9. 网络不稳定</strong>
            <small>顶部常驻轻提示条，恢复后自动收起</small>
          </div>
          <div className="fw2-phone-viewport" style={{ gap: '10px' }}>
            <div className="fw2-notice" data-tone="warn" style={{ borderRadius: '11px 11px 0 0', borderLeft: 0, borderRight: 0, borderTop: 0 }}>
              <WifiOff aria-hidden="true" />
              <span>网络不稳定，提交前请确认连接已恢复</span>
            </div>
            <div style={{ padding: '0 12px 12px', display: 'grid', gap: '9px' }}>
              <div className="fw2-skel-card">
                <span className="fw2-skel-line" style={{ width: '58%' }} />
                <span className="fw2-skel-line" style={{ width: '80%' }} />
              </div>
              <div className="fw2-skel-card">
                <span className="fw2-skel-line" style={{ width: '48%' }} />
                <span className="fw2-skel-line" style={{ width: '70%' }} />
              </div>
            </div>
          </div>
        </article>

        <article className="fw2-state-col">
          <div className="fw2-state-caption">
            <strong>10. 操作成功轻回执</strong>
            <small>2 秒自动消失，写明结果与剩余待办数</small>
          </div>
          <div className="fw2-phone-viewport" style={{ padding: '12px', justifyContent: 'space-between', gap: '8px' }}>
            <div className="fw2-skel-card">
              <span className="fw2-skel-line" style={{ width: '60%' }} />
              <span className="fw2-skel-line" style={{ width: '42%' }} />
            </div>
            <div style={{ display: 'grid', placeItems: 'center' }}>
              <span className="fw2-toast-pill">
                <Check size={14} /> 已签收 · 还剩 11 项
              </span>
            </div>
            <div className="fw2-skel-card">
              <span className="fw2-skel-line" style={{ width: '52%' }} />
              <span className="fw2-skel-line" style={{ width: '74%' }} />
            </div>
          </div>
        </article>
      </div>
    </div>
  );
}

/* ============================================================================
 * 100vw 大气五画板全景舞台（#/design?project=...&framework=...&mode=canvas）
 * 融合 Claude Design 开放画板墙（便签导读卡 + 多板同屏）与 CDS「全部 N 屏 / 单屏 + 适应」控制体验！
 * ============================================================================ */
type BoardKey = '00' | '01' | '02' | '03' | '04';

export function FrameworkFullscreenCanvas() {
  const [params, setParams] = useSearchParams();
  const navigate = useNavigate();
  const projectId = params.get('project') || 'star-portal';
  const fwId = params.get('framework') || 'FW-CDS-UI';
  const profile = profileOf(fwId);

  const [viewMode, setViewMode] = useState<'board' | 'single' | 'scroll'>('board');
  const [boardScale, setBoardScale] = useState<'wall' | 'wide'>('wall');
  const [focusedBoard, setFocusedBoard] = useState<BoardKey>('00');
  const [agentFirst, setAgentFirst] = useState(false);
  const [activeTier, setActiveTier] = useState<GovernanceTierId>(DEFAULT_ACTIVE_GOVERNANCE_TIER);
  const [metaGovOpen, setMetaGovOpen] = useState(false);
  const [theme, setTheme] = useState<'light' | 'dark'>(() =>
    document.documentElement.dataset.theme === 'dark' ? 'dark' : 'light',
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
    setParams(next);
  };

  const openSingleBoard = (no: BoardKey) => {
    setFocusedBoard(no);
    setViewMode('single');
    stageRef.current?.scrollTo({ top: 0, left: 0 });
  };

  const exitCanvas = () => {
    navigate(`/design?project=${encodeURIComponent(projectId)}&framework=${encodeURIComponent(fwId)}&tab=overview`);
  };

  const boards: Array<{ no: BoardKey; render: () => JSX.Element }> = [
    { no: '00', render: () => <Artboard00Home profile={profile} showAgentFirst={agentFirst} /> },
    { no: '01', render: () => <Artboard01Principles profile={profile} /> },
    { no: '02', render: () => <Artboard02DesignSpec profile={profile} /> },
    { no: '03', render: () => <Artboard03Components profile={profile} /> },
    { no: '04', render: () => <Artboard04UniversalStates /> },
  ];

  const visibleBoards = viewMode === 'single' ? boards.filter(b => b.no === focusedBoard) : boards;

  return (
    <main className="fw2-canvas-page" data-fw-screen="canvas">
      <header className="fw2-studio-bar">
        <div className="fw2-studio-left">
          <button type="button" className="ep-button" data-testid="canvas-exit-btn" onClick={exitCanvas}>
            <ArrowLeft size={14} />
            返回工作台
          </button>

          {/* 三大真实系统一键切换（MAP / CDS / LLMGW + 移动参照） */}
          <div className="fw2-seg" role="group" aria-label="切换系统设计框架">
            <button
              type="button"
              data-testid="canvas-sys-FW-CDS-UI"
              aria-pressed={profile.id === 'FW-CDS-UI'}
              onClick={() => changeFramework('FW-CDS-UI')}
            >
              CDS 交付平台
            </button>
            <button
              type="button"
              data-testid="canvas-sys-FW-MAP-ADMIN"
              aria-pressed={profile.id === 'FW-MAP-ADMIN'}
              onClick={() => changeFramework('FW-MAP-ADMIN')}
            >
              MAP 产品平台
            </button>
            <button
              type="button"
              data-testid="canvas-sys-FW-LLMGW"
              aria-pressed={profile.id === 'FW-LLMGW'}
              onClick={() => changeFramework('FW-LLMGW')}
            >
              LLMGW 模型网关
            </button>
            <button
              type="button"
              data-testid="canvas-sys-FW-FIELD-MOBILE"
              aria-pressed={profile.id === 'FW-FIELD-MOBILE'}
              onClick={() => changeFramework('FW-FIELD-MOBILE')}
            >
              移动参照稿
            </button>
          </div>
        </div>

        <div className="fw2-studio-right">
          {/* 类似 CDS 顶栏的「单板 / 全部 5 板 + 适应画布 / 宽幅」控制器 */}
          <div className="fw2-seg" role="group" aria-label="画板陈列模式">
            <button
              type="button"
              data-testid="canvas-view-board"
              aria-pressed={viewMode === 'board'}
              onClick={() => setViewMode('board')}
            >
              <LayoutGrid size={13} style={{ display: 'inline', marginRight: '4px', verticalAlign: '-2px' }} />
              全部 5 板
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
              <Rows3 size={13} style={{ display: 'inline', marginRight: '4px', verticalAlign: '-2px' }} />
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
                <Columns2 size={13} style={{ display: 'inline', marginRight: '4px', verticalAlign: '-2px' }} />
                适应同屏
              </button>
              <button
                type="button"
                data-testid="canvas-scale-wide"
                aria-pressed={boardScale === 'wide'}
                onClick={() => setBoardScale('wide')}
              >
                100% 宽幅
              </button>
            </div>
          )}

          {viewMode === 'single' && (
            <div className="fw2-seg" role="group" aria-label="选择精读画板">
              {(['00', '01', '02', '03', '04'] as const).map(no => (
                <button key={no} type="button" aria-pressed={focusedBoard === no} onClick={() => setFocusedBoard(no)}>
                  {no}
                </button>
              ))}
            </div>
          )}

          <button
            type="button"
            className="ep-button"
            data-testid="toggle-agent-view"
            aria-pressed={agentFirst}
            onClick={() => setAgentFirst(v => !v)}
          >
            <Bot size={14} />
            {agentFirst ? 'Agent 契约置顶' : '人 + Agent'}
          </button>

          {/* 显式展示当前生效约束等级（默认【宽松】） */}
          <ConstraintTriggerButton
            activeTier={activeTier}
            testId="canvas-open-meta-gov"
            onClick={() => setMetaGovOpen(true)}
          />

          <button type="button" className="ep-button" onClick={toggleTheme} aria-label="切换画布主题">
            {theme === 'dark' ? <Sun size={14} /> : <Moon size={14} />}
            {theme === 'dark' ? '浅色' : '深色'}
          </button>
        </div>
      </header>

      <div
        ref={stageRef}
        className="fw2-studio-stage"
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
        {/* 直接印在开放画布上的无外框大气总标题与系统宣言 */}
        <section className="fw2-canvas-thesis" aria-label="当前系统设计框架总览宣言">
          <div className="fw2-canvas-thesis-top">
            <span className="fw2-canvas-index-box">{profile.id}</span>
            <h1 data-testid="canvas-hero-title">{profile.canvasHeroTitle}</h1>
            {profile.aestheticKeywords.map(tag => (
              <span key={tag} className="fw2-chip">
                {tag}
              </span>
            ))}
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
          {visibleBoards.map(({ no, render }) => {
            const brief = profile.artboardBriefs[no];
            return (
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
                    <button type="button" className="ep-button" onClick={() => setViewMode('board')}>
                      返回全部 5 板
                    </button>
                  ) : null}
                </div>
                <StickyArtboardBriefCard brief={brief} />
                {render()}
              </section>
            );
          })}
        </div>
      </div>

      <MetaGovernanceDialog
        open={metaGovOpen}
        activeTier={activeTier}
        onChangeActiveTier={setActiveTier}
        onClose={() => setMetaGovOpen(false)}
      />
    </main>
  );
}

/* ============================================================================
 * 框架总览主屏（?view=frameworks）：
 * 同台陈列 MAP · CDS · LLMGW 三大真实系统框架（带顶部实时外壳快照），并展示它们如何相得益彰！
 * ============================================================================ */
export function DesignFrameworkHub({
  frameworks,
  designs,
  onSelectFramework,
}: {
  frameworks: Framework[];
  designs: DesignEntry[];
  onSelectFramework: (id: string, tab?: FrameworkTab) => void;
}) {
  const navigate = useNavigate();
  const [params] = useSearchParams();
  const projectId = params.get('project') || 'star-portal';
  const [activeTier, setActiveTier] = useState<GovernanceTierId>(DEFAULT_ACTIVE_GOVERNANCE_TIER);
  const [metaGovOpen, setMetaGovOpen] = useState(false);
  const [tierFilter, setTierFilter] = useState<GovernanceTierId | 'all'>('all');
  const bindings = INITIAL_GOVERNANCE_BINDINGS;
  const filteredBindings = tierFilter === 'all' ? bindings : bindings.filter(b => b.tier === tierFilter);

  const openCanvas = (fwId: string) => {
    navigate(`/design?project=${encodeURIComponent(projectId)}&framework=${encodeURIComponent(fwId)}&mode=canvas`);
  };

  /* 优先呈现三大核心系统框架（CDS、MAP、LLMGW），再附移动现场参照框架 */
  const orderedFrameworks = [...frameworks].sort((a, b) => {
    const order = [...PRIMARY_SYSTEM_FRAMEWORK_IDS, 'FW-FIELD-MOBILE'];
    return order.indexOf(a.id as never) - order.indexOf(b.id as never);
  });

  return (
    <div className="fw2-root" data-fw-screen="hub">
      <div className="fw2-toolbar-row">
        <div className="fw2-toolbar-heading">
          <strong>三大核心系统设计框架体系（MAP 产品平台 · CDS 交付平台 · LLMGW 模型网关）</strong>
          <span className="dw-muted">
            既是给人一眼认出系统气质的实时视觉画册，也是给智能体零偏差落稿的机器契约；三套框架共享底层铁律又各具辨识度。
          </span>
        </div>
        <div className="fw2-btn-row">
          <ConstraintTriggerButton
            activeTier={activeTier}
            testId="hub-open-meta-gov"
            onClick={() => setMetaGovOpen(true)}
          />
          <button
            type="button"
            className="ep-button ep-button--primary"
            data-testid="hub-open-canvas-primary"
            onClick={() => openCanvas('FW-CDS-UI')}
          >
            <Maximize2 size={14} />
            打开全屏五画板工作台
          </button>
        </div>
      </div>

      {/* 三大核心系统框架并列主卡（每张顶部直接带实时系统外壳快照！） */}
      <section className="fw2-sec" aria-label="三大系统设计框架卡片">
        <div className="fw2-fw-gallery">
          {orderedFrameworks.slice(0, 3).map(fw => {
            const latest = fw.versions.at(-1)!;
            const prof = profileOf(fw.id);
            const usedCount = frameworkUses(fw.id, designs).length;
            const boundCount = bindings.filter(b => b.primaryFramework === fw.id || b.parallelFrameworks.includes(fw.id)).length;
            return (
              <article key={fw.id} className="fw2-fw-card" data-testid={`fw-card-${fw.id}`}>
                <div className="fw2-btn-row" style={{ justifyContent: 'space-between' }}>
                  <FrameworkBadge id={fw.id} version={latest.version} compact />
                  <FrameworkStatus revision={latest} />
                </div>

                {/* 顶部直接展示该系统的实时外壳快照，1 秒认出是谁的框架！ */}
                <LiveSystemShellSnapshot profile={prof} compact />

                <div>
                  <h3>{latest.title}</h3>
                  <p style={{ marginTop: '4px' }}>{prof.humanRecognitionOneLiner}</p>
                </div>

                <div className="fw2-btn-row">
                  <span className="fw2-chip">壳标记: {prof.agentManifest.shellMarker}</span>
                  <span className="fw2-chip">{prof.agentManifest.repoModule}</span>
                </div>

                <div className="fw2-fw-pillars" aria-label="直达框架分板">
                  <button type="button" className="ep-button" onClick={() => onSelectFramework(fw.id, 'overview')}>
                    00 实时截图首页
                  </button>
                  <button type="button" className="ep-button" onClick={() => onSelectFramework(fw.id, 'principles')}>
                    01 原则架构
                  </button>
                  <button type="button" className="ep-button" onClick={() => onSelectFramework(fw.id, 'tokens')}>
                    02 设计规范
                  </button>
                  <button type="button" className="ep-button" onClick={() => onSelectFramework(fw.id, 'components')}>
                    03 组件 (14)
                  </button>
                </div>

                <div className="fw2-fw-foot">
                  <span>{Math.max(usedCount, boundCount)} 处模块/稿件引用</span>
                  <button type="button" className="ep-button ep-button--primary" onClick={() => openCanvas(fw.id)}>
                    <Maximize2 size={13} />
                    全屏五画板
                  </button>
                </div>
              </article>
            );
          })}
        </div>
      </section>

      {/* 三大系统如何相得益彰：生态设计基因与智能体契约对照表 */}
      <section className="fw2-sec" aria-label="三大系统设计基因与协同分工对照">
        <div className="fw2-sec-head">
          <div className="fw2-sec-heading-stack">
            <h2 className="fw2-sec-title">三大系统如何相得益彰：MAP × CDS × LLMGW 设计基因与边界对照</h2>
            <p className="fw2-sec-sub">拒绝千篇一律套同一张后台模板；三套系统按业务心智差异化分工，同时严守同一套无障碍、脱敏审计与可观测底线。</p>
          </div>
          {orderedFrameworks[3] && (
            <button type="button" className="ep-button" onClick={() => openCanvas('FW-FIELD-MOBILE')}>
              查看移动端参照基线（FW-FIELD-MOBILE）
            </button>
          )}
        </div>
        <div className="fw2-table-wrap">
          <table className="fw2-table">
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
                  <td>
                    <strong>{row.dimension}</strong>
                  </td>
                  <td>{row.mapSpec}</td>
                  <td>{row.cdsSpec}</td>
                  <td>{row.llmgwSpec}</td>
                  <td className="dw-muted">{row.sharedInvariant}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </section>

      {/* 模块与稿件绑定台账 */}
      <section className="fw2-sec" aria-label="模块与稿件框架采用速览">
        <div className="fw2-sec-head">
          <h2 className="fw2-sec-title">跨系统模块与稿件绑定速览 ({filteredBindings.length})</h2>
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
        </div>
        <div className="fw2-table-wrap">
          <table className="fw2-table">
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
                  <td>
                    <strong>{row.moduleName}</strong>
                    <div className="dw-muted">
                      {row.title} · {row.versionLabel}
                    </div>
                  </td>
                  <td>
                    <div className="fw2-btn-row">
                      <code>
                        {row.primaryFramework} v{row.primaryVersion}
                      </code>
                      {row.parallelFrameworks.map(pf => (
                        <code key={pf}>+ {pf}</code>
                      ))}
                    </div>
                  </td>
                  <td>
                    <GovernanceTierBadge tier={row.tier} />
                  </td>
                  <td>
                    <div>{row.gateSummary}</div>
                    {row.refactorScope && <small className="dw-muted">重构说明：{row.refactorScope}</small>}
                  </td>
                  <td>
                    <button type="button" className="ep-button" onClick={() => onSelectFramework(row.primaryFramework, 'adoption')}>
                      管理绑定
                    </button>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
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
 * 采用与绑定页（?tab=adoption）
 * ============================================================================ */
function GovernanceAndAdoptionView({
  framework,
  allFrameworks,
  bindings,
  activeTier,
  onSaveBinding,
  onOpenProposalModal,
  onOpenMetaGov,
}: {
  framework: Framework;
  allFrameworks: Framework[];
  bindings: ModuleGovernanceBinding[];
  activeTier: GovernanceTierId;
  onSaveBinding: (updated: ModuleGovernanceBinding) => void;
  onOpenProposalModal: (fromDesign?: string) => void;
  onOpenMetaGov: () => void;
}) {
  const [tierFilter, setTierFilter] = useState<GovernanceTierId | 'all'>('all');
  const [editing, setEditing] = useState<ModuleGovernanceBinding | null>(null);
  const [draftTier, setDraftTier] = useState<GovernanceTierId>('standard');
  const [draftParallel, setDraftParallel] = useState<string[]>([]);
  const [draftSupplement, setDraftSupplement] = useState('');
  const [draftRefactor, setDraftRefactor] = useState('');
  const [savedNotice, setSavedNotice] = useState('');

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

  const commitEdit = () => {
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
    onSaveBinding(next);
    setEditing(null);
    setSavedNotice(`已将「${next.moduleName}」更新为「${GOVERNANCE_TIERS.find(t => t.id === next.tier)?.name}」约束类别`);
  };

  const visibleRows = bindings.filter(b => tierFilter === 'all' || b.tier === tierFilter);
  const otherFrameworks = allFrameworks.map(f => f.id).filter(id => id !== (editing?.primaryFramework ?? framework.id));

  return (
    <div className="fw2-root" data-fw-screen="adoption">
      {savedNotice && (
        <div className="fw2-notice" data-tone="info" role="status" data-testid="governance-saved-notice">
          <Check aria-hidden="true" />
          <span>{savedNotice}</span>
        </div>
      )}

      <div className="fw2-toolbar-row">
        <div className="fw2-btn-row">
          <strong>模块与稿件框架绑定台账 ({visibleRows.length})</strong>
          <div className="fw2-seg" role="group" aria-label="按约束等级筛选">
            <button type="button" aria-pressed={tierFilter === 'all'} onClick={() => setTierFilter('all')}>
              全部 ({bindings.length})
            </button>
            <button type="button" aria-pressed={tierFilter === 'strict'} onClick={() => setTierFilter('strict')}>
              严格 ({bindings.filter(b => b.tier === 'strict').length})
            </button>
            <button type="button" aria-pressed={tierFilter === 'standard'} onClick={() => setTierFilter('standard')}>
              标准 ({bindings.filter(b => b.tier === 'standard').length})
            </button>
            <button type="button" aria-pressed={tierFilter === 'loose'} onClick={() => setTierFilter('loose')}>
              宽松 ({bindings.filter(b => b.tier === 'loose').length})
            </button>
          </div>
        </div>
        <div className="fw2-btn-row">
          <ConstraintTriggerButton
            activeTier={activeTier}
            testId="adoption-open-meta-gov"
            onClick={onOpenMetaGov}
          />
          <button type="button" className="ep-button" onClick={() => onOpenProposalModal()}>
            补充框架提议
          </button>
        </div>
      </div>

      <div className="fw2-table-wrap">
        <table className="fw2-table">
          <thead>
            <tr>
              <th scope="col">对象与版本</th>
              <th scope="col">主框架与并行框架</th>
              <th scope="col">当前约束</th>
              <th scope="col">门禁状态 · 增补清单 / 重构范围</th>
              <th scope="col">负责人</th>
              <th scope="col">操作</th>
            </tr>
          </thead>
          <tbody>
            {visibleRows.map(row => (
              <tr key={row.id} data-testid={`binding-row-${row.id}`}>
                <td>
                  <strong>{row.moduleName}</strong>
                  <div className="dw-muted">
                    {row.title} · <code>{row.designId}</code> ({row.versionLabel})
                  </div>
                </td>
                <td>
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
                <td>
                  <GovernanceTierBadge tier={row.tier} />
                </td>
                <td>
                  <div>{row.gateSummary}</div>
                  {row.supplements.length > 0 && <small className="dw-muted">登记项：{row.supplements.join('；')}</small>}
                  {row.refactorScope && (
                    <div>
                      <small className="dw-muted">重构与细节调整：{row.refactorScope}</small>
                    </div>
                  )}
                </td>
                <td className="fw2-mono">
                  {row.owner}
                  <div className="dw-muted">{row.updatedAt}</div>
                </td>
                <td>
                  <div className="fw2-btn-row">
                    <button
                      type="button"
                      className="ep-button"
                      data-testid={`configure-tier-${row.id}`}
                      onClick={() => openEditor(row)}
                    >
                      配置约束
                    </button>
                    {row.tier === 'strict' && (
                      <button type="button" className="ep-link" onClick={() => onOpenProposalModal(`${row.designId}（严格模式）`)}>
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

      {editing && (
        <Dialog open onOpenChange={open => !open && setEditing(null)}>
          <DialogContent className="dw-modal dw-surface fw2-modal-box" aria-label="配置框架外层约束">
            <DialogTitle>配置外层约束等级 · {editing.moduleName}</DialogTitle>
            <DialogDescription>
              主绑定框架：{editing.primaryFramework} v{editing.primaryVersion} · 稿件：{editing.title}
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
                  <div style={{ marginTop: '6px' }}>
                    <button
                      type="button"
                      className="ep-button"
                      onClick={() => {
                        const target = `${editing.designId}（严格模式）`;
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
                  <span style={{ fontSize: '13px', fontWeight: 600 }}>并行绑定多套系统框架（宽松模式专属）</span>
                  <div className="fw2-check-list" style={{ marginTop: '5px' }}>
                    {otherFrameworks.map(fwId => (
                      <label key={fwId} className="fw2-check-row">
                        <input
                          type="checkbox"
                          data-testid={`parallel-fw-${fwId}`}
                          checked={draftParallel.includes(fwId)}
                          onChange={() => toggleParallel(fwId)}
                        />
                        <span>
                          并行引入 <code>{fwId}</code>（{FRAMEWORK_PROFILES[fwId]?.systemName ?? '扩展框架'}）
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
  return (
    <div className="fw2-root" data-fw-screen="history">
      <section className="fw2-sec" aria-label="补充框架提议队列">
        <div className="fw2-sec-head">
          <div className="fw2-sec-heading-stack">
            <h2 className="fw2-sec-title">补充框架提议队列 ({proposals.length})</h2>
            <p className="fw2-sec-sub">严格模式下遇到框架未包含的场景时，在此提议扩充框架，评审采纳后进入下一版规范</p>
          </div>
          <button type="button" className="ep-button ep-button--primary" data-testid="new-proposal-btn" onClick={onOpenProposalModal}>
            提交补充框架提议
          </button>
        </div>

        <div className="fw2-table-wrap">
          <table className="fw2-table">
            <thead>
              <tr>
                <th scope="col">提议编号与标题</th>
                <th scope="col">归属画板</th>
                <th scope="col">来源稿件</th>
                <th scope="col">状态</th>
                <th scope="col">动作</th>
              </tr>
            </thead>
            <tbody>
              {proposals.map(prop => (
                <tr key={prop.id}>
                  <td>
                    <strong>
                      <code>{prop.id}</code> {prop.title}
                    </strong>
                    <div className="dw-muted">{prop.summary}</div>
                  </td>
                  <td>
                    <span className="fw2-chip">{prop.pillar}</span>
                  </td>
                  <td>
                    <div>{prop.fromDesign}</div>
                    <small className="dw-muted">
                      {prop.author} · {prop.createdAt}
                    </small>
                  </td>
                  <td>
                    <span
                      className="fw2-stag"
                      data-tone={prop.status === 'merged' ? 'ok' : prop.status === 'accepted' ? 'info' : 'warn'}
                    >
                      {prop.status === 'merged' ? prop.targetVersion : prop.status === 'accepted' ? '已采纳待发版' : '待评审'}
                    </span>
                  </td>
                  <td>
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
      </section>

      <section className="fw2-sec" aria-label="框架历史版本记录">
        <h2 className="fw2-sec-title">框架版本演进记录 ({framework.versions.length})</h2>
        <div className="fw2-table-wrap">
          <table className="fw2-table">
            <thead>
              <tr>
                <th scope="col">版本</th>
                <th scope="col">来源核验</th>
                <th scope="col">发布时间与作者</th>
                <th scope="col">本版演进摘要</th>
                <th scope="col">采用状态</th>
              </tr>
            </thead>
            <tbody>
              {[...framework.versions].reverse().map(ver => (
                <tr key={ver.version}>
                  <td>
                    <strong className="fw2-mono">v{ver.version}</strong>
                  </td>
                  <td>
                    <code>{ver.sourceCommit.slice(0, 8)}</code> · {ver.sourceVerification === 'git' ? 'Git 已核验' : '发布声明'}
                  </td>
                  <td>
                    {ver.by} · <span className="fw2-mono">{designDate(ver.at)}</span>
                  </td>
                  <td>{ver.note ?? '框架规范更新'}</td>
                  <td>
                    <FrameworkStatus revision={ver} />
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </section>
    </div>
  );
}

/* 保留旧导出供稿件规范抽屉调用 */
export function DesignMaterialView({ material, tab }: { material: DesignMaterial; tab: DesignMaterialKey }) {
  if (tab === 'tokens') {
    return <Artboard02DesignSpec profile={FRAMEWORK_PROFILES['FW-CDS-UI']} />;
  }
  if (tab === 'components') {
    return <Artboard03Components profile={FRAMEWORK_PROFILES['FW-CDS-UI']} />;
  }
  if (tab === 'skeleton') {
    return <Artboard00Home profile={FRAMEWORK_PROFILES['FW-CDS-UI']} />;
  }
  const detail = material[tab];
  if (!detail) return <p className="dw-placeholder">没有附加{materialNames[tab]}。</p>;
  if (typeof detail === 'string') return <div className="dw-markdown dw-surface"><ReadableNotes source={detail} /></div>;
  return <div className="dw-surface p-3">{describeDesignValue(detail)}</div>;
}

/* ============================================================================
 * 框架详情壳内主视图（DesignFrameworkView）
 * ============================================================================ */
export function DesignFrameworkView({
  framework,
  revision,
  tab,
  onTab,
}: {
  framework: Framework;
  revision?: FrameworkRevision;
  tab: FrameworkTab;
  onTab: (tab: FrameworkTab) => void;
  designs?: DesignEntry[];
  busy?: boolean;
  onAdopt?: (version: number) => Promise<boolean>;
}) {
  const [params, setParams] = useSearchParams();
  const navigate = useNavigate();
  const [copied, setCopied] = useState(false);
  const [showCli, setShowCli] = useState(false);
  const [activeTier, setActiveTier] = useState<GovernanceTierId>(DEFAULT_ACTIVE_GOVERNANCE_TIER);
  const [metaGovOpen, setMetaGovOpen] = useState(false);
  const [bindings, setBindings] = useState<ModuleGovernanceBinding[]>(INITIAL_GOVERNANCE_BINDINGS);
  const [proposals, setProposals] = useState<FrameworkProposalItem[]>(INITIAL_FRAMEWORK_PROPOSALS);
  const [proposalModalOpen, setProposalModalOpen] = useState(false);
  const [propPillar, setPropPillar] = useState<FrameworkProposalItem['pillar']>('00 外壳与截图');
  const [propFrom, setPropFrom] = useState('DSN-AC303（严格模式）');
  const [propTitle, setPropTitle] = useState('');
  const [propSummary, setPropSummary] = useState('');

  const allFrameworks = useMemo<Framework[]>(() => {
    const ids = Object.keys(FRAMEWORK_PROFILES);
    return ids.map(id =>
      id === framework.id
        ? framework
        : {
            id,
            projectId: framework.projectId,
            versions: [
              {
                version: id === 'FW-MAP-ADMIN' ? 4 : 2,
                title: FRAMEWORK_PROFILES[id]?.systemName ?? id,
                sourceCommit: '20fd404f2d70487d758dd3a788e2c04b057ae3b1',
                at: '2026-12-13T02:00:00.000Z',
                by: '林岚',
                material: {},
                adoption: { at: '2026-12-13T02:05:00.000Z', by: '林岚' },
              },
            ],
          },
    );
  }, [framework]);

  const latest = framework.versions.at(-1)!;
  const current = revision ?? latest;
  const profile = profileOf(framework.id);
  const normalizedTab: FrameworkTab = tab === 'skeleton' ? 'overview' : tab === 'rules' ? 'principles' : tab;
  const pendingProposals = proposals.filter(p => p.status === 'pending').length;
  const cli = profile.agentManifest.scaffoldCli;

  const switchFramework = (nextId: string) => {
    const next = new URLSearchParams(params);
    next.set('framework', nextId);
    next.delete('version');
    setParams(next);
  };

  const openCanvas = () => {
    navigate(`/design?project=${encodeURIComponent(framework.projectId)}&framework=${encodeURIComponent(framework.id)}&mode=canvas`);
  };

  const openProposalModal = (fromDesign?: string) => {
    if (fromDesign) setPropFrom(fromDesign);
    setProposalModalOpen(true);
  };

  const submitProposal = () => {
    if (!propTitle.trim()) return;
    const created: FrameworkProposalItem = {
      id: `FWP-0${22 + proposals.length}`,
      frameworkId: framework.id,
      pillar: propPillar,
      title: propTitle.trim(),
      fromDesign: propFrom,
      fromTier: 'strict',
      author: '林岚',
      createdAt: '刚刚',
      status: 'pending',
      targetVersion: `v${current.version + 1} 候选`,
      summary: propSummary.trim() || '严格模式下发现框架尚未覆盖的通用场景，提议纳入公共框架统一维护。',
    };
    setProposals(prev => [created, ...prev]);
    setPropTitle('');
    setPropSummary('');
    setProposalModalOpen(false);
    onTab('history');
  };

  return (
    <div className="fw2-shell">
      <header className="fw2-head">
        <div className="fw2-head-main">
          <div className="fw2-head-title">
            <FrameworkBadge id={framework.id} version={current.version} compact />
            <h1>{current.title}</h1>
            <FrameworkStatus revision={current} />
          </div>
          <p className="fw2-head-sub">
            {profile.subtitle} ·{' '}
            <Link className="ep-link" to={`/design?project=${encodeURIComponent(framework.projectId)}&view=frameworks`}>
              返回三大系统框架总览
            </Link>
          </p>
        </div>

        <div className="fw2-head-actions">
          <select aria-label="切换查看系统框架" value={framework.id} onChange={e => switchFramework(e.target.value)}>
            <option value="FW-CDS-UI">FW-CDS-UI v3 · CDS 自动交付平台框架</option>
            <option value="FW-MAP-ADMIN">FW-MAP-ADMIN v4 · MAP 产品协作平台框架</option>
            <option value="FW-LLMGW">FW-LLMGW v2 · LLMGW 统一模型网关框架</option>
            <option value="FW-FIELD-MOBILE">FW-FIELD-MOBILE v2 · 标识助手移动端参照框架</option>
          </select>

          <ConstraintTriggerButton
            activeTier={activeTier}
            testId="detail-open-meta-gov"
            onClick={() => setMetaGovOpen(true)}
          />

          <button type="button" className="ep-button" aria-expanded={showCli} onClick={() => setShowCli(v => !v)}>
            <Terminal size={14} />
            Agent 脚手架
          </button>

          <button type="button" className="ep-button ep-button--primary" data-testid="detail-open-canvas" onClick={openCanvas}>
            <Maximize2 size={14} />
            全屏五画板工作台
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
        </div>
      )}

      <nav className="fw2-tabs" aria-label="框架规范与采用页签">
        {PRIMARY_TABS.map(item => (
          <button
            key={item.id}
            type="button"
            className="fw2-tab"
            data-testid={`fw-tab-${item.id}`}
            aria-current={normalizedTab === item.id}
            onClick={() => onTab(item.id)}
          >
            {item.no && <span className="fw2-tab-no">{item.no}</span>}
            <span>{item.label}</span>
            {item.id === 'adoption' && <span className="fw2-tab-count">{bindings.length}</span>}
            {item.id === 'history' && pendingProposals > 0 && <span className="fw2-tab-count">{pendingProposals}</span>}
          </button>
        ))}
      </nav>

      <div style={{ marginTop: '14px' }}>
        {normalizedTab === 'overview' && <Artboard00Home profile={profile} standalone />}
        {normalizedTab === 'principles' && <Artboard01Principles profile={profile} standalone />}
        {normalizedTab === 'tokens' && <Artboard02DesignSpec profile={profile} standalone />}
        {normalizedTab === 'components' && <Artboard03Components profile={profile} standalone />}
        {normalizedTab === 'states' && <Artboard04UniversalStates standalone />}
        {normalizedTab === 'adoption' && (
          <GovernanceAndAdoptionView
            framework={framework}
            allFrameworks={allFrameworks}
            bindings={bindings}
            activeTier={activeTier}
            onSaveBinding={updated => setBindings(prev => prev.map(row => (row.id === updated.id ? updated : row)))}
            onOpenProposalModal={openProposalModal}
            onOpenMetaGov={() => setMetaGovOpen(true)}
          />
        )}
        {normalizedTab === 'history' && (
          <ProposalsAndHistoryView
            framework={framework}
            proposals={proposals}
            onAcceptProposal={id =>
              setProposals(prev => prev.map(p => (p.id === id ? { ...p, status: 'accepted' } : p)))
            }
            onOpenProposalModal={() => openProposalModal()}
          />
        )}
      </div>

      <MetaGovernanceDialog
        open={metaGovOpen}
        activeTier={activeTier}
        onChangeActiveTier={setActiveTier}
        onClose={() => setMetaGovOpen(false)}
      />

      {proposalModalOpen && (
        <Dialog open onOpenChange={open => !open && setProposalModalOpen(false)}>
          <DialogContent className="dw-modal dw-surface fw2-modal-box" aria-label="提交补充框架提议">
            <DialogTitle>提交补充框架提议 · {framework.id}</DialogTitle>
            <DialogDescription>
              在「严格」约束模式下，若框架尚未涵盖业务所需的组件、令牌或状态，请在此提交补充提议扩充框架，避免在业务稿件中私自越界。
            </DialogDescription>
            <label>
              扩充画板
              <select value={propPillar} onChange={e => setPropPillar(e.target.value as FrameworkProposalItem['pillar'])}>
                <option value="00 外壳与截图">00 首页 · 实时截图与外壳重要元素约定</option>
                <option value="01 原则与架构">01 交互原则与信息架构</option>
                <option value="02 设计规范">02 设计规范（色彩 / 状态映射 / 字阶 / 图标）</option>
                <option value="03 组件规范">03 组件（新增公共组件或状态变体）</option>
                <option value="04 通用状态">04 通用状态（新增标准异常或反馈契约）</option>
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
                placeholder="例如：为框架首页增加主干合并自动重拍截图钩子"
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
    </div>
  );
}
