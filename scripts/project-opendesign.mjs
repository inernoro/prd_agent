// 只连接由调用方隔离的本机 OpenDesign。守护进程须限制导入根和命令执行权限。
// 旧任务即使超时也不重新提交，以回执中的项目、会话和任务编号查证。
import { randomUUID } from 'node:crypto';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';

const model = 'gpt-6.3-astra';
const identifier = value => {
  if (typeof value !== 'string' || !/^[\w-]{1,128}$/.test(value)) throw new Error('OpenDesign 未返回有效编号，请核对任务记录');
  return value;
};

export async function editWithOpenDesign({ dir, base, request, paths, importOnly, beforeSubmit }) {
  const { OD_BASE_URL: baseUrl, OD_API_TOKEN: token } = process.env;
  if (!/^http:\/\/127\.0\.0\.1:[1-9]\d{0,4}$/.test(baseUrl ?? '') || !token?.trim()) {
    throw new Error('请配置隔离的本机 OpenDesign 地址 OD_BASE_URL 和 OD_API_TOKEN');
  }
  const call = async (path, method = 'GET', data) => {
    const result = await fetch(baseUrl + '/api/' + path, {
      method, redirect: 'error', signal: AbortSignal.timeout(30_000),
      headers: { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json' },
      body: data === undefined ? undefined : JSON.stringify(data),
    }).catch(() => { throw new Error('OpenDesign 请求结果未知，请核对回执，勿重复提交'); });
    if (!result.ok) throw new Error('OpenDesign 返回 HTTP ' + result.status + '，请检查守护进程的授权和任务记录');
    if (method === 'PATCH' || path.endsWith('/cancel')) return;
    return result.json().catch(() => { throw new Error('OpenDesign 响应不完整，请核对回执，勿重复提交'); });
  };
  const record = (name, data) => writeFileSync(join(dir, name + '.json'), JSON.stringify(data), { flag: 'wx', mode: 0o600 });
  const sourceRef = randomUUID();
  record('source', { base, sourceRef });
  const { project, conversationId } = await call('import/folder', 'POST', {
    baseDir: join(dir, 'edit'), name: 'MAP 项目修改 ' + sourceRef.slice(0, 8),
    orchestratorWorkspace: { kind: 'scratch', sourceLabel: 'MAP 源码副本', sourceRef, baseRevision: base, writeback: 'external' },
  });
  const projectId = identifier(project?.id);
  const receipt = { projectId, conversationId: identifier(conversationId), model };
  record('project', receipt);
  await call('projects/' + projectId, 'PATCH', { metadata: { ...project.metadata, kind: 'other' } });
  if (importOnly) return receipt;

  beforeSubmit();
  const started = await call('runs', 'POST', {
    ...receipt, agentId: 'codex',
    systemPrompt: '你负责修改 MAP 源码。只能在当前目录读写清单内的普通文件。保留原文件，补齐新增文件。禁止联网、执行项目脚本、读取凭据或进行 Git 操作。不要生成独立网页或报告。完成后停止。',
    message: JSON.stringify({ request, paths }),
  });
  const runId = identifier(started.runId ?? started.id);
  record('run', { ...receipt, runId });
  const deadline = Date.now() + 600_000;
  let previous;
  while (Date.now() < deadline) {
    const { status } = await call('runs/' + runId);
    if (status === 'succeeded') return { ...receipt, runId };
    if (status === 'failed' || status === 'canceled') throw new Error('OpenDesign 未完成源码修改，请查阅任务 ' + runId);
    if (previous !== status) console.error('OpenDesign 正在处理，最长等待 10 分钟，任务 ' + runId);
    previous = status;
    await sleep(1500);
  }
  await call('runs/' + runId + '/cancel', 'POST', {});
  throw new Error('源码修改超时，已请求停止任务 ' + runId);
}
