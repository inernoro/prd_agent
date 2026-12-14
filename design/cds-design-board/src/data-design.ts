/* CDS 设计自由画板（类 FigJam 多 HTML 2D 画布）数据结构与国际开放标准转换器
 * 对齐标准：
 * 1. JSON Canvas Spec 1.0 (https://jsoncanvas.org) — 空间节点 (x, y, width, height) 与 file 引用
 * 2. Claude Design Portable .dc.html — 单文件自包含多画框离线可交互 HTML 包
 * 3. W3C Design Tokens Community Group (DTCG 2025.10) — $type / $value 标准设计令牌导出
 */
import type { DesignModuleRef } from '../../../../src/shared/design-workspace';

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
  html?: string;
}

export type DesignBoardLayoutMode = 'row' | 'grid' | 'freeform';

export interface DesignBoardEntry {
  id: string;
  projectId: string;
  title: string;
  scope?: DesignModuleRef;
  group?: string;
  createdAt: string;
  updatedAt: string;
  author: { id: string; label: string };
  defaultLayout: DesignBoardLayoutMode;
  deviceHint: string;
  referencedByDesignId?: string;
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

export interface JsonCanvasDocument {
  nodes: JsonCanvasFileNode[];
  edges: Array<{ id: string; fromNode: string; toNode: string; label?: string }>;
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
        sandbox: 'allow-scripts allow-forms',
      },
    })),
    edges: [],
  };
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
        surfaceLight: { $type: 'color', $value: '#f4f5f8' },
        surfaceDark: { $type: 'color', $value: '#0e1118' },
        boardAccent: { $type: 'color', $value: '#7c3aed' },
        designAccent: { $type: 'color', $value: '#2563eb' },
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

export function toPortableDcHtml(board: DesignBoardEntry): string {
  const manifestJson = JSON.stringify(toJsonCanvasDocument(board), null, 2).replace(/<\//g, '<\\/');
  const framesHtml = board.frames
    .map(
      frame => `    <section data-artboard-id="${escapeHtmlAttr(frame.code)}" data-frame-id="${escapeHtmlAttr(frame.id)}" data-file="${escapeHtmlAttr(frame.file)}" data-title="${escapeHtmlAttr(frame.title)}" data-x="${Math.round(frame.x)}" data-y="${Math.round(frame.y)}" data-width="${Math.round(frame.width)}" data-height="${Math.round(frame.height)}" style="width:${Math.round(frame.width)}px;flex:none;">
      <header style="font:600 13px/1.4 Inter,system-ui,sans-serif;margin-bottom:8px;color:#5b21b6;">${escapeHtmlAttr(frame.code)} · ${escapeHtmlAttr(frame.title)} (${Math.round(frame.width)}x${Math.round(frame.height)})</header>
      <div style="width:${Math.round(frame.width)}px;min-height:${Math.round(frame.height)}px;border-radius:14px;border:1px solid rgba(15,23,42,0.14);background:#ffffff;color:#0f172a;padding:16px;box-sizing:border-box;">
        ${frame.html ? frame.html : `<strong>${escapeHtmlAttr(frame.title)}</strong><p style="font-size:13px;color:#475569;">离线便携画框文件：${escapeHtmlAttr(frame.file)}</p>`}
      </div>
    </section>`,
    )
    .join('\n');

  return `<!doctype html>
<html lang="zh-CN">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <meta name="cds-board-format" content="dc-html-1.0" />
  <title>${escapeHtmlAttr(board.id)} · ${escapeHtmlAttr(board.title)}</title>
</head>
<body style="margin:0;padding:28px;background:#f4f5f8;color:#0f172a;font-family:Inter,system-ui,sans-serif;">
  <h1 style="font-size:16px;margin:0 0 20px;">${escapeHtmlAttr(board.id)} · ${escapeHtmlAttr(board.title)}</h1>
  <div style="display:flex;gap:28px;align-items:flex-start;overflow-x:auto;padding-bottom:16px;">
${framesHtml}
  </div>
  <script type="application/json" id="json-canvas-manifest">${manifestJson}</script>
</body>
</html>`;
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

export function sourceBoardIdOfVersion(note?: string, tags?: string[]): string | undefined {
  for (const tag of tags ?? []) {
    const match = /^board:(BRD-[A-Z0-9-]+)$/i.exec(tag.trim());
    if (match) return match[1].toUpperCase();
  }
  const inNote = /关联画板[:：\s]*(BRD-[A-Z0-9-]+)/i.exec(note ?? '');
  return inNote ? inNote[1].toUpperCase() : undefined;
}
