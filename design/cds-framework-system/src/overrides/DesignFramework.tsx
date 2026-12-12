import { useMemo, useRef, useState } from 'react';
import {
  AlertOctagon,
  AlertTriangle,
  Archive,
  ArrowLeft,
  ArrowUpDown,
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
  FRAMEWORK_PROFILES,
  GOVERNANCE_TIERS,
  type ColorSwatchSpec,
  type FrameworkRichProfile,
  type GovernanceTierId,
} from './framework-spec-data';
import {
  INITIAL_FRAMEWORK_PROPOSALS,
  INITIAL_GOVERNANCE_BINDINGS,
  type FrameworkProposalItem,
  type ModuleGovernanceBinding,
} from './framework-governance-data';
import './design-framework-v2.css';

/* 包含 4 大规范画板 + 采用与绑定 + 提议与版本；保留 skeleton / rules 兼容历史深链 */
export const frameworkTabs = ['overview', 'tokens', 'components', 'states', 'adoption', 'history', 'skeleton', 'rules'] as const;
export type FrameworkTab = (typeof frameworkTabs)[number];

const PRIMARY_TABS: Array<{ id: FrameworkTab; no?: string; label: string }> = [
  { id: 'overview', no: '00', label: '交互原则与信息架构' },
  { id: 'tokens', no: '01', label: '设计规范' },
  { id: 'components', no: '02', label: '组件 (14)' },
  { id: 'states', no: '03', label: '通用状态 (10)' },
  { id: 'adoption', label: '采用与绑定' },
  { id: 'history', label: '提议与版本' },
];

export const charterOf = (revision?: FrameworkRevision) => revision?.charter;
const statusLabel = { adopted: '已采用', draft: '草案', deprecated: '已停用' } as const;

export function GovernanceTierBadge({ tier }: { tier: GovernanceTierId }) {
  const spec = GOVERNANCE_TIERS.find(row => row.id === tier) ?? GOVERNANCE_TIERS[1];
  return (
    <span className="fw2-tier-badge" data-tier={spec.id} title={spec.tagline}>
      {spec.name}
    </span>
  );
}

/** 框架标识：在稿件卡片、稿件页头、侧栏和列表里统一写法 */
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
        <small>{rules ? `${rules} 条核心规则 · 4 大规范画板` : '4 大规范画板齐全'}</small>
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
      {charter ? <p className="dw-fw-intent">{charter.intent}</p> : <p className="dw-fw-intent dw-muted">完整包含四大设计规范画板</p>}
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
 * 默认隐藏的系统级元机制弹窗：「框架的框架 · 三级约束机制」（点击才展开）
 * ============================================================================ */
function MetaGovernanceDialog({
  open,
  onClose,
}: {
  open: boolean;
  onClose: () => void;
}) {
  if (!open) return null;
  return (
    <Dialog open onOpenChange={next => !next && onClose()}>
      <DialogContent
        className="dw-modal dw-surface fw2-meta-modal"
        data-testid="meta-governance-dialog"
        aria-label="框架外层约束机制说明"
      >
        <DialogTitle>系统外层约束机制（框架的框架 · 默认收起）</DialogTitle>
        <DialogDescription>
          设计框架本身只专注定义「00 原则架构、01 设计规范、02 组件、03 通用状态」四份纯粹的设计内容；在系统集成层，当业务模块或稿件绑定框架时，由外层引擎按以下三个等级执行约束管理：
        </DialogDescription>

        <div className="fw2-tiers-grid">
          {GOVERNANCE_TIERS.map(tier => (
            <article key={tier.id} className="fw2-tier-card">
              <div className="fw2-btn-row" style={{ justifyContent: 'space-between' }}>
                <GovernanceTierBadge tier={tier.id} />
                <span className="fw2-chip">等级 {tier.order}</span>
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
                <dt>典型场景</dt>
                <dd>{tier.bestFor}</dd>
              </dl>
            </article>
          ))}
        </div>

        <footer style={{ display: 'flex', justifyContent: 'flex-end' }}>
          <button type="button" className="ep-button ep-button--primary" data-testid="close-meta-governance" onClick={onClose}>
            知道了，收起机制说明
          </button>
        </footer>
      </DialogContent>
    </Dialog>
  );
}

/* ============================================================================
 * 画板 00：交互原则与信息架构（完整 10 大板块，无遗漏覆盖参考画册全部条目与格式）
 * ============================================================================ */
function Artboard00Principles({
  profile,
  standalone,
}: {
  profile: FrameworkRichProfile;
  standalone?: boolean;
}) {
  return (
    <div className="fw2-paper" data-fw-screen={standalone ? 'overview' : undefined}>
      <header className="fw2-sheet-hero">
        <div className="fw2-sheet-eyebrow-row">
          <span className="fw2-eyebrow-pill">{profile.eyebrow00}</span>
          <span className="fw2-chip">{profile.targetEnv}</span>
        </div>
        <h2 className="fw2-sheet-title">交互原则与信息架构</h2>
        <p className="fw2-sheet-lead">{profile.summary00}</p>
      </header>

      {/* 1. 八大核心交互原则 */}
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

      {/* 2. 主流程箭头衔接步骤链 */}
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

      {/* 3 & 4. 信息架构 + 对现行 9 项规则的调整 */}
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
                  <th scope="col">原规则 / 旧痛点</th>
                  <th scope="col">本方案</th>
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

      {/* 5. 用语对照：系统术语 → 界面用语 */}
      <section className="fw2-sec" aria-label="系统术语与界面用语对照">
        <div className="fw2-sec-heading-stack">
          <h3 className="fw2-sec-title">用语对照：系统术语 → 界面用语</h3>
          <p className="fw2-sec-sub">界面只出现中间一列的人话说法；底层接口字段与枚举值保持不变。</p>
        </div>
        <div className="fw2-clean-table-wrap">
          <table className="fw2-clean-table">
            <thead>
              <tr>
                <th scope="col">系统术语（不在界面出现）</th>
                <th scope="col">界面用语</th>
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

      {/* 6. 可读性底线 */}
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

      {/* 7. 工作台：所有应用的统一入口（补齐参考图完整板块） */}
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

      {/* 8. 提醒规则：同一件事只提醒一次（通栏舒展排布） */}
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

      {/* 9. 跨端统一交互约定（完整 12–13 项） */}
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

      {/* 10. 特定场景关怀增强档（补齐参考图底部中老年/强光大字高对比样式档） */}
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
 * 画板 01：设计规范（清爽无外框色卡 + 9态状态表 + 3态品牌标 + 字阶 + 32图标 + 代码映射）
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

function Artboard01DesignSpec({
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
                浅色色板
              </button>
              <button
                type="button"
                data-testid="swatch-mode-dark"
                aria-pressed={swatchMode === 'dark'}
                onClick={() => setSwatchMode('dark')}
              >
                深色色板
              </button>
              <button type="button" aria-pressed={swatchMode === 'dual'} onClick={() => setSwatchMode('dual')}>
                双色对比
              </button>
            </div>
          </div>
        </div>
        <h2 className="fw2-sheet-title">{profile.displayTitle} · 设计规范</h2>
        <p className="fw2-sheet-lead">{profile.summary01}</p>
      </header>

      <div className="fw2-spec-columns">
        {/* 左栏：颜色 + 状态色对照 + 品牌标 */}
        <div className="fw2-spec-col">
          <section className="fw2-sec" aria-label="颜色体系">
            <div className="fw2-sec-head">
              <h3 className="fw2-sec-title">颜色</h3>
              <span className="fw2-sec-sub">点击任一色块复制根变量名</span>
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
              <span className="fw2-brand-box" data-size="lg" aria-label="登录页 72px 主标">
                <Layers size={28} />
                <i className="fw2-brand-dot" />
              </span>
              <span className="fw2-brand-box" data-size="md" aria-label="顶栏 48px 导航标">
                <Layers size={22} />
                <i className="fw2-brand-dot" />
              </span>
              <span className="fw2-brand-box" data-size="round" aria-label="圆形头像裁切标">
                <Layers size={19} />
              </span>
            </div>
            <p className="fw2-sec-sub">{profile.brandNote}</p>
          </section>
        </div>

        {/* 右栏：字号层级 + 间距 + 圆角 + 阴影 + 32 图标 + 代码组件对应表 */}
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
                            style={{ fontSize: `${Math.min(28, Math.max(12, row.px))}px`, fontWeight: row.weight, lineHeight: 1.25 }}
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

          <section className="fw2-sec" aria-label="阴影层级">
            <h3 className="fw2-sec-title">阴影</h3>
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
              <h3 className="fw2-sec-title">图标</h3>
              <p className="fw2-sec-sub">线性图标，描边 1.8px，尺寸 16 / 20 / 24，颜色跟随文字，全站严禁 Emoji。</p>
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
 * 画板 02：组件规范（14 类全量活体交互与结构解剖标本，严格 >= 参考图 13 类！）
 * ============================================================================ */
type CompCategory = 'all' | 'action' | 'card' | 'form' | 'feedback';

function Artboard02Components({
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
  const [photos, setPhotos] = useState<string[]>(['实拍 01', '实拍 02']);

  const show = (c: Exclude<CompCategory, 'all'>) => cat === 'all' || cat === c;

  return (
    <div className="fw2-paper" data-fw-screen={standalone ? 'components' : undefined}>
      <header className="fw2-sheet-hero">
        <div className="fw2-sheet-eyebrow-row">
          <span className="fw2-eyebrow-pill">{profile.eyebrow02}</span>
          <div className="fw2-seg" role="group" aria-label="组件分类筛选">
            <button type="button" aria-pressed={cat === 'all'} onClick={() => setCat('all')}>
              全部组件 (14)
            </button>
            <button type="button" aria-pressed={cat === 'action'} onClick={() => setCat('action')}>
              按钮与动作栏
            </button>
            <button type="button" aria-pressed={cat === 'card'} onClick={() => setCat('card')}>
              单据卡片与字段
            </button>
            <button type="button" aria-pressed={cat === 'form'} onClick={() => setCat('form')}>
              选项、步进与上传
            </button>
            <button type="button" aria-pressed={cat === 'feedback'} onClick={() => setCat('feedback')}>
              状态、弹窗与进度
            </button>
          </div>
        </div>
        <h2 className="fw2-sheet-title">组件</h2>
        <p className="fw2-sheet-lead">
          全部 14 类标准组件均由真实 DOM 与根令牌实时驱动（可直接点击操作单选卡片、步进器、证据上传与筛选栏），覆盖桌面与移动现场作业全场景。
        </p>
      </header>

      <div className="fw2-comp-grid">
        {/* 1. 按钮（含内嵌 4 行层级用途表） */}
        {show('action') && (
          <article className="fw2-comp-card">
            <div className="fw2-comp-head">
              <h3>
                按钮 <code>Button</code>
              </h3>
              <small>主 / 次 / 危险 / 文字，一套写法</small>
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
                <button type="button" className="ep-link">
                  查看明细
                </button>
              </div>
              <div className="fw2-btn-row">
                <button type="button" className="ep-button fw2-btn-danger-outline">
                  退回修改
                </button>
                <button type="button" className="ep-button">
                  关闭差异
                </button>
                <button type="button" className="ep-button" disabled>
                  确认签收
                </button>
              </div>
              <table className="fw2-clean-table" style={{ fontSize: '12px' }}>
                <thead>
                  <tr>
                    <th>类型</th>
                    <th>用途</th>
                  </tr>
                </thead>
                <tbody>
                  <tr>
                    <td>
                      <strong>主 Primary</strong>
                    </td>
                    <td className="dw-muted">每屏最多 1 个；当前流程唯一推进动作</td>
                  </tr>
                  <tr>
                    <td>
                      <strong>次 Secondary</strong>
                    </td>
                    <td className="dw-muted">继续核验、关闭差异、上一步等辅助动作</td>
                  </tr>
                  <tr>
                    <td>
                      <strong>危险 Danger</strong>
                    </td>
                    <td className="dw-muted">实底仅用于拒绝/撤销的最终确认提交</td>
                  </tr>
                  <tr>
                    <td>
                      <strong>文字 Text</strong>
                    </td>
                    <td className="dw-muted">展开、查看明细、清除筛选条件</td>
                  </tr>
                </tbody>
              </table>
            </div>
            <p className="fw2-comp-rule">桌面高 32–36px / 移动高 44（底栏 48）· 圆角 6–8px · 禁用态由服务端 enabled=false 驱动；无权限动作不渲染。</p>
          </article>
        )}

        {/* 2. 业务单据卡片（3 张叠放：常规 / 双行长标题 / 已签收终态） */}
        {show('card') && (
          <article className="fw2-comp-card">
            <div className="fw2-comp-head">
              <h3>
                业务单据卡片 <code>ObjectCard</code>
              </h3>
              <small>列表、差异来源、验收结果共用</small>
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
                <small className="dw-muted">星图交付一组 · 回传 12-12 15:32</small>
              </div>

              <div className="fw2-mini-obj">
                <div className="fw2-mini-obj-top">
                  <strong>礼盒外箱（大号 · 双层瓦楞 · 含烫金工艺与防伪贴标双行完整折行不截断）</strong>
                  <span className="fw2-stag" data-tone="active">
                    正在实施
                  </span>
                </div>
                <div className="fw2-mini-obj-mid">
                  <span className="fw2-mini-metric">8,000 张</span>
                  <span className="dw-muted">已核验 · 待决定 ›</span>
                </div>
                <small className="dw-muted">东莞恒信彩印包装科技第二分厂 · 12-12 09:10</small>
              </div>

              <div className="fw2-mini-obj">
                <div className="fw2-mini-obj-top">
                  <strong>设计工作台全屏规范画布模块</strong>
                  <span className="fw2-stag" data-tone="ok">
                    已签收
                  </span>
                </div>
                <div className="fw2-mini-obj-mid">
                  <span className="fw2-mini-metric">52 项</span>
                  <span className="dw-muted">实核 52 项 · 12-13 01:20 ›</span>
                </div>
              </div>
            </div>
            <p className="fw2-comp-rule">整卡可点击进入详情，卡内不放独立零碎小按钮；右侧明确写出这张单当前卡在哪一步。</p>
          </article>
        )}

        {/* 3. 详情摘要卡 · 下一步卡 */}
        {show('card') && (
          <article className="fw2-comp-card">
            <div className="fw2-comp-head">
              <h3>
                详情摘要卡 · 下一步卡 <code>NextStepCard</code>
              </h3>
              <small>详情页首屏顶部核心</small>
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
                <strong style={{ fontSize: '15px' }}>CDS 设计框架体系重塑（V2）</strong>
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
                <dl className="fw2-field-dl">
                  <dt>所属模块</dt>
                  <dd>CDS 交付平台 / 设计工作台</dd>
                  <dt>最后同步</dt>
                  <dd>今天 01:35</dd>
                </dl>
              </div>

              <div className="fw2-next-card">
                <small>下一步</small>
                <strong>四视口状态走查</strong>
                <span className="dw-muted" style={{ fontSize: '12px' }}>
                  至少核验 5 个交互场景，全部通过后才可定为基线。
                </span>
              </div>
            </div>
            <p className="fw2-comp-rule">摘要卡并排对比计划数与实核数；下一步卡采用主色标记 + 一句话动作 + 原因，并与底部/顶栏主按钮严格同名。</p>
          </article>
        )}

        {/* 4. 字段行 FieldRow */}
        {show('card') && (
          <article className="fw2-comp-card">
            <div className="fw2-comp-head">
              <h3>
                字段行 <code>FieldRow</code>
              </h3>
              <small>长文案与多级路径完整可读</small>
            </div>
            <div className="fw2-comp-stage">
              <dl className="fw2-field-dl">
                <dt>负责团队</dt>
                <dd>星图平台工程效能与设计系统组</dd>
                <dt>稿件编号</dt>
                <dd className="fw2-mono">DSN-18841FB8 · V2</dd>
                <dt>来源提交</dt>
                <dd className="fw2-mono">20fd404f2d70 · Git 已核验</dd>
                <dt>归属长路径</dt>
                <dd>广东省东莞市长安镇恒信彩印包装科技股份有限公司第二分厂（支持多行自然换行绝不右对齐截断）</dd>
              </dl>
            </div>
            <p className="fw2-comp-rule">字段名固定 82–96px 左对齐；字段值左对齐、自然折行，严禁做右对齐单行省略号截断。</p>
          </article>
        )}

        {/* 5. 状态标签 StatusTag（三组正交维度） */}
        {show('feedback') && (
          <article className="fw2-comp-card">
            <div className="fw2-comp-head">
              <h3>
                状态标签 <code>StatusTag</code>
              </h3>
              <small>单一映射表驱动，双维度互不覆盖</small>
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
                  验收未通过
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
                <span className="fw2-stag" data-tone="active">
                  处理中
                </span>
              </div>
              <div className="fw2-btn-row">
                <span className="fw2-stag" data-tone="ok">
                  合格
                </span>
                <span className="fw2-stag" data-tone="warn">
                  不合格
                </span>
                <span className="fw2-stag" data-tone="danger-soft">
                  已作废
                </span>
                <span className="fw2-stag" data-tone="muted">
                  作废结果待确认
                </span>
              </div>
            </div>
            <p className="fw2-comp-rule">高 22px · 圆角 4px · 12px/600 · 浅底深墨字保证双主题对比度不低于 5:1；同一状态全局同色。</p>
          </article>
        )}

        {/* 6. 提示条 NoticeBar */}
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
                <span>至少走通 5 个交互场景，跑完即可解锁签收。</span>
              </div>
              <div className="fw2-notice" data-tone="warn">
                <AlertTriangle aria-hidden="true" />
                <span>实核数量与计划数量不一致，请补充差异说明。</span>
              </div>
              <div className="fw2-notice" data-tone="danger">
                <AlertOctagon aria-hidden="true" />
                <span>确认后将作废本批次剩余未回传记录，不可恢复。</span>
              </div>
            </div>
            <p className="fw2-comp-rule">同一屏最多出现 1 条提示条；禁止在页面顶部堆叠多个同色或彩色横幅挤压正文。</p>
          </article>
        )}

        {/* 7. 选项卡片 OptionCards（常规纵向 + 并排红色破坏性二选一） */}
        {show('form') && (
          <article className="fw2-comp-card">
            <div className="fw2-comp-head">
              <h3>
                选项卡片 <code>OptionCards</code>
              </h3>
              <small>替代 2–5 项下拉框，直接点击切换</small>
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
                    <strong>只核外层主画面（只扫外码）</strong>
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
                    <small>先核主屏，再点开内部模态框逐一配对取证</small>
                  </span>
                </button>
              </div>

              <div className="fw2-opt-pair" role="radiogroup" aria-label="是否破坏性操作">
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
                    <small>原基线继续保留生效</small>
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
                    <strong>会作废，核完不能再用</strong>
                    <small>旧候选码将永久作废</small>
                  </span>
                </button>
              </div>
            </div>
            <p className="fw2-comp-rule">选项写成用户能对上号的现场情况（问句 + 后果）而非系统术语；破坏性选项选中时呈红色警示。</p>
          </article>
        )}

        {/* 8. 数量步进器 QuantityStepper */}
        {show('form') && (
          <article className="fw2-comp-card">
            <div className="fw2-comp-head">
              <h3>
                数量步进器 <code>QuantityStepper</code>
              </h3>
              <small>实收数量、抽样阈值微调</small>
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
            <p className="fw2-comp-rule">高 44–48px；中间数值支持直接键入；达到本批上限（12,000）或下限时对应加减按钮自动置灰。</p>
          </article>
        )}

        {/* 9. 底部与页尾受控动作栏 ActionBar（三种真实形态叠放） */}
        {show('action') && (
          <article className="fw2-comp-card">
            <div className="fw2-comp-head">
              <h3>
                受控动作栏 <code>ActionBar</code>
              </h3>
              <small>严格按服务端返回动作集合渲染</small>
            </div>
            <div className="fw2-comp-stage">
              <div className="fw2-mini-obj">
                <button type="button" className="ep-button ep-button--primary" style={{ width: '100%', justifyContent: 'center' }}>
                  开始全屏走查
                </button>
              </div>
              <div className="fw2-mini-obj" style={{ display: 'grid', gridTemplateColumns: '1fr 1.6fr', gap: '8px' }}>
                <button type="button" className="ep-button" style={{ justifyContent: 'center' }}>
                  继续取证
                </button>
                <button type="button" className="ep-button ep-button--primary" style={{ justifyContent: 'center' }}>
                  作出评审决定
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
            <p className="fw2-comp-rule">移动端固定在底部并含 34px 安全区；按钮集合严格等于服务端 actions 允许集，为空时整条动作栏不渲染。</p>
          </article>
        )}

        {/* 10. 底部弹窗与模态确认框 BottomSheet（补齐参考图独立解剖卡） */}
        {show('feedback') && (
          <article className="fw2-comp-card">
            <div className="fw2-comp-head">
              <h3>
                底部抽屉与确认框 <code>BottomSheet & Dialog</code>
              </h3>
              <small>固定标题 + 独立滚动内容区 + 固定底栏</small>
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
            <p className="fw2-comp-rule">标题栏高 52–56px + 关闭热区 44px；最大高度不超过屏高减 52px；底栏固定，确保提交按钮永远在首屏内。</p>
          </article>
        )}

        {/* 11. 筛选：条件栏 + 弹出选择 FilterBar */}
        {show('form') && (
          <article className="fw2-comp-card">
            <div className="fw2-comp-head">
              <h3>
                筛选：条件栏 + 选择器 <code>FilterBar</code>
              </h3>
              <small>已选值主色高亮 + 独立排序图标</small>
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
                    回传时间 <ChevronDown size={13} />
                  </button>
                  <button type="button" className="ep-button">
                    归属模块 <ChevronDown size={13} />
                  </button>
                </div>
                <button type="button" className="ep-button" aria-label="切换排序">
                  <ArrowUpDown size={14} />
                </button>
              </div>
              {activeFilter === 'signed' && (
                <div className="fw2-btn-row">
                  <span className="fw2-chip">已应用 1 个筛选：已签收</span>
                  <button type="button" className="ep-link" onClick={() => setActiveFilter('all')}>
                    清除筛选
                  </button>
                </div>
              )}
            </div>
            <p className="fw2-comp-rule">所有筛选条件集中在一处，选中后标题直接显示选中值；超过 4 个条件时低频项收进「更多筛选」，文本编号一律走搜索框。</p>
          </article>
        )}

        {/* 12. 现场照片与证据上传 EvidenceUploader（补齐参考图独立卡片，可增删交互！） */}
        {show('form') && (
          <article className="fw2-comp-card">
            <div className="fw2-comp-head">
              <h3>
                照片与证据上传 <code>EvidenceUploader</code>
              </h3>
              <small>实拍证据 / 现场照片（选填）</small>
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
                    onClick={() => setPhotos(prev => [...prev, `实拍 0${prev.length + 1}`])}
                  >
                    <Camera size={16} />
                    <span>拍照 {photos.length}/9</span>
                  </button>
                )}
              </div>
            </div>
            <p className="fw2-comp-rule">选填项标题后注明「（选填）」；上传中可继续填写表单，单张失败显示「重新上传」支持独立重传。</p>
          </article>
        )}

        {/* 13. 流程进度 · 阶段统计 StepProgress（补齐参考图底部进度三态卡） */}
        {show('feedback') && (
          <article className="fw2-comp-card">
            <div className="fw2-comp-head">
              <h3>
                流程进度 · 阶段统计 <code>StepProgress</code>
              </h3>
              <small>详情页与核验页三态演进</small>
            </div>
            <div className="fw2-comp-stage">
              <div className="fw2-step-rows">
                <div className="fw2-step-line">
                  <span className="fw2-step-dot" data-state="active">
                    1
                  </span>
                  <strong>扫码/取证</strong>
                  <span className="fw2-step-bar" />
                  <span className="fw2-step-dot">2</span>
                  <span className="dw-muted">评审决定</span>
                  <span className="fw2-step-bar" />
                  <span className="fw2-step-dot">3</span>
                  <span className="dw-muted">签收完成</span>
                </div>

                <div className="fw2-step-line">
                  <span className="fw2-step-dot" data-state="done">
                    ✓
                  </span>
                  <span className="dw-muted">扫码/取证</span>
                  <span className="fw2-step-bar" data-done="true" />
                  <span className="fw2-step-dot" data-state="active">
                    2
                  </span>
                  <strong>评审决定</strong>
                  <span className="fw2-step-bar" />
                  <span className="fw2-step-dot">3</span>
                  <span className="dw-muted">签收完成</span>
                </div>

                <div className="fw2-step-line">
                  <span className="fw2-step-dot" data-state="done">
                    ✓
                  </span>
                  <span className="dw-muted">扫码/取证</span>
                  <span className="fw2-step-bar" data-done="true" />
                  <span className="fw2-step-dot" data-state="done">
                    ✓
                  </span>
                  <span className="dw-muted">评审决定</span>
                  <span className="fw2-step-bar" data-done="true" />
                  <span className="fw2-step-dot" data-state="done">
                    ✓
                  </span>
                  <strong>签收完成</strong>
                </div>
              </div>
            </div>
            <p className="fw2-comp-rule">当前激活步骤用主色实底圆号突出，已完成步骤翻转为对勾与实线连杆，一眼定位全链路所处环节。</p>
          </article>
        )}

        {/* 14. 分段视图与全局尺度控制器 SegmentedControl（CDS 桌面扩展第 14 项） */}
        {show('form') && (
          <article className="fw2-comp-card">
            <div className="fw2-comp-head">
              <h3>
                分段视图与尺度切换 <code>SegmentedControl</code>
              </h3>
              <small>2–3 态同级视图瞬时切换</small>
            </div>
            <div className="fw2-comp-stage">
              <div className="fw2-seg" role="group" aria-label="全局尺度切换标本">
                <button type="button" aria-pressed={density === 'compact'} onClick={() => setDensity('compact')}>
                  80% 紧凑档
                </button>
                <button type="button" aria-pressed={density === 'standard'} onClick={() => setDensity('standard')}>
                  85% 标准档
                </button>
                <button type="button" aria-pressed={density === 'loose'} onClick={() => setDensity('loose')}>
                  100% 舒展档
                </button>
              </div>
              <small className="dw-muted">
                当前预览档位：{density === 'compact' ? '80% 高密控制台' : density === 'standard' ? '85% 默认生产力尺度' : '100% 投屏关怀尺度'}
              </small>
            </div>
            <p className="fw2-comp-rule">凹陷槽底 + 抬升滑块，切换即时生效无加载闪烁；选项严控在 2 至 4 项以内。</p>
          </article>
        )}
      </div>
    </div>
  );
}

/* ============================================================================
 * 画板 03：通用状态（10 种高拟真微缩屏幕，含暗色半透明遮罩弹窗还原）
 * ============================================================================ */
function Artboard03UniversalStates({ standalone }: { standalone?: boolean }) {
  return (
    <div className="fw2-paper" data-fw-screen={standalone ? 'states' : undefined}>
      <header className="fw2-sheet-hero">
        <div className="fw2-sheet-eyebrow-row">
          <span className="fw2-eyebrow-pill">PageState · ErrorDialog · 全站统一状态组件</span>
          <span className="fw2-chip" data-ok="true">
            10 态完整覆盖 · 零错误码裸露
          </span>
        </div>
        <h2 className="fw2-sheet-title">通用状态</h2>
        <p className="fw2-sheet-lead">
          所有页面使用同一套页面状态与异常弹窗组件；界面文案绝不出现内部编号、英文枚举或 HTTP 状态码。提交相关的异常状态（409 并发冲突、超时结果不确定）只认服务端真实返回回执，严禁在前端臆测成功。
        </p>
      </header>

      <div className="fw2-states-grid">
        {/* 1. 加载中 */}
        <article className="fw2-state-col">
          <div className="fw2-state-caption">
            <strong>加载中</strong>
            <small>骨架屏占位，避免闪现上一身份旧数据</small>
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
            <div className="fw2-skel-card">
              <span className="fw2-skel-line" style={{ width: '68%' }} />
              <span className="fw2-skel-line" style={{ width: '46%' }} />
            </div>
            <div className="dw-muted" style={{ textAlign: 'center', fontSize: '12px', marginTop: '4px' }}>
              正在加载...
            </div>
          </div>
        </article>

        {/* 2. 空列表 · 无数据 */}
        <article className="fw2-state-col">
          <div className="fw2-state-caption">
            <strong>空列表 · 无数据</strong>
            <small>只说明何时会有数据，不放无效按钮</small>
          </div>
          <div className="fw2-phone-viewport">
            <div className="fw2-phone-center">
              <span className="fw2-state-icon-circle">
                <FileText size={18} />
              </span>
              <strong>暂无待审单据</strong>
              <p>成员提交新设计稿或补充提议后，待办事项会自动出现在这里。</p>
            </div>
          </div>
        </article>

        {/* 3. 空列表 · 筛选无结果 */}
        <article className="fw2-state-col">
          <div className="fw2-state-caption">
            <strong>空列表 · 筛选无结果</strong>
            <small>给出已应用条件数，可一键重置</small>
          </div>
          <div className="fw2-phone-viewport">
            <div className="fw2-phone-center">
              <span className="fw2-state-icon-circle">
                <Search size={18} />
              </span>
              <strong>没有符合条件的单据</strong>
              <p>已应用 2 个筛选条件</p>
              <button type="button" className="ep-button">
                重置筛选
              </button>
            </div>
          </div>
        </article>

        {/* 4. 加载失败 */}
        <article className="fw2-state-col">
          <div className="fw2-state-caption">
            <strong>加载失败</strong>
            <small>可原地重试；不展示 502 / ECONN 错误码</small>
          </div>
          <div className="fw2-phone-viewport">
            <div className="fw2-phone-center">
              <span className="fw2-state-icon-circle" data-tone="danger">
                <WifiOff size={18} />
              </span>
              <strong>加载失败</strong>
              <p>网络不稳定，请检查连接后重试。</p>
              <button type="button" className="ep-button ep-button--primary">
                重新加载
              </button>
            </div>
          </div>
        </article>

        {/* 5. 无权限 */}
        <article className="fw2-state-col">
          <div className="fw2-state-caption">
            <strong>无权限</strong>
            <small>不暴露内部原因码；指向平台支持</small>
          </div>
          <div className="fw2-phone-viewport">
            <div className="fw2-phone-center">
              <span className="fw2-state-icon-circle">
                <Lock size={18} />
              </span>
              <strong>无权查看</strong>
              <p>当前账号没有该资源的访问权限。如需开通，请联系项目管理员。</p>
              <button type="button" className="ep-button">
                返回列表
              </button>
            </div>
          </div>
        </article>

        {/* 6. 单据已被他人更新（暗色遮罩 + 居中白底弹窗） */}
        <article className="fw2-state-col">
          <div className="fw2-state-caption">
            <strong>内容已被他人更新</strong>
            <small>409 冲突：关闭旧弹窗、刷新、重新核对</small>
          </div>
          <div className="fw2-phone-viewport">
            <div className="fw2-phone-scrim">
              <div className="fw2-phone-dialog">
                <RefreshCw size={20} style={{ color: 'var(--dw-info-ink)' }} />
                <strong>单据内容已更新</strong>
                <p>其他人刚刚修改了这份单据。请刷新后在最新基线上重新核对结果。</p>
                <button type="button" className="ep-button" style={{ width: '100%', justifyContent: 'center', marginTop: '4px' }}>
                  刷新并重新核对
                </button>
              </div>
            </div>
          </div>
        </article>

        {/* 7. 提交结果不确定（顶部警示 + 底部主色刷新 + 禁用原提交） */}
        <article className="fw2-state-col">
          <div className="fw2-state-caption">
            <strong>提交结果不确定</strong>
            <small>超时 / 断连 / 5xx：禁用提交，沿用原请求</small>
          </div>
          <div className="fw2-phone-viewport" style={{ padding: '10px', justifyContent: 'space-between', gap: '10px' }}>
            <div style={{ display: 'grid', gap: '8px' }}>
              <div className="fw2-notice" data-tone="warn">
                <AlertTriangle aria-hidden="true" />
                <span>暂未确认是否提交成功，请刷新查看回执，勿重复提交。</span>
              </div>
              <div className="fw2-skel-card" style={{ fontSize: '12px' }}>
                <strong>确认签收 · 实核 11,800 张</strong>
                <span className="dw-muted">提交结果待服务端确认</span>
              </div>
            </div>
            <div style={{ display: 'grid', gap: '6px' }}>
              <button type="button" className="ep-button ep-button--primary" style={{ width: '100%', justifyContent: 'center' }}>
                刷新单据回执
              </button>
              <button type="button" className="ep-button" disabled style={{ width: '100%', justifyContent: 'center' }}>
                确认签收
              </button>
            </div>
          </div>
        </article>

        {/* 8. 单按钮错误弹窗（暗色遮罩 + 明确未保存边界） */}
        <article className="fw2-state-col">
          <div className="fw2-state-caption">
            <strong>单按钮错误弹窗</strong>
            <small>居中，仅「知道了」，讲清未保存边界</small>
          </div>
          <div className="fw2-phone-viewport">
            <div className="fw2-phone-scrim">
              <div className="fw2-phone-dialog">
                <AlertTriangle size={20} style={{ color: 'var(--dw-bad-ink)' }} />
                <strong>附件上传失败</strong>
                <p>网络中断，新增截图未保存。原有单据与表单内容没有任何变化。</p>
                <button type="button" className="ep-button" style={{ width: '100%', justifyContent: 'center', marginTop: '4px' }}>
                  知道了
                </button>
              </div>
            </div>
          </div>
        </article>

        {/* 9. 网络不稳定 */}
        <article className="fw2-state-col">
          <div className="fw2-state-caption">
            <strong>网络不稳定</strong>
            <small>顶部常驻提示条；网络恢复后自动消失</small>
          </div>
          <div className="fw2-phone-viewport" style={{ gap: '10px' }}>
            <div className="fw2-notice" data-tone="warn" style={{ borderRadius: 0, borderLeft: 0, borderRight: 0, borderTop: 0 }}>
              <WifiOff aria-hidden="true" />
              <span>网络不稳定，提交前请确认网络已恢复</span>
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

        {/* 10. 操作成功提示 */}
        <article className="fw2-state-col">
          <div className="fw2-state-caption">
            <strong>操作成功提示</strong>
            <small>轻提示 2 秒自动消失，告知结果和剩余数量</small>
          </div>
          <div className="fw2-phone-viewport" style={{ padding: '12px', justifyContent: 'space-between', gap: '8px' }}>
            <div className="fw2-skel-card">
              <span className="fw2-skel-line" style={{ width: '60%' }} />
              <span className="fw2-skel-line" style={{ width: '42%' }} />
            </div>
            <div style={{ display: 'grid', placeItems: 'center' }}>
              <span className="fw2-toast-pill">
                <Check size={14} /> 已签收 · 还剩 11 单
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
 * 全屏全景规范画布（#/design?project=...&framework=...&mode=canvas）
 * 一次展开 00 / 01 / 02 / 03 四张完整大画板，支持「全景四板横向并排」与「通栏长卷连读」！
 * ============================================================================ */
export function FrameworkFullscreenCanvas() {
  const [params, setParams] = useSearchParams();
  const navigate = useNavigate();
  const projectId = params.get('project') || 'star-portal';
  const fwId = params.get('framework') || 'FW-CDS-UI';
  const profile = profileOf(fwId);

  const [layout, setLayout] = useState<'board' | 'scroll'>('board');
  const [scale, setScale] = useState<'panorama' | 'full'>('panorama');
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

  const jumpToArtboard = (id: string) => {
    const node = document.getElementById(id);
    node?.scrollIntoView({ behavior: 'smooth', block: 'start', inline: 'start' });
  };

  const exitCanvas = () => {
    navigate(`/design?project=${encodeURIComponent(projectId)}&framework=${encodeURIComponent(fwId)}&tab=overview`);
  };

  return (
    <main className="fw2-canvas-page" data-fw-screen="canvas">
      <header className="fw2-studio-bar">
        <div className="fw2-studio-left">
          <button type="button" className="ep-button" data-testid="canvas-exit-btn" onClick={exitCanvas}>
            <ArrowLeft size={14} />
            返回工作台
          </button>
          <select
            className="fw2-studio-select"
            aria-label="切换全屏查阅的设计框架"
            value={profile.id}
            onChange={e => changeFramework(e.target.value)}
          >
            <option value="FW-CDS-UI">FW-CDS-UI v3 · CDS 公共界面规范（4 画板全集）</option>
            <option value="FW-FIELD-MOBILE">FW-FIELD-MOBILE v2 · 标识助手移动端规范（参照原稿全集）</option>
            <option value="FW-DATA-CANVAS">FW-DATA-CANVAS v1 · 自由画布与演示舞台扩展规范</option>
          </select>
        </div>

        <nav className="fw2-studio-center" aria-label="画板快速定位">
          <button type="button" className="ep-button" onClick={() => jumpToArtboard('artboard-00')}>
            00 原则与架构
          </button>
          <button type="button" className="ep-button" onClick={() => jumpToArtboard('artboard-01')}>
            01 设计规范
          </button>
          <button type="button" className="ep-button" onClick={() => jumpToArtboard('artboard-02')}>
            02 组件 (14)
          </button>
          <button type="button" className="ep-button" onClick={() => jumpToArtboard('artboard-03')}>
            03 通用状态 (10)
          </button>
        </nav>

        <div className="fw2-studio-right">
          <div className="fw2-seg" role="group" aria-label="全屏阅读排布">
            <button
              type="button"
              data-testid="canvas-layout-board"
              aria-pressed={layout === 'board'}
              onClick={() => setLayout('board')}
            >
              <Columns2 size={13} style={{ marginRight: '4px', display: 'inline' }} />
              全景四板并排
            </button>
            <button
              type="button"
              data-testid="canvas-layout-scroll"
              aria-pressed={layout === 'scroll'}
              onClick={() => setLayout('scroll')}
            >
              <Rows3 size={13} style={{ marginRight: '4px', display: 'inline' }} />
              通栏长卷连读
            </button>
          </div>

          {layout === 'board' && (
            <div className="fw2-seg" role="group" aria-label="并排画板宽幅">
              <button type="button" aria-pressed={scale === 'panorama'} onClick={() => setScale('panorama')}>
                双板同屏
              </button>
              <button type="button" aria-pressed={scale === 'full'} onClick={() => setScale('full')}>
                宽幅原寸
              </button>
            </div>
          )}

          <button type="button" className="ep-button" onClick={toggleTheme}>
            {theme === 'dark' ? <Sun size={14} /> : <Moon size={14} />}
            {theme === 'dark' ? '切浅色纸面' : '切深色画板'}
          </button>

          <button
            type="button"
            className="ep-button"
            data-testid="canvas-open-meta-gov"
            aria-expanded={metaGovOpen}
            onClick={() => setMetaGovOpen(true)}
          >
            <ShieldCheck size={14} />
            约束机制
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
        <div
          data-testid="canvas-track"
          data-layout={layout}
          data-scale={layout === 'board' ? scale : 'scroll'}
          className={layout === 'board' ? 'fw2-board-track' : 'fw2-scroll-track'}
        >
          <section id="artboard-00" className="fw2-artboard-col" aria-label="00 交互原则与信息架构">
            <div className="fw2-artboard-float-head">
              <span className="fw2-artboard-float-title">
                <span className="fw2-artboard-float-no">00</span> 交互原则与信息架构
              </span>
              <span className="fw2-chip">10 大板块完整契约</span>
            </div>
            <Artboard00Principles profile={profile} />
          </section>

          <section id="artboard-01" className="fw2-artboard-col" aria-label="01 设计规范">
            <div className="fw2-artboard-float-head">
              <span className="fw2-artboard-float-title">
                <span className="fw2-artboard-float-no">01</span> 设计规范
              </span>
              <span className="fw2-chip">20 色令牌 · 9 态对照 · 32 图标</span>
            </div>
            <Artboard01DesignSpec profile={profile} />
          </section>

          <section id="artboard-02" className="fw2-artboard-col" aria-label="02 组件">
            <div className="fw2-artboard-float-head">
              <span className="fw2-artboard-float-title">
                <span className="fw2-artboard-float-no">02</span> 组件
              </span>
              <span className="fw2-chip">14 类真实 DOM 活标本</span>
            </div>
            <Artboard02Components profile={profile} />
          </section>

          <section id="artboard-03" className="fw2-artboard-col" aria-label="03 通用状态">
            <div className="fw2-artboard-float-head">
              <span className="fw2-artboard-float-title">
                <span className="fw2-artboard-float-no">03</span> 通用状态
              </span>
              <span className="fw2-chip">10 态微缩屏与冲突防重提</span>
            </div>
            <Artboard03UniversalStates />
          </section>
        </div>
      </div>

      <MetaGovernanceDialog open={metaGovOpen} onClose={() => setMetaGovOpen(false)} />
    </main>
  );
}

/* ============================================================================
 * 框架总览主屏（?view=frameworks）：聚焦设计框架本身！三级约束默认隐藏，点击才查看！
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
  const [metaGovOpen, setMetaGovOpen] = useState(false);
  const [tierFilter, setTierFilter] = useState<GovernanceTierId | 'all'>('all');
  const bindings = INITIAL_GOVERNANCE_BINDINGS;
  const filteredBindings = tierFilter === 'all' ? bindings : bindings.filter(b => b.tier === tierFilter);

  const openCanvas = (fwId: string) => {
    navigate(`/design?project=${encodeURIComponent(projectId)}&framework=${encodeURIComponent(fwId)}&mode=canvas`);
  };

  return (
    <div className="fw2-root" data-fw-screen="hub">
      <div className="fw2-toolbar-row">
        <div className="fw2-toolbar-heading">
          <strong>项目已登记设计框架（每套完整交付 00–03 四张规范大画板）</strong>
          <span className="dw-muted">
            推荐点击「全屏画布总览」一次横向铺开全部规范画板阅读，免去逐个点开页签来回切换。
          </span>
        </div>
        <div className="fw2-btn-row">
          <button
            type="button"
            className="ep-button"
            data-testid="hub-open-meta-gov"
            aria-expanded={metaGovOpen}
            onClick={() => setMetaGovOpen(true)}
          >
            <ShieldCheck size={14} />
            约束机制（框架的框架）
          </button>
          <button
            type="button"
            className="ep-button ep-button--primary"
            data-testid="hub-open-canvas-primary"
            onClick={() => openCanvas('FW-CDS-UI')}
          >
            <Maximize2 size={14} />
            全屏展开规范画布
          </button>
        </div>
      </div>

      {/* 已登记设计框架画廊（主屏第一视觉核心） */}
      <section className="fw2-sec" aria-label="项目已登记设计框架">
        <div className="fw2-fw-gallery">
          {frameworks.map(fw => {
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
                <FrameworkPreview material={latest.material} />
                <div>
                  <h3>{latest.title}</h3>
                  <p style={{ marginTop: '4px' }}>{prof.summary00}</p>
                </div>
                <div className="fw2-fw-pillars" aria-label="直达具体画板">
                  <button type="button" className="ep-button" onClick={() => onSelectFramework(fw.id, 'overview')}>
                    00 原则架构
                  </button>
                  <button type="button" className="ep-button" onClick={() => onSelectFramework(fw.id, 'tokens')}>
                    01 设计规范
                  </button>
                  <button type="button" className="ep-button" onClick={() => onSelectFramework(fw.id, 'components')}>
                    02 组件 (14)
                  </button>
                  <button type="button" className="ep-button" onClick={() => onSelectFramework(fw.id, 'states')}>
                    03 通用状态 (10)
                  </button>
                </div>
                <div className="fw2-fw-foot">
                  <span>
                    {prof.targetEnv} · {Math.max(usedCount, boundCount)} 处引用
                  </span>
                  <button type="button" className="ep-button ep-button--primary" onClick={() => openCanvas(fw.id)}>
                    <Maximize2 size={13} />
                    全屏画布总览
                  </button>
                </div>
              </article>
            );
          })}
        </div>
      </section>

      {/* 紧凑采用速览台账（不放三大约束巨卡，仅提供轻量筛选胶囊） */}
      <section className="fw2-sec" aria-label="模块与稿件框架采用速览">
        <div className="fw2-sec-head">
          <h2 className="fw2-sec-title">模块与稿件绑定速览 ({filteredBindings.length})</h2>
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
                <th scope="col">模块 / 稿件</th>
                <th scope="col">绑定框架（含并行）</th>
                <th scope="col">采用约束</th>
                <th scope="col">增补 / 提议 / 局部重构</th>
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

      <MetaGovernanceDialog open={metaGovOpen} onClose={() => setMetaGovOpen(false)} />
    </div>
  );
}

/* ============================================================================
 * 采用与绑定页（?tab=adoption）：主屏直接展示台账，三级约束机制默认收起，点击查看！
 * ============================================================================ */
function GovernanceAndAdoptionView({
  framework,
  allFrameworks,
  bindings,
  onSaveBinding,
  onOpenProposalModal,
  onOpenMetaGov,
}: {
  framework: Framework;
  allFrameworks: Framework[];
  bindings: ModuleGovernanceBinding[];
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
          ? `标准门禁已启用 · 根令牌不可覆盖，已登记 ${nextSupplements.length} 项模块专属增补`
          : `宽松规劝模式 · 并行 ${1 + nextParallel.length} 套框架，框架作为审美引导不阻断局部重构`;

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
          <button type="button" className="ep-button" data-testid="adoption-open-meta-gov" onClick={onOpenMetaGov}>
            <ShieldCheck size={14} />
            查看三级约束机制（框架的框架）
          </button>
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
              <th scope="col">外层约束</th>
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

      {/* 配置单个模块的外层约束弹窗 */}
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
                  自动锁定单一框架并关闭局部覆盖。遇到框架未包含的组件或状态时，请直接发起「补充框架提议」。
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
                模块专属增补声明（框架未覆盖部分允许增补，既有框架规范不可覆盖，以分号分隔）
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
                  <span style={{ fontSize: '13px', fontWeight: 600 }}>并行绑定多套框架（宽松模式专属）</span>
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
                          并行引入 <code>{fwId}</code>（{FRAMEWORK_PROFILES[fwId]?.targetEnv ?? '扩展框架'}）
                        </span>
                      </label>
                    ))}
                  </div>
                </div>
                <label>
                  框架细节调整或局部重构范围说明（框架作为引导与规劝，不阻断交付）
                  <textarea
                    data-testid="loose-refactor-input"
                    value={draftRefactor}
                    onChange={e => setDraftRefactor(e.target.value)}
                    placeholder="例如：重构常规居中容器为全屏自由画布，四角采用空闲自动退隐悬浮工具条"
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

/* 保留旧接口导出供稿件规范抽屉调用 */
export function DesignMaterialView({ material, tab }: { material: DesignMaterial; tab: DesignMaterialKey }) {
  if (tab === 'tokens') {
    return <Artboard01DesignSpec profile={FRAMEWORK_PROFILES['FW-CDS-UI']} />;
  }
  if (tab === 'components') {
    return <Artboard02Components profile={FRAMEWORK_PROFILES['FW-CDS-UI']} />;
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
  const [metaGovOpen, setMetaGovOpen] = useState(false);
  const [bindings, setBindings] = useState<ModuleGovernanceBinding[]>(INITIAL_GOVERNANCE_BINDINGS);
  const [proposals, setProposals] = useState<FrameworkProposalItem[]>(INITIAL_FRAMEWORK_PROPOSALS);
  const [proposalModalOpen, setProposalModalOpen] = useState(false);
  const [propPillar, setPropPillar] = useState<FrameworkProposalItem['pillar']>('02 组件规范');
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
                version: id === 'FW-FIELD-MOBILE' ? 2 : 1,
                title: id === 'FW-FIELD-MOBILE' ? '标识助手 · 移动端现场作业设计框架' : '自由画布与演示舞台扩展框架',
                sourceCommit: '20fd404f2d70487d758dd3a788e2c04b057ae3b1',
                at: '2026-12-12T10:00:00.000Z',
                by: '林岚',
                material: {},
                adoption: { at: '2026-12-12T11:00:00.000Z', by: '林岚' },
              },
            ],
          },
    );
  }, [framework]);

  const latest = framework.versions.at(-1)!;
  const current = revision ?? latest;
  const profile = profileOf(framework.id);
  const normalizedTab: FrameworkTab = tab === 'skeleton' || tab === 'rules' ? 'overview' : tab;
  const pendingProposals = proposals.filter(p => p.status === 'pending').length;
  const cli = `cdscli design scaffold --framework ${framework.id} --framework-version ${current.version} --dir design/new-draft --title "新稿件"`;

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
              返回框架列表
            </Link>
          </p>
        </div>

        <div className="fw2-head-actions">
          <select aria-label="切换查看框架" value={framework.id} onChange={e => switchFramework(e.target.value)}>
            <option value="FW-CDS-UI">FW-CDS-UI · CDS 公共界面框架</option>
            <option value="FW-FIELD-MOBILE">FW-FIELD-MOBILE · 标识助手移动端框架</option>
            <option value="FW-DATA-CANVAS">FW-DATA-CANVAS · 自由画布扩展框架</option>
          </select>
          <button
            type="button"
            className="ep-button"
            data-testid="detail-open-meta-gov"
            aria-expanded={metaGovOpen}
            onClick={() => setMetaGovOpen(true)}
          >
            <ShieldCheck size={14} />
            约束机制
          </button>
          <button type="button" className="ep-button" aria-expanded={showCli} onClick={() => setShowCli(v => !v)}>
            <Terminal size={14} />
            脚手架
          </button>
          <button type="button" className="ep-button ep-button--primary" data-testid="detail-open-canvas" onClick={openCanvas}>
            <Maximize2 size={14} />
            全屏展开全部规范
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
            <Copy />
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
        {normalizedTab === 'overview' && <Artboard00Principles profile={profile} standalone />}
        {normalizedTab === 'tokens' && <Artboard01DesignSpec profile={profile} standalone />}
        {normalizedTab === 'components' && <Artboard02Components profile={profile} standalone />}
        {normalizedTab === 'states' && <Artboard03UniversalStates standalone />}
        {normalizedTab === 'adoption' && (
          <GovernanceAndAdoptionView
            framework={framework}
            allFrameworks={allFrameworks}
            bindings={bindings}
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

      <MetaGovernanceDialog open={metaGovOpen} onClose={() => setMetaGovOpen(false)} />

      {/* 提交补充框架提议模态框 */}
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
                <option value="00 原则与架构">00 交互原则与信息架构</option>
                <option value="01 设计规范">01 设计规范（色彩 / 状态映射 / 字阶 / 图标）</option>
                <option value="02 组件规范">02 组件（新增公共组件或状态变体）</option>
                <option value="03 通用状态">03 通用状态（新增标准异常或反馈契约）</option>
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
                placeholder="例如：补充抽检批次条码分段脱敏展示组件"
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
