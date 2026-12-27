/* CDS 草稿到正式设计稿及实现全链路保真对账核心引擎
 *
 * 设计目标：
 * 1. 纯 ESM、零浏览器/Node 专属依赖，服务端门禁、前端工作台、MCP 与本地 CLI 共用同一判据；
 * 2. 拍板转出瞬间冻结不可篡改的源锚点（DesignSourceAnchor），含结构、文案、配色与无横线边框指纹；
 * 3. 发布正式稿（G-15）或提交代码实现前自动运行四维确定性保真对账（可选叠加像素相似度），
 *    未声明的高危偏离直接拦在门外，允许合理调整但强制白纸黑字声明「改了什么 / 为什么改」。
 */

export const DESIGN_ANCHOR_POLICY = 'anchor-v1' as const;
export const DESIGN_FIDELITY_POLICY = 'fidelity-v1' as const;
export const DESIGN_FIDELITY_DEFAULT_MIN_SCORE = 80;

export type DesignFidelityDimension = 'layout' | 'copy' | 'palette' | 'borders' | 'visual';

export interface DesignAnchorPalette {
  bg: string;
  surface: string;
  ink: string;
  accent: string;
  dark: boolean;
}

export interface DesignAnchorDomFingerprint {
  viewport: { width: number; height: number };
  theme: 'light' | 'dark';
  headingTexts: string[];
  ctaTexts: string[];
  navItems?: string[];
  hasBackdropScrim?: boolean;
  sectionCount: number;
  columnEstimate: number;
  borderLineCount: number;
  palette: DesignAnchorPalette;
  htmlSha256: string;
}

export interface DesignSourceAnchor {
  policy: typeof DESIGN_ANCHOR_POLICY;
  boardId: string;
  sheetId: string;
  frameId: string;
  frameCode: string;
  frameTitle: string;
  boardRevision: number;
  handoffRevision: number;
  capturedAt: string;
  htmlSha256: string;
  fingerprint: DesignAnchorDomFingerprint;
}

export interface DesignFidelityDeviation {
  screenId?: string;
  driftId?: string;
  dimension: DesignFidelityDimension;
  what: string;
  why: string;
}

export interface DesignFidelityDrift {
  id: string;
  dimension: DesignFidelityDimension;
  severity: 'error' | 'warning';
  summary: string;
  expected: string;
  actual: string;
}

export interface DesignFidelityScreenReport {
  screenId: string;
  screenName?: string;
  frameCode: string;
  frameTitle?: string;
  status: 'passed' | 'failed';
  overallScore: number;
  scores: {
    structure: number;
    copy: number;
    palette: number;
    borders: number;
    visual?: number;
  };
  unexplainedDrifts: DesignFidelityDrift[];
}

export interface DesignFidelityReport {
  policy: typeof DESIGN_FIDELITY_POLICY;
  prototype?: string;
  renderMode?: 'playwright' | 'static';
  status: 'passed' | 'failed';
  checkedAt: string;
  minScore: number;
  overallScore: number;
  scores: {
    structure: number;
    copy: number;
    palette: number;
    borders: number;
    visual?: number;
  };
  anchor: {
    boardId: string;
    sheetId?: string;
    frameCode: string;
    frameTitle?: string;
    handoffRevision?: number;
    htmlSha256: string;
  };
  screenReports?: DesignFidelityScreenReport[];
  unexplainedDrifts: DesignFidelityDrift[];
  declaredDeviations: DesignFidelityDeviation[];
  summary: string;
}

/* ── 纯 JS 同步 SHA-256（浏览器与 Node 输出逐字节一致，按 LF 规范化） ── */

const SHA256_K = new Uint32Array([
  0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5,
  0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174,
  0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
  0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967,
  0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85,
  0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
  0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
  0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2,
]);

export function computeDesignHtmlSha256(html: string): string {
  const normalized = String(html ?? '').replace(/\r\n/g, '\n').trim();
  const bytes = new TextEncoder().encode(normalized);
  const bitLenHi = Math.floor((bytes.length * 8) / 0x100000000);
  const bitLenLo = (bytes.length * 8) >>> 0;
  const paddedLen = Math.ceil((bytes.length + 9) / 64) * 64;
  const padded = new Uint8Array(paddedLen);
  padded.set(bytes);
  padded[bytes.length] = 0x80;
  const view = new DataView(padded.buffer);
  view.setUint32(paddedLen - 8, bitLenHi, false);
  view.setUint32(paddedLen - 4, bitLenLo, false);

  let h0 = 0x6a09e667;
  let h1 = 0xbb67ae85;
  let h2 = 0x3c6ef372;
  let h3 = 0xa54ff53a;
  let h4 = 0x510e527f;
  let h5 = 0x9b05688c;
  let h6 = 0x1f83d9ab;
  let h7 = 0x5be0cd19;

  const w = new Uint32Array(64);
  const rotr = (x: number, n: number) => (x >>> n) | (x << (32 - n));

  for (let offset = 0; offset < paddedLen; offset += 64) {
    for (let i = 0; i < 16; i += 1) {
      w[i] = view.getUint32(offset + i * 4, false);
    }
    for (let i = 16; i < 64; i += 1) {
      const s0 = rotr(w[i - 15], 7) ^ rotr(w[i - 15], 18) ^ (w[i - 15] >>> 3);
      const s1 = rotr(w[i - 2], 17) ^ rotr(w[i - 2], 19) ^ (w[i - 2] >>> 10);
      w[i] = (w[i - 16] + s0 + w[i - 7] + s1) >>> 0;
    }
    let a = h0;
    let b = h1;
    let c = h2;
    let d = h3;
    let e = h4;
    let f = h5;
    let g = h6;
    let h = h7;

    for (let i = 0; i < 64; i += 1) {
      const S1 = rotr(e, 6) ^ rotr(e, 11) ^ rotr(e, 25);
      const ch = (e & f) ^ (~e & g);
      const temp1 = (h + S1 + ch + SHA256_K[i] + w[i]) >>> 0;
      const S0 = rotr(a, 2) ^ rotr(a, 13) ^ rotr(a, 22);
      const maj = (a & b) ^ (a & c) ^ (b & c);
      const temp2 = (S0 + maj) >>> 0;
      h = g;
      g = f;
      f = e;
      e = (d + temp1) >>> 0;
      d = c;
      c = b;
      b = a;
      a = (temp1 + temp2) >>> 0;
    }
    h0 = (h0 + a) >>> 0;
    h1 = (h1 + b) >>> 0;
    h2 = (h2 + c) >>> 0;
    h3 = (h3 + d) >>> 0;
    h4 = (h4 + e) >>> 0;
    h5 = (h5 + f) >>> 0;
    h6 = (h6 + g) >>> 0;
    h7 = (h7 + h) >>> 0;
  }

  return [h0, h1, h2, h3, h4, h5, h6, h7]
    .map(n => n.toString(16).padStart(8, '0'))
    .join('');
}

/* ── 色彩解析与感知距离工具 ── */

function hslToHex(h: number, s: number, l: number): string {
  const sn = Math.max(0, Math.min(100, s)) / 100;
  const ln = Math.max(0, Math.min(100, l)) / 100;
  const c = (1 - Math.abs(2 * ln - 1)) * sn;
  const hp = (((h % 360) + 360) % 360) / 60;
  const x = c * (1 - Math.abs((hp % 2) - 1));
  let r1 = 0;
  let g1 = 0;
  let b1 = 0;
  if (hp < 1) [r1, g1, b1] = [c, x, 0];
  else if (hp < 2) [r1, g1, b1] = [x, c, 0];
  else if (hp < 3) [r1, g1, b1] = [0, c, x];
  else if (hp < 4) [r1, g1, b1] = [0, x, c];
  else if (hp < 5) [r1, g1, b1] = [x, 0, c];
  else [r1, g1, b1] = [c, 0, x];
  const m = ln - c / 2;
  const hex = (n: number) => Math.max(0, Math.min(255, Math.round(n * 255))).toString(16).padStart(2, '0');
  return `#${hex(r1 + m)}${hex(g1 + m)}${hex(b1 + m)}`;
}

function normalizeHexColor(raw?: string): string | undefined {
  if (!raw) return undefined;
  const trimmed = raw.trim().toLowerCase();
  const hex6 = /#([0-9a-f]{6})\b/.exec(trimmed);
  if (hex6) return `#${hex6[1]}`;
  const hex3 = /#([0-9a-f]{3})\b/.exec(trimmed);
  if (hex3) {
    const [r, g, b] = hex3[1].split('');
    return `#${r}${r}${g}${g}${b}${b}`;
  }
  const rgb = /rgba?\(\s*(\d{1,3})\s*[,\s]\s*(\d{1,3})\s*[,\s]\s*(\d{1,3})/.exec(trimmed);
  if (rgb) {
    const clamp = (n: number) => Math.max(0, Math.min(255, n)).toString(16).padStart(2, '0');
    return `#${clamp(Number(rgb[1]))}${clamp(Number(rgb[2]))}${clamp(Number(rgb[3]))}`;
  }
  const hsl = /hsla?\(\s*(-?\d+(?:\.\d+)?)\s*[,\s]\s*(\d+(?:\.\d+)?)%\s*[,\s]\s*(\d+(?:\.\d+)?)%/.exec(trimmed);
  if (hsl) return hslToHex(Number(hsl[1]), Number(hsl[2]), Number(hsl[3]));
  const bareHsl = /^(-?\d+(?:\.\d+)?)\s+(\d+(?:\.\d+)?)%\s+(\d+(?:\.\d+)?)%$/.exec(trimmed);
  if (bareHsl) return hslToHex(Number(bareHsl[1]), Number(bareHsl[2]), Number(bareHsl[3]));
  return undefined;
}

function hexToRgb(hex: string): [number, number, number] {
  const norm = normalizeHexColor(hex) ?? '#f7f5f0';
  return [
    parseInt(norm.slice(1, 3), 16),
    parseInt(norm.slice(3, 5), 16),
    parseInt(norm.slice(5, 7), 16),
  ];
}

function hexLuminance(hex: string): number {
  const [r, g, b] = hexToRgb(hex);
  return (0.299 * r + 0.587 * g + 0.114 * b) / 255;
}

function hexColorDistance(a: string, b: string): number {
  const [r1, g1, b1] = hexToRgb(a);
  const [r2, g2, b2] = hexToRgb(b);
  return Math.sqrt((r1 - r2) ** 2 + (g1 - g2) ** 2 + (b1 - b2) ** 2);
}

/* ── HTML 静态 DOM 与样式结构指纹提取 ── */

function stripHtmlTags(raw: string): string {
  return raw
    .replace(/<script[\s\S]*?<\/script>/gi, ' ')
    .replace(/<style[\s\S]*?<\/style>/gi, ' ')
    .replace(/<[^>]+>/g, ' ')
    .replace(/&nbsp;/gi, ' ')
    .replace(/&amp;/gi, '&')
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/&quot;/gi, '"')
    .replace(/&#39;/gi, "'")
    .replace(/\s+/g, ' ')
    .trim();
}

function normalizeComparableLabel(text: string): string {
  return text
    .toLowerCase()
    .replace(/[\s·•\-_:：()（）[\]【】,.，。!！?？/\\]+/g, '')
    .trim();
}

function extractCssVar(cssText: string, names: readonly string[]): string | undefined {
  for (const name of names) {
    const escaped = name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const match = new RegExp(`${escaped}\\s*:\\s*([^;}{\\n]+)`, 'i').exec(cssText);
    const hex = normalizeHexColor(match?.[1]);
    if (hex) return hex;
  }
  return undefined;
}

function extractBodyBg(html: string, cssText: string): string | undefined {
  const bodyRule = /(?:html|body|\.cds-shell|\.app-shell|\.page)\s*\{[^}]*background(?:-color)?\s*:\s*([^;}\n]+)/i.exec(cssText);
  const fromRule = normalizeHexColor(bodyRule?.[1]);
  if (fromRule) return fromRule;
  const inlineBody = /<body[^>]*style=["'][^"']*background(?:-color)?\s*:\s*([^;"']+)/i.exec(html);
  return normalizeHexColor(inlineBody?.[1]);
}

function splitDarkScopedCss(styleBlocks: string): { lightCss: string; darkCss: string } {
  const darkParts: string[] = [];
  const isDarkSel = (sel: string) =>
    /\[data-theme=["']dark["']\]/i.test(sel) || /(?:^|[\s>+~:(])\.dark(?=$|[\s>+~:.\[,])/i.test(sel);
  const lightCss = styleBlocks.replace(/([^{}]+)\{([^{}]*)\}/g, (full, rawSel: string) => {
    const selectors = rawSel
      .split(',')
      .map(s => s.trim())
      .filter(Boolean);
    if (selectors.length > 0 && selectors.every(isDarkSel)) {
      darkParts.push(full);
      return ' ';
    }
    return full;
  });
  return { lightCss, darkCss: darkParts.join('\n') };
}

function extractPaletteFromHtml(html: string): DesignAnchorPalette {
  const styleBlocks = [...html.matchAll(/<style[^>]*>([\s\S]*?)<\/style>/gi)].map(m => m[1]).join('\n');
  const rootOpenTags = `${html.match(/<html\b[^>]*>/i)?.[0] ?? ''} ${html.match(/<body\b[^>]*>/i)?.[0] ?? ''}`;
  const explicitDarkAttr = /\bdata-theme=["']dark["']|\bclass=["'][^"']*\bdark\b/i.test(rootOpenTags);
  const explicitLightAttr = /\bdata-theme=["']light["']/i.test(rootOpenTags);

  // 仅当样式规则组中全部选择器都针对 dark 时才从浅色作用域剔除，保留 `:root, [data-theme="dark"]` 等生效声明
  const { lightCss: lightScopedStyle, darkCss: darkOnlyCss } = splitDarkScopedCss(styleBlocks);
  const htmlWithoutStyle = html.replace(/<style\b[^>]*>[\s\S]*?<\/style>/gi, ' ');
  const cssScope = explicitDarkAttr
    ? `${darkOnlyCss}\n${styleBlocks}\n${htmlWithoutStyle}`
    : `${lightScopedStyle}\n${htmlWithoutStyle}`;

  const bg =
    extractCssVar(cssScope, ['--surface-base', '--background', '--bg-page', '--bg-base', '--dw-bg', '--bg', '--cds-bg', '--db-bg', '--surface-bg', '--canvas-bg']) ??
    extractBodyBg(html, explicitDarkAttr ? styleBlocks : lightScopedStyle) ??
    (explicitDarkAttr ? '#111318' : '#f7f5f0');

  const dark = explicitDarkAttr ? true : explicitLightAttr ? false : hexLuminance(bg) < 0.42;

  const surface =
    extractCssVar(cssScope, ['--surface-raised', '--card', '--bg-surface', '--bg-card', '--dw-pane', '--surface', '--cds-surface', '--db-surface', '--panel-bg']) ??
    (dark ? '#181b22' : '#ffffff');

  const ink =
    extractCssVar(cssScope, ['--foreground', '--text-primary', '--dw-ink', '--ink', '--text', '--cds-ink', '--db-ink', '--fg']) ??
    (dark ? '#f3f1ec' : '#1c1917');

  const accent =
    extractCssVar(cssScope, ['--primary', '--accent-fill', '--accent-primary', '--dw-accent', '--accent', '--brand', '--cds-accent', '--db-accent', '--color-primary']) ??
    (() => {
      const hexMatches = [...cssScope.matchAll(/#[0-9a-f]{6}\b/gi)].map(m => m[0].toLowerCase());
      for (const h of hexMatches) {
        const [r, g, b] = hexToRgb(h);
        const sat = Math.max(r, g, b) - Math.min(r, g, b);
        if (sat >= 55 && h !== bg && h !== surface && h !== ink) return h;
      }
      return '#ea580c';
    })();

  return { bg, surface, ink, accent, dark };
}

function extractUniqueTexts(matches: Iterable<RegExpMatchArray>, maxCount: number, maxLen = 64): string[] {
  const out: string[] = [];
  const seen = new Set<string>();
  for (const m of matches) {
    const clean = stripHtmlTags(m[1] ?? '').slice(0, maxLen).trim();
    const key = normalizeComparableLabel(clean);
    if (!clean || key.length < 2 || seen.has(key)) continue;
    seen.add(key);
    out.push(clean);
    if (out.length >= maxCount) break;
  }
  return out;
}

function estimateColumnCount(html: string): number {
  let maxCols = 1;
  const repeatMatches = html.matchAll(/grid-template-columns\s*:\s*repeat\(\s*(\d+)/gi);
  for (const m of repeatMatches) {
    const n = Number(m[1]);
    if (Number.isFinite(n) && n >= 1 && n <= 12) maxCols = Math.max(maxCols, n);
  }
  const trackMatches = html.matchAll(/grid-template-columns\s*:\s*([^;}"'\n]+)/gi);
  for (const m of trackMatches) {
    const raw = m[1].trim();
    if (/repeat\(/i.test(raw)) continue;
    const tracks = raw.split(/\s+/).filter(t => /(?:fr|px|rem|%|auto|minmax)/i.test(t));
    if (tracks.length >= 2 && tracks.length <= 12) {
      maxCols = Math.max(maxCols, tracks.length);
    }
  }
  const hasSidebar = /<(?:aside|nav)[^>]*>/i.test(html) && /<(?:main|section)[^>]*>/i.test(html);
  if (hasSidebar) maxCols = Math.max(maxCols, 2);
  const gridColsClass = html.matchAll(/\bgrid-cols-(\d{1,2})\b/g);
  for (const m of gridColsClass) {
    const n = Number(m[1]);
    if (Number.isFinite(n) && n >= 1 && n <= 12) maxCols = Math.max(maxCols, n);
  }
  return maxCols;
}

function countExplicitBorderLines(html: string): number {
  let count = 0;
  count += (html.match(/<hr\b[^>]*>/gi) ?? []).length;
  // Count explicit 1px-2px horizontal/vertical divider CSS rules (excluding `border-*: none` or `0`)
  const borderDirMatches = html.matchAll(
    /border-(?:top|bottom|left|right)\s*:\s*(?!none\b|0\b|0px\b)([^;}"'\n]+)/gi,
  );
  for (const m of borderDirMatches) {
    const val = (m[1] ?? '').trim().toLowerCase();
    if (!val || val.startsWith('transparent') || val.includes('rgba(0,0,0,0)')) continue;
    count += 1;
  }
  count += (html.match(/\bdivide-[xy]\b/g) ?? []).length;
  return count;
}

export function extractDesignHtmlFingerprint(
  html: string,
  opts?: { width?: number; height?: number; title?: string },
): DesignAnchorDomFingerprint {
  const src = String(html ?? '');
  const width = Number.isFinite(opts?.width) && (opts?.width ?? 0) > 0 ? Math.round(opts!.width!) : 1440;
  const height = Number.isFinite(opts?.height) && (opts?.height ?? 0) > 0 ? Math.round(opts!.height!) : 900;
  const palette = extractPaletteFromHtml(src);

  const headingMatches = [
    ...src.matchAll(/<h[1-3][^>]*>([\s\S]*?)<\/h[1-3]>/gi),
    ...src.matchAll(/<[^>]+role=["']heading["'][^>]*>([\s\S]*?)<\/[a-z0-9-]+>/gi),
  ];
  const headingTexts = extractUniqueTexts(headingMatches, 16, 64);
  if (headingTexts.length === 0 && opts?.title?.trim()) {
    headingTexts.push(opts.title.trim().slice(0, 64));
  }

  const ctaMatches = [
    ...src.matchAll(/<button[^>]*>([\s\S]*?)<\/button>/gi),
    ...src.matchAll(/<a[^>]+class=["'][^"']*(?:btn|button|cta|primary)[^"']*["'][^>]*>([\s\S]*?)<\/a>/gi),
    ...src.matchAll(/<[^>]+role=["']button["'][^>]*>([\s\S]*?)<\/[a-z0-9-]+>/gi),
  ];
  const ctaTexts = extractUniqueTexts(ctaMatches, 24, 40);

  // 仅提取导航区 <aside>/<nav>，排除详情抽屉/弹窗/页内页签等非主导航语义块
  const nonNavAttrRe = /(?:class|id|role|aria-label)=["'][^"']*(?:drawer|modal|dialog|detail|sheet|tablist|tab-bar|tabs|breadcrumb|pagination)[^"']*["']|aria-modal=["']true["']/i;
  const navBlocks = [
    ...src.matchAll(/<aside\b([^>]*)>([\s\S]*?)<\/aside>/gi),
    ...src.matchAll(/<nav\b([^>]*)>([\s\S]*?)<\/nav>/gi),
  ]
    .filter(m => !nonNavAttrRe.test(m[1] ?? ''))
    .map(m => m[2])
    .join('\n');
  const navItemMatches = navBlocks
    ? [
        ...navBlocks.matchAll(/<(?:a|button|li)[^>]*>([\s\S]*?)<\/(?:a|button|li)>/gi),
        ...navBlocks.matchAll(/<[^>]+class=["'][^"']*(?:nav-item|rail-item|menu-item)[^"']*["'][^>]*>([\s\S]*?)<\/[a-z0-9-]+>/gi),
      ]
    : [];
  const navItems = extractUniqueTexts(navItemMatches, 20, 32);
  const hasBackdropScrim =
    /(?:class=["'][^"']*(?:a3-scrim|modal-backdrop|drawer-backdrop|overlay-scrim)[^"']*["']|position\s*:\s*fixed[^}]{0,220}inset\s*:\s*0[^}]{0,220}rgba\(\s*0\s*,\s*0\s*,\s*0\s*,\s*0?\.[2-9])/i.test(
      src,
    );

  const semanticBlocks = (src.match(/<(?:header|nav|main|aside|section|article|footer)\b/gi) ?? []).length;
  const cardBlocks = (src.match(/class=["'][^"']*\b(?:card|panel|kpi|grid|table|toolbar)\b[^"']*["']/gi) ?? []).length;
  const sectionCount = Math.max(1, semanticBlocks > 0 ? semanticBlocks : cardBlocks);

  return {
    viewport: { width, height },
    theme: palette.dark ? 'dark' : 'light',
    headingTexts,
    ctaTexts,
    ...(navItems.length > 0 ? { navItems } : {}),
    ...(hasBackdropScrim ? { hasBackdropScrim: true } : {}),
    sectionCount,
    columnEstimate: estimateColumnCount(src),
    borderLineCount: countExplicitBorderLines(src),
    palette,
    htmlSha256: computeDesignHtmlSha256(src),
  };
}

export function buildDesignSourceAnchor(params: {
  boardId: string;
  sheetId: string;
  frameId: string;
  frameCode: string;
  frameTitle: string;
  boardRevision: number;
  handoffRevision: number;
  capturedAt: string;
  width: number;
  height: number;
  html: string;
}): DesignSourceAnchor {
  const fingerprint = extractDesignHtmlFingerprint(params.html, {
    width: params.width,
    height: params.height,
    title: params.frameTitle,
  });
  return {
    policy: DESIGN_ANCHOR_POLICY,
    boardId: params.boardId,
    sheetId: params.sheetId,
    frameId: params.frameId,
    frameCode: params.frameCode,
    frameTitle: params.frameTitle,
    boardRevision: params.boardRevision,
    handoffRevision: params.handoffRevision,
    capturedAt: params.capturedAt,
    htmlSha256: fingerprint.htmlSha256,
    fingerprint,
  };
}

/* ── 显式偏离声明合法性校验（拒绝敷衍式整页豁免） ── */

const VAGUE_DEVIATION_PATTERN = /^(?:整体微调|全页重写|全部重写|略作调整|适当优化|样式调整|其他|无|待定|按需调整|微调|优化|调整)$/i;

export function isVagueDeviationText(raw?: string): boolean {
  const clean = String(raw ?? '').trim();
  if (clean.length < 4) return true;
  return VAGUE_DEVIATION_PATTERN.test(clean);
}

/* ── 四维确定性保真对账引擎（可选叠加像素相似度） ── */

function computeLabelCoverage(expected: readonly string[], actual: readonly string[]): {
  ratio: number;
  missing: string[];
} {
  if (expected.length === 0) return { ratio: 1, missing: [] };
  const actualNorms = actual.map(normalizeComparableLabel).filter(Boolean);
  const missing: string[] = [];
  let matched = 0;
  for (const label of expected) {
    const key = normalizeComparableLabel(label);
    if (!key) {
      matched += 1;
      continue;
    }
    const found = actualNorms.some(
      cand =>
        cand === key ||
        (cand.length >= 3 && key.includes(cand)) ||
        (key.length >= 3 && cand.includes(key)),
    );
    if (found) matched += 1;
    else missing.push(label);
  }
  return { ratio: matched / expected.length, missing };
}

export function compareDesignHtmlAgainstAnchor(
  anchor: DesignSourceAnchor,
  candidateHtml: string,
  opts?: {
    width?: number;
    height?: number;
    title?: string;
    screenId?: string;
    deviations?: readonly DesignFidelityDeviation[];
    visualSimilarity?: number;
    minScore?: number;
    prototypeDigest?: string;
    checkedAt?: string;
  },
): DesignFidelityReport {
  const minScore =
    typeof opts?.minScore === 'number' && Number.isFinite(opts.minScore)
      ? Math.max(0, Math.min(100, Math.round(opts.minScore)))
      : DESIGN_FIDELITY_DEFAULT_MIN_SCORE;
  const srcFp = anchor.fingerprint;
  const candFp = extractDesignHtmlFingerprint(candidateHtml, {
    width: opts?.width ?? srcFp.viewport.width,
    height: opts?.height ?? srcFp.viewport.height,
    title: opts?.title ?? anchor.frameTitle,
  });

  const rawDrifts: DesignFidelityDrift[] = [];

  // 1. Structure & layout skeleton score
  let structureScore = 100;
  const colDiff = Math.abs(srcFp.columnEstimate - candFp.columnEstimate);
  if (colDiff >= 2) {
    structureScore -= 35;
    rawDrifts.push({
      id: 'layout-columns',
      dimension: 'layout',
      severity: 'error',
      summary: `布局列数明显跑偏（源草稿约 ${srcFp.columnEstimate} 列，候选画面为 ${candFp.columnEstimate} 列）`,
      expected: `${srcFp.columnEstimate} 列布局`,
      actual: `${candFp.columnEstimate} 列布局`,
    });
  } else if (colDiff === 1) {
    structureScore -= 12;
    rawDrifts.push({
      id: 'layout-columns-minor',
      dimension: 'layout',
      severity: 'warning',
      summary: `布局列数略有变化（源草稿 ${srcFp.columnEstimate} 列 -> 候选 ${candFp.columnEstimate} 列）`,
      expected: `${srcFp.columnEstimate} 列`,
      actual: `${candFp.columnEstimate} 列`,
    });
  }
  const secRatio =
    Math.min(srcFp.sectionCount, candFp.sectionCount) /
    Math.max(1, Math.max(srcFp.sectionCount, candFp.sectionCount));
  if (secRatio < 0.45 && Math.abs(srcFp.sectionCount - candFp.sectionCount) >= 3) {
    structureScore -= 30;
    rawDrifts.push({
      id: 'layout-sections',
      dimension: 'layout',
      severity: 'error',
      summary: `页面区块数量失衡（源草稿 ${srcFp.sectionCount} 个区块，候选画面 ${candFp.sectionCount} 个）`,
      expected: `约 ${srcFp.sectionCount} 个区块`,
      actual: `${candFp.sectionCount} 个区块`,
    });
  } else if (secRatio < 0.55 && Math.abs(srcFp.sectionCount - candFp.sectionCount) >= 3) {
    structureScore -= 10;
    rawDrifts.push({
      id: 'layout-sections-minor',
      dimension: 'layout',
      severity: 'warning',
      summary: `页面区块数量略有变化（源草稿 ${srcFp.sectionCount} 个区块，候选画面 ${candFp.sectionCount} 个）`,
      expected: `约 ${srcFp.sectionCount} 个区块`,
      actual: `${candFp.sectionCount} 个区块`,
    });
  }
  if (!srcFp.hasBackdropScrim && candFp.hasBackdropScrim) {
    structureScore -= 28;
    rawDrifts.push({
      id: 'layout-unexpected-scrim',
      dimension: 'layout',
      severity: 'error',
      summary: '源草稿无暗色遮罩浮层（采用纯平分栏），候选页面引入了全屏暗色遮罩弹窗',
      expected: '无全屏暗色遮罩（纯平左右分栏或内联展开）',
      actual: '检测到暗色全屏遮罩层',
    });
  }
  if (srcFp.navItems && srcFp.navItems.length >= 2) {
    const navCov = computeLabelCoverage(srcFp.navItems, candFp.navItems ?? []);
    if (navCov.missing.length > 0) {
      const severe = navCov.missing.length >= 2 || navCov.ratio < 0.85;
      structureScore -= severe ? 25 : 10;
      rawDrifts.push({
        id: 'nav-items-missing',
        dimension: 'layout',
        severity: severe ? 'error' : 'warning',
        summary: `导航栏缺少源草稿入口：${navCov.missing.slice(0, 4).join('、')}`,
        expected: srcFp.navItems.slice(0, 6).join(' / '),
        actual: (candFp.navItems ?? []).slice(0, 6).join(' / ') || '未检测到导航项',
      });
    }
  }
  structureScore = Math.max(0, Math.min(100, Math.round(structureScore)));

  // 2. Copy & key CTA coverage score
  const headingCov = computeLabelCoverage(srcFp.headingTexts, [
    ...candFp.headingTexts,
    stripHtmlTags(candidateHtml).slice(0, 6000),
  ]);
  const ctaCov = computeLabelCoverage(srcFp.ctaTexts, candFp.ctaTexts);
  const copyScore = Math.max(
    0,
    Math.min(100, Math.round((headingCov.ratio * 0.55 + ctaCov.ratio * 0.45) * 100)),
  );
  if (headingCov.missing.length > 0 && headingCov.ratio < 0.7) {
    rawDrifts.push({
      id: 'copy-headings-missing',
      dimension: 'copy',
      severity: headingCov.ratio < 0.5 ? 'error' : 'warning',
      summary: `缺少源草稿的关键标题：${headingCov.missing.slice(0, 3).join('、')}`,
      expected: srcFp.headingTexts.slice(0, 4).join(' / '),
      actual: candFp.headingTexts.slice(0, 4).join(' / ') || '无标题',
    });
  }
  if (ctaCov.missing.length > 0 && ctaCov.ratio < 0.65) {
    rawDrifts.push({
      id: 'copy-cta-missing',
      dimension: 'copy',
      severity: ctaCov.ratio < 0.45 ? 'error' : 'warning',
      summary: `缺少源草稿的关键操作按钮：${ctaCov.missing.slice(0, 4).join('、')}`,
      expected: srcFp.ctaTexts.slice(0, 5).join(' / '),
      actual: candFp.ctaTexts.slice(0, 5).join(' / ') || '无按钮',
    });
  }

  // 3. Palette & theme consistency score
  let paletteScore = 100;
  if (srcFp.theme !== candFp.theme) {
    paletteScore -= 55;
    rawDrifts.push({
      id: 'palette-theme-mismatch',
      dimension: 'palette',
      severity: 'error',
      summary: `明暗主题翻转（源草稿为${srcFp.theme === 'dark' ? '深色' : '浅色'}，候选画面变为${candFp.theme === 'dark' ? '深色' : '浅色'}）`,
      expected: `${srcFp.theme} (${srcFp.palette.bg})`,
      actual: `${candFp.theme} (${candFp.palette.bg})`,
    });
  } else {
    const bgDist = hexColorDistance(srcFp.palette.bg, candFp.palette.bg);
    if (bgDist > 55) {
      paletteScore -= 25;
      rawDrifts.push({
        id: 'palette-bg-drift',
        dimension: 'palette',
        severity: 'error',
        summary: `底色明显偏离源草稿（期望 ${srcFp.palette.bg}，实测 ${candFp.palette.bg}）`,
        expected: srcFp.palette.bg,
        actual: candFp.palette.bg,
      });
    } else if (bgDist > 26) {
      paletteScore -= 10;
    }
  }
  const accentDist = hexColorDistance(srcFp.palette.accent, candFp.palette.accent);
  if (accentDist > 90) {
    paletteScore -= 25;
    rawDrifts.push({
      id: 'palette-accent-drift',
      dimension: 'palette',
      severity: 'error',
      summary: `主强调色偏离源草稿（期望 ${srcFp.palette.accent}，实测 ${candFp.palette.accent}）`,
      expected: srcFp.palette.accent,
      actual: candFp.palette.accent,
    });
  } else if (accentDist > 45) {
    paletteScore -= 10;
  }
  paletteScore = Math.max(0, Math.min(100, Math.round(paletteScore)));

  // 4. Border / divider line hygiene score (catches "草稿无横线，正式稿偷偷加了一堆横线")
  let bordersScore = 100;
  const extraBorders = candFp.borderLineCount - srcFp.borderLineCount;
  if (srcFp.borderLineCount <= 3 && candFp.borderLineCount >= srcFp.borderLineCount + 5) {
    bordersScore -= 45;
    rawDrifts.push({
      id: 'borders-divider-regression',
      dimension: 'borders',
      severity: 'error',
      summary: `源草稿为低边框/无横线结构（${srcFp.borderLineCount} 处），候选画面新增了 ${extraBorders} 处显式分割线或边线`,
      expected: `<= ${srcFp.borderLineCount + 2} 处显式分割线`,
      actual: `${candFp.borderLineCount} 处显式分割线`,
    });
  } else if (extraBorders >= 8) {
    bordersScore -= 30;
    rawDrifts.push({
      id: 'borders-excessive-added',
      dimension: 'borders',
      severity: 'error',
      summary: `候选画面相比源草稿额外新增了 ${extraBorders} 处分割线/边框`,
      expected: `约 ${srcFp.borderLineCount} 处`,
      actual: `${candFp.borderLineCount} 处`,
    });
  } else if (extraBorders >= 4) {
    bordersScore -= 12;
    rawDrifts.push({
      id: 'borders-minor-added',
      dimension: 'borders',
      severity: 'warning',
      summary: `候选画面较源草稿多出 ${extraBorders} 处边线`,
      expected: `约 ${srcFp.borderLineCount} 处`,
      actual: `${candFp.borderLineCount} 处`,
    });
  }
  bordersScore = Math.max(0, Math.min(100, Math.round(bordersScore)));

  // Optional visual pixel/SSIM score
  let visualScore: number | undefined;
  if (typeof opts?.visualSimilarity === 'number' && Number.isFinite(opts.visualSimilarity)) {
    visualScore = Math.max(0, Math.min(100, Math.round(opts.visualSimilarity)));
    if (visualScore < minScore) {
      rawDrifts.push({
        id: 'visual-similarity-low',
        dimension: 'visual',
        severity: 'error',
        summary: `同视口实拍视觉相似度仅 ${visualScore}%，低于阈值 ${minScore}%`,
        expected: `>= ${minScore}%`,
        actual: `${visualScore}%`,
      });
    }
  }

  // Match valid declared deviations (respecting optional screenId scope)
  const targetScreenKeys = new Set(
    [opts?.screenId, anchor.frameCode]
      .filter((v): v is string => typeof v === 'string' && v.trim().length > 0)
      .map(v => v.trim()),
  );
  const validDeviations = (opts?.deviations ?? []).filter(
    dev =>
      dev &&
      typeof dev.dimension === 'string' &&
      !isVagueDeviationText(dev.what) &&
      !isVagueDeviationText(dev.why),
  );
  const scopedDeviations = validDeviations.filter(
    dev => !dev.screenId || targetScreenKeys.has(dev.screenId.trim()),
  );
  const unexplainedDrifts: DesignFidelityDrift[] = [];
  const usedDeviations = new Set<DesignFidelityDeviation>();

  for (const drift of rawDrifts) {
    const matched = scopedDeviations.find(
      dev =>
        (dev.driftId &&
          (dev.driftId === drift.id ||
            (opts?.screenId && dev.driftId === `${opts.screenId}:${drift.id}`))) ||
        (!dev.driftId && dev.dimension === drift.dimension),
    );
    if (matched) {
      usedDeviations.add(matched);
    } else {
      unexplainedDrifts.push(drift);
    }
  }

  // Soften penalty ONLY for dimensions where every detected drift was explicitly explained
  const unexplainedDims = new Set(unexplainedDrifts.map(d => d.dimension));
  const fullyDeclaredDim = (dim: DesignFidelityDimension) =>
    !unexplainedDims.has(dim) && scopedDeviations.some(d => d.dimension === dim);
  const effStructure = fullyDeclaredDim('layout') ? Math.max(structureScore, 85) : structureScore;
  const effCopy = fullyDeclaredDim('copy') ? Math.max(copyScore, 85) : copyScore;
  const effPalette = fullyDeclaredDim('palette') ? Math.max(paletteScore, 85) : paletteScore;
  const effBorders = fullyDeclaredDim('borders') ? Math.max(bordersScore, 85) : bordersScore;
  const effVisual =
    visualScore === undefined
      ? undefined
      : fullyDeclaredDim('visual')
        ? Math.max(visualScore, 85)
        : visualScore;

  const overallScore =
    effVisual !== undefined
      ? Math.round(effStructure * 0.2 + effCopy * 0.2 + effPalette * 0.2 + effBorders * 0.15 + effVisual * 0.25)
      : Math.round(effStructure * 0.28 + effCopy * 0.28 + effPalette * 0.24 + effBorders * 0.2);

  const hasBlockingDrift = unexplainedDrifts.some(d => d.severity === 'error');
  const passed = overallScore >= minScore && !hasBlockingDrift;

  const summary = passed
    ? validDeviations.length > 0
      ? `综合保真度 ${overallScore}%（达标），含 ${validDeviations.length} 处已声明调整，0 处未声明高危偏离`
      : `综合保真度 ${overallScore}%（高度一致），0 处未声明偏离`
    : `综合保真度 ${overallScore}%（未过线），发现 ${unexplainedDrifts.filter(d => d.severity === 'error').length} 处未声明高危偏离：${unexplainedDrifts
        .slice(0, 2)
        .map(d => d.summary)
        .join('；')}`;

  return {
    policy: DESIGN_FIDELITY_POLICY,
    ...(opts?.prototypeDigest ? { prototype: opts.prototypeDigest } : {}),
    status: passed ? 'passed' : 'failed',
    checkedAt: opts?.checkedAt ?? new Date().toISOString(),
    minScore,
    overallScore,
    scores: {
      structure: structureScore,
      copy: copyScore,
      palette: paletteScore,
      borders: bordersScore,
      ...(visualScore !== undefined ? { visual: visualScore } : {}),
    },
    anchor: {
      boardId: anchor.boardId,
      sheetId: anchor.sheetId,
      frameCode: anchor.frameCode,
      frameTitle: anchor.frameTitle,
      handoffRevision: anchor.handoffRevision,
      htmlSha256: anchor.htmlSha256,
    },
    unexplainedDrifts,
    declaredDeviations: validDeviations,
    summary,
  };
}
