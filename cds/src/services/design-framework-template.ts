/* CDS 设计框架 · MCP 代码框架模板生成与合规校验服务
 *
 * 为外部与子智能体通过标准 MCP (POST /api/projects/:projectId/design/boards-mcp) 提供：
 * 1. cds_framework_list          —— 查询当前项目可用设计框架、已采用版本与生效约束档位
 * 2. cds_framework_get_template  —— 获取权威框架契约 + 可运行代码框架模板（tokens.css + React TSX 页面骨架 + prototype-build 工程包 + 1:1 真实外壳 HTML5 交互原型骨架）
 * 3. cds_framework_validate      —— 对 TSX / CSS / HTML 源码执行框架门禁与尺度/主题/对比度/无 Emoji/隐藏属性冲突/严格色板自动合规校验
 */
import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { BUILTIN_FRAMEWORK_ORDER, BUILTIN_FRAMEWORK_PROFILES } from '../shared/builtin-framework-profiles.js';
import { cdsHoleImage } from '../shared/cds-hole.js';
import {
  DEFAULT_ACTIVE_GOVERNANCE_TIER,
  GOVERNANCE_TIERS,
  resolveFrameworkProfile,
  type DesignFrameworkProfile,
  type GovernanceTierId,
} from '../shared/design-framework-profile.js';
import type { DesignFramework, DesignWorkspace, FrameworkRevision } from '../shared/design-workspace.js';

export type WorkspaceFrameworkSlice = Pick<DesignWorkspace, 'frameworks' | 'frameworkGovernance'>;

export type FrameworkTemplateTarget = 'all' | 'react-tsx' | 'prototype-bundle' | 'html-prototype';

export interface FrameworkTemplateRequest {
  frameworkId?: string;
  featureTitle?: string;
  featureSubtitle?: string;
  featureRoute?: string;
  featureSlug?: string;
  navActiveKey?: string;
  target?: FrameworkTemplateTarget;
}

export interface FrameworkValidateIssue {
  ruleId: string;
  severity: 'error' | 'warning';
  source: 'tsx' | 'css' | 'html' | 'general';
  message: string;
  evidence?: string;
  fixHint: string;
}

export interface FrameworkValidateRequest {
  frameworkId?: string;
  tsx?: string;
  css?: string;
  html?: string;
  tier?: GovernanceTierId;
  strict?: boolean;
}

export interface FrameworkValidateResult {
  passed: boolean;
  projectId: string;
  frameworkId: string;
  adoptedVersion: number | null;
  effectiveTier: GovernanceTierId;
  strictMode: boolean;
  errorCount: number;
  warningCount: number;
  summary: string;
  checks: Array<{ ruleId: string; name: string; status: 'passed' | 'failed' | 'warning' | 'skipped' }>;
  issues: FrameworkValidateIssue[];
}

type CdsRailNavSpec = {
  appNavKey: string;
  railKey: string;
  shortLabel: string;
  fullLabel: string;
  svgInner: string;
};

const CDS_TOP_RAIL_ITEMS: ReadonlyArray<CdsRailNavSpec> = [
  {
    appNavKey: 'projects',
    railKey: 'projects',
    shortLabel: '项目',
    fullLabel: '项目列表',
    svgInner:
      '<rect x="3" y="3" width="7" height="7" rx="1.5"/><rect x="14" y="3" width="7" height="7" rx="1.5"/><rect x="3" y="14" width="7" height="7" rx="1.5"/><rect x="14" y="14" width="7" height="7" rx="1.5"/>',
  },
  {
    appNavKey: 'release-center',
    railKey: 'release',
    shortLabel: '发布',
    fullLabel: '发布中心',
    svgInner: '<path d="M12 3v12m0-12-4 4m4-4 4 4M4 17v2a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2v-2"/>',
  },
  {
    appNavKey: 'task-schedule',
    railKey: 'tasks',
    shortLabel: '任务',
    fullLabel: '任务调度',
    svgInner: '<circle cx="12" cy="12" r="9"/><path d="M12 7v5l3 2"/>',
  },
  {
    appNavKey: 'reports',
    railKey: 'reports',
    shortLabel: '报告',
    fullLabel: '巡检报告',
    svgInner:
      '<path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z"/><path d="M14 2v6h6M8 13h8M8 17h5"/>',
  },
  {
    appNavKey: 'status',
    railKey: 'monitor',
    shortLabel: '监控',
    fullLabel: '运行监控',
    svgInner: '<path d="M3 12h4l3-8 4 16 3-8h4"/>',
  },
  {
    appNavKey: 'code-reviews',
    railKey: 'reviews',
    shortLabel: '审查',
    fullLabel: '代码审查',
    svgInner: '<circle cx="11" cy="11" r="7"/><path d="m21 21-4.3-4.3"/>',
  },
  {
    appNavKey: 'engineering-planning',
    railKey: 'planning',
    shortLabel: '规划',
    fullLabel: '工程规划',
    svgInner: '<circle cx="12" cy="12" r="9"/><circle cx="12" cy="12" r="4"/>',
  },
  {
    appNavKey: 'design',
    railKey: 'design',
    shortLabel: '设计',
    fullLabel: '设计工作台',
    svgInner: '<path d="m12 3 9 4.5-9 4.5-9-4.5L12 3Z"/><path d="m3 12 9 4.5 9-4.5M3 16.5 12 21l9-4.5"/>',
  },
];

function resolveCdsNavKey(rawKey?: string): CdsRailNavSpec {
  const clean = (rawKey ?? '').trim().toLowerCase();
  const matched = CDS_TOP_RAIL_ITEMS.find(
    item =>
      item.appNavKey === clean ||
      item.railKey === clean ||
      item.shortLabel === clean ||
      item.fullLabel === clean,
  );
  return matched ?? CDS_TOP_RAIL_ITEMS[4]; // 默认监控 (status / monitor)
}

function resolveGitBaselineSha(): string {
  try {
    const sha = execFileSync('git', ['rev-parse', 'HEAD'], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
    }).trim();
    if (/^[0-9a-f]{7,40}$/i.test(sha)) return sha;
  } catch {
    /* 非 Git 工作目录兜底 */
  }
  return '0000000000000000000000000000000000000000';
}

function sanitizeText(value: unknown, fallback: string, maxLen = 80): string {
  if (typeof value !== 'string') return fallback;
  const trimmed = value.trim().slice(0, maxLen);
  return trimmed || fallback;
}

function toPascalIdentifier(slug: string, fallback = 'FeatureInventory'): string {
  const parts = slug
    .replace(/[^a-zA-Z0-9_-]+/g, '-')
    .split(/[-_]+/)
    .filter(Boolean);
  if (parts.length === 0) return fallback;
  const joined = parts.map(p => p.charAt(0).toUpperCase() + p.slice(1)).join('');
  return /^[A-Za-z]/.test(joined) ? joined : `${fallback}${joined}`;
}

function escapeHtmlText(text: string): string {
  return text
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function escapeJsxText(text: string): string {
  return escapeHtmlText(text)
    .replace(/\{/g, '&#123;')
    .replace(/\}/g, '&#125;');
}

function escapeBlockComment(text: string): string {
  return text.replace(/\*\//g, '* /');
}

function toSafeJsLiteral(text: string): string {
  return JSON.stringify(text).replace(/<\//g, '<\\/');
}

function stripForbiddenContractChars(text: string): string {
  return text.replace(/[\u{1F300}-\u{1FAFF}\u{2600}-\u{27BF}\u{2460}-\u{2473}\u{2776}-\u{277F}\u{FE0F}]/gu, '');
}

function resolveActiveTier(
  workspace: WorkspaceFrameworkSlice | undefined,
  effectiveRevision: FrameworkRevision | undefined,
  profile: DesignFrameworkProfile,
  overrideTier?: unknown,
): GovernanceTierId {
  if (overrideTier === 'strict' || overrideTier === 'standard' || overrideTier === 'loose') {
    return overrideTier;
  }
  const rawTokens = effectiveRevision?.material?.tokens as { profile?: { defaultTier?: unknown } } | undefined;
  const revTier = rawTokens?.profile?.defaultTier;
  if (revTier === 'strict' || revTier === 'standard' || revTier === 'loose') {
    return revTier;
  }
  const govTier = workspace?.frameworkGovernance?.activeTier;
  if (govTier === 'strict' || govTier === 'standard' || govTier === 'loose') {
    return govTier;
  }
  return profile.defaultTier ?? DEFAULT_ACTIVE_GOVERNANCE_TIER;
}

function collectWorkspaceFrameworks(workspace?: WorkspaceFrameworkSlice): Array<{
  framework?: DesignFramework;
  effectiveRevision?: FrameworkRevision;
  profile: DesignFrameworkProfile;
  title: string;
  adoptedVersion: number | null;
  latestVersion: number;
}> {
  const fromWorkspace = workspace?.frameworks ?? [];
  if (fromWorkspace.length > 0) {
    return fromWorkspace.map(fw => {
      const latest = fw.versions[fw.versions.length - 1];
      const adoptedRev = [...fw.versions].reverse().find(v => Boolean(v.adoption));
      const effectiveRevision = adoptedRev ?? latest;
      const profile = resolveFrameworkProfile(fw, effectiveRevision);
      return {
        framework: fw,
        effectiveRevision,
        profile,
        title: effectiveRevision?.title ?? profile.displayTitle,
        adoptedVersion: adoptedRev?.version ?? null,
        latestVersion: latest?.version ?? profile.agentManifest.version,
      };
    });
  }
  return BUILTIN_FRAMEWORK_ORDER.map(id => {
    const profile = BUILTIN_FRAMEWORK_PROFILES[id];
    return {
      framework: undefined,
      effectiveRevision: undefined,
      profile,
      title: profile.displayTitle,
      adoptedVersion: profile.agentManifest.version,
      latestVersion: profile.agentManifest.version,
    };
  });
}

const PROTOTYPE_BUNDLE_SUPPORTED_MODULES = new Set(['cds/web', 'prd-admin']);

function supportsPrototypeBundle(profile: DesignFrameworkProfile): boolean {
  return PROTOTYPE_BUNDLE_SUPPORTED_MODULES.has(profile.agentManifest.repoModule);
}

export function listProjectFrameworksForMcp(projectId: string, workspace?: WorkspaceFrameworkSlice) {
  const rows = collectWorkspaceFrameworks(workspace);
  return {
    projectId,
    count: rows.length,
    governanceTiers: GOVERNANCE_TIERS.map(t => ({
      id: t.id,
      name: t.name,
      badge: t.scopeBadge,
      gateRule: t.gatePolicy,
    })),
    frameworks: rows.map(({ effectiveRevision, profile, title, adoptedVersion, latestVersion }) => {
      const activeTier = resolveActiveTier(workspace, effectiveRevision, profile);
      const tierSpec = GOVERNANCE_TIERS.find(t => t.id === activeTier) ?? GOVERNANCE_TIERS[2];
      const bundleSupported = supportsPrototypeBundle(profile);
      return {
        id: profile.id,
        name: title,
        displayTitle: profile.displayTitle,
        systemKey: profile.systemKey,
        systemName: profile.systemName,
        adoptedVersion,
        latestVersion,
        activeTier,
        activeTierBadge: tierSpec.scopeBadge,
        repoModule: profile.agentManifest.repoModule,
        shellComponent: profile.agentManifest.shellComponent,
        shellMarker: profile.agentManifest.shellMarker,
        tokensSource: profile.agentManifest.tokensSource,
        targetEnv: profile.targetEnv,
        humanRecognitionOneLiner: profile.humanRecognitionOneLiner,
        prototypeBundleSupported: bundleSupported,
        availableTargets: bundleSupported
          ? ['all', 'react-tsx', 'prototype-bundle', 'html-prototype']
          : ['all', 'react-tsx', 'html-prototype'],
      };
    }),
  };
}

/* -------------------------------------------------------------------------- */
/*  真实项目根令牌抽取器（直读仓库真实 CSS，确保草稿与项目线上 1:1 同源）     */
/* -------------------------------------------------------------------------- */

export interface CanonicalProjectCssTokens {
  frameworkId: string;
  sourceFile: string;
  liveSynced: boolean;
  tokenCount: number;
  lightVars: Record<string, string>;
  darkVars: Record<string, string>;
}

const CANONICAL_TOKEN_FILES: Record<string, string> = {
  'FW-CDS-UI': 'cds/web/src/index.css',
  'FW-MAP-ADMIN': 'prd-admin/src/styles/tokens.css',
  'FW-LLMGW': 'llmgw/web/src/theme.css',
};

const CDS_CANONICAL_TOKEN_KEYS = new Set([
  '--background', '--foreground', '--foreground-muted', '--card', '--card-foreground',
  '--primary', '--primary-hover', '--primary-foreground', '--primary-soft', '--primary-ink',
  '--secondary', '--secondary-foreground', '--muted', '--muted-foreground', '--accent',
  '--accent-foreground', '--destructive', '--destructive-hover', '--destructive-foreground',
  '--border', '--input', '--ring', '--surface-base', '--surface-raised', '--surface-sunken',
  '--hairline', '--hairline-strong', '--ok', '--ok-soft', '--ok-ink', '--warn', '--warn-soft',
  '--warn-ink', '--bad', '--bad-soft', '--info', '--info-soft', '--code-bg', '--code-fg',
]);

function extractCssVarsFromBlock(blockBody: string, allowedKeys?: ReadonlySet<string>): Record<string, string> {
  const vars: Record<string, string> = {};
  const re = /(--[a-z0-9_-]+)\s*:\s*([^;{}]+);/gi;
  let m: RegExpExecArray | null;
  while ((m = re.exec(blockBody)) !== null) {
    const key = m[1].trim();
    const val = m[2].replace(/\s+/g, ' ').trim();
    if (!val || /url\(/i.test(val)) continue;
    if (allowedKeys && !allowedKeys.has(key)) continue;
    vars[key] = val;
  }
  return vars;
}

function findSelectorBlockBody(css: string, selectorRe: RegExp): string {
  const match = selectorRe.exec(css);
  if (!match) return '';
  const openIdx = css.indexOf('{', match.index + match[0].length - 1);
  if (openIdx < 0) return '';
  let depth = 0;
  for (let i = openIdx; i < css.length; i += 1) {
    if (css[i] === '{') depth += 1;
    else if (css[i] === '}') {
      depth -= 1;
      if (depth === 0) return css.slice(openIdx + 1, i);
    }
  }
  return '';
}

const canonicalTokenCache = new Map<string, CanonicalProjectCssTokens>();

export function extractCanonicalProjectCssTokens(frameworkId: string): CanonicalProjectCssTokens {
  const normalizedId = frameworkId.trim().toUpperCase();
  const cached = canonicalTokenCache.get(normalizedId);
  if (cached) return cached;

  const relFile = CANONICAL_TOKEN_FILES[normalizedId] ?? '';
  const empty: CanonicalProjectCssTokens = {
    frameworkId: normalizedId,
    sourceFile: relFile,
    liveSynced: false,
    tokenCount: 0,
    lightVars: {},
    darkVars: {},
  };
  if (!relFile) {
    canonicalTokenCache.set(normalizedId, empty);
    return empty;
  }

  try {
    const repoRoot = fileURLToPath(new URL('../../..', import.meta.url));
    const absPath = path.join(repoRoot, relFile);
    if (!existsSync(absPath)) {
      canonicalTokenCache.set(normalizedId, empty);
      return empty;
    }
    const rawCss = readFileSync(absPath, 'utf8');
    let lightVars: Record<string, string> = {};
    let darkVars: Record<string, string> = {};

    if (normalizedId === 'FW-CDS-UI') {
      const lightBody = findSelectorBlockBody(rawCss, /\[data-theme=['"]light['"]\][^{]*\{/);
      const darkBody = findSelectorBlockBody(rawCss, /\[data-theme=['"]dark['"]\][^{]*\{/);
      lightVars = extractCssVarsFromBlock(lightBody, CDS_CANONICAL_TOKEN_KEYS);
      darkVars = extractCssVarsFromBlock(darkBody, CDS_CANONICAL_TOKEN_KEYS);
    } else if (normalizedId === 'FW-LLMGW') {
      const llmgwKeys = new Set([
        '--fs-title', '--fs-metric', '--fs-heading', '--fs-body', '--fs-secondary', '--fs-caption', '--fs-micro',
        '--fw-body', '--fw-medium', '--fw-strong', '--fw-title', '--lh-body', '--lh-title', '--ls-title',
      ]);
      const rootBody = findSelectorBlockBody(rawCss, /:root\s*\{/);
      lightVars = extractCssVarsFromBlock(rootBody, llmgwKeys);
      darkVars = { ...lightVars };
    } else if (normalizedId === 'FW-MAP-ADMIN') {
      const mapKeys = new Set(['--radius', '--font-sans', '--font-mono']);
      const rootBody = findSelectorBlockBody(rawCss, /:root\s*\{/);
      lightVars = extractCssVarsFromBlock(rootBody, mapKeys);
      darkVars = { ...lightVars };
    }

    const tokenCount = new Set([...Object.keys(lightVars), ...Object.keys(darkVars)]).size;
    const result: CanonicalProjectCssTokens = {
      frameworkId: normalizedId,
      sourceFile: relFile,
      liveSynced: tokenCount > 0,
      tokenCount,
      lightVars,
      darkVars,
    };
    canonicalTokenCache.set(normalizedId, result);
    return result;
  } catch {
    canonicalTokenCache.set(normalizedId, empty);
    return empty;
  }
}

/* -------------------------------------------------------------------------- */
/*  FW-CDS-UI 1:1 权威根令牌与外壳代码框架 CSS（零 >3px 字面量、深浅同源）    */
/* -------------------------------------------------------------------------- */

function applyCanonicalTokenOverrides(baseCss: string, canonical: CanonicalProjectCssTokens): string {
  if (!canonical.liveSynced) return baseCss;
  const patchBlock = (css: string, selectorAnchor: string, vars: Record<string, string>) => {
    const start = css.indexOf(selectorAnchor);
    if (start < 0) return css;
    const open = css.indexOf('{', start);
    const close = css.indexOf('}', open);
    if (open < 0 || close < 0) return css;
    let body = css.slice(open + 1, close);
    for (const [key, val] of Object.entries(vars)) {
      if (/\d+(?:\.\d+)?px\b/i.test(val) && Number(val.match(/(\d+(?:\.\d+)?)px/i)?.[1] ?? 0) > 3) continue;
      const escaped = key.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      const declRe = new RegExp(`(${escaped}\\s*:\\s*)([^;]+)(;)`);
      if (declRe.test(body)) {
        body = body.replace(declRe, `$1${val}$3`);
      }
    }
    return css.slice(0, open + 1) + body + css.slice(close);
  };
  let next = patchBlock(baseCss, "[data-theme='light'], :root:not([data-theme='dark'])", canonical.lightVars);
  next = patchBlock(next, "[data-theme='dark']", canonical.darkVars);
  return next;
}

function buildCdsTokensCss(canonical?: CanonicalProjectCssTokens): string {
  const base = `/* FW-CDS-UI 权威代码框架样式表 — 1:1 同步自 cds/web/src/index.css
 * 核心铁律：
 * 1. html { font-size: 85% } 全局工程尺度，所有 >= 4px 的尺寸一律使用 rem（仅 1-3px 细线保留 px）。
 * 2. [data-theme="light"] 与 [data-theme="dark"] 双主题完整定义，严禁暗色兜底或白天硬编码深色块。
 * 3. --primary-foreground 在双主题下均为 222 24% 8%（深近黑墨字），保证炽橙主按钮对比度 >= 7.8:1。
 */
html {
  font-size: 85%;
  height: 100%;
}

html[data-ui-scale='80'] { font-size: 80%; }
html[data-ui-scale='100'] { font-size: 100%; }

:root {
  --workspace-standard: 77.5rem;
  --workspace-wide: 90rem;
  --radius: 0.625rem;
  --cds-font-sans: 'Inter Variable', 'Inter', -apple-system, BlinkMacSystemFont, 'Segoe UI', sans-serif;
  --cds-font-mono: 'JetBrains Mono Variable', 'JetBrains Mono', ui-monospace, SFMono-Regular, Menlo, Consolas, monospace;
  --cds-font-cjk: 'PingFang SC', 'Hiragino Sans GB', 'Microsoft YaHei', sans-serif;
}

[data-theme='light'], :root:not([data-theme='dark']) {
  color-scheme: light;
  --background: 30 30% 95%;
  --foreground: 24 20% 15%;
  --foreground-muted: 24 12% 32%;
  --card: 0 0% 100%;
  --card-foreground: 24 20% 15%;
  --primary: 24 90% 50%;
  --primary-hover: 24 90% 47%;
  --primary-foreground: 222 24% 8%;
  --primary-soft: 30 80% 94%;
  --primary-ink: 24 85% 38%;
  --secondary: 30 20% 90%;
  --secondary-foreground: 24 20% 15%;
  --muted: 30 18% 92%;
  --muted-foreground: 24 10% 40%;
  --accent: 30 22% 88%;
  --accent-foreground: 24 20% 15%;
  --destructive: 0 65% 50%;
  --destructive-hover: 0 65% 45%;
  --destructive-foreground: 0 0% 100%;
  --border: 30 15% 82%;
  --input: 30 15% 88%;
  --ring: 24 85% 38%;
  --surface-base: 30 28% 96%;
  --surface-raised: 0 0% 100%;
  --surface-sunken: 30 24% 91%;
  --hairline: 30 15% 84%;
  --hairline-strong: 30 12% 70%;
  --ok: 161 94% 30%;
  --ok-soft: 160 60% 95%;
  --ok-ink: 161 94% 22%;
  --warn: 32 95% 44%;
  --warn-soft: 38 90% 95%;
  --warn-ink: 32 95% 32%;
  --bad: 0 74% 42%;
  --bad-soft: 0 85% 96%;
  --info: 201 98% 39%;
  --info-soft: 199 85% 95%;
  --code-bg: 30 24% 93%;
  --code-fg: 24 20% 20%;
  --shadow-card:
    0 0 0 1px hsl(30 15% 86%),
    inset 0 1px 0 hsl(0 0% 100% / 0.9),
    0 1px 2px hsl(24 30% 20% / 0.05),
    0 0.5rem 1.5rem -0.75rem hsl(24 30% 20% / 0.12);
}

[data-theme='dark'] {
  color-scheme: dark;
  --background: 240 5% 8%;
  --foreground: 240 6% 90%;
  --foreground-muted: 240 5% 74%;
  --card: 240 4% 12%;
  --card-foreground: 240 6% 90%;
  --primary: 24 100% 60%;
  --primary-hover: 24 100% 55%;
  --primary-foreground: 222 24% 8%;
  --primary-soft: 24 60% 12%;
  --primary-ink: 24 100% 60%;
  --secondary: 240 4% 16%;
  --secondary-foreground: 240 6% 90%;
  --muted: 240 4% 14%;
  --muted-foreground: 240 4% 60%;
  --accent: 240 4% 18%;
  --accent-foreground: 240 6% 95%;
  --destructive: 0 70% 59%;
  --destructive-hover: 0 70% 64%;
  --destructive-foreground: 0 50% 5%;
  --border: 240 4% 18%;
  --input: 240 4% 16%;
  --ring: 24 100% 60%;
  --surface-base: 222 14% 6%;
  --surface-raised: 222 12% 13%;
  --surface-sunken: 222 16% 4%;
  --hairline: 222 10% 18%;
  --hairline-strong: 222 10% 26%;
  --ok: 158 64% 52%;
  --ok-soft: 160 40% 10%;
  --ok-ink: 158 64% 52%;
  --warn: 43 96% 56%;
  --warn-soft: 38 45% 10%;
  --warn-ink: 43 96% 56%;
  --bad: 0 91% 71%;
  --bad-soft: 0 45% 12%;
  --info: 199 95% 74%;
  --info-soft: 199 45% 11%;
  --code-bg: 222 16% 4%;
  --code-fg: 240 6% 86%;
  --shadow-card:
    0 0 0 1px hsl(var(--hairline)),
    inset 0 1px 0 hsl(0 0% 100% / 0.06),
    0 1px 2px rgb(0 0 0 / 0.32),
    0 0.75rem 1.75rem -0.75rem rgb(0 0 0 / 0.5);
}

*, *::before, *::after { box-sizing: border-box; }
[hidden] { display: none !important; }

body {
  margin: 0;
  height: 100%;
  font-family: var(--cds-font-sans), var(--cds-font-cjk);
  background-color: hsl(var(--surface-sunken));
  color: hsl(var(--foreground));
  -webkit-font-smoothing: antialiased;
  text-rendering: optimizeLegibility;
}

.cds-ident {
  font-family: var(--cds-font-mono);
  letter-spacing: -0.015em;
}

/* 1:1 L 形公共外壳 (.cds-app-shell + .cds-topbar + .cds-rail + .cds-main) */
.cds-app-shell {
  display: grid;
  height: 100vh;
  overflow: hidden;
  background-color: hsl(var(--surface-sunken));
  color: hsl(var(--foreground));
  --cds-rail-w: 4.5rem;
  grid-template-columns: var(--cds-rail-w) minmax(0, 1fr);
  grid-template-rows: auto minmax(0, 1fr);
}

.cds-topbar {
  grid-column: 1 / -1;
  grid-row: 1;
  display: flex;
  align-items: center;
  height: 4.05rem;
  padding-right: 1.16rem;
  gap: 0.25rem;
  background-color: hsl(var(--surface-sunken));
}

.cds-topbar-brand {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: var(--cds-rail-w);
  flex-shrink: 0;
}

.cds-topbar-hamburger {
  display: none;
}

.cds-crumb {
  display: inline-flex;
  align-items: center;
  gap: 0.68rem;
  font-size: 0.98rem;
  font-weight: 450;
  color: hsl(var(--muted-foreground));
  white-space: nowrap;
}

.cds-crumb-root {
  font-size: 1.125rem;
  font-weight: 680;
  color: hsl(var(--foreground));
  letter-spacing: -0.035em;
}

.cds-crumb-sep {
  width: 1px;
  height: 1.04rem;
  background: hsl(var(--hairline));
}

.cds-crumb-current {
  font-weight: 620;
  color: hsl(var(--foreground));
}

.cds-topbar-spacer { flex: 1 1 auto; }

.cds-topbar-actions {
  display: inline-flex;
  align-items: center;
  gap: 0.35rem;
}

.cds-ghost-tool {
  display: inline-flex;
  align-items: center;
  gap: 0.4rem;
  height: 2.125rem;
  padding: 0 0.625rem;
  border: 1px solid transparent;
  border-radius: 0.375rem;
  background: transparent;
  color: hsl(var(--foreground-muted));
  font: inherit;
  font-size: 0.8125rem;
  cursor: pointer;
}

.cds-ghost-tool:hover {
  background: hsl(var(--foreground) / 0.065);
  color: hsl(var(--foreground));
}

.cds-ghost-tool svg { width: 1rem; height: 1rem; }

.cds-instance-pill {
  display: inline-flex;
  align-items: center;
  gap: 0.4rem;
  height: 2.125rem;
  padding: 0 0.625rem;
  margin-left: 0.35rem;
  border-left: 1px solid hsl(var(--hairline));
  color: hsl(var(--foreground-muted));
  font-size: 0.8125rem;
  font-weight: 500;
}

.cds-instance-pill svg { width: 0.95rem; height: 0.95rem; flex-shrink: 0; }

.cds-icon-button,
.cds-notice-bell {
  position: relative;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 2.25rem;
  height: 2.25rem;
  flex-shrink: 0;
  border: 1px solid transparent;
  border-radius: 0.375rem;
  background: transparent;
  color: hsl(var(--foreground-muted));
  cursor: pointer;
}

.cds-icon-button:hover,
.cds-notice-bell:hover {
  background: hsl(var(--foreground) / 0.065);
  color: hsl(var(--foreground));
}

.cds-icon-button svg,
.cds-notice-bell svg { width: 1.25rem; height: 1.25rem; }

.cds-rail {
  grid-column: 1;
  grid-row: 2;
  display: flex;
  min-height: 0;
  flex-direction: column;
  justify-content: space-between;
  overflow-y: auto;
  padding: 0.28rem 0.55rem 0.7rem;
  gap: 0.75rem;
}

.cds-rail-group {
  display: flex;
  flex-direction: column;
  gap: 0.2rem;
}

.cds-rail-footer {
  position: relative;
  display: flex;
  flex-direction: column;
  gap: 0.2rem;
  padding-top: 0.68rem;
}

.cds-rail-footer::before {
  content: '';
  position: absolute;
  top: -0.1rem;
  left: 22%;
  width: 56%;
  height: 1px;
  background: hsl(var(--hairline));
}

.cds-rail-item {
  position: relative;
  display: flex;
  flex-direction: column;
  align-items: center;
  justify-content: center;
  gap: 0.25rem;
  width: 100%;
  min-height: 3.05rem;
  padding: 0.3rem 0.2rem;
  border: 0;
  border-radius: 0.5rem;
  background: transparent;
  color: hsl(var(--foreground-muted));
  font: inherit;
  text-decoration: none;
  cursor: pointer;
}

.cds-rail-item svg {
  width: 1.3rem;
  height: 1.3rem;
  stroke-width: 1.75;
  flex-shrink: 0;
}

.cds-user-avatar {
  display: grid;
  place-items: center;
  width: 1.375rem;
  height: 1.375rem;
  border-radius: 999rem;
  border: 1px solid hsl(var(--hairline-strong));
  background: hsl(var(--accent));
  color: hsl(var(--foreground));
  font-size: 0.5625rem;
  font-weight: 700;
  letter-spacing: -0.02em;
}

.cds-rail-short {
  display: block;
  font-size: 0.6875rem;
  font-weight: 500;
  line-height: 1;
  letter-spacing: 0.02em;
}

.cds-rail-item:not([data-active='true']):hover {
  background: hsl(var(--foreground) / 0.045);
  color: hsl(var(--foreground));
}

.cds-rail-item[data-active='true'] {
  background-color: hsl(var(--surface-raised));
  color: hsl(var(--primary-ink));
  box-shadow: 0 1px 2px hsl(var(--foreground) / 0.06), 0 0 0 1px hsl(var(--foreground) / 0.045);
}

.cds-rail-item[data-active='true'] .cds-rail-short {
  color: hsl(var(--foreground));
  font-weight: 600;
}

.cds-rail-item[data-active='true']::before {
  content: '';
  position: absolute;
  left: -0.14rem;
  top: 50%;
  width: 3px;
  height: 1.18rem;
  transform: translateY(-50%);
  border-radius: 1rem;
  background-color: hsl(var(--primary-ink));
}

/* 内嵌大圆角主工作区 (.cds-main) — 紧凑边缘留白（零 48px 死区）+ 无横线共享原语 */
.cds-main {
  grid-column: 2;
  grid-row: 2;
  min-width: 0;
  min-height: 0;
  overflow-y: auto;
  margin: 0 0.84rem 0.84rem 0;
  padding: 0.75rem 1.125rem 2rem;
  border-radius: 1.15rem;
  background-color: hsl(var(--surface-base));
  box-shadow: 0 0 0 1px hsl(var(--foreground) / 0.07), 0 0.19rem 0.5rem hsl(var(--foreground) / 0.03);
}
@media (min-width: 1536px) {
  .cds-main { padding-inline: 1.375rem; }
}
@media (max-width: 767px) {
  .cds-main { padding: 0.625rem 0.75rem 1.5rem; }
}
.cds-bl-card {
  border: 0;
  border-radius: 0.75rem;
  background-color: hsl(var(--surface-raised));
  box-shadow: 0 0 0 1px hsl(var(--foreground) / 0.055), 0 1px 2px hsl(var(--foreground) / 0.04), 0 0.5rem 1.25rem -0.625rem hsl(var(--foreground) / 0.09);
}
[data-theme='dark'] .cds-bl-card {
  box-shadow: 0 0 0 1px hsl(0 0% 100% / 0.07), inset 0 1px 0 hsl(0 0% 100% / 0.04), 0 0.625rem 1.5rem -0.75rem rgb(0 0 0 / 0.48);
}
.cds-bl-fill {
  min-height: 2rem;
  border: 1px solid transparent;
  border-radius: 0.5rem;
  background-color: hsl(var(--surface-sunken));
  color: hsl(var(--foreground));
}
.cds-bl-pill {
  display: inline-flex;
  align-items: center;
  gap: 0.25rem;
  padding: 0.125rem 0.4375rem;
  border: 0;
  border-radius: 999rem;
  background-color: hsl(var(--surface-sunken));
  color: hsl(var(--muted-foreground));
  font-size: 0.71875rem;
  font-variant-numeric: tabular-nums;
}
.cds-bl-compact-row {
  display: flex;
  align-items: center;
  gap: 0.75rem;
  min-height: 3.125rem;
  padding: 0.375rem 0.625rem;
  border: 0;
  border-radius: 0.5625rem;
  background: transparent;
}
.cds-bl-compact-row:hover {
  background-color: hsl(var(--surface-raised) / 0.86);
}

.cds-workspace {
  width: 100%;
  min-width: 0;
}

/* 按钮体系（唯一炽橙主按钮 + 深墨字；次按钮线框；危险按钮语义红） */
.cds-btn {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  gap: 0.45rem;
  height: 2.25rem;
  padding: 0 0.875rem;
  border-radius: 0.375rem;
  border: 1px solid hsl(var(--hairline));
  background: hsl(var(--surface-raised));
  color: hsl(var(--foreground));
  font: inherit;
  font-size: 0.8125rem;
  font-weight: 500;
  white-space: nowrap;
  cursor: pointer;
}

.cds-btn svg { width: 1.05rem; height: 1.05rem; flex-shrink: 0; }
.cds-btn:hover { border-color: hsl(var(--hairline-strong)); background: hsl(var(--accent) / 0.45); }

.cds-btn--primary {
  border-color: transparent;
  background-color: hsl(var(--primary));
  color: hsl(var(--primary-foreground));
  font-weight: 600;
}

.cds-btn--primary:hover {
  border-color: transparent;
  background-color: hsl(var(--primary-hover));
  color: hsl(var(--primary-foreground));
}

.cds-btn--danger {
  border-color: transparent;
  background-color: hsl(var(--destructive));
  color: hsl(var(--destructive-foreground));
}

/* 模块页头与状态筛选工具条（与 ProjectInventoryLayout 1:1 同构） */
.cds-project-inventory-heading {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 1rem;
  margin-bottom: 1.5rem;
}

.cds-project-inventory-title {
  display: flex;
  align-items: center;
  gap: 0.75rem;
}

.cds-project-inventory-title h1 {
  margin: 0;
  font-size: 1.75rem;
  font-weight: 600;
  letter-spacing: -0.025em;
}

.cds-project-inventory-title > span {
  padding: 0.1rem 0.42rem;
  border: 1px solid hsl(var(--hairline));
  border-radius: 0.25rem;
  background: hsl(var(--muted));
  color: hsl(var(--muted-foreground));
  font-size: 0.75rem;
  font-variant-numeric: tabular-nums;
}

.cds-project-inventory-heading p {
  margin: 0.42rem 0 0;
  color: hsl(var(--muted-foreground));
  font-size: 0.875rem;
}

.cds-project-inventory-actions {
  display: flex;
  align-items: center;
  gap: 0.625rem;
  flex-shrink: 0;
}

.cds-project-inventory-toolbar {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 1rem;
  min-width: 0;
  padding-bottom: 0.375rem;
  margin-bottom: 1.25rem;
  border-bottom: 0;
}

.cds-project-status-filters {
  display: flex;
  align-self: stretch;
  gap: 1.5rem;
  flex-shrink: 0;
}

.cds-project-status-filters > button {
  position: relative;
  display: inline-flex;
  align-items: center;
  gap: 0.5rem;
  min-height: 2.25rem;
  padding: 0;
  border: 0;
  background: transparent;
  color: hsl(var(--muted-foreground));
  font: inherit;
  font-size: 0.875rem;
  white-space: nowrap;
  cursor: pointer;
}

.cds-project-status-filters > button > span {
  padding: 0.05rem 0.35rem;
  border-radius: 0.1875rem;
  background: hsl(var(--muted));
  color: hsl(var(--muted-foreground));
  font-size: 0.6875rem;
  font-variant-numeric: tabular-nums;
}

.cds-project-status-filters > button[aria-pressed='true'] {
  color: hsl(var(--foreground));
  font-weight: 500;
}

.cds-project-status-filters > button[aria-pressed='true']::after {
  content: '';
  position: absolute;
  inset-inline: 0;
  bottom: -0.25rem;
  height: 2px;
  border-radius: 999rem;
  background: hsl(var(--primary));
}

.cds-project-inventory-tools {
  display: flex;
  min-width: 0;
  align-items: center;
  gap: 0.5rem;
}

.cds-project-inventory-search {
  display: flex;
  align-items: center;
  gap: 0.5rem;
  height: 2.25rem;
  min-width: 0;
  width: clamp(14rem, 22vw, 19.5rem);
  padding: 0 0.625rem;
  border: 1px solid transparent;
  border-radius: 0.4375rem;
  background: hsl(var(--surface-sunken));
  color: hsl(var(--muted-foreground));
}

.cds-project-inventory-search:focus-within {
  background: hsl(var(--surface-raised));
  border-color: hsl(var(--primary) / 0.45);
}

.cds-project-inventory-search svg { width: 1rem; height: 1rem; flex-shrink: 0; }

.cds-project-inventory-search input {
  min-width: 0;
  width: 100%;
  border: 0;
  outline: 0;
  background: transparent;
  color: hsl(var(--foreground));
  font: inherit;
  font-size: 0.8125rem;
}

.cds-project-inventory-search kbd {
  padding: 0.08rem 0.35rem;
  border: 0;
  border-radius: 0.25rem;
  background: hsl(var(--surface-raised));
  font-family: var(--cds-font-mono);
  font-size: 0.6875rem;
}

.cds-project-inventory-tools select {
  height: 2.25rem;
  min-width: 0;
  max-width: 11.5rem;
  padding: 0 0.75rem;
  border: 1px solid transparent;
  border-radius: 0.4375rem;
  background: hsl(var(--surface-sunken));
  color: hsl(var(--foreground-muted));
  font: inherit;
  font-size: 0.8125rem;
}

.cds-project-view-switch {
  display: inline-flex;
  height: 2.25rem;
  padding: 0.125rem;
  border: 0;
  border-radius: 0.4375rem;
  background: hsl(var(--surface-sunken));
}

.cds-project-view-switch button {
  display: grid;
  place-items: center;
  width: 2rem;
  border: 0;
  border-radius: 0.1875rem;
  background: transparent;
  color: hsl(var(--muted-foreground));
  cursor: pointer;
}

.cds-project-view-switch button svg { width: 1.125rem; height: 1.125rem; }

.cds-project-view-switch button[aria-pressed='true'] {
  background: hsl(var(--accent));
  color: hsl(var(--foreground));
}

/* 卡片网格与语义状态（React .cds-project-* 与 HTML .cds-entity-* 同源对齐） */
.cds-card-grid,
.cds-project-inventory-grid {
  display: grid;
  grid-template-columns: repeat(auto-fill, minmax(min(100%, var(--cds-card-min, 20rem)), 1fr));
  align-items: stretch;
  gap: 1.125rem;
}

.cds-card-grid[data-view='list'],
.cds-project-inventory--list {
  grid-template-columns: minmax(0, 1fr);
  gap: 0.625rem;
}

.cds-surface {
  background-color: hsl(var(--surface-base));
  color: hsl(var(--foreground));
  border-radius: var(--radius);
}

.cds-surface-raised {
  background-color: hsl(var(--surface-raised));
  color: hsl(var(--foreground));
  border-radius: var(--radius);
}

.cds-surface-sunken {
  background-color: hsl(var(--surface-sunken));
  color: hsl(var(--foreground));
  border-radius: var(--radius);
}

.cds-hairline { border: 1px solid hsl(var(--hairline)); }

.cds-entity-card,
.cds-project-card {
  display: flex;
  flex-direction: column;
  min-width: 0;
  border: 0;
  border-radius: 0.625rem;
  background: hsl(var(--surface-raised));
  box-shadow: var(--shadow-card);
  transition: box-shadow 150ms ease, transform 150ms ease;
  cursor: pointer;
}

.cds-entity-card:hover,
.cds-project-card:hover {
  box-shadow: 0 0 0 1px hsl(var(--primary) / 0.35), 0 0.5rem 1.25rem -0.625rem hsl(var(--foreground) / 0.14);
}

.cds-entity-card[data-selected='true'],
.cds-project-card[data-selected='true'] {
  border-color: hsl(var(--primary) / 0.65);
  box-shadow: 0 0 0 1px hsl(var(--primary) / 0.3);
}

.cds-project-card-link {
  display: flex;
  flex: 1 1 auto;
  min-width: 0;
  flex-direction: column;
}

.cds-entity-card-head {
  display: flex;
  align-items: center;
  gap: 0.625rem;
  padding: 1rem 1rem 0;
}

.cds-entity-monogram,
.cds-project-monogram {
  display: grid;
  place-items: center;
  width: 2.125rem;
  height: 2.125rem;
  flex-shrink: 0;
  border: 1px solid hsl(var(--hairline));
  border-radius: 0.3125rem;
  background: hsl(var(--muted));
  color: hsl(var(--foreground-muted));
}

.cds-entity-monogram svg,
.cds-project-monogram svg { width: 1.2rem; height: 1.2rem; }

.cds-entity-card-title-group {
  flex: 1;
  min-width: 0;
}

.cds-entity-card-head h2 {
  margin: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  font-size: 1rem;
  font-weight: 600;
  letter-spacing: -0.015em;
}

.cds-entity-card-sub {
  display: block;
  margin-top: 0.12rem;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  color: hsl(var(--muted-foreground));
  font-size: 0.75rem;
}

.cds-status-pill {
  display: inline-flex;
  align-items: center;
  gap: 0.3125rem;
  padding: 0.15rem 0.5rem;
  border-radius: 999rem;
  font-size: 0.6875rem;
  font-weight: 600;
  white-space: nowrap;
}

.cds-status-pill i {
  width: 0.35rem;
  height: 0.35rem;
  border-radius: 50%;
  background: currentColor;
}

.cds-status-pill[data-tone='ok'] { background: hsl(var(--ok-soft)); color: hsl(var(--ok-ink)); }
.cds-status-pill[data-tone='warn'] { background: hsl(var(--warn-soft)); color: hsl(var(--warn-ink)); }
.cds-status-pill[data-tone='bad'] { background: hsl(var(--bad-soft)); color: hsl(var(--bad)); }
.cds-status-pill[data-tone='info'] { background: hsl(var(--info-soft)); color: hsl(var(--info)); }

.cds-entity-stage {
  display: grid;
  grid-template-columns: minmax(0, 0.88fr) minmax(0, 1.32fr);
  gap: 0.625rem;
  margin: 0.875rem 1rem 0;
}

.cds-entity-focus {
  display: flex;
  flex-direction: column;
  justify-content: center;
  gap: 0.3rem;
  padding: 0.625rem;
  border: 1px solid hsl(var(--hairline));
  border-radius: 0.3125rem;
  background: hsl(var(--accent) / 0.45);
}

.cds-entity-focus strong {
  font-size: 0.9375rem;
  font-weight: 650;
  font-variant-numeric: tabular-nums;
}

.cds-entity-focus small {
  color: hsl(var(--muted-foreground));
  font-size: 0.6875rem;
}

.cds-entity-sublist {
  display: flex;
  flex-direction: column;
  justify-content: center;
  gap: 0.25rem;
  min-width: 0;
}

.cds-entity-subitem {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 0.5rem;
  padding: 0.28rem 0.625rem;
  border-radius: 0.25rem;
  background: hsl(var(--surface-sunken) / 0.7);
  color: hsl(var(--foreground-muted));
  font-size: 0.75rem;
}

.cds-entity-subitem span,
.cds-entity-subitem strong {
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.cds-entity-metrics {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 0.5rem;
  padding: 0.625rem 1rem 0.5rem;
  color: hsl(var(--muted-foreground));
  font-size: 0.75rem;
  font-variant-numeric: tabular-nums;
}

.cds-entity-footer {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 0.625rem;
  margin-top: auto;
  padding: 0.5rem 1rem 0.875rem;
  border-top: 0;
  color: hsl(var(--muted-foreground));
  font-size: 0.6875rem;
}

/* 空状态、异常恢复面板、右侧详情抽屉、模态弹窗与回执提示 */
.cds-state-panel,
.cds-project-inventory-empty {
  display: flex;
  flex-direction: column;
  align-items: center;
  justify-content: center;
  gap: 0.75rem;
  min-height: 13rem;
  padding: 2rem 1.5rem;
  border: 1px dashed hsl(var(--hairline-strong));
  border-radius: 0.625rem;
  background: hsl(var(--surface-raised) / 0.6);
  text-align: center;
}

.cds-state-panel h2 { margin: 0; font-size: 1rem; font-weight: 600; }
.cds-state-panel p { margin: 0; max-width: 28rem; color: hsl(var(--muted-foreground)); font-size: 0.875rem; line-height: 1.55; }

.cds-drawer-backdrop,
.cds-modal-backdrop {
  position: fixed;
  inset: 0;
  z-index: 60;
  display: flex;
  justify-content: flex-end;
  background: hsl(var(--foreground) / 0.28);
}

.cds-modal-backdrop {
  align-items: center;
  justify-content: center;
  padding: 1rem;
}

.cds-drawer-panel,
.cds-branch-detail-drawer {
  display: flex;
  flex-direction: column;
  width: min(100vw, 29rem);
  height: 100%;
  min-height: 0;
  background: hsl(var(--surface-raised));
  border-left: 1px solid hsl(var(--hairline));
  box-shadow: var(--shadow-card);
}

.cds-drawer-head,
.cds-modal-head {
  display: flex;
  align-items: flex-start;
  justify-content: space-between;
  gap: 0.75rem;
  padding: 1.125rem 1.25rem;
  border-bottom: 1px solid hsl(var(--hairline));
}

.cds-drawer-body,
.cds-modal-body {
  flex: 1 1 auto;
  min-height: 0;
  overflow-y: auto;
  padding: 1.25rem;
  display: flex;
  flex-direction: column;
  gap: 1rem;
}

.cds-drawer-foot,
.cds-modal-foot {
  display: flex;
  align-items: center;
  justify-content: flex-end;
  gap: 0.625rem;
  padding: 0.875rem 1.25rem;
  border-top: 1px solid hsl(var(--hairline));
  background: hsl(var(--surface-base));
}

.cds-modal-panel {
  display: flex;
  flex-direction: column;
  width: min(100%, 32rem);
  max-height: 88vh;
  min-height: 0;
  border: 1px solid hsl(var(--hairline));
  border-radius: 0.75rem;
  background: hsl(var(--surface-raised));
  box-shadow: var(--shadow-card);
  overflow: hidden;
}

.cds-field-grid {
  display: grid;
  gap: 0.75rem;
}

.cds-field-label {
  display: flex;
  flex-direction: column;
  gap: 0.35rem;
  font-size: 0.8125rem;
  font-weight: 500;
}

.cds-input {
  height: 2.25rem;
  width: 100%;
  padding: 0 0.75rem;
  border: 1px solid hsl(var(--hairline-strong));
  border-radius: 0.375rem;
  background: hsl(var(--surface-base));
  color: hsl(var(--foreground));
  font: inherit;
  font-size: 0.8125rem;
}

.cds-code-slot {
  padding: 0.75rem 0.875rem;
  border: 1px solid hsl(var(--hairline));
  border-radius: 0.4375rem;
  background: hsl(var(--code-bg));
  color: hsl(var(--code-fg));
  font-family: var(--cds-font-mono);
  font-size: 0.75rem;
  line-height: 1.55;
  overflow-x: auto;
}

.cds-toast {
  position: fixed;
  right: 1.5rem;
  bottom: 1.5rem;
  z-index: 70;
  padding: 0.625rem 1rem;
  border: 1px solid hsl(var(--hairline-strong));
  border-radius: 0.5rem;
  background: hsl(var(--surface-raised));
  color: hsl(var(--foreground));
  box-shadow: var(--shadow-card);
  font-size: 0.8125rem;
}

/* 移动端 (< 768px) 原生 AppBar + 8 项一级导航抽屉，确保 375px 零横向溢出 */
.cds-mobile-drawer {
  position: fixed;
  inset: 0;
  z-index: 80;
  display: none;
}

.cds-mobile-drawer[data-open='true'] {
  display: block;
}

.cds-mobile-drawer-backdrop {
  position: absolute;
  inset: 0;
  background: hsl(var(--foreground) / 0.32);
}

.cds-mobile-drawer-panel {
  position: relative;
  width: min(82vw, 18rem);
  height: 100%;
  padding: 1rem;
  overflow-y: auto;
  background: hsl(var(--surface-sunken));
  border-right: 1px solid hsl(var(--hairline));
  display: flex;
  flex-direction: column;
  gap: 0.25rem;
}

.cds-mobile-nav-item {
  display: flex;
  align-items: center;
  gap: 0.65rem;
  height: 2.625rem;
  padding: 0 0.75rem;
  border: 0;
  border-radius: 0.5rem;
  background: transparent;
  color: hsl(var(--foreground-muted));
  font: inherit;
  font-size: 0.875rem;
  font-weight: 500;
  text-align: left;
  cursor: pointer;
}

.cds-mobile-nav-item svg {
  width: 1.15rem;
  height: 1.15rem;
  flex-shrink: 0;
}

.cds-mobile-nav-item[data-active='true'] {
  background: hsl(var(--surface-raised));
  color: hsl(var(--primary-ink));
  font-weight: 600;
}

@media (max-width: 1100px) {
  .cds-project-inventory-toolbar { flex-wrap: wrap; }
  .cds-project-inventory-tools { width: 100%; flex-wrap: wrap; }
  .cds-project-inventory-search { flex: 1 1 14rem; }
}

@media (max-width: 767px) {
  .cds-app-shell {
    --cds-rail-w: 0rem;
    grid-template-columns: minmax(0, 1fr);
  }
  .cds-rail { display: none; }
  .cds-topbar {
    height: auto;
    min-height: 3.5rem;
    padding: 0.4rem 0.65rem;
    flex-wrap: wrap;
  }
  .cds-topbar-brand { display: none; }
  .cds-topbar-hamburger {
    display: inline-flex;
    align-items: center;
    justify-content: center;
    width: 2.25rem;
    height: 2.25rem;
    border: 1px solid transparent;
    border-radius: 0.375rem;
    background: transparent;
    color: hsl(var(--foreground));
  }
  .cds-topbar-hamburger svg { width: 1.25rem; height: 1.25rem; }
  .cds-crumb {
    flex: 1 1 0;
    min-width: 0;
    overflow: hidden;
  }
  .cds-crumb-current {
    min-width: 0;
    overflow: hidden;
    text-overflow: ellipsis;
  }
  .cds-topbar-actions .cds-ghost-tool { display: none; }
  .cds-main {
    grid-column: 1 / -1;
    margin: 0 0.46rem 0.5rem;
    padding: 1rem 0.875rem 2rem;
    border-radius: 0.84rem;
  }
  .cds-project-inventory-heading {
    flex-direction: column;
    align-items: stretch;
    gap: 0.75rem;
  }
  .cds-project-inventory-actions {
    flex-wrap: wrap;
  }
  .cds-project-status-filters {
    width: 100%;
    overflow-x: auto;
    gap: 1.125rem;
    padding-bottom: 0.25rem;
  }
  .cds-project-status-filters > button[aria-pressed='true']::after {
    bottom: 0;
  }
  .cds-project-inventory-search {
    width: 100%;
    flex-basis: 100%;
  }
  .cds-project-inventory-tools select {
    flex: 1 1 7rem;
    max-width: none;
  }
  .cds-entity-stage {
    grid-template-columns: minmax(0, 1fr);
  }
  .cds-drawer-panel,
  .cds-branch-detail-drawer {
    width: 100vw;
    border-left: 0;
  }
}
`;
  return canonical ? applyCanonicalTokenOverrides(base, canonical) : base;
}

function buildCdsReactPageTemplateTsx(opts: {
  componentName: string;
  featureTitle: string;
  featureSubtitle: string;
  featureRoute: string;
  navActiveKey: string;
}): string {
  const commentTitle = escapeBlockComment(opts.featureTitle);
  const jsxTitle = escapeJsxText(opts.featureTitle);
  const jsxSubtitle = escapeJsxText(opts.featureSubtitle);
  const jsTitleLiteral = toSafeJsLiteral(opts.featureTitle);
  const attrNavKey = escapeHtmlText(opts.navActiveKey);
  return `/* ${commentTitle} — 基于 FW-CDS-UI 权威代码框架生成
 * 遵守契约：
 * - 复用正式 AppShell + TopBar + Crumb + Workspace + SurfaceCard + Button + Dialog
 * - 全文件零 Emoji、零 >3px 字面量、零 style={{ 数字长度 }}、零真实部署域名硬编码
 * - 单页头唯一实心主按钮，配备状态筛选条、检索槽、网格/列表切换、右侧详情抽屉与空态/冲突恢复态
 */
import { useEffect, useMemo, useRef, useState } from 'react';
import {
  AlertTriangle,
  CheckCircle2,
  Clock,
  LayoutGrid,
  List,
  Plus,
  RefreshCw,
  Search,
  ShieldCheck,
  SlidersHorizontal,
  X,
} from 'lucide-react';
import { AppShell, Crumb, PaletteHint, TopBar, Workspace } from '@/components/layout/AppShell';
import { SurfaceCard } from '@/components/layout/SurfaceCard';
import { Button } from '@/components/ui/button';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog';

export type ItemHealthStatus = 'healthy' | 'expiring' | 'abnormal';
export type StatusFilter = 'all' | ItemHealthStatus;

export interface ${opts.componentName}Record {
  id: string;
  name: string;
  identifier: string;
  environment: 'production' | 'staging' | 'preview';
  status: ItemHealthStatus;
  primaryMetric: string;
  primaryCaption: string;
  checks: Array<{ label: string; value: string }>;
  branchName: string;
  updatedLabel: string;
  revision: number;
}

const STATUS_FILTERS: ReadonlyArray<{ value: StatusFilter; label: string }> = [
  { value: 'all', label: '全部条目' },
  { value: 'healthy', label: '运行正常' },
  { value: 'expiring', label: '待关注' },
  { value: 'abnormal', label: '需处理' },
];

const INITIAL_RECORDS: ReadonlyArray<${opts.componentName}Record> = [
  {
    id: 'rec-core-primary',
    name: ${toSafeJsLiteral(`${opts.featureTitle} · 核心主节点`)},
    identifier: 'core-primary.example.com',
    environment: 'production',
    status: 'healthy',
    primaryMetric: '99.98%',
    primaryCaption: '近 7 日指标达标率',
    checks: [
      { label: '基线核验', value: '18 ms · 全部通过' },
      { label: '实例在线', value: '4 / 4 节点健康' },
    ],
    branchName: 'main',
    updatedLabel: '3 分钟前同步',
    revision: 12,
  },
  {
    id: 'rec-preview-pool',
    name: ${toSafeJsLiteral(`${opts.featureTitle} · 预览资源池`)},
    identifier: 'preview-pool.example.com',
    environment: 'preview',
    status: 'expiring',
    primaryMetric: '82.5%',
    primaryCaption: '接近配额预警水位',
    checks: [
      { label: '资源配额', value: '待回收 12 项历史快照' },
      { label: '活跃分支', value: '17 个预览环境在用' },
    ],
    branchName: 'feat/resource-guard',
    updatedLabel: '12 分钟前同步',
    revision: 7,
  },
  {
    id: 'rec-staging-relay',
    name: ${toSafeJsLiteral(`${opts.featureTitle} · 灰度同步通道`)},
    identifier: 'staging-sync.example.com',
    environment: 'staging',
    status: 'abnormal',
    primaryMetric: '2 项待恢复',
    primaryCaption: '上游响应超时已启用本地兜底',
    checks: [
      { label: '最近回执', value: '连接超时（已退避重试）' },
      { label: '积压队列', value: '6 条待重放记录' },
    ],
    branchName: 'fix/sync-retry',
    updatedLabel: '刚刚告警',
    revision: 19,
  },
  {
    id: 'rec-edge-cache',
    name: ${toSafeJsLiteral(`${opts.featureTitle} · 加速分发节点`)},
    identifier: 'edge-dist.example.com',
    environment: 'production',
    status: 'healthy',
    primaryMetric: '95.4%',
    primaryCaption: '只读层复用命中率',
    checks: [
      { label: '存储水位', value: '142 GB / 240 GB' },
      { label: '平均耗时', value: '4.2 s 完成就绪' },
    ],
    branchName: 'main',
    updatedLabel: '8 分钟前同步',
    revision: 5,
  },
];

function statusMeta(status: ItemHealthStatus): { label: string; toneClass: string } {
  if (status === 'healthy') return { label: '运行正常', toneClass: 'text-[hsl(var(--ok-ink))] bg-[hsl(var(--ok-soft))]' };
  if (status === 'expiring') return { label: '待关注', toneClass: 'text-[hsl(var(--warn-ink))] bg-[hsl(var(--warn-soft))]' };
  return { label: '需处理', toneClass: 'text-[hsl(var(--bad))] bg-[hsl(var(--bad-soft))]' };
}

export function ${opts.componentName}Page(): JSX.Element {
  const [records, setRecords] = useState<readonly ${opts.componentName}Record[]>(INITIAL_RECORDS);
  const [statusFilter, setStatusFilter] = useState<StatusFilter>('all');
  const [environmentFilter, setEnvironmentFilter] = useState<string>('all');
  const [sortBy, setSortBy] = useState<'default' | 'name'>('default');
  const [viewMode, setViewMode] = useState<'grid' | 'list'>('grid');
  const [query, setQuery] = useState('');
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [createOpen, setCreateOpen] = useState(false);
  const [conflictOpen, setConflictOpen] = useState(false);
  const [draftName, setDraftName] = useState('');
  const [draftIdentifier, setDraftIdentifier] = useState('');
  const searchRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      const target = event.target;
      if (
        event.key !== '/' ||
        event.ctrlKey ||
        event.metaKey ||
        event.altKey ||
        (target instanceof HTMLElement && (target.isContentEditable || /^(INPUT|TEXTAREA|SELECT)$/.test(target.tagName)))
      ) {
        return;
      }
      event.preventDefault();
      searchRef.current?.focus();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, []);

  const visibleRecords = useMemo(() => {
    const q = query.trim().toLocaleLowerCase();
    const list = records.filter(item => {
      if (statusFilter !== 'all' && item.status !== statusFilter) return false;
      if (environmentFilter !== 'all' && item.environment !== environmentFilter) return false;
      if (!q) return true;
      return [item.name, item.identifier, item.branchName, item.environment].some(v =>
        v.toLocaleLowerCase().includes(q),
      );
    });
    if (sortBy === 'name') {
      return [...list].sort((a, b) => a.name.localeCompare(b.name, 'zh-CN'));
    }
    return list;
  }, [records, statusFilter, environmentFilter, query, sortBy]);

  const selectedRecord = useMemo(
    () => records.find(item => item.id === selectedId) ?? null,
    [records, selectedId],
  );

  const handleCreate = () => {
    const cleanName = draftName.trim();
    const cleanIdent = draftIdentifier.trim();
    if (!cleanName || !cleanIdent) return;
    if (records.some(r => r.identifier.toLocaleLowerCase() === cleanIdent.toLocaleLowerCase())) {
      setCreateOpen(false);
      setConflictOpen(true);
      return;
    }
    const created: ${opts.componentName}Record = {
      id: \`rec-\${Date.now().toString(36)}\`,
      name: cleanName,
      identifier: cleanIdent,
      environment: 'preview',
      status: 'healthy',
      primaryMetric: '100%',
      primaryCaption: '首次核验通过',
      checks: [
        { label: '配置摘要', value: '已绑定幂等回执' },
        { label: '连通性', value: '直连探测就绪' },
      ],
      branchName: 'main',
      updatedLabel: '刚刚创建',
      revision: 1,
    };
    setRecords(prev => [created, ...prev]);
    setDraftName('');
    setDraftIdentifier('');
    setCreateOpen(false);
    setSelectedId(created.id);
  };

  return (
    <AppShell
      active="${attrNavKey}"
      topbar={
        <TopBar
          left={<Crumb items={[{ label: 'CDS', href: '/project-list' }, { label: ${jsTitleLiteral} }]} />}
          right={
            <>
              <PaletteHint />
              <Button variant="ghost" size="sm" onClick={() => setStatusFilter('all')}>
                <RefreshCw />
                <span className="hidden sm:inline">立即刷新</span>
              </Button>
            </>
          }
        />
      }
    >
      <Workspace>
        <header className="cds-project-inventory-heading">
          <div>
            <div className="cds-project-inventory-title">
              <h1>${jsxTitle}</h1>
              <span>{records.length}</span>
            </div>
            <p>${jsxSubtitle}</p>
          </div>
          <div className="cds-project-inventory-actions">
            <Button variant="outline" size="sm" onClick={() => setConflictOpen(true)}>
              <SlidersHorizontal />
              <span className="hidden sm:inline">策略配置</span>
            </Button>
            <Button size="sm" onClick={() => setCreateOpen(true)}>
              <Plus />
              新增条目
            </Button>
          </div>
        </header>

        <div className="cds-project-inventory-toolbar">
          <div className="cds-project-status-filters" role="group" aria-label="状态筛选">
            {STATUS_FILTERS.map(filter => {
              const count =
                filter.value === 'all'
                  ? records.length
                  : records.filter(item => item.status === filter.value).length;
              return (
                <button
                  key={filter.value}
                  type="button"
                  aria-pressed={statusFilter === filter.value}
                  onClick={() => setStatusFilter(filter.value)}
                >
                  {filter.label}
                  <span>{count}</span>
                </button>
              );
            })}
          </div>

          <div className="cds-project-inventory-tools">
            <div className="cds-project-inventory-search">
              <Search aria-hidden />
              <input
                ref={searchRef}
                type="search"
                aria-label="搜索名称、标识或分支"
                placeholder="搜索名称、标识或分支…"
                value={query}
                onChange={e => setQuery(e.target.value)}
              />
              <kbd aria-hidden>/</kbd>
            </div>

            <select
              aria-label="环境筛选"
              value={environmentFilter}
              onChange={e => setEnvironmentFilter(e.target.value)}
            >
              <option value="all">全部环境</option>
              <option value="production">production</option>
              <option value="staging">staging</option>
              <option value="preview">preview</option>
            </select>

            <select
              aria-label="排序方式"
              value={sortBy}
              onChange={e => setSortBy(e.target.value as 'default' | 'name')}
            >
              <option value="default">默认排序</option>
              <option value="name">按名称排序</option>
            </select>

            <div className="cds-project-view-switch" role="group" aria-label="视图切换">
              <button
                type="button"
                aria-label="网格视图"
                aria-pressed={viewMode === 'grid'}
                onClick={() => setViewMode('grid')}
              >
                <LayoutGrid />
              </button>
              <button
                type="button"
                aria-label="列表视图"
                aria-pressed={viewMode === 'list'}
                onClick={() => setViewMode('list')}
              >
                <List />
              </button>
            </div>
          </div>
        </div>

        {visibleRecords.length === 0 ? (
          <section className="cds-project-inventory-empty cds-surface-raised cds-hairline rounded-lg p-6">
            <h2>未找到匹配的记录</h2>
            <p>可清空当前筛选条件查看全部条目，或直接新增一条配置记录。</p>
            <div className="flex flex-wrap gap-2.5">
              <Button
                variant="outline"
                size="sm"
                onClick={() => {
                  setQuery('');
                  setStatusFilter('all');
                  setEnvironmentFilter('all');
                }}
              >
                清空筛选条件
              </Button>
              <Button variant="outline" size="sm" onClick={() => setCreateOpen(true)}>
                <Plus />
                新增条目
              </Button>
            </div>
          </section>
        ) : (
          <div
            className={
              viewMode === 'list'
                ? 'cds-card-grid cds-project-inventory--list'
                : 'cds-card-grid cds-project-inventory-grid'
            }
          >
            {visibleRecords.map(item => {
              const badge = statusMeta(item.status);
              return (
                <SurfaceCard
                  key={item.id}
                  surfaceId={item.id}
                  className="cds-project-card cursor-pointer"
                  onClick={() => setSelectedId(item.id)}
                >
                  <div className="cds-project-card-link flex flex-col p-4 gap-3">
                    <div className="flex items-center justify-between gap-2.5">
                      <div className="flex items-center gap-2.5 min-w-0">
                        <span className="cds-project-monogram">
                          {item.status === 'healthy' ? (
                            <ShieldCheck className="h-4 w-4 text-[hsl(var(--ok))]" />
                          ) : item.status === 'expiring' ? (
                            <Clock className="h-4 w-4 text-[hsl(var(--warn))]" />
                          ) : (
                            <AlertTriangle className="h-4 w-4 text-[hsl(var(--bad))]" />
                          )}
                        </span>
                        <div className="min-w-0">
                          <h2 className="truncate text-base font-semibold">{item.name}</h2>
                          <span className="cds-ident block truncate text-xs text-muted-foreground">
                            {item.identifier}
                          </span>
                        </div>
                      </div>
                      <span className={\`inline-flex items-center rounded-full px-2 py-0.5 text-xs font-medium \${badge.toneClass}\`}>
                        {badge.label}
                      </span>
                    </div>

                    <div className="grid grid-cols-1 sm:grid-cols-2 gap-2">
                      <div className="cds-surface-sunken rounded-md p-2.5">
                        <strong className="block text-sm font-semibold tabular-nums">{item.primaryMetric}</strong>
                        <small className="block text-xs text-muted-foreground">{item.primaryCaption}</small>
                      </div>
                      <div className="flex flex-col justify-center gap-1">
                        {item.checks.map(chk => (
                          <div
                            key={chk.label}
                            className="cds-surface-sunken flex items-center justify-between gap-2 rounded px-2.5 py-1 text-xs"
                          >
                            <span className="text-muted-foreground">{chk.label}</span>
                            <span className="truncate font-medium">{chk.value}</span>
                          </div>
                        ))}
                      </div>
                    </div>

                    <footer className="flex items-center justify-between gap-2 border-t border-[hsl(var(--hairline))] pt-2.5 text-xs text-muted-foreground">
                      <span>{item.environment}</span>
                      <span className="cds-ident truncate">{item.branchName}</span>
                      <span>{item.updatedLabel}</span>
                    </footer>
                  </div>
                </SurfaceCard>
              );
            })}
          </div>
        )}

        {selectedRecord ? (
          <div
            className="fixed inset-0 z-50 flex justify-end bg-[hsl(var(--foreground)/0.28)]"
            role="dialog"
            aria-modal="true"
            aria-label={\`\${selectedRecord.name} 诊断详情\`}
            onClick={() => setSelectedId(null)}
          >
            <aside
              className="cds-branch-detail-drawer cds-surface-raised flex h-full w-full max-w-[28rem] flex-col border-l border-[hsl(var(--hairline))] shadow-xl"
              onClick={e => e.stopPropagation()}
            >
              <header className="flex items-start justify-between gap-3 border-b border-[hsl(var(--hairline))] p-4">
                <div className="min-w-0">
                  <span className="cds-ident text-xs text-muted-foreground">
                    {selectedRecord.identifier} · rev #{selectedRecord.revision}
                  </span>
                  <h2 className="mt-1 truncate text-lg font-semibold">{selectedRecord.name}</h2>
                </div>
                <button
                  type="button"
                  className="cds-icon-button"
                  aria-label="关闭详情抽屉"
                  onClick={() => setSelectedId(null)}
                >
                  <X />
                </button>
              </header>
              <div className="flex-1 min-h-0 overflow-y-auto p-4 space-y-4">
                <div className="cds-surface-sunken rounded-md p-3 space-y-1">
                  <div className="flex items-center gap-2 text-sm font-semibold">
                    <CheckCircle2 className="h-4 w-4 text-[hsl(var(--ok))]" />
                    <span>当前核心指标：{selectedRecord.primaryMetric}</span>
                  </div>
                  <p className="text-xs text-muted-foreground">{selectedRecord.primaryCaption}</p>
                </div>
                <div className="space-y-2">
                  <h3 className="text-xs font-semibold text-muted-foreground">分项核验回执</h3>
                  {selectedRecord.checks.map(chk => (
                    <div
                      key={chk.label}
                      className="cds-surface-raised cds-hairline flex items-center justify-between rounded-md px-3 py-2 text-sm"
                    >
                      <span className="text-muted-foreground">{chk.label}</span>
                      <span className="font-medium">{chk.value}</span>
                    </div>
                  ))}
                </div>
              </div>
              <footer className="flex items-center justify-end gap-2 border-t border-[hsl(var(--hairline))] p-3">
                <Button variant="outline" size="sm" onClick={() => setSelectedId(null)}>
                  关闭
                </Button>
                <Button
                  size="sm"
                  onClick={() => {
                    setRecords(prev =>
                      prev.map(r =>
                        r.id === selectedRecord.id
                          ? { ...r, status: 'healthy', primaryMetric: '100%', updatedLabel: '刚刚复验通过', revision: r.revision + 1 }
                          : r,
                      ),
                    );
                  }}
                >
                  执行复验并刷新回执
                </Button>
              </footer>
            </aside>
          </div>
        ) : null}

        <Dialog open={createOpen} onOpenChange={setCreateOpen}>
          <DialogContent>
            <DialogHeader>
              <DialogTitle>新增条目</DialogTitle>
              <DialogDescription>
                填写条目名称与唯一标识；提交后立即执行连通性校验并记录幂等修订版本号。
              </DialogDescription>
            </DialogHeader>
            <div className="space-y-3 py-2">
              <label className="block space-y-1.5 text-sm">
                <span className="font-medium">条目名称</span>
                <input
                  className="h-9 w-full rounded-md border border-input bg-background px-3 text-sm"
                  placeholder="例如：预构建镜像主节点"
                  value={draftName}
                  onChange={e => setDraftName(e.target.value)}
                />
              </label>
              <label className="block space-y-1.5 text-sm">
                <span className="font-medium">唯一标识或地址</span>
                <input
                  className="cds-ident h-9 w-full rounded-md border border-input bg-background px-3 text-sm"
                  placeholder="例如：registry.example.com/core:main"
                  value={draftIdentifier}
                  onChange={e => setDraftIdentifier(e.target.value)}
                />
              </label>
            </div>
            <DialogFooter>
              <Button variant="outline" size="sm" onClick={() => setCreateOpen(false)}>
                取消
              </Button>
              <Button size="sm" onClick={handleCreate}>
                确认提交
              </Button>
            </DialogFooter>
          </DialogContent>
        </Dialog>

        <Dialog open={conflictOpen} onOpenChange={setConflictOpen}>
          <DialogContent>
            <DialogHeader>
              <DialogTitle>版本修订冲突或重复目标提示</DialogTitle>
              <DialogDescription>
                服务端检测到相同标识的记录或并发修订版本已推进。为防止静默覆盖他人配置，请先同步最新回执后再提交。
              </DialogDescription>
            </DialogHeader>
            <DialogFooter>
              <Button variant="outline" size="sm" onClick={() => setConflictOpen(false)}>
                保留服务端版本
              </Button>
              <Button size="sm" onClick={() => setConflictOpen(false)}>
                拉取最新回执后继续
              </Button>
            </DialogFooter>
          </DialogContent>
        </Dialog>
      </Workspace>
    </AppShell>
  );
}
`;
}

function buildCdsPrototypeBundle(opts: {
  componentName: string;
  featureTitle: string;
  featureRoute: string;
  reactPageTemplateTsx: string;
  baselineSha: string;
}) {
  return {
    'prototype.json': JSON.stringify(
      {
        web: 'cds/web',
        shared: 'cds/src/shared',
        baseline: opts.baselineSha,
        entry: 'src/main.tsx',
        overrides: {},
        added: {
          [`src/pages/${opts.componentName}Page.tsx`]: `src/overrides/${opts.componentName}Page.tsx`,
        },
        skipPreloads: [
          '@/pages/ProjectListPage',
          '@/pages/CdsSettingsPage',
          '@/pages/ReleaseCenterPage',
          '@/pages/ReportsPage',
          '@/pages/CodeReviewsPage',
          '@/pages/TaskSchedulePage',
          '@/pages/StatusPage',
        ],
        title: opts.featureTitle,
      },
      null,
      2,
    ),
    [`src/overrides/${opts.componentName}Page.tsx`]: opts.reactPageTemplateTsx,
    'src/sandbox.ts': `/* 兼容 CDS sandbox="allow-scripts" 预览容器的内存 Storage 兜底 */
class MemoryStorage implements Storage {
  private data = new Map<string, string>();
  get length() { return this.data.size; }
  clear() { this.data.clear(); }
  getItem(key: string) { return this.data.has(key) ? this.data.get(key)! : null; }
  key(index: number) { return [...this.data.keys()][index] ?? null; }
  removeItem(key: string) { this.data.delete(key); }
  setItem(key: string, value: string) { this.data.set(key, String(value)); }
}

export function installSandboxStorage() {
  for (const name of ['localStorage', 'sessionStorage'] as const) {
    let usable = false;
    try { const s = window[name]; s.setItem('__cds_probe', '1'); s.removeItem('__cds_probe'); usable = true; } catch { /* 不透明源 */ }
    if (!usable) { try { Object.defineProperty(window, name, { value: new MemoryStorage(), configurable: true }); } catch { /* ignore */ } }
  }
}
`,
    'src/fixtures.ts': `/* 封闭预览边界：为正式 ConsoleLayout (AppShell) 提供完整的认证与全局状态演示响应，不向外发起任何真实网络或 SSE 请求 */
import { installSandboxStorage } from './sandbox';

const owner = {
  id: 'owner-admin',
  username: 'admin',
  name: '系统管理员',
  authProvider: 'local',
  isSystemOwner: true,
  isAdministrator: true,
};

const FIXED_GET_ROUTES: Record<string, unknown> = {
  '/api/auth/status': { enabled: true, authenticated: true, mode: 'basic', user: owner },
  '/api/auth/public-status': {
    mode: 'basic',
    enabled: true,
    loginMethods: { github: false, local: true, sso: false },
    capabilities: { userManagement: true, userActivity: true },
  },
  '/api/instance-mode': { previewInstance: false, mode: 'primary', label: '主用 CDS' },
  '/api/cluster/identity/status': { enabled: false },
  '/api/self-status': { ok: true },
  '/api/projects': { projects: [] },
  '/api/notices': { items: [], unreadCount: 0 },
  '/api/preview-access/notices': { notices: [] },
  '/api/design-review-notices': { notices: [] },
  '/cds-instances.json': { version: 1, instances: [] },
};

export function installPreviewFixtures(extraGetRoutes: Record<string, unknown> = {}) {
  installSandboxStorage();
  const table = { ...FIXED_GET_ROUTES, ...extraGetRoutes };
  window.fetch = async (input, options) => {
    const requested = input instanceof Request ? input.url : String(input);
    const url = new URL(requested, 'https://cds-prototype-preview.invalid/');
    const method = (options?.method ?? (input instanceof Request ? input.method : 'GET')).toUpperCase();
    const pathname = url.pathname.replace(/^\\/_cds(?=\\/)/, '');
    const hit = method === 'GET' ? table[pathname] : { ok: true };
    return new Response(JSON.stringify(hit ?? {}), {
      status: 200,
      headers: { 'Content-Type': 'application/json' },
    });
  };
  class PreviewEventSource extends EventTarget {
    static readonly CONNECTING = 0;
    static readonly OPEN = 1;
    static readonly CLOSED = 2;
    readonly readyState = PreviewEventSource.CLOSED;
    close() {}
  }
  window.EventSource = PreviewEventSource as unknown as typeof EventSource;
}
`,
    'src/main.tsx': `/* 正式 ConsoleLayout (AppShell) 原型入口：使用 prototype-build.mjs 打包出带构建指纹的单文件 dist/index.html */
import { useEffect } from 'react';
import { createRoot } from 'react-dom/client';
import { MemoryRouter, Navigate, Route, Routes } from 'react-router-dom';
import { ConsoleLayout } from '@/components/layout/AppShell';
import { applyThemeMode } from '@/lib/theme';
import '@/index.css';
import { installPreviewFixtures } from './fixtures';
import { ${opts.componentName}Page } from '@/pages/${opts.componentName}Page';

installPreviewFixtures();
const requestedTheme = new URLSearchParams(window.location.search).get('theme');
const currentAttr = document.documentElement.getAttribute('data-theme');
const initialTheme =
  requestedTheme === 'dark' ? 'dark' : requestedTheme === 'light' ? 'light' : currentAttr === 'dark' ? 'dark' : 'light';
applyThemeMode(initialTheme);
document.documentElement.style.colorScheme = initialTheme;

function ReadyFlag() {
  useEffect(() => {
    document.documentElement.setAttribute('data-cds-design-ready', ${toSafeJsLiteral(opts.featureRoute)});
  }, []);
  return null;
}

const root = document.getElementById('root');
if (root) {
  createRoot(root).render(
    <MemoryRouter initialEntries={[${toSafeJsLiteral(opts.featureRoute)}]}>
      <ReadyFlag />
      <Routes>
        <Route element={<ConsoleLayout />}>
          <Route path=${toSafeJsLiteral(opts.featureRoute)} element={<${opts.componentName}Page />} />
          <Route path="*" element={<Navigate to=${toSafeJsLiteral(opts.featureRoute)} replace />} />
        </Route>
      </Routes>
    </MemoryRouter>,
  );
}
`,
  };
}

function buildCdsHtmlPrototypeTemplate(opts: {
  featureTitle: string;
  featureSubtitle: string;
  activeNav: CdsRailNavSpec;
  tokensCss: string;
}): string {
  const safeTitle = escapeHtmlText(opts.featureTitle);
  const safeSubtitle = escapeHtmlText(opts.featureSubtitle);

  const desktopRailButtons = CDS_TOP_RAIL_ITEMS.map(item => {
    const activeAttr = item.railKey === opts.activeNav.railKey ? ' data-active="true"' : '';
    return `        <button type="button" class="cds-rail-item" data-nav="${item.railKey}"${activeAttr}>
          <svg viewBox="0 0 24 24" fill="none" stroke="currentColor">${item.svgInner}</svg>
          <span class="cds-rail-short">${item.shortLabel}</span>
        </button>`;
  }).join('\n');

  const mobileNavButtons = CDS_TOP_RAIL_ITEMS.map(item => {
    const activeAttr = item.railKey === opts.activeNav.railKey ? ' data-active="true"' : '';
    return `      <button type="button" class="cds-mobile-nav-item" data-mobile-nav="${item.railKey}"${activeAttr}>
        <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.75">${item.svgInner}</svg>
        <span>${item.fullLabel}</span>
      </button>`;
  }).join('\n');

  return `<!doctype html>
<html lang="zh-CN" data-theme="light" data-cds-token-source="canonical">
<head>
  <meta charset="UTF-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <link rel="icon" type="image/png" href="${cdsHoleImage}" />
  <title>CDS · ${safeTitle}</title>
  <style>
${opts.tokensCss}
  </style>
</head>
<body>
  <svg hidden aria-hidden="true">
    <defs>
      <symbol id="cds-official-hole" viewBox="0 0 192 192">
        <image width="192" height="192" href="${cdsHoleImage}" />
      </symbol>
    </defs>
  </svg>
  <div class="cds-app-shell" data-shell="FW-CDS-UI">
    <!-- 02 横贯全宽位置顶栏 TopBar（严禁画假浏览器三圆点地址栏，品牌标识必须复用官方 cdsHoleImage） -->
    <header class="cds-topbar">
      <button type="button" class="cds-topbar-hamburger" id="mobile-nav-open" aria-label="打开主导航">
        <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round"><path d="M4 7h16M4 12h16M4 17h16"/></svg>
      </button>
      <div class="cds-topbar-brand" aria-hidden="true">
        <svg class="cds-black-hole" viewBox="0 0 192 192" role="img" aria-label="CDS" style="width:2.05rem;height:2.05rem;display:block">
          <use href="#cds-official-hole" />
        </svg>
      </div>
      <nav class="cds-crumb" aria-label="面包屑">
        <span class="cds-crumb-root">CDS</span>
        <span class="cds-crumb-sep" aria-hidden="true"></span>
        <span class="cds-crumb-current">${safeTitle}</span>
      </nav>
      <div class="cds-topbar-spacer"></div>
      <div class="cds-topbar-actions">
        <button type="button" class="cds-ghost-tool" id="btn-trigger-scan">
          <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8"><path d="M21 12a9 9 0 1 1-2.64-6.36"/><path d="M21 3v6h-6"/></svg>
          <span>立即刷新</span>
        </button>
        <button type="button" class="cds-ghost-tool" id="btn-open-conflict">
          <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8"><path d="M12 9v4m0 4h.01M10.29 3.86 1.82 18a2 2 0 0 0 1.71 3h16.94a2 2 0 0 0 1.71-3L13.71 3.86a2 2 0 0 0-3.42 0Z"/></svg>
          <span>409 冲突演示</span>
        </button>
        <span class="cds-instance-pill">
          <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.75"><rect x="3" y="4" width="18" height="6" rx="1.5"/><rect x="3" y="14" width="18" height="6" rx="1.5"/><circle cx="7" cy="7" r="1"/><circle cx="7" cy="17" r="1"/></svg>
          <span>主用 CDS</span>
        </span>
        <button type="button" class="cds-notice-bell" id="btn-notice-bell" aria-label="系统通知">
          <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8"><path d="M6 8a6 6 0 0 1 12 0c0 7 3 9 3 9H3s3-2 3-9"/><path d="M10.3 21a1.94 1.94 0 0 0 3.4 0"/></svg>
        </button>
      </div>
    </header>

    <!-- 01 左侧 4.5rem 极简图标轨 AppRail（上方 8 项一级导航 + 空白 + 底部 5 项动作，左 3px 竖条激活） -->
    <aside class="cds-rail" aria-label="主导航">
      <div class="cds-rail-group">
${desktopRailButtons}
      </div>
      <div class="cds-rail-footer">
        <button type="button" class="cds-rail-item">
          <svg viewBox="0 0 24 24" fill="none" stroke="currentColor"><rect x="3" y="5" width="18" height="14" rx="2"/><path d="m7 10 3 2-3 2m5 0h5"/></svg>
          <span class="cds-rail-short">Agent</span>
        </button>
        <button type="button" class="cds-rail-item">
          <svg viewBox="0 0 24 24" fill="none" stroke="currentColor"><circle cx="12" cy="12" r="9"/><path d="M12 8v4m0 4h.01"/></svg>
          <span class="cds-rail-short">缺陷</span>
        </button>
        <button type="button" class="cds-rail-item">
          <svg viewBox="0 0 24 24" fill="none" stroke="currentColor"><path d="M4 6h16M4 12h16M4 18h16"/></svg>
          <span class="cds-rail-short">设置</span>
        </button>
        <button type="button" class="cds-rail-item" id="theme-toggle" aria-label="切换白天与黑天主题">
          <svg viewBox="0 0 24 24" fill="none" stroke="currentColor"><path d="M21 12.79A9 9 0 1 1 11.21 3 7 7 0 0 0 21 12.79Z"/></svg>
          <span class="cds-rail-short" id="theme-toggle-label">黑天</span>
        </button>
        <button type="button" class="cds-rail-item" aria-label="当前登录账号">
          <span class="cds-user-avatar">AD</span>
          <span class="cds-rail-short">账号</span>
        </button>
      </div>
    </aside>

    <!-- 04 内嵌 1.15rem 圆角暖纸工作区 .cds-main -->
    <main class="cds-main" id="main-workspace">
      <div class="cds-workspace">
        <header class="cds-project-inventory-heading">
          <div>
            <div class="cds-project-inventory-title">
              <h1>${safeTitle}</h1>
              <span id="total-count">4</span>
            </div>
            <p>${safeSubtitle}</p>
          </div>
          <div class="cds-project-inventory-actions">
            <button type="button" class="cds-btn" id="btn-export-report">导出回执清单</button>
            <button type="button" class="cds-btn cds-btn--primary" id="btn-open-create">
              <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2"><path d="M12 5v14M5 12h14"/></svg>
              <span>新增条目</span>
            </button>
          </div>
        </header>

        <div class="cds-project-inventory-toolbar">
          <div class="cds-project-status-filters" role="group" aria-label="状态筛选" id="status-filters">
            <button type="button" data-filter="all" aria-pressed="true">全部 <span data-count="all">4</span></button>
            <button type="button" data-filter="ok" aria-pressed="false">运行正常 <span data-count="ok">2</span></button>
            <button type="button" data-filter="warn" aria-pressed="false">待关注 <span data-count="warn">1</span></button>
            <button type="button" data-filter="bad" aria-pressed="false">需处理 <span data-count="bad">1</span></button>
          </div>

          <div class="cds-project-inventory-tools">
            <div class="cds-project-inventory-search">
              <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8"><circle cx="11" cy="11" r="7"/><path d="m21 21-4.3-4.3"/></svg>
              <input id="search-input" type="search" placeholder="搜索名称、标识或分支…" aria-label="搜索目标" />
              <kbd>/</kbd>
            </div>
            <select id="env-select" aria-label="环境筛选">
              <option value="all">全部环境</option>
              <option value="production">production</option>
              <option value="staging">staging</option>
              <option value="preview">preview</option>
            </select>
            <div class="cds-project-view-switch" role="group" aria-label="视图切换">
              <button type="button" id="view-grid" aria-pressed="true" aria-label="网格视图">
                <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8"><rect x="3" y="3" width="7" height="7" rx="1"/><rect x="14" y="3" width="7" height="7" rx="1"/><rect x="3" y="14" width="7" height="7" rx="1"/><rect x="14" y="14" width="7" height="7" rx="1"/></svg>
              </button>
              <button type="button" id="view-list" aria-pressed="false" aria-label="列表视图">
                <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8"><path d="M8 6h13M8 12h13M8 18h13M3 6h.01M3 12h.01M3 18h.01"/></svg>
              </button>
            </div>
          </div>
        </div>

        <section id="card-container" class="cds-card-grid" data-view="grid"></section>
        <section id="empty-state" class="cds-state-panel" hidden>
          <h2>未找到匹配的记录</h2>
          <p>当前筛选条件下没有命中条目，可一键恢复全部列表或直接创建新条目。</p>
          <button type="button" class="cds-btn" id="btn-reset-filter">清空筛选条件</button>
        </section>
      </div>
    </main>
  </div>

  <!-- 05 移动端左滑导航抽屉 (< 768px)：完整保留 8 项一级导航，严禁塞业务子页或主按钮 -->
  <div class="cds-mobile-drawer" id="mobile-drawer" data-open="false">
    <div class="cds-mobile-drawer-backdrop" id="mobile-nav-close"></div>
    <nav class="cds-mobile-drawer-panel" aria-label="移动主导航">
      <div style="display:flex;align-items:center;justify-content:space-between;padding-bottom:0.5rem;margin-bottom:0.25rem;border-bottom:1px solid hsl(var(--hairline))">
        <span style="display:inline-flex;align-items:center;gap:0.5rem">
          <svg class="cds-black-hole" viewBox="0 0 192 192" aria-hidden="true" style="width:1.45rem;height:1.45rem;flex-shrink:0;display:block">
            <use href="#cds-official-hole" />
          </svg>
          <strong>CDS 控制台导航</strong>
        </span>
        <button type="button" class="cds-btn" id="mobile-nav-close-btn">收起</button>
      </div>
${mobileNavButtons}
      <div style="margin-top:auto;padding-top:0.5rem;border-top:1px solid hsl(var(--hairline))">
        <button type="button" class="cds-btn" id="mobile-theme-btn" style="width:100%">切换白天 / 黑天</button>
      </div>
    </nav>
  </div>

  <!-- 右侧诊断详情抽屉 -->
  <div class="cds-drawer-backdrop" id="detail-drawer" hidden>
    <aside class="cds-drawer-panel" role="dialog" aria-modal="true" aria-label="条目诊断详情">
      <header class="cds-drawer-head">
        <div>
          <small class="cds-ident" id="drawer-ident" style="color:hsl(var(--muted-foreground))"></small>
          <h2 id="drawer-title" style="margin:0.25rem 0 0;font-size:1.125rem"></h2>
        </div>
        <button type="button" class="cds-btn" id="drawer-close">关闭</button>
      </header>
      <div class="cds-drawer-body">
        <div class="cds-surface-sunken" style="padding:0.875rem;border-radius:0.5rem">
          <strong id="drawer-metric" style="display:block;font-size:1rem"></strong>
          <small id="drawer-caption" style="color:hsl(var(--muted-foreground))"></small>
        </div>
        <div class="cds-code-slot" id="drawer-proof"></div>
      </div>
      <footer class="cds-drawer-foot">
        <button type="button" class="cds-btn" id="drawer-cancel">稍后处理</button>
        <button type="button" class="cds-btn cds-btn--primary" id="drawer-recheck">执行复验并更新回执</button>
      </footer>
    </aside>
  </div>

  <!-- 新增条目弹窗 -->
  <div class="cds-modal-backdrop" id="create-modal" hidden>
    <div class="cds-modal-panel" role="dialog" aria-modal="true" aria-label="新增条目">
      <header class="cds-modal-head">
        <div>
          <h2 style="margin:0;font-size:1.05rem">新增条目</h2>
          <small style="color:hsl(var(--muted-foreground))">提交后立即执行连通性核验，并生成带修订号的幂等操作回执。</small>
        </div>
      </header>
      <div class="cds-modal-body cds-field-grid">
        <label class="cds-field-label">
          <span>条目名称</span>
          <input class="cds-input" id="input-name" placeholder="例如：灰度运行节点" />
        </label>
        <label class="cds-field-label">
          <span>唯一标识或地址</span>
          <input class="cds-input cds-ident" id="input-ident" placeholder="例如：canary.example.com" />
        </label>
      </div>
      <footer class="cds-modal-foot">
        <button type="button" class="cds-btn" id="create-cancel">取消</button>
        <button type="button" class="cds-btn cds-btn--primary" id="create-submit">确认提交</button>
      </footer>
    </div>
  </div>

  <!-- 409 并发修订冲突恢复弹窗（十态通用状态标准标本） -->
  <div class="cds-modal-backdrop" id="conflict-modal" hidden>
    <div class="cds-modal-panel" role="dialog" aria-modal="true" aria-label="并发修订冲突恢复">
      <header class="cds-modal-head">
        <div>
          <h2 style="margin:0;font-size:1.05rem">检测到配置修订版本已更新</h2>
          <small style="color:hsl(var(--muted-foreground))">另一位协作者或自动化任务刚推进了修订号，系统已阻止盲目覆盖。</small>
        </div>
      </header>
      <div class="cds-modal-body">
        <div class="cds-code-slot">本地基准修订：rev #12  ->  服务端最新修订：rev #13（策略保护已生效）</div>
      </div>
      <footer class="cds-modal-foot">
        <button type="button" class="cds-btn" id="conflict-close">保留服务端版本</button>
        <button type="button" class="cds-btn cds-btn--primary" id="conflict-reload">同步最新回执后继续</button>
      </footer>
    </div>
  </div>

  <!-- 非阻断回执提示条 -->
  <div class="cds-toast" id="status-toast" role="status" aria-live="polite" hidden></div>

  <script>
    (function () {
      var ITEMS = [
        { id: 'node-core', name: ${toSafeJsLiteral(`${opts.featureTitle} · 核心主节点`)}, ident: 'core-primary.example.com', env: 'production', tone: 'ok', statusText: '运行正常', metric: '99.98%', caption: '近 7 日指标达标率', checks: [['基线核验', '18 ms 全部通过'], ['上游实例', '4 / 4 在线']], branch: 'main', updated: '3 分钟前', rev: 12 },
        { id: 'pool-preview', name: ${toSafeJsLiteral(`${opts.featureTitle} · 预览资源池`)}, ident: 'preview-pool.example.com', env: 'preview', tone: 'warn', statusText: '待关注', metric: '82.5% 水位', caption: '接近配额自动清理阈值', checks: [['资源配额', '待回收 12 项快照'], ['活跃分支', '17 个预览环境']], branch: 'feat/resource-guard', updated: '12 分钟前', rev: 7 },
        { id: 'relay-staging', name: ${toSafeJsLiteral(`${opts.featureTitle} · 灰度同步通道`)}, ident: 'staging-sync.example.com', env: 'staging', tone: 'bad', statusText: '需处理', metric: '2 项待恢复', caption: '连接超时已启用本地只读兜底', checks: [['最近回执', '网关响应超时'], ['待重放队列', '6 条记录']], branch: 'fix/sync-retry', updated: '刚刚告警', rev: 19 },
        { id: 'dist-edge', name: ${toSafeJsLiteral(`${opts.featureTitle} · 加速分发节点`)}, ident: 'edge-dist.example.com', env: 'production', tone: 'ok', statusText: '运行正常', metric: '95.4%', caption: '只读层复用命中率', checks: [['存储水位', '142 / 240 GB'], ['平均耗时', '4.2 s 就绪']], branch: 'main', updated: '8 分钟前', rev: 5 }
      ];
      var state = { filter: 'all', env: 'all', q: '', view: 'grid', selectedId: null };
      var params = new URLSearchParams(window.location.search);
      var htmlTheme = document.documentElement.getAttribute('data-theme');
      var initTheme = params.get('theme') === 'dark'
        ? 'dark'
        : params.get('theme') === 'light'
          ? 'light'
          : (htmlTheme === 'dark' ? 'dark' : 'light');
      var toastTimer = null;

      function showToast(message) {
        var el = document.getElementById('status-toast');
        if (!el) return;
        el.textContent = message;
        el.hidden = false;
        if (toastTimer) clearTimeout(toastTimer);
        toastTimer = setTimeout(function () { el.hidden = true; }, 2600);
      }

      function applyTheme(next) {
        document.documentElement.setAttribute('data-theme', next);
        var lbl = document.getElementById('theme-toggle-label');
        if (lbl) lbl.textContent = next === 'dark' ? '白天' : '黑天';
      }
      applyTheme(initTheme);

      function syncFilterButtons() {
        Array.prototype.forEach.call(document.querySelectorAll('#status-filters button'), function (b) {
          b.setAttribute('aria-pressed', String((b.getAttribute('data-filter') || 'all') === state.filter));
        });
      }

      function render() {
        var q = state.q.trim().toLowerCase();
        var counts = { all: ITEMS.length, ok: 0, warn: 0, bad: 0 };
        ITEMS.forEach(function (it) { counts[it.tone] = (counts[it.tone] || 0) + 1; });
        document.getElementById('total-count').textContent = String(ITEMS.length);
        ['all', 'ok', 'warn', 'bad'].forEach(function (k) {
          var el = document.querySelector('[data-count="' + k + '"]');
          if (el) el.textContent = String(counts[k] || 0);
        });
        syncFilterButtons();

        var list = ITEMS.filter(function (it) {
          if (state.filter !== 'all' && it.tone !== state.filter) return false;
          if (state.env !== 'all' && it.env !== state.env) return false;
          if (!q) return true;
          return (it.name + ' ' + it.ident + ' ' + it.branch).toLowerCase().indexOf(q) >= 0;
        });

        var box = document.getElementById('card-container');
        var empty = document.getElementById('empty-state');
        box.setAttribute('data-view', state.view);
        if (list.length === 0) {
          box.innerHTML = '';
          empty.hidden = false;
          return;
        }
        empty.hidden = true;
        box.innerHTML = list.map(function (it) {
          var sub = it.checks.map(function (pair) {
            return '<div class="cds-entity-subitem"><span>' + pair[0] + '</span><strong>' + pair[1] + '</strong></div>';
          }).join('');
          return '<article class="cds-entity-card" data-id="' + it.id + '" data-selected="' + (state.selectedId === it.id) + '">' +
            '<div class="cds-entity-card-head">' +
              '<span class="cds-entity-monogram"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8"><path d="M12 3 4 7v6c0 5 3.4 8.8 8 10 4.6-1.2 8-5 8-10V7l-8-4Z"/></svg></span>' +
              '<div class="cds-entity-card-title-group"><h2>' + it.name + '</h2><span class="cds-entity-card-sub cds-ident">' + it.ident + '</span></div>' +
              '<span class="cds-status-pill" data-tone="' + it.tone + '"><i></i>' + it.statusText + '</span>' +
            '</div>' +
            '<div class="cds-entity-stage">' +
              '<div class="cds-entity-focus"><strong>' + it.metric + '</strong><small>' + it.caption + '</small></div>' +
              '<div class="cds-entity-sublist">' + sub + '</div>' +
            '</div>' +
            '<div class="cds-entity-metrics"><span>修订回执</span><span>rev #' + it.rev + '</span></div>' +
            '<footer class="cds-entity-footer"><span>' + it.env + '</span><span class="cds-ident">' + it.branch + '</span><time>' + it.updated + '</time></footer>' +
          '</article>';
        }).join('');

        Array.prototype.forEach.call(box.querySelectorAll('.cds-entity-card'), function (card) {
          card.addEventListener('click', function () {
            openDrawer(card.getAttribute('data-id'));
          });
        });
      }

      function openDrawer(id) {
        var hit = ITEMS.find(function (x) { return x.id === id; });
        if (!hit) return;
        state.selectedId = hit.id;
        document.getElementById('drawer-ident').textContent = hit.ident + ' · ' + hit.env + ' · rev #' + hit.rev;
        document.getElementById('drawer-title').textContent = hit.name;
        document.getElementById('drawer-metric').textContent = '当前状态：' + hit.statusText + '（' + hit.metric + '）';
        document.getElementById('drawer-caption').textContent = hit.caption;
        document.getElementById('drawer-proof').textContent =
          'endpoint=' + hit.ident + '\\nbranch=' + hit.branch + '\\ncheck_1=' + hit.checks[0].join(': ') + '\\ncheck_2=' + hit.checks[1].join(': ');
        document.getElementById('detail-drawer').hidden = false;
        render();
      }

      window.addEventListener('keydown', function (event) {
        var t = event.target;
        if (event.key === 'Escape') {
          document.getElementById('detail-drawer').hidden = true;
          document.getElementById('create-modal').hidden = true;
          document.getElementById('conflict-modal').hidden = true;
          document.getElementById('mobile-drawer').setAttribute('data-open', 'false');
          return;
        }
        if (event.key !== '/' || event.ctrlKey || event.metaKey || event.altKey) return;
        if (t && (t.isContentEditable || /^(INPUT|TEXTAREA|SELECT)$/.test(t.tagName))) return;
        event.preventDefault();
        document.getElementById('search-input').focus();
      });

      document.getElementById('theme-toggle').addEventListener('click', function () {
        var cur = document.documentElement.getAttribute('data-theme') === 'dark' ? 'light' : 'dark';
        applyTheme(cur);
      });
      document.getElementById('mobile-theme-btn').addEventListener('click', function () {
        var cur = document.documentElement.getAttribute('data-theme') === 'dark' ? 'light' : 'dark';
        applyTheme(cur);
      });
      document.getElementById('mobile-nav-open').addEventListener('click', function () {
        document.getElementById('mobile-drawer').setAttribute('data-open', 'true');
      });
      ['mobile-nav-close', 'mobile-nav-close-btn'].forEach(function (id) {
        document.getElementById(id).addEventListener('click', function () {
          document.getElementById('mobile-drawer').setAttribute('data-open', 'false');
        });
      });

      document.getElementById('btn-trigger-scan').addEventListener('click', function () {
        ITEMS.forEach(function (it) { it.updated = '刚刚刷新'; });
        render();
        showToast('已完成全量实时核验，共刷新 ' + ITEMS.length + ' 条回执记录。');
      });
      document.getElementById('btn-export-report').addEventListener('click', function () {
        showToast('已生成当前筛选视图的结构化巡检回执快照（共 ' + ITEMS.length + ' 条）。');
      });
      document.getElementById('btn-notice-bell').addEventListener('click', function () {
        showToast('当前无未处理的系统阻断通知。');
      });

      Array.prototype.forEach.call(document.querySelectorAll('#status-filters button'), function (btn) {
        btn.addEventListener('click', function () {
          state.filter = btn.getAttribute('data-filter') || 'all';
          render();
        });
      });

      document.getElementById('search-input').addEventListener('input', function (e) {
        state.q = e.target.value || '';
        render();
      });
      document.getElementById('env-select').addEventListener('change', function (e) {
        state.env = e.target.value || 'all';
        render();
      });
      document.getElementById('view-grid').addEventListener('click', function () {
        state.view = 'grid';
        document.getElementById('view-grid').setAttribute('aria-pressed', 'true');
        document.getElementById('view-list').setAttribute('aria-pressed', 'false');
        render();
      });
      document.getElementById('view-list').addEventListener('click', function () {
        state.view = 'list';
        document.getElementById('view-grid').setAttribute('aria-pressed', 'false');
        document.getElementById('view-list').setAttribute('aria-pressed', 'true');
        render();
      });
      document.getElementById('btn-reset-filter').addEventListener('click', function () {
        state.filter = 'all';
        state.env = 'all';
        state.q = '';
        document.getElementById('search-input').value = '';
        document.getElementById('env-select').value = 'all';
        render();
      });

      ['drawer-close', 'drawer-cancel'].forEach(function (id) {
        document.getElementById(id).addEventListener('click', function () {
          state.selectedId = null;
          document.getElementById('detail-drawer').hidden = true;
          render();
        });
      });
      document.getElementById('drawer-recheck').addEventListener('click', function () {
        var hit = ITEMS.find(function (x) { return x.id === state.selectedId; });
        if (hit) {
          hit.tone = 'ok';
          hit.statusText = '运行正常';
          hit.metric = '100%';
          hit.updated = '刚刚复验通过';
          hit.rev += 1;
          showToast(hit.name + ' 复验通过，修订号已推进至 rev #' + hit.rev + '。');
        }
        document.getElementById('detail-drawer').hidden = true;
        state.selectedId = null;
        render();
      });

      document.getElementById('btn-open-create').addEventListener('click', function () {
        document.getElementById('create-modal').hidden = false;
      });
      document.getElementById('create-cancel').addEventListener('click', function () {
        document.getElementById('create-modal').hidden = true;
      });
      document.getElementById('create-submit').addEventListener('click', function () {
        var n = document.getElementById('input-name').value.trim();
        var ident = document.getElementById('input-ident').value.trim();
        if (!n || !ident) return;
        ITEMS.unshift({
          id: 'item-' + Date.now(),
          name: n,
          ident: ident,
          env: 'preview',
          tone: 'ok',
          statusText: '运行正常',
          metric: '100%',
          caption: '新接入目标核验通过',
          checks: [['连通性', '直连探测通过'], ['回执状态', '已持久化']],
          branch: 'main',
          updated: '刚刚创建',
          rev: 1
        });
        document.getElementById('input-name').value = '';
        document.getElementById('input-ident').value = '';
        document.getElementById('create-modal').hidden = true;
        render();
        showToast('已新增条目 ' + n + '（rev #1）。');
      });

      document.getElementById('btn-open-conflict').addEventListener('click', function () {
        document.getElementById('conflict-modal').hidden = false;
      });
      ['conflict-close', 'conflict-reload'].forEach(function (id) {
        document.getElementById(id).addEventListener('click', function () {
          document.getElementById('conflict-modal').hidden = true;
        });
      });

      render();
      var initState = params.get('state');
      if (initState === 'drawer') openDrawer(ITEMS[2].id);
      if (initState === 'dialog') document.getElementById('create-modal').hidden = false;
      if (initState === 'conflict') document.getElementById('conflict-modal').hidden = false;
      if (initState === 'empty') {
        state.q = '__no_match__';
        render();
      }
    })();
  </script>
</body>
</html>
`;
}

/* -------------------------------------------------------------------------- */
/*  FW-LLMGW 专属代码框架模板（1:1 真实 ConsoleLayout 56px 顶栏 + A3 纯平风格） */
/* -------------------------------------------------------------------------- */

function buildLlmgwFrameworkTemplates(
  profile: DesignFrameworkProfile,
  opts: { componentName: string; featureTitle: string; featureSubtitle: string; featureRoute: string },
) {
  const findColor = (cssVar: string, fallbackLight: string, fallbackDark: string) => {
    const all = [
      ...(profile.palettes?.primary ?? profile.primaryColors ?? []),
      ...(profile.palettes?.neutral ?? profile.neutralColors ?? []),
      ...(profile.palettes?.semantic ?? profile.semanticColors ?? []),
      ...(profile.palettes?.dedicated ?? profile.specialColors ?? []),
    ];
    const hit = all.find(c => c.cssVar === cssVar);
    return {
      light: hit?.lightHex ?? fallbackLight,
      dark: hit?.darkHex ?? fallbackDark,
      softLight: hit?.softLightHex,
      softDark: hit?.softDarkHex,
    };
  };

  const accentFill = findColor('--accent-fill', '#7C3AED', '#7C3AED');
  const accentHover = findColor('--accent-fill-hover', '#6D28D9', '#6D28D9');
  const accentText = findColor('--accent', '#7C3AED', '#A78BFA');
  const accentSoft = findColor('--accent-soft', '#F3EEFE', '#1B172A');
  const bgPage = findColor('--bg-page', '#F8FAFC', '#03080A');
  const bgSurface = findColor('--bg-surface', '#FFFFFF', '#0C1114');
  const bgElevated = findColor('--bg-elevated', '#FFFFFF', '#11181D');
  const bgInput = findColor('--bg-input', '#FFFFFF', '#091014');
  const bgBase = findColor('--bg-base', '#F1F5F9', '#030608');
  const borderSubtle = findColor('--border-subtle', '#E5E7EB', '#252A2D');
  const borderStrong = findColor('--border-strong', '#D1D5DB', '#34393C');
  const textPrimary = findColor('--text-primary', '#111827', '#FCFCFE');
  const textSecondary = findColor('--text-secondary', '#374151', '#C4C4CC');
  const textMuted = findColor('--text-muted', '#4B5563', '#A1A1AA');
  const ok = findColor('--ok', '#16A34A', '#22C55E');
  const warnText = findColor('--warn-text', '#A16207', '#FACC15');
  const warnDot = findColor('--warn', '#EAB308', '#EAB308');
  const err = findColor('--err', '#DC2626', '#EF4444');

  const tokensCss = `/* FW-LLMGW (LLMGW 统一模型网关 · A3 安静精密) 权威代码框架样式表
 * 权威源：llmgw/web/src/theme.css + llmgw/web/src/components/a3/a3.css + ConsoleLayout.tsx
 * A3 着色铁律：正常状态写灰字；只有待处理与失败着色；#7C3AED 实底紫只给每屏唯一主按钮。 */
:root {
  --font-sans: 'Plus Jakarta Sans Variable', 'Plus Jakarta Sans', 'PingFang SC', 'Noto Sans SC', 'Microsoft YaHei', -apple-system, sans-serif;
  --font-mono: ui-monospace, SFMono-Regular, Menlo, 'Cascadia Mono', Consolas, monospace;
}
[data-theme='light'], :root:not([data-theme='dark']) {
  color-scheme: light;
  --bg-page: ${bgPage.light};
  --bg-surface: ${bgSurface.light};
  --bg-elevated: ${bgElevated.light};
  --bg-input: ${bgInput.light};
  --bg-base: ${bgBase.light};
  --border-subtle: ${borderSubtle.light};
  --border-strong: ${borderStrong.light};
  --text-primary: ${textPrimary.light};
  --text-secondary: ${textSecondary.light};
  --text-muted: ${textMuted.light};
  --accent: ${accentText.light};
  --accent-fill: ${accentFill.light};
  --accent-fill-hover: ${accentHover.light};
  --accent-contrast: #FFFFFF;
  --accent-soft: ${accentSoft.light};
  --ok: ${ok.light};
  --ok-soft: ${ok.softLight ?? '#DCFCE7'};
  --warn: ${warnDot.light};
  --warn-text: ${warnText.light};
  --warn-soft: ${warnText.softLight ?? '#FEF9C3'};
  --err: ${err.light};
  --err-soft: ${err.softLight ?? '#FEE2E2'};
}
[data-theme='dark'] {
  color-scheme: dark;
  --bg-page: ${bgPage.dark};
  --bg-surface: ${bgSurface.dark};
  --bg-elevated: ${bgElevated.dark};
  --bg-input: ${bgInput.dark};
  --bg-base: ${bgBase.dark};
  --border-subtle: ${borderSubtle.dark};
  --border-strong: ${borderStrong.dark};
  --text-primary: ${textPrimary.dark};
  --text-secondary: ${textSecondary.dark};
  --text-muted: ${textMuted.dark};
  --accent: ${accentText.dark};
  --accent-fill: ${accentFill.dark};
  --accent-fill-hover: ${accentHover.dark};
  --accent-contrast: #FFFFFF;
  --accent-soft: ${accentSoft.dark};
  --ok: ${ok.dark};
  --ok-soft: ${ok.softDark ?? '#0E2417'};
  --warn: ${warnDot.dark};
  --warn-text: ${warnText.dark};
  --warn-soft: ${warnText.softDark ?? '#26210C'};
  --err: ${err.dark};
  --err-soft: ${err.softDark ?? '#2A1214'};
}
*, *::before, *::after { box-sizing: border-box; }
[hidden] { display: none !important; }
html, body {
  margin: 0; padding: 0; height: 100%;
  background: var(--bg-page); color: var(--text-primary);
  font-family: var(--font-sans); font-size: 14px; font-weight: 450; line-height: 1.625;
}
.lg-console-shell { height: 100vh; display: flex; flex-direction: column; overflow: hidden; background: var(--bg-page); }
.lg-console-header {
  height: 56px; flex: 0 0 56px; display: flex; align-items: center; gap: 16px; padding: 0 18px;
  border-bottom: 1px solid var(--border-subtle); background: var(--bg-page);
}
.lg-console-brand { display: flex; align-items: center; gap: 9px; flex: 0 0 204px; font-weight: 700; white-space: nowrap; }
.lg-brand-mark {
  width: 28px; height: 28px; display: inline-flex; align-items: center; justify-content: center;
  border: 1px solid var(--border-strong); border-radius: 8px; background: var(--bg-elevated);
}
.lg-tenant-btn {
  height: 36px; display: inline-flex; align-items: center; gap: 8px; padding: 0 10px;
  border: 1px solid var(--border-subtle); border-radius: 6px; background: var(--bg-surface); color: var(--text-secondary); font-size: 13px;
}
.lg-tenant-btn small { color: var(--text-muted); font-size: 11px; }
.lg-tenant-btn strong { color: var(--text-primary); font-weight: 600; }
.lg-global-search {
  width: min(420px, 36vw); height: 34px; margin: 0 auto; display: flex; align-items: center; gap: 8px; padding: 0 10px;
  border: 1px solid var(--border-subtle); border-radius: 6px; background: var(--bg-input); color: var(--text-muted); font-size: 13px;
}
.lg-global-search kbd { margin-left: auto; padding: 1px 5px; border: 1px solid var(--border-subtle); border-radius: 4px; font: 11px var(--font-mono); }
.lg-header-actions { display: flex; align-items: center; gap: 8px; margin-left: auto; font-size: 13px; color: var(--text-secondary); }
.lg-header-btn {
  height: 32px; display: inline-flex; align-items: center; gap: 6px; padding: 0 9px;
  border: 0; border-radius: 6px; background: transparent; color: var(--text-secondary); font-size: 13px; cursor: pointer;
}
.lg-user-avatar {
  width: 24px; height: 24px; border-radius: 50%; display: inline-flex; align-items: center; justify-content: center;
  background: var(--accent-fill); color: var(--accent-contrast); font-size: 11px; font-weight: 600;
}
.lg-console-body { flex: 1; min-height: 0; display: flex; }
.lg-console-sidebar {
  width: 224px; flex: 0 0 224px; display: flex; flex-direction: column; padding: 12px 10px;
  border-right: 1px solid var(--border-subtle); background: var(--bg-page);
}
.lg-nav-group-label { padding: 8px 10px 4px; font-size: 11px; color: var(--text-muted); }
.lg-nav-link {
  display: flex; align-items: center; gap: 9px; height: 32px; padding: 0 10px;
  border-radius: 6px; color: var(--text-secondary); font-size: 14px; text-decoration: none;
}
.lg-nav-link.is-active { background: var(--accent-soft); color: var(--accent); font-weight: 600; }
.lg-sidebar-footer {
  margin-top: auto; padding: 10px 10px 0; border-top: 1px solid var(--border-subtle);
  display: flex; align-items: center; justify-content: space-between; font-size: 13px; color: var(--text-secondary);
}
.lg-sidebar-footer kbd { padding: 1px 6px; border: 1px solid var(--border-subtle); border-radius: 4px; font-size: 11px; color: var(--text-muted); }
.a3-page { flex: 1; min-width: 0; overflow-y: auto; background: var(--bg-surface); color: var(--text-primary); }
.a3-head { display: flex; align-items: flex-start; justify-content: space-between; gap: 20px; padding: 24px 32px 0; }
.a3-head h1 { margin: 0; font-size: 20px; font-weight: 600; line-height: 1.4; }
.a3-meta { margin: 4px 0 0; font-size: 13px; color: var(--text-muted); }
.a3-actions { display: flex; align-items: center; gap: 8px; flex-shrink: 0; }
.a3-btn {
  display: inline-flex; align-items: center; justify-content: center; height: 32px; padding: 0 12px;
  border: 1px solid var(--border-subtle); border-radius: 8px; background: var(--bg-surface); color: var(--text-primary); font-size: 13px; cursor: pointer;
}
.a3-btn.is-primary { border-color: transparent; background: var(--accent-fill); color: var(--accent-contrast); font-weight: 600; }
.a3-notice {
  display: flex; align-items: center; gap: 10px; margin: 18px 32px 0; padding: 10px 14px;
  border-radius: 8px; background: var(--warn-soft); color: var(--text-primary); font-size: 13px;
}
.a3-kpis { display: grid; grid-template-columns: repeat(4, minmax(0, 1fr)); margin: 22px 32px 0; }
.a3-kpi { padding: 2px 20px 0; }
.a3-kpi:first-child { padding-left: 0; }
.a3-kpi + .a3-kpi { border-left: 1px solid var(--border-subtle); }
.a3-kpi small { display: block; font-size: 13px; color: var(--text-muted); }
.a3-kpi strong { display: block; margin-top: 6px; font-size: 20px; font-weight: 600; font-variant-numeric: tabular-nums; }
.a3-table { width: 100%; border-collapse: collapse; margin-top: 22px; }
.a3-table th { height: 36px; padding: 0 12px; text-align: left; font-size: 12px; font-weight: 400; color: var(--text-muted); border-bottom: 1px solid var(--border-subtle); }
.a3-table td { height: 48px; padding: 0 12px; border-bottom: 1px solid var(--border-subtle); font-size: 13px; }
.a3-table th:first-child, .a3-table td:first-child { padding-left: 32px; }
.a3-table th:last-child, .a3-table td:last-child { padding-right: 32px; }
.a3-dot { display: inline-block; width: 6px; height: 6px; border-radius: 50%; margin-right: 7px; vertical-align: 1px; background: var(--text-muted); }
.a3-dot.is-ok { background: var(--ok); }
.a3-dot.is-warn { background: var(--warn); }
.a3-dot.is-err { background: var(--err); }
.lg-mobile-nav-btn, .lg-mobile-search-btn {
  display: none; align-items: center; justify-content: center; width: 32px; height: 32px; flex-shrink: 0;
  border: 1px solid var(--border-subtle); border-radius: 6px; background: var(--bg-surface); color: var(--text-primary); cursor: pointer;
}
@media (max-width: 860px) {
  .lg-console-header { padding: 0 12px; gap: 8px; }
  .lg-mobile-nav-btn, .lg-mobile-search-btn { display: inline-flex; }
  .lg-console-brand { flex: 0 1 auto; min-width: 0; font-size: 13px; }
  .lg-tenant-btn, .lg-global-search, .lg-header-link { display: none; }
  .lg-console-body { position: relative; }
  .lg-console-sidebar {
    display: none; position: fixed; top: 56px; left: 0; bottom: 0; z-index: 40;
    width: min(260px, 82vw); box-shadow: 8px 0 24px rgba(0, 0, 0, 0.16);
  }
  .lg-console-sidebar.is-open { display: flex; }
  .a3-head { padding: 16px 16px 0; flex-direction: column; }
  .a3-notice, .a3-kpis { margin-left: 16px; margin-right: 16px; }
  .a3-kpis { grid-template-columns: repeat(2, minmax(0, 1fr)); row-gap: 14px; }
  .a3-kpi:nth-child(odd) { border-left: 0; padding-left: 0; }
}
`;

  const safeTitle = escapeHtmlText(opts.featureTitle);
  const safeSub = escapeHtmlText(opts.featureSubtitle);
  const pulseSvg = `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true" style="width:16px;height:16px"><path d="M22 12h-2.48a2 2 0 0 0-1.93 1.46l-2.35 8.36a.25.25 0 0 1-.48 0L9.24 2.18a.25.25 0 0 0-.48 0l-2.35 8.36A2 2 0 0 1 4.49 12H2"/></svg>`;
  const menuSvg = `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true" style="width:16px;height:16px"><line x1="4" y1="6" x2="20" y2="6"/><line x1="4" y1="12" x2="20" y2="12"/><line x1="4" y1="18" x2="20" y2="18"/></svg>`;
  const searchSvg = `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true" style="width:15px;height:15px"><circle cx="11" cy="11" r="7"/><line x1="21" y1="21" x2="16.65" y2="16.65"/></svg>`;

  const htmlPrototypeTemplate = `<!doctype html>
<html lang="zh-CN" data-theme="light">
<head>
  <meta charset="UTF-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>LLM Gateway · ${safeTitle}</title>
  <style>${tokensCss}</style>
</head>
<body>
  <div class="lg-console-shell" data-shell="FW-LLMGW">
    <header class="lg-console-header">
      <button type="button" class="lg-mobile-nav-btn" id="fw-nav-btn" aria-label="展开导航菜单" aria-expanded="false">${menuSvg}</button>
      <div class="lg-console-brand">
        <span class="lg-brand-mark">${pulseSvg}</span>
        <span>LLM Gateway</span>
      </div>
      <div class="lg-tenant-btn"><small>组织</small><strong>MAP Internal</strong></div>
      <div class="lg-global-search"><span>按 requestId 定位请求</span><kbd>Enter</kbd></div>
      <div class="lg-header-actions">
        <button type="button" class="lg-mobile-search-btn" aria-label="按 requestId 定位请求">${searchSvg}</button>
        <span class="lg-header-link">相关教程</span>
        <span class="lg-header-link">文档</span>
        <button type="button" class="lg-header-btn" id="fw-theme-btn">切换主题</button>
        <span class="lg-user-avatar">管</span>
      </div>
    </header>
    <div class="lg-console-body">
      <aside class="lg-console-sidebar" id="fw-sidebar" aria-label="主导航">
        <div class="lg-nav-group-label">工作区</div>
        <a class="lg-nav-link is-active" href="#">${safeTitle}</a>
        <a class="lg-nav-link" href="#">请求记录</a>
        <a class="lg-nav-link" href="#">调用方</a>
        <div class="lg-nav-group-label">路由</div>
        <a class="lg-nav-link" href="#">公开模型</a>
        <a class="lg-nav-link" href="#">上游</a>
        <div class="lg-nav-group-label">治理</div>
        <a class="lg-nav-link" href="#">预算与用量</a>
        <div class="lg-sidebar-footer"><span>提交缺陷</span><kbd>Ctrl+B</kbd></div>
      </aside>
      <main class="a3-page">
        <header class="a3-head">
          <div>
            <h1>${safeTitle}</h1>
            <p class="a3-meta">${safeSub}</p>
          </div>
          <div class="a3-actions">
            <button type="button" class="a3-btn">次要操作</button>
            <button type="button" class="a3-btn is-primary">执行主操作</button>
          </div>
        </header>
        <div class="a3-notice"><span>有 1 项待处理事项，点击下方行即可查看白话原因并一步修复。</span></div>
        <section class="a3-kpis" aria-label="关键指标">
          <div class="a3-kpi"><small>请求量</small><strong>18,420</strong></div>
          <div class="a3-kpi"><small>成功率</small><strong>98.9%</strong></div>
          <div class="a3-kpi"><small>P95 耗时</small><strong>1.18s</strong></div>
          <div class="a3-kpi"><small>估算费用</small><strong>$46.80</strong></div>
        </section>
        <table class="a3-table">
          <thead><tr><th>对象</th><th>说明</th><th>状态</th></tr></thead>
          <tbody>
            <tr><td>核心业务通道 A</td><td>主线路直连正常</td><td><span class="a3-dot is-ok"></span>正常</td></tr>
            <tr><td>核心业务通道 B</td><td>上游繁忙，已切备用线路</td><td><span class="a3-dot is-warn"></span>待复核</td></tr>
          </tbody>
        </table>
      </main>
    </div>
  </div>
  <script>
    (function () {
      var params = new URLSearchParams(window.location.search);
      var currentAttr = document.documentElement.getAttribute('data-theme');
      var t = params.get('theme') === 'dark' ? 'dark' : params.get('theme') === 'light' ? 'light' : (currentAttr === 'dark' ? 'dark' : 'light');
      document.documentElement.setAttribute('data-theme', t);
      var btn = document.getElementById('fw-theme-btn');
      if (btn) btn.addEventListener('click', function () {
        var next = document.documentElement.getAttribute('data-theme') === 'dark' ? 'light' : 'dark';
        document.documentElement.setAttribute('data-theme', next);
      });
      var navBtn = document.getElementById('fw-nav-btn');
      var sidebar = document.getElementById('fw-sidebar');
      if (navBtn && sidebar) {
        navBtn.addEventListener('click', function () {
          var open = sidebar.classList.toggle('is-open');
          navBtn.setAttribute('aria-expanded', open ? 'true' : 'false');
        });
        document.addEventListener('keydown', function (e) {
          if (e.key === 'Escape' && sidebar.classList.contains('is-open')) {
            sidebar.classList.remove('is-open');
            navBtn.setAttribute('aria-expanded', 'false');
          }
        });
      }
    })();
  </script>
</body>
</html>
`;

  const commentTitle = escapeBlockComment(opts.featureTitle);
  const jsxTitle = escapeJsxText(opts.featureTitle);
  const jsxSub = escapeJsxText(opts.featureSubtitle);
  const reactPageTemplateTsx = `/* ${commentTitle} — 基于 FW-LLMGW（A3 安静精密）权威代码框架生成
 * 模块路径：llmgw/web
 * 设计规范：.design/llmgw-console/rules.md
 * 外壳组件：llmgw/web/src/components/ConsoleLayout.tsx
 */
import { useState } from 'react';
import { PageHead, Seg } from '@/components/a3/kit';

export function ${opts.componentName}Page(): JSX.Element {
  const [filter, setFilter] = useState<'all' | 'pending'>('all');
  return (
    <div className="a3-page" data-shell="FW-LLMGW">
      <PageHead
        title="${jsxTitle}"
        meta={<span>${jsxSub}</span>}
        actions={
          <>
            <Seg
              label="状态筛选"
              value={filter}
              onChange={setFilter}
              items={[
                { key: 'all', label: '全部' },
                { key: 'pending', label: '待处理' },
              ]}
            />
            <button type="button" className="a3-btn is-primary">执行主操作</button>
          </>
        }
      />
    </div>
  );
}
`;

  return {
    tokensCss,
    reactPageTemplateTsx,
    prototypeBundle: undefined,
    htmlPrototypeTemplate,
  };
}

/* -------------------------------------------------------------------------- */
/*  其他三大权威框架 (FW-MAP-ADMIN / FW-LLMGW / FW-FIELD-MOBILE) 专属代码模板 */
/* -------------------------------------------------------------------------- */

function buildGenericFrameworkTemplates(
  profile: DesignFrameworkProfile,
  opts: { componentName: string; featureTitle: string; featureSubtitle: string; featureRoute: string; baselineSha: string },
) {
  const primary = profile.palettes.primary[0] ?? profile.primaryColors[0];
  const base = profile.palettes.neutral[0] ?? profile.neutralColors[0];
  const raised = profile.palettes.neutral[1] ?? profile.neutralColors[1] ?? base;
  const line = profile.palettes.neutral[2] ?? profile.neutralColors[2] ?? base;
  const fg = profile.palettes.neutral[4] ?? profile.neutralColors[4] ?? { lightHex: '#1F1E1B', darkHex: '#ECEEF2' };
  const muted = profile.palettes.neutral[5] ?? profile.neutralColors[5] ?? { lightHex: '#5C5850', darkHex: '#9BA1AE' };
  const ok = profile.palettes.semantic[0] ?? profile.semanticColors[0] ?? { lightHex: '#059467', darkHex: '#3FB974', softLightHex: '#EAF7F1', softDarkHex: '#132B1E' };
  const warn = profile.palettes.semantic[1] ?? profile.semanticColors[1] ?? { lightHex: '#C8793B', darkHex: '#F09A3E', softLightHex: '#FEF6E7', softDarkHex: '#2E200F' };
  const isMobile = profile.id === 'FW-FIELD-MOBILE';
  const shellAttr = `data-shell="${profile.id}"`;

  const tokensCss = `/* ${profile.id} (${profile.displayTitle}) 权威代码框架样式表 */
[data-theme='light'], :root:not([data-theme='dark']) {
  color-scheme: light;
  --fw-primary: ${primary?.lightHex ?? '#C6613F'};
  --fw-bg-base: ${base?.lightHex ?? '#FAF8F5'};
  --fw-bg-raised: ${raised?.lightHex ?? '#FFFFFF'};
  --fw-border: ${line?.lightHex ?? '#E6E1D8'};
  --fw-fg: ${fg.lightHex};
  --fw-muted: ${muted.lightHex};
  --fw-ok: ${ok.lightHex};
  --fw-ok-soft: ${ok.softLightHex ?? '#EAF7F1'};
  --fw-warn: ${warn.lightHex};
  --fw-warn-soft: ${warn.softLightHex ?? '#FEF6E7'};
}
[data-theme='dark'] {
  color-scheme: dark;
  --fw-primary: ${primary?.darkHex ?? '#E07A56'};
  --fw-bg-base: ${base?.darkHex ?? '#111317'};
  --fw-bg-raised: ${raised?.darkHex ?? '#1A1D24'};
  --fw-border: ${line?.darkHex ?? '#2B303B'};
  --fw-fg: ${fg.darkHex};
  --fw-muted: ${muted.darkHex};
  --fw-ok: ${ok.darkHex};
  --fw-ok-soft: ${ok.softDarkHex ?? '#132B1E'};
  --fw-warn: ${warn.darkHex};
  --fw-warn-soft: ${warn.softDarkHex ?? '#2E200F'};
}
*, *::before, *::after { box-sizing: border-box; }
[hidden] { display: none !important; }
body {
  margin: 0;
  font-family: 'Plus Jakarta Sans', 'Inter', 'PingFang SC', 'Microsoft YaHei', sans-serif;
  background: var(--fw-bg-base);
  color: var(--fw-fg);
}
.fw-shell {
  display: grid;
  min-height: 100vh;
  grid-template-columns: ${isMobile ? 'minmax(0, 1fr)' : '13.75rem minmax(0, 1fr)'};
}
.fw-sidebar {
  display: ${isMobile ? 'none' : 'flex'};
  flex-direction: column;
  gap: 0.35rem;
  padding: 1rem 0.75rem;
  border-right: 1px solid var(--fw-border);
  background: var(--fw-bg-raised);
}
.fw-nav-item {
  display: flex;
  align-items: center;
  justify-content: space-between;
  padding: 0.5rem 0.75rem;
  border-radius: 0.5rem;
  color: var(--fw-muted);
  font-size: 0.875rem;
}
.fw-nav-item[data-active='true'] {
  background: var(--fw-bg-base);
  color: var(--fw-fg);
  font-weight: 600;
  border-left: 3px solid var(--fw-primary);
}
.fw-main {
  min-width: 0;
  padding: ${isMobile ? '1rem 1rem 5rem' : '1.5rem 2rem'};
}
.fw-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 1rem;
  flex-wrap: wrap;
  margin-bottom: 1.25rem;
}
.fw-btn-primary {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  min-height: ${isMobile ? '3rem' : '2.25rem'};
  padding: 0 1rem;
  border: 0;
  border-radius: 0.5rem;
  background: var(--fw-primary);
  color: ${raised?.lightHex ?? '#FFFFFF'};
  font-weight: 600;
  cursor: pointer;
}
.fw-btn-outline {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  min-height: ${isMobile ? '3rem' : '2.25rem'};
  padding: 0 0.875rem;
  border: 1px solid var(--fw-border);
  border-radius: 0.5rem;
  background: var(--fw-bg-raised);
  color: var(--fw-fg);
  cursor: pointer;
}
.fw-grid {
  display: grid;
  grid-template-columns: ${isMobile ? 'minmax(0, 1fr)' : 'repeat(auto-fill, minmax(min(100%, 18rem), 1fr))'};
  gap: 1rem;
}
.fw-card {
  padding: 1rem;
  border: 1px solid var(--fw-border);
  border-radius: 0.625rem;
  background: var(--fw-bg-raised);
}
@media (max-width: 767px) {
  .fw-shell { grid-template-columns: minmax(0, 1fr); }
  .fw-sidebar { display: none; }
}
`;

  const safeTitle = escapeHtmlText(opts.featureTitle);
  const safeSub = escapeHtmlText(opts.featureSubtitle);
  const officialBrandSvg =
    profile.systemKey === 'map'
      ? `<svg viewBox="0 0 32 32" aria-hidden="true" style="width:1.4rem;height:1.4rem;flex-shrink:0;fill:var(--fw-primary)"><path d="m10 12.6 6 6.2v6.6l-6-6.2ZM22 12.6l-6 6.2v6.6l6-6.2Z" opacity="0.5"/><path d="M5 7.4 10 12.8v12.8H5ZM27 7.4 22 12.8v12.8h5Z" stroke="var(--fw-primary)" stroke-width="1.8" stroke-linejoin="round"/></svg>`
      : profile.systemKey === 'llmgw'
        ? `<span style="display:inline-flex;align-items:center;justify-content:center;width:1.5rem;height:1.5rem;border-radius:0.4rem;background:var(--fw-primary);color:var(--fw-bg-raised);flex-shrink:0"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true" style="width:0.95rem;height:0.95rem"><path d="M22 12h-2.48a2 2 0 0 0-1.93 1.46l-2.35 8.36a.25.25 0 0 1-.48 0L9.24 2.18a.25.25 0 0 0-.48 0l-2.35 8.36A2 2 0 0 1 4.49 12H2"/></svg></span>`
        : `<svg viewBox="0 0 32 32" aria-hidden="true" style="width:1.4rem;height:1.4rem;flex-shrink:0"><rect x="2" y="2" width="28" height="28" rx="8" fill="var(--fw-primary)"/><rect x="10.5" y="10.5" width="11" height="11" rx="2.5" fill="var(--fw-bg-raised)"/></svg>`;
  const htmlPrototypeTemplate = `<!doctype html>
<html lang="zh-CN" data-theme="light" data-cds-token-source="canonical">
<head>
  <meta charset="UTF-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>${escapeHtmlText(profile.displayTitle)} · ${safeTitle}</title>
  <style>${tokensCss}</style>
</head>
<body>
  <div class="fw-shell" ${shellAttr}>
    <aside class="fw-sidebar" aria-label="模块导航">
      <div style="display:flex;align-items:center;gap:0.55rem;padding:0.25rem 0.75rem 0.75rem">${officialBrandSvg}<strong>${escapeHtmlText(profile.displayTitle)}</strong></div>
      <div class="fw-nav-item" data-active="true"><span>${safeTitle}</span></div>
      <div class="fw-nav-item"><span>运行日志</span></div>
      <button type="button" class="fw-btn-outline" id="fw-theme-btn" style="margin-top:auto">切换深浅主题</button>
    </aside>
    <main class="fw-main">
      <header class="fw-head">
        <div>
          <h1 style="margin:0;font-size:1.375rem">${safeTitle}</h1>
          <p style="margin:0.35rem 0 0;color:var(--fw-muted);font-size:0.875rem">${safeSub}</p>
        </div>
        <button type="button" class="fw-btn-primary">执行主操作</button>
      </header>
      <section class="fw-grid">
        <article class="fw-card">
          <strong>核心业务通道 A</strong>
          <p style="margin:0.4rem 0 0;color:var(--fw-muted);font-size:0.8125rem">状态正常 · 已同步权威令牌契约</p>
        </article>
        <article class="fw-card">
          <strong>核心业务通道 B</strong>
          <p style="margin:0.4rem 0 0;color:var(--fw-muted);font-size:0.8125rem">待复核 · 支持一键钻取详情</p>
        </article>
      </section>
    </main>
  </div>
  <script>
    (function () {
      var params = new URLSearchParams(window.location.search);
      var currentAttr = document.documentElement.getAttribute('data-theme');
      var t = params.get('theme') === 'dark' ? 'dark' : params.get('theme') === 'light' ? 'light' : (currentAttr === 'dark' ? 'dark' : 'light');
      document.documentElement.setAttribute('data-theme', t);
      var btn = document.getElementById('fw-theme-btn');
      if (btn) btn.addEventListener('click', function () {
        var next = document.documentElement.getAttribute('data-theme') === 'dark' ? 'light' : 'dark';
        document.documentElement.setAttribute('data-theme', next);
      });
    })();
  </script>
</body>
</html>
`;

  const commentTitle = escapeBlockComment(opts.featureTitle);
  const jsxTitle = escapeJsxText(opts.featureTitle);
  const jsxSub = escapeJsxText(opts.featureSubtitle);
  const reactPageTemplateTsx = `/* ${commentTitle} — 基于 ${profile.id} (${escapeBlockComment(profile.displayTitle)}) 权威代码框架生成
 * 模块路径：${profile.agentManifest.repoModule}
 * 外壳组件：${profile.agentManifest.shellComponent}
 */
import { useState } from 'react';

export function ${opts.componentName}Page(): JSX.Element {
  const [filter, setFilter] = useState<'all' | 'ready' | 'pending'>('all');
  return (
    <section data-shell="${profile.id}" className="min-w-0 space-y-4 p-6">
      <header className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <h1 className="text-xl font-semibold">${jsxTitle}</h1>
          <p className="mt-1 text-sm opacity-75">${jsxSub}</p>
        </div>
        <button type="button" className="rounded-md px-3.5 py-2 text-sm font-semibold">
          新建条目
        </button>
      </header>
      <div className="flex gap-3 border-b pb-2 text-sm" role="group" aria-label="状态筛选">
        {(['all', 'ready', 'pending'] as const).map(key => (
          <button key={key} type="button" aria-pressed={filter === key} onClick={() => setFilter(key)}>
            {key === 'all' ? '全部' : key === 'ready' ? '已就绪' : '待处理'}
          </button>
        ))}
      </div>
    </section>
  );
}
`;

  const bundleSupported = supportsPrototypeBundle(profile);
  const hostStyleImports =
    profile.agentManifest.repoModule === 'prd-admin'
      ? `import '@/styles/tailwind.css';\nimport '@/styles/tokens.css';\nimport '@/styles/globals.css';\n`
      : '';

  return {
    tokensCss,
    reactPageTemplateTsx,
    prototypeBundle: bundleSupported
      ? {
          'prototype.json': JSON.stringify(
            {
              web: profile.agentManifest.repoModule,
              baseline: opts.baselineSha,
              entry: 'src/main.tsx',
              overrides: {},
              added: {
                [`src/pages/${opts.componentName}Page.tsx`]: `src/overrides/${opts.componentName}Page.tsx`,
              },
              title: opts.featureTitle,
            },
            null,
            2,
          ),
          [`src/overrides/${opts.componentName}Page.tsx`]: reactPageTemplateTsx,
          'src/tokens.css': tokensCss,
          'src/main.tsx': `/* ${commentTitle} 原型打包入口（供 prototype-build.mjs 打包生成 dist/index.html） */
import { createRoot } from 'react-dom/client';
${hostStyleImports}import './tokens.css';
import { ${opts.componentName}Page } from '@/pages/${opts.componentName}Page';

const requestedTheme = new URLSearchParams(window.location.search).get('theme');
const currentAttr = document.documentElement.getAttribute('data-theme');
const initialTheme =
  requestedTheme === 'dark' ? 'dark' : requestedTheme === 'light' ? 'light' : currentAttr === 'dark' ? 'dark' : 'light';
document.documentElement.dataset.theme = initialTheme;

const root = document.getElementById('root');
if (root) {
  createRoot(root).render(<${opts.componentName}Page />);
}
`,
        }
      : undefined,
    htmlPrototypeTemplate,
  };
}

export function buildFrameworkCodeTemplate(
  projectId: string,
  workspace: WorkspaceFrameworkSlice | undefined,
  input: FrameworkTemplateRequest = {},
) {
  const rawId = sanitizeText(input.frameworkId, 'FW-CDS-UI', 48).toUpperCase();
  const rows = collectWorkspaceFrameworks(workspace);
  const matched =
    rows.find(r => r.profile.id.toUpperCase() === rawId) ??
    (BUILTIN_FRAMEWORK_PROFILES[rawId]
      ? {
          framework: undefined,
          effectiveRevision: undefined,
          profile: BUILTIN_FRAMEWORK_PROFILES[rawId],
          title: BUILTIN_FRAMEWORK_PROFILES[rawId].displayTitle,
          adoptedVersion: BUILTIN_FRAMEWORK_PROFILES[rawId].agentManifest.version,
          latestVersion: BUILTIN_FRAMEWORK_PROFILES[rawId].agentManifest.version,
        }
      : undefined);

  if (!matched) {
    const available = rows.map(r => r.profile.id).join(', ');
    throw new Error(`未找到设计框架 ${rawId}（当前可用框架：${available}）`);
  }

  const { effectiveRevision, profile, adoptedVersion, latestVersion } = matched;
  const activeTier = resolveActiveTier(workspace, effectiveRevision, profile);
  const tierSpec = GOVERNANCE_TIERS.find(t => t.id === activeTier) ?? GOVERNANCE_TIERS[2];

  const featureTitle = sanitizeText(input.featureTitle, '资源与运行治理台', 60);
  const featureSubtitle = sanitizeText(
    input.featureSubtitle,
    `统一管理${featureTitle}的核心配置、实时健康状态与幂等操作回执。`,
    120,
  );
  const featureSlug = sanitizeText(input.featureSlug, 'resource-governance', 48)
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, '-');
  const rawRoute = sanitizeText(input.featureRoute, `/${featureSlug}`, 64);
  const featureRoute = rawRoute.startsWith('/') ? rawRoute : `/${rawRoute}`;
  const activeNav = resolveCdsNavKey(input.navActiveKey);
  const componentName = toPascalIdentifier(featureSlug, 'ResourceGovernance');
  const baselineSha = resolveGitBaselineSha();
  const target: FrameworkTemplateTarget =
    input.target === 'react-tsx' || input.target === 'prototype-bundle' || input.target === 'html-prototype'
      ? input.target
      : 'all';
  const bundleSupported = supportsPrototypeBundle(profile);
  if (target === 'prototype-bundle' && !bundleSupported) {
    throw new Error(
      `框架 ${profile.id}（模块 ${profile.agentManifest.repoModule}）不支持 Tailwind/Vite 原型打包器 prototype-build.mjs，请改用 target: "html-prototype" 或 "react-tsx"`,
    );
  }

  const canonicalTokens = extractCanonicalProjectCssTokens(profile.id);
  let tokensCss: string;
  let reactPageTemplateTsx: string;
  let prototypeBundle: Record<string, string> | undefined;
  let htmlPrototypeTemplate: string;

  if (profile.id === 'FW-CDS-UI') {
    tokensCss = buildCdsTokensCss(canonicalTokens);
    reactPageTemplateTsx = buildCdsReactPageTemplateTsx({
      componentName,
      featureTitle,
      featureSubtitle,
      featureRoute,
      navActiveKey: activeNav.appNavKey,
    });
    prototypeBundle = buildCdsPrototypeBundle({
      componentName,
      featureTitle,
      featureRoute,
      reactPageTemplateTsx,
      baselineSha,
    });
    htmlPrototypeTemplate = buildCdsHtmlPrototypeTemplate({
      featureTitle,
      featureSubtitle,
      activeNav,
      tokensCss,
    });
  } else if (profile.id === 'FW-LLMGW') {
    const built = buildLlmgwFrameworkTemplates(profile, {
      componentName,
      featureTitle,
      featureSubtitle,
      featureRoute,
    });
    tokensCss = built.tokensCss;
    reactPageTemplateTsx = built.reactPageTemplateTsx;
    prototypeBundle = built.prototypeBundle;
    htmlPrototypeTemplate = built.htmlPrototypeTemplate;
  } else {
    const built = buildGenericFrameworkTemplates(profile, {
      componentName,
      featureTitle,
      featureSubtitle,
      featureRoute,
      baselineSha,
    });
    const canonicalLines = canonicalTokens.liveSynced
      ? Object.entries(canonicalTokens.lightVars)
          .map(([k, v]) => `  ${k}: ${v};`)
          .join('\n')
      : '';
    tokensCss = canonicalLines
      ? `${built.tokensCss}\n/* 同步自项目真实令牌 ${canonicalTokens.sourceFile} */\n:root {\n${canonicalLines}\n}\n`
      : built.tokensCss;
    reactPageTemplateTsx = built.reactPageTemplateTsx;
    prototypeBundle = built.prototypeBundle;
    htmlPrototypeTemplate = canonicalLines
      ? built.htmlPrototypeTemplate.replace('</style>', `\n/* 同步自项目真实令牌 ${canonicalTokens.sourceFile} */\n:root {\n${canonicalLines}\n}\n</style>`)
      : built.htmlPrototypeTemplate;
  }

  return {
    projectId,
    frameworkId: profile.id,
    displayTitle: profile.displayTitle,
    adoptedVersion,
    latestVersion,
    activeTier,
    canonicalTokenSource: {
      file: canonicalTokens.sourceFile || profile.agentManifest.tokensSource,
      liveSynced: canonicalTokens.liveSynced,
      tokenCount: canonicalTokens.tokenCount,
    },
    tierPolicy: {
      id: tierSpec.id,
      name: tierSpec.name,
      badge: tierSpec.scopeBadge,
      unhandledRule: tierSpec.uncoveredPolicy,
      overrideRule: tierSpec.overridePolicy,
      gateRule: tierSpec.gatePolicy,
    },
    contract: {
      humanRecognitionOneLiner: stripForbiddenContractChars(profile.humanRecognitionOneLiner),
      repoModule: profile.agentManifest.repoModule,
      shellComponent: profile.agentManifest.shellComponent,
      shellMarker: profile.agentManifest.shellMarker,
      tokensSource: profile.agentManifest.tokensSource,
      navKeyMapping: CDS_TOP_RAIL_ITEMS.map(item => ({
        appNavKey: item.appNavKey,
        railKey: item.railKey,
        label: item.shortLabel,
      })),
      shellConventions: profile.shellConventions.map(sc => ({
        ...sc,
        spec: stripForbiddenContractChars(sc.spec),
        forbidden: stripForbiddenContractChars(sc.forbidden),
      })),
      palette: profile.palettes,
      scaleAndGuardRules:
        profile.id === 'FW-CDS-UI'
          ? [
              '全局尺度 html { font-size: 85% }：TSX 与 CSS 中所有 >= 4px 的尺寸必须使用 rem（px / 16），仅 1px..3px 发丝边框/竖条允许保留 px；严禁写 style={{ width: 360 }} 数字长度。',
              '白天主题严禁出现任何暗色硬编码底块（如 #0a0a0f、#090b0e、#0d0f13、#111827）或暗色兜底 var(--x, #0a0a0f)。',
              '主按钮底色走 hsl(var(--primary)) (#F26D0D)，文字色必须走 hsl(var(--primary-foreground)) (222 24% 8% 近黑深墨字)，严禁改成白字或加 text-white。',
              '公共外壳严格保持两行网格：横贯顶栏 TopBar (4.05rem) + 左侧图标轨 AppRail (4.5rem，左 3px 竖条激活) + 内嵌 1.15rem 圆角工作区 .cds-main；严禁画假浏览器三圆点地址栏或套第二层假左轨。',
              '单屏页头右侧仅允许 1 个实心炽橙主按钮，其余辅助操作走线框或幽灵按钮；按钮内图标占按钮尺寸比例 >= 55%。',
              '全文件（HTML / TSX / CSS / 文案 / 注释）严禁任何 Emoji 字符与带圈数字（Unicode U+2460..U+2473），严禁硬编码真实线上部署域名（统一用 example.com 占位）。',
              '隐藏浮层与双主题契约：使用 hidden 属性隐藏 flex/grid 浮层时必须保留 [hidden] { display: none !important }；深色画框 <html data-theme="dark"> 不得被脚本无条件重置为 light。',
              '响应式契约：< 768px 左轨自动隐藏并切换为顶栏汉堡 8 项主导航抽屉，卡片双栏自动折叠为单列，375x812 手机视口严禁整页横向溢出。',
            ]
          : [
              '严格使用框架根令牌变量，支持 [data-theme="light"] 与 [data-theme="dark"] 双主题切换，白天主题严禁硬编码暗色底块。',
              '全文件严禁任何 Emoji 字符与带圈数字（Unicode U+2460..U+2473），严禁硬编码真实线上部署域名（统一用 example.com 占位）。',
              '每屏仅保留 1 个最高权重主操作按钮，覆盖空态、异常恢复态与 375px 窄屏零横向溢出。',
            ],
      hardGates: profile.agentManifest.hardGates.map(stripForbiddenContractChars),
    },
    codeFramework: {
      prototypeBundleSupported: bundleSupported,
      tokensCss,
      ...(target === 'all' || target === 'react-tsx'
        ? {
            reactPageFile: `${profile.agentManifest.repoModule}/src/pages/${componentName}Page.tsx`,
            reactPageTemplateTsx,
          }
        : {}),
      ...((target === 'all' || target === 'prototype-bundle') && prototypeBundle ? { prototypeBundle } : {}),
      ...(target === 'all' || target === 'html-prototype' ? { htmlPrototypeTemplate } : {}),
    },
    recommendedWorkflow: [
      '第 1 步：以 codeFramework.reactPageTemplateTsx（正式 React 页面）与 codeFramework.htmlPrototypeTemplate（1:1 外壳独立交互原型）为基底替换业务字段、状态枚举、卡片指标、详情抽屉与操作弹窗，不要改动公共外壳几何与根令牌。',
      ...(bundleSupported
        ? [
            '第 2 步：若在本地检出仓库内构建带正式构建指纹的单文件原型包，将 codeFramework.prototypeBundle 写入草稿目录后执行：node .claude/skills/cds/scripts/design/prototype-build.mjs --dir <草稿目录> --checkout <仓库根目录>。',
          ]
        : [
            '第 2 步：当前框架模块不使用 Tailwind/Vite 原型打包器，单文件多态交互预览请直接使用 codeFramework.htmlPrototypeTemplate，正式工程页面请落入 codeFramework.reactPageFile。',
          ]),
      '第 3 步：调用 MCP 工具 cds_framework_validate（传入 frameworkId、tsx/css/html 与 strict: true），确认 errorCount === 0 且 warningCount === 0。',
      '第 4 步：调用 cds_draft_create（传入稳定的 topicKey，支持直接传入带 note 与 connectFrom 的 frames 数组，或先创建草稿再调用 cds_draft_put_frame；后续新一轮方案演进调用 cds_draft_sheet_create 在同一份草稿内新增「纸张」，严禁同一功能创建两份草稿）将多状态画面推送到 CDS 设计草稿供视觉核验。',
    ],
  };
}

/* -------------------------------------------------------------------------- */
/*  cds_framework_validate —— 确定性框架门禁与代码质量自动校验器              */
/* -------------------------------------------------------------------------- */

const EMOJI_OR_CIRCLED_RE =
  /[\u{1F300}-\u{1FAFF}\u{2600}-\u{27BF}\u{2460}-\u{2473}\u{2776}-\u{277F}\u{FE0F}]/u;
const DEPLOY_DOMAIN_RE = /\b(?:miduo\.org|ebcone\.net|ebcone\.cn)\b/i;
const PX_LITERAL_RE = /(?<![A-Za-z0-9.])(\d*\.?\d+)px(?![A-Za-z0-9])/g;
const LENGTH_PROPS = [
  'width', 'height', 'minWidth', 'maxWidth', 'minHeight', 'maxHeight',
  'top', 'left', 'right', 'bottom', 'inset', 'fontSize', 'gap', 'rowGap', 'columnGap',
  'padding', 'paddingTop', 'paddingRight', 'paddingBottom', 'paddingLeft',
  'margin', 'marginTop', 'marginRight', 'marginBottom', 'marginLeft', 'borderRadius',
];
const NUMERIC_STYLE_RE = new RegExp(`\\b(${LENGTH_PROPS.join('|')})\\s*:\\s*(\\d+)\\s*[,}]`, 'g');
const DARK_HEX_IN_LIGHT_RE =
  /(?:background(?:-color)?\s*:\s*(?:#0[0-9a-f]{5}\b|#1[0-9a-f]{5}\b|rgb\(\s*(?:[01]?\d|2[0-5])\s*,\s*(?:[01]?\d|2[0-5])\s*,\s*(?:[01]?\d|2[0-5])))/i;
const DARK_VAR_FALLBACK_RE = /var\(\s*--[a-z0-9_-]+\s*,\s*#(?:0[0-9a-f]{5}|1[0-9a-f]{5}|000|111)\b/i;
const FAKE_BROWSER_CHROME_RE = /(?:#ff5f56[\s\S]{0,160}#ffbd2e[\s\S]{0,160}#27c93f|fake-browser-dots)/i;
const RAW_TECH_ERROR_COPY_RE =
  /(?:NullReferenceException|StackTrace|ECONNREFUSED|UnhandledPromiseRejection|HTTP\s+50[0234]\b)/;

function stripCommentsAndMediaConditions(source: string): string {
  return source
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .replace(/<!--[\s\S]*?-->/g, '')
    .replace(/^[ \t]*\/\/.*$/gm, '')
    .replace(/@media[^{]*/g, '');
}

function isPureDarkSelector(rawSelector: string): boolean {
  const trimmed = rawSelector.trim();
  if (!trimmed || trimmed.startsWith('@')) return false;
  // 按括号外的顶层逗号切分复合选择器，剥离 :not(...) 后要求每一分支均显式限定在 dark 主题下
  const parts: string[] = [];
  let depth = 0;
  let start = 0;
  for (let i = 0; i < trimmed.length; i += 1) {
    const ch = trimmed[i];
    if (ch === '(' || ch === '[') depth += 1;
    else if (ch === ')' || ch === ']') depth = Math.max(0, depth - 1);
    else if (ch === ',' && depth === 0) {
      parts.push(trimmed.slice(start, i));
      start = i + 1;
    }
  }
  parts.push(trimmed.slice(start));
  const cleaned = parts
    .map(s => s.replace(/:not\([^)]*\)/gi, '').trim())
    .filter(Boolean);
  return cleaned.length > 0 && cleaned.every(p => /\[data-theme=['"]dark['"]\]/i.test(p));
}

function stripDarkRulesFromCssSheet(rawCss: string): string {
  const css = rawCss.replace(/\/\*[\s\S]*?\*\//g, '');
  let out = '';
  const darkStack: boolean[] = [];
  let selectorStart = 0;
  let emitCursor = 0;
  let i = 0;

  while (i < css.length) {
    const ch = css[i];
    if (ch === '"' || ch === "'") {
      const quote = ch;
      i += 1;
      while (i < css.length && css[i] !== quote) {
        if (css[i] === '\\') i += 1;
        i += 1;
      }
      i += 1;
      continue;
    }
    const parentDark = darkStack.length > 0 && darkStack[darkStack.length - 1];
    if (ch === '{') {
      const rawSelector = css.slice(selectorStart, i);
      const nowDark = parentDark || isPureDarkSelector(rawSelector);
      if (!nowDark) {
        out += css.slice(emitCursor, i + 1);
        emitCursor = i + 1;
      } else if (!parentDark) {
        out += css.slice(emitCursor, selectorStart);
      }
      darkStack.push(nowDark);
      selectorStart = i + 1;
      i += 1;
      continue;
    }
    if (ch === ';') {
      if (!parentDark) {
        out += css.slice(emitCursor, i + 1);
        emitCursor = i + 1;
      }
      selectorStart = i + 1;
      i += 1;
      continue;
    }
    if (ch === '}') {
      const wasDark = darkStack.pop() ?? false;
      const nextDark = darkStack.length > 0 && darkStack[darkStack.length - 1];
      if (!wasDark) {
        out += css.slice(emitCursor, i + 1);
      }
      selectorStart = i + 1;
      if (!nextDark) {
        emitCursor = i + 1;
      }
      i += 1;
      continue;
    }
    i += 1;
  }

  const stillDark = darkStack.length > 0 && darkStack[darkStack.length - 1];
  if (!stillDark && emitCursor < css.length) {
    out += css.slice(emitCursor);
  }
  return out;
}

function stripDarkThemeBlocks(cssOrHtml: string): string {
  if (/<\s*style\b/i.test(cssOrHtml)) {
    return cssOrHtml.replace(/(<\s*style\b[^>]*>)([\s\S]*?)(<\s*\/\s*style\s*>)/gi, (_m, open, body, close) => {
      return `${open}${stripDarkRulesFromCssSheet(body)}${close}`;
    });
  }
  return stripDarkRulesFromCssSheet(cssOrHtml);
}

function normalizeHex(hex: string): string {
  const h = hex.toLowerCase();
  if (h.length === 4) {
    return `#${h[1]}${h[1]}${h[2]}${h[2]}${h[3]}${h[3]}`;
  }
  return h;
}

function collectRegisteredHexPalette(profile: DesignFrameworkProfile): Set<string> {
  const set = new Set<string>(['#ffffff', '#000000']);
  const groups = [
    ...(profile.primaryColors ?? []),
    ...(profile.neutralColors ?? []),
    ...(profile.semanticColors ?? []),
    ...(profile.specialColors ?? []),
    ...(profile.palettes?.primary ?? []),
    ...(profile.palettes?.neutral ?? []),
    ...(profile.palettes?.semantic ?? []),
    ...(profile.palettes?.dedicated ?? []),
  ];
  for (const sw of groups) {
    for (const candidate of [sw.lightHex, sw.darkHex, sw.softLightHex, sw.softDarkHex]) {
      if (typeof candidate === 'string' && /^#[0-9a-f]{3,6}$/i.test(candidate.trim())) {
        set.add(normalizeHex(candidate.trim()));
      }
    }
  }
  return set;
}

export function validateFrameworkCode(
  projectId: string,
  workspace: WorkspaceFrameworkSlice | undefined,
  input: FrameworkValidateRequest,
): FrameworkValidateResult {
  const rawId = sanitizeText(input.frameworkId, 'FW-CDS-UI', 48).toUpperCase();
  const rows = collectWorkspaceFrameworks(workspace);
  const matched =
    rows.find(r => r.profile.id.toUpperCase() === rawId) ??
    (BUILTIN_FRAMEWORK_PROFILES[rawId]
      ? {
          framework: undefined,
          effectiveRevision: undefined,
          profile: BUILTIN_FRAMEWORK_PROFILES[rawId],
          title: BUILTIN_FRAMEWORK_PROFILES[rawId].displayTitle,
          adoptedVersion: BUILTIN_FRAMEWORK_PROFILES[rawId].agentManifest.version,
          latestVersion: BUILTIN_FRAMEWORK_PROFILES[rawId].agentManifest.version,
        }
      : undefined);

  if (!matched) {
    throw new Error(`未找到设计框架 ${rawId}`);
  }

  const effectiveTier = resolveActiveTier(workspace, matched.effectiveRevision, matched.profile, input.tier);
  const strictMode = input.strict === true || effectiveTier === 'strict';
  const structuralSeverity: 'error' | 'warning' =
    strictMode || effectiveTier === 'standard' ? 'error' : 'warning';

  const tsx = typeof input.tsx === 'string' ? input.tsx : '';
  const css = typeof input.css === 'string' ? input.css : '';
  const html = typeof input.html === 'string' ? input.html : '';
  const hasDomSource = Boolean(tsx.trim() || html.trim());

  if (!tsx.trim() && !css.trim() && !html.trim()) {
    throw new Error('请至少提供 tsx、css 或 html 中的一项源码进行框架合规校验');
  }

  const issues: FrameworkValidateIssue[] = [];
  const sources: Array<{ kind: 'tsx' | 'css' | 'html'; text: string }> = [];
  if (tsx.trim()) sources.push({ kind: 'tsx', text: tsx });
  if (css.trim()) sources.push({ kind: 'css', text: css });
  if (html.trim()) sources.push({ kind: 'html', text: html });

  // 1. G-EMOJI: 零 Emoji 与零带圈数字
  let emojiClean = true;
  for (const s of sources) {
    const hit = s.text.match(EMOJI_OR_CIRCLED_RE);
    if (hit) {
      emojiClean = false;
      issues.push({
        ruleId: 'G-EMOJI',
        severity: 'error',
        source: s.kind,
        message: '检测到禁止的 Emoji 或带圈数字字符',
        evidence: hit[0],
        fixHint: '请改用内联 SVG 图标、lucide-react 图标或纯阿拉伯数字徽标（01、02）。',
      });
    }
  }

  // 2. G-DOMAIN: 零真实部署域名硬编码
  let domainClean = true;
  for (const s of sources) {
    const hit = s.text.match(DEPLOY_DOMAIN_RE);
    if (hit) {
      domainClean = false;
      issues.push({
        ruleId: 'G-DOMAIN',
        severity: 'error',
        source: s.kind,
        message: '检测到硬编码的真实线上部署域名（违反 runtime-domain-config 守卫）',
        evidence: hit[0],
        fixHint: '请改用相对路由或 example.com 示例占位域名。',
      });
    }
  }

  // 3. G-LIGHT-DARK-LEAK & G-STRICT-PALETTE: 白天主题零暗色泄漏 + strict 档未登记色值阻断
  let lightThemeClean = true;
  const registeredPalette = effectiveTier === 'strict' ? collectRegisteredHexPalette(matched.profile) : null;
  for (const s of sources) {
    const outsideDark = stripDarkThemeBlocks(s.text);
    const darkBg = outsideDark.match(DARK_HEX_IN_LIGHT_RE);
    if (darkBg) {
      lightThemeClean = false;
      issues.push({
        ruleId: 'G-LIGHT-DARK-LEAK',
        severity: 'error',
        source: s.kind,
        message: '检测到白天/通用样式中硬编码深暗色背景（违反白天主题零暗色块铁律）',
        evidence: darkBg[0],
        fixHint: '请改为语义表面令牌 hsl(var(--surface-base)) / hsl(var(--surface-raised)) / hsl(var(--code-bg))。',
      });
    }
    const darkFallback = s.text.match(DARK_VAR_FALLBACK_RE);
    if (darkFallback) {
      lightThemeClean = false;
      issues.push({
        ruleId: 'G-LIGHT-DARK-LEAK',
        severity: 'error',
        source: s.kind,
        message: '检测到 CSS 变量使用深暗色兜底值',
        evidence: darkFallback[0],
        fixHint: '双主题同时定义所有根令牌，移除 var(--token, #darkHex) 中的暗色 fallback。',
      });
    }
    if (registeredPalette) {
      // 剥离注释与 <svg>...</svg> 矢量插画内部品牌色，仅审计界面 CSS 与 JSX 样式字面量
      const nonSvg = stripCommentsAndMediaConditions(s.text).replace(/<svg[\s\S]*?<\/svg>/gi, '');
      const unregistered: string[] = [];
      for (const m of nonSvg.matchAll(/#(?:[0-9a-fA-F]{6}|[0-9a-fA-F]{3})\b/g)) {
        const norm = normalizeHex(m[0]);
        if (!registeredPalette.has(norm) && !unregistered.includes(m[0])) {
          unregistered.push(m[0]);
        }
      }
      if (unregistered.length > 0) {
        lightThemeClean = false;
        issues.push({
          ruleId: 'G-LIGHT-DARK-LEAK',
          severity: 'error',
          source: s.kind,
          message: `严格约束档位 (strict) 禁止使用框架色板未登记的私有色值（共 ${unregistered.length} 处）`,
          evidence: unregistered.slice(0, 6).join(', '),
          fixHint: '请改用框架登记的 CSS 根令牌变量（如 hsl(var(--primary))、hsl(var(--surface-raised))）或已登记色板值。',
        });
      }
    }
  }

  // 4. G-REM-SCALE: FW-CDS-UI 85% 根字号尺度守卫（零 >3px 字面量 + 零数字型 style 长度）
  let remScaleClean = true;
  if (matched.profile.id === 'FW-CDS-UI') {
    for (const s of sources) {
      const stripped = stripCommentsAndMediaConditions(s.text);
      const pxHits: string[] = [];
      for (const m of stripped.matchAll(PX_LITERAL_RE)) {
        if (Number(m[1]) > 3) pxHits.push(m[0]);
      }
      if (pxHits.length > 0) {
        remScaleClean = false;
        issues.push({
          ruleId: 'G-REM-SCALE',
          severity: 'error',
          source: s.kind,
          message: `FW-CDS-UI 采用 85% 根字号缩放，禁止出现 >3px 的 px 字面量（共 ${pxHits.length} 处）`,
          evidence: pxHits.slice(0, 6).join(', '),
          fixHint: '请将 >=4px 的长度换算为 rem（rem = px / 16），仅 1px..3px 细线保留 px；媒体查询条件 @media (max-width: 767px) 可保留 px。',
        });
      }
      if (s.kind === 'tsx') {
        const numHits: string[] = [];
        for (const block of stripped.matchAll(/style=\{\{([\s\S]*?)\}\}/g)) {
          for (const m of block[1].matchAll(NUMERIC_STYLE_RE)) {
            if (Number(m[2]) > 3) numHits.push(`${m[1]}: ${m[2]}`);
          }
        }
        if (numHits.length > 0) {
          remScaleClean = false;
          issues.push({
            ruleId: 'G-REM-SCALE',
            severity: 'error',
            source: 'tsx',
            message: 'React style={{ }} 中存在 >3 的数字型长度（React 会按 px 序列化导致不随 85% 尺度缩放）',
            evidence: numHits.slice(0, 5).join(', '),
            fixHint: "请改用 Tailwind/语义 CSS 类，或写成 '18rem' 字符串。",
          });
        }
      }
    }
  }

  // 5. G-PRIMARY-CONTRAST: FW-CDS-UI 主按钮深墨字对比度守卫（含 TSX Tailwind text-white 拦截）
  let primaryContrastClean = true;
  if (matched.profile.id === 'FW-CDS-UI') {
    for (const s of sources) {
      const badPrimaryFg = s.text.match(/--primary-foreground\s*:\s*(?:0\s+0%\s+100%|#fff(?:fff)?\b|white\b)/i);
      const badBtnWhite = s.text.match(/\.cds-btn--primary\s*\{[^}]*\bcolor\s*:\s*(?:#fff(?:fff)?|white|rgb\(255)/i);
      const badTailwindPrimaryWhite = s.text.match(
        /<(?:Button|button)\b[^>]*class(?:Name)?=["'][^"']*(?:cds-btn--primary|bg-primary|bg-\[hsl\(var\(--primary\)\)\])[^"']*\btext-(?:white|\[#fff(?:fff)?\])[^"']*["']/i,
      ) ?? s.text.match(
        /<Button\b(?![^>]*\bvariant=["'](?:outline|ghost|secondary|link|destructive)["'])[^>]*className=["'][^"']*\btext-(?:white|\[#fff(?:fff)?\])[^"']*["']/i,
      );
      const hit = badPrimaryFg ?? badBtnWhite ?? badTailwindPrimaryWhite;
      if (hit) {
        primaryContrastClean = false;
        issues.push({
          ruleId: 'G-PRIMARY-CONTRAST',
          severity: structuralSeverity,
          source: s.kind,
          message: 'FW-CDS-UI 炽橙主按钮 (#F26D0D) 上禁止使用纯白文字（对比度仅约 3.0:1）',
          evidence: hit[0].slice(0, 120),
          fixHint: '请保持 --primary-foreground: 222 24% 8%（深近黑墨字，对比度 >= 7.8:1），移除 text-white。',
        });
      }
    }
  }

  // 6. G-SHELL-CONTRACT & G-HIDDEN-DISPLAY-CONFLICT: 权威公共外壳地标、隐藏浮层优先级与深色脚本自洽校验
  let shellClean = true;
  if (html.trim()) {
    if (FAKE_BROWSER_CHROME_RE.test(html)) {
      shellClean = false;
      issues.push({
        ruleId: 'G-SHELL-CONTRACT',
        severity: structuralSeverity,
        source: 'html',
        message: '检测到伪造浏览器三圆点地址栏装饰框（违反真实外壳契约）',
        fixHint: '移除假浏览器外框，直接挂载框架正式顶栏与侧轨。',
      });
    }
    const hasLightTheme = /data-theme=['"]light['"]/i.test(html);
    const hasDarkTheme = /data-theme=['"]dark['"]/i.test(html);
    if (!hasLightTheme || !hasDarkTheme) {
      shellClean = false;
      issues.push({
        ruleId: 'G-SHELL-CONTRACT',
        severity: structuralSeverity,
        source: 'html',
        message: 'HTML 原型未同时声明或支持 light / dark 双主题令牌切换',
        fixHint: '请在根样式与主题切换脚本中同时覆盖 [data-theme="light"] 与 [data-theme="dark"]。',
      });
    }
    // 检测 <html data-theme="dark"> 被内联启动脚本无视并重置为 light（即使点击回调里另含 getAttribute 也必须拦截）
    if (/<html[^>]*\bdata-theme=['"]dark['"]/i.test(html)) {
      const scripts = [...html.matchAll(/<script\b[^>]*>([\s\S]*?)<\/script>/gi)].map(m => m[1]).join('\n');
      const hasHardcodedLightFallbackTernary =
        /\.get\(\s*['"]theme['"]\s*\)\s*===\s*['"]dark['"]\s*\?\s*['"]dark['"]\s*:\s*['"]light['"]/.test(scripts);
      const topLevelWithoutListeners = scripts.replace(/addEventListener\s*\([\s\S]*?\}\s*\)/g, '');
      const hasDirectTopLevelLightOverride =
        /setAttribute\(\s*['"]data-theme['"]\s*,\s*['"]light['"]\s*\)/.test(topLevelWithoutListeners) ||
        /dataset\.theme\s*=\s*['"]light['"]/.test(topLevelWithoutListeners);
      if (hasHardcodedLightFallbackTernary || hasDirectTopLevelLightOverride) {
        shellClean = false;
        issues.push({
          ruleId: 'G-SHELL-CONTRACT',
          severity: 'error',
          source: 'html',
          message: 'HTML 根节点声明了 data-theme="dark"，但启动脚本在无 ?theme= 参数时强行将其覆盖回 light',
          fixHint: '缺省主题应回退读取 document.documentElement.getAttribute("data-theme")，禁止在顶层直接重置为 light。',
        });
      }
    }
    // 检测 hidden 属性被作者 display: flex/grid 覆盖穿透
    if (
      /\bhidden(?:\s|>|=)/i.test(html) &&
      /display\s*:\s*(?:flex|grid)\b/i.test(html) &&
      !/\[hidden\]\s*\{\s*display\s*:\s*none\s*!important/i.test(html)
    ) {
      shellClean = false;
      issues.push({
        ruleId: 'G-SHELL-CONTRACT',
        severity: 'error',
        source: 'html',
        message: 'HTML 使用了原生 hidden 属性隐藏容器，但缺少 [hidden] { display: none !important }，会导致 display: flex/grid 浮层全部穿透叠压在首屏',
        fixHint: '请在全局样式顶部加入 [hidden] { display: none !important; }。',
      });
    }
    if (matched.profile.id === 'FW-CDS-UI') {
      for (const reqClass of ['cds-app-shell', 'cds-topbar', 'cds-rail', 'cds-main']) {
        if (!html.includes(reqClass)) {
          shellClean = false;
          issues.push({
            ruleId: 'G-SHELL-CONTRACT',
            severity: structuralSeverity,
            source: 'html',
            message: `FW-CDS-UI 原型缺少必需的公共外壳结构地标 .${reqClass}`,
            fixHint: '请保留模板中的 .cds-app-shell > (.cds-topbar + .cds-rail + .cds-main) 四大外壳结构。',
          });
        }
      }
      const topbarBlock =
        html.match(/<header[^>]*class=['"][^'"]*cds-topbar[^'"]*['"][^>]*>([\s\S]*?)<\/header>/i)?.[1] ?? '';
      const brandIdx = topbarBlock.search(/class=['"][^'"]*cds-topbar-brand\b/i);
      const brandSlice =
        brandIdx >= 0
          ? topbarBlock.slice(
              brandIdx,
              (() => {
                const crumbOffset = topbarBlock.slice(brandIdx).search(/class=['"][^'"]*cds-crumb\b/i);
                return crumbOffset > 0 ? brandIdx + crumbOffset : topbarBlock.length;
              })(),
            )
          : '';
      const hasOfficialTopbarBrand =
        brandIdx >= 0 &&
        !/<ellipse\b/i.test(brandSlice) &&
        /(?:cds-black-hole|cds-official-hole|data:image\/png;base64,)/i.test(brandSlice);
      if (topbarBlock && !hasOfficialTopbarBrand) {
        shellClean = false;
        issues.push({
          ruleId: 'G-SHELL-CONTRACT',
          severity: structuralSeverity,
          source: 'html',
          message: 'FW-CDS-UI 顶栏企业品牌标识缺失或未使用官方 CdsGem (cdsHoleImage) 图形（严禁手绘椭圆或伪造企业图标）',
          fixHint: '请保留模板内置的 .cds-topbar-brand > #cds-official-hole (cdsHoleImage) 官方企业品牌标识。',
        });
      }
    }
    if (matched.profile.id === 'FW-LLMGW' && html.includes('lg-console-shell')) {
      for (const reqClass of ['lg-console-header', 'lg-console-sidebar']) {
        const classRe = new RegExp(`class=['"][^'"]*\\b${reqClass}\\b`, 'i');
        if (!classRe.test(html)) {
          shellClean = false;
          issues.push({
            ruleId: 'G-SHELL-CONTRACT',
            severity: structuralSeverity,
            source: 'html',
            message: `FW-LLMGW 正式外壳缺少必需地标 .${reqClass}（须保留 56px 通栏顶栏与 224px 静默侧栏）`,
            fixHint: '请使用 FW-LLMGW 模板中的 .lg-console-shell > (.lg-console-header + .lg-console-sidebar + .a3-page) 结构。',
          });
        }
      }
    }
  }
  if (tsx.trim() && matched.profile.id === 'FW-CDS-UI') {
    if (!/\bAppShell\b/.test(tsx) || !/\bWorkspace\b/.test(tsx)) {
      shellClean = false;
      issues.push({
        ruleId: 'G-SHELL-CONTRACT',
        severity: structuralSeverity,
        source: 'tsx',
        message: 'FW-CDS-UI React 页面未挂载正式 <AppShell> 与 <Workspace> 外壳组件',
        fixHint: "请从 '@/components/layout/AppShell' 导入并使用 AppShell、TopBar、Crumb 与 Workspace。",
      });
    }
    if (/import\s+\w+\s+from\s+['"][^'"]+\.svg['"]/.test(tsx)) {
      shellClean = false;
      issues.push({
        ruleId: 'G-SHELL-CONTRACT',
        severity: 'warning',
        source: 'tsx',
        message: '检测到静态 .svg 文件默认导入（在部分 Node esbuild 单测沙箱中缺少 .svg loader）',
        fixHint: '优先使用 lucide-react 图标或内联 JSX <svg>。',
      });
    }
  }

  // 7. G-SINGLE-PRIMARY-CTA: 页头操作区禁止并排放置多个主按钮（覆盖 HTML 与 React TSX）
  let ctaClean = true;
  if (html.trim()) {
    const headerBlocks = html.match(/class=["'][^"']*(?:cds-project-inventory-actions|a3-actions)[^"']*["'][^>]*>([\s\S]*?)<\/div>/gi) ?? [];
    for (const block of headerBlocks) {
      const primaryMatches = block.match(/(?:cds-btn--primary|a3-btn\s+is-primary)/g) ?? [];
      if (primaryMatches.length > 1) {
        ctaClean = false;
        issues.push({
          ruleId: 'G-SINGLE-PRIMARY-CTA',
          severity: structuralSeverity,
          source: 'html',
          message: `模块页头操作区同时出现了 ${primaryMatches.length} 个实心主按钮（违反每屏唯一主动作原则）`,
          fixHint: '页头仅保留 1 个最高频推进动作为主按钮，其余降为次级按钮。',
        });
      }
    }
  }
  if (tsx.trim()) {
    const tsxHeaderBlocks =
      tsx.match(/className=["'][^"']*cds-project-inventory-actions[^"']*["'][^>]*>([\s\S]*?)<\/div>/g) ?? [];
    for (const block of tsxHeaderBlocks) {
      const buttonTags = block.match(/<Button\b[^>]*>/g) ?? [];
      const primaryButtons = buttonTags.filter(
        tag => !/\bvariant\s*=\s*["'](?:outline|ghost|secondary|link)["']/.test(tag),
      );
      if (primaryButtons.length > 1) {
        ctaClean = false;
        issues.push({
          ruleId: 'G-SINGLE-PRIMARY-CTA',
          severity: structuralSeverity,
          source: 'tsx',
          message: `React 页头操作区同时出现了 ${primaryButtons.length} 个默认实心主 <Button>（缺省 variant 即为主按钮）`,
          evidence: primaryButtons.join(' '),
          fixHint: '页头仅保留 1 个主 <Button>，其余辅助动作必须显式声明 variant="outline" 或 variant="ghost"。',
        });
      }
    }
    const a3TsxBlocks: string[] = [
      ...(tsx.match(/className=["'][^"']*a3-actions[^"']*["'][^>]*>([\s\S]*?)<\/div>/g) ?? []),
    ];
    for (const m of tsx.matchAll(/\bactions=\s*\{/g)) {
      const start = (m.index ?? 0) + m[0].length;
      let depth = 1;
      let i = start;
      while (i < tsx.length && depth > 0) {
        if (tsx[i] === '{') depth++;
        else if (tsx[i] === '}') depth--;
        i++;
      }
      if (depth === 0) {
        a3TsxBlocks.push(tsx.slice(start, i - 1));
      }
    }
    for (const block of a3TsxBlocks) {
      const primaryA3 = block.match(/\ba3-btn\b[^"']*\bis-primary\b|\bis-primary\b[^"']*\ba3-btn\b/g) ?? [];
      if (primaryA3.length > 1) {
        ctaClean = false;
        issues.push({
          ruleId: 'G-SINGLE-PRIMARY-CTA',
          severity: structuralSeverity,
          source: 'tsx',
          message: `React A3 页头操作区同时出现了 ${primaryA3.length} 个实心主按钮（违反每屏唯一主动作原则）`,
          evidence: primaryA3.join(' '),
          fixHint: 'A3 页头仅保留 1 个 className="a3-btn is-primary" 主按钮，其余降为 className="a3-btn"。',
        });
      }
    }
  }

  // 8. G-HUMAN-ERROR-COPY: 禁止裸露底层异常类名或 HTTP 5xx 状态码作用户文案
  let copyClean = true;
  if (hasDomSource) {
    for (const s of sources) {
      if (s.kind === 'css') continue;
      const hit = s.text.match(RAW_TECH_ERROR_COPY_RE);
      if (hit) {
        copyClean = false;
        issues.push({
          ruleId: 'G-HUMAN-ERROR-COPY',
          severity: structuralSeverity,
          source: s.kind,
          message: '检测到向用户直接裸露底层技术异常或裸 HTTP 5xx 错误码',
          evidence: hit[0],
          fixHint: '请改写为说明「发生了什么 + 当前配置是否安全 + 下一步恢复动作」的人话提示。',
        });
      }
    }
  }

  // 9. G-RESPONSIVE-375: HTML 原型须声明响应式 viewport 与窄屏断点规则
  let responsiveClean = true;
  if (html.trim()) {
    if (!/name=["']viewport["']/i.test(html) || !/@media\s*\(\s*max-width\s*:/i.test(html)) {
      responsiveClean = false;
      issues.push({
        ruleId: 'G-RESPONSIVE-375',
        severity: structuralSeverity,
        source: 'html',
        message: 'HTML 原型缺少 viewport 元标签或窄屏 @media (max-width: ...) 响应式折叠规则',
        fixHint: '请保留模板中的 viewport meta 与 @media (max-width: 767px) 移动端抽屉与单列折叠规则。',
      });
    }
  }

  // 10. G-BORDERLESS-DIVIDERS: 无横线柔和表面守卫（检测密集 <hr> 或 divide-x/y 分割线堆叠）
  let borderlessClean = true;
  if (hasDomSource && (matched.profile.id === 'FW-CDS-UI' || matched.profile.id === 'FW-MAP-ADMIN')) {
    const combinedDom = `${html}\n${tsx}`;
    const hrCount = (combinedDom.match(/<hr\b[^>]*>/gi) ?? []).length;
    const divideClassCount = (combinedDom.match(/\bdivide-[xy]\b/g) ?? []).length;
    if (hrCount >= 4 || divideClassCount >= 6) {
      borderlessClean = false;
      issues.push({
        ruleId: 'G-BORDERLESS-DIVIDERS',
        severity: 'warning',
        source: html.trim() ? 'html' : 'tsx',
        message: `检测到密集显式分割线（<hr> ${hrCount} 条，divide-x/y ${divideClassCount} 处），易在正式迁移时出现横线套娃`,
        fixHint: '请改用色阶表面差（--surface-base / --surface-raised / --surface-sunken）和留白表达层级，收敛显式横线。',
      });
    }
  }

  const checks: FrameworkValidateResult['checks'] = [
    { ruleId: 'G-EMOJI', name: '零 Emoji 与零带圈数字', status: emojiClean ? 'passed' : 'failed' },
    { ruleId: 'G-DOMAIN', name: '零真实线上部署域名硬编码', status: domainClean ? 'passed' : 'failed' },
    {
      ruleId: 'G-LIGHT-DARK-LEAK',
      name: effectiveTier === 'strict' ? '白天主题零暗色泄漏与严格登记色板白名单' : '白天主题零暗色底块与零暗色变量兜底',
      status: lightThemeClean ? 'passed' : 'failed',
    },
    {
      ruleId: 'G-REM-SCALE',
      name: '85% 根字号 rem 尺度守卫（零 >3px 字面量）',
      status: matched.profile.id === 'FW-CDS-UI' ? (remScaleClean ? 'passed' : 'failed') : 'skipped',
    },
    {
      ruleId: 'G-PRIMARY-CONTRAST',
      name: '主按钮对比度守卫（炽橙底配深近黑墨字）',
      status:
        matched.profile.id !== 'FW-CDS-UI'
          ? 'skipped'
          : primaryContrastClean
            ? 'passed'
            : structuralSeverity === 'error'
              ? 'failed'
              : 'warning',
    },
    {
      ruleId: 'G-SHELL-CONTRACT',
      name: '权威公共外壳地标、hidden 防穿透与双主题自洽',
      status: !hasDomSource ? 'skipped' : shellClean ? 'passed' : structuralSeverity === 'error' ? 'failed' : 'warning',
    },
    {
      ruleId: 'G-SINGLE-PRIMARY-CTA',
      name: '页头唯一实心主按钮焦点纪律',
      status: !hasDomSource ? 'skipped' : ctaClean ? 'passed' : structuralSeverity === 'error' ? 'failed' : 'warning',
    },
    {
      ruleId: 'G-HUMAN-ERROR-COPY',
      name: '异常提示人话化与恢复指引',
      status: !hasDomSource ? 'skipped' : copyClean ? 'passed' : structuralSeverity === 'error' ? 'failed' : 'warning',
    },
    {
      ruleId: 'G-RESPONSIVE-375',
      name: '375px 移动视口响应式断点与抽屉兜底',
      status: !html.trim() ? 'skipped' : responsiveClean ? 'passed' : structuralSeverity === 'error' ? 'failed' : 'warning',
    },
    {
      ruleId: 'G-BORDERLESS-DIVIDERS',
      name: '无横线柔和表面守卫（避免密集 hr 与 divide 分割线堆叠）',
      status:
        !hasDomSource || (matched.profile.id !== 'FW-CDS-UI' && matched.profile.id !== 'FW-MAP-ADMIN')
          ? 'skipped'
          : borderlessClean
            ? 'passed'
            : 'warning',
    },
  ];

  const errorCount = issues.filter(i => i.severity === 'error').length;
  const warningCount = issues.filter(i => i.severity === 'warning').length;
  const passed = strictMode ? errorCount === 0 && warningCount === 0 : errorCount === 0;
  const activeChecks = checks.filter(c => c.status !== 'skipped').length;
  const passedChecks = checks.filter(c => c.status === 'passed').length;

  return {
    passed,
    projectId,
    frameworkId: matched.profile.id,
    adoptedVersion: matched.adoptedVersion,
    effectiveTier,
    strictMode,
    errorCount,
    warningCount,
    summary: passed
      ? `${matched.profile.id} 框架合规校验通过（${passedChecks}/${activeChecks} 项适用门禁满足，0 错误${warningCount ? `，${warningCount} 条规劝提示` : ''}）`
      : `${matched.profile.id} 框架合规校验未通过（${errorCount} 项错误，${warningCount} 项警告），请按 fixHint 修复后重验`,
    checks,
    issues,
  };
}
