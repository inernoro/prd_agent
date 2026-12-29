import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { expect, it } from 'vitest';
import { HotspotReport } from '../../web/src/components/monitoring/OperationHotspots.js';

const frame = { startedAt: '2026-12-15T00:00:00Z', durationMs: 32_000, rows: [
  { name: '分支列表', totalMs: 101, count: 1, maxMs: 101, errors: 1 },
  { name: '分支指标', totalMs: 6000, count: 3, maxMs: 4000, aborted: 2 },
] };
const data = {
  generatedAt: frame.startedAt, builds: 6,
  requests: { current: frame, previous: null, active: [{name: '部署诊断', count: 2}] },
  thread: { current: { ...frame, rows: [] }, previous: null, streams: 4, eventLoop: {samples: 0, p99Ms: 0} },
  services: { sampledAt: Date.now(), intervalMs: 15_000,
    services: [{branch: 'main', service: 'api', cpuPercent: 148.2, memUsedMB: 490}] },
};
const local = [{ name: '读取版本', protocol: 'http/1.1', count: 4, beforeMs: 11264, ttfbMs: 104, totalMs: 11430 }];
function render(props: Parameters<typeof HotspotReport>[0]) {
  return renderToStaticMarkup(createElement(HotspotReport, props)).replace(/<[^>]*>/g, '');
}
it('按累计请求耗时定位高频操作，分列 CPU、阻塞、断开和本机网络时间', () => {
  const html = render({data, local, hasProject: true});
  expect(html.indexOf('分支指标')).toBeLessThan(html.indexOf('分支列表'));
  for (const text of ['6.00 秒', '5xx 1 次', '中途断开 2 次', '部署诊断 × 2', '148.2%', '内存 490 MB',
    '待采样', '近 1 小时构建 6 次', '发出前 11.26 秒', '等首字节 104 ms']) expect(html).toContain(text);
  expect(render({ data, local, hasProject: false })).not.toContain('main / api');
});
it('无系统权限或主控不可用时仍提供本地耗时，不构造服务占用数据', () => {
  const html = render({ data: null, local, hasProject: true });
  expect(html).toContain('读取版本');
  expect(html).not.toMatch(/主控请求|主线程|本项目服务|CPU/);
  expect(render({ data: {...data, services: null}, local: [], hasProject: true })).toContain('暂无可归属');
});

it('展示独立的数据库读数，旧主控没有样本时不把未知显示为零', () => {
  const dbFrame = { ...frame, rows: [{name:'设计稿修订', count:2, totalMs:410, maxMs:350,
    documents:78, maxDocuments:76, errors:1, streamBatches:3}] };
  const database = { current:dbFrame, previous:null, startup:dbFrame, active:[{name:'分支状态',count:3}] };
  const html = render({data:{...data, database}, local, hasProject:false});
  for (const word of ['MongoDB 批量读取', '设计稿修订', '78 行', '单次最多 76 行', '流式读取 3 批', '失败 1 次', '分支状态 × 3', '启动后 2 分钟']) {
    expect(html).toContain(word);
  }
  expect(render({data,local,hasProject:false})).not.toContain('MongoDB 批量读取');
  expect(html).not.toContain('恢复等待');
  const measured = { ...dbFrame, rows: [{ ...dbFrame.rows[0], streamYields: 9, streamYieldMs: 213 }] };
  const current = render({data:{...data, database:{...database, current:measured}}, local, hasProject:false});
  expect(current).toContain('让出主线程 9 次');
  expect(current).toContain('恢复等待 213 ms');
  expect(current).toContain('已计入累计耗时');
});

it('分开主控与项目内存，显示主体、分母和口径，证据不足时不猜百分比', () => {
  const infrastructure = { sampledAt: Date.now(), hostMiB: 8192, rows:[
    {label:'CDS 状态库',system:true,memMiB:2048,cpuPercent:20},
    {label:'mysql',system:false,memMiB:1024,cpuPercent:2},
  ]};
  const html = render({data:{...data,infrastructure},local,hasProject:true});
  for (const snippet of ['基础设施内存','CDS 状态库','本项目 · mysql','2.00 GiB','25.0%','12.5%','进程 RSS','容器']) expect(html).toContain(snippet);
  expect(render({data:{...data,infrastructure:{...infrastructure,hostMiB:null}},local,hasProject:true})).not.toContain('25.0%');
  expect(render({data:{...data,infrastructure},local,hasProject:false})).not.toContain('CDS 状态库');
  expect(render({data,local,hasProject:true})).not.toContain('基础设施内存');
  const missing = render({data:{...data,infrastructure:{...infrastructure,rows:[],degraded:true}},local,hasProject:true});
  expect(missing).toContain('基础设施采样不完整');
  expect(missing).not.toContain('本项目 · mysql');
});

it('本机盘点标明全项目范围与缺测，不把未登记容器当成垃圾',()=>{
  const none={running:0,measured:0,memMiB:0};
  const hostMemory={sampledAt:Date.now(),intervalMs:30000,running:2,measured:1,memMiB:2048,
    groups:{branch:{running:1,measured:1,memMiB:2048},unmatched:{running:1,measured:0,memMiB:0},
      infrastructure:none,system:none,ambiguous:none},hostUsedMiB:8192,differenceMiB:null};
  const html=render({data:{...data,hostMemory},local,hasProject:false});
  for(const text of ['本机内存归属','全项目','2.00 GiB','缺读数','未匹配登记','清理前需核实归属'])expect(html).toContain(text);
  expect(html).not.toContain('与容器合计相差');
  expect(html).not.toContain('按标签核对');
  const marked = render({data:{...data,hostMemory:{...hostMemory,
    unmatchedByLabel:{compose:{running:1,measured:0,memMiB:0}}}},local,hasProject:false});
  expect(marked).toContain('有 Compose 标记');
  expect(marked).not.toContain('CDS 任务标记');
  expect(marked).toContain('无法证明容器可停');
  expect(render({data:{...data,hostMemory:null},local,hasProject:true})).toContain('尚无近期盘点');
});

it('R2 请求分来源显示，明确主控范围、重置和上传字节口径，兼容旧主控', () => {
  expect(render({ data, local, hasProject: true })).not.toContain('R2 请求来源');
  const r2 = { startedAt: 1_730_000_000_000, rows: [
    { source: 'audit' as const, method: 'PUT' as const, attempts: 8, inFlight: 1, succeeded: 7, notFound: 0,
      throttled: 0, otherHttpErrors: 0, transportErrors: 0, acceptedPutBytes: 1_200_000 },
    { source: 'report' as const, method: 'GET' as const, attempts: 3, inFlight: 0, succeeded: 0, notFound: 2,
      throttled: 1, otherHttpErrors: 0, transportErrors: 0, acceptedPutBytes: 0 },
  ] };
  const html = render({ data: { ...data, r2 }, local, hasProject: true });
  for (const text of ['全项目', '重启后重新计数', '11 次请求', 'PUT 8 次', '上传 1.20 MB',
    '404 共 2 次', '异地审计', '验收报告', '限流 1', '进行中 1', '覆盖和重传']) expect(html).toContain(text);
  expect(render({ data: { ...data, r2: { ...r2, rows: [] } }, local, hasProject: false })).toContain('还没有记录到请求');
});
