/* CDS 设计自由画板（类 FigJam 多 HTML 2D 画布）共享契约与国际开放标准转换器
 * 对齐开放标准：
 * 1. JSON Canvas Spec 1.0 (https://jsoncanvas.org) — 空间节点 (x, y, width, height) 与 file 引用
 * 2. Claude Design Portable .dc.html — 单文件自包含多画框离线可交互 HTML 包（双向无损导入导出）
 * 3. W3C Design Tokens Community Group (DTCG 2025.10) — $type / $value 标准设计令牌导出
 */
import type { DesignEntry, DesignScope } from './design-workspace.js';

export type DesignBoardTemplateKind =
  | 'mob-1a'
  | 'mob-1b'
  | 'mob-1c'
  | 'mob-1d'
  | 'mob-1e'
  | 'gw-split'
  | 'gw-matrix'
  | 'cds-tree'
  | 'cds-table'
  | 'cds-lanes';

export interface DesignBoardFrame {
  id: string;
  code: string;
  title: string;
  file: string;
  x: number;
  y: number;
  width: number;
  height: number;
  template?: DesignBoardTemplateKind;
  /** 独立 HTML 源码（在 <iframe sandbox="allow-scripts"> 中硬隔离渲染） */
  html?: string;
  /** 列表摘要投影省去大体积 HTML 时的字节数与省略标记 */
  htmlBytes?: number;
  htmlOmitted?: boolean;
}

export type DesignBoardLayoutMode = 'row' | 'grid' | 'freeform';

export interface DesignBoardEntry {
  id: string;
  projectId: string;
  title: string;
  scope?: DesignScope;
  group?: string;
  createdAt: string;
  updatedAt: string;
  author: { id: string; label: string };
  defaultLayout: DesignBoardLayoutMode;
  deviceHint: string;
  referencedByDesignId?: string;
  referencedByDesignIds?: string[];
  frames: DesignBoardFrame[];
}

export interface DesignBoardListResponse {
  projectId: string;
  boards: DesignBoardEntry[];
}

export interface JsonCanvasFileNode {
  id: string;
  type: 'file';
  file: string;
  label: string;
  x: number;
  y: number;
  width: number;
  height: number;
  x_cds: {
    boardId: string;
    code: string;
    sandbox: string;
  };
}

export interface JsonCanvasEdge {
  id: string;
  fromNode: string;
  toNode: string;
  label?: string;
}

export interface JsonCanvasDocument {
  nodes: JsonCanvasFileNode[];
  edges: JsonCanvasEdge[];
}

export function toJsonCanvasDocument(board: DesignBoardEntry): JsonCanvasDocument {
  return {
    nodes: board.frames.map(frame => ({
      id: frame.id,
      type: 'file',
      file: `frames/${frame.file}`,
      label: `${frame.code} · ${frame.title}`,
      x: Math.round(frame.x),
      y: Math.round(frame.y),
      width: Math.round(frame.width),
      height: Math.round(frame.height),
      x_cds: {
        boardId: board.id,
        code: frame.code,
        sandbox: 'allow-scripts',
      },
    })),
    edges: [],
  };
}

export function applyJsonCanvasDocument(
  board: DesignBoardEntry,
  canvas: Partial<JsonCanvasDocument>,
): DesignBoardEntry {
  const nodes = Array.isArray(canvas.nodes) ? canvas.nodes : [];
  if (!nodes.length) return board;
  const byId = new Map(board.frames.map(frame => [frame.id, frame]));
  const byFile = new Map(board.frames.map(frame => [`frames/${frame.file}`, frame]));
  const nextFrames: DesignBoardFrame[] = [];
  const usedIds = new Set<string>();

  nodes.forEach((node, idx) => {
    if (!node || typeof node !== 'object') return;
    const rawId = typeof node.id === 'string' && node.id.trim() ? node.id.trim() : `frame-${idx + 1}`;
    const rawFile = typeof node.file === 'string' ? node.file.trim() : '';
    const existing = byId.get(rawId) ?? (rawFile ? byFile.get(rawFile) : undefined);
    const code =
      (typeof node.x_cds?.code === 'string' && node.x_cds.code.trim()) ||
      existing?.code ||
      `1${String.fromCharCode(97 + (idx % 26))}`;
    const labelText = typeof node.label === 'string' ? node.label.trim() : '';
    const cleanedTitle = labelText.includes('·')
      ? labelText.split('·').slice(1).join('·').trim()
      : labelText || existing?.title || `画面 ${idx + 1}`;
    const fileBase = rawFile ? rawFile.replace(/^frames\//, '') : existing?.file || `${code}.html`;
    const x = Number.isFinite(node.x) ? Math.round(node.x) : existing?.x ?? 32 + idx * 420;
    const y = Number.isFinite(node.y) ? Math.round(node.y) : existing?.y ?? 24;
    const width = Number.isFinite(node.width)
      ? Math.min(2560, Math.max(220, Math.round(node.width)))
      : existing?.width ?? 375;
    const height = Number.isFinite(node.height)
      ? Math.min(2400, Math.max(220, Math.round(node.height)))
      : existing?.height ?? 640;

    const frameId = existing?.id ?? rawId;
    usedIds.add(frameId);
    nextFrames.push({
      ...existing,
      id: frameId,
      code,
      title: cleanedTitle,
      file: fileBase,
      x,
      y,
      width,
      height,
    });
  });

  for (const leftover of board.frames) {
    if (!usedIds.has(leftover.id)) nextFrames.push(leftover);
  }
  return { ...board, frames: nextFrames };
}

export function buildW3cDesignTokensJson(board: DesignBoardEntry): Record<string, unknown> {
  return {
    $schema: 'https://tr.designtokens.org/format/',
    meta: {
      boardId: board.id,
      title: board.title,
      exportedAt: board.updatedAt,
    },
    color: {
      canvas: {
        surfaceLight: { $type: 'color', $value: '#f3f4f8' },
        surfaceDark: { $type: 'color', $value: '#151923' },
        boardAccent: { $type: 'color', $value: '#6d28d9' },
        designAccent: { $type: 'color', $value: '#1d4ed8' },
      },
    },
    dimension: {
      gridStep: { $type: 'dimension', $value: '24px' },
      frameRadius: { $type: 'dimension', $value: '14px' },
    },
  };
}

function escapeHtmlAttr(raw: string): string {
  return raw
    .replace(/&/g, '&amp;')
    .replace(/"/g, '&quot;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');
}

function unescapeHtmlAttr(raw: string): string {
  return raw
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&amp;/g, '&');
}

function encodeBase64Utf8(text: string): string {
  if (typeof Buffer !== 'undefined') {
    return Buffer.from(text, 'utf8').toString('base64');
  }
  const bytes = new TextEncoder().encode(text);
  let binary = '';
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary);
}

function decodeBase64Utf8(b64: string): string {
  if (typeof Buffer !== 'undefined') {
    return Buffer.from(b64, 'base64').toString('utf8');
  }
  const binary = atob(b64);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
  return new TextDecoder('utf8').decode(bytes);
}

export function buildDefaultFrameHtml(frame: Pick<DesignBoardFrame, 'code' | 'title' | 'file' | 'width' | 'height'>): string {
  return `<!doctype html>
<html lang="zh-CN">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>${escapeHtmlAttr(frame.code)} · ${escapeHtmlAttr(frame.title)}</title>
</head>
<body style="margin:0;padding:18px;background:#ffffff;color:#0f172a;font:14px/1.5 Inter,system-ui,sans-serif;">
  <header style="display:flex;justify-content:space-between;align-items:center;margin-bottom:12px;">
    <strong>${escapeHtmlAttr(frame.code)} · ${escapeHtmlAttr(frame.title)}</strong>
    <code style="font-size:12px;color:#6d28d9;">${Math.round(frame.width)}x${Math.round(frame.height)}</code>
  </header>
  <div style="padding:14px;border-radius:10px;background:#f7f8fb;border:1px solid rgba(15,23,42,0.12);">
    <p style="margin:0;color:#334155;">便携画框文件：${escapeHtmlAttr(frame.file)}</p>
  </div>
</body>
</html>`;
}

export function toPortableDcHtml(
  board: DesignBoardEntry,
  options?: { singleFrameSelector?: string },
): string {
  const selector = options?.singleFrameSelector?.trim().toLowerCase();
  const targetFrames = selector
    ? board.frames.filter(
        f => f.id.toLowerCase() === selector || f.code.toLowerCase() === selector || f.file.toLowerCase() === selector,
      )
    : board.frames;
  const effectiveFrames = targetFrames.length ? targetFrames : board.frames;

  if (selector && effectiveFrames.length === 1 && effectiveFrames[0].html) {
    return effectiveFrames[0].html;
  }

  const scopedBoard: DesignBoardEntry = { ...board, frames: effectiveFrames };
  const manifestJson = JSON.stringify(toJsonCanvasDocument(scopedBoard), null, 2).replace(/<\//g, '<\\/');
  const framesHtml = effectiveFrames
    .map(frame => {
      const htmlBody = frame.html && frame.html.trim() ? frame.html : buildDefaultFrameHtml(frame);
      const encodedPayload = encodeBase64Utf8(htmlBody);
      const srcDocAttr = escapeHtmlAttr(htmlBody);
      return `    <section data-artboard-id="${escapeHtmlAttr(frame.code)}" data-frame-id="${escapeHtmlAttr(frame.id)}" data-file="${escapeHtmlAttr(frame.file)}" data-title="${escapeHtmlAttr(frame.title)}" data-x="${Math.round(frame.x)}" data-y="${Math.round(frame.y)}" data-width="${Math.round(frame.width)}" data-height="${Math.round(frame.height)}"${frame.template ? ` data-template="${escapeHtmlAttr(frame.template)}"` : ''} style="width:${Math.round(frame.width)}px;flex:none;">
      <header style="font:600 13px/1.4 Inter,system-ui,sans-serif;margin-bottom:8px;color:#5b21b6;">${escapeHtmlAttr(frame.code)} · ${escapeHtmlAttr(frame.title)} (${Math.round(frame.width)}x${Math.round(frame.height)})</header>
      <iframe sandbox="allow-scripts" referrerpolicy="no-referrer" title="${escapeHtmlAttr(frame.title)}" srcdoc="${srcDocAttr}" style="width:${Math.round(frame.width)}px;height:${Math.round(frame.height)}px;border-radius:14px;border:1px solid rgba(15,23,42,0.16);background:#ffffff;display:block;"></iframe>
      <script type="text/plain" data-cds-frame-b64="${escapeHtmlAttr(frame.id)}">${encodedPayload}</script>
    </section>`;
    })
    .join('\n');

  return `<!doctype html>
<html lang="zh-CN">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <meta name="cds-board-format" content="dc-html-1.0" />
  <meta name="cds-board-id" content="${escapeHtmlAttr(board.id)}" />
  <meta name="cds-board-title" content="${escapeHtmlAttr(board.title)}" />
  <title>${escapeHtmlAttr(board.id)} · ${escapeHtmlAttr(board.title)}</title>
</head>
<body style="margin:0;padding:28px;background:#f3f4f8;color:#0f172a;font-family:Inter,system-ui,sans-serif;">
  <h1 style="font-size:16px;margin:0 0 20px;">${escapeHtmlAttr(board.id)} · ${escapeHtmlAttr(board.title)}</h1>
  <div style="display:flex;gap:28px;align-items:flex-start;overflow-x:auto;padding-bottom:16px;">
${framesHtml}
  </div>
  <script type="application/json" id="json-canvas-manifest">${manifestJson}</script>
</body>
</html>`;
}

export interface ParsedPortableBoard {
  title?: string;
  isDcHtml: boolean;
  frames: DesignBoardFrame[];
}

function readAttr(attrs: string, name: string): string | undefined {
  const regex = new RegExp(`\\b${name}\\s*=\\s*"([^"]*)"`, 'i');
  const match = regex.exec(attrs);
  return match ? unescapeHtmlAttr(match[1]) : undefined;
}

export function parsePortableDcHtml(
  rawHtml: string,
  fallbackFileName = 'frame.html',
  startIndex = 0,
): ParsedPortableBoard {
  const html = String(rawHtml ?? '').trim();
  if (!html) return { isDcHtml: false, frames: [] };

  const boardTitleMeta = /<meta\s+name="cds-board-title"\s+content="([^"]*)"/i.exec(html);
  const docTitleMatch = /<title[^>]*>([\s\S]*?)<\/title>/i.exec(html);
  const docTitle = boardTitleMeta
    ? unescapeHtmlAttr(boardTitleMeta[1]).trim()
    : docTitleMatch
      ? unescapeHtmlAttr(docTitleMatch[1].replace(/\s+/g, ' ').trim())
      : undefined;

  // Detect multi-artboard .dc.html sections (<section data-artboard-id="...">...</section>)
  const sectionRegex = /<section\b([^>]*\bdata-artboard-id\s*=\s*"[^"]*"[^>]*)>([\s\S]*?)<\/section>/gi;
  const b64Map = new Map<string, string>();
  const b64Regex = /<script\s+type="text\/plain"\s+data-cds-frame-b64="([^"]+)"[^>]*>([\s\S]*?)<\/script>/gi;
  let b64Match: RegExpExecArray | null;
  while ((b64Match = b64Regex.exec(html)) !== null) {
    try {
      b64Map.set(unescapeHtmlAttr(b64Match[1]), decodeBase64Utf8(b64Match[2].trim()));
    } catch {
      /* ignore malformed b64 block */
    }
  }

  const parsedFrames: DesignBoardFrame[] = [];
  let secMatch: RegExpExecArray | null;
  while ((secMatch = sectionRegex.exec(html)) !== null) {
    const attrs = secMatch[1];
    const inner = secMatch[2];
    const idx = startIndex + parsedFrames.length;
    const code = readAttr(attrs, 'data-artboard-id') || `1${String.fromCharCode(97 + (idx % 26))}`;
    const id = readAttr(attrs, 'data-frame-id') || `frame-${idx + 1}-${code.replace(/[^a-z0-9_-]/gi, '') || idx}`;
    const file = readAttr(attrs, 'data-file') || `${code}.html`;
    const title = readAttr(attrs, 'data-title') || `${code} 画面`;
    const x = Number(readAttr(attrs, 'data-x'));
    const y = Number(readAttr(attrs, 'data-y'));
    const width = Number(readAttr(attrs, 'data-width'));
    const height = Number(readAttr(attrs, 'data-height'));
    const template = readAttr(attrs, 'data-template') as DesignBoardTemplateKind | undefined;

    let frameHtml = b64Map.get(id);
    if (!frameHtml) {
      const iframeSrcDoc = /<iframe\b[^>]*\bsrcdoc="([^"]*)"/i.exec(inner);
      if (iframeSrcDoc) {
        frameHtml = unescapeHtmlAttr(iframeSrcDoc[1]);
      } else {
        const cleanedInner = inner
          .replace(/^\s*<header[\s\S]*?<\/header>\s*/i, '')
          .replace(/<script\s+type="text\/plain"\s+data-cds-frame-b64="[^"]*"[\s\S]*?<\/script>/gi, '')
          .trim();
        frameHtml = cleanedInner.startsWith('<!doctype') || cleanedInner.startsWith('<html')
          ? cleanedInner
          : `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8" /><title>${escapeHtmlAttr(title)}</title></head><body style="margin:0;background:#ffffff;color:#0f172a;font-family:Inter,system-ui,sans-serif;">${cleanedInner}</body></html>`;
      }
    }

    parsedFrames.push({
      id,
      code,
      title,
      file,
      x: Number.isFinite(x) ? Math.round(x) : 32 + idx * 410,
      y: Number.isFinite(y) ? Math.round(y) : 24,
      width: Number.isFinite(width) && width >= 200 ? Math.round(width) : 375,
      height: Number.isFinite(height) && height >= 200 ? Math.round(height) : 520,
      ...(template ? { template } : {}),
      html: frameHtml,
    });
  }

  if (parsedFrames.length > 0) {
    return {
      title: docTitle,
      isDcHtml: true,
      frames: parsedFrames,
    };
  }

  // Fallback: standalone single .html file -> wrap as 1 frame
  const cleanFile = fallbackFileName.replace(/^.*[/\\]/, '').trim() || 'imported-frame.html';
  const baseStem = cleanFile.replace(/\.(?:dc\.)?html?$/i, '');
  const code = `1${String.fromCharCode(97 + (startIndex % 26))}`;
  const isMobileHint = /width\s*=\s*375|max-width\s*:\s*(?:375|390|414|430)px|mobile|phone|移动端/i.test(html);
  const width = isMobileHint ? 375 : 520;
  const height = isMobileHint ? 560 : 420;
  const wrappedHtml = /<html[\s>]/i.test(html)
    ? html
    : `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8" /><meta name="viewport" content="width=device-width, initial-scale=1" /><title>${escapeHtmlAttr(docTitle || baseStem)}</title></head><body style="margin:0;padding:16px;background:#ffffff;color:#0f172a;font-family:Inter,system-ui,sans-serif;">${html}</body></html>`;

  return {
    title: docTitle || baseStem,
    isDcHtml: false,
    frames: [
      {
        id: `frame-${startIndex + 1}-${baseStem.replace(/[^a-z0-9_-]/gi, '').slice(0, 24) || startIndex + 1}`,
        code,
        title: docTitle || baseStem || '导入 HTML 画面',
        file: cleanFile.endsWith('.html') || cleanFile.endsWith('.htm') ? cleanFile : `${cleanFile}.html`,
        x: 32 + startIndex * (width + 28),
        y: 24,
        width,
        height,
        html: wrappedHtml,
      },
    ],
  };
}

export function arrangeBoardFrames(
  frames: DesignBoardFrame[],
  mode: DesignBoardLayoutMode,
): DesignBoardFrame[] {
  const gapX = 24;
  const gapY = 36;
  if (mode === 'row') {
    let cursorX = 32;
    return frames.map(frame => {
      const next = { ...frame, x: cursorX, y: 24 };
      cursorX += frame.width + gapX;
      return next;
    });
  }
  if (mode === 'grid') {
    const cols = frames.length <= 2 ? 2 : Math.ceil(frames.length / 2);
    return frames.map((frame, index) => {
      const col = index % cols;
      const row = Math.floor(index / cols);
      return {
        ...frame,
        x: 32 + col * (frame.width + gapX),
        y: 24 + row * (frame.height + 38 + gapY),
      };
    });
  }
  const offsets = [0, 40, -8, 44, 20];
  let cursorX = 32;
  return frames.map((frame, index) => {
    const next = {
      ...frame,
      x: cursorX,
      y: 28 + offsets[index % offsets.length],
    };
    cursorX += frame.width + 28;
    return next;
  });
}

export function summarizeBoardDeviceHint(frames: readonly Pick<DesignBoardFrame, 'width'>[]): string {
  if (!frames.length) return '空白画板';
  const mobileCount = frames.filter(f => f.width <= 440).length;
  const wideCount = frames.length - mobileCount;
  if (mobileCount > 0 && wideCount === 0) return `${frames.length} 张移动端 HTML`;
  if (wideCount > 0 && mobileCount === 0) return `${frames.length} 张桌面宽屏 HTML`;
  return `${frames.length} 张跨端 HTML`;
}

export function sourceBoardIdOfVersion(note?: string, tags?: string[]): string | undefined {
  for (const tag of tags ?? []) {
    const match = /^board:(BRD-[A-Z0-9-]+)$/i.exec(tag.trim());
    if (match) return match[1].toUpperCase();
  }
  const inNote = /(?:关联画板|引自画板)[:：\s]*(BRD-[A-Z0-9-]+)/i.exec(note ?? '');
  return inNote ? inNote[1].toUpperCase() : undefined;
}

export function attachBoardDesignReferences(
  boards: readonly DesignBoardEntry[],
  designs: readonly DesignEntry[],
): DesignBoardEntry[] {
  if (!boards.length) return [];
  const refsByBoard = new Map<string, string[]>();
  for (const entry of designs) {
    const seenForEntry = new Set<string>();
    for (const ver of entry.versions) {
      const boardId = sourceBoardIdOfVersion(ver.note, ver.tags);
      if (boardId) seenForEntry.add(boardId);
    }
    for (const boardId of seenForEntry) {
      const list = refsByBoard.get(boardId) ?? [];
      list.push(entry.id);
      refsByBoard.set(boardId, list);
    }
  }
  return boards.map(board => {
    const dynamicRefs = refsByBoard.get(board.id.toUpperCase()) ?? [];
    const merged = [
      ...(board.referencedByDesignId ? [board.referencedByDesignId] : []),
      ...(board.referencedByDesignIds ?? []),
      ...dynamicRefs,
    ].filter((value, index, arr) => Boolean(value) && arr.indexOf(value) === index);
    return {
      ...board,
      ...(merged[0] ? { referencedByDesignId: merged[0], referencedByDesignIds: merged } : {}),
    };
  });
}
