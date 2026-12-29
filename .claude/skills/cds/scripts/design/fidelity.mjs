#!/usr/bin/env node
// G-15 草稿/正式稿/真实预览页全链路保真对账工具（纯 Node ESM，零第三方 npm 依赖，支持 Playwright 真机渲染与自动实拍回填）
//
// 用法（1. 草稿 -> 正式稿 G-15 对账）：
//   node fidelity.mjs --dir <稿件目录> [--board <BRD-XXXX>] [--sheet <纸张ID>] [--handoff <N>] [--frame <代号>]
//                     [--anchor-file <anchor.json>] [--deviations <tools/fidelity-deviations.json>]
//                     [--min-score 80] [--visual-similarity <0-100>] [--render | --no-render]
//                     [--checkout <仓库根目录>] [--save-diffs <输出目录>] [--workspace-credential]
//
// 用法（2. 正式稿/草稿 -> 真实线上预览页实景对账 & 自动回填 CDS 验收卷帘图）：
//   node fidelity.mjs --dir <稿件目录> --live-url <https://真实预览地址> [--all-screens] [--screens id1,id2]
//                     [--themes light,dark] [--storage-state <auth.json>] [--theme-storage-key <key>]
//                     [--live-reference prototype|draft] [--out <输出路径>] [--save-diffs <输出目录>]
//                     [--upload-visual --design <DSN-XXXX> --run <runId> --commit <sha>] [--checkout <仓库根目录>]
//
// 环境变量提示：Playwright 路径由 browser.mjs 读取 CDS_PLAYWRIGHT，浏览器路径读取 CHROME_PATH / CDS_CHROMIUM_PATH。
// 退出码：0 通过；1 未通过；2 参数或环境错误。
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { designContentDigest, designFidelity } from '../../cli/design-publication-rules.mjs';
import { launchBrowser } from './browser.mjs';

const argv = process.argv.slice(2);
const opt = name => {
  const idx = argv.indexOf(`--${name}`);
  return idx >= 0 ? argv[idx + 1] : undefined;
};
const fail = (message, code = 2) => {
  console.error(message);
  process.exit(code);
};
// 兼容 Windows PowerShell 5.1 Out-File -Encoding utf8 写入的 UTF-8 BOM
const readJsonFile = filePath => JSON.parse(readFileSync(filePath, 'utf8').replace(/^\uFEFF/, ''));

const root = path.resolve(opt('dir') ?? '.');
const manifestPath = path.join(root, 'design.json');
if (!existsSync(manifestPath)) fail(`${root} 里没有 design.json`);
let manifest;
try {
  manifest = readJsonFile(manifestPath);
} catch {
  fail('design.json 无法解析为有效 JSON');
}

const protoRel = typeof manifest.prototype === 'string' && manifest.prototype.trim() ? manifest.prototype.trim() : 'dist/index.html';
const protoPath = path.join(root, protoRel);
if (!existsSync(protoPath)) fail(`未找到稿件原型文件：${protoRel}`);
const protoBytes = readFileSync(protoPath);
const protoHtml = protoBytes.toString('utf8');
const prototypeDigest = designContentDigest(protoBytes);

const VAGUE_DEVIATION_RE = /^(?:整体微调|全页重写|全部重写|略作调整|适当优化|样式调整|其他|无|待定|按需调整|微调|优化|调整)$/i;
const VALID_DIMS = new Set(['layout', 'copy', 'palette', 'borders', 'visual']);

// 与服务端 computeDesignHtmlSha256 / resolveBoardFrameSrcDoc 保持一致：规范化 LF 并去除首尾空白
function htmlDigest(src) {
  const normalized = String(src ?? '').replace(/\r\n/g, '\n').trim();
  return designContentDigest(Buffer.from(normalized, 'utf8'));
}

function stripHtmlTags(html) {
  return String(html ?? '')
    .replace(/<script\b[^>]*>[\s\S]*?<\/script>/gi, ' ')
    .replace(/<style\b[^>]*>[\s\S]*?<\/style>/gi, ' ')
    .replace(/<svg\b[^>]*>[\s\S]*?<\/svg>/gi, ' ')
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

function normalizeLabel(text) {
  return String(text ?? '')
    .toLowerCase()
    .replace(/[\s·•\-_:|/()[\]{}「」『』【】《》“”"'.,!?;:，。！？；：]+/g, '')
    .trim();
}

function extractUniqueTexts(matches, limit = 24, maxLen = 64) {
  const seen = new Set();
  const list = [];
  for (const m of matches) {
    const clean = stripHtmlTags(m[1] ?? '').slice(0, maxLen).trim();
    if (!clean || clean.length < 2) continue;
    const key = normalizeLabel(clean);
    if (!key || seen.has(key)) continue;
    seen.add(key);
    list.push(clean);
    if (list.length >= limit) break;
  }
  return list;
}

function hexToRgb(hex) {
  const clean = String(hex ?? '').trim().replace(/^#/, '');
  if (clean.length === 3) {
    const r = parseInt(clean[0] + clean[0], 16);
    const g = parseInt(clean[1] + clean[1], 16);
    const b = parseInt(clean[2] + clean[2], 16);
    return Number.isNaN(r) || Number.isNaN(g) || Number.isNaN(b) ? null : [r, g, b];
  }
  if (clean.length === 6) {
    const r = parseInt(clean.slice(0, 2), 16);
    const g = parseInt(clean.slice(2, 4), 16);
    const b = parseInt(clean.slice(4, 6), 16);
    return Number.isNaN(r) || Number.isNaN(g) || Number.isNaN(b) ? null : [r, g, b];
  }
  return null;
}

function rgbToHex(r, g, b) {
  const clamp = n => Math.max(0, Math.min(255, Math.round(n)));
  return '#' + [clamp(r), clamp(g), clamp(b)].map(v => v.toString(16).padStart(2, '0')).join('');
}

function hslToHex(h, s, l) {
  const sn = Math.max(0, Math.min(100, s)) / 100;
  const ln = Math.max(0, Math.min(100, l)) / 100;
  const c = (1 - Math.abs(2 * ln - 1)) * sn;
  const hp = (((h % 360) + 360) % 360) / 60;
  const x = c * (1 - Math.abs((hp % 2) - 1));
  let r1 = 0, g1 = 0, b1 = 0;
  if (hp < 1) [r1, g1, b1] = [c, x, 0];
  else if (hp < 2) [r1, g1, b1] = [x, c, 0];
  else if (hp < 3) [r1, g1, b1] = [0, c, x];
  else if (hp < 4) [r1, g1, b1] = [0, x, c];
  else if (hp < 5) [r1, g1, b1] = [x, 0, c];
  else [r1, g1, b1] = [c, 0, x];
  const m = ln - c / 2;
  return rgbToHex((r1 + m) * 255, (g1 + m) * 255, (b1 + m) * 255);
}

function parseColorHex(raw) {
  const trimmed = String(raw ?? '').trim();
  const hexMatch = trimmed.match(/#([0-9a-fA-F]{6}|[0-9a-fA-F]{3})\b/);
  if (hexMatch) {
    const rgb = hexToRgb(hexMatch[1]);
    return rgb ? rgbToHex(rgb[0], rgb[1], rgb[2]) : null;
  }
  const rgbMatch = trimmed.match(/rgba?\(\s*(\d{1,3})\s*[,\s]\s*(\d{1,3})\s*[,\s]\s*(\d{1,3})/i);
  if (rgbMatch) return rgbToHex(Number(rgbMatch[1]), Number(rgbMatch[2]), Number(rgbMatch[3]));
  const hslMatch = trimmed.match(/hsla?\(\s*(-?\d+(?:\.\d+)?)\s*[,\s]\s*(\d+(?:\.\d+)?)%\s*[,\s]\s*(\d+(?:\.\d+)?)%/i);
  if (hslMatch) return hslToHex(Number(hslMatch[1]), Number(hslMatch[2]), Number(hslMatch[3]));
  const bareHsl = trimmed.match(/^(-?\d+(?:\.\d+)?)\s+(\d+(?:\.\d+)?)%\s+(\d+(?:\.\d+)?)%$/);
  if (bareHsl) return hslToHex(Number(bareHsl[1]), Number(bareHsl[2]), Number(bareHsl[3]));
  return null;
}

function relativeLuminance(hex) {
  const rgb = hexToRgb(hex);
  if (!rgb) return 0.5;
  const [r, g, b] = rgb.map(v => {
    const s = v / 255;
    return s <= 0.03928 ? s / 12.92 : Math.pow((s + 0.055) / 1.055, 2.4);
  });
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}

function hexColorDistance(hexA, hexB) {
  const a = hexToRgb(hexA);
  const b = hexToRgb(hexB);
  if (!a || !b) return 0;
  return Math.sqrt((a[0] - b[0]) ** 2 + (a[1] - b[1]) ** 2 + (a[2] - b[2]) ** 2);
}

function extractPalette(html) {
  const rootOpenTags = `${html.match(/<html\b[^>]*>/i)?.[0] ?? ''} ${html.match(/<body\b[^>]*>/i)?.[0] ?? ''}`;
  const darkAttr = /\bdata-theme=["']dark["']|\bclass=["'][^"']*\bdark\b/i.test(rootOpenTags);
  const lightAttr = /\bdata-theme=["']light["']/i.test(rootOpenTags);
  const styleBlocks = [...html.matchAll(/<style[^>]*>([\s\S]*?)<\/style>/gi)].map(m => m[1]).join('\n');
  const isDarkSel = sel => /\[data-theme=["']dark["']\]/i.test(sel) || /(?:^|[\s>+~:(])\.dark(?=$|[\s>+~:.\[,])/i.test(sel);
  const darkParts = [];
  const lightStyle = styleBlocks.replace(/([^{}]+)\{([^{}]*)\}/g, (full, rawSel) => {
    const selectors = rawSel.split(',').map(s => s.trim()).filter(Boolean);
    if (selectors.length > 0 && selectors.every(isDarkSel)) {
      darkParts.push(full);
      return ' ';
    }
    return full;
  });
  const htmlWithoutStyle = html.replace(/<style\b[^>]*>[\s\S]*?<\/style>/gi, ' ');
  const scopedCss = darkAttr
    ? `${darkParts.join('\n')}\n${styleBlocks}\n${htmlWithoutStyle}`
    : `${lightStyle}\n${htmlWithoutStyle}`;
  const readVar = names => {
    for (const name of names) {
      const re = new RegExp(`${name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\s*:\\s*([^;}\\n]+)`, 'i');
      const m = scopedCss.match(re);
      if (m) {
        const hex = parseColorHex(m[1]);
        if (hex) return hex;
      }
    }
    return null;
  };
  let bg = readVar(['--surface-base', '--bg-base', '--bg-page', '--dw-bg', '--background', '--bg']);
  if (!bg) {
    const bodyBg = scopedCss.match(/(?:body|html)\s*\{[^}]*background(?:-color)?\s*:\s*([^;}\n]+)/i);
    if (bodyBg) bg = parseColorHex(bodyBg[1]);
  }
  const dark = darkAttr ? true : lightAttr ? false : (bg ? relativeLuminance(bg) < 0.24 : false);
  bg = bg ?? (dark ? '#141413' : '#f7f5f0');
  const surface = readVar(['--surface-raised', '--card', '--bg-card', '--bg-surface', '--dw-pane', '--surface']) ?? (dark ? '#1c1c1a' : '#ffffff');
  const ink = readVar(['--foreground', '--text-primary', '--dw-ink', '--ink']) ?? (dark ? '#f4f3ef' : '#1f1d1a');
  const accent = readVar(['--primary', '--accent-primary', '--accent-fill', '--dw-accent', '--accent', '--brand']) ?? '#f26d0d';
  return { bg, surface, ink, accent, dark };
}

function estimateColumns(html) {
  let maxCols = 1;
  for (const m of html.matchAll(/grid-template-columns\s*:\s*repeat\(\s*(\d{1,2})\s*,/gi)) {
    const n = Number(m[1]);
    if (Number.isFinite(n) && n >= 1 && n <= 12) maxCols = Math.max(maxCols, n);
  }
  for (const m of html.matchAll(/grid-template-columns\s*:\s*([^;}"'\n]+)/gi)) {
    const raw = m[1].trim();
    if (/repeat\(/i.test(raw)) continue;
    const tracks = raw.split(/\s+/).filter(t => /(?:fr|px|rem|%|auto|minmax)/i.test(t));
    if (tracks.length >= 2 && tracks.length <= 12) maxCols = Math.max(maxCols, tracks.length);
  }
  if (/<(?:aside|nav)[^>]*>/i.test(html) && /<(?:main|section)[^>]*>/i.test(html)) maxCols = Math.max(maxCols, 2);
  for (const m of html.matchAll(/\bgrid-cols-(\d{1,2})\b/g)) {
    const n = Number(m[1]);
    if (Number.isFinite(n) && n >= 1 && n <= 12) maxCols = Math.max(maxCols, n);
  }
  return maxCols;
}

function countBorderLines(html) {
  let count = (html.match(/<hr\b[^>]*>/gi) ?? []).length;
  for (const m of html.matchAll(/border-(?:top|bottom|left|right)\s*:\s*(?!none\b|0\b|0px\b)([^;}"'\n]+)/gi)) {
    const val = (m[1] ?? '').trim().toLowerCase();
    if (!val || val.startsWith('transparent') || val.includes('rgba(0,0,0,0)')) continue;
    count += 1;
  }
  count += (html.match(/\bdivide-[xy]\b/g) ?? []).length;
  return count;
}

function extractStaticFingerprint(html, opts = {}) {
  const src = String(html ?? '');
  const palette = extractPalette(src);
  const headingTexts = extractUniqueTexts([
    ...src.matchAll(/<h[1-3][^>]*>([\s\S]*?)<\/h[1-3]>/gi),
    ...src.matchAll(/<[^>]+role=["']heading["'][^>]*>([\s\S]*?)<\/[a-z0-9-]+>/gi),
  ], 16, 64);
  if (headingTexts.length === 0 && opts.title) headingTexts.push(String(opts.title).trim().slice(0, 64));
  const ctaTexts = extractUniqueTexts([
    ...src.matchAll(/<button[^>]*>([\s\S]*?)<\/button>/gi),
    ...src.matchAll(/<a[^>]+class=["'][^"']*(?:btn|button|cta|primary)[^"']*["'][^>]*>([\s\S]*?)<\/a>/gi),
    ...src.matchAll(/<[^>]+role=["']button["'][^>]*>([\s\S]*?)<\/[a-z0-9-]+>/gi),
  ], 24, 40);
  const nonNavAttrRe = /(?:class|id|role|aria-label)=["'][^"']*(?:drawer|modal|dialog|detail|sheet|tablist|tab-bar|tabs|breadcrumb|pagination)[^"']*["']|aria-modal=["']true["']/i;
  const navBlocks = [
    ...src.matchAll(/<aside\b([^>]*)>([\s\S]*?)<\/aside>/gi),
    ...src.matchAll(/<nav\b([^>]*)>([\s\S]*?)<\/nav>/gi),
  ]
    .filter(m => !nonNavAttrRe.test(m[1] ?? ''))
    .map(m => m[2])
    .join('\n');
  const navItems = navBlocks
    ? extractUniqueTexts([
        ...navBlocks.matchAll(/<(?:a|button|li)[^>]*>([\s\S]*?)<\/(?:a|button|li)>/gi),
      ], 20, 32)
    : [];
  const hasBackdropScrim =
    /(?:class=["'][^"']*(?:a3-scrim|modal-backdrop|drawer-backdrop|overlay-scrim)[^"']*["']|position\s*:\s*fixed[^}]{0,220}inset\s*:\s*0[^}]{0,220}rgba\(\s*0\s*,\s*0\s*,\s*0\s*,\s*0?\.[2-9])/i.test(src);
  const semanticBlocks = (src.match(/<(?:header|nav|main|aside|section|article|footer)\b/gi) ?? []).length;
  const cardBlocks = (src.match(/class=["'][^"']*\b(?:card|panel|kpi|grid|table|toolbar)\b[^"']*["']/gi) ?? []).length;
  return {
    viewport: { width: opts.width ?? 1440, height: opts.height ?? 900 },
    theme: palette.dark ? 'dark' : 'light',
    headingTexts,
    ctaTexts,
    ...(navItems.length > 0 ? { navItems } : {}),
    ...(hasBackdropScrim ? { hasBackdropScrim: true } : {}),
    sectionCount: Math.max(1, semanticBlocks > 0 ? semanticBlocks : cardBlocks),
    columnEstimate: estimateColumns(src),
    borderLineCount: countBorderLines(src),
    palette,
    htmlSha256: htmlDigest(src),
  };
}

function labelCoverage(expected, actual) {
  if (!expected.length) return { ratio: 1, missing: [] };
  const actualNorms = actual.map(normalizeLabel).filter(Boolean);
  const missing = [];
  let matched = 0;
  for (const label of expected) {
    const key = normalizeLabel(label);
    if (!key) { matched += 1; continue; }
    const found = actualNorms.some(c => c === key || (c.length >= 3 && key.includes(c)) || (key.length >= 3 && c.includes(key)));
    if (found) matched += 1;
    else missing.push(label);
  }
  return { ratio: matched / expected.length, missing };
}

function compareFingerprints(srcFp, candFp, candPlainText, declaredDeviations, opts = {}) {
  const minScore = opts.minScore ?? designFidelity.minScore;
  const rawDrifts = [];

  let structureScore = 100;
  const colDiff = Math.abs((srcFp.columnEstimate ?? 1) - (candFp.columnEstimate ?? 1));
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
  const secRatio = Math.min(srcFp.sectionCount, candFp.sectionCount) / Math.max(1, Math.max(srcFp.sectionCount, candFp.sectionCount));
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
      summary: '源草稿无暗色遮罩浮层（纯平分栏），候选页面引入了全屏暗色遮罩弹窗',
      expected: '无全屏暗色遮罩（纯平左右分栏或内联展开）',
      actual: '检测到全屏暗色遮罩层',
    });
  }
  const screenId = opts.screenId;
  const scopedDeviations = declaredDeviations.filter(d => !d.screenId || !screenId || d.screenId === screenId);
  const filterExemptMissing = (list, dim) => {
    const keys = new Set(
      scopedDeviations
        .filter(d => d.dimension === dim && Array.isArray(d.exemptLabels))
        .flatMap(d => d.exemptLabels)
        .map(normalizeLabel)
        .filter(Boolean),
    );
    if (keys.size === 0) return list;
    return list.filter(item => {
      const k = normalizeLabel(item);
      if (!k) return true;
      return ![...keys].some(ex => ex === k || (ex.length >= 4 && k.includes(ex)));
    });
  };

  if ((srcFp.unstyledUaButtonCount ?? 0) === 0 && (candFp.unstyledUaButtonCount ?? 0) >= 1) {
    structureScore -= 25;
    rawDrifts.push({
      id: 'layout-unstyled-controls',
      dimension: 'layout',
      severity: 'error',
      summary: `候选页面出现 ${candFp.unstyledUaButtonCount} 个未加载样式的浏览器原生灰底按钮（疑似公共壳 CSS 未生效）`,
      expected: '0 个浏览器原生未样式化按钮',
      actual: `${candFp.unstyledUaButtonCount} 个原生灰底按钮`,
    });
  }
  if ((srcFp.nativeDetailsCount ?? 0) === 0 && (candFp.nativeDetailsCount ?? 0) >= 1) {
    structureScore -= 8;
    rawDrifts.push({
      id: 'layout-native-details-marker',
      dimension: 'layout',
      severity: 'warning',
      summary: `源草稿折叠项使用自定义样式，候选页面出现 ${candFp.nativeDetailsCount} 处浏览器原生黑色三角 <details>`,
      expected: '0 处默认 list-item 黑三角折叠项',
      actual: `${candFp.nativeDetailsCount} 处原生 <details> 标记`,
    });
  }
  if ((srcFp.horizontalOverflowPx ?? 0) <= 2 && (candFp.horizontalOverflowPx ?? 0) > 4) {
    structureScore -= 25;
    rawDrifts.push({
      id: 'layout-horizontal-overflow',
      dimension: 'layout',
      severity: 'error',
      summary: `候选页面在当前视口出现 ${candFp.horizontalOverflowPx}px 横向溢出`,
      expected: '横向溢出 <= 2px',
      actual: `横向溢出 ${candFp.horizontalOverflowPx}px`,
    });
  }
  if (typeof srcFp.heavyBottomBarCount === 'number' && typeof candFp.heavyBottomBarCount === 'number'
    && srcFp.heavyBottomBarCount === 0 && candFp.heavyBottomBarCount >= 1) {
    structureScore -= 10;
    rawDrifts.push({
      id: 'layout-extra-bottom-bar',
      dimension: 'layout',
      severity: 'warning',
      summary: `源草稿无底部固定操作条，候选页面额外新增了 ${candFp.heavyBottomBarCount} 条底部通栏/悬浮操作条`,
      expected: '0 条底部固定通栏操作条',
      actual: `${candFp.heavyBottomBarCount} 条底部固定操作条`,
    });
  }
  if (typeof srcFp.mainFilterControlCount === 'number' && typeof candFp.mainFilterControlCount === 'number') {
    const extraThreshold = Math.max(srcFp.mainFilterControlCount + 4, Math.ceil(srcFp.mainFilterControlCount * 2));
    if (candFp.mainFilterControlCount >= extraThreshold) {
      structureScore -= 10;
      rawDrifts.push({
        id: 'layout-extra-controls',
        dimension: 'layout',
        severity: 'warning',
        summary: `候选页面比源草稿多出 ${candFp.mainFilterControlCount - srcFp.mainFilterControlCount} 个主区筛选/切换控件，疑似偷偷引入多余筛选药丸或工具条`,
        expected: `约 ${srcFp.mainFilterControlCount} 个主区筛选/切换控件`,
        actual: `${candFp.mainFilterControlCount} 个主区筛选/切换控件`,
      });
    }
  }
  if (typeof srcFp.clippedCellCount === 'number' && typeof candFp.clippedCellCount === 'number') {
    const addedClips = candFp.clippedCellCount - srcFp.clippedCellCount;
    if (addedClips >= 1) {
      const severeClip = addedClips >= 3;
      structureScore -= severeClip ? 18 : 10;
      const sampleText = Array.isArray(candFp.clippedCellSamples) && candFp.clippedCellSamples.length > 0
        ? `（如：${candFp.clippedCellSamples.slice(0, 3).join('、')}）`
        : '';
      rawDrifts.push({
        id: 'layout-table-cell-clip',
        dimension: 'layout',
        severity: severeClip ? 'error' : 'warning',
        summary: `候选页面比源草稿新增 ${addedClips} 处表格单元格内容硬裁切${sampleText}`,
        expected: srcFp.clippedCellCount === 0
          ? '0 处无省略号硬裁切或动作按钮越界单元格'
          : `不超过源草稿的 ${srcFp.clippedCellCount} 处硬裁切单元格`,
        actual: `${candFp.clippedCellCount} 处硬裁切单元格`,
      });
    }
  }
  if (typeof srcFp.chartBarCount === 'number' && srcFp.chartBarCount >= 12 && typeof candFp.chartBarCount === 'number') {
    const barDiffRatio = Math.abs(srcFp.chartBarCount - candFp.chartBarCount) / srcFp.chartBarCount;
    if (barDiffRatio >= 0.35) {
      structureScore -= 12;
      rawDrifts.push({
        id: 'layout-chart-density-drift',
        dimension: 'layout',
        severity: 'warning',
        summary: candFp.chartBarCount === 0
          ? `源草稿包含 ${srcFp.chartBarCount} 根柱状图，候选画面中未检测到对应柱状图`
          : `柱状图密度明显偏离源草稿（源草稿 ${srcFp.chartBarCount} 根柱条，候选仅 ${candFp.chartBarCount} 根）`,
        expected: `约 ${srcFp.chartBarCount} 根柱条`,
        actual: `${candFp.chartBarCount} 根柱条`,
      });
    }
  }
  if (Array.isArray(srcFp.navItems) && srcFp.navItems.length >= 2) {
    const rawNavCov = labelCoverage(srcFp.navItems, candFp.navItems ?? []);
    const navMissing = filterExemptMissing(rawNavCov.missing, 'layout');
    const navRatio = (srcFp.navItems.length - navMissing.length) / srcFp.navItems.length;
    if (navMissing.length > 0) {
      const severe = navMissing.length >= 2 || navRatio < 0.85;
      structureScore -= severe ? 25 : 10;
      rawDrifts.push({
        id: 'nav-items-missing',
        dimension: 'layout',
        severity: severe ? 'error' : 'warning',
        summary: `导航栏缺少源草稿入口：${navMissing.slice(0, 4).join('、')}`,
        expected: srcFp.navItems.slice(0, 6).join(' / '),
        actual: (candFp.navItems ?? []).slice(0, 6).join(' / ') || '未检测到导航项',
      });
    }
  }
  structureScore = Math.max(0, Math.min(100, Math.round(structureScore)));

  const rawHeadingCov = labelCoverage(srcFp.headingTexts ?? [], [...(candFp.headingTexts ?? []), candPlainText.slice(0, 6000)]);
  const headingMissing = filterExemptMissing(rawHeadingCov.missing, 'copy');
  const headingRatio = (srcFp.headingTexts?.length ?? 0) > 0 ? (srcFp.headingTexts.length - headingMissing.length) / srcFp.headingTexts.length : 1;
  const rawCtaCov = labelCoverage(srcFp.ctaTexts ?? [], candFp.ctaTexts ?? []);
  const ctaMissing = filterExemptMissing(rawCtaCov.missing, 'copy');
  const ctaRatio = (srcFp.ctaTexts?.length ?? 0) > 0 ? (srcFp.ctaTexts.length - ctaMissing.length) / srcFp.ctaTexts.length : 1;
  const copyScore = Math.max(0, Math.min(100, Math.round((headingRatio * 0.55 + ctaRatio * 0.45) * 100)));
  if (headingMissing.length > 0 && headingRatio < 0.7) {
    rawDrifts.push({
      id: 'copy-headings-missing',
      dimension: 'copy',
      severity: headingRatio < 0.5 ? 'error' : 'warning',
      summary: `缺少源草稿的关键标题：${headingMissing.slice(0, 3).join('、')}`,
      expected: (srcFp.headingTexts ?? []).slice(0, 4).join(' / '),
      actual: (candFp.headingTexts ?? []).slice(0, 4).join(' / ') || '无标题',
    });
  }
  if (ctaMissing.length > 0 && ctaRatio < 0.65) {
    rawDrifts.push({
      id: 'copy-cta-missing',
      dimension: 'copy',
      severity: ctaRatio < 0.45 ? 'error' : 'warning',
      summary: `缺少源草稿的关键操作按钮：${ctaMissing.slice(0, 4).join('、')}`,
      expected: (srcFp.ctaTexts ?? []).slice(0, 5).join(' / '),
      actual: (candFp.ctaTexts ?? []).slice(0, 5).join(' / ') || '无按钮',
    });
  }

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

  let bordersScore = 100;
  const extraBorders = (candFp.borderLineCount ?? 0) - (srcFp.borderLineCount ?? 0);
  if ((srcFp.borderLineCount ?? 0) <= 3 && (candFp.borderLineCount ?? 0) >= (srcFp.borderLineCount ?? 0) + 5) {
    bordersScore -= 45;
    rawDrifts.push({
      id: 'borders-divider-regression',
      dimension: 'borders',
      severity: 'error',
      summary: `源草稿为低边框/无横线结构（${srcFp.borderLineCount} 处），候选画面新增了 ${extraBorders} 处显式分割线或边线`,
      expected: `<= ${(srcFp.borderLineCount ?? 0) + 2} 处显式分割线`,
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

  let visualScore;
  if (typeof opts.visualSimilarity === 'number' && Number.isFinite(opts.visualSimilarity)) {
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

  const unexplainedDrifts = [];
  for (const drift of rawDrifts) {
    // 带 exemptLabels 的声明已在上方精确过滤对应文案，不得打包豁免同维度的其他真实缺失项
    const covered = scopedDeviations.some(
      d =>
        !(Array.isArray(d.exemptLabels) && d.exemptLabels.length > 0) &&
        ((d.driftId && (d.driftId === drift.id || (screenId && d.driftId === `${screenId}:${drift.id}`))) ||
          (!d.driftId && d.dimension === drift.dimension)),
    );
    if (!covered) unexplainedDrifts.push(drift);
  }

  const unexplainedDims = new Set(unexplainedDrifts.map(d => d.dimension));
  const fullyDeclaredDim = dim =>
    !unexplainedDims.has(dim) && scopedDeviations.some(d => d.dimension === dim && !(Array.isArray(d.exemptLabels) && d.exemptLabels.length > 0));
  const effStructure = fullyDeclaredDim('layout') ? Math.max(structureScore, 85) : structureScore;
  const effCopy = fullyDeclaredDim('copy') ? Math.max(copyScore, 85) : copyScore;
  const effPalette = fullyDeclaredDim('palette') ? Math.max(paletteScore, 85) : paletteScore;
  const effBorders = fullyDeclaredDim('borders') ? Math.max(bordersScore, 85) : bordersScore;
  const effVisual = visualScore === undefined ? undefined : fullyDeclaredDim('visual') ? Math.max(visualScore, 85) : visualScore;

  const overallScore =
    effVisual !== undefined
      ? Math.round(effStructure * 0.2 + effCopy * 0.2 + effPalette * 0.2 + effBorders * 0.15 + effVisual * 0.25)
      : Math.round(effStructure * 0.28 + effCopy * 0.28 + effPalette * 0.24 + effBorders * 0.2);

  const blockingCount = unexplainedDrifts.filter(d => d.severity === 'error').length;
  const passed = overallScore >= minScore && blockingCount === 0;
  const hasEffectiveLift =
    effStructure !== structureScore ||
    effCopy !== copyScore ||
    effPalette !== paletteScore ||
    effBorders !== bordersScore ||
    (effVisual !== undefined && effVisual !== visualScore);
  return {
    status: passed ? 'passed' : 'failed',
    overallScore,
    scores: {
      structure: structureScore,
      copy: copyScore,
      palette: paletteScore,
      borders: bordersScore,
      ...(visualScore !== undefined ? { visual: visualScore } : {}),
    },
    ...(hasEffectiveLift
      ? {
          effectiveScores: {
            structure: effStructure,
            copy: effCopy,
            palette: effPalette,
            borders: effBorders,
            ...(effVisual !== undefined ? { visual: effVisual } : {}),
          },
        }
      : {}),
    unexplainedDrifts,
  };
}

function callCdsCli(args, opts = {}) {
  const toolsDir = path.dirname(fileURLToPath(import.meta.url));
  const cliPath = process.env.CDS_DESIGN_CLI ?? path.join(toolsDir, '..', '..', 'cli', 'cdscli.py');
  const python = process.env.CDSCLI_PYTHON ?? (process.platform === 'win32' ? 'python' : 'python3');
  const extraProject =
    typeof manifest.project === 'string' && manifest.project.trim() && !args.includes('--project')
      ? ['--project', manifest.project.trim()]
      : [];
  const cliArgs = [
    '-I', '-X', 'utf8', cliPath,
    ...(argv.includes('--workspace-credential') ? ['--workspace-credential'] : []),
    ...args,
    ...extraProject,
  ];
  // 优先在 --checkout 或包含 .cds 凭据的工作目录执行，避免 --dir 在外部沙箱目录时丢失 .cds 绑定
  const checkoutOpt = opt('checkout');
  const cliCwd = checkoutOpt
    ? path.resolve(checkoutOpt)
    : existsSync(path.join(root, '.cds'))
      ? root
      : process.cwd();
  const res = spawnSync(python, cliArgs, { cwd: cliCwd, encoding: 'utf8', maxBuffer: 1 << 26 });
  if (res.status !== 0) {
    const errMsg = `执行 cdscli ${args.join(' ')} 失败（退出码 ${res.status}）：${(res.stderr || res.stdout || '').trim()}`;
    if (opts.throwOnError) throw new Error(errMsg);
    fail(errMsg);
  }
  const parsed = JSON.parse(res.stdout);
  return parsed?.data ?? parsed;
}

function parsePulledHandoffPayload(rawPayload, fallbackBoardId, fallbackHandoff) {
  let inner = rawPayload;
  if (rawPayload && typeof rawPayload.content === 'string') {
    if (rawPayload.format === 'handoff' || rawPayload.content.trim().startsWith('{')) {
      try {
        inner = JSON.parse(rawPayload.content);
      } catch {
        inner = rawPayload;
      }
    }
  }
  if (inner?.sourceAnchor?.fingerprint) {
    return {
      anchor: inner.sourceAnchor,
      sourceHtml: inner?.frame?.html,
      width: inner?.frame?.width ?? inner.sourceAnchor.fingerprint?.viewport?.width,
      height: inner?.frame?.height ?? inner.sourceAnchor.fingerprint?.viewport?.height,
    };
  }
  if (inner?.frame?.html) {
    const fp = extractStaticFingerprint(inner.frame.html, inner.frame);
    return {
      anchor: {
        policy: 'anchor-v1',
        boardId: inner.boardId ?? String(fallbackBoardId),
        sheetId: inner.sheetId ?? 'sheet-1',
        frameId: inner.frame.id ?? inner.frame.code,
        frameCode: inner.frame.code ?? 'frame',
        frameTitle: inner.frame.title ?? inner.frame.code ?? '源画框',
        boardRevision: inner.boardRevision ?? 1,
        handoffRevision: inner.revision ?? (fallbackHandoff ? Number(fallbackHandoff) : 0),
        capturedAt: new Date().toISOString(),
        htmlSha256: fp.htmlSha256,
        fingerprint: fp,
      },
      sourceHtml: inner.frame.html,
      width: inner.frame.width,
      height: inner.frame.height,
    };
  }
  return null;
}

function resolveFrameHtml(boardId, sheetId, frame) {
  if (typeof frame?.html === 'string' && frame.html.trim()) return frame.html;
  // 内置 template 画框未内联 html 字段时，通过 draft pull --frame 获取服务端 resolveBoardFrameSrcDoc 渲染后的 HTML
  const code = frame?.code || frame?.id;
  if (!code) return undefined;
  try {
    const exported = callCdsCli([
      'design', 'draft', 'pull', String(boardId),
      '--frame', String(code),
      ...(sheetId ? ['--sheet', String(sheetId)] : []),
    ]);
    const content = typeof exported?.content === 'string' ? exported.content : '';
    if (content && /<html\b|<!doctype\b/i.test(content)) return content;
  } catch { /* 回退 */ }
  return undefined;
}

function resolveSources() {
  const anchorFile = opt('anchor-file');
  if (anchorFile) {
    const parsed = readJsonFile(path.resolve(anchorFile));
    if (Array.isArray(parsed?.pairs) && parsed.pairs.length > 0) {
      const mergedPairs = parsed.pairs.map(p => {
        const sid = p?.screen?.id ?? p?.screenId;
        const manifestScreen = sid ? (manifest.screens ?? []).find(s => s.id === sid) : undefined;
        return manifestScreen ? { ...p, screen: { ...manifestScreen, ...(p.screen ?? {}) } } : p;
      });
      return {
        boardId: parsed.boardId ?? mergedPairs[0].boardId ?? 'BRD-LOCAL',
        sheetId: parsed.sheetId,
        handoffRevision: parsed.handoffRevision ?? 0,
        primaryAnchor: parsed.primaryAnchor ?? parsed.sourceAnchor ?? mergedPairs[0].anchor,
        pairs: mergedPairs,
      };
    }
    const anchor = parsed?.sourceAnchor?.fingerprint
      ? parsed.sourceAnchor
      : parsed?.fingerprint && parsed?.boardId
        ? parsed
        : parsed?.frame?.html && parsed?.boardId
          ? {
              policy: 'anchor-v1',
              boardId: parsed.boardId,
              sheetId: parsed.sheetId ?? 'sheet-1',
              frameId: parsed.frame.id ?? parsed.frame.code,
              frameCode: parsed.frame.code ?? 'frame',
              frameTitle: parsed.frame.title ?? parsed.frame.code ?? '源画框',
              boardRevision: parsed.boardRevision ?? 1,
              handoffRevision: parsed.revision ?? 0,
              capturedAt: new Date().toISOString(),
              htmlSha256: htmlDigest(parsed.frame.html),
              fingerprint: extractStaticFingerprint(parsed.frame.html, parsed.frame),
            }
          : null;
    if (!anchor) fail(`无法从 ${anchorFile} 解析有效 sourceAnchor`);
    return {
      boardId: anchor.boardId,
      sheetId: anchor.sheetId,
      handoffRevision: anchor.handoffRevision ?? 0,
      primaryAnchor: anchor,
      pairs: [{ screen: (manifest.screens ?? [])[0], frameCode: anchor.frameCode, frameTitle: anchor.frameTitle, anchor, sourceHtml: parsed?.frame?.html ?? parsed?.sourceHtml }],
    };
  }

  const boardId = opt('board') ?? manifest.sourceAnchor?.boardId ?? manifest.sourceBoard ?? manifest.sourceFrames?.[0]?.boardId;
  const sheetId = opt('sheet') ?? manifest.sourceSheet ?? manifest.sourceAnchor?.sheetId ?? manifest.sourceFrames?.[0]?.sheetId;
  const handoff = opt('handoff') ?? manifest.sourceHandoff ?? manifest.sourceAnchor?.handoffRevision;

  // 若存在冻结 handoff 编号且关联草稿，先拉取不可变冻结快照作为权威主锚点（防止草稿后续编辑或首屏非胜出帧导致 G-15 哈希不匹配）
  let frozenPrimary = null;
  if (boardId && handoff && Number(handoff) > 0) {
    try {
      const pulledHandoff = callCdsCli(['design', 'draft', 'pull', String(boardId), '--handoff', String(handoff)]);
      frozenPrimary = parsePulledHandoffPayload(pulledHandoff, boardId, handoff);
    } catch {
      frozenPrimary = null;
    }
  }
  const primaryFromManifest = manifest.sourceAnchor?.fingerprint && manifest.sourceAnchor?.boardId ? manifest.sourceAnchor : null;

  // Multi-screen sourceFrames[] in design.json
  if (Array.isArray(manifest.sourceFrames) && manifest.sourceFrames.length > 0 && boardId) {
    const boardData = callCdsCli(['design', 'draft', 'show', String(boardId), ...(sheetId ? ['--sheet', String(sheetId)] : [])]);
    const board = boardData?.board ?? boardData;
    const frames = Array.isArray(board?.frames) ? board.frames : [];
    const pairs = [];
    for (const mapping of manifest.sourceFrames) {
      const screen = (manifest.screens ?? []).find(s => s.id === mapping.screenId) ?? { id: mapping.screenId, name: mapping.screenId, route: '#/', viewport: 'desktop', themes: ['light'] };
      const sel = String(mapping.frameCode ?? '').trim().toLowerCase();
      // 若该映射正是已冻结的胜出画框，优先沿用冻结快照 HTML 与锚点，不受草稿后续编辑污染
      if (frozenPrimary && String(frozenPrimary.anchor.frameCode ?? '').trim().toLowerCase() === sel) {
        pairs.push({
          screen,
          frameCode: frozenPrimary.anchor.frameCode,
          frameTitle: frozenPrimary.anchor.frameTitle,
          anchor: frozenPrimary.anchor,
          sourceHtml: frozenPrimary.sourceHtml,
          width: frozenPrimary.width,
          height: frozenPrimary.height,
        });
        continue;
      }
      const frame = frames.find(f => String(f.code ?? '').toLowerCase() === sel || String(f.id ?? '').toLowerCase() === sel);
      const frameHtml = resolveFrameHtml(boardId, sheetId, frame);
      if (!frame || !frameHtml) fail(`草稿 ${boardId} 中未找到映射画框 ${mapping.frameCode}`);
      const fp = extractStaticFingerprint(frameHtml, { width: frame.width, height: frame.height, title: frame.title });
      const anchor = {
        policy: 'anchor-v1',
        boardId: String(boardId),
        sheetId: sheetId ?? board.activeSheetId ?? 'sheet-1',
        frameId: frame.id ?? frame.code,
        frameCode: frame.code,
        frameTitle: frame.title ?? frame.code,
        boardRevision: board.revision ?? 1,
        handoffRevision: 0,
        capturedAt: board.updatedAt ?? new Date().toISOString(),
        htmlSha256: fp.htmlSha256,
        fingerprint: fp,
      };
      pairs.push({ screen, frameCode: frame.code, frameTitle: frame.title, anchor, sourceHtml: frameHtml, width: frame.width, height: frame.height });
    }
    const primaryAnchor = frozenPrimary?.anchor ?? primaryFromManifest ?? pairs[0].anchor;
    return {
      boardId: String(boardId),
      sheetId: primaryAnchor.sheetId ?? sheetId,
      handoffRevision: primaryAnchor.handoffRevision ?? (handoff ? Number(handoff) : 0),
      primaryAnchor,
      pairs,
    };
  }

  if (frozenPrimary) {
    return {
      boardId: frozenPrimary.anchor.boardId,
      sheetId: frozenPrimary.anchor.sheetId,
      handoffRevision: frozenPrimary.anchor.handoffRevision ?? Number(handoff),
      primaryAnchor: frozenPrimary.anchor,
      pairs: [{
        screen: (manifest.screens ?? [])[0],
        frameCode: frozenPrimary.anchor.frameCode,
        frameTitle: frozenPrimary.anchor.frameTitle,
        anchor: frozenPrimary.anchor,
        sourceHtml: frozenPrimary.sourceHtml,
        width: frozenPrimary.width,
        height: frozenPrimary.height,
      }],
    };
  }

  if (primaryFromManifest) {
    let sourceHtml;
    if (argv.includes('--workspace-credential') && primaryFromManifest.boardId) {
      try {
        const showRes = callCdsCli(['design', 'draft', 'show', String(primaryFromManifest.boardId), ...(primaryFromManifest.sheetId ? ['--sheet', String(primaryFromManifest.sheetId)] : [])]);
        const board = showRes?.board ?? showRes;
        const sel = String(primaryFromManifest.frameCode ?? '').trim().toLowerCase();
        const hit = (board?.frames ?? []).find(f => String(f.code ?? '').toLowerCase() === sel || String(f.id ?? '').toLowerCase() === sel);
        if (hit?.html && htmlDigest(hit.html) === primaryFromManifest.htmlSha256) {
          sourceHtml = hit.html;
        }
      } catch { /* 无网络或离线环境回退静态对比 */ }
    }
    return {
      boardId: primaryFromManifest.boardId,
      sheetId: primaryFromManifest.sheetId,
      handoffRevision: primaryFromManifest.handoffRevision ?? 0,
      primaryAnchor: primaryFromManifest,
      pairs: [{ screen: (manifest.screens ?? [])[0], frameCode: primaryFromManifest.frameCode, frameTitle: primaryFromManifest.frameTitle, anchor: primaryFromManifest, sourceHtml }],
    };
  }

  if (!boardId) fail('请提供 --board <BRD-XXXX>、--anchor-file <json> 或在 design.json 中声明 sourceAnchor / sourceBoard / sourceFrames');
  const frameCode = opt('frame') ?? manifest.sourceFrame ?? manifest.sourceAnchor?.frameCode;
  if (handoff && Number(handoff) > 0) {
    const pulled = callCdsCli(['design', 'draft', 'pull', String(boardId), '--handoff', String(handoff)]);
    const parsedHandoff = parsePulledHandoffPayload(pulled, boardId, handoff);
    if (!parsedHandoff) fail(`拉取源草稿 ${boardId} 冻结快照 R${handoff} 未返回可用画框 HTML`);
    return {
      boardId: parsedHandoff.anchor.boardId,
      sheetId: parsedHandoff.anchor.sheetId,
      handoffRevision: parsedHandoff.anchor.handoffRevision ?? Number(handoff),
      primaryAnchor: parsedHandoff.anchor,
      pairs: [{ screen: (manifest.screens ?? [])[0], frameCode: parsedHandoff.anchor.frameCode, frameTitle: parsedHandoff.anchor.frameTitle, anchor: parsedHandoff.anchor, sourceHtml: parsedHandoff.sourceHtml, width: parsedHandoff.width, height: parsedHandoff.height }],
    };
  }
  const boardData = callCdsCli(['design', 'draft', 'show', String(boardId), ...(sheetId ? ['--sheet', String(sheetId)] : [])]);
  const board = boardData?.board ?? boardData;
  const frames = Array.isArray(board?.frames) ? board.frames : [];
  const sel = String(frameCode ?? '').trim().toLowerCase();
  const target = (sel ? frames.find(f => String(f.code ?? '').toLowerCase() === sel || String(f.id ?? '').toLowerCase() === sel) : null)
    ?? frames.find(f => f.id === board?.winnerFrameId)
    ?? frames[0];
  const targetHtml = resolveFrameHtml(boardId, sheetId, target);
  if (!target || !targetHtml) fail(`草稿 ${boardId} 中未找到匹配画框 HTML`);
  const fp = extractStaticFingerprint(targetHtml, target);
  const anchor = {
    policy: 'anchor-v1',
    boardId: String(boardId),
    sheetId: sheetId ?? board?.activeSheetId ?? 'sheet-1',
    frameId: target.id ?? target.code,
    frameCode: target.code ?? 'frame',
    frameTitle: target.title ?? target.code ?? '源画框',
    boardRevision: board?.revision ?? 1,
    handoffRevision: 0,
    capturedAt: board?.updatedAt ?? new Date().toISOString(),
    htmlSha256: fp.htmlSha256,
    fingerprint: fp,
  };
  return {
    boardId: anchor.boardId,
    sheetId: anchor.sheetId,
    handoffRevision: 0,
    primaryAnchor: anchor,
    pairs: [{ screen: (manifest.screens ?? [])[0], frameCode: anchor.frameCode, frameTitle: anchor.frameTitle, anchor, sourceHtml: targetHtml, width: target.width, height: target.height }],
  };
}

async function extractLiveDomFingerprint(page, width, height, fallbackTitle) {
  const live = await page.evaluate(({ fallbackTitle }) => {
    const isVisible = el => {
      const s = getComputedStyle(el);
      if (s.display === 'none' || s.visibility === 'hidden' || parseFloat(s.opacity) === 0) return false;
      const r = el.getBoundingClientRect();
      return r.width > 2 && r.height > 2;
    };
    const cleanText = el => (el.innerText || el.textContent || '').replace(/\s+/g, ' ').trim();
    const dedup = (els, limit, maxLen) => {
      const out = [];
      const seen = new Set();
      for (const el of els) {
        if (!isVisible(el)) continue;
        const txt = cleanText(el).slice(0, maxLen);
        if (!txt || txt.length < 2) continue;
        const key = txt.toLowerCase().replace(/\s+/g, '');
        if (seen.has(key)) continue;
        seen.add(key);
        out.push(txt);
        if (out.length >= limit) break;
      }
      return out;
    };

    const headingTexts = dedup([...document.querySelectorAll('h1, h2, h3, [role="heading"]')], 16, 64);
    if (!headingTexts.length && fallbackTitle) headingTexts.push(fallbackTitle);
    // 优先采集显式按钮、<summary> 与带按钮类链接，再补充其余非侧栏操作链接，防止多链接页把真实按钮挤出上限
    const primaryCtaEls = [...document.querySelectorAll('button, summary, a[class*="btn"], a[class*="cta"], [role="button"]')];
    const secondaryLinkEls = [...document.querySelectorAll('a[class*="link"], a[href]')].filter(el => !el.closest('aside, nav'));
    const ctaTexts = dedup([...primaryCtaEls, ...secondaryLinkEls], 48, 40);

    const vw = window.innerWidth;
    const vh = window.innerHeight;
    // 严格锁定左侧主导航栏，避免把右侧详情抽屉 <aside> 按钮或页内 tab <nav> 混入导航清单
    const leftSidebars = [...document.querySelectorAll('aside, nav')].filter(el => {
      if (!isVisible(el)) return false;
      const r = el.getBoundingClientRect();
      return r.left < 100 && r.width <= 360 && r.height >= vh * 0.45;
    });
    let navEls = [];
    if (leftSidebars.length > 0) {
      for (const sb of leftSidebars) {
        navEls.push(...sb.querySelectorAll('a, button, [role="menuitem"]'));
      }
    } else {
      const topNav = [...document.querySelectorAll('header nav, nav')].find(isVisible);
      if (topNav) navEls = [...topNav.querySelectorAll('a, button, [role="menuitem"]')];
    }
    const navItems = dedup(navEls, 24, 32);

    // Detect unexpected full-screen dark backdrop scrim blocking page content
    let hasBackdropScrim = false;
    for (const el of document.querySelectorAll('div, section, aside')) {
      const s = getComputedStyle(el);
      if (s.position !== 'fixed' || s.display === 'none' || s.visibility === 'hidden') continue;
      const r = el.getBoundingClientRect();
      if (r.width < vw * 0.55 || r.height < vh * 0.55) continue;
      const m = s.backgroundColor.match(/rgba?\(\s*(\d+)\s*,\s*(\d+)\s*,\s*(\d+)(?:\s*,\s*([\d.]+))?\s*\)/i);
      if (!m) continue;
      const alpha = m[4] === undefined ? 1 : parseFloat(m[4]);
      const avg = (Number(m[1]) + Number(m[2]) + Number(m[3])) / 3;
      if (alpha >= 0.14 && alpha < 0.98 && avg < 80 && el.children.length <= 2) {
        hasBackdropScrim = true;
        break;
      }
    }

    // 原生控件颜色随浏览器、主题和禁用状态变化。在隔离的样式树里取同环境基准，
    // 取完即移除，避免探针进入后续布局统计和截图。
    const nativeButtons = new Set();
    const buttons = [...document.querySelectorAll('button')].filter(isVisible);
    if (buttons.length) {
      const surface = s => [s.appearance, s.backgroundColor, s.backgroundImage, s.borderTopStyle,
        s.borderTopWidth, s.borderTopColor, s.borderRadius, s.boxShadow].join('|');
      const host = document.createElement('div');
      host.style.cssText = 'position:fixed;visibility:hidden;pointer-events:none';
      const probe = document.createElement('button');
      probe.type = 'button';
      host.attachShadow({ mode: 'closed' }).append(probe);
      const defaults = new Map();
      document.documentElement.append(host);
      try {
        for (const btn of buttons) {
          const s = getComputedStyle(btn);
          const disabled = btn.matches(':disabled');
          const key = s.colorScheme + ':' + disabled;
          if (!defaults.has(key)) {
            probe.style.colorScheme = s.colorScheme;
            probe.disabled = disabled;
            defaults.set(key, surface(getComputedStyle(probe)));
          }
          if (surface(s) === defaults.get(key)) nativeButtons.add(btn);
        }
      } finally {
        host.remove();
      }
    }

    // 检测未清除浏览器默认黑色三角标记的 <details><summary>
    let nativeDetailsCount = 0;
    for (const sum of document.querySelectorAll('details > summary')) {
      if (!isVisible(sum)) continue;
      const s = getComputedStyle(sum);
      if (s.display === 'list-item' && s.listStyleType !== 'none') nativeDetailsCount += 1;
    }

    const horizontalOverflowPx = Math.max(0, Math.round(document.documentElement.scrollWidth - window.innerWidth));

    // 反向冗余控件检测前置：先用单一判据全量识别当前视口底部的厚重固定/底部吸附操作条
    // （覆盖 footer/nav/div/section/aside，兼容透明外定位壳 + 有底色内层条，排除首屏外与 top-sticky 元素）
    const sidebarSet = new Set(leftSidebars);
    const insideSidebar = el => {
      for (const sb of sidebarSet) {
        if (sb.contains(el)) return true;
      }
      return false;
    };
    const isCdsFloatingWidget = el => Boolean(
      el.closest('[data-cds-preview-widget], [id*="cds-preview"]')
      || /CDS[，, ]/i.test(el.getAttribute('aria-label') || ''),
    );
    const hasOpaqueBg = el => {
      const bg = getComputedStyle(el).backgroundColor;
      return Boolean(bg && bg !== 'rgba(0, 0, 0, 0)' && bg !== 'transparent');
    };
    const countedBottomBars = [];
    for (const el of document.querySelectorAll('footer, nav, div, section, aside')) {
      if (insideSidebar(el) || isCdsFloatingWidget(el)) continue;
      if (countedBottomBars.some(parent => parent.contains(el))) continue;
      const s = getComputedStyle(el);
      if (s.position !== 'fixed' && s.position !== 'sticky') continue;
      if (!isVisible(el)) continue;
      if (s.position === 'sticky') {
        const bottomPx = Number.parseFloat(s.bottom);
        if (s.bottom === 'auto' || Number.isNaN(bottomPx) || bottomPx > 48) continue;
      }
      const r = el.getBoundingClientRect();
      if (r.width < vw * 0.45 || r.height < 36 || r.height > 140) continue;
      if (r.bottom < vh - 28 || r.bottom > vh + 24 || r.top < vh * 0.55 || r.top >= vh) continue;
      const hasInteractive = el.querySelector('button, a[href], input, select') !== null;
      if (!hasInteractive) continue;
      const hasVisibleBg = hasOpaqueBg(el) || [...el.querySelectorAll('*')].some(child => {
        if (!isVisible(child) || !hasOpaqueBg(child)) return false;
        const cr = child.getBoundingClientRect();
        return cr.width >= vw * 0.45 && cr.height >= 32;
      });
      if (hasVisibleBg) {
        countedBottomBars.push(el);
      }
    }
    const heavyBottomBarCount = countedBottomBars.length;
    const isInBottomBar = el => countedBottomBars.some(bar => bar.contains(el));

    // 反向冗余控件检测 1：统计主内容区（排除左侧导航栏、数据行内编辑器、吸底条与 CDS 预览控件）的筛选/切换控件数量，
    // 采用无障碍中立口径与祖先去重，确保原型使用 button/a/span/div/li/label 与实现使用 role="tab"/button 计数完全对称
    const filterRoot = [...document.querySelectorAll('main')].find(isVisible) ?? document.body;
    const isInDataRows = el => Boolean(el.closest('table, tbody, tr, [role="grid"], [role="row"]'));
    const seenFilterEls = new Set();
    let mainFilterControlCount = 0;
    const addFilterEl = el => {
      if (!isVisible(el) || insideSidebar(el) || isCdsFloatingWidget(el) || isInDataRows(el) || isInBottomBar(el) || seenFilterEls.has(el)) return;
      for (const prev of seenFilterEls) {
        if (prev.contains(el) || el.contains(prev)) return;
      }
      seenFilterEls.add(el);
      mainFilterControlCount += 1;
    };
    for (const el of filterRoot.querySelectorAll('select, input[type="search"], [role="combobox"]')) {
      addFilterEl(el);
    }
    for (const inp of filterRoot.querySelectorAll('input[type="text"], input:not([type])')) {
      const ph = (inp.getAttribute('placeholder') || '') + ' ' + (inp.getAttribute('aria-label') || '');
      if (/搜|筛|过滤|查找|search|filter/i.test(ph)) addFilterEl(inp);
    }
    for (const el of filterRoot.querySelectorAll('button, [role="tab"]')) {
      if (!isVisible(el) || insideSidebar(el) || isCdsFloatingWidget(el) || isInDataRows(el) || isInBottomBar(el)) continue;
      const r = el.getBoundingClientRect();
      if (r.width > 260 || r.height > 56) continue;
      const inToolbarOrTabs = Boolean(el.closest('[role="tablist"], [role="toolbar"], [class*="filter"], [class*="toolbar"], [class*="tabs"], [class*="seg"]'));
      if (inToolbarOrTabs || r.top <= 280) {
        addFilterEl(el);
      }
    }
    // 兼容原型里用 div / li / label / span / a 直接画出的无 button/ARIA 页签与分段项（祖先去重防止外层与内层标签重复计数）
    for (const el of filterRoot.querySelectorAll('[role="tablist"] > *, [class*="tabs"] > *, [class*="seg"] > *')) {
      if (seenFilterEls.has(el) || !isVisible(el) || insideSidebar(el) || isCdsFloatingWidget(el) || isInDataRows(el) || isInBottomBar(el)) continue;
      if (el.querySelector('button, [role="tab"], select, input[type="search"], [role="combobox"]')) continue;
      const r = el.getBoundingClientRect();
      if (r.width < 16 || r.width > 260 || r.height < 16 || r.height > 56) continue;
      if (!cleanText(el)) continue;
      addFilterEl(el);
    }

    // 表格单元格局部硬裁切检测：全量扫描所有可见表格单元格及其内部承担裁切的包裹容器（按单元格去重计数），
    // 显式放行 text-overflow: ellipsis 与纯图形头像容器，仅检出无省略号硬裁切文本及越界动作按钮
    let clippedCellCount = 0;
    const clippedCellSamples = [];
    for (const cell of document.querySelectorAll('th, td, [role="columnheader"], [role="cell"]')) {
      if (!isVisible(cell)) continue;
      let clipped = false;
      const candidates = [cell, ...cell.querySelectorAll('div, span, p, a, button')];
      for (const box of candidates) {
        if (!isVisible(box)) continue;
        const s = getComputedStyle(box);
        if (s.overflowX === 'auto' || s.overflowX === 'scroll') continue;
        const clipBox = s.overflowX === 'hidden' || s.overflowX === 'clip';
        if (!clipBox) continue;
        if (s.textOverflow !== 'ellipsis' && box.clientWidth > 1 && (box.scrollWidth - box.clientWidth) > 3 && cleanText(box).length > 0) {
          clipped = true;
          break;
        }
        const boxRect = box.getBoundingClientRect();
        const actionSelector = s.textOverflow === 'ellipsis' ? 'button' : 'button, a[href]';
        for (const action of box.querySelectorAll(actionSelector)) {
          if (!isVisible(action) || cleanText(action).length === 0) continue;
          const ar = action.getBoundingClientRect();
          if (ar.right > boxRect.right + 2 || ar.left < boxRect.left - 2) {
            clipped = true;
            break;
          }
        }
        if (clipped) break;
      }
      if (clipped) {
        clippedCellCount += 1;
        if (clippedCellSamples.length < 4) {
          const sample = cleanText(cell).slice(0, 24);
          if (sample) clippedCellSamples.push(sample);
        }
      }
    }
    const plainBody = (document.body.innerText || '').replace(/\s+/g, ' ').trim();
    const rawLeakMatch = /(?:```(?:json|html|ts|js)|\bsk-[A-Za-z0-9]{16,}\b|\bBearer\s+[A-Za-z0-9._-]{16,}\b|\{"[a-zA-Z0-9_]+":)/i.exec(plainBody);
    const regions = {
      header: Boolean([...document.querySelectorAll('header')].find(isVisible)),
      tabs: Boolean([...document.querySelectorAll('[role="tablist"], [role="tab"], nav')].find(isVisible)),
      main: Boolean([...document.querySelectorAll('main')].find(isVisible)),
      overlay: hasBackdropScrim || Boolean([...document.querySelectorAll('[role="dialog"], aside[class*="drawer"]')].find(isVisible)),
      footer: Boolean([...document.querySelectorAll('footer, [class*="foot"]')].find(isVisible)),
    };

    // 检测重复柱状图柱条密度（兼容 div 柱状图与 svg rect 柱状图）
    let chartBarCount = 0;
    for (const el of [...document.querySelectorAll('div, section, svg')].slice(0, 240)) {
      if (!isVisible(el)) continue;
      if (el.tagName.toLowerCase() === 'svg') {
        const rects = [...el.querySelectorAll('rect')].filter(r => {
          const b = r.getBoundingClientRect();
          return b.width >= 3 && b.width <= 80 && b.height >= 4;
        });
        if (rects.length >= 6) chartBarCount = Math.max(chartBarCount, rects.length);
        continue;
      }
      const s = getComputedStyle(el);
      if (s.display !== 'flex' && s.display !== 'grid') continue;
      const kids = [...el.children].filter(k => {
        if (!isVisible(k)) return false;
        const r = k.getBoundingClientRect();
        return r.width >= 4 && r.width <= 80 && r.height >= 8 && cleanText(k).length <= 8;
      });
      if (kids.length >= 8) {
        const widths = kids.map(k => Math.round(k.getBoundingClientRect().width));
        const uniform = Math.max(...widths) - Math.min(...widths) <= 6;
        const hasStyledBars = kids.some(k => {
          const ks = getComputedStyle(k);
          if (ks.backgroundColor && ks.backgroundColor !== 'rgba(0, 0, 0, 0)') return true;
          return [...k.children].some(c => getComputedStyle(c).backgroundColor !== 'rgba(0, 0, 0, 0)');
        });
        if (uniform && hasStyledBars) {
          chartBarCount = Math.max(chartBarCount, kids.length);
        }
      }
    }

    // Count visible explicit border lines (hr + thin divider lines)
    let borderLineCount = [...document.querySelectorAll('hr')].filter(isVisible).length;
    const sampleEls = [...document.querySelectorAll('header, section, article, aside, main > div, tr, li')].slice(0, 140);
    for (const el of sampleEls) {
      if (!isVisible(el)) continue;
      const s = getComputedStyle(el);
      for (const side of ['borderTopWidth', 'borderBottomWidth', 'borderLeftWidth', 'borderRightWidth']) {
        const w = parseFloat(s[side]);
        const c = s[side.replace('Width', 'Color')];
        if (w >= 0.5 && w <= 3 && c && c !== 'rgba(0, 0, 0, 0)' && c !== 'transparent') {
          borderLineCount += 1;
          break;
        }
      }
    }

    const bodyStyle = getComputedStyle(document.body);
    const htmlStyle = getComputedStyle(document.documentElement);
    const bgRaw = bodyStyle.backgroundColor !== 'rgba(0, 0, 0, 0)' ? bodyStyle.backgroundColor : htmlStyle.backgroundColor;

    // 主强调色提取：同时支持 <button> 与 <a class="...is-primary..."> 等 React Router Link CTA；
    // 排除禁用态与非交互容器，优先级：显式高饱和 primary > 显式纯黑/深灰 primary（仅限显式 primary 语义类，排除裸 submit）> 其他高饱和 CTA > 根节点 CSS 变量。
    const isEnabledCta = el => {
      if (!isVisible(el) || nativeButtons.has(el)) return false;
      if (el.disabled || el.getAttribute('aria-disabled') === 'true') return false;
      const tag = el.tagName;
      return tag === 'BUTTON' || tag === 'A' || el.getAttribute('role') === 'button';
    };
    const isOpaqueNonWhiteBg = colorStr => {
      const m = String(colorStr || '').match(/rgba?\(\s*(\d+)\s*,\s*(\d+)\s*,\s*(\d+)(?:\s*,\s*([\d.]+))?\s*\)/i);
      if (!m) return false;
      const alpha = m[4] === undefined ? 1 : parseFloat(m[4]);
      if (alpha < 0.5) return false;
      const r = Number(m[1]), g = Number(m[2]), b = Number(m[3]);
      return !(r >= 252 && g >= 252 && b >= 252);
    };
    const isChromaticBg = colorStr => {
      const m = String(colorStr || '').match(/rgba?\(\s*(\d+)\s*,\s*(\d+)\s*,\s*(\d+)(?:\s*,\s*([\d.]+))?\s*\)/i);
      if (!m) return false;
      const alpha = m[4] === undefined ? 1 : parseFloat(m[4]);
      if (alpha < 0.5) return false;
      const r = Number(m[1]), g = Number(m[2]), b = Number(m[3]);
      return Math.max(r, g, b) - Math.min(r, g, b) >= 35;
    };
    const strictPrimaryEls = [
      ...document.querySelectorAll('button[class*="primary"], a[class*="primary"], [role="button"][class*="primary"], [data-variant="primary"]'),
    ].filter(isEnabledCta);
    const submitEls = [...document.querySelectorAll('button[type="submit"]')].filter(isEnabledCta);
    let accentRaw = '';
    const chromaticStrict = strictPrimaryEls.find(el => isChromaticBg(getComputedStyle(el).backgroundColor));
    const monoStrict = !chromaticStrict ? strictPrimaryEls.find(el => isOpaqueNonWhiteBg(getComputedStyle(el).backgroundColor)) : null;
    const chromaticSubmit = !chromaticStrict && !monoStrict ? submitEls.find(el => isChromaticBg(getComputedStyle(el).backgroundColor)) : null;
    const chosenPrimary = chromaticStrict ?? monoStrict ?? chromaticSubmit;
    if (chosenPrimary) {
      accentRaw = getComputedStyle(chosenPrimary).backgroundColor;
    } else {
      const anyChromaticCta = [...document.querySelectorAll('button, a, [role="button"]')].find(
        el => isEnabledCta(el) && isChromaticBg(getComputedStyle(el).backgroundColor),
      );
      if (anyChromaticCta) {
        accentRaw = getComputedStyle(anyChromaticCta).backgroundColor;
      } else {
        for (const varName of ['--accent-fill', '--accent-primary', '--primary', '--accent', '--brand', '--cds-accent', '--dw-accent']) {
          const val = htmlStyle.getPropertyValue(varName).trim();
          if (val) {
            accentRaw = val;
            break;
          }
        }
      }
    }
    const semanticBlocks = [...document.querySelectorAll('header, nav, main, aside, section, article, footer')].filter(isVisible).length;

    let maxCols = 1;
    for (const el of [...document.querySelectorAll('main, section, div')].slice(0, 120)) {
      const s = getComputedStyle(el);
      if (s.display === 'grid' && s.gridTemplateColumns && s.gridTemplateColumns !== 'none') {
        const tracks = s.gridTemplateColumns.split(/\s+/).filter(Boolean).length;
        if (tracks >= 2 && tracks <= 12) maxCols = Math.max(maxCols, tracks);
      }
    }
    if ([...document.querySelectorAll('aside, nav')].some(isVisible) && [...document.querySelectorAll('main')].some(isVisible)) {
      maxCols = Math.max(maxCols, 2);
    }

    return {
      headingTexts,
      ctaTexts,
      navItems,
      hasBackdropScrim,
      unstyledUaButtonCount: nativeButtons.size,
      nativeDetailsCount,
      horizontalOverflowPx,
      mainFilterControlCount,
      heavyBottomBarCount,
      clippedCellCount,
      clippedCellSamples,
      rawLeakHit: rawLeakMatch ? rawLeakMatch[0].slice(0, 32) : '',
      regions,
      chartBarCount,
      borderLineCount,
      sectionCount: Math.max(1, semanticBlocks),
      columnEstimate: maxCols,
      bgRaw,
      inkRaw: bodyStyle.color,
      accentRaw,
      plainText: plainBody.slice(0, 6000),
    };
  }, { fallbackTitle });

  const bg = parseColorHex(live.bgRaw) ?? '#f7f5f0';
  const dark = relativeLuminance(bg) < 0.24;
  const ink = parseColorHex(live.inkRaw) ?? (dark ? '#f4f3ef' : '#1f1d1a');
  const accent = parseColorHex(live.accentRaw) ?? '#f26d0d';
  return {
    fingerprint: {
      viewport: { width, height },
      theme: dark ? 'dark' : 'light',
      headingTexts: live.headingTexts,
      ctaTexts: live.ctaTexts,
      ...(live.navItems.length > 0 ? { navItems: live.navItems } : {}),
      ...(live.hasBackdropScrim ? { hasBackdropScrim: true } : {}),
      unstyledUaButtonCount: live.unstyledUaButtonCount,
      nativeDetailsCount: live.nativeDetailsCount,
      horizontalOverflowPx: live.horizontalOverflowPx,
      mainFilterControlCount: live.mainFilterControlCount,
      heavyBottomBarCount: live.heavyBottomBarCount,
      clippedCellCount: live.clippedCellCount,
      ...(live.clippedCellSamples.length > 0 ? { clippedCellSamples: live.clippedCellSamples } : {}),
      chartBarCount: live.chartBarCount,
      sectionCount: live.sectionCount,
      columnEstimate: live.columnEstimate,
      borderLineCount: live.borderLineCount,
      palette: { bg, surface: bg, ink, accent, dark },
      htmlSha256: '',
    },
    liveMeta: {
      rawLeakHit: live.rawLeakHit,
      regions: live.regions,
    },
    plainText: live.plainText,
  };
}

async function computeCanvasVisualSimilarity(page, pngBufA, pngBufB) {
  const b64A = `data:image/png;base64,${pngBufA.toString('base64')}`;
  const b64B = `data:image/png;base64,${pngBufB.toString('base64')}`;
  return page.evaluate(async ([srcA, srcB]) => {
    const loadImg = src => new Promise((resolve, reject) => {
      const img = new Image();
      img.onload = () => resolve(img);
      img.onerror = reject;
      img.src = src;
    });
    const [imgA, imgB] = await Promise.all([loadImg(srcA), loadImg(srcB)]);
    const W = 480;
    const H = 300;
    const draw = img => {
      const c = document.createElement('canvas');
      c.width = W;
      c.height = H;
      const ctx = c.getContext('2d');
      ctx.drawImage(img, 0, 0, W, H);
      return ctx.getImageData(0, 0, W, H).data;
    };
    const dA = draw(imgA);
    const dB = draw(imgB);
    let totalDiff = 0;
    let changedPixels = 0;
    const pixels = W * H;
    for (let i = 0; i < dA.length; i += 4) {
      const dr = Math.abs(dA[i] - dB[i]);
      const dg = Math.abs(dA[i + 1] - dB[i + 1]);
      const db = Math.abs(dA[i + 2] - dB[i + 2]);
      totalDiff += (dr + dg + db) / (3 * 255);
      if (Math.max(dr, dg, db) > 24) changedPixels += 1;
    }
    const globalSim = (1 - totalDiff / pixels) * 100;
    const unchangedPct = (1 - changedPixels / pixels) * 100;
    return Math.max(0, Math.min(100, Math.round(globalSim * 0.55 + unchangedPct * 0.45)));
  }, [b64A, b64B]);
}

function contrastRatioHex(hexA, hexB) {
  const l1 = relativeLuminance(hexA);
  const l2 = relativeLuminance(hexB);
  const hi = Math.max(l1, l2);
  const lo = Math.min(l1, l2);
  return Math.round(((hi + 0.05) / (lo + 0.05)) * 10) / 10;
}

// 基于真实 Chromium DOM 与像素实测生成严格符合服务端 parseVisualChecks({ status, evidence }) 的 V-01..V-10 对象；
// 诚实原则：仅将本轮真机实际测量过的检查项标为 passed/failed，未执行专门测试的项一律保持 missing。
function buildVisualChecksFromRealCapture({ screen, slot, width, height, candFp, liveMeta, evaluated }) {
  const r = liveMeta?.regions ?? {};
  const blocking = (evaluated.unexplainedDrifts ?? []).filter(d => d.severity === 'error');
  const scrimErr = blocking.some(d => d.id === 'layout-unexpected-scrim');
  const navErr = blocking.some(d => d.id === 'nav-items-missing');
  const overflowPx = candFp.horizontalOverflowPx ?? 0;
  const visualSim = evaluated.scores?.visual ?? 0;
  const contrast = contrastRatioHex(candFp.palette.bg, candFp.palette.ink);
  const isDark = slot.endsWith('-dark');
  const isPhone = slot.startsWith('phone-');
  return {
    'V-01': {
      status: !navErr && !scrimErr && visualSim >= 80 ? 'passed' : 'failed',
      evidence: `实拍 ${width}x${height}：页头${r.header ? '存在' : '无'}、标签${r.tabs ? '存在' : '无'}、主体${r.main ? '存在' : '无'}、浮层${r.overlay ? '存在' : '无'}、底部${r.footer ? '存在' : '无'}，像素相似度 ${visualSim}%，导航与结构得分 ${evaluated.scores.structure}%。`,
    },
    'V-02': {
      status: (candFp.unstyledUaButtonCount ?? 0) > 0 ? 'failed' : 'missing',
      evidence: (candFp.unstyledUaButtonCount ?? 0) > 0
        ? `实拍检出 ${candFp.unstyledUaButtonCount} 个未样式化浏览器原生按钮，需修复样式后重测同行控件对齐。`
        : `实拍检出 0 个未样式化原生按钮，但本轮尚未逐行测量同行控件顶底边 <= 1px 对齐，暂标缺证据。`,
    },
    'V-03': {
      status: !scrimErr && overflowPx <= 2 && (candFp.clippedCellCount ?? 0) === 0 ? 'passed' : 'failed',
      evidence: `遮罩与裁切测量：全屏暗色遮罩=${candFp.hasBackdropScrim ? 1 : 0}，横向溢出=${overflowPx}px，表格硬裁切=${candFp.clippedCellCount ?? 0}处，原生黑三角=${candFp.nativeDetailsCount ?? 0}。`,
    },
    'V-04': {
      status: overflowPx <= 2 ? 'passed' : 'failed',
      evidence: `视口 ${width}x${height} 实测文档横向溢出 ${overflowPx}px（阈值 <= 2px）。`,
    },
    'V-05': {
      status: liveMeta?.rawLeakHit ? 'failed' : 'passed',
      evidence: liveMeta?.rawLeakHit ? `正文扫出疑似原始结构或凭据片段：${liveMeta.rawLeakHit}` : '正文全量扫描未检出 Markdown 代码块、原始 JSON 或凭据串泄露。',
    },
    'V-06': {
      status: !navErr ? 'passed' : 'failed',
      evidence: `侧栏导航与标题一致性得分：结构 ${evaluated.scores.structure}%、文案 ${evaluated.scores.copy}%。`,
    },
    'V-07': isDark
      ? {
          status: candFp.theme === 'dark' && contrast >= 4.5 ? 'passed' : 'failed',
          evidence: `深色实拍底色 ${candFp.palette.bg} 与主字色 ${candFp.palette.ink} 对比度 ${contrast}:1（主题判定 ${candFp.theme}）。`,
        }
      : {
          status: 'missing',
          evidence: '浅色槽位不直接替代深色对比度测量，需以同画面深色实拍槽位核验。',
        },
    'V-08': {
      status: overflowPx > 2 ? 'failed' : 'missing',
      evidence: overflowPx > 2
        ? `${isPhone ? '手机 375x812' : `桌面 ${width}x${height}`} 实拍出现 ${overflowPx}px 横向溢出。`
        : `${isPhone ? '手机 375x812' : `桌面 ${width}x${height}`} 实拍横向溢出 ${overflowPx}px，尚未覆盖 Windows 125%/150% 缩放，暂标缺证据。`,
    },
    'V-09': {
      status: 'missing',
      evidence: `仅采集了 ${screen.impl || screen.route || '当前路由'} 默认实拍，尚未逐一覆盖空/加载/出错/过期/无权限全部状态，暂标缺证据。`,
    },
    'V-10': {
      status: overflowPx > 2 ? 'failed' : 'missing',
      evidence: overflowPx > 2
        ? `当前真实数据下出现 ${overflowPx}px 横向溢出。`
        : `当前默认实拍综合保真 ${evaluated.overallScore}%、溢出 ${overflowPx}px，尚未注入长标题与高数据量压测，暂标缺证据。`,
    },
  };
}

async function runLivePreviewFidelity(liveUrlRaw, declaredDeviations, invalidDeviations, minScore, cliVisualSim) {
  const liveOrigin = liveUrlRaw.replace(/\/+$/, '');
  const allScreensMode = argv.includes('--all-screens');
  const screenFilterRaw = opt('screens');
  const screenFilter = screenFilterRaw
    ? new Set(screenFilterRaw.split(',').map(s => s.trim()).filter(Boolean))
    : null;
  const themesOpt = opt('themes');
  const forcedThemes = themesOpt
    ? themesOpt.split(',').map(s => s.trim()).filter(t => t === 'light' || t === 'dark')
    : null;
  const storageStatePath = opt('storage-state') ? path.resolve(opt('storage-state')) : undefined;
  if (storageStatePath && !existsSync(storageStatePath)) {
    fail(`指定的登录态文件不存在：${storageStatePath}`);
  }
  const themeStorageKey = opt('theme-storage-key');
  const liveRefMode = opt('live-reference') === 'draft' ? 'draft' : 'prototype';
  const saveDiffsDir = opt('save-diffs') ? path.resolve(opt('save-diffs')) : null;
  if (saveDiffsDir) mkdirSync(saveDiffsDir, { recursive: true });

  const uploadVisual = argv.includes('--upload-visual');
  const uploadDesignId = opt('design');
  const uploadRunId = opt('run');
  const uploadCommit = opt('commit');
  if (uploadVisual && (!uploadDesignId || !uploadRunId || !uploadCommit)) {
    fail('--upload-visual 需要同时提供 --design <DSN-XXXX>、--run <runId> 和 --commit <sha>');
  }

  // 若配置了 --live-reference draft 且声明了任意源草稿引用字段，按需拉取草稿 HTML
  const draftHtmlByScreen = new Map();
  const hasDraftRef = Boolean(
    manifest.sourceBoard ||
      manifest.sourceAnchor ||
      (Array.isArray(manifest.sourceFrames) && manifest.sourceFrames.length > 0) ||
      opt('board') ||
      opt('anchor-file'),
  );
  if (liveRefMode === 'draft' && hasDraftRef) {
    const resolved = resolveSources();
    for (const p of resolved.pairs) {
      if (p.screen?.id && p.sourceHtml) {
        draftHtmlByScreen.set(p.screen.id, { html: p.sourceHtml, frameCode: p.frameCode, frameTitle: p.frameTitle, anchor: p.anchor });
      }
    }
  }

  // 若传入 --design 且本地 design.json 存在未绑定 impl 的画面，优先回读 CDS 服务端 design bind 绑定地址
  const boundScreensById = new Map();
  if (uploadDesignId) {
    const deliveryVer = opt('version') ?? (Number.isFinite(Number(manifest.prototypeVersion)) ? String(manifest.prototypeVersion) : undefined);
    if (deliveryVer) {
      try {
        const deliveryData = callCdsCli(
          ['design', 'delivery', String(uploadDesignId), '--version', String(deliveryVer)],
          { throwOnError: true },
        );
        const srvScreens = deliveryData?.version?.screens ?? deliveryData?.screens ?? [];
        for (const s of srvScreens) {
          if (s?.id) boundScreensById.set(s.id, s);
        }
      } catch { /* 服务端不可达时回退本地 design.json */ }
    }
  }

  const manifestScreens = (Array.isArray(manifest.screens) ? manifest.screens : []).map(s => {
    const bound = boundScreensById.get(s.id);
    if (!bound) return s;
    return {
      ...s,
      ...(!s.impl && bound.impl ? { impl: bound.impl } : {}),
      ...(!s.readySelector && bound.readySelector ? { readySelector: bound.readySelector } : {}),
    };
  });
  let targetScreens = manifestScreens.filter(s => !screenFilter || screenFilter.has(s.id));
  if (!allScreensMode && !screenFilter && Array.isArray(manifest.sourceFrames) && manifest.sourceFrames.length > 0) {
    const mapped = new Set(manifest.sourceFrames.map(m => m.screenId));
    const subset = targetScreens.filter(s => mapped.has(s.id));
    if (subset.length > 0) targetScreens = subset;
  }
  if (targetScreens.length === 0) fail('未找到可核对的画面（请检查 design.json 的 screens 或 --screens 参数）');

  let browser;
  let protoServer;
  const screenReports = [];
  const uploadedVisuals = { total: 0, succeeded: 0, failed: 0, details: [] };
  const tmpUploadDir = uploadVisual ? path.join(os.tmpdir(), `cds-visual-upload-${Date.now()}`) : null;
  if (tmpUploadDir) mkdirSync(tmpUploadDir, { recursive: true });

  try {
    browser = await launchBrowser({ checkout: opt('checkout') });
    protoServer = http.createServer((req, res) => {
      const reqPath = decodeURIComponent((req.url ?? '/').split('?')[0]);
      if (reqPath === '/' || reqPath === '/index.html') {
        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
        res.end(protoBytes);
        return;
      }
      const localFile = path.join(root, reqPath.replace(/^\/+/, ''));
      if (localFile.startsWith(root) && existsSync(localFile)) {
        res.writeHead(200);
        res.end(readFileSync(localFile));
        return;
      }
      res.writeHead(404);
      res.end();
    });
    await new Promise(ok => protoServer.listen(0, '127.0.0.1', ok));
    const protoPort = protoServer.address().port;
    const diffPage = await browser.newPage({ viewport: { width: 480, height: 320 } });

    for (const screen of targetScreens) {
      const vpKind = screen.viewport === 'phone' ? 'phone' : 'desktop';
      const width = vpKind === 'phone' ? 375 : 1280;
      const height = vpKind === 'phone' ? 812 : 800;
      const declaredThemes = Array.isArray(screen.themes) && screen.themes.length > 0 ? screen.themes : ['light'];
      const screenThemes = forcedThemes
        ? (uploadVisual ? forcedThemes.filter(t => declaredThemes.includes(t)) : forcedThemes)
        : declaredThemes;
      if (screenThemes.length === 0) continue;
      const implPath = typeof screen.impl === 'string' && screen.impl.trim() ? screen.impl.trim() : '';
      if (!implPath) {
        for (const theme of screenThemes) {
          const slot = `${vpKind}-${theme}`;
          screenReports.push({
            screenId: screen.id,
            screenName: screen.name,
            slot,
            liveUrl: '',
            implPath: '',
            frameCode: screen.id,
            frameTitle: screen.name,
            status: 'failed',
            overallScore: 0,
            scores: { structure: 0, copy: 0, palette: 0, borders: 0, visual: 0 },
            unexplainedDrifts: [{
              id: 'impl-route-unbound',
              dimension: 'layout',
              severity: 'error',
              summary: `画面 ${screen.id} 未绑定实现地址（impl 为空），请先在 design.json 声明或执行 cdscli design bind 后重跑`,
              expected: '已绑定的实现路由 path',
              actual: '未绑定（空）',
            }],
          });
        }
        continue;
      }
      const liveTargetUrl = new URL(implPath, `${new URL(liveOrigin).origin}/`).href;

      for (const theme of screenThemes) {
        const slot = `${vpKind}-${theme}`;
        const slotKey = `${screen.id}/${slot}`;

        // 1. 渲染基准参照画面（默认正式设计稿原型 dist/index.html，若指定 --live-reference draft 且命中则用源草稿）
        const draftHit = liveRefMode === 'draft' ? draftHtmlByScreen.get(screen.id) : undefined;
        const refContext = await browser.newContext({ viewport: { width, height }, colorScheme: theme });
        const refPage = await refContext.newPage();
        let refExtracted;
        let refPng;
        if (draftHit?.html) {
          await refPage.route('**/*', r => (r.request().url().startsWith('data:') || r.request().url().startsWith('about:') ? r.continue() : r.abort()));
          await refPage.setContent(draftHit.html, { waitUntil: 'load', timeout: 12_000 });
          await refPage.evaluate(t => document.documentElement.setAttribute('data-theme', t), theme);
          await refPage.waitForTimeout(180);
          refExtracted = await extractLiveDomFingerprint(refPage, width, height, draftHit.frameTitle ?? screen.name);
          refPng = await refPage.screenshot({ type: 'png' });
        } else {
          const protoRoute = typeof screen.route === 'string' && screen.route.trim()
            ? (screen.route.startsWith('#') ? screen.route : `#${screen.route}`)
            : '';
          await refPage.goto(`http://127.0.0.1:${protoPort}/index.html?theme=${theme}${protoRoute}`, { waitUntil: 'load', timeout: 15_000 });
          if (Array.isArray(screen.entryActions)) {
            for (const sel of screen.entryActions) {
              await refPage.locator(sel).first().click({ timeout: screen.entryTimeoutMs ?? 6000 });
            }
          }
          if (screen.entryReadySelector) {
            await refPage.waitForSelector(screen.entryReadySelector, { timeout: screen.entryTimeoutMs ?? 8000 }).catch(() => {});
          }
          await refPage.waitForTimeout(220);
          refExtracted = await extractLiveDomFingerprint(refPage, width, height, screen.name);
          refPng = await refPage.screenshot({ type: 'png' });
        }
        await refContext.close();

        // 2. 渲染真实部署的线上实现预览页
        const liveContextOpts = {
          viewport: { width, height },
          colorScheme: theme,
          ...(storageStatePath && existsSync(storageStatePath) ? { storageState: storageStatePath } : {}),
        };
        const liveContext = await browser.newContext(liveContextOpts);
        await liveContext.addInitScript(({ t, k }) => {
          try {
            if (k) window.localStorage.setItem(k, t);
            window.localStorage.setItem('theme', t);
            window.localStorage.setItem('llmgw.theme', t);
            window.localStorage.setItem('llmgw-theme', t);
          } catch { /* ignore */ }
          document.documentElement.setAttribute('data-theme', t);
        }, { t: theme, k: themeStorageKey ?? '' });
        const livePage = await liveContext.newPage();
        await livePage.goto(liveTargetUrl, { waitUntil: 'networkidle', timeout: 25_000 }).catch(async () => {
          await livePage.goto(liveTargetUrl, { waitUntil: 'load', timeout: 20_000 });
        });
        let readyTimedOut = false;
        const explicitReady = screen.readySelector;
        const readySelector = explicitReady ?? screen.entryReadySelector;
        if (readySelector) {
          try {
            await livePage.waitForSelector(readySelector, { timeout: screen.entryTimeoutMs ?? 10_000 });
          } catch {
            if (explicitReady) readyTimedOut = true;
          }
        }
        await livePage.evaluate(t => {
          document.documentElement.setAttribute('data-theme', t);
          if (t === 'dark') document.documentElement.classList.add('dark');
          else document.documentElement.classList.remove('dark');
        }, theme);
        await livePage.waitForTimeout(450);
        const liveExtracted = await extractLiveDomFingerprint(livePage, width, height, screen.name);
        const livePng = await livePage.screenshot({ type: 'png' });
        const finalUrl = livePage.url();
        await liveContext.close();

        const visualSimilarity = cliVisualSim ?? (refPng ? await computeCanvasVisualSimilarity(diffPage, refPng, livePng) : undefined);
        if (saveDiffsDir) {
          writeFileSync(path.join(saveDiffsDir, `${screen.id}-${slot}-reference.png`), refPng);
          writeFileSync(path.join(saveDiffsDir, `${screen.id}-${slot}-live.png`), livePng);
        }

        const evaluated = compareFingerprints(refExtracted.fingerprint, liveExtracted.fingerprint, liveExtracted.plainText, declaredDeviations, {
          minScore,
          visualSimilarity,
          screenId: screen.id,
        });
        if (readyTimedOut) {
          evaluated.status = 'failed';
          evaluated.unexplainedDrifts.push({
            id: 'live-ready-timeout',
            dimension: 'layout',
            severity: 'error',
            summary: `真实预览页未在超时前出现就绪选择器 ${explicitReady}`,
            expected: `可见选择器 ${explicitReady}`,
            actual: '等待超时',
          });
        }
        const visualChecks = buildVisualChecksFromRealCapture({
          screen,
          slot,
          width,
          height,
          candFp: liveExtracted.fingerprint,
          liveMeta: liveExtracted.liveMeta,
          evaluated,
        });

        let uploaded = false;
        if (uploadVisual && tmpUploadDir) {
          uploadedVisuals.total += 1;
          const pngPath = path.join(tmpUploadDir, `${screen.id}-${slot}.png`);
          const checksPath = path.join(tmpUploadDir, `${screen.id}-${slot}-checks.json`);
          writeFileSync(pngPath, livePng);
          writeFileSync(checksPath, JSON.stringify(visualChecks, null, 2), 'utf8');
          try {
            callCdsCli(
              [
                'design', 'visual', String(uploadDesignId),
                '--run', String(uploadRunId),
                '--commit', String(uploadCommit),
                '--screen', String(screen.id),
                '--slot', slot,
                '--implementation', pngPath,
                '--path', implPath,
                '--file', checksPath,
              ],
              { throwOnError: true },
            );
            uploaded = true;
            uploadedVisuals.succeeded += 1;
            uploadedVisuals.details.push({ slotKey, ok: true, method: 'design.visual' });
          } catch (uploadErr) {
            const msg = uploadErr instanceof Error ? uploadErr.message : String(uploadErr);
            // 若稿件启用了程序取证门禁（program_evidence / 程序取证），回退触发服务端 cdscli design capture
            if (/程序取证|program_evidence|design capture/i.test(msg)) {
              try {
                callCdsCli(
                  ['design', 'capture', String(uploadDesignId), '--run', String(uploadRunId), '--screen', String(screen.id), '--slot', slot],
                  { throwOnError: true },
                );
                uploaded = true;
                uploadedVisuals.succeeded += 1;
                uploadedVisuals.details.push({ slotKey, ok: true, method: 'design.capture' });
              } catch (capErr) {
                uploadedVisuals.failed += 1;
                uploadedVisuals.details.push({ slotKey, ok: false, error: capErr instanceof Error ? capErr.message : String(capErr) });
              }
            } else {
              uploadedVisuals.failed += 1;
              uploadedVisuals.details.push({ slotKey, ok: false, error: msg });
            }
          }
        }

        screenReports.push({
          screenId: screen.id,
          screenName: screen.name,
          slot,
          liveUrl: finalUrl,
          implPath,
          frameCode: draftHit?.frameCode ?? screen.id,
          frameTitle: draftHit?.frameTitle ?? screen.name,
          ...evaluated,
          visualChecks,
          ...(uploadVisual ? { uploaded } : {}),
        });
      }
    }
    await diffPage.close();
  } finally {
    if (browser) await browser.close().catch(() => {});
    if (protoServer) protoServer.close();
    if (tmpUploadDir && existsSync(tmpUploadDir)) {
      try { rmSync(tmpUploadDir, { recursive: true, force: true }); } catch { /* ignore */ }
    }
  }

  const avg = fn => Math.round(screenReports.reduce((sum, r) => sum + fn(r), 0) / Math.max(1, screenReports.length));
  const scores = {
    structure: avg(r => r.scores.structure),
    copy: avg(r => r.scores.copy),
    palette: avg(r => r.scores.palette),
    borders: avg(r => r.scores.borders),
    visual: avg(r => r.scores.visual ?? 100),
  };
  const overallScore = avg(r => r.overallScore);
  const unexplainedDrifts = [
    ...invalidDeviations,
    ...screenReports.flatMap(sr =>
      sr.unexplainedDrifts.map(d => ({
        ...d,
        id: `${sr.screenId}/${sr.slot}:${d.id}`,
        summary: `[${sr.screenName || sr.screenId} · ${sr.slot}] ${d.summary}`,
      })),
    ),
  ];
  const blockingCount = unexplainedDrifts.filter(d => d.severity === 'error').length;
  const failedScreens = screenReports.filter(sr => sr.status !== 'passed');
  const fidelityPassed = blockingCount === 0 && failedScreens.length === 0 && overallScore >= minScore;
  const uploadFailed = uploadVisual && uploadedVisuals.failed > 0;
  const passed = fidelityPassed && !uploadFailed;

  const report = {
    policy: 'real-page-fidelity-v1',
    liveUrl: liveOrigin,
    referenceMode: liveRefMode,
    prototype: prototypeDigest,
    renderMode: 'playwright-live',
    status: passed ? 'passed' : 'failed',
    fidelityPassed,
    checkedAt: new Date().toISOString(),
    minScore,
    overallScore,
    scores,
    screenReports,
    unexplainedDrifts,
    declaredDeviations,
    ...(uploadVisual ? { uploadedVisuals } : {}),
    summary: passed
      ? `真实预览 ${liveOrigin} 共 ${screenReports.length} 个实拍槽位保真度 ${overallScore}%（门槛 ${minScore}%），0 处阻断级偏离${uploadVisual ? `，已回填实拍 ${uploadedVisuals.succeeded}/${uploadedVisuals.total}` : ''}。`
      : uploadFailed && fidelityPassed
        ? `真实预览 ${liveOrigin} 保真度 ${overallScore}% 已达标，但实拍回填失败 ${uploadedVisuals.failed}/${uploadedVisuals.total} 个槽位（请核对权限、运行编号或提交）。`
        : `真实预览 ${liveOrigin} 保真度 ${overallScore}%（门槛 ${minScore}%），存在 ${blockingCount} 处阻断级偏离，${failedScreens.length}/${screenReports.length} 个槽位未达标${uploadVisual ? `，已回填实拍 ${uploadedVisuals.succeeded}/${uploadedVisuals.total}` : ''}。`,
  };

  const outRel = opt('out') ?? 'checks/real-page-fidelity.json';
  const outPath = path.isAbsolute(outRel) ? outRel : path.join(root, outRel);
  mkdirSync(path.dirname(outPath), { recursive: true });
  writeFileSync(outPath, JSON.stringify(report, null, 2) + '\n', 'utf8');
  console.log(JSON.stringify({
    fidelity: report.status,
    renderMode: report.renderMode,
    liveUrl: liveOrigin,
    overallScore: report.overallScore,
    minScore: report.minScore,
    scores: report.scores,
    slotsChecked: screenReports.length,
    unexplainedCount: unexplainedDrifts.length,
    ...(uploadVisual ? { uploadedVisuals: { total: uploadedVisuals.total, succeeded: uploadedVisuals.succeeded, failed: uploadedVisuals.failed } } : {}),
    file: outRel,
  }));
  if (!passed) {
    for (const d of unexplainedDrifts) {
      console.error(`  [${d.severity}/${d.dimension}] ${d.summary}（预期：${d.expected}；实际：${d.actual}）`);
    }
    process.exit(1);
  }
}

async function main() {
  const devFile = opt('deviations') ?? (existsSync(path.join(root, 'tools/fidelity-deviations.json')) ? path.join(root, 'tools/fidelity-deviations.json') : undefined);
  let rawDeviations = [];
  if (devFile) {
    const parsed = readJsonFile(path.resolve(devFile));
    rawDeviations = Array.isArray(parsed) ? parsed : Array.isArray(parsed?.deviations) ? parsed.deviations : [];
  }

  const declaredDeviations = [];
  const invalidDeviations = [];
  for (const dev of rawDeviations) {
    const what = String(dev?.what ?? '').trim();
    const why = String(dev?.why ?? '').trim();
    const dim = String(dev?.dimension ?? '').trim();
    if (!VALID_DIMS.has(dim) || what.length < 4 || why.length < 4 || VAGUE_DEVIATION_RE.test(what) || VAGUE_DEVIATION_RE.test(why)) {
      invalidDeviations.push({
        id: `deviation-invalid-${invalidDeviations.length + 1}`,
        dimension: VALID_DIMS.has(dim) ? dim : 'layout',
        severity: 'error',
        summary: `偏离声明过于敷衍或空泛：「${what || '未填'} / ${why || '未填'}」`,
        expected: '写清具体改动项与原因（至少 4 字）',
        actual: `${what || '空'} / ${why || '空'}`,
      });
    } else {
      const exemptLabels = Array.isArray(dev?.exemptLabels)
        ? dev.exemptLabels.map(x => String(x ?? '').trim()).filter(Boolean)
        : undefined;
      declaredDeviations.push({
        ...(dev.screenId ? { screenId: String(dev.screenId).trim() } : {}),
        ...(dev.driftId ? { driftId: String(dev.driftId).trim() } : {}),
        ...(exemptLabels && exemptLabels.length > 0 ? { exemptLabels } : {}),
        dimension: dim,
        what,
        why,
      });
    }
  }

  const minScore = Number.isFinite(Number(opt('min-score')))
    ? Math.max(designFidelity.minScore, Math.min(100, Math.round(Number(opt('min-score')))))
    : designFidelity.minScore;
  const cliVisualSim = opt('visual-similarity') !== undefined && Number.isFinite(Number(opt('visual-similarity')))
    ? Math.max(0, Math.min(100, Math.round(Number(opt('visual-similarity')))))
    : undefined;

  const liveUrl = opt('live-url');
  if (liveUrl) {
    await runLivePreviewFidelity(liveUrl, declaredDeviations, invalidDeviations, minScore, cliVisualSim);
    return;
  }

  const resolved = resolveSources();

  const isJsSpaShell =
    /<script\b/i.test(protoHtml) &&
    !/<h[1-3][^>]*>[^<]{2,}<\/h[1-3]>/i.test(protoHtml) &&
    /(?:id=["'](?:root|app)["']|type=["']module["'])/i.test(protoHtml);
  const allHaveSourceHtml = resolved.pairs.every(p => typeof p.sourceHtml === 'string' && p.sourceHtml.trim().length > 0);
  const wantRender =
    argv.includes('--render') ||
    (!argv.includes('--no-render') && allHaveSourceHtml && (isJsSpaShell || resolved.pairs.length > 1));

  let renderMode = 'static';
  const screenReports = [];

  if (wantRender) {
    if (!allHaveSourceHtml) {
      fail('启用 --render 真机渲染对账时必须提供源草稿 HTML（请传 --workspace-credential、--board 或在 --anchor-file 中附带 sourceHtml），避免静态指纹与实时 DOM 混比');
    }
    let browser;
    let server;
    try {
      browser = await launchBrowser({ checkout: opt('checkout') });
      server = http.createServer((req, res) => {
        const reqPath = decodeURIComponent((req.url ?? '/').split('?')[0]);
        if (reqPath === '/' || reqPath === '/index.html') {
          res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
          res.end(protoBytes);
          return;
        }
        const localFile = path.join(root, reqPath.replace(/^\/+/, ''));
        if (localFile.startsWith(root) && existsSync(localFile)) {
          res.writeHead(200);
          res.end(readFileSync(localFile));
          return;
        }
        res.writeHead(404);
        res.end();
      });
      await new Promise(ok => server.listen(0, '127.0.0.1', ok));
      const port = server.address().port;
      renderMode = 'playwright';
      const saveDiffsDir = opt('save-diffs') ? path.resolve(opt('save-diffs')) : null;
      if (saveDiffsDir) mkdirSync(saveDiffsDir, { recursive: true });

      const diffPage = await browser.newPage({ viewport: { width: 400, height: 300 } });
      for (const pair of resolved.pairs) {
        const screen = pair.screen ?? { id: pair.frameCode, name: pair.frameTitle ?? pair.frameCode, route: '#/', viewport: 'desktop', themes: ['light'] };
        const width = pair.width ?? pair.anchor?.fingerprint?.viewport?.width ?? (screen.viewport === 'phone' ? 375 : 1440);
        const height = pair.height ?? pair.anchor?.fingerprint?.viewport?.height ?? (screen.viewport === 'phone' ? 812 : 900);

        let srcFp = pair.anchor?.fingerprint;
        let srcPng = null;
        if (pair.sourceHtml) {
          const srcPage = await browser.newPage({ viewport: { width, height } });
          await srcPage.route('**/*', r => (r.request().url().startsWith('data:') || r.request().url().startsWith('about:') ? r.continue() : r.abort()));
          await srcPage.setContent(pair.sourceHtml, { waitUntil: 'load', timeout: 12_000 });
          await srcPage.waitForTimeout(180);
          const extracted = await extractLiveDomFingerprint(srcPage, width, height, pair.frameTitle);
          srcFp = { ...extracted.fingerprint, htmlSha256: pair.anchor?.htmlSha256 ?? htmlDigest(pair.sourceHtml) };
          srcPng = await srcPage.screenshot({ type: 'png' });
          await srcPage.close();
        }

        const candPage = await browser.newPage({ viewport: { width, height } });
        const theme = screen.themes?.[0] ?? srcFp?.theme ?? 'light';
        const route = typeof screen.route === 'string' && screen.route.trim()
          ? (screen.route.startsWith('#') ? screen.route : `#${screen.route}`)
          : '';
        await candPage.goto(`http://127.0.0.1:${port}/index.html?theme=${theme}${route}`, { waitUntil: 'load', timeout: 15_000 });
        if (Array.isArray(screen.entryActions)) {
          for (const sel of screen.entryActions) {
            await candPage.locator(sel).first().click({ timeout: screen.entryTimeoutMs ?? 6000 });
          }
        }
        if (screen.entryReadySelector) {
          await candPage.waitForSelector(screen.entryReadySelector, { timeout: screen.entryTimeoutMs ?? 8000 });
        }
        await candPage.waitForTimeout(250);
        const candExtracted = await extractLiveDomFingerprint(candPage, width, height, screen.name);
        const candPng = await candPage.screenshot({ type: 'png' });
        await candPage.close();

        const visualSimilarity = cliVisualSim ?? (srcPng ? await computeCanvasVisualSimilarity(diffPage, srcPng, candPng) : undefined);
        if (saveDiffsDir && srcPng && candPng) {
          writeFileSync(path.join(saveDiffsDir, `${screen.id}-source.png`), srcPng);
          writeFileSync(path.join(saveDiffsDir, `${screen.id}-candidate.png`), candPng);
        }

        const evaluated = compareFingerprints(srcFp, candExtracted.fingerprint, candExtracted.plainText, declaredDeviations, { minScore, visualSimilarity, screenId: screen.id });
        screenReports.push({
          screenId: screen.id,
          screenName: screen.name,
          frameCode: pair.frameCode,
          frameTitle: pair.frameTitle,
          ...evaluated,
        });
      }
      await diffPage.close();
    } catch (err) {
      // 渲染中途抛错时必须丢弃已写入的部分 screenReports，严禁带着残缺列表直接判定通过
      screenReports.length = 0;
      if (argv.includes('--render')) {
        fail(`Playwright 真机保真渲染失败：${err instanceof Error ? err.message : String(err)}`);
      }
      renderMode = 'static';
    } finally {
      if (browser) await browser.close().catch(() => {});
      if (server) server.close();
    }
  }

  if (screenReports.length === 0) {
    renderMode = 'static';
    for (const pair of resolved.pairs) {
      const screen = pair.screen ?? { id: pair.frameCode, name: pair.frameTitle ?? pair.frameCode };
      const candFp = extractStaticFingerprint(protoHtml, {
        width: pair.anchor.fingerprint?.viewport?.width,
        height: pair.anchor.fingerprint?.viewport?.height,
        title: pair.frameTitle,
      });
      const evaluated = compareFingerprints(pair.anchor.fingerprint, candFp, stripHtmlTags(protoHtml), declaredDeviations, {
        minScore,
        visualSimilarity: cliVisualSim,
        screenId: screen.id,
      });
      screenReports.push({
        screenId: screen.id,
        screenName: screen.name,
        frameCode: pair.frameCode,
        frameTitle: pair.frameTitle,
        ...evaluated,
      });
    }
  }

  const avg = fn => Math.round(screenReports.reduce((sum, r) => sum + fn(r), 0) / Math.max(1, screenReports.length));
  const hasVisual = screenReports.some(r => typeof r.scores.visual === 'number');
  const scores = {
    structure: avg(r => r.scores.structure),
    copy: avg(r => r.scores.copy),
    palette: avg(r => r.scores.palette),
    borders: avg(r => r.scores.borders),
    ...(hasVisual ? { visual: avg(r => r.scores.visual ?? 100) } : {}),
  };
  const overallScore = avg(r => r.overallScore);
  const unexplainedDrifts = [
    ...invalidDeviations,
    ...screenReports.flatMap(sr =>
      sr.unexplainedDrifts.map(d =>
        screenReports.length > 1 ? { ...d, id: `${sr.screenId}:${d.id}`, summary: `[${sr.screenName || sr.screenId}] ${d.summary}` } : d,
      ),
    ),
  ];
  const blockingCount = unexplainedDrifts.filter(d => d.severity === 'error').length;
  const failedScreens = screenReports.filter(sr => sr.status !== 'passed');
  const passed = blockingCount === 0 && failedScreens.length === 0 && overallScore >= minScore;

  const primary = resolved.primaryAnchor ?? resolved.pairs[0].anchor;
  const report = {
    policy: designFidelity.policy,
    prototype: prototypeDigest,
    renderMode,
    status: passed ? 'passed' : 'failed',
    checkedAt: new Date().toISOString(),
    minScore,
    overallScore,
    scores,
    anchor: {
      boardId: resolved.boardId,
      ...(resolved.sheetId ? { sheetId: resolved.sheetId } : {}),
      frameCode: primary.frameCode,
      ...(primary.frameTitle ? { frameTitle: primary.frameTitle } : {}),
      ...(resolved.handoffRevision ? { handoffRevision: resolved.handoffRevision } : {}),
      htmlSha256: primary.htmlSha256,
    },
    ...(screenReports.length > 1 ? { screenReports } : {}),
    unexplainedDrifts,
    declaredDeviations,
    summary: passed
      ? `与源草稿 ${resolved.boardId}${screenReports.length > 1 ? `（共 ${screenReports.length} 屏，${renderMode === 'playwright' ? 'Chromium 实景渲染' : '静态源码'}）` : `（${primary.frameCode}）`}保真度 ${overallScore}%（门槛 ${minScore}%），零未声明高危偏离${declaredDeviations.length ? `，含 ${declaredDeviations.length} 条已声明合理调整` : ''}。`
      : `与源草稿 ${resolved.boardId} 保真度 ${overallScore}%（门槛 ${minScore}%），存在 ${blockingCount} 处阻断级未声明偏离${failedScreens.length ? `，${failedScreens.length} 屏未达标` : ''}。`,
  };

  const outPath = path.join(root, designFidelity.file);
  mkdirSync(path.dirname(outPath), { recursive: true });
  writeFileSync(outPath, JSON.stringify(report, null, 2) + '\n', 'utf8');
  console.log(JSON.stringify({
    fidelity: report.status,
    renderMode,
    overallScore: report.overallScore,
    minScore: report.minScore,
    scores: report.scores,
    screensChecked: screenReports.length,
    unexplainedCount: unexplainedDrifts.length,
    declaredCount: declaredDeviations.length,
    file: designFidelity.file,
  }));
  if (!passed) {
    for (const d of unexplainedDrifts) {
      console.error(`  [${d.severity}/${d.dimension}] ${d.summary}（预期：${d.expected}；实际：${d.actual}）`);
    }
    process.exit(1);
  }
}

void main();
