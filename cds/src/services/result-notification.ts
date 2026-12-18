import { createHash, randomUUID } from 'node:crypto';
import { readFile, rename, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { resultEventPath } from '../shared/monitor-result.js';
import type { AlarmMessage } from './alarm-route.js';
import { buildBarkUrl } from './bark-message.js';
import type { Receipt } from './monitor-results.js';

type TestDestination = { consoleBase: string; serverUrl: string; key: string; projectId: string };

function base(input: string) {
  const url = new URL(input);
  const local = url.protocol === 'http:' && ['127.0.0.1', '[::1]'].includes(url.hostname);
  if ((!local && url.protocol !== 'https:') || url.username || url.password || url.search || url.hash) {
    throw new Error('测试入口必须使用 HTTPS 或本机回环地址，且不包含凭据、查询参数和片段');
  }
  return url.toString().replace(/\/+$/, '');
}

/** 独立进程不继承 CDS 的通道配置。未单独配置时只写本机回执。 */
export function testDestination(env: NodeJS.ProcessEnv): TestDestination | undefined {
  const key = env.CDS_MONITOR_TEST_BARK_KEY?.trim();
  if (!key) return;
  const { CDS_MONITOR_TEST_CONSOLE, CDS_MONITOR_TEST_BARK_SERVER, CDS_MONITOR_TEST_PROJECT } = env;
  if (!CDS_MONITOR_TEST_CONSOLE || !CDS_MONITOR_TEST_BARK_SERVER || !CDS_MONITOR_TEST_PROJECT?.trim()) {
    throw new Error('必须同时指定测试控制台、测试通道地址和项目');
  }
  return { key, projectId: CDS_MONITOR_TEST_PROJECT.trim(), consoleBase: base(CDS_MONITOR_TEST_CONSOLE), serverUrl: base(CDS_MONITOR_TEST_BARK_SERVER) };
}

export function resultMessage(receipt: Receipt, consoleBase: string): AlarmMessage {
  const env = receipt.environment === 'staging' ? '测试环境' : '预览环境';
  return {
    title: receipt.title, body: env + ' · ' + (receipt.priority === 'key' ? '重点任务' : '常规任务'),
    contentFirst: true, group: env + ' · ' + receipt.projectId,
    level: receipt.state === 'recovered' ? 'passive' : 'active',
    icon: consoleBase + '/assets/monitor-' + receipt.state + '.png',
    url: consoleBase + resultEventPath(receipt.id),
  };
}

const timeoutMs = 5000;
const limit = 16 * 1024;
const fingerprint = (value: string | Uint8Array) => createHash('sha256').update(value).digest('hex');
const instance = randomUUID();
const loadedAt = Date.now();

// Bark 的 message 可能原样回显地址、设备标识与正文。只保存固定原因，其余保留摘要。
function barkFields(data: unknown) {
  const { code, message, success } = (data ?? {}) as Record<string, unknown>;
  const codeState = code === undefined ? 'missing' : code === null ? 'null' : code === '' ? 'empty'
    : typeof code === 'string' && !code.trim() ? 'blank' : typeof code !== 'number' ? 'type'
    : Number.isInteger(code) && code >= 0 && code <= 9999 ? 'valid' : 'format';
  const reason = typeof message === 'string' && /^(success|ok|device not found|invalid device key|invalid key|too many requests|unauthorized|internal server error)$/i.test(message)
    ? message : undefined;
  return {
    codeState, codeType: code === null ? 'null' : Array.isArray(code) ? 'array' : typeof code,
    code: codeState === 'valid' ? code : undefined, codeLength: typeof code === 'string' ? code.length : undefined,
    success: typeof success === 'boolean' ? success : undefined, reason,
    reasonDigest: typeof message === 'string' && !reason ? fingerprint(message) : undefined,
  };
}

function failureKind(error: unknown) {
  const { name, cause } = (error ?? {}) as { name?: string; cause?: { code?: string } };
  if (name === 'TimeoutError' || cause?.code === 'UND_ERR_CONNECT_TIMEOUT') return 'timeout';
  if (name === 'AbortError') return 'cancelled';
  const code = cause?.code;
  return code && ['ENOTFOUND', 'ECONNREFUSED', 'ECONNRESET', 'ETIMEDOUT'].includes(code) ? code : 'network';
}

async function sendBark(url: string) {
  let response: Response;
  try {
    // 记录 3xx 但不跟随，避免把设备密钥带到另一个地址。
    response = await fetch(url, { redirect: 'manual', signal: AbortSignal.timeout(timeoutMs) });
  } catch (error) {
    return { stage: 'request', failure: failureKind(error), response: null };
  }
  const mime = response.headers.get('content-type')?.split(';')[0].trim().toLowerCase();
  const requestId = response.headers.get('x-request-id') || response.headers.get('x-trace-id');
  const length = response.headers.get('content-length');
  const parts: Buffer[] = [];
  let bytes = 0;
  const facts = () => ({
    http: response.status, upstreamIdHash: requestId ? fingerprint(requestId) : undefined,
    contentType: mime && ['application/json', 'text/plain', 'text/html'].includes(mime) ? mime : mime ? 'other' : null,
    declaredBytes: length && /^\d{1,15}$/.test(length) ? Number(length) : undefined,
    bytesRead: bytes, digest: fingerprint(Buffer.concat(parts)), truncated: bytes > limit,
  });
  try {
    if (response.body) for await (const chunk of response.body) {
      parts.push(Buffer.from(chunk.subarray(0, limit - bytes)));
      bytes += chunk.length;
      if (bytes > limit) return { stage: 'limit', response: facts() };
    }
  } catch (error) {
    return { stage: 'body', failure: failureKind(error), response: { ...facts(), truncated: true } };
  }
  const snapshot = facts();
  try {
    const fields = barkFields(JSON.parse(Buffer.concat(parts).toString('utf8')));
    const stage = !response.ok ? 'http' : fields.codeState !== 'valid' ? 'contract'
      : fields.code !== 200 ? 'rejected' : 'accepted';
    return { stage, response: { ...snapshot, parsed: true, ...fields } };
  } catch {
    return { stage: 'parse', response: { ...snapshot, parsed: false } };
  }
}

/** 单个采集进程串行投递。仅在私有目录留最近 500 次尝试，写入失败也不能重发。 */
export async function notifyTestReceipt(receipt: Receipt, destination: TestDestination | undefined, root: string) {
  if (!destination || !receipt.hasDetail || receipt.projectId !== destination.projectId) return;
  const { serverUrl, key, consoleBase } = destination;
  const url = buildBarkUrl({ bark: { key, serverUrl } }, resultMessage(receipt, consoleBase));
  const start = Date.now();
  const result = await sendBark(url);
  const end = Date.now();
  const status = result.stage === 'accepted' ? 'accepted' : 'unconfirmed';
  const entry = {
    receiptId: receipt.id, projectId: receipt.projectId, environment: receipt.environment, attempt: 1,
    service: 'Bark', method: 'GET', operation: 'push', origin: new URL(serverUrl).origin,
    build: /^[a-f0-9]{40}$/i.test(process.env.CDS_COMMIT_SHA ?? '') ? process.env.CDS_COMMIT_SHA : null,
    channelHash: fingerprint(serverUrl + '\n' + key), instance, loadedAt, timeoutMs, limit,
    start, end, elapsedMs: end - start, ...result, status, retry: false,
  };
  const path = join(root, 'bark-deliveries.json');
  const history = JSON.parse(await readFile(path, 'utf8').catch(error => {
    if (error.code === 'ENOENT') return '[]';
    throw error;
  }));
  if (!Array.isArray(history)) throw new Error('通知投递记录格式错误');
  await writeFile(path + '.tmp', JSON.stringify([...history.slice(-499), entry]), { mode: 0o600, flush: true });
  await rename(path + '.tmp', path);
  return status;
}
