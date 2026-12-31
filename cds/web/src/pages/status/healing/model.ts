import type { ActivityTask, JourneyStep, LiteraryLane, PerceptionCase, PerceptionView, ReaderRecovery } from '../../../../../src/shared/perception-duty';

export type Phase = 'waiting' | 'working' | 'restored';
export type Tone = 'normal' | 'pending' | 'risk' | 'unknown';
export type ActionType = 'auto' | 'manual' | 'observe';
export type Mark = { at: number; step: string; result: string; tone: Tone };
export type Ticket = {
  key: string; task?: number; title: string; area: string; action: string; reason: string;
  method: ActionType; opened: number; started?: number; first?: number; confirmedAt?: number; closed?: number;
  current?: PerceptionCase; taken?: boolean; takenAt?: number; detail?: string; staticCheck?: boolean; attempts?: number;
};
export type Track = {
  id: number; draft: boolean; probe: boolean; marks: Mark[]; complete?: number; ticket?: Ticket;
};
export type Source = { tracks: Track[]; tickets: Ticket[]; incomplete?: boolean };
export type Cell = { track: Track; tone: Tone; last: Mark };
export const phases: Phase[] = ['waiting', 'working', 'restored'];
export const tones: Record<Tone, string> = { normal: '正常', pending: '观测中', risk: '异常', unknown: '缺测' };
export const stepName: Record<JourneyStep, string> = {
  request: '发起请求', route: '模型路由', firstToken: '首段输出', stream: '流式生成',
  save: '保存作品', verify: '写后核验', readback: '刷新回读',
};
const reasonName = {
  ok: '通过', interrupted: '流式中断', model_error: '模型异常', empty: '输出为空', fallback: '采用备用结果',
  conflict: '版本冲突', write_error: '写入失败', read_error: '读取失败', superseded: '已有新版', missing: '缺少结果',
  version_mismatch: '读到旧版', content_mismatch: '正文不一致', output_mismatch: '生成结果不一致',
};
export const taskCode = (n: number) => 'MAP-' + String(n).padStart(4, '0');
export const stageOf = (ticket: Ticket, at: number): Phase => ticket.closed && ticket.closed <= at
  ? 'restored' : ticket.started && ticket.started <= at ? 'working' : 'waiting';
export const checks = (ticket: Ticket, at: number) => ticket.closed && ticket.closed <= at ? 2 : ticket.first && ticket.first <= at ? 1 : 0;
export const sec = (value: number) => (value / 1000).toFixed(value < 10000 ? 2 : 1) + ' s';
export function stamp(time: number) {
  const d = new Date(time);
  const parts = time < 86_400_000 ? [d.getUTCHours(), d.getUTCMinutes(), d.getUTCSeconds()] : [d.getHours(), d.getMinutes(), d.getSeconds()];
  return parts.map(x => String(x).padStart(2, '0')).join(':');
}

export function eventsFor(t: Ticket): Mark[] {
  const list: Mark[] = [{ at: t.opened, step: t.staticCheck ? '静态盘查' : '异常感知', result: t.title, tone: 'risk' }];
  const actionAt = t.method === 'auto' ? t.started : t.takenAt;
  if (actionAt) {
    list.push({ at: actionAt, step: t.method === 'auto' ? '自动处置' : '开始核查', result: t.action, tone: 'pending' });
  }
  if (t.first) list.push({ at: t.first, step: '首次复测', result: '通过 1/2', tone: 'pending' });
  // Offline batches may arrive after the two tests. Record the sample time separately from case closure.
  if (t.closed) list.push({ at: t.confirmedAt ?? t.closed, step: '再次复测', result: '通过 2/2', tone: 'normal' });
  return list;
}

const readerLabel: Record<ReaderRecovery['issue'], [string, string]> = {
  timeout: ['信号采集超时', '重新读取信号'],
  endpoint: ['信号接口不可用', '从断点续读'],
  audit: ['采集证据未能保存', '核查账本与磁盘空间'],
  missing: ['创作日志未找到', '重查采集目录'],
  access: ['采集身份未获授权', '核对只读权限'],
  loss: ['创作信号出现缺口', '核对缺失时间段'],
  invalid: ['采集记录无法解析', '核对日志格式'],
};

function readerTicket(r: ReaderRecovery): Ticket {
  const [title, action] = readerLabel[r.issue];
  const guarded = ['loss', 'access', 'invalid', 'audit'].includes(r.issue);
  const run = { key: 'LOG-' + r.opened, title, action, area: '日志采集', attempts: r.attempts, opened: r.opened };
  if (r.issue === 'loss') return {
    ...run, method: 'manual',
    reason: (r.closed ? '后续采集已通过两次复测。' : '采集出现不连续的记录。') + '缺失时间段尚未补齐，需要人工核对。',
  };
  return {
    ...run, method: guarded ? 'manual' : 'auto',
    reason: '复测只验证只读采集链路是否可用，作品内容和模型调用结果需要分别核对。',
    started: (guarded ? r.first : r.retry) ?? undefined,
    first: r.first ?? undefined, closed: r.closed ?? undefined,
  };
}

function asTrack(row: ActivityTask): Track {
  const marks = row.samples.map(([at, step, outcome, reason]): Mark => ({
    at, step: stepName[step], result: reasonName[reason],
    tone: outcome === 'ok' ? 'normal' : outcome === 'fail' ? 'risk' : 'unknown',
  }));
  return { id: row.task, draft: row.signal.endsWith('draft'), probe: row.signal.startsWith('literary.probe'),
    marks, complete: row.complete ? marks.at(-1)?.at : undefined };
}

function recentTasks(lanes: LiteraryLane[]): ActivityTask[] {
  // Older workers only expose a small evidence window. Never infer unreported outcomes.
  return lanes.flatMap(lane => [...new Set(lane.events.map(e => e.task))].map(task => {
    const rows = lane.events.filter(e => e.task === task);
    return { task, signal: lane.signal, complete: lane.stages.every(s => s.stage === 'route'
        || rows.some(e => e.stage === s.stage && e.outcome === 'ok')),
      samples: rows.map((e): ActivityTask['samples'][number] => [e.at, e.stage, e.outcome, e.reason]) };
  })).sort((a, b) => a.task - b.task);
}

export function fromView(view: PerceptionView): Source {
  const data = view.literary;
  if (!data) return { tracks: [], tickets: [] };
  const tasks = data.activity?.tasks ?? recentTasks(data.lanes);
  const tracks = tasks.map(asTrack);
  const tickets = data.activity?.runs.map(readerTicket) ?? [];
  for (const lane of data.lanes) {
    const last = lane.last;
    if (!last || last.closed && last.closed < view.generatedAt - data.windowMs) continue;
    const current = view.cases.find(c => c.id === last.id && c.projectId === 'prd-agent');
    if (!current && !last.closed) continue;
    const area = (lane.origin === 'probe' ? '探针' : '') + (lane.flow === 'draft' ? '草稿' : '文学创作');
    const first = last.firstConfirmedAt ?? (current?.state === 'verifying' ? current.observedAt : undefined);
    const takenAt = current?.trail?.takenAt ?? last.takenAt ?? undefined;
    const taken = current?.taken ?? last.taken;
    const ticket: Ticket = {
      key: last.id, title: current?.title.replace(/^.* · /, '') ?? area + '复测通过', area,
      action: taken ? '值班已接手' : '等待值班核查', method: 'observe', taken, takenAt,
      reason: current?.evidence ?? '原链路连续两次独立任务通过，未记录自动修复动作。',
      detail: current?.action, opened: last.opened, started: takenAt ?? first,
      first, confirmedAt: last.confirmedAt ?? undefined, closed: last.closed ?? undefined, current,
    };
    // Use the worker's persisted event link. Equal observation times are not evidence of identity.
    const index = tasks.findIndex(t => t.signal === lane.signal && t.incident === last.id);
    if (index >= 0) {
      const trigger = tracks[index];
      const failed = trigger.marks.find(m => m.tone === 'risk');
      if (failed && !current) ticket.title = failed.step + ' · ' + failed.result;
      ticket.task = trigger.id;
      trigger.ticket = ticket;
    }
    tickets.push(ticket);
  }
  tasks.forEach((row, i) => {
    // The worker decides when a check is overdue, even if the browser is not running.
    if (!row.gapAt || row.incident || data.feed !== 'ok') return;
    const track = tracks[i];
    const ticket: Ticket = {
      key: 'GAP-' + row.task, task: row.task, title: '保存后缺少核验', area: (track.probe ? '探针' : '') + '写后核验',
      action: '核对采集链路', method: 'observe', staticCheck: true, opened: row.gapAt,
      reason: '保存已返回成功，超过 30 秒仍未收到写后核验。请核对核验任务和采集记录，保留原稿。',
      detail: '核验缺失，不能确认作品受损，不自动重写或通知。',
    };
    track.ticket = ticket;
    tickets.push(ticket);
  });
  return { tracks, tickets, incomplete: data.lanes.reduce((n, l) => n + l.tasks, 0) > tracks.length };
}

export function currentCell(track: Track, at: number): Cell | undefined {
  if (!track.marks.length || track.marks[0].at > at) return;
  let end = track.marks.length - 1;
  while (end > 0 && track.marks[end].at > at) end--;
  const last = track.marks[end];
  let tone: Tone = 'pending';
  if (track.complete && track.complete <= at) tone = 'normal';
  else if (track.ticket && track.ticket.opened <= at) {
    const phase = stageOf(track.ticket, at);
    const failed = track.ticket.method === 'observe' && track.marks.some(m => m.at <= at && m.tone === 'risk');
    tone = failed ? 'risk' : track.ticket.staticCheck && track.ticket.method === 'observe' ? 'unknown'
      : phase === 'working' ? 'pending' : phase === 'restored' && track.ticket.method === 'auto' ? 'normal' : 'risk';
  } else if (track.marks.some(m => m.at <= at && m.tone === 'risk')) tone = 'risk';
  else if (last.tone === 'unknown') tone = 'unknown';
  return { track, tone, last };
}
