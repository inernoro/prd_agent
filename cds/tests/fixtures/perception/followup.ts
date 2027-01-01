import observed from './followup.case.json';
import { count, playbackTime, roles, type Evidence, type Tone } from './startup';

/** The same project, a distinct deployment. Do not mix this worker ledger with the first retrospective. */
export const job = observed;
const { samples, since, warned, closed, ended } = job;
const initial = samples[1].at;
const concurrent = samples.find(p => p.others > 0)!.at;
const restart = samples.find(p => p.roles.length === 4)!.at;
const cleared = samples.at(-4)!.at;
const gap = samples.at(-3)!.at;
const valid = samples.at(-2)!.at;
export const elapsed = (time: number) => ((time - since) / 1000).toFixed(2);
const stops = [
  [0, since], [1250, initial], [4200, warned], [8750, concurrent], [12200, restart],
  [14300, samples.at(-6)!.at], [15100, samples.at(-5)!.at], [16600, cleared],
  [18100, gap], [20400, valid], [21800, closed], [23900, ended], [28300, ended],
];
export const queueChapters: [number, string][] = [
  [0, '原单入队'], [1250, '首次采样'], [4200, '写入预警'], [8750, '分开计时'], [12200, '继续启动'],
  [16600, '离开队列'], [18100, '读数缺失'], [21800, '队列复核'], [23900, '原单完成'],
];
export const queueDuration = stops.at(-1)![0];
export const queueTime = (ms: number) => playbackTime(ms, stops);

const log: Evidence[] = [];
function add(at: number, source: string, text: string, value: string, tone: Tone) {
  log.push({ at, source, text, value, tone });
}
add(since, '启动队列', '本次部署最早入队', '开始计时', 'signal');
for (const row of samples) {
  if (row.need && row.free !== null) {
    add(row.at, '启动队列', row.roles.length + ' 项受阻' + (row.others ? ' · 另有其它部署排队' : ''),
      '缺 ' + count(row.need - row.free) + ' MB', 'warn');
  } else {
    add(row.at, '内存采样', row.free === null ? '没有读数，复核重新计数' : '未采到等待内存的服务',
      row.free === null ? '待复查' : count(row.free) + ' MB', row.free === null ? 'warn' : 'signal');
  }
}
add(job.opened, '感知进程', '记录首份证据，等待下一次采样', '观察中', 'warn');
add(warned, '感知进程', '复核同一部署 · 合并为一条预警', '+' + elapsed(warned) + ' 秒', 'warn');
for (const s of job.services) add(s.done, roles[s.role], '收到原单服务步骤回执', '步骤完成', 'signal');
add(job.ready, '部署单', '全部服务步骤完成', '验证中', 'signal');
add(closed, '感知进程', '连续两次有效采样未见排队', '预警结束', 'signal');
add(ended, '部署单', '同一部署返回运行状态', '已完成', 'ok');
log.sort((a, b) => b.at - a.at);

export function snapshot(at: number) {
  const points = samples.filter(p => p.at <= at);
  const current = points.at(-1)!;
  const done = job.services.filter(s => s.done <= at).map(s => s.role);
  const phase = at >= cleared ? 2 : at >= concurrent ? 1 : 0;
  return { at, points, current, done, phase, events: log.filter(e => e.at <= at) };
}
export type Snapshot = ReturnType<typeof snapshot>;
export function decision({ at, current, done }: Snapshot): [Tone, string, string, string, string, string] {
  if (at < initial) return ['signal', '现场实测', '新一笔 MAP 部署进入队列', '20 分钟', '启动超时上限',
    '感知进程已经在读取启动队列。这次从入队开始计时，看多久能发现问题。'];
  if (at < warned) return ['warn', '触手捕获', '5 个服务同时在等内存', elapsed(initial), '秒 · 入队到首次采样',
    '单项启动需要 1,536 MB，首份样本只有 1,081 MB。先复核同一笔部署，避免瞬时波动触发告警。'];
  if (at < concurrent) return ['warn', '预警已写入本地账本', '不必等到第 20 分钟', elapsed(warned), '秒 · 入队到预警',
    '第二份独立样本仍缺内存。5 个受阻服务归为一次预警，原单仍有效，继续等候调度。'];
  if (at < restart) return ['warn', '隔离其他部署', '另外一笔部署也在排队', String(current.roles.length), '项 · 只跟踪本单',
    '两个部署共用同一份内存预算。分别按部署编号和操作代次关联，后来的服务单独计时。'];
  if (at < cleared) return ['signal', 'CDS 继续调度', '原队列陆续放行', String(current.roles.length), '项 · 本次采样仍在等内存',
    '可用内存回升，已获准的请求占用了部分预算。门槛随预留量变化，继续核对各个服务的回执。'];
  if (at < gap) return ['signal', '排队结束', '队列已空，继续核对原单', String(done.length) + ' / 6', '项 · 服务步骤已完成',
    '从内存队列离开，只说明不再排队。等待剩余服务的步骤回执和整单验证。'];
  if (at < valid) return ['warn', '缺少证据', '这次读不到内存，暂停结案', '0 / 2', '次 · 有效复核',
    '一次空队列后出现了缺测。保留原预警，从下一次有效读数重新计数。'];
  if (at < closed) return ['signal', '恢复读数', '复核队列是否稳定', '1 / 2', '次 · 有效复核',
    '已重新读到可用内存。等待下一份独立样本，同时核对原单验证状态。'];
  if (at < ended) return ['signal', '队列预警已结束', '等待最后一张部署回执', '2 / 2', '次 · 有效复核',
    '连续两次有效采样都没有排队。部署单还在验证，暂不确认部署成功。'];
  return ['ok', '已核对原单', '原部署完成，无需重提', '0 次', '额外部署',
    '6 项服务步骤完成，原单已返回运行状态。CDS 在余量回升后继续调度，全程没有停止其他分支。'];
}
