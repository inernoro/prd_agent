import { fmt, slot, time, services, slugs, seconds, type Signal, type ReadingFrame } from './story';
import type { Network } from './replayNetwork';

// Both the canvas and the evidence inspector point to the very same recorded field.
// The network overview can contain historical observations. An individual sample cannot.
export function ports(model: Network, s: ReadingFrame) {
  const { deployment, samples, graph, facts, id } = model;
  const { now, wide, focus, reading, idx, inGap } = s;
  const snapshot = wide ? samples.at(-1) : reading;
  const cutoff = wide ? deployment.ended : now;
  const { keyMap } = graph;
  function find(key: string, scope: 'history' | 'first' | 'sample' = 'history') {
    const ids = keyMap.get(key);
    if (!ids?.length || inGap) return;
    const p = slot(ids, cutoff, (i) => facts[i].at);
    if (p < 0) return;
    const f = facts[ids[scope === 'first' ? 0 : p]];
    if (!wide && scope === 'sample' && f.row !== idx) return;
    return f;
  }
  function field(
    ch: number,
    key: string,
    format: string | ((item: Signal) => string),
    scope: 'history' | 'first' | 'sample' = 'history',
    name = key,
    explain?: string | null,
    missing = '暂无记录',
    custom?: Signal,
  ) {
    const fact = custom || find(key, scope);
    const on = !!fact;
    const label =
      focus === ch && !inGap ? (on ? (typeof format === 'function' ? format(fact) : format || fact.value) : missing) : name;
    const reason = inGap
      ? '这段时间没有留存样本，不能把之前的读数当成当前状态。'
      : explain || '这时还没有相符的记录，不能据此判定服务状态。';
    return { key, label, ch, on, fact, missing: reason };
  }
  const waiting = (snapshot?.n ?? 0) > 0;
  const q = [
    field(0, 'queue.size', (f) => '总计 ' + f.value, 'sample'),
    field(0, 'same.run', (f) => '本单 ' + f.value, 'sample'),
    field(0, 'other.wait', (f) => '其他 ' + f.value, 'sample'),
    field(0, 'queue.enter', (f) => time(f.at, true)),
    field(0, 'deploy.count', (f) => f.value + '部署', 'sample', 'deploy.count', '留存样本没有部署总数。', '部署数缺失'),
  ];
  const b = [
    snapshot?.free === null && !wide
      ? field(1, 'memory.gap', '读数缺失', 'sample')
      : field(1, 'memory.free', (f) => '可用 ' + f.value, 'sample'),
    field(
      1,
      'memory.need',
      (f) => '门槛 ' + f.value,
      'sample',
      'memory.need',
      '本单此时没有服务在队，未记录启动门槛。',
      snapshot && !waiting ? '本单未排队' : '等待读数',
    ),
    field(
      1,
      'budget.test',
      (f) => (f.value === '不足' ? '低于启动门槛' : '满足启动门槛'),
      'sample',
      'budget.test',
      '只有在队服务同时具备门槛和可用量才做比较。',
      '无比较依据',
    ),
    ...(deployment.mode === 'timeout'
      ? [
          field(1, 'memory.need', '单项 ' + fmt(deployment.requested) + ' MB', 'sample', 'memory.request'),
          field(1, 'memory.need', '余量 ' + fmt(deployment.headroom) + ' MB', 'sample', 'memory.guard'),
        ]
      : [
          field(1, 'same.run', (f) => '本单 ' + f.value, 'sample'),
          field(1, 'other.wait', (f) => '其他 ' + f.value, 'sample'),
        ]),
    field(1, 'queue.size', (f) => '总排队 ' + f.value, 'sample'),
    field(1, 'queue.size', (f) => time(f.at, true), 'sample', 'sample.at'),
  ];
  const service = services.map((name, j) => {
    const up = find(slugs[j] + '.up'),
      bad = j === 5 && id === 2 ? find('image.check') : undefined;
    const wait = find(slugs[j] + '.wait', 'sample');
    const f = bad || up || wait;
    const key = f?.key || slugs[j] + '.wait';
    const desc = name + ' 在这份采样里没有等待记录，也没有启动回执。仅凭这条记录，无法判断服务是否正常。';
    return field(
      2,
      key,
      () => name + ' · ' + (bad ? '镜像未确认' : up ? '已启动' : '等待'),
      'sample',
      key,
      desc,
      name + ' · 无记录',
      f,
    );
  });
  const match = [
    field(3, 'same.run', (f) => '同单 ' + f.value, 'sample'),
    field(3, 'run.match', '两次同单等待'),
    field(3, 'other.wait', (f) => '排除 ' + f.value, 'sample'),
    field(3, 'queue.size', (f) => '共享队列 ' + f.value, 'sample'),
    field(3, 'deploy.count', (f) => f.value + '部署', 'sample', 'deploy.count', null, '部署数缺失'),
    field(3, 'queue.enter', (f) => '入队 ' + time(f.at)),
    field(3, 'same.run', (f) => '采样 #' + (f.row + 1), 'sample', 'sample.at'),
  ];
  const warn = [
    field(4, 'risk.confirm', (f) => '确认受阻 ' + time(f.at), 'history', 'risk.confirm', null, '尚未确认'),
    find('budget.zero')
      ? field(4, 'budget.zero', snapshot?.free === 0 ? '可用 0 MB' : '曾降至 0 MB')
      : field(4, 'budget.test', (f) => '容量' + f.value, 'sample', 'budget.test', null, '等待有效复核'),
    id === 1
      ? field(4, 'warn.write', (f) => '预警 ' + time(f.at), 'history', 'warn.write', null, '尚未预警')
      : field(4, 'limit.at', (f) => '上限 ' + f.value, 'history', 'limit.at', '这时还没有写入等待上限预告。', '上限待预告'),
    id === 1
      ? field(4, 'warn.close', '预警关闭', 'history', 'warn.close', null, '持续观察')
      : field(4, 'same.run', (f) => '同单等待 ' + f.value, 'sample'),
    field(4, 'budget.test', (f) => '首采 +' + seconds(f.at - deployment.since) + ' 秒', 'first', 'first.seen'),
  ];
  const receipt = [
    id === 0
      ? field(5, 'start.timeout', '启动超时', 'history', 'start.timeout', null, '等待回执')
      : id === 1
        ? field(5, 'warn.close', '预警关闭', 'history', 'warn.close', null, '等待复核')
        : field(5, 'image.check', '镜像未确认', 'history', 'image.check', null, '等待回执'),
    field(5, 'run.final', id === 1 ? '已运行' : '部署失败', 'history', 'run.final', null, '原单待查'),
    deployment.mode === 'timeout'
      ? field(
          5,
          'start.timeout',
          '偏差 ' + (deployment.firstErrorAt - deployment.deadline) + ' ms',
          'history',
          'time.delta',
          null,
          '偏差待核对',
        )
      : deployment.mode === 'resume'
        ? field(
            5,
            slugs[deployment.services[deployment.services.length - 1][1]] + '.up',
            deployment.services.length + ' 项启动完成',
            'history',
            'service.up',
            null,
            '待核对服务',
          )
        : field(5, 'wait.clear', '内存等待结束', 'history', 'wait.clear', null, '内存仍在等待'),
    field(
      5,
      'run.wait',
      (f) => (f.value === '0 项' ? '队列已空' : s.ran ? '末次等待 ' + f.value : f.value + '等待'),
      'history',
      'run.wait',
    ),
  ];
  return [q, b, service, match, warn, receipt];
}
