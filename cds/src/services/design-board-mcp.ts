import {
  buildBoardSheetSummaries,
  buildW3cDesignTokensJson,
  effectiveBoardVisibility,
  ensureBoardSheets,
  resolveBoardFrameSrcDoc,
} from '../shared/design-board.js';
import { buildDesignSourceAnchor } from '../shared/design-fidelity.js';
import type { DesignBoardService } from './design-board.js';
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

const FRAME_ITEM_SCHEMA = {
  type: 'object',
  properties: {
    code: {
      type: 'string',
      description: '屏幕或方案稳定代号，如 01-overview、02-detail 或 plan-a（推荐使用稳定功能代号，无需把纸张轮次编进代号）',
    },
    order: { type: 'integer', minimum: 1, description: '可选：显式规定阅读与排布顺序（1, 2, 3...）' },
    title: { type: 'string' },
    file: { type: 'string' },
    width: { type: 'number' },
    height: { type: 'number' },
    html: { type: 'string' },
    compareGroup: {
      type: 'string',
      description: '可选：前后对照分组标识（如 home、cards、mobile），同组内 before 与 after 画框自动配对开启「卷帘滑动针对比」（建议同组保持相同 width×height 与同尺度取景，避免一边局部放大、一边整页全屏造成卷帘视觉错愕）',
    },
    compareRole: {
      type: 'string',
      enum: ['before', 'after'],
      description: '可选：画面在对照关系中的角色（before 现状旧版 / after 改造新版）',
    },
    compareLabel: {
      type: 'string',
      description: '可选：对照场景中文标题（如「首页首屏去横线」），展示在卷帘对比顶栏与底部组条',
    },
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
} as const;

export const DESIGN_BOARD_MCP_TOOLS = [
  {
    name: 'cds_draft_list',
    description:
      '列出当前项目（含同仓联合项目共享池）的全部设计草稿（BRD-*）及其纸张目录。草稿免申请 design-publish 权限，权限随 CDS 项目共享；开始设计前请先调用本工具查找同主题已有草稿，避免重复新建。',
    inputSchema: {
      type: 'object',
      properties: {},
      additionalProperties: false,
    },
  },
  {
    name: 'cds_draft_get',
    description:
      '按草稿编号直达读取指定设计草稿（BRD-XXXX）的当前查看纸张全部 HTML 画框、方案说明便签、流程连线、投票评论以及全部纸张目录摘要（sheetSummaries）；可传 sheetId 读取指定纸张，默认不重复内联其他纸张 HTML 以保护上下文窗口（需全量纸张 HTML 可传 includeAllSheets: true）。',
    inputSchema: {
      type: 'object',
      properties: {
        boardId: { type: 'string', description: '草稿编号，如 BRD-9F2A（同 draftId）' },
        draftId: { type: 'string', description: '草稿编号别名，如 BRD-9F2A' },
        sheetId: { type: 'string', description: '可选：指定要查看的纸张 ID、序号或标题' },
        includeAllSheets: {
          type: 'boolean',
          description: '可选：默认 false（仅返回目标纸张完整画框 HTML 与全部纸张目录摘要 sheetSummaries）；设为 true 时额外返回所有纸张完整 HTML',
        },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'cds_draft_create',
    description:
      '创建一份设计草稿（免申请 design-publish 权限，权限随 CDS 项目共享，默认双排矩阵排布；禁止擅自制造未登记的 group 文件夹）。【单对话单草稿硬约束】同一个对话或同一个业务主题必须始终只使用一份草稿！请传入稳定的 topicKey（如 perf-monitor）：当同项目已存在相同 topicKey 的草稿时，系统会自动复用该草稿并将新画面作为新「纸张」加入，严禁同一功能新建两份草稿！',
    inputSchema: {
      type: 'object',
      properties: {
        title: { type: 'string', description: '草稿标题' },
        topicKey: {
          type: 'string',
          description: '推荐必填：本次对话或功能主题的稳定代号（如 perf-monitor）。相同 topicKey 自动归并到同一份草稿的新纸张，杜绝重复草稿',
        },
        sheetTitle: { type: 'string', description: '可选：首张页面名称，如 "单表基准"（留空默认 "纸张 1"，切勿加 "纸张 1 · " 前缀）' },
        group: { type: 'string', description: '可选：仅限填入项目中已存在的文件夹名称；未明确指定时请留空归入根目录' },
        tags: {
          type: 'array',
          items: { type: 'string' },
          description: '可选：草稿业务标签列表',
        },
        defaultLayout: {
          type: 'string',
          enum: ['grid', 'compare-2', 'grid-4', 'autofit', 'row', 'freeform'],
          description: '可选：结构化排布预设（compare-2 双列对比[2x2/2xN] / grid-4 四列矩阵[4x4/4xN] / autofit 适屏铺满 / grid 双排智能 / row 单行流程）',
        },
        visibility: {
          type: 'string',
          enum: ['personal', 'team'],
          description: '可选：兼容保留字段（草稿默认随项目权限共享）',
        },
        ownerId: { type: 'string', description: '可选：记录发起成员 ID' },
        ownerLabel: { type: 'string', description: '可选：记录发起成员展示名称' },
        empty: {
          type: 'boolean',
          description: '可选：未传 frames 时是否创建空白首张纸（MCP 默认 true，不注入示例假画框）',
        },
        forceNew: {
          type: 'boolean',
          description: '可选：仅在用户明确要求另起一份全新独立草稿时设为 true',
        },
        dcHtml: { type: 'string', description: '可选：单文件便携 .dc.html 全文' },
        frames: {
          type: 'array',
          description: '可选：首张纸的独立 HTML 画框数组（桌面推荐 1280x800/1440x900，移动 9:16 推荐 390x844/375x812）',
          items: FRAME_ITEM_SCHEMA,
        },
      },
      required: ['title'],
      additionalProperties: false,
    },
  },
  {
    name: 'cds_draft_update',
    description: '修改设计草稿元数据（重命名草稿标题、设置 topicKey、移动文件夹 group、更新标签 tags、切换当前激活纸张 activeSheetId 或排布模式）。',
    inputSchema: {
      type: 'object',
      properties: {
        boardId: { type: 'string', description: '草稿编号，如 BRD-9F2A（同 draftId）' },
        draftId: { type: 'string', description: '草稿编号别名，如 BRD-9F2A' },
        title: { type: 'string', description: '可选：新草稿标题' },
        topicKey: { type: 'string', description: '可选：更新功能主题归并标识' },
        group: { type: ['string', 'null'], description: '可选：移入已有文件夹名，传 null 移出文件夹' },
        tags: { type: 'array', items: { type: 'string' }, description: '可选：替换标签列表' },
        activeSheetId: { type: 'string', description: '可选：切换当前激活展示的纸张 ID' },
        defaultLayout: { type: 'string', enum: ['grid', 'compare-2', 'grid-4', 'autofit', 'row', 'freeform'] },
        expectedRevision: { type: 'integer', minimum: 1 },
        requestId: { type: 'string' },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'cds_draft_delete',
    description: '删除指定的设计草稿（BRD-XXXX）。仅用于清理测试草稿或用户明确要求删除的草稿。',
    inputSchema: {
      type: 'object',
      properties: {
        boardId: { type: 'string', description: '要删除的草稿编号，如 BRD-9F2A（同 draftId）' },
        draftId: { type: 'string', description: '要删除的草稿编号别名' },
        requestId: { type: 'string' },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'cds_draft_merge',
    description: '将另一份重复草稿（sourceBoardId）的全部纸张无损并入目标草稿（boardId）作为新纸张，可选并入后自动清理来源重复草稿（deleteSource）。',
    inputSchema: {
      type: 'object',
      properties: {
        boardId: { type: 'string', description: '保留的主草稿编号，如 BRD-C54DF7（同 draftId）' },
        draftId: { type: 'string', description: '保留的主草稿编号别名' },
        sourceBoardId: { type: 'string', description: '待并入的来源草稿编号，如 BRD-1EAC59' },
        deleteSource: { type: 'boolean', description: '可选：并入成功后是否删除来源重复草稿，默认 false' },
        activate: { type: 'boolean', description: '可选：是否切换到新并入的纸张，默认 true' },
        requestId: { type: 'string' },
      },
      required: ['sourceBoardId'],
      additionalProperties: false,
    },
  },
  {
    name: 'cds_draft_sheet_list',
    description: '列出指定草稿内的全部「纸张」（Sheets）目录、每张纸的画面数量与当前激活纸张 ID。',
    inputSchema: {
      type: 'object',
      properties: {
        boardId: { type: 'string', description: '草稿编号，如 BRD-9F2A（同 draftId）' },
        draftId: { type: 'string', description: '草稿编号别名' },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'cds_draft_sheet_create',
    description:
      '【多轮演进与多方向探索首选】在同一份草稿内新增一张「纸张」（一张纸就是一块独立 2D 草稿画布，上限 24 张纸 × 每张 40 帧）。当进入新一轮改版、探索另一套方向或上一张纸已满时，必须调用本工具在原草稿内新增纸张，严禁新建第二份 BRD-* 草稿，也严禁把新旧两轮画面混堆在同一张纸上！',
    inputSchema: {
      type: 'object',
      properties: {
        boardId: { type: 'string', description: '目标草稿编号，如 BRD-9F2A（同 draftId）' },
        draftId: { type: 'string', description: '目标草稿编号别名' },
        title: { type: 'string', description: '可选：新页面名称，如 "双栏分屏优化" 或 "满宽监控方案"（留空默认 "纸张 N"，切勿冠以 "纸张 2 · " 或 "第 2 张 · " 前缀）' },
        fromSheetId: { type: 'string', description: '可选：基于已有某张纸复制一份副本再微调' },
        defaultLayout: { type: 'string', enum: ['grid', 'compare-2', 'grid-4', 'autofit', 'row', 'freeform'] },
        activate: { type: 'boolean', description: '可选：创建后是否立即激活展示此纸张，默认 true' },
        frames: {
          type: 'array',
          description: '可选：直接写入新纸张的完整 HTML 画框数组',
          items: FRAME_ITEM_SCHEMA,
        },
        expectedRevision: { type: 'integer', minimum: 1 },
        requestId: { type: 'string' },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'cds_draft_sheet_update',
    description: '重命名草稿内的某张「纸张」、调整纸张排列顺序（order）、切换激活纸张（activate: true）或重排该纸张画框布局。',
    inputSchema: {
      type: 'object',
      properties: {
        boardId: { type: 'string', description: '草稿编号，如 BRD-9F2A（同 draftId）' },
        draftId: { type: 'string', description: '草稿编号别名' },
        sheetId: { type: 'string', description: '目标纸张 ID、序号或标题' },
        title: { type: 'string', description: '可选：新纸张名称' },
        order: { type: 'integer', minimum: 1, description: '可选：调整纸张顺序（1, 2, 3...）' },
        activate: { type: 'boolean', description: '可选：设为 true 将该纸张切换为当前激活纸张' },
        defaultLayout: { type: 'string', enum: ['grid', 'compare-2', 'grid-4', 'autofit', 'row', 'freeform'] },
        arrangeLayout: { type: 'boolean', description: '可选：是否按排布模式重新对齐该纸张画面' },
        expectedRevision: { type: 'integer', minimum: 1 },
        requestId: { type: 'string' },
      },
      required: ['sheetId'],
      additionalProperties: false,
    },
  },
  {
    name: 'cds_draft_sheet_delete',
    description: '删除草稿内的指定「纸张」（草稿至少保留 1 张纸）。',
    inputSchema: {
      type: 'object',
      properties: {
        boardId: { type: 'string', description: '草稿编号，如 BRD-9F2A（同 draftId）' },
        draftId: { type: 'string', description: '草稿编号别名' },
        sheetId: { type: 'string', description: '要删除的纸张 ID、序号或标题' },
        expectedRevision: { type: 'integer', minimum: 1 },
        requestId: { type: 'string' },
      },
      required: ['sheetId'],
      additionalProperties: false,
    },
  },
  {
    name: 'cds_draft_put_frame',
    description:
      '在指定纸张（默认当前激活纸张）新增或按相同 code 原地更新单张 HTML 画框（可附带便签、连线与 order 顺序）。同屏小改请复用同一 code 原地覆盖；新一轮多屏改版请调用 cds_draft_sheet_create 新增一张纸张！修改已有画框前请先读取草稿并带上 expectedRevision。',
    inputSchema: {
      type: 'object',
      properties: {
        boardId: { type: 'string', description: '目标草稿编号，如 BRD-9F2A（同 draftId）' },
        draftId: { type: 'string', description: '目标草稿编号别名' },
        sheetId: { type: 'string', description: '可选：目标纸张 ID（默认写入当前激活纸张）' },
        expectedRevision: { type: 'integer', minimum: 1, description: '修改已有画框时填写开始编辑时的 revision' },
        requestId: { type: 'string', description: '请求编号，网络重试时沿用' },
        code: { type: 'string', description: '屏幕稳定代号，如 01-overview、02-detail、plan-a' },
        order: { type: 'integer', minimum: 1, description: '可选：显式规定阅读与适屏排布顺序（1, 2, 3...）' },
        title: { type: 'string', description: '画框标题（写清晰业务页面名）' },
        file: { type: 'string', description: '文件名，如 02-detail.html' },
        width: { type: 'number', description: '视口宽度（桌面推荐 1280 或 1440，移动 9:16 推荐 390 或 375）' },
        height: { type: 'number', description: '视口高度（桌面推荐 800 或 900，移动 9:16 推荐 844 或 812）' },
        html: { type: 'string', description: '完整自包含 HTML5 源码（不含任何密钥）' },
        compareGroup: {
          type: 'string',
          description: '可选：前后对照分组标识（如 home、cards、mobile），同组 before/after 自动生成卷帘滑动针对比组（建议同组保持相同 width×height 与同尺度取景，避免一边局部放大、一边整页全屏造成卷帘视觉错愕）',
        },
        compareRole: {
          type: 'string',
          enum: ['before', 'after'],
          description: '可选：当前画面在对照关系中的角色（before 现状旧版 / after 改造新版）',
        },
        compareLabel: {
          type: 'string',
          description: '可选：对照场景中文标题（如「首页首屏去横线」），用于卷帘对比顶栏与组切换栏',
        },
        connectFrom: { type: 'string', description: '可选：从哪张画框代号拉出一条流程箭头连向本画框' },
        edgeLabel: { type: 'string', description: '可选：流程连线标签文字' },
        note: {
          type: 'object',
          description: '可选：摆放在画框正上方的方案说明便签',
          properties: {
            title: { type: 'string' },
            definition: { type: 'string', description: '这块屏幕的本质定义是什么' },
            approach: { type: 'string', description: '具体设计做法与信息层级' },
            tradeoff: { type: 'string', description: '已知代价与边界取舍' },
            color: { type: 'string', enum: ['neutral', 'violet', 'amber', 'emerald'] },
          },
        },
      },
      required: ['code', 'title', 'html'],
      additionalProperties: false,
    },
  },
  {
    name: 'cds_draft_replace_frames',
    description:
      '用一组新 HTML 画框整页替换目标纸张（默认当前激活纸张），或设 asNewSheet: true 直接在同一份草稿内新增一张纸张承载新一轮整套画面。',
    inputSchema: {
      type: 'object',
      properties: {
        boardId: { type: 'string', description: '目标草稿编号，如 BRD-9F2A（同 draftId）' },
        draftId: { type: 'string', description: '目标草稿编号别名' },
        sheetId: { type: 'string', description: '可选：要替换的目标纸张 ID（默认当前激活纸张）' },
        asNewSheet: {
          type: 'boolean',
          description: '可选：设为 true 时保留原纸张不变，直接新增一张新纸张承载这组画面',
        },
        sheetTitle: { type: 'string', description: '可选：页面名称，如 "双栏分屏优化"（留空默认 "纸张 N"，切勿加 "纸张 N · " 前缀）' },
        title: { type: 'string', description: '可选：同步更新草稿总标题' },
        defaultLayout: {
          type: 'string',
          enum: ['grid', 'compare-2', 'grid-4', 'autofit', 'row', 'freeform'],
          description: '可选：结构化排布预设（compare-2 双列对比[2x2/2xN] / grid-4 四列矩阵[4x4/4xN] / autofit 适屏铺满 / grid 双排智能 / row 单行流程）',
        },
        expectedRevision: { type: 'integer', minimum: 1 },
        requestId: { type: 'string' },
        frames: {
          type: 'array',
          minItems: 1,
          description: '完整画框列表（按 order 或数组顺序横平竖直排布）',
          items: FRAME_ITEM_SCHEMA,
        },
      },
      required: ['frames'],
      additionalProperties: false,
    },
  },
  {
    name: 'cds_draft_delete_frame',
    description: '从草稿纸张中移除指定的画框（按 code 或 frameId），并同步清理关联它的便签与连线。',
    inputSchema: {
      type: 'object',
      properties: {
        boardId: { type: 'string', description: '草稿编号，如 BRD-9F2A（同 draftId）' },
        draftId: { type: 'string', description: '草稿编号别名' },
        sheetId: { type: 'string', description: '可选：指定纸张 ID' },
        frameCode: { type: 'string', description: '要移除的画框代号或 ID' },
        arrangeLayout: { type: 'boolean', description: '可选：移除后是否自动重排剩余画框，默认 true' },
        expectedRevision: { type: 'integer', minimum: 1 },
        requestId: { type: 'string' },
      },
      required: ['frameCode'],
      additionalProperties: false,
    },
  },
  {
    name: 'cds_draft_decide_frame',
    description: '对草稿中的指定画框执行投票赞同（vote）、发表评审简评（comment）、拍板定选（select-winner）或转为正式设计需求（promote-requirement）。',
    inputSchema: {
      type: 'object',
      properties: {
        boardId: { type: 'string', description: '草稿编号，如 BRD-9F2A（同 draftId）' },
        draftId: { type: 'string', description: '草稿编号别名' },
        sheetId: { type: 'string', description: '可选：纸张 ID' },
        frameCode: { type: 'string', description: '目标画框代号或 ID' },
        action: {
          type: 'string',
          enum: ['vote', 'comment', 'select-winner', 'promote-requirement'],
          description: '决策动作',
        },
        vote: { type: 'boolean', description: '可选：vote 动作时 true 赞同 / false 取消赞同' },
        winner: { type: 'boolean', description: '可选：select-winner 时 false 取消拍板' },
        comment: { type: 'string', description: '可选：评审简评内容' },
        designKey: { type: 'string', description: '可选：promote-requirement 时的 module/draft 标识' },
        title: { type: 'string', description: '可选：promote-requirement 时的正式设计需求标题' },
        requestId: { type: 'string' },
      },
      required: ['frameCode', 'action'],
      additionalProperties: false,
    },
  },
  {
    name: 'cds_draft_put_note',
    description: '在草稿指定纸张上新增或更新 JSON Canvas 1.0 标准方案说明便签与画框间流程箭头连线。',
    inputSchema: {
      type: 'object',
      properties: {
        boardId: { type: 'string', description: '草稿编号，如 BRD-9F2A（同 draftId）' },
        draftId: { type: 'string', description: '草稿编号别名' },
        sheetId: { type: 'string', description: '可选：目标纸张 ID' },
        expectedRevision: { type: 'integer', minimum: 1 },
        requestId: { type: 'string' },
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
            id: { type: 'string' },
            fromFrameCode: { type: 'string' },
            toFrameCode: { type: 'string' },
            label: { type: 'string' },
          },
          required: ['fromFrameCode', 'toFrameCode'],
        },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'cds_draft_delete_note',
    description: '删除草稿纸张上的指定方案说明便签（noteId / 关联画框代号）或流程连线（edgeId）。',
    inputSchema: {
      type: 'object',
      properties: {
        boardId: { type: 'string', description: '草稿编号，如 BRD-9F2A（同 draftId）' },
        draftId: { type: 'string', description: '草稿编号别名' },
        sheetId: { type: 'string', description: '可选：目标纸张 ID' },
        noteId: { type: 'string', description: '可选：要删除的便签 ID 或其绑定的画框代号' },
        edgeId: { type: 'string', description: '可选：要删除的流程连线 ID' },
        expectedRevision: { type: 'integer', minimum: 1 },
        requestId: { type: 'string' },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'cds_draft_pull_winner',
    description: '拉取草稿中已拍板胜出（或指定代号）的画框 HTML 源码、冻结源锚点（sourceAnchor）、说明便签、评审意见与 W3C DTCG 设计令牌，供正式出稿或开发落地。',
    inputSchema: {
      type: 'object',
      properties: {
        boardId: { type: 'string', description: '草稿编号，如 BRD-9F2A（同 draftId）' },
        draftId: { type: 'string', description: '草稿编号别名' },
        sheetId: { type: 'string', description: '可选：指定纸张 ID' },
        handoff: { type: 'integer', minimum: 1, description: '正式需求中的选定快照序号' },
        frameCode: { type: 'string', description: '可选：指定画框代号；不填则默认拉取已拍板胜出画框或首张画框' },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'cds_draft_fidelity_check',
    description:
      '【草稿到正式稿/实现保真对账】将候选页面 HTML 对照源草稿（冻结 handoff 快照或指定画框）运行四维保真对账（结构骨架、标题与关键按钮文案、配色主题、无横线边框密度，可选叠加视觉像素相似度），输出可直接写入 checks/fidelity.json 以通过 G-15 门禁的标准回执。凡未声明的高危偏离都会阻断；合理偏离须通过 deviations[] 明确写出改了什么与原因。',
    inputSchema: {
      type: 'object',
      properties: {
        boardId: { type: 'string', description: '源草稿编号，如 BRD-9F2A（同 draftId）' },
        draftId: { type: 'string', description: '源草稿编号别名' },
        sheetId: { type: 'string', description: '可选：源草稿纸张 ID（未传 handoffRevision 时生效）' },
        frameCode: { type: 'string', description: '可选：源画框代号（未传 handoffRevision 时生效，默认拍板画框）' },
        handoffRevision: { type: 'integer', minimum: 1, description: '可选：拍板转正式需求时冻结的快照编号（推荐优先使用，防止后续改草稿导致基线漂移）' },
        candidateHtml: { type: 'string', description: '待对账的正式稿原型或真实实现渲染页面 HTML 全文' },
        prototypeDigest: { type: 'string', description: '可选：正式稿 dist/index.html 的 LF 规范化 SHA-256（写入 checks/fidelity.json 过 G-15 时必填）' },
        visualSimilarity: { type: 'number', minimum: 0, maximum: 100, description: '可选：Playwright 实景截图与源草稿截图的像素相似度（0-100）' },
        minScore: { type: 'number', minimum: 0, maximum: 100, description: '可选：自定义保真度及格阈值，默认 80' },
        deviations: {
          type: 'array',
          description: '可选：显式声明的合理偏离列表（禁止填「整体微调」「全页重写」等敷衍理由）',
          items: {
            type: 'object',
            properties: {
              driftId: { type: 'string', description: '可选：对应的偏离项 ID，如 layout-columns / borders-added' },
              dimension: { type: 'string', enum: ['layout', 'copy', 'palette', 'borders', 'visual'] },
              what: { type: 'string', description: '具体改动内容（至少 4 字）' },
              why: { type: 'string', description: '改动原因（至少 4 字）' },
            },
            required: ['dimension', 'what', 'why'],
          },
        },
      },
      required: ['candidateHtml'],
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
          name: 'cds-design-drafts',
          version: '2.0.0',
        },
        instructions:
          'CDS 设计框架与设计草稿 MCP 服务：Demo 与前端界面探索优先创建设计草稿（BRD-*，免申请 design-publish 权限，权限默认随 CDS 项目共享；正式设计稿 DSN-* 才需 design-publish 权限）。先调用 cds_framework_list / cds_framework_get_template 拉取权威代码框架模板，完成后调用 cds_framework_validate 执行合规自检，再通过 cds_draft_create（传入稳定 topicKey）与 cds_draft_put_frame 推入草稿。【核心准则】一个对话或同一个功能主题只能使用一份草稿！多轮方案演进或不同探索方向必须调用 cds_draft_sheet_create 在同一份草稿内新增「纸张」，严禁新建多份重复草稿，也严禁把新旧两轮画面混堆在同一张纸上。',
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
            : '草稿 MCP 工具执行失败';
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

function canonicalDraftToolName(rawName: string): string {
  if (rawName.startsWith('cds_board_')) {
    return `cds_draft_${rawName.slice('cds_board_'.length)}`;
  }
  return rawName;
}

async function executeBoardMcpTool(
  projectId: string,
  actor: DesignActor,
  boardService: DesignBoardService,
  rawToolName: string,
  args: Record<string, unknown>,
  workspaceService?: Pick<DesignWorkspaceService, 'workspace'> & Partial<Pick<DesignWorkspaceService, 'frameworksSnapshot'>>,
): Promise<string> {
  const toolName = canonicalDraftToolName(rawToolName);
  const targetBoardId = args.draftId ?? args.boardId;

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

  if (toolName === 'cds_draft_list') {
    const boards = await boardService.list(projectId, actor, { summary: true });
    return JSON.stringify(
      {
        projectId,
        count: boards.length,
        drafts: boards.map(b => ({
          id: b.id,
          title: b.title,
          topicKey: b.topicKey ?? null,
          group: b.group ?? null,
          tags: b.tags ?? [],
          visibility: effectiveBoardVisibility(b),
          ownerId: b.ownerId ?? b.author.id,
          revision: b.revision ?? 1,
          activeSheetId: b.activeSheetId ?? 'sheet-1',
          sheetCount: b.sheetCount ?? 1,
          totalFrameCount: b.totalFrameCount ?? b.frames.length,
          frameCount: b.frames.length,
          sheets: b.sheetSummaries ?? [],
          noteCount: b.notes?.length ?? 0,
          edgeCount: b.edges?.length ?? 0,
          winnerFrameId: b.winnerFrameId ?? null,
          promotedDesignKey: b.promotedDesignKey ?? null,
          referencedByDesignId: b.referencedByDesignId ?? null,
          updatedAt: b.updatedAt,
        })),
        boards: boards.map(b => ({
          id: b.id,
          title: b.title,
          topicKey: b.topicKey ?? null,
          visibility: effectiveBoardVisibility(b),
          ownerId: b.ownerId ?? b.author.id,
          teamId: b.teamId ?? null,
          revision: b.revision ?? 1,
          activeSheetId: b.activeSheetId ?? 'sheet-1',
          sheetCount: b.sheetCount ?? 1,
          totalFrameCount: b.totalFrameCount ?? b.frames.length,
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

  if (toolName === 'cds_draft_get') {
    const board = await boardService.get(projectId, actor, targetBoardId, undefined, args.version, args.sheetId);
    if (args.includeAllSheets === true) {
      return JSON.stringify(board, null, 2);
    }
    const sheetSummaries = board.sheetSummaries ?? buildBoardSheetSummaries(ensureBoardSheets(board));
    const { sheets: _omittedFullSheets, ...compactBoard } = board;
    return JSON.stringify(
      {
        ...compactBoard,
        sheetSummaries,
      },
      null,
      2,
    );
  }

  // Hidden legacy version compat handlers so historical tests calling cds_board_*_version keep passing
  if (toolName === 'cds_draft_list_versions') {
    const listed = await boardService.listVersions(projectId, actor, targetBoardId);
    return JSON.stringify(listed, null, 2);
  }
  if (toolName === 'cds_draft_tag_version') {
    const tagged = await boardService.createVersion(projectId, actor, targetBoardId, {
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
  if (toolName === 'cds_draft_rollback_version') {
    const rolled = await boardService.rollbackVersion(projectId, actor, targetBoardId, args.version, {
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

  if (toolName === 'cds_draft_create') {
    const hasExplicitFrames = Array.isArray(args.frames);
    const createPayload =
      !hasExplicitFrames && !args.dcHtml ? { ...args, empty: args.empty ?? true } : args;
    const created = await boardService.create(projectId, actor, createPayload);
    const sheets = buildBoardSheetSummaries(ensureBoardSheets(created.board));
    return JSON.stringify(
      {
        boardId: created.board.id,
        draftId: created.board.id,
        title: created.board.title,
        topicKey: created.board.topicKey ?? null,
        dedupedByTopic: Boolean(created.result.dedupedByTopic),
        visibility: effectiveBoardVisibility(created.board),
        ownerId: created.board.ownerId ?? created.board.author.id,
        teamId: created.board.teamId ?? null,
        revision: created.board.revision ?? 1,
        activeSheetId: created.board.activeSheetId ?? 'sheet-1',
        sheetCount: created.board.sheetCount ?? sheets.length,
        totalFrameCount: created.board.totalFrameCount ?? created.board.frames.length,
        frameCount: created.board.frames.length,
        sheets,
        noteCount: created.board.notes?.length ?? 0,
        edgeCount: created.board.edges?.length ?? 0,
        url: `/design?project=${encodeURIComponent(projectId)}&board=${encodeURIComponent(created.board.id)}`,
      },
      null,
      2,
    );
  }

  if (toolName === 'cds_draft_update') {
    const { boardId: _b, draftId: _d, ...updatePayload } = args;
    const updated = await boardService.update(projectId, actor, targetBoardId, updatePayload);
    const sheets = buildBoardSheetSummaries(ensureBoardSheets(updated.board));
    return JSON.stringify(
      {
        boardId: updated.board.id,
        draftId: updated.board.id,
        title: updated.board.title,
        topicKey: updated.board.topicKey ?? null,
        group: updated.board.group ?? null,
        tags: updated.board.tags ?? [],
        revision: updated.board.revision ?? 1,
        activeSheetId: updated.board.activeSheetId ?? 'sheet-1',
        sheetCount: sheets.length,
        frameCount: updated.board.frames.length,
        sheets,
      },
      null,
      2,
    );
  }

  if (toolName === 'cds_draft_delete') {
    const removed = await boardService.remove(projectId, actor, targetBoardId, args.requestId);
    return JSON.stringify(
      {
        boardId: removed.result.boardId,
        draftId: removed.result.boardId,
        deleted: true,
        reused: removed.reused,
      },
      null,
      2,
    );
  }

  if (toolName === 'cds_draft_merge') {
    const { boardId: _b, draftId: _d, ...mergePayload } = args;
    const merged = await boardService.mergeDraft(projectId, actor, targetBoardId, mergePayload);
    const sheets = buildBoardSheetSummaries(ensureBoardSheets(merged.board));
    return JSON.stringify(
      {
        boardId: merged.board.id,
        draftId: merged.board.id,
        mergedFromBoardId: merged.result.mergedFromBoardId,
        deletedSourceBoardId: merged.deletedSourceBoardId ?? null,
        revision: merged.board.revision ?? 1,
        activeSheetId: merged.board.activeSheetId,
        sheetCount: sheets.length,
        totalFrameCount: merged.board.totalFrameCount ?? merged.board.frames.length,
        sheets,
      },
      null,
      2,
    );
  }

  if (toolName === 'cds_draft_sheet_list') {
    return JSON.stringify(await boardService.listSheets(projectId, actor, targetBoardId), null, 2);
  }

  if (toolName === 'cds_draft_sheet_create') {
    const { boardId: _b, draftId: _d, ...sheetPayload } = args;
    const created = await boardService.createSheet(projectId, actor, targetBoardId, sheetPayload);
    const sheets = buildBoardSheetSummaries(ensureBoardSheets(created.board));
    return JSON.stringify(
      {
        boardId: created.board.id,
        draftId: created.board.id,
        sheetId: created.sheet.id,
        sheetTitle: created.sheet.title,
        activeSheetId: created.board.activeSheetId,
        revision: created.board.revision ?? 1,
        sheetCount: sheets.length,
        frameCount: created.sheet.frames.length,
        totalFrameCount: created.board.totalFrameCount ?? created.board.frames.length,
        sheets,
        url: `/design?project=${encodeURIComponent(projectId)}&board=${encodeURIComponent(created.board.id)}&sheet=${encodeURIComponent(created.sheet.id)}`,
      },
      null,
      2,
    );
  }

  if (toolName === 'cds_draft_sheet_update') {
    const { boardId: _b, draftId: _d, sheetId, ...sheetPayload } = args;
    const updated = await boardService.updateSheet(projectId, actor, targetBoardId, sheetId, sheetPayload);
    const sheets = buildBoardSheetSummaries(ensureBoardSheets(updated.board));
    return JSON.stringify(
      {
        boardId: updated.board.id,
        draftId: updated.board.id,
        sheetId: updated.sheet.id,
        sheetTitle: updated.sheet.title,
        activeSheetId: updated.board.activeSheetId,
        revision: updated.board.revision ?? 1,
        sheetCount: sheets.length,
        sheets,
      },
      null,
      2,
    );
  }

  if (toolName === 'cds_draft_sheet_delete') {
    const { boardId: _b, draftId: _d, sheetId, ...delPayload } = args;
    const deleted = await boardService.deleteSheet(projectId, actor, targetBoardId, sheetId, delPayload);
    const sheets = buildBoardSheetSummaries(ensureBoardSheets(deleted.board));
    return JSON.stringify(
      {
        boardId: deleted.board.id,
        draftId: deleted.board.id,
        removedSheetId: deleted.result.sheetId,
        activeSheetId: deleted.board.activeSheetId,
        revision: deleted.board.revision ?? 1,
        sheetCount: sheets.length,
        sheets,
      },
      null,
      2,
    );
  }

  if (toolName === 'cds_draft_put_frame') {
    const { boardId: _b, draftId: _d, ...framePayload } = args;
    const upserted = await boardService.upsertFrame(projectId, actor, targetBoardId, framePayload);
    return JSON.stringify(
      {
        boardId: upserted.board.id,
        draftId: upserted.board.id,
        sheetId: upserted.result.sheetId ?? upserted.board.activeSheetId,
        frameId: upserted.result.frameId,
        reused: upserted.reused,
        revision: upserted.board.revision ?? 1,
        sheetCount: upserted.board.sheetCount ?? 1,
        frameCount: upserted.board.frames.length,
        totalFrameCount: upserted.board.totalFrameCount ?? upserted.board.frames.length,
        noteCount: upserted.board.notes?.length ?? 0,
        edgeCount: upserted.board.edges?.length ?? 0,
      },
      null,
      2,
    );
  }

  if (toolName === 'cds_draft_replace_frames') {
    const { boardId: _b, draftId: _d, ...replacePayload } = args;
    const replaced = await boardService.replaceFrames(projectId, actor, targetBoardId, replacePayload);
    return JSON.stringify(
      {
        boardId: replaced.board.id,
        draftId: replaced.board.id,
        sheetId: replaced.result.sheetId ?? replaced.board.activeSheetId,
        reused: replaced.reused,
        revision: replaced.board.revision ?? 1,
        sheetCount: replaced.board.sheetCount ?? 1,
        frameCount: replaced.board.frames.length,
        totalFrameCount: replaced.board.totalFrameCount ?? replaced.board.frames.length,
        frameCodes: replaced.board.frames.map(f => f.code),
        noteCount: replaced.board.notes?.length ?? 0,
        edgeCount: replaced.board.edges?.length ?? 0,
      },
      null,
      2,
    );
  }

  if (toolName === 'cds_draft_delete_frame') {
    const { boardId: _b, draftId: _d, frameCode, ...delPayload } = args;
    const deleted = await boardService.deleteFrame(projectId, actor, targetBoardId, frameCode, {
      ...delPayload,
      arrangeLayout: delPayload.arrangeLayout ?? true,
    });
    return JSON.stringify(
      {
        boardId: deleted.board.id,
        draftId: deleted.board.id,
        sheetId: deleted.result.sheetId ?? deleted.board.activeSheetId,
        removedFrameId: deleted.result.frameId ?? null,
        reused: deleted.reused,
        revision: deleted.board.revision ?? 1,
        frameCount: deleted.board.frames.length,
        totalFrameCount: deleted.board.totalFrameCount ?? deleted.board.frames.length,
      },
      null,
      2,
    );
  }

  if (toolName === 'cds_draft_decide_frame') {
    const { boardId: _b, draftId: _d, frameCode, ...decidePayload } = args;
    const decided = await boardService.decideFrame(projectId, actor, targetBoardId, frameCode, decidePayload);
    return JSON.stringify(
      {
        boardId: decided.board.id,
        draftId: decided.board.id,
        sheetId: decided.result.sheetId ?? decided.board.activeSheetId,
        frameId: decided.result.frameId ?? null,
        winnerFrameId: decided.board.winnerFrameId ?? null,
        promotedDesignKey: decided.board.promotedDesignKey ?? null,
        handoffRevision: decided.result.handoffRevision ?? null,
        revision: decided.board.revision ?? 1,
      },
      null,
      2,
    );
  }

  if (toolName === 'cds_draft_put_note') {
    const { boardId: _b, draftId: _d, ...notePayload } = args;
    const upserted = await boardService.upsertNote(projectId, actor, targetBoardId, notePayload);
    return JSON.stringify(
      {
        boardId: upserted.board.id,
        draftId: upserted.board.id,
        sheetId: upserted.result.sheetId ?? upserted.board.activeSheetId,
        noteId: upserted.result.noteId ?? null,
        edgeId: upserted.result.edgeId ?? null,
        revision: upserted.board.revision ?? 1,
        noteCount: upserted.board.notes?.length ?? 0,
        edgeCount: upserted.board.edges?.length ?? 0,
      },
      null,
      2,
    );
  }

  if (toolName === 'cds_draft_delete_note') {
    const { boardId: _b, draftId: _d, noteId, edgeId, ...delPayload } = args;
    if (!noteId && !edgeId) {
      rejectPlanning(400, 'invalid_board_note', '请提供要删除的 noteId 或 edgeId');
    }
    const rawReqId =
      typeof delPayload.requestId === 'string' && delPayload.requestId.trim()
        ? delPayload.requestId.trim()
        : undefined;
    const noteRes = noteId
      ? await boardService.deleteNote(projectId, actor, targetBoardId, noteId, {
          ...delPayload,
          ...(rawReqId && edgeId ? { requestId: `${rawReqId}:note` } : {}),
        })
      : undefined;
    const edgeRes = edgeId
      ? await boardService.deleteEdge(projectId, actor, targetBoardId, edgeId, {
          ...delPayload,
          ...(rawReqId && noteId ? { requestId: `${rawReqId}:edge` } : {}),
          expectedRevision: noteRes
            ? (delPayload.expectedRevision !== undefined ? noteRes.board.revision : undefined)
            : delPayload.expectedRevision,
        })
      : undefined;
    const latest = (edgeRes ?? noteRes)!;
    const finalBoard = latest.board;
    return JSON.stringify(
      {
        boardId: finalBoard.id,
        draftId: finalBoard.id,
        sheetId: latest.result.sheetId ?? finalBoard.viewedSheetId ?? finalBoard.sheetId ?? finalBoard.activeSheetId,
        removedNoteId: noteId ? (noteRes?.result.noteId ?? noteId) : null,
        removedEdgeId: edgeId ? (edgeRes?.result.edgeId ?? edgeId) : null,
        revision: finalBoard.revision ?? 1,
        noteCount: finalBoard.notes?.length ?? 0,
        edgeCount: finalBoard.edges?.length ?? 0,
      },
      null,
      2,
    );
  }

  if (toolName === 'cds_draft_pull_winner') {
    if (args.handoff !== undefined) {
      if (typeof args.handoff !== 'number' || args.frameCode !== undefined) {
        throw new Error('选定快照请单独指定 handoff 编号');
      }
      return JSON.stringify(await boardService.handoffSnapshot(projectId, actor, targetBoardId, args.handoff));
    }
    const board = await boardService.get(projectId, actor, targetBoardId, undefined, undefined, args.sheetId);
    const selector = typeof args.frameCode === 'string' ? args.frameCode.trim().toLowerCase() : '';
    const target = selector
      ? board.frames.find(f => f.code.toLowerCase() === selector || f.id.toLowerCase() === selector)
      : board.frames.find(f => f.id === board.winnerFrameId) ?? board.frames[0];
    if (!target) {
      throw new Error(`草稿 ${board.id} 中未找到匹配画框`);
    }
    const linkedNote = (board.notes ?? []).find(n => n.linkedFrameId === target.id);
    const resolvedHtml = resolveBoardFrameSrcDoc(target);
    const sheetId = board.viewedSheetId ?? board.sheetId ?? board.activeSheetId ?? 'sheet-1';
    const sourceAnchor = buildDesignSourceAnchor({
      boardId: board.id,
      sheetId,
      frameId: target.id,
      frameCode: target.code,
      frameTitle: target.title,
      boardRevision: board.revision ?? 1,
      handoffRevision: 0,
      capturedAt: board.updatedAt,
      width: target.width,
      height: target.height,
      html: resolvedHtml,
    });
    return JSON.stringify(
      {
        boardId: board.id,
        draftId: board.id,
        boardTitle: board.title,
        sheetId,
        isWinner: board.winnerFrameId === target.id,
        promotedDesignKey: board.promotedDesignKey ?? null,
        sourceAnchor,
        frame: {
          id: target.id,
          code: target.code,
          title: target.title,
          file: target.file,
          width: target.width,
          height: target.height,
          voteCount: target.votes?.length ?? 0,
          comments: target.comments ?? [],
          html: resolvedHtml,
        },
        note: linkedNote ?? null,
        tokens: buildW3cDesignTokensJson(board),
      },
      null,
      2,
    );
  }

  if (toolName === 'cds_draft_fidelity_check') {
    const { boardId: _b, draftId: _d, ...checkPayload } = args;
    const checked = await boardService.checkBoardFidelity(projectId, actor, targetBoardId, checkPayload);
    return JSON.stringify(checked, null, 2);
  }

  throw new Error(`不支持的草稿 MCP 工具：${rawToolName}`);
}
