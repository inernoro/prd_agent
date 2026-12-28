/**
 * Forwarder HTTP / SSE / WebSocket 代理(B'.2-forwarder)
 *
 * 对应 doc/report.cds.forwarder-success.md
 *
 * 职责:
 *   1. 给定 RouteRecord(由 resolver 返回)+ 客户端 req/res,把请求 pipe 到 upstream
 *   2. 透传 headers + 累积 X-Forwarded-For + Host + X-Forwarded-Proto
 *   3. SSE / 长连接不缓冲;客户端断开释放 upstream
 *   4. WebSocket Upgrade 双向 socket pipe
 *   5. 失败:upstream 拒接 → 503;upstream 超时 → 504;upstream reset → 502;无路由 → 503
 *   6. 暴露 getStats() 滑动窗口统计
 *
 * 设计要点:
 *   - 用 Node 内置 http.request,**不**引第三方 lib
 *   - upstreamHost / upstreamPort 全部来自路由表,client headers 不能改写
 *   - keepalive Agent 复用上游连接(socket leak 防御)
 *   - getStats 内部用环形 latency 数组 + 60s 时间窗口 RPS
 */

import http from 'node:http';
import { refusePublicApiDocs } from './private-api-docs.js';
import { ControlPlaneStreams, type WidgetStreamRecoveryOptions } from './control-plane-stream.js';
import { isHostedSitePreviewRequest, omitHostedSitePreviewBody, redactHostedSitePreviewLog } from '../services/hosted-site-preview-log-policy.js';
import { setCdsForwardedHost } from '../services/forwarded-host.js';
import { widgetProof, widgetProofHeader } from './widget-proof.js';
import zlib from 'node:zlib';
import type { IncomingMessage, ServerResponse } from 'node:http';
import type { Socket } from 'node:net';
import type { ProxyStats, RouteRecord } from './types.js';
import { isPreviewWidgetNavigation } from '../widget-script.js';
import { applyPreviewCachePolicy } from '../services/preview-cache-policy.js';
import { buildPreviewWidgetTag, previewLoginDocument, servePageSpeed, servePreviewWidgetAsset } from '../services/preview-widget-asset.js';
import { buildForwarderWaitingPageHtml } from './waiting-page.js';
import { PROBE_MARKER_HEADER } from '../services/probe-marker.js';
import { PreviewActivityCollector, type PreviewActivitySnapshot } from './preview-activity.js';
import {
  classifyHttpRequestKind,
  createBodyCapture,
  isBinaryContentType,
  createRequestId,
  redactHeaders,
  filterActiveHttpRequests,
  type ActiveHttpRequestRecord,
  type HttpActiveRequestFilter,
  type HttpLogSink,
} from '../services/http-log-store.js';

export interface ProxyHandlerOptions {
  widgetStreamRecovery?: WidgetStreamRecoveryOptions;
  /** upstream socket 空闲超时 ms，默认 5000(5s 无应答 → 504) */
  upstreamTimeoutMs?: number;
  /** 标准 POST 模型生成端点的有界空闲超时 ms，默认 300000(5 分钟)。 */
  llmUpstreamTimeoutMs?: number;
  /** 等候页文案 */
  waitingPageHtml?: string;
  /** keepalive agent(可注入测试) */
  agent?: http.Agent;
  /** logger 注入 */
  logger?: { info?: (m: string) => void; warn?: (m: string) => void; error?: (m: string) => void };
  /** 持久化 HTTP 日志 sink；每条请求单独文档写入 Mongo。 */
  httpLogStore?: HttpLogSink | null;
  /** master daemon 的 admin REST 端口(默认 127.0.0.1) */
  masterPassthroughHost?: string;
  /** master daemon 的 admin REST 端口(默认 9900),`/_cds/api/*` 请求转发到此 */
  masterPassthroughPort?: number;
  /** 本机独立身份进程。只接受公开的浮窗登录入口查询。 */
  identityPanelPort?: number;
  /**
   * Unknown host fallback:当 route 表查不到 host(分支 building/error/stopped 等
   * 非 running 状态,publisher 不发布)时,转给 master 的 worker proxy 端口
   * (默认 5500),让 master 用 ProxyService.serveStartingPageV2 等丰富等候/错误页
   * 处理。设为 0 或 undefined 关闭 fallback,走原本的 plain text 503 等候页。
   */
  unknownHostFallbackHost?: string;
  /** Unknown host fallback 端口(默认 5500 = master workerPort)。 */
  unknownHostFallbackPort?: number;
  /**
   * 复制集被动健康回调（debt #12）：上游连接级失败 / 成功给出响应时通知注册表，
   * 死副本在数据面就地临时摘除（控制面对账之外的最后防线）。
   */
  replicaHealth?: {
    noteFailure(route: RouteRecord, code: string | undefined): void;
    noteSuccess(route: RouteRecord): void;
  } | null;
}

const DEFAULT_WAITING_HTML = 'CDS waiting';
const LONG_RUNNING_IMAGE_TIMEOUT_MS = 600_000;
const DEFAULT_LLM_UPSTREAM_TIMEOUT_MS = 300_000;

function isLongRunningImageRequest(path: string): boolean {
  return /^\/v1\/images\/(?:generations|edits)(?:\/|\?|$)/i.test(path);
}

function isLlmGenerationRequest(method: string | undefined, path: string): boolean {
  return method === 'POST' && /^\/v1\/(?:chat\/completions|responses|completions|messages)(?:\?|$)/.test(path);
}

/** 滑动窗口最近 60 秒的请求时间戳 + 最近 N 条延迟。 */
class StatsCollector {
  totalRequests = 0;
  requestsByHost: Map<string, number> = new Map();
  statusCounts: Map<string, number> = new Map();
  errorCount = 0;
  error503Count = 0;
  private latencies: number[] = []; // 环形,只保留最后 1000 条
  private requestTimestamps: number[] = []; // 最近 60s

  record(host: string, status: number, latencyMs: number) {
    this.totalRequests += 1;
    this.requestsByHost.set(host, (this.requestsByHost.get(host) ?? 0) + 1);
    const skey = String(status);
    this.statusCounts.set(skey, (this.statusCounts.get(skey) ?? 0) + 1);
    if (status >= 400) this.errorCount += 1;
    if (status === 503) this.error503Count += 1;
    this.latencies.push(latencyMs);
    if (this.latencies.length > 1000) this.latencies.shift();
    const now = Date.now();
    this.requestTimestamps.push(now);
    // 清理 60s 之外
    const cutoff = now - 60_000;
    while (this.requestTimestamps.length > 0 && this.requestTimestamps[0] < cutoff) {
      this.requestTimestamps.shift();
    }
  }

  snapshot(): ProxyStats {
    const sorted = [...this.latencies].sort((a, b) => a - b);
    const p50 = sorted.length === 0 ? 0 : sorted[Math.floor(sorted.length * 0.5)];
    const p99 = sorted.length === 0 ? 0 : sorted[Math.floor(sorted.length * 0.99)] ?? sorted[sorted.length - 1];
    const requestsByHost: Record<string, number> = {};
    for (const [k, v] of this.requestsByHost.entries()) requestsByHost[k] = v;
    const statusCounts: Record<string, number> = {};
    for (const [k, v] of this.statusCounts.entries()) statusCounts[k] = v;
    // 60s rps:窗口内总数 / 60(浮点)
    const rps = this.requestTimestamps.length / 60;
    return {
      totalRequests: this.totalRequests,
      requestsByHost,
      statusCounts,
      p50LatencyMs: p50,
      p99LatencyMs: p99,
      last60sRps: rps,
      errorCount: this.errorCount,
      error503Count: this.error503Count,
    };
  }
}

interface ResolvedProxyOptions {
  upstreamTimeoutMs: number;
  llmUpstreamTimeoutMs: number;
  waitingPageHtml: string;
  masterPassthroughHost: string;
  masterPassthroughPort: number;
  identityPanelPort?: number;
  unknownHostFallbackHost: string | undefined;
  unknownHostFallbackPort: number | undefined;
  logger: ProxyHandlerOptions['logger'];
  httpLogStore: HttpLogSink | null;
  replicaHealth: ProxyHandlerOptions['replicaHealth'];
}

export class ProxyHandler {
  private agent: http.Agent;
  private opts: ResolvedProxyOptions;
  private stats = new StatsCollector();
  private readonly previewActivity = new PreviewActivityCollector();
  private readonly widgetStreams: ControlPlaneStreams;

  constructor(opts: ProxyHandlerOptions = {}) {
    this.widgetStreams = new ControlPlaneStreams(opts.widgetStreamRecovery);
    this.opts = {
      upstreamTimeoutMs: opts.upstreamTimeoutMs ?? 5000,
      llmUpstreamTimeoutMs: opts.llmUpstreamTimeoutMs != null && Number.isFinite(opts.llmUpstreamTimeoutMs) && opts.llmUpstreamTimeoutMs > 0
        ? opts.llmUpstreamTimeoutMs : DEFAULT_LLM_UPSTREAM_TIMEOUT_MS,
      waitingPageHtml: opts.waitingPageHtml ?? DEFAULT_WAITING_HTML,
      masterPassthroughHost: opts.masterPassthroughHost ?? '127.0.0.1',
      masterPassthroughPort: opts.masterPassthroughPort ?? 9900,
      identityPanelPort: opts.identityPanelPort,
      unknownHostFallbackHost: opts.unknownHostFallbackHost,
      unknownHostFallbackPort: opts.unknownHostFallbackPort,
      logger: opts.logger,
      httpLogStore: opts.httpLogStore ?? null,
      replicaHealth: opts.replicaHealth ?? null,
    };
    this.agent = opts.agent ?? new http.Agent({ keepAlive: true, maxSockets: 256 });
  }

  /** HTTP 请求处理(SSE/长连接走同一路径,不缓冲) */
  async handle(
    req: IncomingMessage,
    res: ServerResponse,
    route: RouteRecord | null,
  ): Promise<void> {
    if (refusePublicApiDocs(req.url, res)) return;
    if (servePreviewWidgetAsset(req, res)) return;
    if (servePageSpeed(req, res, raw => { if (route?.branchId) this.opts.httpLogStore?.speed?.page(route.branchId, raw); })) return;
    const t0 = Date.now();
    const host = (req.headers.host ?? '').split(':')[0];
    const requestId = String(req.headers['x-cds-request-id'] || '').trim() || createRequestId();
    req.headers['x-cds-request-id'] = requestId;
    res.setHeader('X-CDS-Request-Id', requestId);
    const suppressPreviewBody = isHostedSitePreviewRequest(req.url || '/');
    const safeLogPath = redactHostedSitePreviewLog(req.url || '/');
    const requestCapture = createBodyCapture(suppressPreviewBody ? 0 : undefined, req.headers['content-type']);
    req.on('data', (chunk: Buffer | string) => requestCapture.onChunk(chunk));
    // 原始 URL 留给日志用(/_cds/api/branches → /_cds/api/branches),
    // 不污染 req 共享对象。Cursor Bugbot Low:之前 mutate req.url 让 forward 日志
    // 显示 strip 后的 path,debug 时无法关联客户端原请求。
    const originalUrl = req.url ?? '/';
    const sourceBranchId = route?.branchId;
    let outgoingPath = originalUrl;
    let extraHeaders: Record<string, string> | null = null;
    let publicPanel = false;

    // /_cds/waiting-status — 预览等待页的轮询端点,由 master worker proxy 的
    // serveWaitingStatus 按 Host 解析分支后返回 JSON。**绝不能**走下面的 /_cds/
    // 通用 passthrough:那条路会 strip 前缀后把 /waiting-status 打到 master REST
    // 端口(9900),Express 没有该路由 → SPA 兜底返回 200 的 React HTML → 等待页
    // res.json() 抛错被 .catch 静默吞掉 → 进度条永远停在首屏值(热重启即 35%)、
    // 分支就绪后也永不 reload(2026-07-22 用户第三次反馈「热重启卡 35% 不动、
    // 不跳转」的真因;此前两轮修复都在 master 侧,生产数据面 forwarder 根本没把
    // 轮询送到会回答的人手里)。转给 unknown-host fallback 同款目标(master worker
    // proxy,默认 5500),preserveHost 让 serveWaitingStatus 能按预览 Host 解析分支。
    if (
      originalUrl.startsWith('/_cds/waiting-status')
      && this.opts.unknownHostFallbackHost
      && this.opts.unknownHostFallbackPort
    ) {
      route = {
        _id: 'master-waiting-status',
        host: 'master', // 占位,不参与任何 vhost 比对
        upstreamHost: this.opts.unknownHostFallbackHost,
        upstreamPort: this.opts.unknownHostFallbackPort,
        weight: 100,
        preserveHost: true, // serveWaitingStatus 靠原 Host 解析分支
        // 不设 branchId/branchName → 不注入 widget(JSON 响应无需注入)
      };
      // outgoingPath 保持 /_cds/waiting-status 原样 —— worker proxy 原生处理该路径
    }
    // /_cds/api/* passthrough(对齐 master proxy.ts:360-373)
    // widget script 通过这个前缀回调 master REST API 获取 branch / bridge / build
    // 数据。**必须**转给 master 端口(默认 9900)而不是分支容器,否则:
    //   widget fetch /_cds/api/branches/stream → forwarder 转给分支容器 → 404
    // 这是 2026-05-08 用户反馈"widget badge 回来了但请求 404"的真因。
    else if (originalUrl.startsWith('/_cds/')) {
      const sourceRoute = route;
      outgoingPath = originalUrl.slice(5); // strip "/_cds" → /api/branches/stream
      publicPanel = !!this.opts.identityPanelPort && req.method === 'GET'
        && /^\/api\/hosted-sso\/panel\/(?:status|start)(?:\?|$)/.test(outgoingPath);
      const proof = sourceBranchId && req.method === 'GET' && sourceRoute?.weight && sourceRoute.host === host
        ? widgetProof(host, sourceBranchId, outgoingPath) : undefined;
      extraHeaders = {
        'x-cds-internal': '1',
        'x-cds-source-host': host,
        ...(proof ? { [widgetProofHeader]: proof } : {}),
        ...(sourceRoute?.branchId ? { 'x-cds-source-branch-id': sourceRoute.branchId } : {}),
      }; // 让 master 跳过外部 auth,同时保留预览来源上下文(本地变量,不 mutate req)
      const masterRoute: RouteRecord = {
        _id: 'master-passthrough',
        host: 'master', // 占位,不参与任何 vhost 比对
        upstreamHost: publicPanel ? '127.0.0.1' : this.opts.masterPassthroughHost,
        upstreamPort: publicPanel ? this.opts.identityPanelPort! : this.opts.masterPassthroughPort,
        weight: 100,
        // 故意不设 branchId / branchName → widget injection 自动跳过(master REST 不该被注入)
      };
      route = masterRoute;
    }

    this.previewActivity.record(route?.branchId, req.headers);
    // 服务没在跑（building / starting / error）时不把请求打到死端口（plan.cds.service-relations 第二批）：
    // 转给 master 让它按分支与服务状态出等待页 / 错误页。此前默认站重建期间用户看到的是上游错误，
    // 或被发布器塞给碰巧在跑的另一个服务。healthState 缺省（老路由表 / 测试桩）按 running 对待。
    if (route && route.healthState && route.healthState !== 'running'
      && this.opts.unknownHostFallbackHost && this.opts.unknownHostFallbackPort) {
      this.opts.logger?.info?.(
        `[forward] ${req.method ?? 'GET'} ${req.url ?? '/'} → route ${route._id} 上游 ${route.healthState}，转 master 等待页`,
      );
      route = {
        _id: 'master-service-waiting',
        host: 'master',
        upstreamHost: this.opts.unknownHostFallbackHost,
        upstreamPort: this.opts.unknownHostFallbackPort,
        weight: 100,
        preserveHost: true,
        profileId: route.profileId,
      };
    }

    if (!route) {
      // Unknown host fallback:转给 master worker proxy(5500),保留原 Host
      // 让 master.ProxyService.handleRequest 自己 detectBranch + serveStartingPageV2
      // 等候/错误页(2026-05-08 用户反馈:刚 deploy 失败的分支看到 plain 503 没意义,
      // master 那边能识别 status=error 给丰富错误页 + 重新部署链接)。
      if (this.opts.unknownHostFallbackHost && this.opts.unknownHostFallbackPort) {
        this.opts.logger?.info?.(
          `[forward] ${req.method ?? 'GET'} ${safeLogPath} → no route for host=${host},fallback to master ${this.opts.unknownHostFallbackHost}:${this.opts.unknownHostFallbackPort}(preserve Host)`,
        );
        route = {
          _id: 'master-unknown-host-fallback',
          host: 'master',
          upstreamHost: this.opts.unknownHostFallbackHost,
          upstreamPort: this.opts.unknownHostFallbackPort,
          weight: 100,
          preserveHost: true, // 关键:master detectBranch 需要看到原 Host header
          // 故意不设 branchId/branchName → forwarder 不注入 widget(master 自己注入)
        };
      } else {
        this.opts.httpLogStore?.record({
          layer: 'forwarder',
          requestKind: classifyHttpRequestKind({
            layer: 'forwarder',
            method: req.method || 'GET',
            path: safeLogPath,
            headers: req.headers,
          }),
          requestId,
          method: req.method || 'GET',
          protocol: String(req.headers['x-forwarded-proto'] || 'http').split(',')[0],
          host,
          path: safeLogPath,
          status: 503,
          durationMs: Date.now() - t0,
          outcome: 'server-error',
          remoteAddr: (req.headers['cf-connecting-ip'] as string)
            || (req.headers['x-forwarded-for'] as string)?.split(',')[0]?.trim()
            || req.socket?.remoteAddress,
          request: {
            headers: redactHeaders(req.headers),
            ...requestCapture.snapshot(req.headers['content-type']),
          },
          response: {
            headers: redactHeaders(res.getHeaders() as Record<string, unknown>),
          },
          error: { code: 'NO_ROUTE', message: `no route for host=${host}` },
        });
        this.respondWaiting(res, 503);
        this.stats.record(host, 503, Date.now() - t0);
        this.opts.logger?.warn?.(
          `[forward] ${req.method ?? 'GET'} ${safeLogPath} → no route for host=${host} (503,无 fallback 配置)`,
        );
        return;
      }
    }
    const upstreamHost = route.upstreamHost ?? '127.0.0.1';
    const upstreamPort = route.upstreamPort;
    this.previewActivity.record(route.branchId, req.headers);
    const requestKind = classifyHttpRequestKind({
      layer: 'forwarder',
      method: req.method || 'GET',
      path: safeLogPath,
      headers: req.headers,
    });
    const activeRequestId = this.opts.httpLogStore?.beginActive?.({
      layer: 'forwarder',
      requestKind,
      requestId,
      method: req.method || 'GET',
      protocol: String(req.headers['x-forwarded-proto'] || 'http').split(',')[0],
      host,
      path: safeLogPath,
      remoteAddr: (req.headers['cf-connecting-ip'] as string)
        || (req.headers['x-forwarded-for'] as string)?.split(',')[0]?.trim()
        || req.socket?.remoteAddress,
      branchId: route.branchId ?? null,
      upstream: `${upstreamHost}:${upstreamPort}`,
      request: {
        headers: redactHeaders(req.headers),
      },
    });
    let activeCompleted = false;
    let activeCleanupTimer: ReturnType<typeof setTimeout> | null = null;
    const completeActiveRequest = () => {
      if (activeCompleted || !activeRequestId) return;
      activeCompleted = true;
      if (activeCleanupTimer) {
        clearTimeout(activeCleanupTimer);
        activeCleanupTimer = null;
      }
      this.opts.httpLogStore?.completeActive?.(activeRequestId);
    };
    const scheduleActiveCleanup = () => {
      if (activeCompleted || !activeRequestId || activeCleanupTimer) return;
      activeCleanupTimer = setTimeout(completeActiveRequest, 60_000);
      activeCleanupTimer.unref?.();
    };
    res.once('close', scheduleActiveCleanup);
    const logHttp = (
      status: number,
      response: { bodyPreview?: string; bodyBytes?: number } = {},
      outcome?: 'ok' | 'client-error' | 'server-error' | 'upstream-error' | 'timeout',
      error?: { code?: string; message?: string },
      complete = true,
    ) => {
      if (complete) completeActiveRequest();
      this.opts.httpLogStore?.record({
        layer: 'forwarder',
        requestKind,
        requestId,
        method: req.method || 'GET',
        protocol: String(req.headers['x-forwarded-proto'] || 'http').split(',')[0],
        host,
        path: safeLogPath,
        status,
        durationMs: Date.now() - t0,
        outcome: outcome || (status >= 500 ? 'server-error' : status >= 400 ? 'client-error' : 'ok'),
        remoteAddr: (req.headers['cf-connecting-ip'] as string)
          || (req.headers['x-forwarded-for'] as string)?.split(',')[0]?.trim()
          || req.socket?.remoteAddress,
        branchId: route.branchId ?? null,
        upstream: `${upstreamHost}:${upstreamPort}${outgoingPath !== originalUrl ? redactHostedSitePreviewLog(outgoingPath) : ''}`,
        request: {
          headers: redactHeaders(req.headers),
          ...requestCapture.snapshot(req.headers['content-type']),
        },
        response: {
          headers: redactHeaders(res.getHeaders() as Record<string, unknown>),
          ...omitHostedSitePreviewBody(response, suppressPreviewBody),
        },
        error: error ? { ...error, message: error.message ? (suppressPreviewBody ? '[preview upstream error omitted]' : redactHostedSitePreviewLog(error.message)) : undefined } : undefined,
      });
    };
    if (process.env.CDS_FORWARDER_ACCESS_LOG === '1') {
      this.opts.logger?.info?.(
        `[forward] ${req.method ?? 'GET'} ${safeLogPath} → ${upstreamHost}:${upstreamPort}${outgoingPath !== originalUrl ? ` (rewrite path → ${redactHostedSitePreviewLog(outgoingPath)})` : ''} (host=${host}, branch=${route.branchId ?? 'unknown'})`,
      );
    }

    // 透传 headers + X-Forwarded-* 累积。先复制 req.headers 不 mutate,
    // 再合并 passthrough 注入的 extraHeaders(如 x-cds-internal)。
    const fwdHeaders: Record<string, string | string[]> = {};
    for (const [k, v] of Object.entries(req.headers)) {
      if (v == null) continue;
      fwdHeaders[k] = v as string | string[];
    }
    // 存活监控的探测令牌只给 CDS 自己看，不能带进分支容器（容器里的代码拿到它
    // 就能回放到 master 代理上豁免 LRU）。master 的 ProxyService 会抹，这条数据面
    // 直连容器的路也必须抹（Codex PR #1514 第三轮 P2）。
    delete fwdHeaders[PROBE_MARKER_HEADER];
    // Hop-by-hop headers belong to the client↔forwarder connection and must
    // not be replayed upstream, otherwise a browser/client `Connection: close`
    // disables the forwarder's keepalive agent and defeats socket reuse.
    for (const key of ['connection', 'proxy-connection', 'keep-alive', 'te', 'trailer', 'upgrade']) {
      delete fwdHeaders[key];
    }
    delete fwdHeaders[widgetProofHeader];
    delete fwdHeaders['x-cds-version-dispatch'];
    if (extraHeaders) {
      delete fwdHeaders['x-cds-source-project-id'];
      delete fwdHeaders['x-cds-source-branch-id'];
      if (publicPanel || extraHeaders[widgetProofHeader]) {
        for (const name of ['authorization', 'cookie', 'x-ai-access-key', 'ai-access-key', 'x-cds-ai-token', 'x-cds-token']) delete fwdHeaders[name];
      }
      for (const [k, v] of Object.entries(extraHeaders)) fwdHeaders[k] = v;
    }
    fwdHeaders['x-cds-request-id'] = requestId;
    // X-Forwarded-For:append client IP
    const clientIp = (req.socket?.remoteAddress ?? '').replace(/^::ffff:/, '');
    const existingXff = req.headers['x-forwarded-for'];
    fwdHeaders['x-forwarded-for'] = existingXff
      ? `${Array.isArray(existingXff) ? existingXff.join(', ') : existingXff}, ${clientIp}`
      : clientIp;
    // X-Forwarded-Proto:用上游传入的(nginx 已设),没有就 http
    if (!fwdHeaders['x-forwarded-proto']) {
      fwdHeaders['x-forwarded-proto'] = 'http';
    }
    // X-Forwarded-Host:原始外部域名(应用如果要做绝对 URL 拼接可消费)
    const originalHost = (req.headers.host ?? route.host) as string;
    if (!fwdHeaders['x-forwarded-host']) {
      fwdHeaders['x-forwarded-host'] = originalHost;
    }
    setCdsForwardedHost(fwdHeaders, route.branchId ? req.headers.host : undefined);
    // Host 字段改写为 upstream 的 hostname:port —— 容器内应用通常以 vhost
    // 路由(nginx server_name / .NET Host filtering / Vite host check),
    // 看不到 127.0.0.1:port 这类内部 host 就返回 404 / "Invalid Host header"。
    // 改写让上游以为是 localhost 直连,与 master ProxyService.proxyRequest 行为对齐
    // (cds/src/services/proxy.ts:912)。原始域名通过 X-Forwarded-Host 暴露给应用。
    //
    // 例外:route.preserveHost=true(unknown host fallback to master)。master 需要原
    // Host 做 detectBranch,看到 127.0.0.1:port 会找不到分支。
    if (!route.preserveHost) {
      fwdHeaders['host'] = `${upstreamHost}:${upstreamPort}`;
    }

    // 仅已解析到分支的两条挂件只读流；未知来源、普通 API 和业务流沿用原契约。
    const widgetFeed = req.method === 'GET' && String(req.headers.accept || '').includes('text/event-stream')
      && /^\/_cds\/api\/(?:branches\/stream|activity-stream)(?:\?|$)/.test(originalUrl);
    if (sourceBranchId && widgetFeed) {
      let failed = false;
      return this.widgetStreams.serve(req, res, {
        host: upstreamHost, port: upstreamPort, path: outgoingPath,
        headers: () => {
          // First-frame recovery can consume the entire proof lifetime.
          if (extraHeaders?.[widgetProofHeader]) {
            fwdHeaders[widgetProofHeader] = widgetProof(host, sourceBranchId, outgoingPath) ?? '';
          }
          return { ...fwdHeaders, 'accept-encoding': 'identity' };
        }, agent: this.agent,
        unavailable: code => {
          failed = true;
          this.stats.record(host, 503, Date.now() - t0);
          this.opts.logger?.warn?.(`[forward] widget stream upstream unavailable: ${code}`);
          // 传输层恢复不抹去真实上游失败；持久日志供常设自检消费。
          logHttp(503, {}, 'upstream-error', { code, message: 'widget control plane stream unavailable' }, false);
        },
        completed: status => {
          completeActiveRequest();
          if (!failed) { logHttp(status); this.stats.record(host, status, Date.now() - t0); }
        },
      });
    }

    return new Promise<void>((resolve) => {
      let resolved = false;
      let liveFeed: IncomingMessage | undefined;
      let clientCancelledFeed = false;
      const finish = (status: number) => {
        if (resolved) return;
        resolved = true;
        this.stats.record(host, status, Date.now() - t0);
        resolve();
      };

      // 2026-05-28: SSE / EventSource 长连接不能用普通 upstreamTimeoutMs(5s)。
      // SSE 响应只有 headers 后阶段性写 event,任意一段空闲 > 5s 都会被 socket
      // idle timeout 杀掉。判断方法:Accept: text/event-stream(SSE 客户端契约),
      // 或 path 含 stream/events 等关键字。命中就把 timeout 关掉(0),让连接活到
      // 客户端主动关或上游主动关。
      const acceptHdr = String(req.headers['accept'] || '').toLowerCase();
      const isLikelySSE = acceptHdr.includes('text/event-stream') ||
        /\/(stream|events|sse)(\?|$|\/)/i.test(outgoingPath);
      // 非流式模型可能在完整推理结束前一直没有响应字节；标准生成端点
      // 使用独立的有界窗口，避免被普通 API 的 30 秒空闲超时提前终止。
      const requestTimeoutMs = isLikelySSE
        ? 0
        : isLongRunningImageRequest(outgoingPath)
          ? Math.max(this.opts.upstreamTimeoutMs, LONG_RUNNING_IMAGE_TIMEOUT_MS)
          : isLlmGenerationRequest(req.method, outgoingPath)
            ? Math.max(this.opts.upstreamTimeoutMs, this.opts.llmUpstreamTimeoutMs)
            : this.opts.upstreamTimeoutMs;

      const upstream = http.request(
        {
          host: upstreamHost,
          port: upstreamPort,
          method: req.method,
          path: outgoingPath, // /_cds passthrough 时是 strip 后路径,否则等于 req.url
          headers: fwdHeaders,
          agent: this.agent,
          timeout: requestTimeoutMs,
        },
        (upstreamRes) => {
          const status = upstreamRes.statusCode ?? 502;
          // 被动健康：上游给出任何响应（含 4xx/5xx 业务错误）= 端口活着 → 回池
          if (route.replicaGroup) this.opts.replicaHealth?.noteSuccess(route);
          const contentType = String(upstreamRes.headers['content-type'] || '');
          if (widgetFeed && status === 200 && /^text\/event-stream(?:;|$)/i.test(contentType)) liveFeed = upstreamRes;
          // 改写后续要透传给客户端的 headers
          const respHeaders: Record<string, string | string[] | undefined> = { ...upstreamRes.headers };
          // 剥掉 hop-by-hop 响应头(RFC 7230 §6.1 / RFC 7540 §8.1.2.2):这些头只对
          // 「上游 → forwarder」这一跳有意义,不许透传给客户端连接。尤其 Connection
          // 在 HTTP/2 里是非法头——master SSE 曾带 Connection: close,经此处透传到
          // HTTP/2 终结层后浏览器直接 ERR_HTTP2_PROTOCOL_ERROR 断流(2026-07-21)。
          // 客户端侧的连接管理(keep-alive/分块编码)由本进程的 res 自己决定。
          for (const h of ['connection', 'keep-alive', 'transfer-encoding', 'upgrade', 'proxy-connection', 'te', 'trailer']) {
            delete respHeaders[h];
          }
          // Upstream 4xx/5xx may not carry the forwarder request id. Keep the
          // edge-visible trace id stable so an empty/short error response is
          // still attributable to the forwarder request path.
          respHeaders['x-cds-request-id'] = String(upstreamRes.headers['x-cds-request-id'] || requestId);
          respHeaders['x-cds-upstream'] = `${upstreamHost}:${upstreamPort}`;
          if (route.branchId) respHeaders['x-cds-branch'] = route.branchId;
          if (route._id) respHeaders['x-cds-route-id'] = route._id;
          // 判定来源与落点服务（plan.cds.service-relations 第二批）：下次再出现「A 入口进 B 端口」，
          // 一眼分清是转发器路由表选的，还是回落 master 兜底选的，落到了哪个服务。
          // master 兜底路由的 host 占位都是 'master'（unknown-host / service-waiting / passthrough）
          respHeaders['x-cds-resolver'] = route.host === 'master' ? 'master-fallback' : 'forwarder';
          if (route.profileId) respHeaders['x-cds-profile'] = route.profileId;
          else delete respHeaders['x-cds-profile'];
          // 副本身份头以**路由**为唯一权威（Codex 第二十四轮 P2）：respHeaders 从
          // 上游响应展开，应用/历史版本若自己发 X-CDS-Replica* 会盖掉 forwarder-main
          // 在代理前 setHeader 的可信值——分流探测统计的就成了应用伪造的落点。
          // 复制集路由强制覆写为选中成员；非复制集路由删净，untagged 才是诚实信号。
          if (route.replicaGroup && route.replicaMemberId) {
            respHeaders['x-cds-replica'] = route.replicaMemberId;
            respHeaders['x-cds-replica-group'] = route.replicaGroup;
          } else {
            delete respHeaders['x-cds-replica'];
            delete respHeaders['x-cds-replica-group'];
          }
          applyPreviewCachePolicy(req, respHeaders, !!route.branchId && this.isStaticAssetRequest(originalUrl));
          // 复制集粘性 cookie 合并（Codex P1，2026-07-26）：forwarder-main 在代理前用
          // res.setHeader 种 cds_rs，但 writeHead 的同名头会覆盖 setHeader——上游响应
          // 自己也带 Set-Cookie（登录/会话端点必带）时，浏览器只收到应用 cookie、
          // 丢了 cds_rs，登录后的下一个请求立刻被加权路由横跳到另一个版本。
          // 这里把 res 上已种的 Set-Cookie 并进上游数组一起下发。
          {
            const ownSetCookie = res.getHeader('set-cookie');
            if (ownSetCookie) {
              const upstream = respHeaders['set-cookie'];
              const upstreamArr = Array.isArray(upstream) ? upstream : (upstream ? [String(upstream)] : []);
              const ownArr = Array.isArray(ownSetCookie) ? ownSetCookie.map(String) : [String(ownSetCookie)];
              respHeaders['set-cookie'] = [...upstreamArr, ...ownArr];
            }
          }

          // Widget injection 条件:HTML 200 + route 带 branchId+branchName(对齐
          // master ProxyService.proxyRequest 行为,2026-05-08 用户反馈预览左下角
          // badge 消失时定位到此处缺失)。
          const shouldInjectWidget =
            !!route.branchId &&
            !!route.branchName &&
            isPreviewWidgetNavigation(req) &&
            contentType.includes('text/html') &&
            status >= 200 && status < 300;

          if (shouldInjectWidget) {
            this.injectWidgetAndSend(upstreamRes, res, route, finish, logHttp, respHeaders, suppressPreviewBody);
          } else {
            // 非 HTML 或非 2xx:原样透传(保留压缩 / chunked / SSE 等)
            if (!res.headersSent) {
              res.writeHead(status, respHeaders as http.OutgoingHttpHeaders);
            }
            let bodyBytes = 0;
            const previewChunks: Buffer[] = [];
            const shouldLogApiFailure =
              status >= 400 && (originalUrl.startsWith('/api/') || originalUrl.startsWith('/_cds/api/'));
            upstreamRes.on('data', (chunk: Buffer | string) => {
              const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk));
              bodyBytes += buf.length;
              const captured = previewChunks.reduce((n, part) => n + part.length, 0);
              if (!suppressPreviewBody && captured < 8 * 1024) previewChunks.push(buf.subarray(0, 8 * 1024 - captured));
            });
            upstreamRes.on('end', () => {
              if (clientCancelledFeed) return;
              const bodyPreview = isBinaryContentType(contentType)
                ? ''
                : Buffer.concat(previewChunks).toString('utf8').replace(/\0/g, '').trim();
              if (shouldLogApiFailure) {
                this.opts.logger?.warn?.(
                  `[forward] api upstream ${status}: ${req.method ?? 'GET'} ${safeLogPath} → ${upstreamHost}:${upstreamPort}${outgoingPath !== originalUrl ? ` path=${redactHostedSitePreviewLog(outgoingPath)}` : ''} (host=${host}, branch=${route.branchId ?? 'unknown'}, requestId=${String(upstreamRes.headers['x-cds-request-id'] || req.headers['x-cds-request-id'] || '-')}, bytes=${bodyBytes}, contentType=${contentType || '-'})${bodyPreview ? ` body="${redactHostedSitePreviewLog(bodyPreview).slice(0, 240)}"` : ' emptyBody=true'}`,
                );
              }
              logHttp(status, { bodyPreview: bodyPreview || undefined, bodyBytes });
              finish(status);
            });
            upstreamRes.on('error', (err) => {
              if (clientCancelledFeed) return;
              logHttp(502, {}, 'upstream-error', { message: err.message });
              try {
                if (!res.headersSent) this.respondWaiting(res, 502);
                else res.end();
              } catch {
                // noop
              }
              finish(502);
            });
            upstreamRes.pipe(res);
          }
        },
      );

      upstream.on('timeout', () => {
        try {
          upstream.destroy(new Error('upstream timeout'));
        } catch {
          // noop
        }
        logHttp(504, {}, 'timeout', { code: 'ETIMEDOUT', message: 'upstream timeout' });
        if (!res.headersSent) this.respondWaiting(res, 504);
        else {
          try {
            res.end();
          } catch {
            // noop
          }
        }
        finish(504);
      });

      upstream.on('error', (err) => {
        // ECONNREFUSED 等,503;timeout 已在上面 finish
        if (resolved) return;
        const code = (err as NodeJS.ErrnoException).code;
        // 错误码 hint — **必须与 cds/src/services/proxy.ts:1033-1039 同步**
        // (/human-verify finding #3)。master 改 hint 时这里也要同步,
        // 否则 forwarder 与 master 的 debug 文案不一致。
        const ERR_HINTS: Record<string, string> = {
          ECONNREFUSED: '上游端口未监听 — 容器可能没启动完或服务崩了',
          ECONNRESET: '上游主动断开 — 服务启动到一半挂了或进程 OOM',
          ETIMEDOUT: '上游不响应 — 卡在启动或 hang 住',
          EHOSTUNREACH: 'docker 网络不通 — 容器 IP 失效',
          ENOTFOUND: 'DNS 无法解析 upstream host',
        };
        const hint = ERR_HINTS[code ?? ''] ?? '上游异常';
        // 被动健康：连接级死亡信号计入摘除判定（注册表只认 ECONNREFUSED 家族）
        if (route.replicaGroup) this.opts.replicaHealth?.noteFailure(route, code);
        const acceptsHtml = this.isHtmlNavigationRequest(req);
        this.opts.logger?.warn?.(
          `[forward] upstream error: code=${code ?? 'UNKNOWN'} ${hint} → ${upstreamHost}:${upstreamPort} (host=${host})`,
        );
        const wantStatus =
          code === 'ECONNREFUSED' || code === 'EHOSTUNREACH' || code === 'ENOTFOUND' ? 503 : 502;
        logHttp(wantStatus, {}, code === 'ETIMEDOUT' ? 'timeout' : 'upstream-error', {
          code,
          message: err.message,
        });
        // 已发响应头 → 不能再 writeHead,直接 end
        if (res.headersSent) {
          try {
            res.end();
          } catch {
            // noop
          }
          finish(502);
          return;
        }
        // 浏览器请求(accept: text/html) → 友好 HTML 自动刷新页(对齐 master proxy.ts:1074-1092)
        if (acceptsHtml) {
          this.respondHtmlError(res, wantStatus, hint, code ?? 'UNKNOWN');
        } else {
          // API / 非浏览器请求 → JSON
          this.respondJsonError(res, wantStatus, hint, code ?? 'UNKNOWN');
        }
        finish(wantStatus);
      });

      // 客户端断开 → 释放 upstream
      // 注意:只在 res 还在写入(未 end)时,res.close 才表示客户端真断开;
      // 已经 end 的 close 不应触发 upstream destroy。req 的 close 事件
      // 在 Node 20+ 会在 message 结束后触发(即使连接还活着),所以不监听它。
      const onResClose = () => {
        if (res.writableEnded) return;
        // A browser closing an open status feed makes our own destroy() emit "aborted".
        // Attribute only cancellations we initiated while the upstream feed was still live.
        if (!resolved && !upstream.destroyed && liveFeed && !liveFeed.destroyed && !liveFeed.aborted && !liveFeed.complete) {
          clientCancelledFeed = true;
          logHttp(499, {}, 'client-error', { code: 'CLIENT_CLOSED_REQUEST', message: 'client closed status feed' });
          finish(499);
        }
        if (!upstream.destroyed) upstream.destroy();
      };
      res.on('close', onResClose);

      // 把客户端 body 流式 pipe 到 upstream(支持大 body / SSE / chunked)
      req.pipe(upstream);
    });
  }

  private isHtmlNavigationRequest(req: IncomingMessage): boolean {
    const method = (req.method || 'GET').toUpperCase();
    if (method !== 'GET' && method !== 'HEAD') return false;

    const url = req.url || '/';
    if (this.isStaticAssetRequest(url)) return false;

    const dest = String(req.headers['sec-fetch-dest'] || '').toLowerCase();
    if (dest && dest !== 'document' && dest !== 'iframe' && dest !== 'empty') return false;

    const acceptHeader = req.headers.accept;
    if (!acceptHeader) return false;
    return String(acceptHeader).toLowerCase().includes('text/html');
  }

  private isStaticAssetRequest(url: string): boolean {
    let pathname = url;
    try {
      pathname = new URL(url, 'http://cds.local').pathname;
    } catch {
      pathname = url.split('?')[0] || '/';
    }
    const lower = pathname.toLowerCase();
    if (
      lower.startsWith('/@vite/')
      || lower === '/@vite/client'
      || lower.startsWith('/node_modules/')
      || lower.startsWith('/__vite')
    ) {
      return true;
    }
    return /\.(?:js|mjs|cjs|jsx|ts|tsx|css|map|json|wasm|png|jpe?g|gif|webp|svg|ico|avif|woff2?|ttf|otf|eot|mp4|webm|mp3|wav)$/i.test(lower);
  }

  /** WebSocket Upgrade 处理 */
  async handleUpgrade(
    req: IncomingMessage,
    socket: Socket,
    head: Buffer,
    route: RouteRecord | null,
    /** 复制集亲和 cookie（Codex 第二十一轮 P2）：追加进 101 握手响应，WS-first 客户端也能建立粘性 */
    extraSetCookies?: string[],
  ): Promise<void> {
    if (refusePublicApiDocs(req.url, socket)) return;
    // /_cds/* passthrough 同样适用于 WebSocket Upgrade(/_cds/api/*/stream 等)
    // 同 handle():用本地变量,不 mutate req(Cursor Bugbot Low)。
    const originalUrlUp = req.url ?? '/';
    let outgoingPathUp = originalUrlUp;
    let extraHeadersUp: Record<string, string> | null = null;
    if (originalUrlUp.startsWith('/_cds/')) {
      outgoingPathUp = originalUrlUp.slice(5);
      extraHeadersUp = { 'x-cds-internal': '1' };
      route = {
        _id: 'master-passthrough',
        host: 'master',
        upstreamHost: this.opts.masterPassthroughHost,
        upstreamPort: this.opts.masterPassthroughPort,
        weight: 100,
      };
    }
    if (!route) {
      socket.write('HTTP/1.1 503 Service Unavailable\r\n\r\n');
      socket.destroy();
      return;
    }
    const upstreamHost = route.upstreamHost ?? '127.0.0.1';
    const upstreamPort = route.upstreamPort;
    this.previewActivity.record(route.branchId, req.headers);

    // 透传 headers + 合并 passthrough 注入(本地变量,不 mutate req)
    const fwdHeaders: Record<string, string | string[]> = {};
    for (const [k, v] of Object.entries(req.headers)) {
      if (v != null) fwdHeaders[k] = v as string | string[];
    }
    delete fwdHeaders[PROBE_MARKER_HEADER]; // 同 handle()：探测令牌不进容器
    if (extraHeadersUp) {
      for (const [k, v] of Object.entries(extraHeadersUp)) fwdHeaders[k] = v;
    }
    const clientIp = (req.socket?.remoteAddress ?? '').replace(/^::ffff:/, '');
    const existingXff = req.headers['x-forwarded-for'];
    fwdHeaders['x-forwarded-for'] = existingXff
      ? `${Array.isArray(existingXff) ? existingXff.join(', ') : existingXff}, ${clientIp}`
      : clientIp;
    // 同 handle():改写 Host 为 upstream 内部 hostname:port,X-Forwarded-{Proto,Host}
    // 与 HTTP 路径对齐(/human-verify finding #2)。
    if (!fwdHeaders['x-forwarded-proto']) {
      fwdHeaders['x-forwarded-proto'] = 'http';
    }
    const originalHostUp = (req.headers.host ?? route.host) as string;
    if (!fwdHeaders['x-forwarded-host']) {
      fwdHeaders['x-forwarded-host'] = originalHostUp;
    }
    setCdsForwardedHost(fwdHeaders, route.branchId ? req.headers.host : undefined);
    if (!route.preserveHost) {
      fwdHeaders['host'] = `${upstreamHost}:${upstreamPort}`;
    }

    const upstreamReq = http.request({
      host: upstreamHost,
      port: upstreamPort,
      method: req.method ?? 'GET',
      path: outgoingPathUp,
      headers: fwdHeaders,
    });

    return new Promise<void>((resolve) => {
      upstreamReq.on('upgrade', (upstreamRes, upstreamSocket, upstreamHead) => {
        // 被动健康（Codex P2）：升级握手成功 = 端口活着，与 HTTP 路径同款回池——
        // 否则被摘成员的半开探针走 WebSocket 成功后永远回不了池
        if (route.replicaGroup) this.opts.replicaHealth?.noteSuccess(route);
        // 把 upstream 的 101 + headers 写回客户端
        const headers = ['HTTP/1.1 101 Switching Protocols'];
        for (const [k, v] of Object.entries(upstreamRes.headers)) {
          if (Array.isArray(v)) {
            for (const vv of v) headers.push(`${k}: ${vv}`);
          } else if (v != null) {
            headers.push(`${k}: ${v}`);
          }
        }
        // 复制集亲和 cookie（Codex 第二十一轮 P2）：与 HTTP 路径同款的组作用域
        // cookie 写进握手响应——WS-first 客户端重连不再重新掷签横跳版本
        if (extraSetCookies) {
          for (const c of extraSetCookies) headers.push(`set-cookie: ${c}`);
        }
        socket.write(headers.join('\r\n') + '\r\n\r\n');
        if (upstreamHead && upstreamHead.length > 0) socket.write(upstreamHead);
        // 双向 pipe
        upstreamSocket.pipe(socket);
        socket.pipe(upstreamSocket);
        const cleanup = () => {
          try {
            upstreamSocket.destroy();
          } catch {
            // noop
          }
          try {
            socket.destroy();
          } catch {
            // noop
          }
          resolve();
        };
        upstreamSocket.on('close', cleanup);
        socket.on('close', cleanup);
        upstreamSocket.on('error', cleanup);
        socket.on('error', cleanup);
      });

      upstreamReq.on('error', (err) => {
        // 被动健康（Codex P2）：WebSocket-only 服务的端口死亡此前从不计入摘除——
        // 连接级死亡信号与 HTTP 路径同口径上报（非致命错误码由 registry 自行过滤）
        if (route.replicaGroup) {
          this.opts.replicaHealth?.noteFailure(route, (err as NodeJS.ErrnoException).code);
        }
        try {
          socket.write('HTTP/1.1 502 Bad Gateway\r\n\r\n');
          socket.destroy();
        } catch {
          // noop
        }
        resolve();
      });

      // 把客户端的 head 数据写到 upstreamReq
      if (head && head.length > 0) {
        upstreamReq.write(head);
      }
      upstreamReq.end();
    });
  }

  /** 调度只读有限收据，不构造随公网 Host 基数增长的完整统计。 */
  getPreviewActivity(): PreviewActivitySnapshot {
    return this.previewActivity.snapshot();
  }

  getStats(): ProxyStats & { previewActivity: PreviewActivitySnapshot } {
    return { ...this.stats.snapshot(), previewActivity: this.previewActivity.snapshot(), widgetStreams: this.widgetStreams.snapshot() };
  }

  reconcilePreviewActivityRoutes(routes: readonly RouteRecord[]): void {
    this.previewActivity.retainBranches(new Set(routes.map(route => route.branchId).filter((id): id is string => typeof id === 'string')));
  }

  getActiveRequests(filter: HttpActiveRequestFilter = {}): ActiveHttpRequestRecord[] {
    const active = this.opts.httpLogStore?.findActive?.({ limit: 5000, sort: 'age' }) || [];
    return filterActiveHttpRequests(active, filter);
  }

  /**
   * HTML 200 响应注入 CDS widget(左下角分支 badge + bridge 通信脚本)。
   * 行为对齐 master ProxyService.proxyRequest(proxy.ts:967-1027):
   *   1. buffer 整段响应
   *   2. 按 content-encoding 解压(gzip / br / deflate)
   *   3. 在 </body> 前插入 widget;没 </body> 就尾追
   *   4. 删除 content-encoding + transfer-encoding,重算 content-length
   *   5. 一次性 writeHead + end
   * 解压失败兜底:不注入,原样透传(防止把流体响应写成乱码)。
   */
  private injectWidgetAndSend(
    upstreamRes: IncomingMessage,
    res: ServerResponse,
    route: RouteRecord,
    finish: (status: number) => void,
    logHttp: (
      status: number,
      response?: { bodyPreview?: string; bodyBytes?: number },
      outcome?: 'ok' | 'client-error' | 'server-error' | 'upstream-error' | 'timeout',
      error?: { code?: string; message?: string },
    ) => void,
    overrideHeaders?: Record<string, string | string[] | undefined>,
    suppressPreviewBody = false,
  ): void {
    const status = upstreamRes.statusCode ?? 200;
    const headers: Record<string, string | string[] | undefined> = overrideHeaders
      ? { ...overrideHeaders }
      : { ...upstreamRes.headers };
    const encoding = String(headers['content-encoding'] || '').toLowerCase();
    let stream: NodeJS.ReadableStream = upstreamRes;
    let aborted = false;
    // Cursor Bugbot Medium (PR #541):upstreamRes 自身的 'error' 事件必须挂监听,
    // 否则 ECONNRESET 等 mid-stream 错误会让 EventEmitter 抛 uncaughtException
    // 让整个 forwarder 进程崩。decompressor stream.on('error') 不覆盖 upstreamRes
    // 自己的 error(pipe 不传播 source 错误到 dest)。
    upstreamRes.on('error', (err) => {
      if (aborted) return;
      aborted = true;
      this.opts.logger?.warn?.(
        `[forward] upstreamRes mid-stream error during widget injection: ${suppressPreviewBody ? '[preview upstream error omitted]' : redactHostedSitePreviewLog(err.message)} (branch=${route.branchId ?? 'unknown'})`,
      );
      if (!res.headersSent) {
        this.respondWaiting(res, 502);
      } else if (!res.writableEnded) {
        try { res.end(); } catch { /* noop */ }
      }
      logHttp(502, {}, 'upstream-error', { message: err.message });
      finish(502);
    });
    try {
      if (encoding === 'gzip') stream = upstreamRes.pipe(zlib.createGunzip());
      else if (encoding === 'br') stream = upstreamRes.pipe(zlib.createBrotliDecompress());
      else if (encoding === 'deflate') stream = upstreamRes.pipe(zlib.createInflate());
    } catch {
      // 罕见:zlib 直接构造失败。退化到原样透传。
      if (!res.headersSent) res.writeHead(status, headers);
      upstreamRes.pipe(res);
      upstreamRes.on('end', () => {
        logHttp(status);
        finish(status);
      });
      return;
    }
    const chunks: Buffer[] = [];
    stream.on('data', (chunk: Buffer) => chunks.push(chunk));
    stream.on('end', () => {
      if (aborted) return; // upstreamRes 已 errored,不应再 inject 残缺 body
      try {
        let body = Buffer.concat(chunks).toString('utf-8');
        const responseForLog = {
          bodyPreview: suppressPreviewBody ? undefined : body.slice(0, 8 * 1024),
          bodyBytes: Buffer.byteLength(body, 'utf8'),
        };
        const issuer = route.previewLoginIssuer && previewLoginDocument(res.req)
          && res.req.headers.host?.toLowerCase() === route.host ? route.previewLoginIssuer : undefined;
        const widget = buildPreviewWidgetTag(body, headers, route.branchId ?? '', route.branchName ?? '', '', '', false, issuer);
        const idx = body.lastIndexOf('</body>');
        if (idx !== -1) {
          body = body.slice(0, idx) + widget + body.slice(idx);
        } else {
          body += widget;
        }
        delete headers['content-encoding'];
        delete headers['transfer-encoding'];
        headers['content-length'] = String(Buffer.byteLength(body, 'utf-8'));
        if (!res.headersSent) {
          res.writeHead(status, headers as http.OutgoingHttpHeaders);
        }
        res.end(body);
        logHttp(status, responseForLog);
        finish(status);
      } catch (err) {
        // 编码 / 解码异常:不再注入,直接关闭。日志真相之源(/human-verify finding #1)。
        this.opts.logger?.error?.(
          `[forward] widget injection failed: ${(err as Error).message} (branch=${route.branchId ?? 'unknown'})`,
        );
        if (!res.writableEnded) {
          try { res.end(); } catch { /* noop */ }
        }
        logHttp(status, {}, 'upstream-error', { message: (err as Error).message });
        finish(status);
      }
    });
    stream.on('error', (err) => {
      if (aborted) return; // upstreamRes 已处理过 error
      aborted = true;
      this.opts.logger?.error?.(
        `[forward] decompress stream error: ${(err as Error).message} encoding=${encoding} (branch=${route.branchId ?? 'unknown'})`,
      );
      // 解压失败:passthrough 已不可能(已经吸了部分数据),只能 503 兜底
      if (!res.headersSent) {
        this.respondWaiting(res, 502);
      } else if (!res.writableEnded) {
        try { res.end(); } catch { /* noop */ }
      }
      logHttp(502, {}, 'upstream-error', { message: (err as Error).message });
      finish(502);
    });
  }

  /** 写 502/503 友好 HTML 自动刷新页。用户只需要知道预览仍在等待，不暴露 upstream 细节。 */
  private respondHtmlError(res: ServerResponse, status: number, hint: string, code: string) {
    if (res.headersSent || res.writableEnded) return;
    try {
      res.writeHead(status, {
        'Content-Type': 'text/html; charset=utf-8',
        'Cache-Control': 'no-store, no-cache, must-revalidate',
        'Retry-After': '3',
        'X-CDS-Preview-Wait-Code': code,
        'X-CDS-Preview-Wait-Hint': encodeURIComponent(hint).slice(0, 180),
      });
      res.end(buildForwarderWaitingPageHtml());
    } catch {
      // noop
    }
  }

  /** 写 502/503 JSON(API 客户端场景) */
  private respondJsonError(res: ServerResponse, status: number, hint: string, code: string) {
    if (res.headersSent || res.writableEnded) return;
    try {
      res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({ error: 'upstream-error', code, hint, status }));
    } catch {
      // noop
    }
  }

  private escapeHtml(s: string): string {
    return String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c] ?? c);
  }

  /** 写 503 / 504 / 502 等候页(legacy,无路由时用)
   *
   * Content-Type 根据 waitingPageHtml 内容自动判断(以 `<` 开头视为 HTML):
   * forwarder-main 默认传完整 HTML 含 auto-reload script,以 text/plain 发出
   * 会让浏览器把标签当文本显示 + script 不执行(Cursor Bugbot 抓到)。
   */
  private respondWaiting(res: ServerResponse, status: number) {
    if (res.headersSent || res.writableEnded) return;
    const body = this.opts.waitingPageHtml;
    const isHtml = body.trimStart().startsWith('<');
    const contentType = isHtml ? 'text/html; charset=utf-8' : 'text/plain; charset=utf-8';
    try {
      res.writeHead(status, {
        'Content-Type': contentType,
        'Cache-Control': 'no-store, no-cache, must-revalidate',
        'Pragma': 'no-cache',
        'Expires': '0',
        'Retry-After': '2',
        'X-CDS-Preview-Wait-Code': 'ROUTE_NOT_READY',
      });
      res.end(body);
    } catch {
      // noop
    }
  }

  /** 关闭 keepalive agent(测试 / shutdown 用)。 */
  destroy(): void {
    this.widgetStreams.destroy();
    try {
      this.agent.destroy();
    } catch {
      // noop
    }
  }
}
