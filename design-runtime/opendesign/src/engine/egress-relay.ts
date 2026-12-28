// 模型出口转发口：引擎只拿占位 token，真实的任务级模型凭据只在这里注入。
//
// 搬迁自 cds/src/services/agent-workspace-session-runtime.ts 的 EGRESS_PROXY_SCRIPT（原来跑在一个单独的
// relay 容器里，别名 map-egress:8787）。现在引擎与本服务同处一个容器，转发口改成本服务进程里的一个
// 只监听 127.0.0.1 的 HTTP 服务。规则逐条不变：
// - 只认 `Bearer <占位 token>`，常量时间比较；
// - 每分钟最多 240 个请求；只放行 POST 到受控模型出口的 Responses 端点；
// - 自己解析 DNS，任何一个解析结果落在私网 / 回环 / 链路本地 / 元数据等保留段即拒绝（502）；
// - 删掉调用方带来的一切凭据头与转发头，换成真实票据；
// - 拒绝 3xx（不跟随、不透传 Location），拒绝 CONNECT 与 upgrade。
import crypto from 'node:crypto';
import dns from 'node:dns';
import http from 'node:http';
import https from 'node:https';
import net from 'node:net';
import type { AddressInfo } from 'node:net';

import { AgentWorkspaceRuntimeError } from '../errors.js';
import { validateTransferUrl } from '../workspace/transfer.js';
import { observeFilmBalance, type BalanceCode } from './film-balance.js';

const DENIED_SUBNETS: ReadonlyArray<readonly [string, number, 'ipv4' | 'ipv6']> = [
  ['0.0.0.0', 8, 'ipv4'], ['10.0.0.0', 8, 'ipv4'], ['100.64.0.0', 10, 'ipv4'],
  ['127.0.0.0', 8, 'ipv4'], ['169.254.0.0', 16, 'ipv4'], ['172.16.0.0', 12, 'ipv4'],
  ['192.0.0.0', 24, 'ipv4'], ['192.0.2.0', 24, 'ipv4'], ['192.168.0.0', 16, 'ipv4'],
  ['192.88.99.0', 24, 'ipv4'], ['198.18.0.0', 15, 'ipv4'], ['198.51.100.0', 24, 'ipv4'],
  ['203.0.113.0', 24, 'ipv4'], ['224.0.0.0', 4, 'ipv4'], ['240.0.0.0', 4, 'ipv4'],
  ['::', 128, 'ipv6'], ['::1', 128, 'ipv6'],
  ['64:ff9b::', 96, 'ipv6'], ['64:ff9b:1::', 48, 'ipv6'], ['100::', 64, 'ipv6'],
  ['2001:10::', 28, 'ipv6'], ['2001:20::', 28, 'ipv6'], ['2001:db8::', 32, 'ipv6'],
  ['fc00::', 7, 'ipv6'], ['fe80::', 10, 'ipv6'], ['fec0::', 10, 'ipv6'], ['ff00::', 8, 'ipv6'],
];

const deniedAddresses = new net.BlockList();
for (const [address, prefix, type] of DENIED_SUBNETS) deniedAddresses.addSubnet(address, prefix, type);

/** 解析结果是否落在不允许转发的地址段。解析不出族的一律按拒绝处理（fail closed）。 */
export function isDeniedEgressAddress(address: string): boolean {
  const value = String(address || '').toLowerCase().split('%')[0];
  const family = net.isIP(value);
  if (family === 4) return deniedAddresses.check(value, 'ipv4');
  if (family === 6) {
    if (value.startsWith('::ffff:') && net.isIP(value.slice(7)) === 4) return isDeniedEgressAddress(value.slice(7));
    return deniedAddresses.check(value, 'ipv6');
  }
  return true;
}

const STRIPPED_REQUEST_HEADERS = [
  'authorization', 'proxy-authorization', 'x-api-key', 'api-key', 'apikey',
  'openai-api-key', 'anthropic-api-key', 'x-goog-api-key', 'x-auth-token',
  'x-access-token', 'cookie', 'set-cookie', 'connection', 'proxy-connection',
  'upgrade', 'forwarded', 'x-forwarded-for', 'x-forwarded-host', 'x-forwarded-proto',
];

export interface TerminalGatewayRejectionInfo {
  statusCode: number;
  errorCode: string;
}

export interface EgressRelayOptions {
  modelBaseUrl: string;
  modelGatewayCredential: string;
  relayClientToken: string;
  port: number;
  sourceSystem?: string;
  appCallerCode?: string;
  userId?: string;
  runId?: string;
  browserFilm?: boolean;
  /** 仅供服务配置中钉死的内部 LLMGW 地址；任务自报的任意私网地址仍然拒绝。 */
  allowPrivateTarget?: boolean;
  /** 测试注入：默认使用上面的保留段判据。生产代码不传。 */
  isDeniedAddress?: (address: string) => boolean;
  maxRequestsPerMinute?: number;
  /** 网关返回确定性任务租约/许可/短期凭据终态拒绝（401/403）时回调一次，便于执行器立即终止当前 run。 */
  onTerminalGatewayRejection?: (info: TerminalGatewayRejectionInfo) => void;
}

export interface EgressRelay {
  /** 交给 Codex 配置的 base_url（本机地址 + 受控模型出口路径）。 */
  readonly proxiedBaseUrl: string;
  readonly port: number;
  close(): Promise<void>;
}

function parseTarget(value: string, allowPrivateTarget: boolean): URL {
  if (!allowPrivateTarget) return validateTransferUrl(value, 'modelBaseUrl');
  let parsed: URL;
  try {
    parsed = new URL(value);
  } catch {
    throw new AgentWorkspaceRuntimeError('workspace_transfer_invalid', 'modelBaseUrl must be an absolute HTTP URL');
  }
  if ((parsed.protocol !== 'https:' && parsed.protocol !== 'http:')
      || parsed.username || parsed.password || parsed.hash || parsed.search) {
    throw new AgentWorkspaceRuntimeError(
      'workspace_transfer_invalid',
      'modelBaseUrl must be an HTTP URL without credentials, query parameters, or fragments',
    );
  }
  return parsed;
}

const MAX_TERMINAL_AUTH_BODY_BYTES = 16 * 1024;
const TERMINAL_GATEWAY_AUTH_PREFIXES = [
  'TASK_EXECUTION_LEASE_',
  'TASK_PERMIT_',
  'TASK_TRIGGER_',
  'GATEWAY_RUNTIME_GRANT_',
  'RUNTIME_GRANT_',
  'GATEWAY_KEY_',
  'SERVICE_KEY_',
];
const TERMINAL_GATEWAY_AUTH_EXACT = new Set([
  'GATEWAY_INVOCATION_NOT_AUTHORIZED',
]);

function extractTerminalGatewayAuthCode(statusCode: number, body: Buffer): string | null {
  if (statusCode !== 401 && statusCode !== 403) return null;
  if (body.length === 0 || body.length > MAX_TERMINAL_AUTH_BODY_BYTES) return null;
  try {
    const parsed = JSON.parse(body.toString('utf8')) as Record<string, unknown>;
    const nested = parsed.error && typeof parsed.error === 'object'
      ? parsed.error as Record<string, unknown>
      : null;
    const rawCode = typeof nested?.code === 'string'
      ? nested.code
      : typeof parsed.errorCode === 'string'
        ? parsed.errorCode
        : typeof parsed.code === 'string'
          ? parsed.code
          : '';
    const code = rawCode.trim().toUpperCase();
    if (!code) return null;
    if (TERMINAL_GATEWAY_AUTH_EXACT.has(code)) return code;
    if (TERMINAL_GATEWAY_AUTH_PREFIXES.some((prefix) => code.startsWith(prefix))) return code;
    return null;
  } catch {
    return null;
  }
}

export async function startEgressRelay(options: EgressRelayOptions): Promise<EgressRelay> {
  // 内部 HTTP 只对上层已经与服务固定配置逐字匹配过的 LLMGW 地址开放。普通任务地址仍走
  // validateTransferUrl 的 HTTPS 与 SSRF 约束，不能靠请求体自行打开私网出口。
  const target = parseTarget(options.modelBaseUrl, options.allowPrivateTarget === true);
  const prefix = target.pathname || '/';
  const isDenied = options.isDeniedAddress ?? isDeniedEgressAddress;
  const maxRequestsPerMinute = options.maxRequestsPerMinute ?? 240;
  const requestStarts: number[] = [];
  // One relay belongs to one task. A new submission or resume gets a fresh
  // relay, even when the user, project and selected pool are unchanged.
  let balanceRefusal: BalanceCode | undefined;
  const expected = Buffer.from(`Bearer ${options.relayClientToken}`, 'utf8');
  let latchedTerminalAuth: { statusCode: number; contentType: string; body: Buffer; errorCode: string } | null = null;
  let notifiedTerminalAuth = false;

  const authorized = (value: unknown): boolean => {
    if (!options.relayClientToken || typeof value !== 'string') return false;
    const actual = Buffer.from(value, 'utf8');
    return actual.length === expected.length && crypto.timingSafeEqual(actual, expected);
  };
  const admitted = (): boolean => {
    const cutoff = Date.now() - 60_000;
    while (requestStarts.length && requestStarts[0] < cutoff) requestStarts.shift();
    if (requestStarts.length >= maxRequestsPerMinute) return false;
    requestStarts.push(Date.now());
    return true;
  };
  const pathAllowed = (raw: string): boolean => {
    try {
      const pathname = new URL(raw, 'http://relay.invalid').pathname;
      const basePath = prefix === '/' ? '' : prefix.replace(/\/$/, '');
      return pathname === `${basePath}/responses`;
    } catch {
      return false;
    }
  };

  const server = http.createServer((req, res) => {
    if (req.url === '/__health') {
      res.writeHead(options.modelGatewayCredential && options.relayClientToken ? 204 : 503);
      res.end();
      return;
    }
    if (!authorized(req.headers.authorization)) { res.writeHead(401); res.end(); return; }
    if (!admitted()) { res.writeHead(429, { 'retry-after': '60' }); res.end(); return; }
    if (req.method !== 'POST' || !pathAllowed(req.url || '/')) {
      res.writeHead(403); res.end(); return;
    }
    if (latchedTerminalAuth) {
      // 当前任务的租约/许可/短期凭据已被网关确定性拒绝（不可通过同票据重试自愈）：
      // 本机直接回放原拒绝响应并排空下游请求体，不再把 SDK 的 5~6 次自动重试重复打进网关日志。
      req.resume();
      res.writeHead(latchedTerminalAuth.statusCode, {
        'Content-Type': latchedTerminalAuth.contentType,
        'Content-Length': String(latchedTerminalAuth.body.length),
        'X-Egress-Terminal-Shortcircuit': latchedTerminalAuth.errorCode,
      });
      res.end(latchedTerminalAuth.body);
      return;
    }
    if (balanceRefusal) {
      req.resume();
      res.writeHead(402, { 'content-type': 'application/json', 'cache-control': 'no-store' });
      res.end(JSON.stringify({ error: {
        type: 'insufficient_quota', code: balanceRefusal, message: 'The video provider has insufficient balance.',
      } }));
      return;
    }
    dns.lookup(target.hostname, { all: true, verbatim: true }, (lookupError, addresses) => {
      if (lookupError || !addresses.length || (!options.allowPrivateTarget && addresses.some((entry) => isDenied(entry.address)))) {
        res.writeHead(502); res.end(); return;
      }
      const selected = addresses[0];
      const headers: http.OutgoingHttpHeaders = { ...req.headers, host: target.host };
      for (const name of STRIPPED_REQUEST_HEADERS) delete headers[name];
      headers.authorization = `Bearer ${options.modelGatewayCredential}`;
      if (options.sourceSystem) headers['x-gateway-source'] = options.sourceSystem;
      if (options.appCallerCode) headers['x-gateway-app-caller'] = options.appCallerCode;
      if (options.userId) headers['x-gateway-user-id'] = options.userId;
      if (options.runId) headers['x-gateway-run-id'] = options.runId;
      const transport = target.protocol === 'https:' ? https : http;
      const upstream = transport.request({
        protocol: target.protocol,
        hostname: target.hostname,
        port: target.port || undefined,
        method: req.method,
        path: req.url,
        headers,
        lookup: ((_hostname: string, lookupOptions: unknown, callback: (...args: unknown[]) => void) => {
          if (lookupOptions && typeof lookupOptions === 'object' && (lookupOptions as { all?: boolean }).all) {
            callback(null, [selected]);
            return;
          }
          callback(null, selected.address, selected.family);
        }) as unknown as net.LookupFunction,
      }, (upstreamResponse) => {
        if ((upstreamResponse.statusCode || 0) >= 300 && (upstreamResponse.statusCode || 0) < 400) {
          upstreamResponse.resume(); res.writeHead(502); res.end(); return;
        }
        const statusCode = upstreamResponse.statusCode || 502;
        const responseHeaders = { ...upstreamResponse.headers };
        delete responseHeaders.location;

        // A 403 may carry a provider billing code instead of a gateway auth
        // rejection. Observe the same bytes before either forwarding path.
        if (options.browserFilm && options.runId && options.sourceSystem === 'map')
          observeFilmBalance(upstreamResponse, code => { balanceRefusal = code; });

        if (statusCode === 401 || statusCode === 403) {
          const chunks: Buffer[] = [];
          let totalBytes = 0;
          let overflowed = false;
          const writeWithBackpressure = (buf: Buffer) => {
            if (!res.write(buf)) {
              upstreamResponse.pause();
              res.once('drain', () => upstreamResponse.resume());
            }
          };
          upstreamResponse.on('data', (chunk: Buffer | string) => {
            const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
            if (overflowed) {
              writeWithBackpressure(buf);
              return;
            }
            totalBytes += buf.length;
            if (totalBytes <= MAX_TERMINAL_AUTH_BODY_BYTES) {
              chunks.push(buf);
              return;
            }
            // 超过 16 KiB 终态识别缓冲上限：立即切回原样流式透传（保留上游原始 Content-Length / Transfer-Encoding），
            // 先刷出已缓存分片再转发当前及后续分片，绝不截断普通大体积 401/403 业务响应。
            overflowed = true;
            if (!res.headersSent) {
              res.writeHead(statusCode, responseHeaders);
            }
            for (const buffered of chunks) {
              res.write(buffered);
            }
            chunks.length = 0;
            writeWithBackpressure(buf);
          });
          upstreamResponse.on('end', () => {
            if (overflowed) {
              res.end();
              return;
            }
            const fullBody = Buffer.concat(chunks);
            const terminalCode = extractTerminalGatewayAuthCode(statusCode, fullBody);
            if (terminalCode && !latchedTerminalAuth) {
              latchedTerminalAuth = {
                statusCode,
                contentType: typeof responseHeaders['content-type'] === 'string'
                  ? responseHeaders['content-type']
                  : 'application/json; charset=utf-8',
                body: fullBody,
                errorCode: terminalCode,
              };
              if (!notifiedTerminalAuth) {
                notifiedTerminalAuth = true;
                try {
                  options.onTerminalGatewayRejection?.({ statusCode, errorCode: terminalCode });
                } catch {
                  // 回调异常不影响向客户端返回真实网关错误
                }
              }
            }
            if (!res.headersSent) {
              delete responseHeaders['transfer-encoding'];
              responseHeaders['content-length'] = String(fullBody.length);
              res.writeHead(statusCode, responseHeaders);
            }
            res.end(fullBody);
          });
          upstreamResponse.on('aborted', () => res.destroy());
          upstreamResponse.on('error', () => res.destroy());
          return;
        }

        res.writeHead(statusCode, responseHeaders);
        upstreamResponse.pipe(res);
        // pipe 不会把上游响应体的中断传给下游：MAP 发完响应头后断流，下游要等 90 秒超时才知道。
        // 上游一断就立刻掐掉下游，让 OpenDesign 马上看到这一轮被打断，而不是白等。
        const abortDownstream = () => res.destroy();
        upstreamResponse.on('aborted', abortDownstream);
        upstreamResponse.on('error', abortDownstream);
      });
      upstream.on('error', () => { if (!res.headersSent) res.writeHead(502); res.end(); });
      upstream.setTimeout?.(90_000, () => upstream.destroy());
      // 反方向同理：OpenDesign 取消或断开时 req.pipe 只是脱钩，上游模型调用会接着烧 token、
      // 占着中继的连接直到 90 秒超时。下游一关（且不是正常写完）就掐掉上游。
      res.on('close', () => { if (!res.writableFinished) upstream.destroy(); });
      req.pipe(upstream);
    });
  });
  server.maxConnections = 16;
  server.headersTimeout = 10_000;
  server.requestTimeout = 900_000;
  server.keepAliveTimeout = 5_000;
  server.on('connection', (socket) => socket.setTimeout(90_000, () => socket.destroy()));
  server.on('connect', (_req, socket) => socket.destroy());
  server.on('upgrade', (_req, socket) => socket.destroy());

  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(options.port, '127.0.0.1', () => {
      server.off('error', reject);
      resolve();
    });
  });
  const port = (server.address() as AddressInfo).port;
  const basePath = target.pathname === '/' ? '' : target.pathname.replace(/\/$/, '');
  return {
    proxiedBaseUrl: `http://127.0.0.1:${port}${basePath}`,
    port,
    close: () => new Promise<void>((resolve) => {
      server.closeAllConnections?.();
      server.close(() => resolve());
    }),
  };
}
