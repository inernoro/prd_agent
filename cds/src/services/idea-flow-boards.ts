/**
 * 想法流程用到的设计画板能力，用现有的自由画板服务实现（见 design-board.ts）。
 *
 * 想法画板就是普通的自由画板：放在「想法草稿」文件夹、团队可见、归发起人。所以项目成员在《设计》里
 * 照常能看、投票、批注，研发在开工后也能从这里「转需求」成正式设计稿。
 */
import type { DesignBoardService } from './design-board.js';
import type { DesignActor } from './design-workspace.js';
import type { IdeaRequestActor } from './idea-flow-domain.js';
import type { IdeaBoardPort, IdeaDraftFrame } from './idea-flow.js';
import { effectiveBoardVisibility, type DesignBoardEntry } from '../shared/design-board.js';
import type { PlanningPermission } from '../shared/engineering-planning.js';
import type { IdeaDraftBoard } from '../shared/idea-flow.js';

export const IDEA_BOARD_GROUP = '想法草稿';
/** 读画板摘要用的只读身份：自由画板的读取不按个人可见性过滤，门禁核对要看到画板本身。 */
const READER: DesignActor = { kind: 'agent', id: 'system:idea-flow', label: 'CDS 想法流程', permissions: ['read'] };

function designActor(actor: IdeaRequestActor): DesignActor {
  return {
    kind: actor.kind, id: actor.id, label: actor.label, permissions: actor.permissions as readonly PlanningPermission[],
    ...(actor.ownerUserId ? { ownerUserId: actor.ownerUserId } : {}),
  };
}

export function summarizeIdeaBoard(board: DesignBoardEntry): IdeaDraftBoard {
  return {
    id: board.id, title: board.title, revision: board.revision ?? 1, updatedAt: board.updatedAt,
    ...(board.winnerFrameId ? { winnerFrameId: board.winnerFrameId } : {}),
    frames: board.frames.map(frame => ({ id: frame.id, code: frame.code, title: frame.title })),
  };
}

function frameOf(board: DesignBoardEntry, code: string): IdeaDraftFrame {
  const frame = board.frames.find(row => row.code.toLowerCase() === code.toLowerCase());
  if (!frame) throw Object.assign(new Error(`画板 ${board.id} 里没有画框 ${code}`), { status: 404, code: 'board_frame_not_found' });
  return { frameId: frame.id, code: frame.code, title: frame.title };
}

const isRevisionConflict = (error: unknown) => (error as { code?: unknown }).code === 'board_revision_conflict';

export function createIdeaBoardPort(boards: () => DesignBoardService): IdeaBoardPort {
  return {
    async create(projectId, actor, input) {
      const { board } = await boards().create(projectId, designActor(actor), {
        requestId: input.requestId, title: input.title, group: IDEA_BOARD_GROUP, visibility: 'team', empty: true, defaultLayout: 'row',
        ...(input.ownerId ? { ownerId: input.ownerId, ownerLabel: input.ownerLabel ?? input.ownerId } : {}),
      });
      return summarizeIdeaBoard(board);
    },

    async adopt(projectId, actor, input) {
      const service = boards();
      const current = await service.get(projectId, designActor(actor), input.boardId);
      if (effectiveBoardVisibility(current) === 'team') return summarizeIdeaBoard(current);
      // 个人画板改为团队可见：只有画板的创建者或归属人能改，画板服务会拒绝其他人。
      const { board } = await service.update(projectId, designActor(actor), input.boardId, { requestId: input.requestId, visibility: 'team' });
      return summarizeIdeaBoard(board);
    },

    async putFrame(projectId, actor, input) {
      const service = boards();
      // 同一代号再推一次就是覆盖：本地文件是草稿的来源，按画板当前修订号覆盖；并发改动时重读再试。
      for (let attempt = 0; ; attempt++) {
        const current = await service.get(projectId, READER, input.boardId);
        const existing = current.frames.some(row => row.code.toLowerCase() === input.code.toLowerCase());
        try {
          const { board } = await service.upsertFrame(projectId, designActor(actor), input.boardId, {
            requestId: existing ? `${input.requestId}-v${current.revision ?? 1}` : input.requestId,
            code: input.code, title: input.title, file: `${input.code}.html`, html: input.html,
            ...(input.width ? { width: input.width } : {}), ...(input.height ? { height: input.height } : {}),
            ...(existing ? { expectedRevision: current.revision ?? 1 } : {}),
          });
          return frameOf(board, input.code);
        } catch (error) {
          if (attempt >= 2 || !isRevisionConflict(error)) throw error;
        }
      }
    },

    async pick(projectId, actor, input) {
      const { board } = await boards().decideFrame(projectId, designActor(actor), input.boardId, input.code, {
        requestId: input.requestId, action: 'select-winner', comment: `选定方向：${input.note}`,
      });
      return frameOf(board, input.code);
    },

    async read(projectId, boardId) {
      try {
        return summarizeIdeaBoard(await boards().get(projectId, READER, boardId));
      } catch (error) {
        if ((error as { status?: unknown }).status === 404) return null;
        throw error;
      }
    },
  };
}
