import { Layers } from 'lucide-react';
import type { DesignEntry, DesignMaterial, FrameworkRevision } from '../../../../src/shared/design-workspace';
import { designFrameworkRules } from '../../../../src/shared/design-framework-rules';
import { latestDesign } from './design-ui';

/* 00 初衷与范围（首页）+ 01 原则架构 + 02 设计规范 + 03 组件 + 04 通用状态 + 05+ 自定义扩展板 + 采用绑定 + 提议版本 */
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

export const charterOf = (revision?: FrameworkRevision) => revision?.charter;
const statusLabel = { adopted: '已采用', draft: '草案', deprecated: '已停用' } as const;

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
    <span
      className="dw-fw-badge"
      data-outdated={outdated || undefined}
      title={outdated ? `绑定 v${version}，项目采用 v${adopted}` : undefined}
    >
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
  return (
    <span className="dw-fw-status" data-state={charter?.status ?? 'unknown'}>
      {charter ? statusLabel[charter.status] : '已登记'}
    </span>
  );
}

export function colorsOf(material: DesignMaterial) {
  return Array.isArray(material.tokens?.colors)
    ? material.tokens.colors.filter(
        (color): color is { name: string; light: string; dark: string; use?: string } =>
          Boolean(color && typeof color.name === 'string' && typeof color.light === 'string' && typeof color.dark === 'string'),
      )
    : [];
}

export function typeOf(material: DesignMaterial) {
  const values = material.tokens?.type ?? material.tokens?.typography;
  return Array.isArray(values)
    ? values.filter(
        (row): row is { use: string; size: number; weight: number } =>
          Boolean(row && typeof row.use === 'string' && Number.isFinite(row.size) && Number.isFinite(row.weight)),
      )
    : [];
}

type MiniShellArchetype = 'cds' | 'map' | 'llmgw' | 'mobile' | 'custom';

function detectMiniShellArchetype(frameworkId: string | undefined, material: DesignMaterial): MiniShellArchetype {
  const id = (frameworkId ?? '').toUpperCase();
  if (id === 'FW-CDS-UI' || id.includes('CDS')) return 'cds';
  if (id === 'FW-MAP-ADMIN' || id.includes('MAP')) return 'map';
  if (id === 'FW-LLMGW' || id.includes('LLMGW')) return 'llmgw';
  if (id === 'FW-FIELD-MOBILE' || id.includes('MOBILE')) return 'mobile';
  const rawKind = (material.tokens as { profile?: { livePreview?: { kind?: string } } } | undefined)?.profile?.livePreview?.kind;
  if (rawKind === 'cds-real') return 'cds';
  if (rawKind === 'map-paper') return 'map';
  if (rawKind === 'llmgw-telemetry') return 'llmgw';
  if (rawKind === 'mobile-field') return 'mobile';
  return 'custom';
}

const ARCHETYPE_CAPTION: Record<MiniShellArchetype, string> = {
  cds: '暖石 L 壳 · 唯一炽橙',
  map: '无框纸面 · 靛蓝主动作',
  llmgw: '石墨遥测台 · 星云紫',
  mobile: '移动触控 · 现场单手流',
  custom: '自定义壳体 · 双主题令牌',
};

export function FrameworkPreview({
  frameworkId,
  material,
  ruleCount,
}: {
  frameworkId?: string;
  material: DesignMaterial;
  ruleCount?: number;
}) {
  const colors = colorsOf(material);
  const rules = ruleCount ?? designFrameworkRules(material.rules ?? '').size;
  const archetype = detectMiniShellArchetype(frameworkId, material);
  const customAccent = colors[0]?.light ?? '#f26d0d';

  return (
    <span className="dw-fwc-sample" data-archetype={archetype}>
      <span className="dw-fwc-wireframe" aria-hidden="true">
        {archetype === 'cds' && (
          <svg className="dw-fwc-mini-svg" viewBox="0 0 320 92">
            <rect width="320" height="92" rx="7" fill="var(--fwc-shell-sunken)" />
            {/* 横贯全宽顶栏 TopBar */}
            <circle cx="13" cy="10" r="4.2" fill="none" stroke="var(--fwc-ink)" strokeWidth="1.4" />
            <ellipse cx="13" cy="10" rx="6.2" ry="2.1" fill="none" stroke="#f26d0d" strokeWidth="1.1" />
            <rect x="25" y="7.5" width="38" height="5" rx="2.5" fill="var(--fwc-ink)" fillOpacity="0.68" />
            <rect x="268" y="6.5" width="42" height="7" rx="3.5" fill="var(--fwc-pill)" />
            {/* 4.5rem 极简左图标轨 */}
            <rect x="5" y="24" width="2.4" height="10" rx="1.2" fill="#f26d0d" />
            <rect x="9.5" y="24" width="11" height="10" rx="2.5" fill="var(--fwc-card)" />
            <rect x="9.5" y="38" width="11" height="8" rx="2" fill="var(--fwc-ink)" fillOpacity="0.14" />
            <rect x="9.5" y="50" width="11" height="8" rx="2" fill="var(--fwc-ink)" fillOpacity="0.14" />
            <rect x="9.5" y="76" width="11" height="8" rx="4" fill="var(--fwc-ink)" fillOpacity="0.18" />
            {/* 1.15rem 内嵌大圆角暖石工作区 */}
            <rect x="26" y="19" width="286" height="67" rx="8" fill="var(--fwc-base)" />
            {/* 无底线 toolbar-fill + 唯一炽橙主动作 */}
            <rect x="35" y="26" width="52" height="8" rx="3.5" fill="var(--fwc-pill)" />
            <rect x="176" y="26" width="48" height="8" rx="3.5" fill="var(--fwc-pill)" />
            <rect x="228" y="26" width="30" height="8" rx="3.5" fill="var(--fwc-pill)" />
            <rect x="262" y="26" width="41" height="8" rx="3.5" fill="#f26d0d" />
            {/* 同面无框左轨 + 三张无腰斩抬升卡片 */}
            <rect x="35" y="41" width="34" height="5" rx="2.5" fill="var(--fwc-ink)" fillOpacity="0.13" />
            <rect x="35" y="49" width="28" height="4.5" rx="2.2" fill="var(--fwc-ink)" fillOpacity="0.08" />
            <rect x="35" y="60" width="31" height="4.5" rx="2.2" fill="var(--fwc-ink)" fillOpacity="0.08" />
            <rect x="78" y="40" width="71" height="39" rx="5.5" fill="var(--fwc-card)" />
            <rect x="83" y="44" width="61" height="20" rx="3.5" fill="var(--fwc-pill)" />
            <rect x="83" y="68" width="42" height="4.2" rx="2" fill="var(--fwc-ink)" fillOpacity="0.58" />
            <rect x="155" y="40" width="71" height="39" rx="5.5" fill="var(--fwc-card)" />
            <rect x="160" y="44" width="61" height="20" rx="3.5" fill="var(--fwc-pill)" />
            <rect x="160" y="68" width="46" height="4.2" rx="2" fill="var(--fwc-ink)" fillOpacity="0.58" />
            <rect x="232" y="40" width="71" height="39" rx="5.5" fill="var(--fwc-card)" />
            <rect x="237" y="44" width="61" height="20" rx="3.5" fill="var(--fwc-pill)" />
            <rect x="237" y="68" width="38" height="4.2" rx="2" fill="var(--fwc-ink)" fillOpacity="0.58" />
          </svg>
        )}
        {archetype === 'map' && (
          <svg className="dw-fwc-mini-svg" viewBox="0 0 320 92">
            <rect width="320" height="92" rx="7" fill="var(--fwc-map-paper)" />
            {/* 退后一层无竖线纸感目录栏 */}
            <rect x="10" y="10" width="14" height="12" rx="3.5" fill="#4f46e5" />
            <path d="M13 19V13l4 3.5L21 13v6" fill="none" stroke="#ffffff" strokeWidth="1.35" strokeLinecap="round" strokeLinejoin="round" />
            <rect x="29" y="13.5" width="30" height="5" rx="2.5" fill="var(--fwc-ink)" fillOpacity="0.72" />
            <rect x="10" y="29" width="54" height="9" rx="4.5" fill="#4f46e5" fillOpacity="0.13" />
            <rect x="16" y="31.5" width="34" height="4" rx="2" fill="#4f46e5" />
            <rect x="16" y="43" width="40" height="4" rx="2" fill="var(--fwc-ink)" fillOpacity="0.22" />
            <rect x="16" y="52" width="34" height="4" rx="2" fill="var(--fwc-ink)" fillOpacity="0.18" />
            <rect x="16" y="61" width="44" height="4" rx="2" fill="var(--fwc-ink)" fillOpacity="0.18" />
            {/* 右侧无外框一叠纸主画布（--paper-lift 明度分层，零横竖线） */}
            <rect x="74" y="9" width="237" height="74" rx="9" fill="var(--fwc-card)" />
            <rect x="86" y="17" width="64" height="6" rx="3" fill="var(--fwc-ink)" fillOpacity="0.74" />
            <rect x="206" y="15.5" width="46" height="9" rx="4.5" fill="var(--fwc-pill)" />
            <rect x="257" y="15.5" width="42" height="9" rx="4.5" fill="#4f46e5" />
            {/* 网页托管风紧凑卡片与柔和无框行 */}
            <rect x="86" y="32" width="68" height="42" rx="6" fill="var(--fwc-map-paper)" />
            <rect x="92" y="37" width="56" height="19" rx="3.5" fill="#4f46e5" fillOpacity="0.12" />
            <rect x="92" y="61" width="40" height="4.2" rx="2" fill="var(--fwc-ink)" fillOpacity="0.56" />
            <rect x="161" y="32" width="68" height="42" rx="6" fill="var(--fwc-map-paper)" />
            <rect x="167" y="37" width="56" height="19" rx="3.5" fill="var(--fwc-pill)" />
            <rect x="167" y="61" width="44" height="4.2" rx="2" fill="var(--fwc-ink)" fillOpacity="0.56" />
            <rect x="236" y="32" width="63" height="42" rx="6" fill="var(--fwc-map-paper)" />
            <rect x="242" y="37" width="51" height="19" rx="3.5" fill="var(--fwc-pill)" />
            <rect x="242" y="61" width="35" height="4.2" rx="2" fill="var(--fwc-ink)" fillOpacity="0.56" />
          </svg>
        )}
        {archetype === 'llmgw' && (
          <svg className="dw-fwc-mini-svg" viewBox="0 0 320 92">
            <rect width="320" height="92" rx="7" fill="#0f1219" />
            {/* 224px 六组石墨语义侧栏 */}
            <rect x="0" y="0" width="66" height="92" rx="7" fill="#151923" />
            <circle cx="14" cy="13" r="4.5" fill="#7c3aed" />
            <rect x="23" y="10.5" width="32" height="5" rx="2.5" fill="#eceef4" fillOpacity="0.86" />
            <rect x="8" y="25" width="50" height="9" rx="4" fill="#7c3aed" fillOpacity="0.24" />
            <rect x="13" y="27.5" width="32" height="4" rx="2" fill="#c4b5fd" />
            <rect x="13" y="39" width="36" height="3.8" rx="1.9" fill="#94a3b8" fillOpacity="0.45" />
            <rect x="13" y="48" width="30" height="3.8" rx="1.9" fill="#94a3b8" fillOpacity="0.4" />
            <rect x="13" y="57" width="40" height="3.8" rx="1.9" fill="#94a3b8" fillOpacity="0.4" />
            <rect x="8" y="76" width="50" height="8" rx="3.5" fill="#1e2433" />
            {/* 顶栏 RequestID 检索 + 星云紫主按钮 */}
            <rect x="76" y="9" width="108" height="9" rx="4" fill="#181d29" />
            <rect x="262" y="9" width="48" height="9" rx="4" fill="#7c3aed" />
            {/* 贴边全宽遥测分布条与毫秒调用链行 */}
            <rect x="76" y="25" width="74" height="18" rx="4.5" fill="#161b26" />
            <rect x="82" y="31" width="36" height="5.5" rx="2" fill="#a78bfa" />
            <rect x="155" y="25" width="74" height="18" rx="4.5" fill="#161b26" />
            <rect x="161" y="31" width="44" height="5.5" rx="2" fill="#34d399" />
            <rect x="234" y="25" width="76" height="18" rx="4.5" fill="#161b26" />
            <rect x="240" y="31" width="30" height="5.5" rx="2" fill="#38bdf8" />
            <rect x="76" y="49" width="234" height="10" rx="3.5" fill="#161b26" />
            <circle cx="84" cy="54" r="2.2" fill="#34d399" />
            <rect x="91" y="52" width="84" height="4" rx="2" fill="#e2e8f0" fillOpacity="0.72" />
            <rect x="268" y="52" width="34" height="4" rx="2" fill="#a78bfa" fillOpacity="0.8" />
            <rect x="76" y="63" width="234" height="10" rx="3.5" fill="#161b26" />
            <circle cx="84" cy="68" r="2.2" fill="#34d399" />
            <rect x="91" y="66" width="68" height="4" rx="2" fill="#e2e8f0" fillOpacity="0.62" />
            <rect x="268" y="66" width="34" height="4" rx="2" fill="#34d399" fillOpacity="0.75" />
            <rect x="76" y="77" width="234" height="8" rx="3.5" fill="#161b26" />
          </svg>
        )}
        {archetype === 'mobile' && (
          <svg className="dw-fwc-mini-svg" viewBox="0 0 320 92">
            <rect width="320" height="92" rx="7" fill="var(--fwc-shell-sunken)" />
            <rect x="112" y="5" width="96" height="82" rx="10" fill="var(--fwc-card)" />
            <rect x="146" y="9" width="28" height="3" rx="1.5" fill="var(--fwc-ink)" fillOpacity="0.2" />
            <rect x="120" y="16" width="80" height="18" rx="5" fill="#0284c7" fillOpacity="0.14" />
            <rect x="126" y="22" width="44" height="5" rx="2.5" fill="#0284c7" />
            <rect x="120" y="38" width="80" height="15" rx="4.5" fill="var(--fwc-pill)" />
            <rect x="120" y="56" width="80" height="13" rx="4.5" fill="var(--fwc-pill)" />
            <rect x="120" y="73" width="80" height="9" rx="4.5" fill="#0284c7" />
          </svg>
        )}
        {archetype === 'custom' && (
          <svg className="dw-fwc-mini-svg" viewBox="0 0 320 92">
            <rect width="320" height="92" rx="7" fill="var(--fwc-shell-sunken)" />
            <rect x="10" y="10" width="52" height="72" rx="6" fill="var(--fwc-card)" />
            <rect x="16" y="18" width="36" height="7" rx="3.5" fill={customAccent} fillOpacity="0.2" />
            <rect x="16" y="31" width="30" height="4.5" rx="2.2" fill="var(--fwc-ink)" fillOpacity="0.22" />
            <rect x="16" y="40" width="34" height="4.5" rx="2.2" fill="var(--fwc-ink)" fillOpacity="0.16" />
            <rect x="70" y="10" width="240" height="72" rx="7" fill="var(--fwc-card)" />
            <rect x="82" y="18" width="66" height="6.5" rx="3.2" fill="var(--fwc-ink)" fillOpacity="0.7" />
            <rect x="252" y="17" width="46" height="9" rx="4.5" fill={customAccent} />
            <rect x="82" y="34" width="104" height="38" rx="6" fill="var(--fwc-pill)" />
            <rect x="194" y="34" width="104" height="38" rx="6" fill="var(--fwc-pill)" />
          </svg>
        )}
      </span>
      <span className="dw-fwc-caption-row">
        <span className="dw-fwc-caption-lead">
          {colors.length > 0 && (
            <span className="dw-fwc-dots" aria-label="框架主色与表面令牌">
              {colors.slice(0, 4).map(color => (
                <i key={color.name} title={color.name} style={{ backgroundColor: color.light }} />
              ))}
            </span>
          )}
          <span className="dw-fwc-caption-text">{ARCHETYPE_CAPTION[archetype]}</span>
        </span>
        <small>{rules ? `${rules} 条规则 · 五板齐全` : '五板规范齐全'}</small>
      </span>
    </span>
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
