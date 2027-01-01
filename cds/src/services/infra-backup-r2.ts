import { r2RequestMeter } from './r2-request-meter.js';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { Readable, Transform } from 'node:stream';
import { finished, pipeline } from 'node:stream/promises';

export interface R2BackupConfig {
  endpoint: string;
  bucket: string;
  accessKeyId: string;
  secretAccessKey: string;
  prefix: string;
}

export interface VerifiedRemoteBackup {
  objectKey: string;
  bytes: number;
  sha256: string;
}

/** Recheck an independently retained copy without downloading a database dump. */
export async function inspectR2BackupObject(opts: {
  config: R2BackupConfig; fileName: string; fetchImpl?: typeof fetch;
}): Promise<VerifiedRemoteBackup> {
  const objectKey = [opts.config.prefix, opts.fileName].filter(Boolean).join('/');
  const url = objectUrl(opts.config, objectKey);
  const response = await r2RequestMeter.observe('backup', opts.fetchImpl ?? fetch)(url, {
    method: 'HEAD', redirect: 'error', signal: AbortSignal.timeout(8000),
    headers: {
      ...signedHeaders({ config: opts.config, method: 'HEAD', url, now: new Date(),
        payloadHash: crypto.createHash('sha256').update('').digest('hex') }),
      'accept-encoding': 'identity',
    },
  });
  const bytes = Number(response.headers.get('content-length'));
  const sha256 = response.headers.get('x-amz-meta-sha256')?.trim().toLowerCase() || '';
  if (!response.ok || !Number.isSafeInteger(bytes) || bytes <= 0 || !/^[a-f0-9]{64}$/.test(sha256)) {
    throw new Error('离机备份副本的大小和校验和未确认');
  }
  return { objectKey, bytes, sha256 };
}

async function r2HttpFailure(action: string, response: Response): Promise<Error> {
  // A failed upload must not turn into an unbounded read of an error page.
  const reader = response.body?.getReader();
  let body = '';
  if (reader) {
    const decoder = new TextDecoder();
    try {
      for (let left = 8192; left > 0;) {
        const { value, done } = await reader.read();
        if (done) break;
        body += decoder.decode(value.subarray(0, left), { stream: true });
        left -= value.byteLength;
      }
      body += decoder.decode();
    } catch { /* report the HTTP status even if the error body failed */ }
    finally { await reader.cancel().catch(() => undefined); }
  }
  const code = body.match(/<Code>([^<]+)<\/Code>/i)?.[1]?.trim();
  const message = body.match(/<Message>([^<]+)<\/Message>/i)?.[1]?.trim();
  const detail = [code, message].filter(Boolean).join(': ');
  return new Error(`${action}（HTTP ${response.status}${detail ? `，${detail}` : ''}）`);
}

/**
 * 从 R2 取回一份备份，并在正式文件名出现前完成大小与 sha256 双校验。
 *
 * 下载必须走流式管道：基础设施备份可能远大于 Node 可用堆，不能先读进 Buffer。
 * 临时文件只在校验通过后原子改名，网络中断或进程退出不会留下看似可恢复的半截文件。
 */
export async function downloadAndVerifyR2Backup(opts: {
  config: R2BackupConfig;
  objectKey: string;
  filePath: string;
  now?: Date;
  fetchImpl?: typeof fetch;
  /** Optional disk budget for recovery drills; checked before GET and on every chunk. */
  maxBytes?: number;
  /** Identity captured during review, independent of mutable remote metadata. */
  expectedBackup?: { bytes: number; sha256: string };
  signal?: AbortSignal;
}): Promise<VerifiedRemoteBackup> {
  const pinned = opts.expectedBackup ? { ...opts.expectedBackup } : undefined;
  if (pinned && (!Number.isSafeInteger(pinned.bytes) || pinned.bytes <= 0 || !/^[a-f0-9]{64}$/.test(pinned.sha256))) {
    throw new Error('已核对备份的大小或 sha256 无效');
  }
  const fetchImpl = r2RequestMeter.observe('backup', opts.fetchImpl ?? fetch);
  const url = objectUrl(opts.config, opts.objectKey);
  const now = opts.now ?? new Date();
  const emptyHash = crypto.createHash('sha256').update('').digest('hex');
  const head = await fetchImpl(url, {
    method: 'HEAD',
    signal: opts.signal,
    headers: signedHeaders({
      config: opts.config,
      method: 'HEAD',
      url,
      payloadHash: emptyHash,
      now,
    }),
  });
  if (!head.ok) throw await r2HttpFailure('离机备份下载前校验失败', head);
  const expectedBytes = Number(head.headers.get('content-length') || '0');
  const expectedSha256 = String(head.headers.get('x-amz-meta-sha256') || '').trim().toLowerCase();
  if (!Number.isSafeInteger(expectedBytes) || expectedBytes <= 0 || !/^[a-f0-9]{64}$/.test(expectedSha256)) {
    throw new Error('离机备份缺少可信的大小或 sha256 元数据');
  }
  if (pinned && (pinned.bytes !== expectedBytes || pinned.sha256 !== expectedSha256)) {
    throw new Error('远端备份身份与本次已核对对象不一致，未发起下载');
  }
  if (opts.maxBytes !== undefined && (!Number.isSafeInteger(opts.maxBytes) || opts.maxBytes <= 0 || expectedBytes > opts.maxBytes)) {
    throw new Error('离机备份超过本次下载空间预算');
  }

  const get = await fetchImpl(url, {
    method: 'GET',
    signal: opts.signal,
    headers: signedHeaders({
      config: opts.config,
      method: 'GET',
      url,
      payloadHash: emptyHash,
      now: new Date(now.getTime() + 1),
    }),
  });
  if (!get.ok) throw await r2HttpFailure('离机备份下载失败', get);
  if (!get.body) throw new Error('离机备份下载失败（响应没有内容）');

  await fs.promises.mkdir(path.dirname(opts.filePath), { recursive: true, mode: 0o700 });
  const tmp = `${opts.filePath}.tmp-${process.pid}-${crypto.randomBytes(6).toString('hex')}`;
  const hash = crypto.createHash('sha256');
  let bytes = 0;
  const digest = new Transform({
    transform(chunk: Buffer, _encoding, callback) {
      bytes += chunk.byteLength;
      if (bytes > expectedBytes || (opts.maxBytes !== undefined && bytes > opts.maxBytes)) {
        callback(new Error('离机备份下载字节超过已验证大小或空间预算'));
        return;
      }
      hash.update(chunk);
      callback(null, chunk);
    },
  });
  try {
    await pipeline(
      Readable.fromWeb(get.body as never),
      digest,
      fs.createWriteStream(tmp, { flags: 'wx', mode: 0o600 }),
      { signal: opts.signal },
    );
    const actualSha256 = hash.digest('hex');
    if (bytes !== expectedBytes || actualSha256 !== expectedSha256) {
      throw new Error('离机备份下载后的大小或 checksum 与远端元数据不一致');
    }
    await fs.promises.rename(tmp, opts.filePath);
    return { objectKey: opts.objectKey, bytes, sha256: actualSha256 };
  } catch (error) {
    await fs.promises.rm(tmp, { force: true }).catch(() => undefined);
    throw error;
  }
}

interface AuditRecovery {
  httpStatus: number;
  outcome: 'found' | 'created' | 'raced';
}

export async function uploadAndVerifyR2Object(opts: {
  purpose?: 'report' | 'audit';
  /** 仅普通异步审计可在 PUT 结果不确定时认领一次核对机会。 */
  claimAuditCheck?: () => boolean;
  config: R2BackupConfig;
  objectKey: string;
  body: Buffer;
  contentType?: string;
  now?: Date;
  fetchImpl?: typeof fetch;
}): Promise<VerifiedRemoteBackup & { recovery?: AuditRecovery }> {
  if (opts.body.byteLength <= 0) throw new Error('拒绝上传空对象');
  const fetchImpl = r2RequestMeter.observe(opts.purpose ?? 'object', opts.fetchImpl ?? fetch, opts.body.byteLength);
  const sha256 = crypto.createHash('sha256').update(opts.body).digest('hex');
  const url = objectUrl(opts.config, opts.objectKey);
  const now = opts.now ?? new Date();
  const check = opts.purpose === 'audit' ? opts.claimAuditCheck : undefined;
  const upload = (signal?: AbortSignal) => fetchImpl(url, {
    method: 'PUT', redirect: 'error',
    ...(signal ? { signal } : {}),
    headers: signedHeaders({
      config: opts.config,
      method: 'PUT',
      url,
      payloadHash: sha256,
      now: signal ? new Date() : now,
      extra: {
        ...(check ? { 'if-none-match': '*' } : {}),
        'content-length': String(opts.body.byteLength),
        'content-type': opts.contentType || 'application/octet-stream',
        'x-amz-meta-sha256': sha256,
      },
    }),
    body: opts.body as unknown as BodyInit,
  });
  const inspect = (signal?: AbortSignal) => fetchImpl(url, {
    method: 'HEAD', redirect: 'error',
    ...(signal ? { signal } : {}),
    headers: {
      ...signedHeaders({
        config: opts.config,
        method: 'HEAD',
        url,
        payloadHash: crypto.createHash('sha256').update('').digest('hex'),
        now: signal ? new Date() : new Date(now.getTime() + 1),
      }),
      // 回读比的是“存进去的字节数”。fetch 默认带 gzip/br 协商，文本类对象经过边缘时
      // 可能按压缩后的形态回应，长度就不再是原始字节数。这个头不纳入签名，避免边缘
      // 节点改写后造成签名不匹配。
      'accept-encoding': 'identity',
    },
  });
  const put = await upload();
  let head: Response;
  let recovery: AuditRecovery | undefined;
  if ([502, 503, 504].includes(put.status) && !put.headers.has('retry-after') && check?.()) {
    // 先查同一个键。只有明确缺失时才允许条件创建，原请求晚到也不能覆盖。
    // 首次核对、条件写和最终核对共用两秒。412 仅表示对象已存在，仍须完成下方核验。
    const signal = AbortSignal.timeout(2_000);
    await put.body?.cancel().catch(() => undefined);
    head = await inspect(signal);
    recovery = { httpStatus: put.status, outcome: 'found' };
    if (head.status === 404) {
      await head.body?.cancel().catch(() => undefined);
      const replay = await upload(signal);
      await replay.body?.cancel().catch(() => undefined);
      if (!replay.ok && replay.status !== 412) throw new Error(`审计副本条件写失败（HTTP ${replay.status}）`);
      recovery.outcome = replay.ok ? 'created' : 'raced';
      head = await inspect(signal);
    }
  } else {
    if (!put.ok) throw await r2HttpFailure('离机对象上传失败', put);
    await put.body?.cancel().catch(() => undefined);
    head = await inspect();
  }
  if (!head.ok) throw await r2HttpFailure('离机对象回读校验失败', head);
  const lengthHeader = head.headers.get('content-length');
  const bytes = Number(lengthHeader || '0');
  const remoteSha256 = String(head.headers.get('x-amz-meta-sha256') || '').trim().toLowerCase();
  if (bytes !== opts.body.byteLength || remoteSha256 !== sha256) {
    const encoding = head.headers.get('content-encoding');
    const parts = [
      bytes !== opts.body.byteLength
        ? `长度不一致：本地 ${opts.body.byteLength} 字节，远端回应 ${lengthHeader === null ? '未给出长度' : `${lengthHeader} 字节`}${encoding ? `（content-encoding=${encoding}）` : ''}`
        : '',
      remoteSha256 !== sha256
        ? (remoteSha256 ? '远端 sha256 元数据与本地不一致' : '远端没有返回 sha256 元数据')
        : '',
    ].filter(Boolean).join('；');
    throw new Error(`离机对象大小或 checksum 与本地产物不一致：${parts}`);
  }
  return { objectKey: opts.objectKey, bytes, sha256, ...(recovery ? { recovery } : {}) };
}

/**
 * 取回一个小对象的正文（验收报告这类，不是 GB 级备份）。
 *
 * 与 downloadAndVerifyR2Backup 的分工：那个为「大到装不进堆」的备份而写，必须流式落盘；
 * 这个服务的是「必须整份进内存才能返回给 HTTP 响应」的正文，所以直接给 Buffer。
 * 对象不存在时返回 null 而不是抛——调用方要据此区分「没存过」与「存了但取不回来」，
 * 前者是历史数据，后者是故障，两者绝不能混成同一条错误。
 */
export async function fetchR2ObjectBuffer(opts: {
  purpose?: 'report';
  config: R2BackupConfig;
  objectKey: string;
  signal?: AbortSignal;
  now?: Date;
  fetchImpl?: typeof fetch;
}): Promise<Buffer | null> {
  const fetchImpl = r2RequestMeter.observe(opts.purpose ?? 'object', opts.fetchImpl ?? fetch);
  const url = objectUrl(opts.config, opts.objectKey);
  const now = opts.now ?? new Date();
  const emptyHash = crypto.createHash('sha256').update('').digest('hex');
  const get = await fetchImpl(url, {
    method: 'GET',
    signal: opts.signal,
    headers: signedHeaders({ config: opts.config, method: 'GET', url, payloadHash: emptyHash, now }),
  });
  if (get.status === 404) return null;
  if (!get.ok) throw await r2HttpFailure('对象取回失败', get);
  const body = Buffer.from(await get.arrayBuffer());
  // 写入时盖了 x-amz-meta-sha256；有就必须对得上，防静默截断。
  const expected = String(get.headers.get('x-amz-meta-sha256') || '').trim().toLowerCase();
  if (/^[a-f0-9]{64}$/.test(expected)) {
    const actual = crypto.createHash('sha256').update(body).digest('hex');
    if (actual !== expected) throw new Error('对象取回后 checksum 与写入时不一致');
  }
  return body;
}

/**
 * 删除一个对象。对象本就不存在时视为成功——删除要幂等，
 * 否则「删一半失败重试」会卡在一个已经达成的目标上。
 */
export async function deleteR2Object(opts: {
  purpose?: 'report';
  config: R2BackupConfig;
  objectKey: string;
  now?: Date;
  fetchImpl?: typeof fetch;
}): Promise<void> {
  const fetchImpl = r2RequestMeter.observe(opts.purpose ?? 'object', opts.fetchImpl ?? fetch);
  const url = objectUrl(opts.config, opts.objectKey);
  const now = opts.now ?? new Date();
  const emptyHash = crypto.createHash('sha256').update('').digest('hex');
  const res = await fetchImpl(url, {
    method: 'DELETE',
    headers: signedHeaders({ config: opts.config, method: 'DELETE', url, payloadHash: emptyHash, now }),
  });
  if (!res.ok && res.status !== 404) throw await r2HttpFailure('对象删除失败', res);
}

export function r2BackupConfigFromEnv(env: Record<string, string | undefined> = process.env): R2BackupConfig | null {
  const endpoint = String(env.R2_ENDPOINT || '').trim().replace(/\/+$/, '');
  const bucket = String(env.R2_BUCKET || '').trim();
  const accessKeyId = String(env.R2_ACCESS_KEY_ID || '').trim();
  const secretAccessKey = String(env.R2_SECRET_ACCESS_KEY || '').trim();
  if (!endpoint || !bucket || !accessKeyId || !secretAccessKey) return null;
  return {
    endpoint,
    bucket,
    accessKeyId,
    secretAccessKey,
    prefix: String(env.R2_PREFIX || 'cds-infra-backups').trim().replace(/^\/+|\/+$/g, ''),
  };
}

function hmac(key: crypto.BinaryLike | crypto.KeyObject, value: string): Buffer {
  return crypto.createHmac('sha256', key).update(value).digest();
}

function encodePath(value: string): string {
  return value.split('/').map((part) => encodeURIComponent(part)).join('/');
}

function objectUrl(config: R2BackupConfig, objectKey: string): URL {
  return new URL(`${config.endpoint}/${encodeURIComponent(config.bucket)}/${encodePath(objectKey)}`);
}

function signedHeaders(opts: {
  config: R2BackupConfig;
  method: 'PUT' | 'HEAD' | 'GET' | 'DELETE';
  url: URL;
  payloadHash: string;
  now: Date;
  extra?: Record<string, string>;
}): Record<string, string> {
  const amzDate = opts.now.toISOString().replace(/[:-]|\.\d{3}/g, '');
  const date = amzDate.slice(0, 8);
  const headers: Record<string, string> = {
    host: opts.url.host,
    'x-amz-content-sha256': opts.payloadHash,
    'x-amz-date': amzDate,
    ...(opts.extra || {}),
  };
  const keys = Object.keys(headers).map((key) => key.toLowerCase()).sort();
  const canonicalHeaders = keys.map((key) => `${key}:${String(headers[key]).trim()}\n`).join('');
  const signed = keys.join(';');
  const canonical = [
    opts.method,
    opts.url.pathname,
    opts.url.searchParams.toString(),
    canonicalHeaders,
    signed,
    opts.payloadHash,
  ].join('\n');
  const scope = `${date}/auto/s3/aws4_request`;
  const toSign = [
    'AWS4-HMAC-SHA256',
    amzDate,
    scope,
    crypto.createHash('sha256').update(canonical).digest('hex'),
  ].join('\n');
  const dateKey = hmac(`AWS4${opts.config.secretAccessKey}`, date);
  const regionKey = hmac(dateKey, 'auto');
  const serviceKey = hmac(regionKey, 's3');
  const signingKey = hmac(serviceKey, 'aws4_request');
  const signature = crypto.createHmac('sha256', signingKey).update(toSign).digest('hex');
  return {
    ...headers,
    authorization: `AWS4-HMAC-SHA256 Credential=${opts.config.accessKeyId}/${scope}, SignedHeaders=${signed}, Signature=${signature}`,
  };
}

export async function sha256File(filePath: string): Promise<{ sha256: string; bytes: number }> {
  const hash = crypto.createHash('sha256');
  let bytes = 0;
  await new Promise<void>((resolve, reject) => {
    const stream = fs.createReadStream(filePath);
    stream.on('data', (chunk: string | Buffer) => { bytes += Buffer.byteLength(chunk); hash.update(chunk); });
    stream.on('error', reject);
    stream.on('end', resolve);
  });
  return { sha256: hash.digest('hex'), bytes };
}

export async function uploadAndVerifyR2Backup(opts: {
  purpose?: 'verification';
  config: R2BackupConfig;
  filePath: string;
  fileName: string;
  now?: Date;
  fetchImpl?: typeof fetch;
}): Promise<VerifiedRemoteBackup> {
  const digest = await sha256File(opts.filePath);
  const fetchImpl = r2RequestMeter.observe(opts.purpose ?? 'backup', opts.fetchImpl ?? fetch, digest.bytes);
  if (digest.bytes <= 0) throw new Error('离机备份拒绝上传空文件');
  const objectKey = [opts.config.prefix, opts.fileName].filter(Boolean).join('/');
  const url = objectUrl(opts.config, objectKey);
  const now = opts.now ?? new Date();
  const putHeaders = signedHeaders({
    config: opts.config,
    method: 'PUT',
    url,
    payloadHash: digest.sha256,
    now,
    extra: {
      'content-length': String(digest.bytes),
      'x-amz-meta-sha256': digest.sha256,
    },
  });
  // Node fetch clones the stream for redirect replay by default. The unread
  // copy retains every chunk until PUT finishes. The signature binds the
  // original host and path, so never follow or replay a signed write.
  const stream = fs.createReadStream(opts.filePath);
  // Register before fetch: the server may reject the request before the
  // asynchronous file open completes. Never leave a late open error unhandled.
  const closed = finished(stream, { cleanup: true }).catch(() => undefined);
  try {
    const put = await fetchImpl(url, {
      method: 'PUT', redirect: 'error',
      headers: putHeaders,
      body: stream as unknown as BodyInit,
      duplex: 'half',
    } as RequestInit & { duplex: 'half' });
    if (!put.ok) throw await r2HttpFailure('离机备份上传失败', put);
    await put.body?.cancel().catch(() => undefined);
    // A peer may reply after Content-Length bytes, before the async EOF read.
    // Only wait once all expected bytes have actually left the local queue.
    if (stream.bytesRead !== digest.bytes || stream.readableLength) throw new Error('离机备份上传未完整读取文件');
    if (!stream.readableEnded) {
      // An additional byte means the file changed. Do not drain a growing file.
      stream.once('data', () => stream.destroy(new Error('离机备份上传期间文件增长')));
      stream.resume();
    }
    await closed;
    if (stream.errored) throw stream.errored;
    if (!stream.readableEnded || stream.bytesRead !== digest.bytes) throw new Error('离机备份上传未完整读取文件');
  } finally {
    stream.destroy();
    await closed;
  }

  const head = await fetchImpl(url, {
    method: 'HEAD', redirect: 'error',
    headers: signedHeaders({
      config: opts.config,
      method: 'HEAD',
      url,
      payloadHash: crypto.createHash('sha256').update('').digest('hex'),
      now: new Date(now.getTime() + 1),
    }),
  });
  if (!head.ok) throw await r2HttpFailure('离机备份回读校验失败', head);
  const remoteBytes = Number(head.headers.get('content-length') || '0');
  const remoteSha256 = String(head.headers.get('x-amz-meta-sha256') || '').trim().toLowerCase();
  if (remoteBytes !== digest.bytes || remoteSha256 !== digest.sha256) {
    throw new Error('离机备份大小或 checksum 与本地产物不一致');
  }
  return { objectKey, bytes: digest.bytes, sha256: digest.sha256 };
}
