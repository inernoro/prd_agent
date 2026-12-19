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

export function FrameworkPreview({ material, ruleCount }: { material: DesignMaterial; ruleCount?: number }) {
  const colors = colorsOf(material);
  const sizes = typeOf(material);
  const rules = ruleCount ?? designFrameworkRules(material.rules ?? '').size;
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
        <small>{rules ? `${rules} 条核心规则 · 五画板齐全` : '五画板规范齐全'}</small>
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
