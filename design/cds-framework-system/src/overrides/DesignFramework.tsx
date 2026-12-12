import { useMemo, useState } from 'react';
import {
  AlertOctagon,
  AlertTriangle,
  ArrowUpRight,
  Check,
  ChevronLeft,
  Clock,
  Copy,
  ExternalLink,
  FileText,
  GitBranch,
  HelpCircle,
  Home,
  Info,
  Layers,
  List,
  Lock,
  Minus,
  Plus,
  RefreshCw,
  Search,
  ShieldCheck,
  SlidersHorizontal,
  Terminal,
  User,
  WifiOff,
  X,
} from 'lucide-react';
import { Link, useSearchParams } from 'react-router-dom';
import { Dialog, DialogContent, DialogDescription, DialogTitle } from '@/components/ui/dialog';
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

/* 包含 4 大规范支柱 + 外层三级约束与采用 + 提议与版本；保留 skeleton / rules 兼容历史深链 */
export const frameworkTabs = ['overview', 'tokens', 'components', 'states', 'adoption', 'history', 'skeleton', 'rules'] as const;
export type FrameworkTab = (typeof frameworkTabs)[number];

const PRIMARY_TABS: Array<{ id: FrameworkTab; no?: string; label: string }> = [
  { id: 'overview', no: '00', label: '交互原则与架构' },
  { id: 'tokens', no: '01', label: '设计规范' },
  { id: 'components', no: '02', label: '组件规范' },
  { id: 'states', no: '03', label: '通用状态' },
  { id: 'adoption', label: '三级约束与采用' },
  { id: 'history', label: '提议与版本' },
];

export const charterOf = (revision?: FrameworkRevision) => revision?.charter;
const statusLabel = { adopted: '已采用', draft: '草案', deprecated: '已停用' } as const;

export function GovernanceTierBadge({ tier }: { tier: GovernanceTierId }) {
  const spec = GOVERNANCE_TIERS.find(row => row.id === tier) ?? GOVERNANCE_TIERS[1];
  return (
    <span className="fw2-tier-badge" data-tier={spec.id} title={spec.tagline}>
      {spec.name}约束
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
        <small>{rules ? `${rules} 条核心规则 · 4 大规范支柱` : '4 大规范支柱齐全'}</small>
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
      {charter ? <p className="dw-fw-intent">{charter.intent}</p> : <p className="dw-fw-intent dw-muted">完整包含四大设计规范支柱</p>}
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
 * 画面 1（?view=frameworks）：框架总览与外层三级约束治理入口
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
  const [tierFilter, setTierFilter] = useState<GovernanceTierId | 'all'>('all');
  const bindings = INITIAL_GOVERNANCE_BINDINGS;
  const filteredBindings = tierFilter === 'all' ? bindings : bindings.filter(b => b.tier === tierFilter);

  return (
    <div className="fw2-root" data-fw-screen="hub">
      <div className="fw2-banner">
        <div className="fw2-banner-top">
          <strong>重新定义设计框架：内建四大规范支柱，外设三级约束治理</strong>
          <div className="fw2-banner-chips">
            <span className="fw2-chip" data-ok="true">00 交互原则与架构</span>
            <span className="fw2-chip" data-ok="true">01 设计规范</span>
            <span className="fw2-chip" data-ok="true">02 组件活标本</span>
            <span className="fw2-chip" data-ok="true">03 十态通用契约</span>
          </div>
        </div>
        <p>
          告别过去只有零散色块与纯文本说明的简陋框架。每套框架至少交付「交互原则与信息架构、双主题视觉规范与状态映射、可交互组件标本、十种通用页面异常状态」四份完整契约；在框架外部按模块特性划分「严格、标准、宽松」三个约束类别，让核心底座零越界、常规模块可增补、创新场景多框架自由并行。
        </p>
      </div>

      {/* 外层三大约束类别矩阵 */}
      <section className="fw2-sec" aria-label="框架外层三级约束类别">
        <div className="fw2-sec-head">
          <h2 className="fw2-sec-title">框架外层三级约束类别（点击类别筛选模块分布）</h2>
          <span className="fw2-sec-sub">
            {tierFilter === 'all' ? `当前显示全部 ${bindings.length} 个模块与稿件绑定` : `已筛选：${GOVERNANCE_TIERS.find(t => t.id === tierFilter)?.name}类别（再次点击恢复全部）`}
          </span>
        </div>
        <div className="fw2-tiers-grid">
          {GOVERNANCE_TIERS.map((tier, idx) => {
            const count = bindings.filter(b => b.tier === tier.id).length;
            const selected = tierFilter === tier.id;
            return (
              <button
                key={tier.id}
                type="button"
                className="fw2-tier-card"
                data-testid={`hub-tier-${tier.id}`}
                data-selected={selected || undefined}
                aria-pressed={selected}
                onClick={() => setTierFilter(curr => (curr === tier.id ? 'all' : tier.id))}
              >
                <div className="fw2-tier-card-top">
                  <GovernanceTierBadge tier={tier.id} />
                  <span className="fw2-chip fw2-mono">{count} 项采用</span>
                </div>
                <h3>
                  类别 {idx + 1} · {tier.name}（{tier.tagline}）
                </h3>
                <p>{tier.summary}</p>
                <dl className="fw2-tier-dl">
                  <dt>框架缺项</dt>
                  <dd>{tier.uncoveredPolicy}</dd>
                  <dt>既有设计</dt>
                  <dd>{tier.overridePolicy}</dd>
                  <dt>框架并行</dt>
                  <dd>{tier.multiFrameworkPolicy}</dd>
                  <dt>门禁力度</dt>
                  <dd>{tier.gatePolicy}</dd>
                </dl>
              </button>
            );
          })}
        </div>
      </section>

      {/* 已登记设计框架画廊 */}
      <section className="fw2-sec" aria-label="项目已登记设计框架">
        <div className="fw2-sec-head">
          <h2 className="fw2-sec-title">已登记设计框架 ({frameworks.length})</h2>
          <span className="fw2-sec-sub">点击任一支柱按钮直达对应规范画板</span>
        </div>
        <div className="fw2-hub-cards">
          {frameworks.map(fw => {
            const latest = fw.versions.at(-1)!;
            const prof = profileOf(fw.id);
            const usedCount = bindings.filter(b => b.primaryFramework === fw.id || b.parallelFrameworks.includes(fw.id)).length || frameworkUses(fw.id, designs).length;
            return (
              <article key={fw.id} className="fw2-hub-card" data-framework={fw.id}>
                <div className="fw2-hub-preview">
                  <FrameworkPreview material={latest.material} />
                  <div className="fw2-hub-pillars" aria-label="四大支柱完备度">
                    <span className="fw2-chip" data-ok="true">00 原则架构</span>
                    <span className="fw2-chip" data-ok="true">01 视觉规范</span>
                    <span className="fw2-chip" data-ok="true">02 组件标本</span>
                    <span className="fw2-chip" data-ok="true">03 通用状态</span>
                  </div>
                </div>
                <div className="fw2-hub-body">
                  <div className="fw2-tier-card-top">
                    <FrameworkBadge id={fw.id} version={latest.version} compact />
                    <GovernanceTierBadge tier={prof.defaultTier} />
                  </div>
                  <h3>{latest.title}</h3>
                  <p>{prof.summary}</p>
                  <div className="fw2-tier-card-top">
                    <FrameworkStatus revision={latest} />
                    <small className="dw-muted">{prof.targetEnv} · {usedCount} 处模块/稿件引用</small>
                  </div>
                  <div className="fw2-hub-links">
                    <button type="button" className="ep-button ep-button--primary" data-testid={`open-fw-${fw.id}`} onClick={() => onSelectFramework(fw.id, 'overview')}>
                      打开规范画册
                    </button>
                    <button type="button" className="ep-button" onClick={() => onSelectFramework(fw.id, 'tokens')}>
                      01 规范
                    </button>
                    <button type="button" className="ep-button" onClick={() => onSelectFramework(fw.id, 'components')}>
                      02 组件
                    </button>
                    <button type="button" className="ep-button" onClick={() => onSelectFramework(fw.id, 'states')}>
                      03 状态
                    </button>
                    <button type="button" className="ep-button" onClick={() => onSelectFramework(fw.id, 'adoption')}>
                      三级约束
                    </button>
                  </div>
                </div>
              </article>
            );
          })}
        </div>
      </section>

      {/* 按约束类别筛选的采用速览表 */}
      <section className="fw2-sec" aria-label="模块与稿件约束采用速览">
        <div className="fw2-sec-head">
          <h2 className="fw2-sec-title">模块与稿件约束绑定速览 ({filteredBindings.length})</h2>
          {tierFilter !== 'all' && (
            <button type="button" className="ep-button" onClick={() => setTierFilter('all')}>
              显示全部类别
            </button>
          )}
        </div>
        <div className="fw2-table-wrap">
          <table className="fw2-table">
            <thead>
              <tr>
                <th scope="col">模块 / 稿件</th>
                <th scope="col">外层约束类别</th>
                <th scope="col">绑定框架（含并行）</th>
                <th scope="col">增补 / 提议 / 局部重构</th>
                <th scope="col">操作</th>
              </tr>
            </thead>
            <tbody>
              {filteredBindings.map(row => (
                <tr key={row.id}>
                  <td>
                    <strong>{row.moduleName}</strong>
                    <div className="dw-muted">{row.title} · {row.versionLabel}</div>
                  </td>
                  <td>
                    <GovernanceTierBadge tier={row.tier} />
                  </td>
                  <td>
                    <div className="fw2-btn-row">
                      <code>{row.primaryFramework} v{row.primaryVersion}</code>
                      {row.parallelFrameworks.map(pf => (
                        <code key={pf}>+ {pf}</code>
                      ))}
                    </div>
                  </td>
                  <td>
                    <div>{row.gateSummary}</div>
                    {row.refactorScope && <small className="dw-muted">重构说明：{row.refactorScope}</small>}
                  </td>
                  <td>
                    <button type="button" className="ep-button" onClick={() => onSelectFramework(row.primaryFramework, 'adoption')}>
                      管理约束
                    </button>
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

/* ============================================================================
 * 支柱 00：交互原则与信息架构
 * ============================================================================ */
function Pillar00PrinciplesView({ profile }: { profile: FrameworkRichProfile }) {
  return (
    <div className="fw2-root" data-fw-screen="overview">
      <div className="fw2-banner">
        <div className="fw2-banner-top">
          <strong>00 · 交互原则与信息架构</strong>
          <div className="fw2-banner-chips">
            <span className="fw2-chip">{profile.targetEnv}</span>
            <GovernanceTierBadge tier={profile.defaultTier} />
          </div>
        </div>
        <p>{profile.summary}</p>
      </div>

      {/* 八大交互原则卡片 */}
      <section className="fw2-sec" aria-label="核心交互原则">
        <div className="fw2-sec-head">
          <h2 className="fw2-sec-title">八大核心交互原则（每条关联门禁或验收编号）</h2>
          <span className="fw2-sec-sub">站在使用者现场视角：碎片时间、一眼定焦点、每次操作有回执</span>
        </div>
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

      {/* 主流程链路 */}
      <section className="fw2-sec" aria-label="核心主流程">
        <h2 className="fw2-sec-title">{profile.flowTitle}</h2>
        <div className="fw2-flow">
          {profile.flowSteps.map((st, idx) => (
            <div key={st.step} className="fw2-flow-step" data-active={st.active ? 'true' : undefined}>
              <strong>
                {idx + 1}. {st.step}
              </strong>
              <span>{st.title}</span>
            </div>
          ))}
        </div>
      </section>

      {/* 信息架构 + 现行规则收敛表 */}
      <div className="fw2-split-2">
        <section className="fw2-sec" aria-label="跨端信息架构">
          <h2 className="fw2-sec-title">信息架构与容器职责边界</h2>
          <div className="fw2-arch-grid">
            {profile.archZones.map(zone => (
              <article key={zone.zone} className="fw2-arch-box" data-muted={zone.muted ? 'true' : undefined}>
                <div className="fw2-arch-head">
                  <strong>{zone.zone}</strong>
                  <span className="fw2-chip">{zone.badge}</span>
                </div>
                <ul>
                  {zone.items.map(line => (
                    <li key={line}>{line}</li>
                  ))}
                </ul>
              </article>
            ))}
          </div>
          <p className="fw2-callout">{profile.archFootnote}</p>
        </section>

        <section className="fw2-sec" aria-label="规则收敛对照">
          <h2 className="fw2-sec-title">{profile.adjustmentsTitle}</h2>
          <div className="fw2-table-wrap">
            <table className="fw2-table">
              <thead>
                <tr>
                  <th scope="col">历史散乱规则 / 旧痛点</th>
                  <th scope="col">本框架统一方案</th>
                </tr>
              </thead>
              <tbody>
                {profile.adjustments.map(row => (
                  <tr key={row.before}>
                    <td className="dw-muted">{row.before}</td>
                    <td>
                      <strong>{row.after}</strong>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </section>
      </div>

      {/* 用语对照表 */}
      <section className="fw2-sec" aria-label="系统术语与界面用语对照">
        <div className="fw2-sec-head">
          <h2 className="fw2-sec-title">用语对照：系统内部术语 → 界面用语</h2>
          <span className="fw2-sec-sub">界面只出现用户能懂的中文人话；底层接口字段与枚举值保持不变</span>
        </div>
        <div className="fw2-table-wrap">
          <table className="fw2-table">
            <thead>
              <tr>
                <th scope="col">系统术语 / 内部枚举（禁上界面）</th>
                <th scope="col">标准界面用语</th>
                <th scope="col">场景与约束说明</th>
              </tr>
            </thead>
            <tbody>
              {profile.terms.map(row => (
                <tr key={row.systemTerm}>
                  <td>
                    <code>{row.systemTerm}</code>
                  </td>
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

      {/* 可读性底线 + 提醒规则与统一交互约定 */}
      <div className="fw2-split-2">
        <section className="fw2-sec" aria-label="可读性底线">
          <h2 className="fw2-sec-title">可读性底线（所有页面必须满足）</h2>
          <div className="fw2-table-wrap">
            <table className="fw2-table">
              <thead>
                <tr>
                  <th scope="col">维度</th>
                  <th scope="col">刚性指标与检验标准</th>
                </tr>
              </thead>
              <tbody>
                {profile.readability.map(row => (
                  <tr key={row.label}>
                    <td>
                      <strong>{row.label}</strong>
                    </td>
                    <td>{row.spec}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </section>

        <div className="fw2-spec-col">
          <section className="fw2-sec" aria-label="提醒不重复规则">
            <h2 className="fw2-sec-title">提醒规则：同一件事只提醒一次</h2>
            <div className="fw2-table-wrap">
              <table className="fw2-table">
                <thead>
                  <tr>
                    <th scope="col">位置</th>
                    <th scope="col">承载内容</th>
                    <th scope="col">形式与消退规则</th>
                  </tr>
                </thead>
                <tbody>
                  {profile.reminders.map(row => (
                    <tr key={row.place}>
                      <td>
                        <strong>{row.place}</strong>
                      </td>
                      <td>{row.content}</td>
                      <td className="dw-muted">{row.rule}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </section>

          <section className="fw2-sec" aria-label="开发实现统一交互约定">
            <h2 className="fw2-sec-title">跨页面交互约定（开发实现统一遵守）</h2>
            <div className="fw2-table-wrap">
              <table className="fw2-table">
                <thead>
                  <tr>
                    <th scope="col">交互环节</th>
                    <th scope="col">统一行为规范</th>
                  </tr>
                </thead>
                <tbody>
                  {profile.conventions.map(row => (
                    <tr key={row.label}>
                      <td>
                        <strong>{row.label}</strong>
                      </td>
                      <td>{row.spec}</td>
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
 * 支柱 01：设计规范（色彩体系、状态映射表、字阶、间距、圆角、阴影、图标、代码映射）
 * ============================================================================ */
const ICON_SPECIMENS = [
  ['返回', ChevronLeft],
  ['关闭', X],
  ['搜索', Search],
  ['筛选', SlidersHorizontal],
  ['框架', Layers],
  ['安全核验', ShieldCheck],
  ['通过/完成', Check],
  ['新增', Plus],
  ['调减', Minus],
  ['信息', Info],
  ['警告', AlertTriangle],
  ['阻断危险', AlertOctagon],
  ['工作台', Home],
  ['成员身份', User],
  ['终端命令', Terminal],
  ['分支版本', GitBranch],
  ['时效计时', Clock],
  ['刷新重试', RefreshCw],
  ['无权限', Lock],
  ['网络离线', WifiOff],
  ['交付文档', FileText],
  ['规则说明', HelpCircle],
  ['新窗定位', ExternalLink],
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
  onCopy: (token: string) => void;
}) {
  return (
    <div className="fw2-palette-group">
      <h4 className="fw2-palette-label">{title}</h4>
      <div className="fw2-swatch-grid">
        {items.map(sw => (
          <button key={sw.name} type="button" className="fw2-swatch" onClick={() => onCopy(sw.cssVar)} title={`点击复制令牌 ${sw.cssVar}`}>
            <span className="fw2-swatch-bar" aria-hidden="true">
              {mode !== 'dark' && <i style={{ backgroundColor: sw.lightHex }} />}
              {mode !== 'light' && <i style={{ backgroundColor: sw.darkHex }} />}
              {sw.softLightHex && mode === 'light' && <i style={{ backgroundColor: sw.softLightHex }} />}
              {sw.softDarkHex && mode === 'dark' && <i style={{ backgroundColor: sw.softDarkHex }} />}
            </span>
            <strong>{sw.name}</strong>
            <code>
              {sw.cssVar} · {mode === 'light' ? sw.lightHex : mode === 'dark' ? sw.darkHex : `${sw.lightHex} / ${sw.darkHex}`}
            </code>
            <small>
              {sw.use}（{sw.contrast}）
            </small>
          </button>
        ))}
      </div>
    </div>
  );
}

function Pillar01DesignSpecView({ profile }: { profile: FrameworkRichProfile }) {
  const [swatchMode, setSwatchMode] = useState<'dual' | 'light' | 'dark'>('dual');
  const [copiedToken, setCopiedToken] = useState('');

  const handleCopy = (token: string) => {
    setCopiedToken(token);
    try {
      void navigator.clipboard?.writeText(`var(${token.split(' ')[0]})`);
    } catch {
      /* sandbox fallback */
    }
  };

  return (
    <div className="fw2-root" data-fw-screen="tokens">
      <div className="fw2-spec-toolbar">
        <div className="fw2-toolbar-heading">
          <strong>01 · 视觉设计规范</strong>
          <span className="dw-muted">{profile.subtitle}</span>
        </div>
        <div className="fw2-btn-row">
          {copiedToken && (
            <span className="fw2-chip" data-ok="true" data-testid="copied-token-chip">
              已复制令牌 {copiedToken}
            </span>
          )}
          <div className="fw2-seg" role="group" aria-label="色卡预览主题">
            <button type="button" aria-pressed={swatchMode === 'dual'} onClick={() => setSwatchMode('dual')}>
              双主题并排
            </button>
            <button type="button" data-testid="swatch-mode-light" aria-pressed={swatchMode === 'light'} onClick={() => setSwatchMode('light')}>
              浅色色板
            </button>
            <button type="button" data-testid="swatch-mode-dark" aria-pressed={swatchMode === 'dark'} onClick={() => setSwatchMode('dark')}>
              深色色板
            </button>
          </div>
        </div>
      </div>

      <div className="fw2-spec-columns">
        {/* 左栏：分层颜色 + 单一状态色映射总表 + 品牌标识 */}
        <div className="fw2-spec-col">
          <section className="fw2-sec fw2-card" aria-label="分层颜色体系">
            <div className="fw2-sec-head">
              <h2 className="fw2-sec-title">颜色体系（点击任意色卡复制根令牌）</h2>
              <span className="fw2-sec-sub">禁止组件内硬编码十六进制背景色</span>
            </div>
            <SwatchGroup title="主色（主按钮 / 激活页签 / 强调文字）" items={profile.palettes.primary} mode={swatchMode} onCopy={handleCopy} />
            <SwatchGroup title="中性色（三层表面：底色 · 抬升 · 凹陷 / 发丝线 / 三级文字）" items={profile.palettes.neutral} mode={swatchMode} onCopy={handleCopy} />
            <SwatchGroup title="语义色（实色与浅底成对校验对比度不低于 4.5:1）" items={profile.palettes.semantic} mode={swatchMode} onCopy={handleCopy} />
            <SwatchGroup title="专用与图表序列色（与状态四色严格隔离）" items={profile.palettes.dedicated} mode={swatchMode} onCopy={handleCopy} />
          </section>

          <section className="fw2-sec" aria-label="业务状态色对照总表">
            <div className="fw2-sec-head">
              <h2 className="fw2-sec-title">状态色对照总表（单一映射表驱动）</h2>
              <span className="fw2-sec-sub">列表、详情、验收页共用同一套状态标签渲染函数</span>
            </div>
            <div className="fw2-table-wrap">
              <table className="fw2-table">
                <thead>
                  <tr>
                    <th scope="col">状态标本</th>
                    <th scope="col">令牌配对</th>
                    <th scope="col">业务含义</th>
                    <th scope="col">互斥与展示规则</th>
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
                      <td>
                        <code>{row.tokenName}</code>
                      </td>
                      <td>{row.meaning}</td>
                      <td className="dw-muted">{row.rule}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
            <p className="fw2-callout">{profile.statusNote}</p>
          </section>

          <section className="fw2-sec fw2-card" aria-label="品牌与框架标识">
            <h2 className="fw2-sec-title">品牌标与系统命名规范</h2>
            <div className="fw2-brand-row">
              <span className="fw2-brand-tile" data-invert="true" aria-label="深底主标识">
                <Layers size={22} />
              </span>
              <span className="fw2-brand-tile" aria-label="浅底标识">
                <Layers size={20} />
              </span>
              <FrameworkBadge id={profile.id} version={3} compact />
            </div>
            <p className="fw2-sec-sub">{profile.brandNote}</p>
          </section>
        </div>

        {/* 右栏：字号层级 + 间距 + 圆角 + 阴影 + 24 图标 + 代码对应表 */}
        <div className="fw2-spec-col">
          <section className="fw2-sec" aria-label="字号与排版层级">
            <div className="fw2-sec-head">
              <h2 className="fw2-sec-title">字号层级（Inter 正文 + JetBrains Mono 标识）</h2>
              <span className="fw2-sec-sub">全站最小字号不小于 12px</span>
            </div>
            <div className="fw2-table-wrap">
              <table className="fw2-table">
                <thead>
                  <tr>
                    <th scope="col">层级用途</th>
                    <th scope="col">字号 / 字重</th>
                    <th scope="col">行高与规则</th>
                    <th scope="col">真实渲染预览</th>
                  </tr>
                </thead>
                <tbody>
                  {profile.typeScale.map(row => (
                    <tr key={row.role}>
                      <td>
                        <strong>{row.role}</strong>
                      </td>
                      <td>
                        <code>{row.sizeWeight}</code>
                      </td>
                      <td className="dw-muted">{row.lineHeight}</td>
                      <td>
                        {row.isTag ? (
                          <span className="fw2-stag" data-tone="info">
                            {row.sample}
                          </span>
                        ) : (
                          <span
                            className={row.mono ? 'fw2-mono font-mono' : undefined}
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
          </section>

          <section className="fw2-sec fw2-card" aria-label="间距圆角与表面阴影">
            <h2 className="fw2-sec-title">间距阶梯 · 圆角 · 表面与阴影</h2>
            <div className="fw2-space-row">
              {profile.spacingScale.map(sp => (
                <div key={sp} className="fw2-space-item">
                  <span className="fw2-space-box" style={{ width: `${Math.max(10, sp * 1.15)}px`, height: `${Math.max(10, sp * 1.15)}px` }} />
                  <code className="fw2-mono">{sp}px</code>
                </div>
              ))}
            </div>
            <p className="fw2-sec-sub">{profile.spacingRule}</p>

            <h4 className="fw2-palette-label">圆角规格</h4>
            <div className="fw2-radii-row">
              {profile.radii.map(r => (
                <div key={r.px} className="fw2-radius-item">
                  <span className="fw2-radius-box" style={{ borderRadius: `${r.radius}px` }} />
                  <strong>{r.px}</strong>
                  <small className="dw-muted">{r.target}</small>
                </div>
              ))}
            </div>

            <h4 className="fw2-palette-label">表面抬升与阴影（告别灰蒙蒙单层大糊影）</h4>
            <div className="fw2-elev-grid">
              {profile.elevations.map(el => (
                <div key={el.name} className="fw2-elev-card" data-kind={el.kind}>
                  <strong>{el.name}</strong>
                  <small className="dw-muted">{el.spec}</small>
                </div>
              ))}
            </div>
          </section>

          <section className="fw2-sec fw2-card" aria-label="线性图标规范">
            <div className="fw2-sec-head">
              <h2 className="fw2-sec-title">图标矩阵（Lucide 线性图标）</h2>
              <span className="fw2-sec-sub">描边 1.75px · 尺寸 14 / 16 / 20px · 严禁使用 Emoji</span>
            </div>
            <div className="fw2-icon-grid">
              {ICON_SPECIMENS.map(([label, Icon]) => (
                <div key={label} className="fw2-icon-cell">
                  <Icon aria-hidden="true" />
                  <span>{label}</span>
                </div>
              ))}
            </div>
          </section>

          <section className="fw2-sec" aria-label="底层代码组件对应表">
            <h2 className="fw2-sec-title">正式代码组件与令牌对应表</h2>
            <div className="fw2-table-wrap">
              <table className="fw2-table">
                <thead>
                  <tr>
                    <th scope="col">界面模式</th>
                    <th scope="col">正式代码实现</th>
                    <th scope="col">门禁与调用约束</th>
                  </tr>
                </thead>
                <tbody>
                  {profile.codeMappings.map(row => (
                    <tr key={row.pattern}>
                      <td>
                        <strong>{row.pattern}</strong>
                      </td>
                      <td>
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
 * 支柱 02：组件规范（十宫格活体交互标本与解剖参数）
 * ============================================================================ */
type CompCategory = 'all' | 'action' | 'card' | 'form' | 'feedback';

function Pillar02ComponentsView() {
  const [cat, setCat] = useState<CompCategory>('all');
  const [optChoice, setOptChoice] = useState<'standard' | 'strict' | 'void'>('standard');
  const [qty, setQty] = useState(11800);
  const [density, setDensity] = useState<'compact' | 'standard'>('standard');
  const [activeFilter, setActiveFilter] = useState<'all' | 'review' | 'failed'>('review');

  const show = (c: Exclude<CompCategory, 'all'>) => cat === 'all' || cat === c;

  return (
    <div className="fw2-root" data-fw-screen="components">
      <div className="fw2-spec-toolbar">
        <div className="fw2-toolbar-heading">
          <strong>02 · 项目级标准组件活标本</strong>
          <span className="dw-muted">所有标本均由真实 DOM 与根令牌实时渲染，可直接点击交互验看状态</span>
        </div>
        <div className="fw2-seg" role="group" aria-label="组件分类筛选">
          <button type="button" aria-pressed={cat === 'all'} onClick={() => setCat('all')}>
            全部组件 (10)
          </button>
          <button type="button" aria-pressed={cat === 'action'} onClick={() => setCat('action')}>
            按钮与动作栏
          </button>
          <button type="button" aria-pressed={cat === 'card'} onClick={() => setCat('card')}>
            业务卡片与字段
          </button>
          <button type="button" aria-pressed={cat === 'form'} onClick={() => setCat('form')}>
            选项与筛选器
          </button>
          <button type="button" aria-pressed={cat === 'feedback'} onClick={() => setCat('feedback')}>
            状态、提示与弹层
          </button>
        </div>
      </div>

      <div className="fw2-comp-grid">
        {/* 1. 按钮 */}
        {show('action') && (
          <article className="fw2-comp-card">
            <div className="fw2-comp-head">
              <h3>
                按钮体系 <code>Button</code>
              </h3>
              <small>主 / 次 / 危险描边 / 危险实底 / 文字，一套层级</small>
            </div>
            <div className="fw2-comp-stage">
              <div className="fw2-btn-row">
                <button type="button" className="ep-button ep-button--primary">
                  收到，开始做
                </button>
                <button type="button" className="ep-button">
                  查看交接清单
                </button>
                <button type="button" className="ep-button fw2-btn-danger-outline">
                  退回修改
                </button>
              </div>
              <div className="fw2-btn-row">
                <button type="button" className="ep-button fw2-btn-danger-solid">
                  确认撤销定稿
                </button>
                <button type="button" className="ep-button" disabled>
                  等待前序步骤
                </button>
                <button type="button" className="ep-link">
                  查看变更明细
                </button>
              </div>
            </div>
            <p className="fw2-comp-rule">
              桌面高 32px（移动底栏 44–48px）· 圆角 7px · 每屏最多 1 个实心 Primary；危险实底仅用于不可逆最终提交；无权限动作不渲染空按钮。
            </p>
          </article>
        )}

        {/* 2. 业务对象卡片 */}
        {show('card') && (
          <article className="fw2-comp-card">
            <div className="fw2-comp-head">
              <h3>
                业务对象卡片 <code>ObjectCard</code>
              </h3>
              <small>列表、待办队列与检索结果共用</small>
            </div>
            <div className="fw2-comp-stage">
              <div className="fw2-mini-obj">
                <div className="fw2-mini-obj-top">
                  <strong>CDS 账号与多身份登录管理</strong>
                  <span className="fw2-stag" data-tone="info">
                    正在实施
                  </span>
                </div>
                <div className="fw2-mini-obj-mid">
                  <span className="fw2-mini-metric">42 个画面</span>
                  <span>严格约束 · 待取证 2 处</span>
                </div>
              </div>
              <div className="fw2-mini-obj">
                <div className="fw2-mini-obj-top">
                  <strong>礼盒外箱抽检（长标题自动双行换行绝不硬截断核心业务修饰词）</strong>
                  <span className="fw2-stag" data-tone="ok">
                    已签收
                  </span>
                </div>
                <div className="fw2-mini-obj-mid">
                  <span className="fw2-mini-metric">12,000 张</span>
                  <span>实收 11,900 张 · 12/12 15:32</span>
                </div>
              </div>
            </div>
            <p className="fw2-comp-rule">整卡可点击进入详情，内部不堆叠零碎操作小按钮；右侧明确标出当前所处环节与阻塞余量。</p>
          </article>
        )}

        {/* 3. 详情摘要卡 · 下一步卡 */}
        {show('card') && (
          <article className="fw2-comp-card">
            <div className="fw2-comp-head">
              <h3>
                详情摘要与下一步卡 <code>NextStepCard</code>
              </h3>
              <small>详情页首屏核心：并排对照 + 唯一行动引导</small>
            </div>
            <div className="fw2-comp-stage">
              <div className="fw2-mini-obj">
                <div className="fw2-mini-obj-mid">
                  <div>
                    <div className="dw-muted">计划检查项</div>
                    <span className="fw2-mini-metric">52 项</span>
                  </div>
                  <div>
                    <div className="dw-muted">本轮已核验</div>
                    <span className="fw2-mini-metric">49 项</span>
                  </div>
                  <GovernanceTierBadge tier="strict" />
                </div>
              </div>
              <div className="fw2-next-card">
                <small>下一步行动</small>
                <strong>补齐手机端暗色实拍证据</strong>
                <span className="dw-muted">还差 3 处程序取证截图，补齐后即可开启正式签收。</span>
              </div>
            </div>
            <p className="fw2-comp-rule">下一步卡采用主色左竖条 + 一句话行动 + 前置原因，且标题必须与页面主操作按钮严格同名。</p>
          </article>
        )}

        {/* 4. 字段行 FieldRow */}
        {show('card') && (
          <article className="fw2-comp-card">
            <div className="fw2-comp-head">
              <h3>
                字段键值行 <code>FieldRow</code>
              </h3>
              <small>长文本、哈希与多级归属完整可读</small>
            </div>
            <div className="fw2-comp-stage">
              <dl className="fw2-field-dl">
                <dt>所属模块</dt>
                <dd>CDS 交付平台 / 设计工作台</dd>
                <dt>来源提交</dt>
                <dd>
                  <code className="fw2-mono">20fd404f2d70</code> · Git 已核验
                </dd>
                <dt>绑定框架</dt>
                <dd>FW-CDS-UI v3（标准约束，含 2 项模块增补）</dd>
                <dt>长说明项</dt>
                <dd>支持多行自然折行排版，绝不做右对齐单行省略号截断关键路径信息。</dd>
              </dl>
            </div>
            <p className="fw2-comp-rule">字段名固定 76–88px 左对齐次级墨色；字段值左对齐完整折行，代码与编号用等宽字体。</p>
          </article>
        )}

        {/* 5. 状态与约束标签 */}
        {show('feedback') && (
          <article className="fw2-comp-card">
            <div className="fw2-comp-head">
              <h3>
                状态与约束标签 <code>StatusTag</code>
              </h3>
              <small>单一映射表输出，双维度正交并列</small>
            </div>
            <div className="fw2-comp-stage">
              <div className="fw2-btn-row">
                <span className="fw2-stag" data-tone="muted">
                  待接手
                </span>
                <span className="fw2-stag" data-tone="info">
                  正在实施
                </span>
                <span className="fw2-stag" data-tone="warn">
                  待补证据
                </span>
                <span className="fw2-stag" data-tone="ok">
                  已签收
                </span>
              </div>
              <div className="fw2-btn-row">
                <span className="fw2-stag" data-tone="danger-soft">
                  验收未通过
                </span>
                <span className="fw2-stag" data-tone="danger-solid">
                  阻断异常
                </span>
              </div>
              <div className="fw2-btn-row">
                <GovernanceTierBadge tier="strict" />
                <GovernanceTierBadge tier="standard" />
                <GovernanceTierBadge tier="loose" />
              </div>
            </div>
            <p className="fw2-comp-rule">高 21–22px · 字号 12px/600 · 浅底深墨字保证双主题对比度 &gt;= 5:1；实心红底全站仅限「阻断异常」。</p>
          </article>
        )}

        {/* 6. 分级提示条 */}
        {show('feedback') && (
          <article className="fw2-comp-card">
            <div className="fw2-comp-head">
              <h3>
                分级提示条 <code>NoticeBar</code>
              </h3>
              <small>信息 / 提醒 / 危险三级语义引导</small>
            </div>
            <div className="fw2-comp-stage">
              <div className="fw2-notice" data-tone="info">
                <Info aria-hidden="true" />
                <span>还差 3 处程序取证截图，完成后自动解锁签收。</span>
              </div>
              <div className="fw2-notice" data-tone="warn">
                <AlertTriangle aria-hidden="true" />
                <span>标准约束已检测到 1 项新增局部组件，请补充模块增补说明。</span>
              </div>
              <div className="fw2-notice" data-tone="danger">
                <AlertOctagon aria-hidden="true" />
                <span>撤销实施基线后当前关联运行将归档封存，不可直接覆盖恢复。</span>
              </div>
            </div>
            <p className="fw2-comp-rule">同一屏幕最多出现 1 条常驻提示条；禁止在页头堆叠两三条五颜六色的横幅挤压正文。</p>
          </article>
        )}

        {/* 7. 选项卡片 OptionCards（可点击交互！） */}
        {show('form') && (
          <article className="fw2-comp-card">
            <div className="fw2-comp-head">
              <h3>
                策略选项卡片 <code>OptionCards</code>
              </h3>
              <small>替代 2–5 项下拉框，直接点击切换体验</small>
            </div>
            <div className="fw2-comp-stage">
              <div className="fw2-opt-list" role="radiogroup" aria-label="策略选项示例">
                <button
                  type="button"
                  role="radio"
                  data-testid="demo-opt-strict"
                  className="fw2-opt-card"
                  aria-checked={optChoice === 'strict'}
                  onClick={() => setOptChoice('strict')}
                >
                  <span className="fw2-opt-dot" />
                  <span className="fw2-opt-body">
                    <strong>严格：缺项转提框架提议</strong>
                    <small>100% 遵守框架，严禁私自越界发明新样式</small>
                  </span>
                </button>
                <button
                  type="button"
                  role="radio"
                  data-testid="demo-opt-standard"
                  className="fw2-opt-card"
                  aria-checked={optChoice === 'standard'}
                  onClick={() => setOptChoice('standard')}
                >
                  <span className="fw2-opt-dot" />
                  <span className="fw2-opt-body">
                    <strong>标准：允许增补，禁覆盖既有框架</strong>
                    <small>未覆盖业务区可登记增补，根令牌不可篡改</small>
                  </span>
                </button>
                <button
                  type="button"
                  role="radio"
                  data-testid="demo-opt-void"
                  className="fw2-opt-card"
                  data-danger="true"
                  aria-checked={optChoice === 'void'}
                  onClick={() => setOptChoice('void')}
                >
                  <span className="fw2-opt-dot" />
                  <span className="fw2-opt-body">
                    <strong>破坏性分支：撤销并作废历史候选码</strong>
                    <small>确认后未回传批次将永久作废（红色高亮警示）</small>
                  </span>
                </button>
              </div>
            </div>
            <p className="fw2-comp-rule">把抽象枚举改写为「动作 + 后果」的人话卡片；涉及不可逆后果的选项选中时自动切换为危险红框。</p>
          </article>
        )}

        {/* 8. 步进器与分段切换（可点击交互！） */}
        {show('form') && (
          <article className="fw2-comp-card">
            <div className="fw2-comp-head">
              <h3>
                步进与分段控件 <code>Stepper & Segmented</code>
              </h3>
              <small>数值微调与二/三态视图即时切换</small>
            </div>
            <div className="fw2-comp-stage">
              <div className="fw2-stepper" aria-label="抽检数量步进器">
                <button type="button" aria-label="减少数量" disabled={qty <= 11600} onClick={() => setQty(v => Math.max(11600, v - 100))}>
                  <Minus size={15} />
                </button>
                <strong className="fw2-mono" data-testid="demo-stepper-value">
                  {qty.toLocaleString('zh-CN')}
                </strong>
                <button type="button" data-testid="demo-stepper-plus" aria-label="增加数量" disabled={qty >= 12000} onClick={() => setQty(v => Math.min(12000, v + 100))}>
                  <Plus size={15} />
                </button>
              </div>
              <div className="fw2-seg" role="group" aria-label="界面密度切换示例">
                <button type="button" aria-pressed={density === 'compact'} onClick={() => setDensity('compact')}>
                  80% 紧凑档
                </button>
                <button type="button" aria-pressed={density === 'standard'} onClick={() => setDensity('standard')}>
                  85% 标准档
                </button>
              </div>
            </div>
            <p className="fw2-comp-rule">步进器触达上下限时对应加减号自动置灰（上限 12,000）；二选一/三选一状态一律用分段器而非零散按钮。</p>
          </article>
        )}

        {/* 9. 筛选条件栏 */}
        {show('form') && (
          <article className="fw2-comp-card">
            <div className="fw2-comp-head">
              <h3>
                筛选与检索栏 <code>FilterBar</code>
              </h3>
              <small>高频胶囊直选 + 已选条件一键重置</small>
            </div>
            <div className="fw2-comp-stage">
              <div className="fw2-seg" role="group" aria-label="状态快筛标本">
                <button type="button" aria-pressed={activeFilter === 'all'} onClick={() => setActiveFilter('all')}>
                  全部 18
                </button>
                <button type="button" aria-pressed={activeFilter === 'review'} onClick={() => setActiveFilter('review')}>
                  待复核 5
                </button>
                <button type="button" aria-pressed={activeFilter === 'failed'} onClick={() => setActiveFilter('failed')}>
                  未通过 2
                </button>
              </div>
              {activeFilter !== 'all' && (
                <div className="fw2-btn-row">
                  <span className="fw2-chip">已筛选：{activeFilter === 'review' ? '待复核' : '未通过'}</span>
                  <button type="button" className="ep-link" onClick={() => setActiveFilter('all')}>
                    清除筛选
                  </button>
                </div>
              )}
            </div>
            <p className="fw2-comp-rule">同屏筛选维度不超过 4 个，低频条件收进「更多筛选」抽屉；有激活筛选时必须给出显式清除入口。</p>
          </article>
        )}

        {/* 10. 受控动作栏与确认抽屉 */}
        {show('action') && (
          <article className="fw2-comp-card">
            <div className="fw2-comp-head">
              <h3>
                受控动作栏与确认框 <code>ActionBar & Sheet</code>
              </h3>
              <small>按服务端权限集合渲染 + 固定首屏提交栏</small>
            </div>
            <div className="fw2-comp-stage">
              <div className="fw2-mini-obj">
                <div className="fw2-mini-obj-mid">
                  <span>核对无误后签收版本</span>
                  <strong className="fw2-mono">V3 · 52/52 通过</strong>
                </div>
                <div className="fw2-btn-row" style={{ justifyContent: 'flex-end', marginTop: '4px' }}>
                  <button type="button" className="ep-button">
                    导出清单
                  </button>
                  <button type="button" className="ep-button ep-button--primary">
                    确认签收 V3
                  </button>
                </div>
              </div>
            </div>
            <p className="fw2-comp-rule">移动端底栏固定并预留 34px 安全区；按钮集合严格等于服务端返回的允许动作集，为空时整条动作栏不渲染。</p>
          </article>
        )}
      </div>
    </div>
  );
}

/* ============================================================================
 * 支柱 03：通用状态（十种标准页面与异常恢复契约）
 * ============================================================================ */
function Pillar03UniversalStatesView() {
  return (
    <div className="fw2-root" data-fw-screen="states">
      <div className="fw2-banner">
        <div className="fw2-banner-top">
          <strong>03 · 通用状态契约（PageState · ErrorDialog · 10 态全覆盖）</strong>
          <span className="fw2-chip" data-ok="true">零错误码裸露 · 写操作幂等防重提</span>
        </div>
        <p>
          所有模块页面共用同一套页面状态与异常弹窗组件；界面文案严禁出现内部编号、英文枚举或 HTTP 状态码。涉及写操作的异常（409 并发冲突、超时结果不确定）只认服务端真实回执，严禁在前端臆测成功或诱导重复提交。
        </p>
      </div>

      <div className="fw2-states-grid">
        {/* 1. 加载中 */}
        <article className="fw2-state-card">
          <div className="fw2-state-meta">
            <strong>1. 加载中</strong>
            <small>同构骨架屏占位，不闪现上一身份旧数据</small>
          </div>
          <div className="fw2-state-frame">
            <div className="fw2-skel-list">
              <div className="fw2-skel-item">
                <span className="fw2-skel-bar" style={{ width: '58%' }} />
                <span className="fw2-skel-bar" style={{ width: '84%' }} />
              </div>
              <div className="fw2-skel-item">
                <span className="fw2-skel-bar" style={{ width: '46%' }} />
                <span className="fw2-skel-bar" style={{ width: '72%' }} />
              </div>
            </div>
            <small className="dw-muted">正在同步框架与约束记录…</small>
          </div>
        </article>

        {/* 2. 空列表 · 无数据 */}
        <article className="fw2-state-card">
          <div className="fw2-state-meta">
            <strong>2. 空列表 · 无数据</strong>
            <small>只说明何时产生数据，不放无效诱导按钮</small>
          </div>
          <div className="fw2-state-frame">
            <span className="fw2-state-icon">
              <FileText />
            </span>
            <strong>暂无待审框架提议</strong>
            <small className="dw-muted">严格模式稿件发起补充规范提议后，将自动汇总在此处。</small>
          </div>
        </article>

        {/* 3. 空列表 · 筛选无结果 */}
        <article className="fw2-state-card">
          <div className="fw2-state-meta">
            <strong>3. 空列表 · 筛选无结果</strong>
            <small>写出已应用条件数，提供一键重置</small>
          </div>
          <div className="fw2-state-frame">
            <span className="fw2-state-icon">
              <Search />
            </span>
            <strong>没有符合筛选条件的稿件</strong>
            <small className="dw-muted">当前已应用 2 个筛选条件</small>
            <button type="button" className="ep-button">
              重置筛选
            </button>
          </div>
        </article>

        {/* 4. 加载失败 */}
        <article className="fw2-state-card">
          <div className="fw2-state-meta">
            <strong>4. 加载失败</strong>
            <small>可原地重试；不展示 502 / ECONN 等错误码</small>
          </div>
          <div className="fw2-state-frame">
            <span className="fw2-state-icon" data-tone="danger">
              <WifiOff />
            </span>
            <strong>暂时无法读取框架详情</strong>
            <small className="dw-muted">网络连接不稳定，请检查网络后重试。</small>
            <button type="button" className="ep-button ep-button--primary">
              重新加载
            </button>
          </div>
        </article>

        {/* 5. 无权限 */}
        <article className="fw2-state-card">
          <div className="fw2-state-meta">
            <strong>5. 无权限访问</strong>
            <small>不暴露资源存在性与内部原因码，指向开通路径</small>
          </div>
          <div className="fw2-state-frame">
            <span className="fw2-state-icon">
              <Lock />
            </span>
            <strong>暂无该项目的框架发布权限</strong>
            <small className="dw-muted">如需发布或修改公共框架，请联系项目管理员授予设计发布权限。</small>
            <button type="button" className="ep-button">
              返回设计库
            </button>
          </div>
        </article>

        {/* 6. 单据已被他人更新（409 冲突） */}
        <article className="fw2-state-card">
          <div className="fw2-state-meta">
            <strong>6. 内容已被他人更新</strong>
            <small>并发冲突：关闭旧表单、刷新并重新核对</small>
          </div>
          <div className="fw2-state-frame" data-scrim="true">
            <div className="fw2-state-dialog">
              <span className="fw2-state-icon" data-tone="info">
                <RefreshCw />
              </span>
              <strong>框架版本已更新</strong>
              <small className="dw-muted">其他成员刚刚发布了新版规范，请刷新后在最新基线上核对你的修改。</small>
              <button type="button" className="ep-button">
                刷新并重新核对
              </button>
            </div>
          </div>
        </article>

        {/* 7. 提交结果不确定 */}
        <article className="fw2-state-card">
          <div className="fw2-state-meta">
            <strong>7. 提交结果不确定</strong>
            <small>超时 / 断连：锁死原提交防重单，沿用原请求核对</small>
          </div>
          <div className="fw2-state-frame">
            <div className="fw2-notice" data-tone="warn" style={{ textAlign: 'left', width: '100%' }}>
              <AlertTriangle aria-hidden="true" />
              <span>暂未确认是否保存成功，请刷新核对回执，勿重复提交。</span>
            </div>
            <div className="fw2-btn-row" style={{ width: '100%', justifyContent: 'center' }}>
              <button type="button" className="ep-button ep-button--primary">
                刷新核对回执
              </button>
              <button type="button" className="ep-button" disabled>
                保存配置
              </button>
            </div>
          </div>
        </article>

        {/* 8. 单按钮错误弹窗 */}
        <article className="fw2-state-card">
          <div className="fw2-state-meta">
            <strong>8. 单按钮错误弹窗</strong>
            <small>明确说明什么没保存、原有数据是否完好</small>
          </div>
          <div className="fw2-state-frame" data-scrim="true">
            <div className="fw2-state-dialog">
              <span className="fw2-state-icon" data-tone="danger">
                <AlertTriangle />
              </span>
              <strong>原型归档上传未完成</strong>
              <small className="dw-muted">传输连接中断，本次新稿未写入，线上已有框架版本没有任何变化。</small>
              <button type="button" className="ep-button">
                知道了
              </button>
            </div>
          </div>
        </article>

        {/* 9. 网络不稳定常驻条 */}
        <article className="fw2-state-card">
          <div className="fw2-state-meta">
            <strong>9. 网络不稳定提示</strong>
            <small>顶部常驻轻提示条，连接恢复后自动收起</small>
          </div>
          <div className="fw2-state-frame" style={{ justifyContent: 'flex-start' }}>
            <div className="fw2-notice" data-tone="warn" style={{ width: '100%', textAlign: 'left' }}>
              <WifiOff aria-hidden="true" />
              <span>实时连接不稳定，提交变更前请确认网络已恢复。</span>
            </div>
            <div className="fw2-skel-list">
              <div className="fw2-skel-item">
                <span className="fw2-skel-bar" style={{ width: '64%' }} />
              </div>
            </div>
          </div>
        </article>

        {/* 10. 操作成功轻回执 */}
        <article className="fw2-state-card">
          <div className="fw2-state-meta">
            <strong>10. 操作成功回执</strong>
            <small>2 秒自动消失轻提示，告知结果与剩余待办数</small>
          </div>
          <div className="fw2-state-frame">
            <span className="fw2-toast-pill">
              <Check aria-hidden="true" />
              已采纳提议 · 还剩 2 项待核对
            </span>
            <small className="dw-muted">不打断当前阅读流，无需手动点关闭</small>
          </div>
        </article>
      </div>
    </div>
  );
}

/* ============================================================================
 * 外层治理页（?tab=adoption）：严格 / 标准 / 宽松 三级约束与多框架并行工作台
 * ============================================================================ */
function GovernanceAndAdoptionView({
  framework,
  allFrameworks,
  bindings,
  onSaveBinding,
  onOpenProposalModal,
}: {
  framework: Framework;
  allFrameworks: Framework[];
  bindings: ModuleGovernanceBinding[];
  onSaveBinding: (updated: ModuleGovernanceBinding) => void;
  onOpenProposalModal: (fromDesign?: string) => void;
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
    setDraftParallel(prev => (prev.includes(fwId) ? prev.filter(id => id !== fwId) : [...prev, fwId]));
  };

  const commitEdit = () => {
    if (!editing) return;
    const parallel = draftTier === 'loose' ? draftParallel : [];
    const supplements =
      draftTier === 'strict'
        ? []
        : draftSupplement
            .split(/[；;\n]/)
            .map(s => s.trim())
            .filter(Boolean);
    const gateSummary =
      draftTier === 'strict'
        ? '严格门禁已启用 · 100% 遵循单一框架，未覆盖需求须走「补充框架提议」不可越界'
        : draftTier === 'standard'
          ? `标准门禁已启用 · 既有框架禁止覆盖，已登记 ${supplements.length} 项模块增补`
          : `宽松规劝模式 · 并行绑定 ${1 + parallel.length} 套框架，框架作为设计引导不作硬阻断`;
    const next: ModuleGovernanceBinding = {
      ...editing,
      tier: draftTier,
      parallelFrameworks: parallel,
      supplements,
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
      <div className="fw2-banner">
        <div className="fw2-banner-top">
          <strong>框架外层治理：严格 · 标准 · 宽松 三级约束类别</strong>
          <div className="fw2-banner-chips">
            <GovernanceTierBadge tier="strict" />
            <GovernanceTierBadge tier="standard" />
            <GovernanceTierBadge tier="loose" />
          </div>
        </div>
        <p>
          框架本身保持完整与纯粹；在模块或稿件绑定框架时，于框架外层指定三个约束类别之一：1. 严格（完全遵守，缺项提议不越界）；2. 标准（未覆盖允许增补，不允许覆盖框架设计）；3. 宽松（范围内自由设计，可改细节、可多框架并行、可局部重构，框架仅作引导与规劝）。
        </p>
      </div>

      {savedNotice && (
        <div className="fw2-notice" data-tone="info" role="status" data-testid="governance-saved-notice">
          <Check aria-hidden="true" />
          <span>{savedNotice}</span>
        </div>
      )}

      {/* 三级约束规则并列卡（点击可筛选列表） */}
      <div className="fw2-tiers-grid">
        {GOVERNANCE_TIERS.map((tier, idx) => {
          const count = bindings.filter(b => b.tier === tier.id).length;
          const active = tierFilter === tier.id;
          return (
            <button
              key={tier.id}
              type="button"
              className="fw2-tier-card"
              data-testid={`filter-tier-${tier.id}`}
              data-selected={active || undefined}
              aria-pressed={active}
              onClick={() => setTierFilter(curr => (curr === tier.id ? 'all' : tier.id))}
            >
              <div className="fw2-tier-card-top">
                <GovernanceTierBadge tier={tier.id} />
                <span className="fw2-chip fw2-mono">{count} 项在用</span>
              </div>
              <h3>
                {idx + 1}、{tier.name} · {tier.tagline}
              </h3>
              <dl className="fw2-tier-dl">
                <dt>未覆盖项</dt>
                <dd>{tier.uncoveredPolicy}</dd>
                <dt>覆盖权限</dt>
                <dd>{tier.overridePolicy}</dd>
                <dt>多框架</dt>
                <dd>{tier.multiFrameworkPolicy}</dd>
                <dt>门禁</dt>
                <dd>{tier.gatePolicy}</dd>
              </dl>
            </button>
          );
        })}
      </div>

      {/* 模块与稿件约束配置台账 */}
      <section className="fw2-sec" aria-label="模块与稿件约束配置表">
        <div className="fw2-sec-head">
          <h2 className="fw2-sec-title">模块与稿件约束配置台账 ({visibleRows.length})</h2>
          <div className="fw2-btn-row">
            {tierFilter !== 'all' && (
              <button type="button" className="ep-button" onClick={() => setTierFilter('all')}>
                查看全部 ({bindings.length})
              </button>
            )}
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
                <th scope="col">约束类别</th>
                <th scope="col">主框架与并行框架</th>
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
                    <GovernanceTierBadge tier={row.tier} />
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
                    <div>{row.gateSummary}</div>
                    {row.supplements.length > 0 && (
                      <small className="dw-muted">登记项：{row.supplements.join('；')}</small>
                    )}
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
                        配置类别
                      </button>
                      {row.tier === 'strict' && (
                        <button
                          type="button"
                          className="ep-link"
                          onClick={() => onOpenProposalModal(`${row.designId}（严格模式）`)}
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
      </section>

      {/* 配置三级约束类别交互弹窗 */}
      {editing && (
        <Dialog open onOpenChange={open => !open && setEditing(null)}>
          <DialogContent className="dw-modal dw-surface fw2-modal-box" aria-label="配置框架约束类别">
            <DialogTitle>配置框架约束类别 · {editing.moduleName}</DialogTitle>
            <DialogDescription>
              主绑定框架：{editing.primaryFramework} v{editing.primaryVersion} · 稿件：{editing.title}
            </DialogDescription>

            <div className="fw2-opt-list" role="radiogroup" aria-label="选择三级约束类别">
              {GOVERNANCE_TIERS.map((tier, idx) => (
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
                      {idx + 1}、{tier.name}（{tier.tagline}）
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
                  自动锁定单一框架并关闭局部覆盖。若业务遇到框架尚未包含的组件或状态，请勿在稿件内越界自造，直接发起「补充框架提议」。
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
 * 提议与版本演进（?tab=history）：衔接「严格模式 -> 补充框架提议」完整闭环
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
          <div>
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
                <th scope="col">归属支柱</th>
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

/* 保留旧接口导出供稿件理由/规范抽屉调用 */
export function DesignMaterialView({ material, tab }: { material: DesignMaterial; tab: DesignMaterialKey }) {
  if (tab === 'tokens') {
    return <Pillar01DesignSpecView profile={FRAMEWORK_PROFILES['FW-CDS-UI']} />;
  }
  if (tab === 'components') {
    return <Pillar02ComponentsView />;
  }
  const detail = material[tab];
  if (!detail) return <p className="dw-placeholder">没有附加{materialNames[tab]}。</p>;
  if (typeof detail === 'string') return <div className="dw-markdown dw-surface"><ReadableNotes source={detail} /></div>;
  return <div className="dw-surface p-3">{describeDesignValue(detail)}</div>;
}

/* ============================================================================
 * 框架详情主视图（DesignFrameworkView）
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
  const [copied, setCopied] = useState(false);
  const [showCli, setShowCli] = useState(false);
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
                title: id === 'FW-FIELD-MOBILE' ? '现场作业移动端设计框架' : '自由画布与演示舞台扩展框架',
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
            <GovernanceTierBadge tier={profile.defaultTier} />
          </div>
          <p className="fw2-head-sub">
            {profile.subtitle} · 关联 {bindings.length} 项模块/稿件约束配置 ·{' '}
            <Link className="ep-link" to={`/design?project=${encodeURIComponent(framework.projectId)}&view=frameworks`}>
              返回框架与三级约束总览 <ArrowUpRight size={13} />
            </Link>
          </p>
        </div>

        <div className="fw2-head-actions">
          <select aria-label="切换查看框架" value={framework.id} onChange={e => switchFramework(e.target.value)}>
            <option value="FW-CDS-UI">FW-CDS-UI · CDS 公共界面框架</option>
            <option value="FW-FIELD-MOBILE">FW-FIELD-MOBILE · 现场作业移动端框架</option>
            <option value="FW-DATA-CANVAS">FW-DATA-CANVAS · 自由画布扩展框架</option>
          </select>
          <button type="button" className="ep-button" data-testid="header-propose-btn" onClick={() => openProposalModal()}>
            补充框架提议
          </button>
          <button
            type="button"
            className="ep-button"
            aria-expanded={showCli}
            onClick={() => setShowCli(v => !v)}
          >
            <Terminal />
            生成脚手架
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

      <nav className="fw2-tabs" aria-label="框架规范与治理标签">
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
        {normalizedTab === 'overview' && <Pillar00PrinciplesView profile={profile} />}
        {normalizedTab === 'tokens' && <Pillar01DesignSpecView profile={profile} />}
        {normalizedTab === 'components' && <Pillar02ComponentsView />}
        {normalizedTab === 'states' && <Pillar03UniversalStatesView />}
        {normalizedTab === 'adoption' && (
          <GovernanceAndAdoptionView
            framework={framework}
            allFrameworks={allFrameworks}
            bindings={bindings}
            onSaveBinding={updated => setBindings(prev => prev.map(row => (row.id === updated.id ? updated : row)))}
            onOpenProposalModal={openProposalModal}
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

      {/* 提交补充框架提议模态框 */}
      {proposalModalOpen && (
        <Dialog open onOpenChange={open => !open && setProposalModalOpen(false)}>
          <DialogContent className="dw-modal dw-surface fw2-modal-box" aria-label="提交补充框架提议">
            <DialogTitle>提交补充框架提议 · {framework.id}</DialogTitle>
            <DialogDescription>
              在「严格」约束模式下，若框架尚未涵盖业务所需的组件、令牌或状态，请在此提交补充提议扩充框架，避免在业务稿件中私自越界。
            </DialogDescription>
            <label>
              扩充支柱
              <select value={propPillar} onChange={e => setPropPillar(e.target.value as FrameworkProposalItem['pillar'])}>
                <option value="00 原则与架构">00 交互原则与信息架构</option>
                <option value="01 设计规范">01 设计规范（色彩 / 状态映射 / 字阶 / 图标）</option>
                <option value="02 组件规范">02 组件规范（新增公共组件或状态变体）</option>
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
