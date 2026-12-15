import type { NextFunction, Request, Response } from 'express';
import type { AgentActivityInput, AgentActivityStore } from '../services/agent-activity-store.js';
import { designProjectKeyAuthor } from '../services/engineering-planning-access.js';
import type { StateService } from '../services/state.js';

/** 设计工作区的写入只按「类型」翻成人话，正文不进记录。 */
const designWrites: Record<string, string> = {
  'feedback.create': '提交了反馈', 'feedback.reply': '回复了反馈', 'feedback.resolve': '确认了反馈', 'feedback.attach': '给反馈附了图', 'feedback.stage': '推进了反馈',
  'turn.start': '开始处理反馈', 'turn.finish': '交付了反馈', 'turn.assign': '登记了反馈交接方',
  'brief.claim': '认领了设计需求', 'brief.release': '交回了设计需求', 'brief.reply': '回复了设计需求',
  'control.give': '交出了控制权', 'control.accept': '收到控制权，开始做', 'control.beat': '报到，还在做', 'control.extend': '再要 1 小时', 'control.finish': '做完了这一手', 'control.reclaim': '收回了控制权',
  'handoff.check': '运行了交接检查', 'acceptance.recheck': '独立复验',
  'framework.governance.tier': '切换了框架约束等级', 'framework.governance.bind': '保存了框架约束绑定',
  'framework.proposal.create': '提交了框架补充提议', 'framework.proposal.status': '更新了框架提议状态',
  'framework.custom.board': '更新了特殊框架自定义画板',
};
const token = (value: unknown) => typeof value === 'string' && /^[A-Za-z0-9_.-]{1,60}$/.test(value) ? value : undefined;

export function describeAgentRequest(method: string, path: string, query: Record<string, unknown>, body: unknown,
  label: (method: string, path: string) => string): Pick<AgentActivityInput, 'kind' | 'text' | 'object' | 'designId'> {
  const read = method === 'GET' || method === 'HEAD';
  const design = path.match(/^\/api\/projects\/[^/]+\/design(?:\/(.*))?$/i);
  if (design) {
    const tail = design[1]?.replace(/\/+$/, '').toLowerCase() ?? '';
    const input = body && typeof body === 'object' && !Buffer.isBuffer(body) ? body as Record<string, unknown> : {};
    const draft = token(read || tail === 'packages' ? query.designId : input.designId);
    const id = draft ?? token(input.designKey);
    const version = read ? token(query.version) : tail === 'packages' ? undefined : typeof input.version === 'number' ? String(input.version) : undefined;
    const object = id ? id + (version ? ` V${version}` : '') : undefined;
    const type = String(input.type ?? '');
    const text = read ? tail.startsWith('artifacts/') ? '下载了稿件附件' : tail === 'intake' ? '读取了设计接入清单' : tail === 'diff' ? '对比了稿件版本'
      : query.view === 'control' ? '查看了控制权' : query.view === 'inbox' ? '查看了待办反馈' : id ? '读取了稿件' : '读取了稿件列表'
      : tail === 'packages' ? '发布了稿件' : tail === 'frameworks/publish' ? '发布了设计规范' : Object.hasOwn(designWrites, type) ? designWrites[type] : '修改了稿件';
    return { kind: read ? 'read' : type === 'control.beat' ? 'beat' : 'write', text, ...(object ? { object } : {}), ...(draft ? { designId: draft } : {}) };
  }
  const branch = token(path.match(/^\/api\/branches\/([^/]+)/)?.[1]);
  const named = label(method, path);
  return { kind: read ? 'read' : 'write', text: /^[^/]*[一-鿿]/.test(named) ? named : read ? '读取了接口' : '调用了接口', ...(branch ? { object: branch } : {}) };
}

/** 项目 Key 的每次请求记一笔。旁路执行：出错只告警，不影响响应。 */
export function createAgentActivityMiddleware(state: StateService, store: AgentActivityStore, label: (method: string, path: string) => string) {
  return (req: Request, res: Response, next: NextFunction): void => {
    const key = (req as Request & { cdsProjectKey?: { projectId: string; keyId: string } }).cdsProjectKey;
    if (!key) { next(); return; }
    // 路由会改写 req.url，先留下完整路径。
    const path = (req.baseUrl + req.path).replace(/^\/_cds/, ''), query = req.query;
    res.once('finish', () => {
      try {
        const credential = state.getAgentKeys(key.projectId).find(row => row.id === key.keyId);
        if (!credential) return;
        store.record({ projectId: key.projectId, keyId: key.keyId, actor: designProjectKeyAuthor(credential),
          ok: res.statusCode < 400, ...describeAgentRequest(req.method, path, query, req.body, label) });
      } catch (error) { console.warn('[agent-activity] 读写记录失败：', (error as Error).message); }
    });
    next();
  };
}
