import { buildW3cDesignTokensJson, resolveBoardFrameSrcDoc } from '../shared/design-board.js';
import type { DesignBoardService } from './design-board.js';
import type { DesignActor } from './design-workspace.js';
import { PlanningError, rejectPlanning } from './engineering-planning-input.js';

export interface JsonRpcRequest {
  jsonrpc?: string;
  id?: string | number | null;
  method?: string;
  params?: Record<string, unknown>;
}

export interface JsonRpcResponse {
  jsonrpc: '2.0';
  id: string | number | null;
  result?: unknown;
  error?: { code: number; message: string; data?: unknown };
}

const SUPPORTED_PROTOCOLS = new Set(['2025-03-26', '2024-11-05']);

export const DESIGN_BOARD_MCP_TOOLS = [
  {
    name: 'cds_board_list',
    description: '列出当前项目下的全部 2D 自由探索画板（BRD-*），含画面数量、拍板胜出画框与关联正式稿。',
    inputSchema: {
      type: 'object',
      properties: {},
      additionalProperties: false,
    },
  },
  {
    name: 'cds_board_get',
    description: '读取指定自由画板（BRD-XXXX）的完整空间坐标、方案说明便签、流程连线、投票评论与全部 HTML 画框。',
    inputSchema: {
      type: 'object',
      properties: {
        boardId: { type: 'string', description: '画板编号，如 BRD-9F2A' },
      },
      required: ['boardId'],
      additionalProperties: false,
    },
  },
  {
    name: 'cds_board_create',
    description: '创建一张新的 2D 自由探索画板，可一次性传入多张独立 HTML 画框、方案说明便签或便携 .dc.html。',
    inputSchema: {
      type: 'object',
      properties: {
        title: { type: 'string', description: '画板标题' },
        group: { type: 'string', description: '可选所属文件夹名称' },
        defaultLayout: { type: 'string', enum: ['row', 'grid', 'freeform'] },
        dcHtml: { type: 'string', description: '可选：单文件便携 .dc.html 全文' },
        frames: {
          type: 'array',
          description: '可选：初始独立 HTML 画框数组',
          items: {
            type: 'object',
            properties: {
              code: { type: 'string' },
              title: { type: 'string' },
              file: { type: 'string' },
              width: { type: 'number' },
              height: { type: 'number' },
              html: { type: 'string' },
            },
            required: ['code', 'title', 'html'],
          },
        },
      },
      required: ['title'],
      additionalProperties: false,
    },
  },
  {
    name: 'cds_board_put_frame',
    description:
      '向指定自由画板推入或更新单张独立 HTML 画框，支持附带画框正上方的结构化方案说明便签（定义/做法/代价）及流程连线。',
    inputSchema: {
      type: 'object',
      properties: {
        boardId: { type: 'string', description: '目标画板编号，如 BRD-9F2A' },
        code: { type: 'string', description: '画框短代号，如 1a、1b、方案A' },
        title: { type: 'string', description: '画框标题' },
        file: { type: 'string', description: '文件名，如 1b-queue.html' },
        width: { type: 'number', description: '视口宽度（如 375 或 760）' },
        height: { type: 'number', description: '视口高度（如 660 或 520）' },
        html: { type: 'string', description: '完整自包含 HTML5 源码（不含任何密钥）' },
        connectFrom: { type: 'string', description: '可选：从哪张画框代号拉出一条流程箭头连向本画框' },
        edgeLabel: { type: 'string', description: '可选：流程连线标签文字' },
        note: {
          type: 'object',
          description: '可选：摆放在画框正上方的方案说明便签（对标 Claude Design 方案说明卡）',
          properties: {
            title: { type: 'string' },
            definition: { type: 'string', description: '这块屏幕的本质定义是什么' },
            approach: { type: 'string', description: '具体设计做法与信息层级' },
            tradeoff: { type: 'string', description: '已知代价与边界取舍' },
            color: { type: 'string', enum: ['neutral', 'violet', 'amber', 'emerald'] },
          },
        },
      },
      required: ['boardId', 'code', 'title', 'html'],
      additionalProperties: false,
    },
  },
  {
    name: 'cds_board_put_note',
    description: '在自由画板上新增或更新 JSON Canvas 1.0 标准方案说明便签与画框间流程箭头连线。',
    inputSchema: {
      type: 'object',
      properties: {
        boardId: { type: 'string' },
        note: {
          type: 'object',
          properties: {
            id: { type: 'string' },
            title: { type: 'string' },
            definition: { type: 'string' },
            approach: { type: 'string' },
            tradeoff: { type: 'string' },
            text: { type: 'string' },
            linkedFrameId: { type: 'string' },
            color: { type: 'string', enum: ['neutral', 'violet', 'amber', 'emerald'] },
            x: { type: 'number' },
            y: { type: 'number' },
            width: { type: 'number' },
            height: { type: 'number' },
          },
          required: ['title'],
        },
        edge: {
          type: 'object',
          properties: {
            fromFrameCode: { type: 'string' },
            toFrameCode: { type: 'string' },
            label: { type: 'string' },
          },
          required: ['fromFrameCode', 'toFrameCode'],
        },
      },
      required: ['boardId'],
      additionalProperties: false,
    },
  },
  {
    name: 'cds_board_pull_winner',
    description: '拉取画板上已拍板胜出（或指定代号）的画框 HTML 源码、说明便签、评审意见与 W3C DTCG 设计令牌，供正式出稿或开发落地。',
    inputSchema: {
      type: 'object',
      properties: {
        boardId: { type: 'string', description: '画板编号，如 BRD-9F2A' },
        frameCode: { type: 'string', description: '可选：指定画框代号；不填则默认拉取已拍板胜出画框或首张画框' },
      },
      required: ['boardId'],
      additionalProperties: false,
    },
  },
] as const;

export async function handleDesignBoardMcpRpc(
  projectId: string,
  actor: DesignActor,
  boardService: DesignBoardService,
  rawBody: unknown,
): Promise<{ status: number; body?: JsonRpcResponse | JsonRpcResponse[] }> {
  if (Array.isArray(rawBody)) {
    if (!rawBody.length || rawBody.length > 20) {
      return {
        status: 400,
        body: { jsonrpc: '2.0', id: null, error: { code: -32600, message: '无效的 JSON-RPC 批处理请求' } },
      };
    }
    const responses: JsonRpcResponse[] = [];
    for (const item of rawBody) {
      const single = await handleSingleRpc(projectId, actor, boardService, item);
      if (single) responses.push(single);
    }
    return responses.length ? { status: 200, body: responses } : { status: 202 };
  }

  const single = await handleSingleRpc(projectId, actor, boardService, rawBody);
  if (!single) return { status: 202 };
  return { status: 200, body: single };
}

async function handleSingleRpc(
  projectId: string,
  actor: DesignActor,
  boardService: DesignBoardService,
  raw: unknown,
): Promise<JsonRpcResponse | null> {
  if (!raw || typeof raw !== 'object') {
    return { jsonrpc: '2.0', id: null, error: { code: -32600, message: '请求须为 JSON-RPC 2.0 对象' } };
  }
  const req = raw as JsonRpcRequest;
  const hasId = req.id !== undefined;
  const id = req.id ?? null;
  const method = typeof req.method === 'string' ? req.method : '';

  if (!method) {
    return { jsonrpc: '2.0', id, error: { code: -32600, message: '缺少 JSON-RPC method 字段' } };
  }

  // Notifications (e.g., notifications/initialized) do not expect a JSON-RPC reply
  if (!hasId && method.startsWith('notifications/')) {
    return null;
  }

  if (method === 'initialize') {
    const requestedVersion =
      typeof req.params?.protocolVersion === 'string' ? req.params.protocolVersion : '2025-03-26';
    const negotiated = SUPPORTED_PROTOCOLS.has(requestedVersion) ? requestedVersion : '2025-03-26';
    return {
      jsonrpc: '2.0',
      id,
      result: {
        protocolVersion: negotiated,
        capabilities: {
          tools: { listChanged: false },
        },
        serverInfo: {
          name: 'cds-design-boards',
          version: '1.0.0',
        },
        instructions:
          'CDS 设计自由画板 MCP 服务：用于在同一个《设计》工作区内创建 2D 多 HTML 探索画板、推入方案画面与说明便签，并拉取拍板胜出方案。',
      },
    };
  }

  if (method === 'ping') {
    return { jsonrpc: '2.0', id, result: {} };
  }

  if (method === 'tools/list') {
    return {
      jsonrpc: '2.0',
      id,
      result: {
        tools: DESIGN_BOARD_MCP_TOOLS,
      },
    };
  }

  if (method === 'tools/call') {
    const toolName = typeof req.params?.name === 'string' ? req.params.name : '';
    const args =
      req.params?.arguments && typeof req.params.arguments === 'object'
        ? (req.params.arguments as Record<string, unknown>)
        : {};

    try {
      const text = await executeBoardMcpTool(projectId, actor, boardService, toolName, args);
      return {
        jsonrpc: '2.0',
        id,
        result: {
          content: [{ type: 'text', text }],
          isError: false,
        },
      };
    } catch (err) {
      const msg =
        err instanceof PlanningError
          ? `[${err.code}] ${err.message}`
          : err instanceof Error
            ? err.message
            : '画板 MCP 工具执行失败';
      return {
        jsonrpc: '2.0',
        id,
        result: {
          content: [{ type: 'text', text: msg }],
          isError: true,
        },
      };
    }
  }

  return {
    jsonrpc: '2.0',
    id,
    error: { code: -32601, message: `未知的 MCP 方法：${method}` },
  };
}

async function executeBoardMcpTool(
  projectId: string,
  actor: DesignActor,
  boardService: DesignBoardService,
  toolName: string,
  args: Record<string, unknown>,
): Promise<string> {
  if (toolName === 'cds_board_list') {
    const boards = await boardService.list(projectId, actor, { summary: true });
    return JSON.stringify(
      {
        projectId,
        count: boards.length,
        boards: boards.map(b => ({
          id: b.id,
          title: b.title,
          frameCount: b.frames.length,
          noteCount: b.notes?.length ?? 0,
          edgeCount: b.edges?.length ?? 0,
          winnerFrameId: b.winnerFrameId ?? null,
          promotedDesignKey: b.promotedDesignKey ?? null,
          referencedByDesignId: b.referencedByDesignId ?? null,
          updatedAt: b.updatedAt,
        })),
      },
      null,
      2,
    );
  }

  if (toolName === 'cds_board_get') {
    const board = await boardService.get(projectId, actor, args.boardId);
    return JSON.stringify(board, null, 2);
  }

  if (toolName === 'cds_board_create') {
    const created = await boardService.create(projectId, actor, args);
    return JSON.stringify(
      {
        boardId: created.board.id,
        title: created.board.title,
        frameCount: created.board.frames.length,
        url: `/design?project=${encodeURIComponent(projectId)}&board=${encodeURIComponent(created.board.id)}`,
      },
      null,
      2,
    );
  }

  if (toolName === 'cds_board_put_frame') {
    const { boardId, ...framePayload } = args;
    const upserted = await boardService.upsertFrame(projectId, actor, boardId, framePayload);
    return JSON.stringify(
      {
        boardId: upserted.board.id,
        frameId: upserted.result.frameId,
        frameCount: upserted.board.frames.length,
        noteCount: upserted.board.notes?.length ?? 0,
        edgeCount: upserted.board.edges?.length ?? 0,
      },
      null,
      2,
    );
  }

  if (toolName === 'cds_board_put_note') {
    const MAX_NOTE_CAS_ATTEMPTS = 8;
    for (let attempt = 0; attempt < MAX_NOTE_CAS_ATTEMPTS; attempt += 1) {
      const current = await boardService.get(projectId, actor, args.boardId);
      const nextNotes = [...(current.notes ?? [])];
      const nextEdges = [...(current.edges ?? [])];

      if (args.note && typeof args.note === 'object') {
        const n = args.note as Record<string, unknown>;
        const linkedSel = typeof n.linkedFrameId === 'string' ? n.linkedFrameId.trim().toLowerCase() : '';
        const linkedFrame = linkedSel
          ? current.frames.find(f => f.id.toLowerCase() === linkedSel || f.code.toLowerCase() === linkedSel)
          : undefined;
        const explicitId = typeof n.id === 'string' && n.id.trim() ? n.id.trim() : '';
        let noteId = explicitId;
        if (!noteId) {
          if (linkedFrame) {
            noteId = `note-${linkedFrame.id}`;
          } else {
            let seq = nextNotes.length + 1;
            while (nextNotes.some(item => item.id === `note-${seq}`)) {
              seq += 1;
            }
            noteId = `note-${seq}`;
          }
        }
        const existingIdx = nextNotes.findIndex(item => item.id === noteId);
        const height = Number.isFinite(Number(n.height)) ? Math.round(Number(n.height)) : 156;
        const mergedNote = {
          ...(existingIdx >= 0 ? nextNotes[existingIdx] : {}),
          ...n,
          id: noteId,
          title: typeof n.title === 'string' ? n.title : '方案说明便签',
          x: Number.isFinite(Number(n.x))
            ? Math.round(Number(n.x))
            : linkedFrame
              ? linkedFrame.x
              : 40 + nextNotes.length * 400,
          y: Number.isFinite(Number(n.y))
            ? Math.round(Number(n.y))
            : linkedFrame
              ? linkedFrame.y - height - 16
              : -160,
          width: Number.isFinite(Number(n.width))
            ? Math.round(Number(n.width))
            : linkedFrame
              ? linkedFrame.width
              : 375,
          height,
          ...(linkedFrame ? { linkedFrameId: linkedFrame.id } : {}),
        };
        if (existingIdx >= 0) nextNotes[existingIdx] = mergedNote as (typeof nextNotes)[number];
        else nextNotes.push(mergedNote as (typeof nextNotes)[number]);
      }

      if (args.edge && typeof args.edge === 'object') {
        const e = args.edge as Record<string, unknown>;
        const fromCode = String(e.fromFrameCode ?? '').trim().toLowerCase();
        const toCode = String(e.toFrameCode ?? '').trim().toLowerCase();
        const fromF = current.frames.find(f => f.code.toLowerCase() === fromCode || f.id.toLowerCase() === fromCode);
        const toF = current.frames.find(f => f.code.toLowerCase() === toCode || f.id.toLowerCase() === toCode);
        if (fromF && toF && fromF.id !== toF.id) {
          const edgeId = `edge-${fromF.code}-${toF.code}`.replace(/[^a-zA-Z0-9_-]/g, '-');
          const existingEdgeIdx = nextEdges.findIndex(
            item => item.fromNode === fromF.id && item.toNode === toF.id,
          );
          const nextLabel = typeof e.label === 'string' && e.label.trim() ? e.label.trim() : undefined;
          if (existingEdgeIdx >= 0) {
            if (nextLabel !== undefined) {
              nextEdges[existingEdgeIdx] = { ...nextEdges[existingEdgeIdx], label: nextLabel };
            }
          } else {
            nextEdges.push({
              id: edgeId,
              fromNode: fromF.id,
              toNode: toF.id,
              ...(nextLabel ? { label: nextLabel } : {}),
            });
          }
        }
      }

      try {
        const updated = await boardService.update(projectId, actor, current.id, {
          expectedRevision: current.revision ?? 1,
          notes: nextNotes,
          edges: nextEdges,
        });
        return JSON.stringify(
          {
            boardId: updated.board.id,
            noteCount: updated.board.notes?.length ?? 0,
            edgeCount: updated.board.edges?.length ?? 0,
          },
          null,
          2,
        );
      } catch (err) {
        if (
          err instanceof PlanningError &&
          err.code === 'board_revision_conflict' &&
          attempt + 1 < MAX_NOTE_CAS_ATTEMPTS
        ) {
          continue;
        }
        throw err;
      }
    }
    return rejectPlanning(409, 'board_revision_conflict', '并发写入画板便签冲突过多，请稍后重试');
  }

  if (toolName === 'cds_board_pull_winner') {
    const board = await boardService.get(projectId, actor, args.boardId);
    const selector = typeof args.frameCode === 'string' ? args.frameCode.trim().toLowerCase() : '';
    const target = selector
      ? board.frames.find(f => f.code.toLowerCase() === selector || f.id.toLowerCase() === selector)
      : board.frames.find(f => f.id === board.winnerFrameId) ?? board.frames[0];
    if (!target) {
      throw new Error(`画板 ${board.id} 中未找到匹配画框`);
    }
    const linkedNote = (board.notes ?? []).find(n => n.linkedFrameId === target.id);
    return JSON.stringify(
      {
        boardId: board.id,
        boardTitle: board.title,
        isWinner: board.winnerFrameId === target.id,
        promotedDesignKey: board.promotedDesignKey ?? null,
        frame: {
          id: target.id,
          code: target.code,
          title: target.title,
          file: target.file,
          width: target.width,
          height: target.height,
          voteCount: target.votes?.length ?? 0,
          comments: target.comments ?? [],
          html: resolveBoardFrameSrcDoc(target),
        },
        note: linkedNote ?? null,
        tokens: buildW3cDesignTokensJson(board),
      },
      null,
      2,
    );
  }

  throw new Error(`不支持的画板 MCP 工具：${toolName}`);
}
