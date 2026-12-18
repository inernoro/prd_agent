import { describe, expect, it } from 'vitest';
import { DesignBoardService, InMemoryBoardRevisionStore } from '../../src/services/design-board.js';
import { handleDesignBoardMcpRpc } from '../../src/services/design-board-mcp.js';
import type { DesignActor } from '../../src/services/design-workspace.js';
import { formatBoardVisualTweakPatch } from '../../src/shared/design-board.js';

const project = 'design-continuity';
const actor: DesignActor = { kind: 'human', id: 'designer', label: '设计负责人', steward: false, permissions: ['read', 'write'] };
const base = { fontSize: 14, fontWeight: 400, borderRadius: 6, padX: 10, padY: 4, offsetX: 0, offsetY: 0 };
const patch = {
  intentNote: '保留键盘操作可见焦点，不改变导航次序',
  tweaks: Array.from({ length: 25 }, (_, i) => ({
    elId: 'element-' + i, tag: 'button', selector: '.toolbar .toolbar-button:nth-child(' + (i + 1) + ')',
    textLabel: '第' + i + '个动作', base, current: { ...base, fontSize: 16, padX: 8 }, changedProps: ['fontSize', 'padX'] as const,
  })),
};
async function prepare() {
  const store = new InMemoryBoardRevisionStore();
  const briefs = new Map<string, { requirements: string; designKey: string }>();
  const service = new DesignBoardService(store, {
    promoteBrief: async (_, __, input) => { briefs.set(input.requestId, input); },
  });
  const { board } = await service.create(project, actor, { title: '页头', requestId: 'create', frames:
    ['1a', '1b'].map(code => ({ code, title: '方案' + code, html: '<main>' + code + '</main>', width: 1280, height: 800 })),
  });
  const decide = (code: string, data: object) => service.decideFrame(project, actor, board.id, code, data);
  return { store, service, board, decide, briefs };
}
describe('画板续作', () => {
  it('长补丁从界面输入到回读不截断，转需求后只交接当时选定画框，换框、重试和重启不改旧快照', async () => {
    const { store, service, board, decide, briefs } = await prepare();
    const comment = await decide('1a', { action: 'comment', visualPatch: patch, comment: '25 处微调', expectedRevision: board.revision });
    const saved = comment.board.frames[0].comments![0].visualPatch!;
    expect(saved).toEqual(patch);
    expect(formatBoardVisualTweakPatch({ boardId: board.id, frameCode: '1a', ...saved }).length).toBeGreaterThan(2000);
    const promote = { action: 'promote-requirement', requestId: 'first' };
    const first = await decide('1a', promote);
    const rev = first.result.handoffRevision!;
    expect([...briefs.values()][0].requirements).toContain('--handoff ' + rev);
    expect((await decide('1a', promote)).reused).toBe(true);
    expect(briefs.size).toBe(1);
    const second = await decide('1b', { ...promote, requestId: 'second' });
    expect(second.result.designKey).toBe(first.result.designKey);
    expect(second.result.handoffRevision).toBeGreaterThan(rev);
    const restart = new DesignBoardService(store);
    const snapshot = await restart.handoffSnapshot(project, actor, board.id, rev);
    expect(snapshot.frame.code).toBe('1a');
    expect(snapshot.frame.html).toContain('1a');
    expect(snapshot.frame.comments?.[0].visualPatch).toEqual(patch);
    const rpc = await handleDesignBoardMcpRpc(project, actor, restart, {
      jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'cds_board_pull_winner', arguments: { boardId: board.id, handoff: rev } },
    });
    const body = rpc.body as { result: {content: {text: string}[]} };
    expect(JSON.parse(body.result.content[0].text)).toEqual(snapshot);
    await expect(service.handoffSnapshot(project, actor, board.id, rev - 1)).rejects.toThrow();
    await expect(service.handoffSnapshot('other', actor, board.id, rev)).rejects.toThrow();
    const separate = await decide('1b', { ...promote, requestId: 'separate', designKey: 'cds/other' });
    expect(separate.result.designKey).toBe('cds/other');
  });
  it('普通讨论超过 60 条后，提交需求仍包含早期微调', async () => {
    const { service, board, decide } = await prepare();
    await decide('1a', { action: 'comment', comment: '微调', visualPatch: patch, requestId: 'patch' });
    for (let i = 0; i < 61; i++)
      await decide('1a', { action: 'comment', comment: '进展 ' + i, requestId: 'reply-' + i });
    const receipt = await decide('1a', { action: 'promote-requirement', requestId: 'submit' });
    const result = await service.handoffSnapshot(project, actor, board.id, receipt.result.handoffRevision!);
    expect(result.frame.comments?.[0].visualPatch).toEqual(patch);
    expect(result.frame.comments?.at(-1)?.body).toBe('进展 60');
  });
  it('拒绝不完整微调、冲突修订和凭据，不留下部分数据', async () => {
    const { board, service, decide } = await prepare();
    const request = { action: 'comment', comment: '微调', visualPatch: patch };
    await expect(decide('1a', { ...request, expectedRevision: 0 })).rejects.toThrow();
    await expect(decide('1a', { ...request, visualPatch: { tweaks: [{}] } })).rejects.toThrow();
    await expect(decide('1a', { ...request, visualPatch: { ...patch, intentNote: 'AI_ACCESS_KEY=example-only' } })).rejects.toThrow();
    expect((await service.get(project, actor, board.id)).revision).toBe(board.revision);
  });
});
