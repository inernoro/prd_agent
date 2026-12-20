import { boardTask, type Direction, type Session } from './model';

export type DeliveryStep = 'board' | 'design' | 'confirm' | 'build';
export type CanvasView = 'idea' | 'board' | 'design' | 'preview';
type Frame = { id: string; title: string; html: string };
type Check = { rule: string; status: 'passed' | 'failed' | 'pending' };
export type Delivery = {
  board?: { boardId: string; revision: number; frames: Frame[] };
  design?: { designId: string; version: number; frameId: string; checks: Check[]; html: string };
  confirmed?: boolean;
  previewUrl?: string;
  previewHtml?: string;
};
type Request = {
  projectId: string; requestId: string; step: DeliveryStep;
  boardId?: string; revision?: number; frameId?: string; designId?: string; version?: number;
};
export type AgentTurn = { id: string; role: 'user' | 'assistant'; content: string };
type Turn = AgentTurn & { result?: CanvasView; warning?: string; step?: DeliveryStep; link?: string; recovering?: boolean };
const TASK = '\n【涌现任务】';
const RECEIPT = '【涌现回执】';
const LOOKUP = '只读核对这次任务的现有成果';
const plain = (s: string) => s.replaceAll('【涌现任务】', '［涌现任务］').replaceAll(RECEIPT, '［涌现回执］');

const returns: Record<DeliveryStep, string> = {
  board: '在 CDS 创建个人自由画板，把两种交互放在同一张画板，先不共享。读取该画板，回执追加 boardId、revision（正整数）、frames（两项，每项含真实 id 和 title）。在回执下一行依次给出两个独立的 html 代码块，分别为两个画框的完整可交互 HTML。',
  design: '核对画板与快照仍一致。将用户意见写为选中画框的简评，拍板，按用户同意共享并转需求。使用同一需求发布《设计》，执行原型交接检查，先不定稿。回执追加 designId、version（正整数）、checks（每项含 rule、status，状态为 passed、failed 或 pending）。下一行单独用一个 html 代码块给出此版原型原文。',
  confirm: '核对稿件、版本、三方上下文和当前检查记录。仅在本人具备 CDS 项目协作者定稿权限、检查已通过且基线未变化时，带 expectedBaseline 定为实施基线并读回。否则请有权限的评审人确认，尚未定稿不要返回成功回执。回执追加 frozen，值为读回的实施基线版本号。',
  build: '在 CDS 读回稿件和实施基线，版本一致才按此版实现，逐项验证。不要发布到生产。回执追加 frozen（读回的实施版本号）和 previewUrl（实际可用的当前版本预览完整链接）。没有可用地址时说明缺什么，禁止拼地址或把设计原型当成实现。',
};

/** 把用户看到的指令和程序需要的关联信息一起发给同一开发智能体。 */
export function composeTask(step: DeliveryStep, text: string, projectId: string, session: Session,
  direction: Direction, delivery: Delivery, frameId?: string, context = '') {
  const board = delivery.board, design = delivery.design;
  const request: Request = { projectId, requestId: crypto.randomUUID(), step };
  if (step !== 'board') {
    if (!board) throw new Error('请先取得画板。');
    Object.assign(request, { boardId: board.boardId, revision: board.revision, frameId: step === 'design' ? frameId : design?.frameId });
  }
  if (step === 'confirm' || step === 'build') {
    if (!design) throw new Error('请先取得设计稿。');
    Object.assign(request, { designId: design.designId, version: design.version });
  }
  if (!validRequest(request, projectId)) throw new Error('缺少画框或版本，请重新读取开发会话。');
  return plain(text.trim()) + TASK + JSON.stringify(request) + '\n' + [
    step === 'board' ? plain(boardTask(session, direction)) : '',
    context && plain(context),
    '请用本项目已授权的 CDS 能力执行。超出权限、需要人工评审或结果不完整时，只说明当前状态和可继续的办法，不要代签、编造回执或猜测地址。',
    step === 'design' && design
      ? '只在同一稿件修订，不再共享或转需求，不定稿。请核对当前版本 ' + design.designId + ' V' + design.version +
        '，修订后复查。回执追加 designId、version、checks（每项含 rule、status，状态为 passed、failed 或 pending），另附本版原型完整 html 代码块。'
      : returns[step],
    '先用一两句中文说明结果。成功时另起一行写' + RECEIPT + '，紧跟一行 JSON，完整照抄本次任务对象的键和值并追加上述字段。不要加其他标记。只回传你有权读取的本次成果，不能夹带密钥、客户资料和其他会话内容。',
  ].filter(Boolean).join('\n');
}

export function recoverTask(request: Request, message: string) {
  return plain(message.trim()) + TASK + JSON.stringify(request) + '\n' +
    LOOKUP + '，按原任务约定返回完整回执和原文。如果尚未完成，请说明原因。不得重做、共享、定稿、构建或部署。';
}

function object(value: unknown): value is Record<string, unknown> {
  return value != null && typeof value === 'object' && !Array.isArray(value);
}
function parse(line: string) {
  try {
    const value: unknown = JSON.parse(line);
    if (object(value)) return value;
  } catch { /* 回执还没到齐或不是结构化回复 */ }
}
const positive = (n: unknown): n is number => typeof n === 'number' && Number.isSafeInteger(n) && n > 0;
const id = (s: unknown): s is string => typeof s === 'string' && /^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,95}$/.test(s);
const title = (s: unknown): s is string => typeof s === 'string' && !!s.trim() && s.length <= 280;
const local = (host: string) => ['127.0.0.1', 'localhost', '[::1]'].includes(host);

function validRequest(req: Record<string, unknown>, project: string): req is Request {
  if (!project || req.projectId !== project || !id(req.requestId)) return false;
  if (req.step === 'board') return true;
  if (!id(req.boardId) || !positive(req.revision) || !id(req.frameId)) return false;
  if (req.step === 'design') return true;
  return (req.step === 'confirm' || req.step === 'build') && id(req.designId) && positive(req.version);
}

export function resultUrl(raw: unknown) {
  if (typeof raw !== 'string' || raw.length > 4096) return;
  try {
    const u = new URL(raw);
    if (u.username || u.password || (local(u.hostname) && !local(location.hostname))) return;
    if (u.protocol === 'https:' || (u.protocol === 'http:' && local(u.hostname) && local(location.hostname))) return u.href;
  } catch { /* 不把未识别的文本解释为地址 */ }
}

function complete(r: Record<string, unknown>, html: string[], d: Delivery): CanvasView | undefined {
  if (r.step === 'board') {
    if (!id(r.boardId) || !/^BRD-/i.test(r.boardId) || !positive(r.revision) || !Array.isArray(r.frames)
      || r.frames.length !== 2 || html.length !== 2) return;
    const frames: Frame[] = [];
    for (const f of r.frames) {
      if (!object(f) || !id(f.id) || !title(f.title) || frames.some(other => other.id === f.id)) return;
      frames.push({ id: f.id, title: f.title, html: html[frames.length] });
    }
    d.board = { boardId: r.boardId, revision: r.revision, frames };
    delete d.design;
    delete d.confirmed;
    delete d.previewUrl;
    return 'board';
  }
  if (!d.board || d.board.boardId !== r.boardId || d.board.revision !== r.revision || !id(r.frameId)
    || !d.board.frames.some(f => f.id === r.frameId)) return;
  if (r.step === 'design') {
    if (d.design && (r.designId !== d.design.designId || !positive(r.version) || r.version < d.design.version)) return;
    if (!id(r.designId) || !/^DSN-/i.test(r.designId) || !positive(r.version) || !Array.isArray(r.checks)
      || !r.checks.length || r.checks.length > 80 || html.length !== 1) return;
    const checks: Check[] = [];
    for (const c of r.checks) {
      if (!object(c) || !title(c.rule)) return;
      checks.push({ rule: c.rule, status: c.status === 'passed' || c.status === 'failed' ? c.status : 'pending' });
    }
    d.design = { designId: r.designId, version: r.version, checks, frameId: r.frameId, html: html[0] };
    delete d.confirmed;
    delete d.previewUrl;
    return 'design';
  }
  if (!d.design || d.design.frameId !== r.frameId || d.design.designId !== r.designId || d.design.version !== r.version
    || r.frozen !== r.version || !d.design.checks.every(c => c.status === 'passed')) return;
  if (r.step === 'confirm') {
    d.confirmed = true;
    return 'design';
  }
  const url = resultUrl(r.previewUrl);
  if (r.step === 'build' && d.confirmed && url) {
    d.previewUrl = url;
    return 'preview';
  }
}

/** 服务端会话是事实来源。只接收最近一条已发送任务的对应回复，不从普通正文推断定稿。 */
export function readDelivery(messages: AgentTurn[], projectId: string) {
  const delivery: Delivery = {}, turns: Turn[] = [];
  let pending: Request | undefined;
  for (const m of messages) {
    const turn: Turn = { ...m };
    turns.push(turn);
    if (m.role === 'user') {
      pending = undefined;
      const at = m.content.lastIndexOf(TASK);
      if (at < 0) continue;
      turn.content = m.content.slice(0, at);
      const [body, instruction] = m.content.slice(at + TASK.length).split('\n', 2);
      const req = parse(body);
      if (req && validRequest(req, projectId)) {
        pending = req;
        turn.step = pending.step;
        if (instruction?.startsWith(LOOKUP)) turn.recovering = true;
      }
      continue;
    }
    const at = m.content.indexOf(RECEIPT);
    const visible = m.content.slice(0, at < 0 ? undefined : at).split(/~~~|\x60{3}|<!doctype|<html\b/i)[0].trim();
    turn.content = visible || '开发智能体已回复。';
    turn.link = resultUrl(visible.match(/https?:\/\/[^\s)>\]，。]+/i)?.[0]);
    if (at < 0) continue;
    const body = m.content.slice(at + RECEIPT.length).trim();
    const row = parse(body.split('\n')[0]);
    if (!pending || !row || !Object.entries(pending).every(([k,v]) => row[k] === v)) {
      turn.warning = '这份回复和当前任务对不上。请让智能体核对项目、画框和版本。';
      continue;
    }
    const pages = Array.from(body.matchAll(/(?:^|\n)(?:\x60{3}|~~~)html[ \t]*\r?\n([\s\S]+?)\r?\n(?:\x60{3}|~~~)(?=\s|$)/gi),
      match => match[1].trim());
    if (!pages.every(h => h.length <= 2_000_000 && /^<(?:!doctype\s+html|html)\b/i.test(h) && /<\/html>$/i.test(h))) {
      turn.warning = '收到的页面不完整，请重新读取本次成果。';
      continue;
    }
    turn.result = complete(row, pages, delivery);
    if (!turn.result) turn.warning = '没有收到匹配的完整成果。请核对权限，重新请求本次结果。';
    else pending = undefined;
  }
  return { delivery, turns, pending };
}
