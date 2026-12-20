import {
  buildW3cDesignTokensJson,
  effectiveBoardVisibility,
  resolveBoardFrameSrcDoc,
} from '../shared/design-board.js';
import { checkBoardRevision, type DesignBoardService } from './design-board.js';
import {
  buildFrameworkCodeTemplate,
  listProjectFrameworksForMcp,
  validateFrameworkCode,
  type FrameworkTemplateRequest,
  type FrameworkValidateRequest,
} from './design-framework-template.js';
import type { DesignActor, DesignWorkspaceService } from './design-workspace.js';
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
    description:
      '列出当前项目（含同仓联合项目共享池）的全部 2D 自由探索画板（BRD-*）。画板权限默认随 CDS 项目走，免申请 design-publish 权限，拥有项目权限的成员与项目凭据均共享访问与编辑。',
    inputSchema: {
      type: 'object',
      properties: {},
      additionalProperties: false,
    },
  },
  {
    name: 'cds_board_get',
    description: '按画板编号直达读取指定自由画板（BRD-XXXX）的完整空间坐标、方案说明便签、流程连线、投票评论、已标记版本与全部 HTML 画框；可传 version 读取特定历史版本快照。',
    inputSchema: {
      type: 'object',
      properties: {
        boardId: { type: 'string', description: '画板编号，如 BRD-9F2A' },
        version: { type: 'integer', minimum: 1, description: '可选：读取已标记的指定版本号（如 1 表示 V1）' },
      },
      required: ['boardId'],
      additionalProperties: false,
    },
  },
  {
    name: 'cds_board_create',
    description:
      '创建一张新的 2D 自由探索画板（免申请 design-publish 权限，权限默认随 CDS 项目走，同仓联合项目共享同一存储槽位；默认双排矩阵排布；严禁智能体擅自制造未登记的 group 文件夹）。【重要存取规范】同一张画布只承载「当前版本的多个业务页面（如 01-overview、02-detail）」或「同一轮并行对比方案（如 plan-a、plan-b）」，纵向版本演进（V1 -> V2）必须存入画板 versions 快照历史，严禁把 V1/V2 新旧版本平铺在同一画布上。',
    inputSchema: {
      type: 'object',
      properties: {
        title: { type: 'string', description: '画板标题' },
        group: { type: 'string', description: '可选：仅限填入项目中已存在的文件夹名称；未明确指定时请留空归入根目录' },
        defaultLayout: {
          type: 'string',
          enum: ['row', 'grid', 'freeform'],
          description: '可选：排布预设（grid 双排矩阵 / row 一行并排 / freeform 适屏顺序铺满）',
        },
        tagVersion: {
          oneOf: [{ type: 'boolean' }, { type: 'string' }],
          description: '可选：创建完成时同步标记初始版本（true 或自定义版本标题，如 "V1 初稿"）',
        },
        versionNote: { type: 'string', description: '可选：初始版本备注说明' },
        visibility: {
          type: 'string',
          enum: ['personal', 'team'],
          description: '可选：兼容保留字段（画板默认随项目权限共享，传 team 即可）',
        },
        ownerId: {
          type: 'string',
          description: '可选：记录发起成员 ID（仅作溯源展示，不限制项目成员共享编辑）',
        },
        ownerLabel: {
          type: 'string',
          description: '可选：记录发起成员展示名称',
        },
        teamId: {
          type: 'string',
          description: '可选：兼容保留字段',
        },
        teamLabel: {
          type: 'string',
          description: '可选：兼容保留字段',
        },
        empty: {
          type: 'boolean',
          description: '可选：未传 frames 时是否创建空画板（MCP 默认 true，不注入示例假画框）',
        },
        dcHtml: { type: 'string', description: '可选：单文件便携 .dc.html 全文' },
        frames: {
          type: 'array',
          description: '可选：初始独立 HTML 画框数组（支持 order 规定顺序、note 便签与 connectFrom 连线；桌面推荐 1280x800/1440x900，移动 9:16 推荐 390x844/375x812）',
          items: {
            type: 'object',
            properties: {
              code: { type: 'string', description: '屏幕或方案稳定代号，如 01-overview、02-detail 或 plan-a（禁止使用 1a/2a 把版本号编进代号）' },
              order: { type: 'integer', minimum: 1, description: '可选：显式规定阅读与排布顺序（1, 2, 3...）' },
              title: { type: 'string' },
              file: { type: 'string' },
              width: { type: 'number' },
              height: { type: 'number' },
              html: { type: 'string' },
              connectFrom: { type: 'string' },
              edgeLabel: { type: 'string' },
              note: {
                type: 'object',
                properties: {
                  title: { type: 'string' },
                  definition: { type: 'string' },
                  approach: { type: 'string' },
                  tradeoff: { type: 'string' },
                  color: { type: 'string', enum: ['neutral', 'violet', 'amber', 'emerald'] },
                },
              },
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
      '新增或按相同 code 原地更新单张 HTML 画框（可附带便签、连线与 order 顺序）。【严禁同场堆叠多版本】code 代表「屏幕槽位或同轮对比方案」（如 01-overview、02-detail、plan-a），不代表版本号！单屏升级 V2 时必须复用同一个 code 原地覆盖并传 tagVersion；若 V2 整体重构了多张屏幕清单，请改用 cds_board_replace_frames 整版替换当前画布，严禁在已有 01..06 旁边再追加 v2-01..v2-08 或 2a..2h！修改已有画框前先用 cds_board_get 读原稿并带上 expectedRevision。',
    inputSchema: {
      type: 'object',
      properties: {
        boardId: { type: 'string', description: '目标画板编号，如 BRD-9F2A' },
        expectedRevision: { type: 'integer', minimum: 1, description: '修改已有画框时填写开始编辑时的 revision' },
        baseVersion: { type: 'integer', minimum: 1, description: '可选：基于已标记的某个画板版本号（如 1 表示 V1）校验并提交改动' },
        tagVersion: {
          oneOf: [{ type: 'boolean' }, { type: 'string' }],
          description: '可选：本次画框提交后同步将画板标记为一个新版本（true 或自定义版本标题，如 "V2 优化局部交互"）',
        },
        versionNote: { type: 'string', description: '可选：新标记版本的说明' },
        requestId: { type: 'string', description: '请求编号，网络重试时沿用' },
        code: { type: 'string', description: '屏幕槽位稳定代号，如 01-overview、02-detail、plan-a（同屏迭代必须复用原 code 原地覆盖，严禁拼入版本号造新框）' },
        order: { type: 'integer', minimum: 1, description: '可选：显式规定阅读与适屏排布顺序（1, 2, 3...；手机 9:16 画框建议排在桌面主流程之后成组编号）' },
        title: { type: 'string', description: '画框标题（写业务页面名，勿堆砌 V1/V2 前缀）' },
        file: { type: 'string', description: '文件名，如 02-detail.html' },
        width: { type: 'number', description: '视口宽度（桌面推荐 1280 或 1440，移动 9:16 推荐 390 或 375）' },
        height: { type: 'number', description: '视口高度（桌面推荐 800 或 900，移动 9:16 推荐 844 或 812）' },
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
    name: 'cds_board_replace_frames',
    description:
      '【V1 -> V2 整版迭代专用】用新版本的完整屏幕清单一次性替换当前画布上的画框集：若替换前上一版尚未打快照，系统自动先留存上一版快照到顶栏「版本」历史，随后以新版画框干净替换画布、按 order 顺序横平竖直排布并自动标记新版本（如 V2）。整套重做或屏幕数量变化时必须调用本工具，严禁把新旧两版画框同时留在画布上！',
    inputSchema: {
      type: 'object',
      properties: {
        boardId: { type: 'string', description: '目标画板编号，如 BRD-9F2A' },
        title: { type: 'string', description: '可选：同步更新画板标题' },
        defaultLayout: {
          type: 'string',
          enum: ['row', 'grid', 'freeform'],
          description: '可选：排布预设（grid 双排矩阵 / row 一行并排 / freeform 适屏顺序铺满）',
        },
        expectedRevision: { type: 'integer', minimum: 1, description: '可选：编辑前读取的画板 revision' },
        tagVersion: {
          oneOf: [{ type: 'boolean' }, { type: 'string' }],
          description: '可选：新版本标题（默认 true 自动递增，推荐传入如 "V2 围绕速度标准重新设计"）',
        },
        versionNote: { type: 'string', description: '可选：本版迭代改动摘要' },
        requestId: { type: 'string', description: '可选：幂等请求编号' },
        frames: {
          type: 'array',
          minItems: 1,
          description: '新版本的完整画框列表（按 order 或数组顺序横平竖直排布）',
          items: {
            type: 'object',
            properties: {
              code: { type: 'string', description: '屏幕代号，如 01-overview、02-detail' },
              order: { type: 'integer', minimum: 1, description: '可选：阅读与排布顺序（1, 2, 3...）' },
              title: { type: 'string' },
              file: { type: 'string' },
              width: { type: 'number' },
              height: { type: 'number' },
              html: { type: 'string' },
              connectFrom: { type: 'string' },
              edgeLabel: { type: 'string' },
              note: {
                type: 'object',
                properties: {
                  title: { type: 'string' },
                  definition: { type: 'string' },
                  approach: { type: 'string' },
                  tradeoff: { type: 'string' },
                  color: { type: 'string', enum: ['neutral', 'violet', 'amber', 'emerald'] },
                },
              },
            },
            required: ['code', 'title', 'html'],
          },
        },
      },
      required: ['boardId', 'frames'],
      additionalProperties: false,
    },
  },
  {
    name: 'cds_board_delete_frame',
    description: '从自由画板当前版本移除指定的废弃画框（按 code 或 frameId），并同步清理关联它的便签与连线（历史版本快照不受影响）。',
    inputSchema: {
      type: 'object',
      properties: {
        boardId: { type: 'string', description: '画板编号，如 BRD-9F2A' },
        frameCode: { type: 'string', description: '要移除的画框代号或 ID' },
        arrangeLayout: { type: 'boolean', description: '可选：移除后是否自动重排剩余画框，默认 true' },
        expectedRevision: { type: 'integer', minimum: 1, description: '可选：乐观锁修订号' },
        tagVersion: {
          oneOf: [{ type: 'boolean' }, { type: 'string' }],
          description: '可选：移除后同步标记新版本',
        },
        versionNote: { type: 'string', description: '可选：版本说明' },
      },
      required: ['boardId', 'frameCode'],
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
        expectedRevision: { type: 'integer', minimum: 1, description: '修改已有便签或连线时填写编辑前的画板修订号' },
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
    name: 'cds_board_list_versions',
    description: '列出指定自由画板已标记的全部里程碑版本（V1、V2...），便于查看历史快照、按版本续改或回滚。',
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
    name: 'cds_board_tag_version',
    description: '将指定自由画板当前状态标记为一个可回滚的里程碑版本（如 V1、V2）。',
    inputSchema: {
      type: 'object',
      properties: {
        boardId: { type: 'string', description: '画板编号，如 BRD-9F2A' },
        label: { type: 'string', description: '可选：版本名称（不填默认 V1、V2...）' },
        note: { type: 'string', description: '可选：本版改动摘要或回滚锚点说明' },
        expectedRevision: { type: 'integer', minimum: 1, description: '可选：乐观锁修订号' },
      },
      required: ['boardId'],
      additionalProperties: false,
    },
  },
  {
    name: 'cds_board_rollback_version',
    description: '将自由画板一键回滚恢复到指定历史版本快照（保留版本记录，回滚后仍可再次前进或回退）。',
    inputSchema: {
      type: 'object',
      properties: {
        boardId: { type: 'string', description: '画板编号，如 BRD-9F2A' },
        version: { type: 'integer', minimum: 1, description: '目标版本号，如 1 表示回滚到 V1' },
        tagVersion: {
          oneOf: [{ type: 'boolean' }, { type: 'string' }],
          description: '可选：回滚后是否同时打一个新版本标记',
        },
        note: { type: 'string', description: '可选：回滚原因说明' },
      },
      required: ['boardId', 'version'],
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
        handoff: { type: 'integer', minimum: 1, description: '正式需求中的选定快照序号，读取当时选中画框、全部批注与结构化微调' },
        frameCode: { type: 'string', description: '可选：指定画框代号；不填则默认拉取已拍板胜出画框或首张画框' },
      },
      required: ['boardId'],
      additionalProperties: false,
    },
  },
  {
    name: 'cds_framework_list',
    description: '列出当前项目已采用与可用的设计框架（如 FW-CDS-UI、FW-MAP-ADMIN、FW-LLMGW、FW-FIELD-MOBILE），包含已采用版本、三级约束档位、模块目录与外壳组件契约。',
    inputSchema: {
      type: 'object',
      properties: {},
      additionalProperties: false,
    },
  },
  {
    name: 'cds_framework_get_template',
    description: '按指定设计框架获取完整契约与可运行代码框架模板（含双主题根令牌 tokensCss、正式 React TSX 页面骨架、prototype-build 构建工程包、以及 1:1 真实外壳 HTML5 交互原型模板）。开发新页面或新原型前必须先调用此工具。',
    inputSchema: {
      type: 'object',
      properties: {
        frameworkId: { type: 'string', description: '设计框架编号，如 FW-CDS-UI、FW-MAP-ADMIN、FW-LLMGW、FW-FIELD-MOBILE' },
        featureTitle: { type: 'string', description: '可选：新功能中文标题，将直接写入生成的代码框架骨架' },
        featureSubtitle: { type: 'string', description: '可选：新功能一句话业务副标题' },
        featureSlug: { type: 'string', description: '可选：英文短横线代号，如 tls-domain-inspector' },
        featureRoute: { type: 'string', description: '可选：前端路由路径，如 /tls-domain-inspector' },
        navActiveKey: { type: 'string', description: '可选：左侧导航高亮项 key，如 status、projects、task-schedule' },
        target: {
          type: 'string',
          enum: ['all', 'react-tsx', 'prototype-bundle', 'html-prototype'],
          description: '可选：需要返回的代码模板形态，默认 all 返回全套代码框架',
        },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'cds_framework_validate',
    description: '对基于框架模板开发的 React TSX、CSS 或 HTML5 交互原型源码执行自动门禁合规校验（检查零 Emoji、零部署域名硬编码、白天主题零暗色泄漏、85% rem 尺度零 >3px 字面量、主按钮对比度、真实公共外壳地标与 375px 响应式断点）。',
    inputSchema: {
      type: 'object',
      properties: {
        frameworkId: { type: 'string', description: '目标设计框架编号，默认 FW-CDS-UI' },
        tsx: { type: 'string', description: '可选：待校验的 React TSX 组件源码' },
        css: { type: 'string', description: '可选：待校验的 CSS 样式源码' },
        html: { type: 'string', description: '可选：待校验的自包含 HTML5 原型源码' },
        tier: { type: 'string', enum: ['strict', 'standard', 'loose'], description: '可选：覆盖校验的约束档位' },
        strict: { type: 'boolean', description: '可选：设为 true 时任何警告也按不通过阻断，推荐自检时开启' },
      },
      additionalProperties: false,
    },
  },
] as const;

export async function handleDesignBoardMcpRpc(
  projectId: string,
  actor: DesignActor,
  boardService: DesignBoardService,
  rawBody: unknown,
  workspaceService?: Pick<DesignWorkspaceService, 'workspace'> & Partial<Pick<DesignWorkspaceService, 'frameworksSnapshot'>>,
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
      const single = await handleSingleRpc(projectId, actor, boardService, item, workspaceService);
      if (single) responses.push(single);
    }
    return responses.length ? { status: 200, body: responses } : { status: 202 };
  }

  const single = await handleSingleRpc(projectId, actor, boardService, rawBody, workspaceService);
  if (!single) return { status: 202 };
  return { status: 200, body: single };
}

async function handleSingleRpc(
  projectId: string,
  actor: DesignActor,
  boardService: DesignBoardService,
  raw: unknown,
  workspaceService?: Pick<DesignWorkspaceService, 'workspace'> & Partial<Pick<DesignWorkspaceService, 'frameworksSnapshot'>>,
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
          'CDS 设计框架与自由画板 MCP 服务：Demo 与前端界面探索优先创建自由画板（免申请 design-publish 权限，权限默认随 CDS 项目走，同仓联合项目共享同一存储槽位；正式设计稿 DSN-* 才需 design-publish 权限）。先调用 cds_framework_list / cds_framework_get_template 拉取权威代码框架模板，完成后调用 cds_framework_validate 执行合规自检，再通过 cds_board_create / cds_board_put_frame 推入自由画板。版本演进（V1 -> V2）必须通过复用相同 code 原地覆盖或调用 cds_board_replace_frames 整版替换并打 tagVersion 存入版本历史，严禁把 V1 与 V2 新旧画框同时堆在同一张画布上。',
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
      const text = await executeBoardMcpTool(projectId, actor, boardService, toolName, args, workspaceService);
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
  workspaceService?: Pick<DesignWorkspaceService, 'workspace'> & Partial<Pick<DesignWorkspaceService, 'frameworksSnapshot'>>,
): Promise<string> {
  if (
    toolName === 'cds_framework_list' ||
    toolName === 'cds_framework_get_template' ||
    toolName === 'cds_framework_validate'
  ) {
    if (!actor?.permissions?.includes('read')) {
      rejectPlanning(404, 'design_not_found', '没有可访问的设计项目');
    }
    const workspace = workspaceService
      ? workspaceService.frameworksSnapshot
        ? await workspaceService.frameworksSnapshot(projectId, actor)
        : await workspaceService.workspace(projectId, actor, { summary: true })
      : undefined;
    if (toolName === 'cds_framework_list') {
      return JSON.stringify(listProjectFrameworksForMcp(projectId, workspace), null, 2);
    }
    if (toolName === 'cds_framework_get_template') {
      return JSON.stringify(
        buildFrameworkCodeTemplate(projectId, workspace, args as FrameworkTemplateRequest),
        null,
        2,
      );
    }
    return JSON.stringify(
      validateFrameworkCode(projectId, workspace, args as FrameworkValidateRequest),
      null,
      2,
    );
  }
  if (toolName === 'cds_board_list') {
    const boards = await boardService.list(projectId, actor, { summary: true });
    return JSON.stringify(
      {
        projectId,
        count: boards.length,
        boards: boards.map(b => ({
          id: b.id,
          title: b.title,
          visibility: effectiveBoardVisibility(b),
          ownerId: b.ownerId ?? b.author.id,
          teamId: b.teamId ?? null,
          revision: b.revision ?? 1,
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
    const board = await boardService.get(projectId, actor, args.boardId, undefined, args.version);
    return JSON.stringify(board, null, 2);
  }

  if (toolName === 'cds_board_list_versions') {
    const listed = await boardService.listVersions(projectId, actor, args.boardId);
    return JSON.stringify(listed, null, 2);
  }

  if (toolName === 'cds_board_tag_version') {
    const tagged = await boardService.createVersion(projectId, actor, args.boardId, {
      label: args.label,
      note: args.note,
      expectedRevision: args.expectedRevision,
    });
    return JSON.stringify(
      {
        boardId: tagged.board.id,
        revision: tagged.board.revision ?? 1,
        version: tagged.version,
      },
      null,
      2,
    );
  }

  if (toolName === 'cds_board_rollback_version') {
    const rolled = await boardService.rollbackVersion(projectId, actor, args.boardId, args.version, {
      tagVersion: args.tagVersion,
      note: args.note,
    });
    return JSON.stringify(
      {
        boardId: rolled.board.id,
        revision: rolled.board.revision ?? 1,
        rolledBackTo: rolled.rolledBackTo,
        frameCount: rolled.board.frames.length,
      },
      null,
      2,
    );
  }

  if (toolName === 'cds_board_create') {
    const hasExplicitFrames = Array.isArray(args.frames);
    const createPayload =
      !hasExplicitFrames && !args.dcHtml ? { ...args, empty: args.empty ?? true } : args;
    const created = await boardService.create(projectId, actor, createPayload);
    return JSON.stringify(
      {
        boardId: created.board.id,
        title: created.board.title,
        visibility: effectiveBoardVisibility(created.board),
        ownerId: created.board.ownerId ?? created.board.author.id,
        teamId: created.board.teamId ?? null,
        revision: created.board.revision ?? 1,
        frameCount: created.board.frames.length,
        noteCount: created.board.notes?.length ?? 0,
        edgeCount: created.board.edges?.length ?? 0,
        latestVersion: created.board.versions?.at(-1)?.version ?? null,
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
        reused: upserted.reused,
        revision: upserted.board.revision ?? 1,
        frameCount: upserted.board.frames.length,
        noteCount: upserted.board.notes?.length ?? 0,
        edgeCount: upserted.board.edges?.length ?? 0,
        latestVersion: upserted.board.versions?.at(-1)?.version ?? null,
      },
      null,
      2,
    );
  }

  if (toolName === 'cds_board_replace_frames') {
    const { boardId, ...replacePayload } = args;
    const replaced = await boardService.replaceFrames(projectId, actor, boardId, replacePayload);
    return JSON.stringify(
      {
        boardId: replaced.board.id,
        reused: replaced.reused,
        revision: replaced.board.revision ?? 1,
        frameCount: replaced.board.frames.length,
        frameCodes: replaced.board.frames.map(f => f.code),
        noteCount: replaced.board.notes?.length ?? 0,
        edgeCount: replaced.board.edges?.length ?? 0,
        latestVersion: replaced.board.versions?.at(-1)?.version ?? null,
      },
      null,
      2,
    );
  }

  if (toolName === 'cds_board_delete_frame') {
    const { boardId, frameCode, ...delPayload } = args;
    const deleted = await boardService.deleteFrame(projectId, actor, boardId, frameCode, {
      arrangeLayout: delPayload.arrangeLayout ?? true,
      ...delPayload,
    });
    return JSON.stringify(
      {
        boardId: deleted.board.id,
        removedFrameId: deleted.result.frameId ?? null,
        reused: deleted.reused,
        revision: deleted.board.revision ?? 1,
        frameCount: deleted.board.frames.length,
        latestVersion: deleted.board.versions?.at(-1)?.version ?? null,
      },
      null,
      2,
    );
  }

  if (toolName === 'cds_board_put_note') {
    const MAX_NOTE_CAS_ATTEMPTS = 8;
    for (let attempt = 0; attempt < MAX_NOTE_CAS_ATTEMPTS; attempt += 1) {
      const current = await boardService.get(projectId, actor, args.boardId);
      let editsExisting = false;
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
        const prior = nextNotes[existingIdx];
        editsExisting = existingIdx >= 0;
        const height = Number.isFinite(Number(n.height)) ? Math.round(Number(n.height)) : prior?.height ?? 156;
        const mergedNote = {
          ...(existingIdx >= 0 ? nextNotes[existingIdx] : {}),
          ...n,
          id: noteId,
          title: typeof n.title === 'string' ? n.title : '方案说明便签',
          x: Number.isFinite(Number(n.x))
            ? Math.round(Number(n.x))
            : prior?.x ?? (linkedFrame
              ? linkedFrame.x
              : 40 + nextNotes.length * 400),
          y: Number.isFinite(Number(n.y))
            ? Math.round(Number(n.y))
            : prior?.y ?? (linkedFrame
              ? linkedFrame.y - height - 16
              : -160),
          width: Number.isFinite(Number(n.width))
            ? Math.round(Number(n.width))
            : prior?.width ?? (linkedFrame
              ? linkedFrame.width
              : 375),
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
              editsExisting = true;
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

      // Independent additions may retry. Never promote an edit to a newer base behind the caller's back.
      checkBoardRevision(current, args, editsExisting);
      try {
        const updated = await boardService.update(projectId, actor, current.id, {
          expectedRevision: current.revision ?? 1,
          notes: nextNotes,
          edges: nextEdges,
        });
        return JSON.stringify(
          {
            boardId: updated.board.id,
            revision: updated.board.revision ?? 1,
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
          args.expectedRevision === undefined &&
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
    if (args.handoff !== undefined) {
      if (typeof args.handoff !== 'number' || args.frameCode !== undefined) throw new Error('选定快照请单独指定 handoff 编号');
      return JSON.stringify(await boardService.handoffSnapshot(projectId, actor, args.boardId, args.handoff));
    }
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
