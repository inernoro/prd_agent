/** 独立启动的只读测试采集器。不要从 CDS 或 MAP 主进程导入。 */
import { mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { setTimeout as delay } from 'node:timers/promises';
import { plainLabel } from './services/monitor-discovery.js';
import { notifyTestReceipt, testDestination } from './services/result-notification.js';
import { projectResults } from './services/monitor-projection.js';
import { observe, sourceKey, type Receipt, type ResultSource, type SourceState } from './services/monitor-results.js';

/** 只给配置绑定的单个预览来源加凭据。自检内容和重定向都不能指定接收方。 */
export function previewSourceHeaders(sources: ResultSource[], env: NodeJS.ProcessEnv) {
  const key = env.CDS_MONITOR_PREVIEW_TOKEN;
  const url = env.CDS_MONITOR_PREVIEW_URL;
  const project = env.CDS_MONITOR_PREVIEW_PROJECT;
  if (!key && !url && !project) return () => undefined;
  const matches = sources.filter(s => s.url === url && s.kind === 'results'
    && s.projectId === project && s.environment === 'preview');
  if (matches.length !== 1 || !key || !/^[A-Za-z0-9._~-]{32,256}$/.test(key)) {
    throw new Error('请为唯一的预览来源配置匹配的地址、项目与只读令牌');
  }
  return (s: ResultSource) => s === matches[0] ? { Authorization: 'Bearer ' + key } : undefined;
}

async function readSource(s: ResultSource, auth?: { Authorization: string }) {
  const response = await fetch(s.url, {
    signal: AbortSignal.timeout(Math.min(s.intervalSeconds * 900, 8000)),
    redirect: 'manual', headers: { ...auth, Accept: 'application/health+json, application/json' },
  });
  if (!response.ok || !response.body) {
    await response.body?.cancel();
    return { error: response.status >= 300 && response.status < 400 ? '入口发生跳转，未取得业务结果' : `采集接口返回 HTTP ${response.status}` };
  }
  const chunks: Uint8Array[] = [];
  let size = 0;
  for await (const chunk of response.body) {
    size += chunk.length;
    if (size > 1_048_576) return { error: '结果超过 1 MB，需要缩小采样范围' };
    chunks.push(chunk);
  }
  return { doc: JSON.parse(Buffer.concat(chunks).toString('utf8')) as unknown };
}

function explain(e: unknown) {
  if (e instanceof SyntaxError) return '采集接口没有返回可读的 JSON';
  if (e instanceof Error && e.name === 'TimeoutError') return '采集接口响应超时';
  const code = String((e as { cause?: { code?: string } })?.cause?.code || '');
  if (/ENOTFOUND|EAI_AGAIN/.test(code)) return '采集地址的域名解析失败';
  if (/CERT|TLS/.test(code)) return '采集地址的安全连接验证失败';
  return '未能连接采集接口';
}

async function save(path: string, data: unknown) {
  const tmp = path + '.tmp';
  await writeFile(tmp, JSON.stringify(data), { mode: 0o600, flush: true });
  await rename(tmp, path);
}
interface Checkpoint { sources: Record<string, SourceState>; receipts: Receipt[] }

async function main() {
  const destination = testDestination(process.env);
  const root = process.env.CDS_MONITOR_RUNTIME_DIR;
  if (!root) throw new Error('需要独立工作目录 CDS_MONITOR_RUNTIME_DIR');
  const stateFile = join(root, 'checkpoint.json');
  const viewDir = join(root, 'view');
  const viewFile = join(viewDir, 'results.json');
  const sources: ResultSource[] = JSON.parse(await readFile(join(root, 'sources.json'), 'utf8'));
  if (!Array.isArray(sources) || !sources.length || sources.length > 20) throw new Error('请登记 1 至 20 个测试来源');
  const ids = new Set<string>();
  for (const s of sources) {
    const url = new URL(s.url);
    const local = ['127.0.0.1', '[::1]'].includes(url.hostname);
    if (!(url.protocol === 'https:' || (local && url.protocol === 'http:')) || url.username || url.password || (url.search && !(s.kind === 'heartbeat' && url.search === '?lightweight=1')) || url.hash
      || !['staging', 'preview'].includes(s.environment) || !['results', 'heartbeat'].includes(s.kind)
      || !plainLabel(s.id) || !plainLabel(s.projectId) || !plainLabel(s.name) || ids.has(s.id)
      || !Array.isArray(s.keyTasks) || !s.keyTasks.every(t => plainLabel(t))
      || !Number.isSafeInteger(s.intervalSeconds) || s.intervalSeconds < (local ? 1 : 30) || s.intervalSeconds > 300) {
      throw new Error('请检查测试来源的环境、名称、地址、重点任务和检查间隔');
    }
    ids.add(s.id);
  }

  const headersFor = previewSourceHeaders(sources, process.env);
  await mkdir(viewDir, { recursive: true, mode: 0o700 });
  const previous: Checkpoint = JSON.parse(await readFile(stateFile, 'utf8').catch(e => {
    if (e.code !== 'ENOENT') throw e;
    return '{"sources":{},"receipts":[]}';
  }));
  const checkpoint: Checkpoint = { sources: {}, receipts: previous.receipts };
  for (const source of sources) {
    const key = sourceKey(source);
    if (previous.sources[key]) checkpoint.sources[key] = previous.sources[key];
  }
  const startedAt = Date.now();
  let commit = Promise.resolve();
  let delivery = Promise.resolve();
  async function run(source: ResultSource) {
    const key = sourceKey(source);
    while (true) {
      const start = Date.now();
      const { doc, error } = await readSource(source, headersFor(source)).catch(e => ({ error: explain(e), doc: undefined }));
      commit = commit.then(async () => {
        const result = observe(source, checkpoint.sources[key], doc, Date.now(), error);
        checkpoint.sources[key] = result.state;
        // 先保存回执和采样位置。进程重启不会再次投递同一批。
        checkpoint.receipts = checkpoint.receipts.concat(result.receipts).slice(-500);
        await save(stateFile, checkpoint);
        const rows = projectResults(Object.values(checkpoint.sources));
        await save(viewFile, rows);
        if (destination) for (const receipt of result.receipts) {
          delivery = delivery.then(async () => {
            const status = await notifyTestReceipt(receipt, destination);
            if (status) console.log(JSON.stringify({ event: receipt.id, status }));
          });
        }
        console.log(JSON.stringify({ startedAt, source: source.id, at: result.state.lastPollAt, samples: result.state.samples,
          received: result.receipts.length, gaps: result.state.tasks.filter(c => c.row.gap).length }));
      });
      await commit;
      await delay(Math.max(0, start + source.intervalSeconds * 1000 - Date.now()));
    }
  }
  await Promise.all(sources.map(run));
}

// 导入模块不能读取部署配置、启动定时器或发送请求。
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) await main();
