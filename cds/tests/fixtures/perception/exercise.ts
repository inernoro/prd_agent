import recording from './exercise.json';
import { eventsFor, type Mark, type Source, stepName, type Ticket, type Track } from '../../../web/src/pages/status/healing/model';
import { journeySteps, type JourneyStep } from '../../../src/shared/perception-duty';

// The worker-side fixture records virtual probe runs. UI time only exposes evidence already reached.
// Never send a replay ID to a duty, telemetry, or notification endpoint.
const rules = {
  route: ['主模型路由超时', '模型路由', '切换备用路由', '主线路未能返回可用路由，使用隔离的备用线路复测。', 'route'],
  latency: ['首段输出等待过久', '首段输出', '切换备用模型', '请求已被接收，首段输出未在限定时间内返回。', 'firstToken'],
  empty: ['模型返回空内容', '首段输出', '重取首段输出', '连接成功，但首段没有可写入的内容。', 'firstToken'],
  interrupt: ['流式生成中断', '流式生成', '从断点续接', '流提前结束，核对最后一个完整片段后续接。', 'stream'],
  receipt: ['保存回执超时', '保存作品', '回查写入回执', '按原请求编号查找已写入版本，避免重复提交。', 'save'],
  verify: ['保存后缺少核验', '写后核验', '补采核验记录', '保存回执已到，30 秒后仍无核验记录。', 'verify'],
  index: ['作品索引缺失', '刷新回读', '重建读取索引', '写入成功，刷新后按作品索引查不到本次版本。', 'readback'],
  marker: ['配图标记不完整', '写后核验', '重建标记缓存', '标记与已核验版本不符，从已确认副本重建缓存。', 'verify'],
  stale: ['刷新读到旧版本', '刷新回读', '刷新版本缓存', '读到的版本落后于写入回执，重新读取已确认的版本。', 'readback'],
  cache: ['作品缓存未命中', '刷新回读', '回源重建缓存', '缓存没有返回已保存的作品，回源核对版本和正文。', 'readback'],
  conflict: ['草稿版本冲突', '保存作品', '保护原稿', '已有更新版本。自动重写可能覆盖新内容，已停止并保留原稿。', 'save'],
  diverged: ['正文核验不一致', '写后核验', '保留两份正文', '同一版本读到了两份不同的正文。无法判断哪份正确，保留现场交由值班核对。', 'verify'],
} as const;
type Run = [keyof typeof rules, number, number | null, number | null, number | null];
type Row = [number[], (Run | 'unseen')?];
const draftSteps: JourneyStep[] = ['request', 'save', 'verify', 'readback'];
export const beginning = 900000;
export const finish = Math.max(...(recording as Row[]).map(([times, run]) =>
  run && run !== 'unseen' ? run[4] ?? run[1] : times[times.length - 1]));

export function exercise(): Source {
  const tickets: Ticket[] = [];
  const tracks: Track[] = (recording as Row[]).map(([times, run], index) => {
    const id = index + 1;
    const draft = times.length === 4;
    const steps = draft ? draftSteps : journeySteps;
    const track: Track = { id, draft, probe: true, marks: [] };
    const rule = run && run !== 'unseen' && rules[run[0]];
    const stop = rule ? steps.indexOf(rule[4]) : times.length;
    const marks = times.slice(0, stop).map((at, i): Mark => ({ at, step: stepName[steps[i]], result: '通过', tone: 'normal' }));
    if (run && run !== 'unseen' && rule) {
      const [kind, opened, started, first, closed] = run;
      const [name, area, action, reason] = rule;
      const title = draft ? name.replace('作品', '草稿').replace('保存回执', '草稿保存回执')
        .replace('刷新读到旧版本', '回读草稿版本滞后') : name;
      const ticket: Ticket = {
        key: 'RUN-' + id, task: id, title, area, action, reason,
        method: started ? 'auto' : 'manual', opened, started: started ?? undefined,
        first: first ?? undefined, closed: closed ?? undefined, staticCheck: kind === 'verify',
      };
      track.ticket = ticket;
      tickets.push(ticket);
      marks.push(...eventsFor(ticket));
      if (closed) track.complete = closed;
    } else if (run === 'unseen') {
      marks[marks.length - 1] = { at: times[times.length - 1], step: stepName.readback, result: '未取得对应版本', tone: 'unknown' };
    } else track.complete = times.at(-1);
    track.marks = marks;
    return track;
  });
  return { tracks, tickets };
}
