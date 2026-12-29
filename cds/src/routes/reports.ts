/**
 * CDS self-hosted acceptance reports (验收报告).
 *
 * Why this exists: acceptance / visual-test reports used to be archived only
 * into an external knowledge base (知识库) that needs its own permission setup.
 * Many things have no KB. Hosting reports inside CDS means the existing CDS
 * login already gates them — no separate auth wiring. Both HTML and Markdown
 * are accepted.
 *
 * Storage: report bodies (potentially large HTML) live on disk under
 * `<dataDir>/reports/<id>.<ext>` (see StateService.getReportsBase()). Only
 * lightweight metadata is kept in state.json. The store layer
 * (state.ts: createAcceptanceReport / readAcceptanceReportContent / ...) owns
 * the file <-> metadata round-trip.
 *
 * ── Security model for HTML rendering ──
 * Uploaded HTML is UNTRUSTED. The frontend renders it inside a SANDBOXED
 * iframe WITHOUT `allow-same-origin`, so the report can never read CDS
 * cookies / session / localStorage even if it runs scripts (allow-scripts is
 * tolerated only because same-origin is denied). On top of that, the
 * `/raw` endpoint here:
 *   - serves with `X-Content-Type-Options: nosniff` so the browser cannot
 *     MIME-sniff a text/markdown payload into executable HTML;
 *   - sends a strict `Content-Security-Policy` (default-src 'none' for md,
 *     and a sandbox directive) so even a direct navigation to /raw cannot
 *     act with CDS-origin privileges;
 *   - sets `Content-Disposition: inline` + `X-Frame-Options` is intentionally
 *     omitted so our own sandboxed iframe can embed it.
 * The raw HTML is therefore never executed in the CDS origin with session
 * access — only inside the no-same-origin sandbox the frontend builds.
 */
import { parseReportClassification, matchesClassification } from '../shared/notification-templates.js';
import { Router, type Request, type Response, json as expressJson, text as expressText, raw as expressRaw } from 'express';
import fs from 'node:fs';
import { createHash } from 'node:crypto';
import type { StateService } from '../services/state.js';
import type { SelfCheckDoc, SelfCheckItem } from '../services/self-check.js';
import { SELF_CHECK_PATH } from '../services/self-check-path.js';
import type { GitHubAppClient } from '../services/github-app-client.js';
import { resolveActorFromRequest } from '../services/actor-resolver.js';
import { buildZip } from '../utils/zip.js';
import { buildPipelineSeries, buildPipelineOverview } from '../services/acceptance-pipeline.js';
import { buildReportsOverview, effectiveVerdict } from '../services/acceptance-overview.js';
import { AcceptanceTaskService } from '../services/acceptance-tasks.js';
import { assertProjectAccess } from './projects.js';
import { isHumanSystemOwner } from '../services/human-auth.js';
import { ReportVideoBackfill, VIDEO_BATCH_LIMIT, videoInventory, type VideoCandidate } from '../services/report-video-backfill.js';

/**
 * Project-scoped agent key (cdsp_) stamped on the request by the auth gate.
 * Cookie / bootstrap auth leaves this undefined (human owner — unrestricted),
 * so report access stays per the feature's "CDS 登录即可、无需单独权限" design;
 * only project-scoped keys get narrowed to their own project (PR #865 Bugbot
 * learned rule: project-scoped resource handlers must enforce project scope).
 */
function projectKeyOf(req: Request): { projectId: string; keyId: string } | undefined {
  return (req as unknown as { cdsProjectKey?: { projectId: string; keyId: string } }).cdsProjectKey;
}

/**
 * Stricter than the generic assertProjectAccess for acceptance reports: a
 * project-scoped key may ONLY touch reports whose projectId equals its own.
 * Global reports (null projectId) are owner / human-session only — a project
 * key is denied (the generic helper would allow a null target, leaking global
 * reports; see PR #865 Bugbot「project keys read global reports」). Cookie /
 * bootstrap auth (no key) is unrestricted.
 */
function reportAccessDenied(
  req: Request,
  reportProjectId: string | null | undefined,
): { status: number; body: Record<string, unknown> } | null {
  const key = projectKeyOf(req);
  if (!key) return null;
  if ((reportProjectId ?? null) === key.projectId) return null;
  return {
    status: 403,
    body: {
      error: 'project_mismatch',
      message: '这把 key 只能访问其所属项目的验收报告（全局报告仅限登录用户）',
    },
  };
}

export interface ReportsRouterDeps {
  stateService: StateService;
  /** E4 验收回写 PR：可选 GitHub App 客户端（未配置时回写端点返回 503）。 */
  githubApp?: GitHubAppClient;
}

function boundTaskReport(stateService: StateService, reportId: string): boolean {
  return (stateService.getState().acceptanceTasks ?? []).some((task) => task.report?.id === reportId);
}

function taskOwnedReport(stateService: StateService, sourceId?: string | null): boolean {
  return Boolean(sourceId && (stateService.getState().acceptanceTasks ?? []).some((task) => task.id === sourceId));
}

// Only structured task identities are serialized. Ordinary historical reports
// keep their existing creation semantics; a new acceptance run always has a new id.
const taskReportWrites = new Map<string, Promise<unknown>>();
async function serializeTaskReport<T>(taskId: string, operation: () => Promise<T>): Promise<T> {
  const previous = taskReportWrites.get(taskId) ?? Promise.resolve();
  const next = previous.catch(() => undefined).then(operation);
  taskReportWrites.set(taskId, next);
  try { return await next; }
  finally { if (taskReportWrites.get(taskId) === next) taskReportWrites.delete(taskId); }
}

/** 验收结论 → GitHub check-run conclusion。 */
const VERDICT_CONCLUSION: Record<'pass' | 'conditional' | 'fail', 'success' | 'neutral' | 'failure'> = {
  pass: 'success',
  conditional: 'neutral',
  fail: 'failure',
};
const VERDICT_CN: Record<'pass' | 'conditional' | 'fail', string> = {
  pass: '通过',
  conditional: '原则性通过',
  fail: '不通过',
};

/** 从请求推断 CDS 对外可达基地址（PR 评论里的链接要绝对路径）。 */
export function publicBaseFromReq(req: Request): string {
  const envBase = (process.env.CDS_PUBLIC_BASE_URL || '').trim().replace(/\/$/, '');
  if (envBase) return envBase;
  const proto = String(req.headers['x-forwarded-proto'] || req.protocol || 'https').split(',')[0].trim();
  const host = String(req.headers['x-forwarded-host'] || req.headers['host'] || '').split(',')[0].trim();
  return host ? `${proto}://${host}` : '';
}

/** Hard cap on report body size (paste + upload). 10MB of UTF-8 text. */
const MAX_CONTENT_BYTES = 10 * 1024 * 1024;
const MAX_ASSET_BYTES = 20 * 1024 * 1024;
const REPORT_ASSET_URL_RE = /(?:https?:\/\/[^\s"')]+)?\/api\/reports\/assets\/([a-f0-9]{64}\.(?:png|jpe?g|gif|webp|svg))/gi;

const UPLOADABLE_IMAGE_TYPES: Record<string, { ext: string; valid: (data: Buffer) => boolean }> = {
  'image/png': {
    ext: 'png',
    valid: (data) => data.length >= 8 && data.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10])),
  },
  'image/jpeg': {
    ext: 'jpg',
    valid: (data) => data.length >= 3 && data[0] === 0xff && data[1] === 0xd8 && data[2] === 0xff,
  },
  'image/webp': {
    ext: 'webp',
    valid: (data) => data.length >= 12 && data.subarray(0, 4).toString('ascii') === 'RIFF'
      && data.subarray(8, 12).toString('ascii') === 'WEBP',
  },
};

/**
 * Ingest-time normalization: pull inline `data:image/*;base64,...` images out of
 * a report body, store them content-addressed via the state layer, and rewrite
 * each occurrence to an absolute `<base>/api/reports/assets/<sha256>.<ext>` URL
 * (relative when `base` is empty). Returns the rewritten content + count.
 *
 * Why: reports historically embedded screenshots as base64, bloating the body
 * and carrying base64 into any downstream knowledge base that pulls the report
 * (which forbids inline base64). Extracting once, at the source, means CDS
 * reports never store base64 again — CDS's disk-backed asset store is its own
 * object storage, no external bucket required.
 */
async function normalizeInlineImages(
  content: string,
  base: string,
  stateService: StateService,
): Promise<{ content: string; extracted: number }> {
  return stateService.normalizeReportInlineImages(content, base);
}

type ReportFormat = 'html' | 'md';

/**
 * Infer the report format from an explicit value, a filename extension, or a
 * content-type. Returns undefined when none yields a known format so the
 * caller can reject with 400.
 */
function inferFormat(
  explicit: string | undefined,
  filename: string | undefined,
  contentType: string | undefined,
): ReportFormat | undefined {
  const norm = (explicit || '').trim().toLowerCase();
  if (norm === 'html' || norm === 'htm') return 'html';
  if (norm === 'md' || norm === 'markdown') return 'md';
  if (norm) return undefined; // explicit but unknown -> reject

  const name = (filename || '').toLowerCase();
  if (name.endsWith('.html') || name.endsWith('.htm')) return 'html';
  if (name.endsWith('.md') || name.endsWith('.markdown')) return 'md';

  const ct = (contentType || '').toLowerCase();
  if (ct.includes('text/html')) return 'html';
  if (ct.includes('markdown')) return 'md';

  return undefined;
}

interface ParsedUpload {
  title?: string;
  format?: string;
  content?: string;
  projectId?: string | null;
  branchId?: string | null;
  folderId?: string | null;
  folderPath?: string;
  filename?: string;
  // E1 部署上下文 + 验收元数据（multipart 走字符串字段，POST 时再规整类型）。
  verdict?: string;
  tier?: string;
  defectCounts?: string;
  commitSha?: string;
  branch?: string;
  prNumber?: string;
  deployMode?: string;
  sourceId?: string;
}

const VERDICTS = ['pass', 'conditional', 'fail'] as const;

/** 规整 verdict 字符串到合法枚举，否则返回 null。 */
function normVerdict(v: unknown): 'pass' | 'conditional' | 'fail' | null {
  const s = typeof v === 'string' ? v.trim().toLowerCase() : '';
  return (VERDICTS as readonly string[]).includes(s) ? (s as 'pass' | 'conditional' | 'fail') : null;
}

/** 规整 defectCounts：接受对象或 JSON 字符串，过滤为 { [string]: number }，否则 null。 */
function normDefectCounts(v: unknown): Record<string, number> | null {
  let obj: unknown = v;
  if (typeof v === 'string') {
    const s = v.trim();
    if (!s) return null;
    try { obj = JSON.parse(s); } catch { return null; }
  }
  if (!obj || typeof obj !== 'object' || Array.isArray(obj)) return null;
  const out: Record<string, number> = {};
  for (const [k, val] of Object.entries(obj as Record<string, unknown>)) {
    const n = typeof val === 'number' ? val : Number(val);
    if (Number.isFinite(n)) out[k] = n;
  }
  return Object.keys(out).length ? out : null;
}

/** 规整 prNumber：接受数字或数字字符串，否则 null。 */
function normPrNumber(v: unknown): number | null {
  const n = typeof v === 'number' ? v : typeof v === 'string' && v.trim() ? Number(v) : NaN;
  return Number.isInteger(n) && n > 0 ? n : null;
}

/** 短文本字段规整（commitSha / branch / tier / deployMode）：trim 后空则 null，限长防滥用。 */
function normShort(v: unknown, max = 200): string | null {
  const s = typeof v === 'string' ? v.trim() : '';
  return s ? s.slice(0, max) : null;
}

/**
 * Minimal multipart/form-data parser for the upload path. Handles the small,
 * well-formed bodies the dashboard sends (a few text fields + one file). It is
 * NOT a general-purpose parser — it tolerates only the shapes the frontend
 * produces. Falls back to returning {} on anything it cannot parse so the
 * caller surfaces a clean 400.
 */
function parseMultipart(buf: Buffer, contentType: string): ParsedUpload {
  const m = /boundary=(?:"([^"]+)"|([^;]+))/i.exec(contentType);
  const boundary = (m?.[1] || m?.[2] || '').trim();
  if (!boundary) return {};
  const delimiter = `--${boundary}`;
  const text = buf.toString('latin1'); // byte-preserving split; decode parts as utf8 later
  const parts = text.split(delimiter);
  const out: ParsedUpload = {};
  for (const part of parts) {
    if (!part || part === '--\r\n' || part === '--' || part.trim() === '') continue;
    const headerEnd = part.indexOf('\r\n\r\n');
    if (headerEnd === -1) continue;
    const rawHeaders = part.slice(0, headerEnd);
    // Strip the trailing CRLF that precedes the next delimiter.
    let body = part.slice(headerEnd + 4);
    if (body.endsWith('\r\n')) body = body.slice(0, -2);
    const nameMatch = /name="([^"]*)"/i.exec(rawHeaders);
    const filenameMatch = /filename="([^"]*)"/i.exec(rawHeaders);
    const fieldName = nameMatch?.[1];
    if (!fieldName) continue;
    const value = Buffer.from(body, 'latin1').toString('utf8');
    if (filenameMatch) {
      out.content = value;
      out.filename = filenameMatch[1];
    } else if (fieldName === 'title') {
      out.title = value;
    } else if (fieldName === 'format') {
      out.format = value;
    } else if (fieldName === 'projectId') {
      out.projectId = value || null;
    } else if (fieldName === 'branchId') {
      out.branchId = value || null;
    } else if (fieldName === 'folderId') {
      out.folderId = value || null;
    } else if (fieldName === 'folderPath') {
      out.folderPath = value;
    } else if (fieldName === 'verdict') {
      out.verdict = value;
    } else if (fieldName === 'tier') {
      out.tier = value;
    } else if (fieldName === 'defectCounts') {
      out.defectCounts = value;
    } else if (fieldName === 'commitSha') {
      out.commitSha = value;
    } else if (fieldName === 'branch') {
      out.branch = value;
    } else if (fieldName === 'prNumber') {
      out.prNumber = value;
    } else if (fieldName === 'deployMode') {
      out.deployMode = value;
    } else if (fieldName === 'sourceId') {
      out.sourceId = value;
    } else if (fieldName === 'content' && out.content === undefined) {
      out.content = value;
    }
  }
  return out;
}

function exceedsCap(content: string): boolean {
  return Buffer.byteLength(content, 'utf8') > MAX_CONTENT_BYTES;
}

const ACCEPTANCE_HTML_TEMPLATE_MARKERS = [
  'map-acceptance-template',
  'data-template="map-acceptance-interactive-html-v2"',
  'class="layout"',
  'class="hero"',
  'class="evidence-nav"',
  'id="reportBody"',
] as const;

function isStrictAcceptanceHtmlReport(input: {
  title?: string | null;
  format?: ReportFormat | null;
  content?: string | null;
  verdict?: string | null;
  tier?: string | null;
}): boolean {
  if (input.format !== 'html') return false;
  const title = input.title || '';
  const contentHead = (input.content || '').slice(0, 4000);
  const hasExecutionMeta = !!input.verdict || /^L[0-2]$/i.test(input.tier || '');
  if (!hasExecutionMeta) return false;
  return /每日|昨日|昨天|验收报告|视觉验收|自动验收|acceptance|visual-test/i.test(`${title}\n${contentHead}`);
}

function validateAcceptanceHtmlTemplate(input: {
  title?: string | null;
  format?: ReportFormat | null;
  content?: string | null;
  verdict?: string | null;
  tier?: string | null;
}): { ok: true } | { ok: false; message: string } {
  if (!isStrictAcceptanceHtmlReport(input)) return { ok: true };
  const content = input.content || '';
  const hasExplicitMarker = /map-acceptance-template|data-template=["']map-acceptance-interactive-html-v2["']/i.test(content);
  const hasLegacyStandardStructure =
    /\bclass=["'][^"']*\blayout\b/i.test(content)
    && /\bclass=["'][^"']*\bhero\b/i.test(content)
    && /\bclass=["'][^"']*\bevidence-nav\b/i.test(content)
    && /\bid=["']reportBody["']/i.test(content);
  if (hasExplicitMarker || hasLegacyStandardStructure) return { ok: true };
  return {
    ok: false,
    message:
      '执行类验收 HTML 必须由 create-visual-test-to-kb 标准模板生成。'
      + `缺少模板标记或标准结构：${ACCEPTANCE_HTML_TEMPLATE_MARKERS.join(' / ')}。`
      + '请从 Markdown 写作源和 manifest 重新运行 archive_report.py，不要直接上传临时 HTML。',
  };
}

/**
 * Serve a report body with the hardened headers described in the security note
 * at the top of this file (nosniff + sandbox CSP so the raw HTML can never run
 * with CDS-origin privileges, even on direct navigation). Shared by the
 * login-gated `/raw` endpoint and the public anonymous-share `/r/:token` route.
 */
function sendReportContent(res: Response, format: ReportFormat, content: string): void {
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Cache-Control', 'no-store');
  if (format === 'html') {
    res.setHeader('Content-Security-Policy', "sandbox allow-scripts allow-popups allow-popups-to-escape-sandbox; default-src 'self' data: blob: https:; img-src * data: blob:; style-src 'unsafe-inline' *; script-src 'unsafe-inline' 'unsafe-eval' *; frame-ancestors 'self'");
    res.setHeader('Content-Type', 'text/html; charset=utf-8');
  } else {
    res.setHeader('Content-Security-Policy', "default-src 'none'; frame-ancestors 'self'");
    res.setHeader('Content-Type', 'text/markdown; charset=utf-8');
  }
  res.setHeader('Content-Disposition', 'inline');
  res.send(content);
}

/** 只扩充控制面自检的成功响应。原处理器负责鉴权和采样，不能改动缓存或项目巡检。 */
export function registerReportVideoCheck(app: Router, state: StateService) {
  app.get(SELF_CHECK_PATH, (req, res, next) => {
    if (req.query.projectInspection !== undefined) return next();
    const send = res.json.bind(res);
    res.json = (doc?: SelfCheckDoc) => {
      if (res.statusCode !== 200 || doc?.serviceId !== 'cds' || !doc.checks) return send(doc);
      const now = Date.now();
      const failed = state.reportVideoDetectionFailedSince(now - 10 * 60_000);
      const message = failed
        ? '近十分钟有报告的视频标记识别失败，请检查解析线程并重新统计缺失标记。'
        : '近十分钟未记录到报告写入时的视频识别失败。';
      const item: SelfCheckItem = {
        componentId: 'reports.video-detection', componentType: 'self', time: new Date(now).toISOString(),
        observedUnit: 'flag', observedValue: failed ? 1 : 0, status: failed ? 'fail' : 'pass',
        output: message, publicMessage: message,
        'cds:monitor': { name: 'CDS · 报告视频识别', publicName: '报告视频识别', op: 'eq', value: 0,
          intervalSeconds: 300, failuresToAlarm: 1, severity: 'P2', environment: 'production' },
      };
      return send({ ...doc, status: failed ? 'fail' : doc.status, checks: { ...doc.checks, [item.componentId]: item } });
    };
    next();
  });
}

export function createReportsRouter(deps: ReportsRouterDeps): Router {
  const router = Router();
  const { stateService } = deps;

  // Body parsers scoped to this router so the global express.json 100kb limit
  // does not clip large report uploads. JSON for the paste path, text for
  // raw text bodies, raw (Buffer) for multipart uploads.
  const jsonParser = expressJson({ limit: '12mb' });
  const textParser = expressText({ limit: '12mb', type: ['text/*', 'application/markdown'] });
  const rawParser = expressRaw({ limit: '12mb', type: 'multipart/form-data' });
  const assetParser = expressRaw({ limit: `${MAX_ASSET_BYTES}b`, type: Object.keys(UPLOADABLE_IMAGE_TYPES) });

  // 明确验证身份。未启用登录或只取得读取授权，都不能靠没有项目戳获得全站写权限。
  const backfill = new ReportVideoBackfill(stateService);
  function canBackfill(req: Request, projectId: unknown) {
    const key = projectKeyOf(req);
    return key ? Boolean(key.projectId && projectId === key.projectId) : isHumanSystemOwner(req);
  }
  const invalidBatch = { error: 'invalid_batch', message: '批次无效，请重新统计后提交最多五份报告。' };
  const forbidden = { error: 'forbidden', message: '当前身份无法维护这些报告，请核对项目授权或联系系统所有者。' };
  const validId = (value: unknown): value is string => typeof value === 'string' && /^[a-zA-Z0-9_-]{1,128}$/.test(value);
  router.get('/reports/video-backfill', (req, res) => {
    const { projectId = projectKeyOf(req)?.projectId ?? null, after = '', limit = '1' } = req.query;
    if (!canBackfill(req, projectId)) return res.status(403).json(forbidden);
    if ((projectId !== null && !validId(projectId)) || (after !== '' && !validId(after))
        || typeof limit !== 'string' || !/^[1-9]$/.test(limit) || Number(limit) > VIDEO_BATCH_LIMIT) {
      return res.status(400).json(invalidBatch);
    }
    res.setHeader('Cache-Control', 'no-store');
    return res.json(videoInventory(stateService, projectId, after, Number(limit)));
  });
  router.post('/reports/video-backfill', expressJson({ limit: '4kb' }), async (req, res) => {
    const { projectId, candidates, apply } = req.body ?? {};
    if (!canBackfill(req, projectId)) return res.status(403).json(forbidden);
    if (apply !== true || (projectId !== null && !validId(projectId))
        || Object.keys(req.body).some(key => !['projectId', 'candidates', 'apply'].includes(key))
        || !Array.isArray(candidates) || !candidates.length || candidates.length > VIDEO_BATCH_LIMIT
        || !candidates.every((item: VideoCandidate) => validId(item?.id) && Object.keys(item).length === 2
          && typeof item.version === 'string' && /^[a-f0-9]{64}$/.test(item.version))
        || new Set(candidates.map(item => item.id)).size !== candidates.length) {
      return res.status(400).json(invalidBatch);
    }
    const controller = new AbortController();
    res.once('close', () => controller.abort());
    try {
      const results = await backfill.apply(projectId, candidates, controller.signal);
      if (controller.signal.aborted) return;
      if (!results) return res.status(409).json({ error: 'busy', message: '已有批次正在处理，请稍后重新统计。' });
      return res.json({ projectId, results });
    } catch {
      if (controller.signal.aborted) return;
      return res.status(503).json({ error: 'unconfirmed', message: '未能确认保存结果，请先核对持久化状态，再重新统计。' });
    }
  });

  // POST /api/reports/assets — upload one screenshot before the textual report.
  // Reports keep their 10MB text safety cap, while any number of screenshots can
  // live in the content-addressed asset store and be referenced by immutable URLs.
  router.post('/reports/assets', assetParser, async (req: Request, res: Response) => {
    try {
      const contentType = String(req.headers['content-type'] || '').split(';')[0].trim().toLowerCase();
      const type = UPLOADABLE_IMAGE_TYPES[contentType];
      if (!type) {
        return res.status(415).json({
          error: 'unsupported_asset_type',
          message: '截图只支持 PNG、JPEG 或 WebP',
        });
      }
      const data = Buffer.isBuffer(req.body) ? req.body : Buffer.alloc(0);
      if (!data.length) {
        return res.status(400).json({ error: 'empty_asset', message: '截图内容为空' });
      }
      if (data.length > MAX_ASSET_BYTES) {
        return res.status(413).json({
          error: 'asset_too_large',
          message: `单张截图超过上限（${MAX_ASSET_BYTES / 1024 / 1024}MB）`,
        });
      }
      if (!type.valid(data)) {
        return res.status(400).json({ error: 'invalid_asset', message: '截图内容与声明的图片格式不一致' });
      }

      const name = `${createHash('sha256').update(data).digest('hex')}.${type.ext}`;
      await stateService.writeReportAssetAsync(name, data);
      const path = `/api/reports/assets/${name}`;
      const base = publicBaseFromReq(req);
      return res.status(201).json({
        asset: {
          name,
          url: base ? `${base}${path}` : path,
          contentType,
          sizeBytes: data.length,
        },
      });
    } catch (err) {
      return res.status(500).json({ error: 'internal', message: (err as Error).message });
    }
  });

  // POST /api/reports — create a report (paste JSON OR multipart upload).
  // 2026-07-09：报告正文/资产 IO 全部异步化（Express 4 不接管 async handler
  // 的 rejection，末尾 catch 统一兜 500，保持原有错误语义）。
  router.post('/reports', rawParser, jsonParser, textParser, async (req: Request, res: Response) => {
    try {
    const contentType = String(req.headers['content-type'] || '');
    let title: string | undefined;
    let formatHint: string | undefined;
    let content: string | undefined;
    let projectId: string | null | undefined;
    let branchId: string | null | undefined;
    let folderId: string | null | undefined;
    let folderPath: string | undefined;
    let filename: string | undefined;
    // E1 部署上下文 + 验收元数据（原始值，下面统一规整类型）。
    let rawVerdict: unknown;
    let rawTier: unknown;
    let rawDefectCounts: unknown;
    let rawCommitSha: unknown;
    let rawBranch: unknown;
    let rawPrNumber: unknown;
    let rawDeployMode: unknown;
    let rawClassification: unknown;
    let rawSourceId: unknown;

    if (contentType.includes('multipart/form-data')) {
      const buf = Buffer.isBuffer(req.body) ? req.body : Buffer.from('');
      const parsed = parseMultipart(buf, contentType);
      title = parsed.title;
      formatHint = parsed.format;
      content = parsed.content;
      projectId = parsed.projectId;
      branchId = parsed.branchId;
      folderId = parsed.folderId;
      folderPath = parsed.folderPath;
      filename = parsed.filename;
      rawVerdict = parsed.verdict;
      rawTier = parsed.tier;
      rawDefectCounts = parsed.defectCounts;
      rawCommitSha = parsed.commitSha;
      rawBranch = parsed.branch;
      rawPrNumber = parsed.prNumber;
      rawDeployMode = parsed.deployMode;
      rawSourceId = parsed.sourceId;
    } else if (req.body && typeof req.body === 'object' && !Buffer.isBuffer(req.body)) {
      const body = req.body as Record<string, unknown>;
      title = typeof body.title === 'string' ? body.title : undefined;
      formatHint = typeof body.format === 'string' ? body.format : undefined;
      content = typeof body.content === 'string' ? body.content : undefined;
      projectId = typeof body.projectId === 'string' ? body.projectId : null;
      branchId = typeof body.branchId === 'string' ? body.branchId : null;
      folderId = typeof body.folderId === 'string' ? body.folderId : null;
      folderPath = typeof body.folderPath === 'string' ? body.folderPath : undefined;
      rawVerdict = body.verdict;
      rawTier = body.tier;
      rawDefectCounts = body.defectCounts;
      rawCommitSha = body.commitSha;
      rawBranch = body.branch;
      rawPrNumber = body.prNumber;
      rawDeployMode = body.deployMode;
      rawClassification = body.classification;
      rawSourceId = body.sourceId;
    } else if (typeof req.body === 'string') {
      content = req.body;
    }

    const cleanTitle = (title || '').trim();
    if (!cleanTitle) {
      return res.status(400).json({ error: 'missing_title', message: '请填写报告标题' });
    }
    if (!content || !content.trim()) {
      return res.status(400).json({ error: 'missing_content', message: '报告内容为空（请粘贴内容或上传文件）' });
    }
    if (exceedsCap(content)) {
      return res.status(413).json({ error: 'content_too_large', message: `报告内容超过上限（${MAX_CONTENT_BYTES / 1024 / 1024}MB）` });
    }

    const format = inferFormat(formatHint, filename, contentType);
    if (!format) {
      return res.status(400).json({
        error: 'unknown_format',
        message: '无法识别报告格式，请选择 HTML 或 Markdown（或上传 .html / .md 文件）',
      });
    }

    // Validate optional associations against known state so dangling ids do
    // not silently attach. Unknown ids are dropped (treated as null) rather
    // than rejected — the report itself is still valuable.
    const key = projectKeyOf(req);
    let resolvedProjectId =
      projectId && stateService.getProject(projectId) ? stateService.getProject(projectId)!.id : null;
    if (key) {
      // 项目级 key 一律把报告归到自己的项目：杜绝建出本 key 之后列不出来的全局/孤儿
      // 报告，也不许挂到别的项目（PR #865 Bugbot「orphan creates」+「read global」）。
      resolvedProjectId = key.projectId;
    }
    const structuredTask = (stateService.getState().acceptanceTasks ?? []).find((task) => task.id === normShort(rawSourceId, 120));
    if (structuredTask && !stateService.isReportObjectStoreConfigured()) {
      const denied = assertProjectAccess(req as Request & Parameters<typeof assertProjectAccess>[0], structuredTask.projectId);
      if (denied) return res.status(denied.status).json(denied.body);
      return res.status(503).json({ error: 'report_storage_unavailable', message: '任务报告未归档：请先恢复对象存储，再重试；不会回退到本地报告' });
    }
    // 关联分支必须属于报告所属项目，避免跨项目挂分支（PR #865 Bugbot「branch ignores
    // scope」）。全局报告(null projectId，仅 owner 可建)可挂任意已存在分支。
    let resolvedBranchId: string | null = null;
    if (branchId) {
      const br = stateService.getBranch(branchId);
      if (br && (resolvedProjectId === null || (br.projectId ?? 'default') === (resolvedProjectId ?? 'default'))) {
        resolvedBranchId = branchId;
      }
    }

    let classification;
    try {
      classification = rawClassification === undefined ? undefined : parseReportClassification(rawClassification);
      // 一份明确绑定预览分支的报告不能自称正式调用；跨环境汇总不绑定单分支。
      if (resolvedBranchId && classification) classification.environments = ['preview'];
    } catch (error) {
      return res.status(400).json({ error: 'invalid_classification', message: (error as Error).message });
    }

    // 文件夹归属（硬性要求 2026-06-26：项目 = 根目录，技能自取子文件夹路径）：
    //   1) 显式 folderId 优先（必须同项目）；
    //   2) 否则 folderPath（"/"分隔，如「视觉创作/2026-06-22」）→ 在该项目下 find-or-create
    //      多层嵌套文件夹链，报告落到叶子。技能(cdscli/visual-test)用项目 key 提交时，只要带
    //      一个功能名/路径，报告就自动归到「项目 → 功能 → …」下，不再全堆在项目顶层。
    //   3) 都没有 → 未归类（旧报告/无路径报告留在未归类，不迁移）。
    let resolvedFolderId: string | null = null;
    if (folderId) {
      const folder = stateService.getReportFolder(folderId);
      if (folder && (folder.projectId ?? null) === resolvedProjectId) resolvedFolderId = folder.id;
    } else if (folderPath && folderPath.trim()) {
      resolvedFolderId = stateService.findOrCreateFolderPath(resolvedProjectId, folderPath);
    }

    // E1：分支已解析时，若调用方未显式给 branch/commitSha/deployMode，从分支状态补全，
    // 让「这份验收对应哪次部署」即使调用方偷懒也尽量可追溯。
    let resolvedBranch = normShort(rawBranch);
    let resolvedCommitSha = normShort(rawCommitSha, 64);
    let resolvedDeployMode = normShort(rawDeployMode, 40);
    if (resolvedBranchId) {
      const br = stateService.getBranch(resolvedBranchId);
      if (br) {
        if (!resolvedBranch) resolvedBranch = normShort(br.branch);
        if (!resolvedCommitSha) resolvedCommitSha = normShort(br.ciTargetSha || br.githubCommitSha, 64);
      }
    }

    const verdict = normVerdict(rawVerdict);
    const tier = normShort(rawTier, 80);
    const sourceId = normShort(rawSourceId, 120);
    const sourceTask = (stateService.getState().acceptanceTasks ?? []).find((task) => task.id === sourceId);
    if (sourceTask) {
      const denied = assertProjectAccess(req as Request & Parameters<typeof assertProjectAccess>[0], sourceTask.projectId);
      if (denied) return res.status(denied.status).json(denied.body);
      if (sourceTask.projectId !== resolvedProjectId) {
        return res.status(403).json({ error: 'project_mismatch', message: '任务与报告必须属于同一项目' });
      }
      if (!sourceTask.designId || format !== 'html') {
        if (sourceTask.status !== 'completed') {
          return res.status(409).json({ error: 'task_not_completed', message: '请先结束本轮执行，再归档报告' });
        }
        const canonical = new AcceptanceTaskService(stateService).reportSource(sourceTask.id);
        const counts = normDefectCounts(rawDefectCounts);
        if (format !== canonical.format || cleanTitle !== canonical.title || content !== canonical.content
          || verdict !== canonical.verdict || counts?.p0 !== canonical.defectCounts.p0 || counts?.p1 !== canonical.defectCounts.p1) {
          return res.status(422).json({ error: 'task_report_mismatch', message: '报告与本轮结构化结果不一致，请重新生成报告后归档' });
        }
      } else {
        if (sourceTask.status === 'cancelled') {
          return res.status(409).json({ error: 'task_cancelled', message: '已取消的设计验收任务不能归档报告' });
        }
        if (sourceTask.report) {
          return res.status(409).json({ error: 'report_conflict', message: '该设计验收任务已绑定不可变报告，请开始新一轮验收' });
        }
        if (sourceTask.commit) {
          if (!resolvedCommitSha) {
            resolvedCommitSha = sourceTask.commit;
          } else {
            const expectedCommit = sourceTask.commit.toLowerCase();
            const actualCommit = resolvedCommitSha.toLowerCase();
            const bidirectionalPrefixMatch = (
              expectedCommit.length >= 7
              && actualCommit.length >= 7
              && (expectedCommit.startsWith(actualCommit) || actualCommit.startsWith(expectedCommit))
            );
            if (actualCommit !== expectedCommit && !bidirectionalPrefixMatch) {
              return res.status(422).json({ error: 'task_commit_mismatch', message: '报告提交 SHA 与该轮设计验收锁定提交不一致' });
            }
          }
        }
      }
    }
    const templateGate = validateAcceptanceHtmlTemplate({
      title: cleanTitle,
      format,
      content,
      verdict,
      tier,
    });
    if (!templateGate.ok) {
      return res.status(422).json({
        error: 'acceptance_html_template_required',
        message: templateGate.message,
      });
    }
    const scheduledJobRunId = String(req.get('X-CDS-Job-Run-Id') || req.body?.scheduledJobRunId || '').trim() || undefined;
    if (scheduledJobRunId) {
      const run = stateService.getState().scheduledJobRuns?.find(r => r.id === scheduledJobRunId);
      if (!run || run.projectId !== resolvedProjectId) {
        return res.status(400).json({ error: '报告运行标识不存在或不属于当前项目' });
      }
    }
    const createReport = async () => {
      const isDesignHtmlReport = Boolean(sourceTask?.designId && format === 'html');
      const existing = sourceTask && !isDesignHtmlReport
        ? stateService.listAcceptanceReports(resolvedProjectId).find((report) => report.sourceId === sourceId)
        : undefined;
      // 在任务归档队列内固定结构化基址；重试和绑定共用创建时的地址，不重新解释正文链接。
      const inlineAssetBaseUrl = existing?.inlineAssetBaseUrl ?? publicBaseFromReq(req);
      const { content: normalizedContent } = await normalizeInlineImages(content, inlineAssetBaseUrl, stateService);
      if (sourceTask) {
        if (existing) {
          const storedContent = await stateService.readAcceptanceReportContentAsync(existing.id);
          const sameContent = storedContent === normalizedContent || (existing.storage !== 'object' && storedContent === content);
          if (existing.format !== format || !sameContent || existing.title !== cleanTitle
            || existing.verdict !== verdict) {
            throw new Error('已有任务报告与本轮内容或持久化存储不一致，请排查归档链路');
          }
          if (existing.storage !== 'object') {
            // 未绑定的旧规范草稿在依赖恢复后迁入对象存储，保持同一身份。
            const recovered = await stateService.updateAcceptanceReportAsync(existing.id, { content: normalizedContent, inlineAssetBaseUrl });
            if (!recovered || recovered.storage !== 'object') throw new Error('任务报告仍未进入对象存储，请恢复存储后重试');
            return { meta: recovered, reused: true };
          }
          return { meta: existing, reused: true };
        }
      }
      const meta = await stateService.createAcceptanceReportAsync({
        scheduledJobRunId,
        reportType: 'acceptance',
        classification,
        title: cleanTitle,
        format,
        content: normalizedContent,
        projectId: resolvedProjectId,
        branchId: resolvedBranchId,
        folderId: resolvedFolderId,
        verdict,
        tier,
        defectCounts: normDefectCounts(rawDefectCounts),
        commitSha: resolvedCommitSha,
        branch: resolvedBranch,
        prNumber: normPrNumber(rawPrNumber),
        deployMode: resolvedDeployMode,
        sourceId,
        inlineAssetBaseUrl: sourceTask ? inlineAssetBaseUrl : undefined,
        createdBy: resolveActorFromRequest(req),
      });
      return { meta, reused: false };
    };
    const { meta, reused } = sourceTask
      ? await serializeTaskReport(sourceTask.id, createReport)
      : await createReport();
    return res.status(reused ? 200 : 201).json({ report: meta });
    } catch (err) {
      return res.status(500).json({ error: 'internal', message: (err as Error).message });
    }
  });

  // GET /api/reports?projectId= — list metadata (newest first).
  router.get('/reports', (req: Request, res: Response) => {
    let projectId = typeof req.query.projectId === 'string' && req.query.projectId
      ? req.query.projectId
      : undefined;
    // 把传入的 projectId 规范成真实项目 id：cdscli / config 可能传 slug(如 prd-agent)，
    // 而列表按存储的 projectId 精确过滤；不规范化则 slug 永远命中空集，create(已 resolve
    // slug)成功了 list 却空(Cursor Bugbot Medium)。
    if (projectId) projectId = stateService.getProject(projectId)?.id ?? projectId;
    // 项目级 key 只能看自己项目的报告（忽略其传入的 projectId 越权查询）；
    // cookie/bootstrap（人类 owner）不受限，照旧看全部。
    const key = projectKeyOf(req);
    if (key) projectId = key.projectId;
    // folderId 过滤：'<id>' 仅该文件夹；'none' 仅未归类；缺省不过滤。
    let folderFilter: string | null | undefined;
    if (typeof req.query.folderId === 'string') {
      folderFilter = req.query.folderId === 'none' ? null : req.query.folderId;
    }
    // updatedSince：ISO 时间戳，增量消费（MAP / peer-sync 拉取）只取 updatedAt 更新的。
    const updatedSince = typeof req.query.updatedSince === 'string' && req.query.updatedSince
      ? req.query.updatedSince
      : undefined;
    const reports = stateService
      .listAcceptanceReports(projectId ?? null, folderFilter, updatedSince)
      .filter((report) => matchesClassification(report.classification, {
        categories: typeof req.query.categories === 'string' ? req.query.categories.split(',').filter(Boolean) : [],
        systems: typeof req.query.systems === 'string' ? req.query.systems.split(',').filter(Boolean) : [],
        environments: typeof req.query.environments === 'string' ? req.query.environments.split(',').filter(Boolean) : [],
      }))
      .filter((report) => typeof req.query.targetId !== 'string' || report.monitorEvent?.targetId === req.query.targetId)
      .filter((report) => typeof req.query.reportId !== 'string' || !req.query.reportId || report.id === req.query.reportId)
      // 响应附带 projectSlug，便于跨系统（MAP）按项目归类展示，免二次查项目表。
      .map((r) => ({ ...r, projectSlug: r.projectId ? stateService.getProject(r.projectId)?.slug ?? null : null }));
    res.json({ reports });
  });

  // GET /api/reports/overview — 验收主页聚合（结论优先，2026-09-08）。
  // 纯函数在 services/acceptance-overview.ts；这里只做作用域与参数规范化。
  // 注册在 `/reports/:id` 之前，避免 overview 被当成报告 id。
  router.get('/reports/overview', (req: Request, res: Response) => {
    let projectId = typeof req.query.projectId === 'string' && req.query.projectId
      ? req.query.projectId
      : undefined;
    if (projectId) projectId = stateService.getProject(projectId)?.id ?? projectId;
    const key = projectKeyOf(req);
    if (key) projectId = key.projectId;
    const daysRaw = Number(req.query.days);
    const days = Number.isFinite(daysRaw) && daysRaw > 0 ? Math.min(90, Math.floor(daysRaw)) : 7;
    const tzRaw = Number(req.query.tzOffset);
    const tzOffsetMinutes = Number.isFinite(tzRaw) && Math.abs(tzRaw) <= 14 * 60 ? tzRaw : 0;
    const toRaw = typeof req.query.to === 'string' ? Date.parse(req.query.to) : Number.NaN;
    const to = Number.isFinite(toRaw) ? new Date(toRaw) : new Date();
    // `__self__` = 只看无项目归属（CDS 自身）的报告；这类报告没有主干合并记录。
    const selfOnly = projectId === '__self__' && !key;
    const reports = selfOnly
      ? stateService.listAcceptanceReports(null).filter((r) => !r.projectId)
      : stateService.listAcceptanceReports(projectId ?? null);
    const tombstones = selfOnly ? [] : stateService.listRemovedBranches(projectId ?? null);
    const overview = buildReportsOverview(reports, tombstones, { days, tzOffsetMinutes, to, projectId: selfOnly ? null : projectId ?? null });
    res.json({ overview });
  });

  /**
   * GET /api/reports/pipeline — 验收流水线总览（跨项目，一行一个项目）。
   *
   * 服务对象是老板 / 观察者 / 架构师：他们要「纵观全局和流水线」，不动手处理单条待办。
   * 所以这里返回的是**环与环之间的落差**（漏在哪），不是报告列表，也不给通过率。
   *
   * 口径是「当前在途 + 最近完成」，`recentDays` 只筛后者（不给则不限）。
   * 项目级凭证只看得到自己那个项目——可见范围等于授权范围，与 /reports/overview 同一条。
   */
  router.get('/reports/pipeline', (req: Request, res: Response) => {
    const key = projectKeyOf(req);
    const daysRaw = Number(req.query.recentDays);
    const recentDays = Number.isFinite(daysRaw) && daysRaw > 0 ? Math.min(365, Math.floor(daysRaw)) : null;
    const scoped = key?.projectId ?? null;
    const projects = stateService.getProjects().filter((p) => !scoped || p.id === scoped);
    const branches = stateService.getAllBranches().filter((b) => !scoped || b.projectId === scoped);
    const tombstones = stateService.listRemovedBranches(scoped);
    const reports = stateService.listAcceptanceReports(scoped);
    const pipeline = buildPipelineOverview(projects, branches, tombstones, reports, { recentDays });
    // 走向和存量一起给：首屏两者都要，分两次请求会让曲线比数字晚到，读者看见的是半张图。
    const seriesDaysRaw = Number(req.query.seriesDays);
    const seriesDays = Number.isFinite(seriesDaysRaw) && seriesDaysRaw > 0
      ? Math.min(365, Math.floor(seriesDaysRaw))
      : 90;
    const series = buildPipelineSeries(projects, branches, reports, { days: seriesDays });
    res.json({ pipeline, series });
  });

  // GET /api/reports/assets/:name — 内容寻址的报告图片资源（PNG/JPG/...）。
  // 公开只读：name 是 sha256(内容)+扩展名，不可枚举；正文里的截图通过它加载，跨源
  // （如 MAP 知识库）渲染报告时也能直接取到图片。内容寻址永不变，长缓存。
  // 注册在 `/reports/:id` 之前，避免被单段参数路由误吞。
  router.get('/reports/assets/:name', (req: Request, res: Response) => {
    // 2026-07-09：改 createReadStream 流式响应——整图 readFileSync 进内存
    // 会阻塞事件循环（报告中心一页并发拉多张截图时尤甚）。
    const resolved = stateService.resolveReportAssetFile(req.params.name);
    if (!resolved) return res.status(404).json({ error: 'not_found', message: '资源不存在' });
    const stream = fs.createReadStream(resolved.filePath);
    stream.on('error', () => {
      // 文件缺失（ENOENT）等错误：headers 未发出时回 404，已发出只能断流
      if (!res.headersSent) {
        res.status(404).json({ error: 'not_found', message: '资源不存在' });
      } else {
        res.destroy();
      }
    });
    stream.once('open', () => {
      res.setHeader('Content-Type', resolved.contentType);
      res.setHeader('X-Content-Type-Options', 'nosniff');
      res.setHeader('Cache-Control', 'public, max-age=31536000, immutable');
    });
    stream.pipe(res);
  });

  // GET /api/reports/:id — single report metadata.
  router.get('/reports/:id', (req: Request, res: Response) => {
    const meta = stateService.getAcceptanceReport(req.params.id);
    if (!meta) return res.status(404).json({ error: 'not_found', message: '报告不存在' });
    const mismatch = reportAccessDenied(req, meta.projectId);
    if (mismatch) return res.status(mismatch.status).json(mismatch.body);
    return res.json({ report: meta });
  });

  // GET /api/reports/:id/raw — raw content, hardened against MIME-sniffing /
  // same-origin execution. See the security note at the top of this file.
  router.get('/reports/:id/raw', async (req: Request, res: Response) => {
    try {
      const meta = stateService.getAcceptanceReport(req.params.id);
      if (!meta) return res.status(404).json({ error: 'not_found', message: '报告不存在' });
      const mismatch = reportAccessDenied(req, meta.projectId);
      if (mismatch) return res.status(mismatch.status).json(mismatch.body);
      const content = await stateService.readAcceptanceReportContentAsync(meta.id);
      if (content === undefined) {
        // 说清「为什么没了」：没配对象存储 / 归档于改动之前 / 对象也确实不在，
        // 三种成因的下一步动作完全不同，压成一句「已丢失」等于什么都没说。
        const why = stateService.describeAcceptanceReportStorage(meta, { bodyMissing: true });
        return res.status(404).json({
          error: 'content_missing',
          message: `报告正文已丢失${why.reason ? `：${why.reason}` : ''}`,
          hint: why.durable ? undefined : '正文进对象存储后归档的报告不会再出现这种情况',
        });
      }
      return sendReportContent(res, meta.format, content);
    } catch (err) {
      return res.status(500).json({ error: 'internal', message: (err as Error).message });
    }
  });

  // GET /api/reports/:id/download — 下载可离线查看的 ZIP（正文 + 元数据 + 引用截图）。
  router.get('/reports/:id/download', async (req: Request, res: Response) => {
    try {
      const meta = stateService.getAcceptanceReport(req.params.id);
      if (!meta) return res.status(404).json({ error: 'not_found', message: '报告不存在' });
      const mismatch = reportAccessDenied(req, meta.projectId);
      if (mismatch) return res.status(mismatch.status).json(mismatch.body);
      const content = await stateService.readAcceptanceReportContentAsync(meta.id);
      if (content === undefined) {
        const why = stateService.describeAcceptanceReportStorage(meta, { bodyMissing: true });
        return res.status(404).json({
          error: 'content_missing',
          message: `报告正文已丢失${why.reason ? `：${why.reason}` : ''}`,
        });
      }

      const assetNames = new Set<string>();
      for (const match of content.matchAll(REPORT_ASSET_URL_RE)) assetNames.add(match[1].toLowerCase());
      const offlineContent = content.replace(REPORT_ASSET_URL_RE, (_whole, name: string) => `assets/${name.toLowerCase()}`);
      const modifiedAt = new Date(meta.updatedAt || meta.createdAt);
      const entries: Array<{ name: string; data: Buffer | string; modifiedAt?: Date }> = [
        { name: `report.${meta.format}`, data: offlineContent, modifiedAt },
        { name: 'metadata.json', data: `${JSON.stringify(meta, null, 2)}\n`, modifiedAt },
      ];
      for (const name of assetNames) {
        const resolved = stateService.resolveReportAssetFile(name);
        if (!resolved) continue;
        entries.push({ name: `assets/${name}`, data: await fs.promises.readFile(resolved.filePath), modifiedAt });
      }

      const archive = buildZip(entries);
      const safeTitle = meta.title.replace(/[\\/:*?"<>|\u0000-\u001f]/g, '-').replace(/\s+/g, ' ').trim().slice(0, 80)
        || `report-${meta.id.slice(0, 8)}`;
      const asciiName = `report-${meta.id.slice(0, 8)}.zip`;
      const encodedName = encodeURIComponent(`${safeTitle}.zip`).replace(/[!'()*]/g, (char) => `%${char.charCodeAt(0).toString(16).toUpperCase()}`);
      res.setHeader('Content-Type', 'application/zip');
      res.setHeader('Content-Length', String(archive.length));
      res.setHeader('Content-Disposition', `attachment; filename="${asciiName}"; filename*=UTF-8''${encodedName}`);
      res.setHeader('Cache-Control', 'no-store');
      return res.send(archive);
    } catch (err) {
      return res.status(500).json({ error: 'internal', message: (err as Error).message });
    }
  });

  // ── E6 匿名分享：为登录用户提供「生成/撤销只读公开链接」──
  // POST /api/reports/:id/share — 生成（幂等返回已有）分享 token。
  router.post('/reports/:id/share', (req: Request, res: Response) => {
    const meta = stateService.getAcceptanceReport(req.params.id);
    if (!meta) return res.status(404).json({ error: 'not_found', message: '报告不存在' });
    const mismatch = reportAccessDenied(req, meta.projectId);
    if (mismatch) return res.status(mismatch.status).json(mismatch.body);
    const updated = stateService.enableReportShare(meta.id);
    if (!updated) return res.status(404).json({ error: 'not_found', message: '报告不存在' });
    return res.json({ report: updated, shareUrl: `/r/${updated.shareToken}` });
  });

  // DELETE /api/reports/:id/share — 撤销分享 token（链接立即失效）。
  router.delete('/reports/:id/share', (req: Request, res: Response) => {
    const meta = stateService.getAcceptanceReport(req.params.id);
    if (!meta) return res.status(404).json({ error: 'not_found', message: '报告不存在' });
    const mismatch = reportAccessDenied(req, meta.projectId);
    if (mismatch) return res.status(mismatch.status).json(mismatch.body);
    const updated = stateService.disableReportShare(meta.id);
    if (!updated) return res.status(404).json({ error: 'not_found', message: '报告不存在' });
    return res.json({ report: updated });
  });

  // ── E4 验收回写 PR：把 verdict 作为 PR 评论 + GitHub check-run 推回 ──
  // POST /api/reports/:id/push-to-pr — 需要报告带 verdict + prNumber，且所属项目已 link GitHub。
  router.post('/reports/:id/push-to-pr', jsonParser, async (req: Request, res: Response) => {
    const meta = stateService.getAcceptanceReport(req.params.id);
    if (!meta) return res.status(404).json({ error: 'not_found', message: '报告不存在' });
    const mismatch = reportAccessDenied(req, meta.projectId);
    if (mismatch) return res.status(mismatch.status).json(mismatch.body);
    if (!deps.githubApp) {
      return res.status(503).json({ error: 'github_not_configured', message: '本 CDS 未配置 GitHub App，无法回写 PR' });
    }
    if (!meta.verdict) {
      return res.status(400).json({ error: 'missing_verdict', message: '报告没有验收结论(verdict)，无法回写 PR' });
    }
    if (!meta.prNumber) {
      return res.status(400).json({ error: 'missing_pr', message: '报告未关联 PR 编号(创建时带 --pr 或 prNumber)' });
    }
    const project = meta.projectId ? stateService.getProject(meta.projectId) : undefined;
    const repoFull = project?.githubRepoFullName;
    const installationId = project?.githubInstallationId;
    if (!project || !repoFull || !installationId) {
      return res.status(400).json({ error: 'project_not_linked', message: '报告所属项目未关联 GitHub 仓库/安装，无法回写 PR' });
    }
    const [owner, repo] = repoFull.split('/');
    if (!owner || !repo) {
      return res.status(400).json({ error: 'bad_repo', message: `项目的 githubRepoFullName 非法：${repoFull}` });
    }

    const base = publicBaseFromReq(req);
    const deeplink = base
      ? `${base}/reports?${meta.projectId ? `project=${encodeURIComponent(meta.projectId)}&` : ''}${meta.folderId ? `folder=${encodeURIComponent(meta.folderId)}&` : ''}report=${encodeURIComponent(meta.id)}`
      : '';
    const shareLink = base && meta.shareToken ? `${base}/r/${meta.shareToken}` : '';
    /*
     * 回写 GitHub 用的是**生效结论**，不是报告自己写的那个。一份标着通过却记了 P0 的报告，
     * CDS 这边（首屏、发布闸、台账、跨项目流水线）一律按未通过算，回写却按原始 verdict 发，
     * 结果是 PR Checks 面板挂一个绿色的「CDS 验收」，而同一份报告在 CDS 上是红的——
     * 对外发假绿灯比内部口径不一致更糟（Codex review 抓到）。
     */
    const effVerdict = effectiveVerdict(meta) ?? meta.verdict;
    const vCn = VERDICT_CN[effVerdict];

    // 评论正文（markdown）。HTML 注释标记便于以后识别/去重 CDS 验收评论。
    const lines: string[] = [];
    lines.push('<!-- cds-acceptance-report -->');
    lines.push(`### CDS 验收：${vCn}`);
    lines.push('');
    lines.push(`**${meta.title}**`);
    lines.push('');
    if (meta.tier) lines.push(`- 档位：${meta.tier}`);
    if (meta.defectCounts && Object.keys(meta.defectCounts).length) {
      lines.push(`- 缺陷：${Object.entries(meta.defectCounts).map(([k, v]) => `${k}=${v}`).join('  ')}`);
    }
    const deployBits = [meta.branch, meta.commitSha ? meta.commitSha.slice(0, 7) : '', meta.deployMode].filter(Boolean);
    if (deployBits.length) lines.push(`- 部署：${deployBits.join(' · ')}`);
    if (deeplink) lines.push(`- 报告：[在 CDS 查看](${deeplink})${shareLink ? ` · [公开链接](${shareLink})` : ''}`);
    lines.push('');
    lines.push('<sub>由 CDS 验收中心回写</sub>');
    const body = lines.join('\n');

    const result: { commentUrl?: string; checkRun?: { id: number; htmlUrl: string }; warnings: string[] } = { warnings: [] };
    // 1) PR 评论（主路径）。
    try {
      const c = await deps.githubApp.createIssueComment(installationId, owner, repo, meta.prNumber, body);
      result.commentUrl = c.htmlUrl;
    } catch (e) {
      result.warnings.push(`PR 评论失败：${(e as Error).message.slice(0, 200)}`);
    }
    // 2) check-run（差异化：PR Checks 面板出现「验收绿/红」）。需要 commitSha。
    if (meta.commitSha) {
      try {
        const cr = await deps.githubApp.createCheckRun(installationId, owner, repo, {
          name: 'CDS 验收',
          headSha: meta.commitSha,
          status: 'completed',
          conclusion: VERDICT_CONCLUSION[effVerdict],
          detailsUrl: deeplink || undefined,
          externalId: meta.id,
          completedAt: new Date().toISOString(),
          output: { title: `CDS 验收：${vCn}`, summary: `${meta.title}${meta.tier ? `（${meta.tier}）` : ''}` },
        });
        result.checkRun = cr;
      } catch (e) {
        result.warnings.push(`check-run 创建失败：${(e as Error).message.slice(0, 200)}`);
      }
    } else {
      result.warnings.push('报告无 commitSha，跳过 check-run（仅发 PR 评论）');
    }

    if (!result.commentUrl && !result.checkRun) {
      return res.status(502).json({ error: 'push_failed', message: '回写 PR 失败', warnings: result.warnings });
    }
    return res.json({ ok: true, prNumber: meta.prNumber, repo: repoFull, ...result });
  });

  // PATCH /api/reports/:id — rename and/or replace content.
  router.patch('/reports/:id', jsonParser, textParser, async (req: Request, res: Response) => {
    try {
    const existing = stateService.getAcceptanceReport(req.params.id);
    if (!existing) return res.status(404).json({ error: 'not_found', message: '报告不存在' });
    const mismatch = reportAccessDenied(req, existing.projectId);
    if (mismatch) return res.status(mismatch.status).json(mismatch.body);
    const body = (req.body && typeof req.body === 'object' && !Buffer.isBuffer(req.body))
      ? (req.body as Record<string, unknown>)
      : {};
    const title = typeof body.title === 'string' ? body.title.trim() : undefined;
    const content = typeof body.content === 'string' ? body.content : undefined;
    const hasFormat = Object.prototype.hasOwnProperty.call(body, 'format');
    const format = hasFormat && typeof body.format === 'string'
      ? inferFormat(body.format, undefined, undefined)
      : undefined;
    if (hasFormat && !format) {
      return res.status(400).json({ error: 'unknown_format', message: 'format 仅支持 html 或 md' });
    }
    // 验收元数据可单独 PATCH（看板改判定 / E4 回写后补 prNumber 等）。
    // hasOwnProperty 区分「显式传 null 清空」与「缺省不动」。
    const metaUpdates: Parameters<typeof stateService.updateAcceptanceReport>[1] = {};
    if (Object.prototype.hasOwnProperty.call(body, 'verdict')) metaUpdates.verdict = normVerdict(body.verdict);
    if (Object.prototype.hasOwnProperty.call(body, 'tier')) metaUpdates.tier = normShort(body.tier, 80);
    if (Object.prototype.hasOwnProperty.call(body, 'defectCounts')) metaUpdates.defectCounts = normDefectCounts(body.defectCounts);
    if (Object.prototype.hasOwnProperty.call(body, 'commitSha')) metaUpdates.commitSha = normShort(body.commitSha, 64);
    if (Object.prototype.hasOwnProperty.call(body, 'branch')) metaUpdates.branch = normShort(body.branch);
    if (Object.prototype.hasOwnProperty.call(body, 'prNumber')) metaUpdates.prNumber = normPrNumber(body.prNumber);
    if (Object.prototype.hasOwnProperty.call(body, 'deployMode')) metaUpdates.deployMode = normShort(body.deployMode, 40);
    if (Object.prototype.hasOwnProperty.call(body, 'sourceId')) metaUpdates.sourceId = normShort(body.sourceId, 120);
    if (Object.prototype.hasOwnProperty.call(body, 'sourcePath')) metaUpdates.sourcePath = normShort(body.sourcePath, 240);
    if (Object.prototype.hasOwnProperty.call(body, 'contentHash')) metaUpdates.contentHash = normShort(body.contentHash, 120);
    if (Object.prototype.hasOwnProperty.call(body, 'publishedAt')) metaUpdates.publishedAt = normShort(body.publishedAt, 80);
    if (Object.prototype.hasOwnProperty.call(body, 'classification')) {
      try {
        metaUpdates.classification = parseReportClassification(body.classification);
        if (existing.branchId) metaUpdates.classification.environments = ['preview'];
      } catch (error) {
        return res.status(400).json({ error: 'invalid_classification', message: (error as Error).message });
      }
    }
    if (existing.monitorEvent && (content !== undefined || Object.keys(metaUpdates).length > 0)) {
      return res.status(409).json({ error: 'monitor_snapshot_readonly', message: '监控事件事实由监控记录追加，不能改写历史' });
    }
    if (taskOwnedReport(stateService, metaUpdates.sourceId)) {
      return res.status(409).json({ error: 'task_report_association_readonly', message: '任务报告请从执行任务生成并归档，不能通过修改报告来源关联' });
    }
    const hasMeta = Object.keys(metaUpdates).length > 0;
    // folderId: 字符串=移入该文件夹；null / 'none' / '' = 移出文件夹；缺省=不改动。
    const hasFolder = Object.prototype.hasOwnProperty.call(body, 'folderId');
    if ((boundTaskReport(stateService, existing.id) || taskOwnedReport(stateService, existing.sourceId)) && (title !== undefined || content !== undefined || hasFormat || hasMeta)) {
      return res.status(409).json({ error: 'immutable_task_report', message: '已绑定的任务报告不可修改，请创建新一轮验收保留历史' });
    }
    if (title === undefined && content === undefined && !hasFormat && !hasFolder && !hasMeta) {
      return res.status(400).json({ error: 'nothing_to_update', message: '没有可更新的字段' });
    }
    // 空正文与创建路由同一口径：那边拒，这边也拒。
    // 放行的话，配了对象存储的实例上会走成「put 收不下空正文 → objectKey 被清掉 →
    // 标成 local」——元数据还在、正文只剩一个空的本地文件，容器一重建就是又一条
    // 点不开的幽灵记录，而接口回的是 200（Codex review 抓到）。
    if (content !== undefined && !String(content).trim()) {
      return res.status(400).json({ error: 'missing_content', message: '报告内容为空（请粘贴内容或上传文件）' });
    }
    if (content !== undefined && exceedsCap(content)) {
      return res.status(413).json({ error: 'content_too_large', message: `报告内容超过上限（${MAX_CONTENT_BYTES / 1024 / 1024}MB）` });
    }
    // 先校验 folder 再改内容（Codex P2）：否则非法/跨项目 folderId 会在内容已落盘后才回 400，
    // 调用方看到失败却已被部分修改，重试或「以为被拒」的编辑都会污染数据。校验口径与
    // setReportFolder 一致（存在 + 同项目作用域），通过后才执行内容更新与移动。
    const nextFolder = hasFolder
      ? (typeof body.folderId === 'string' && body.folderId && body.folderId !== 'none' ? body.folderId : null)
      : undefined;
    if (nextFolder) {
      const folder = stateService.getReportFolder(nextFolder);
      if (!folder || (folder.projectId || null) !== (existing.projectId || null)) {
        return res.status(400).json({ error: 'invalid_folder', message: '目标文件夹不存在或与报告项目不一致' });
      }
    }
    const effectiveFormat = format ?? existing.format;
    const effectiveContentRaw = content !== undefined
      ? content
      : await stateService.readAcceptanceReportContentAsync(existing.id);
    const templateGate = validateAcceptanceHtmlTemplate({
      title: title ?? existing.title,
      format: effectiveFormat,
      content: effectiveContentRaw,
      verdict: Object.prototype.hasOwnProperty.call(metaUpdates, 'verdict') ? metaUpdates.verdict ?? null : existing.verdict ?? null,
      tier: Object.prototype.hasOwnProperty.call(metaUpdates, 'tier') ? metaUpdates.tier ?? null : existing.tier ?? null,
    });
    if (!templateGate.ok) {
      return res.status(422).json({
        error: 'acceptance_html_template_required',
        message: templateGate.message,
      });
    }
    const effectiveContent = content !== undefined
      ? (await normalizeInlineImages(content, publicBaseFromReq(req), stateService)).content
      : effectiveContentRaw;
    let updated = existing;
    if (title !== undefined || content !== undefined || hasFormat || hasMeta) {
      updated = (await stateService.updateAcceptanceReportAsync(req.params.id, {
        title,
        content: content !== undefined ? effectiveContent : undefined,
        format,
        ...metaUpdates,
      })) ?? existing;
    }
    if (hasFolder) {
      const moved = stateService.setReportFolder(req.params.id, nextFolder ?? null);
      if (!moved) return res.status(400).json({ error: 'invalid_folder', message: '目标文件夹不存在或与报告项目不一致' });
      updated = moved;
    }
    return res.json({ report: updated });
    } catch (err) {
      return res.status(500).json({ error: 'internal', message: (err as Error).message });
    }
  });

  // DELETE /api/reports/:id — remove metadata + content file.
  router.delete('/reports/:id', (req: Request, res: Response) => {
    const meta = stateService.getAcceptanceReport(req.params.id);
    if (!meta) return res.status(404).json({ error: 'not_found', message: '报告不存在' });
    const mismatch = reportAccessDenied(req, meta.projectId);
    if (mismatch) return res.status(mismatch.status).json(mismatch.body);
    if (boundTaskReport(stateService, meta.id) || taskOwnedReport(stateService, meta.sourceId)) {
      return res.status(409).json({ error: 'immutable_task_report', message: '任务报告不可删除，请创建新一轮验收保留历史' });
    }
    const removed = stateService.deleteAcceptanceReport(req.params.id);
    if (!removed) return res.status(404).json({ error: 'not_found', message: '报告不存在' });
    return res.json({ success: true });
  });

  // ── 验收报告文件夹（项目级分类）─────────────────────────────────────────
  // 项目级 key 只能管自己项目的文件夹（沿用 reportAccessDenied 的作用域口径）；
  // cookie / bootstrap（人类 owner）可管全部，含全局（CDS 自身）文件夹。

  // GET /api/report-folders?projectId= — 列出文件夹。
  // 语义与 GET /api/reports 对齐：缺省 projectId = 全部项目（供全局视图「按项目分组」展示
  // 各项目的文件夹树，否则只回 CDS 自身的文件夹、项目分组永远只有一组）；显式 projectId =
  // 仅该项目；项目级 key 一律锁到自己项目。
  router.get('/report-folders', (req: Request, res: Response) => {
    const key = projectKeyOf(req);
    if (key) return res.json({ folders: stateService.listReportFolders(key.projectId) });
    const raw = typeof req.query.projectId === 'string' && req.query.projectId ? req.query.projectId : undefined;
    // slug → 真实项目 id 规范化（同 GET /api/reports，否则传 slug 命中空集，Cursor Bugbot Medium）。
    const projectId = raw ? stateService.getProject(raw)?.id ?? raw : undefined;
    return res.json({ folders: stateService.listReportFolders(projectId) });
  });

  // POST /api/report-folders — 新建文件夹 { name, projectId?, parentId? }。
  // parentId 支持嵌套（项目 = 根，技能自取多层子文件夹）；父必须同项目，否则视为根级。
  router.post('/report-folders', jsonParser, (req: Request, res: Response) => {
    const body = (req.body && typeof req.body === 'object' && !Buffer.isBuffer(req.body))
      ? (req.body as Record<string, unknown>) : {};
    const name = typeof body.name === 'string' ? body.name.trim() : '';
    if (!name) return res.status(400).json({ error: 'missing_name', message: '请填写文件夹名称' });
    let projectId = typeof body.projectId === 'string' && body.projectId ? body.projectId : null;
    const key = projectKeyOf(req);
    if (key) projectId = key.projectId;
    // 校验项目存在（null=全局，允许）。
    if (projectId && !stateService.getProject(projectId)) {
      return res.status(400).json({ error: 'unknown_project', message: '关联项目不存在' });
    }
    const parentId = typeof body.parentId === 'string' && body.parentId ? body.parentId : null;
    const folder = stateService.createReportFolder({ name, projectId, parentId });
    return res.status(201).json({ folder });
  });

  // PATCH /api/report-folders/:id — 重命名 { name }。
  router.patch('/report-folders/:id', jsonParser, (req: Request, res: Response) => {
    const folder = stateService.getReportFolder(req.params.id);
    if (!folder) return res.status(404).json({ error: 'not_found', message: '文件夹不存在' });
    const mismatch = reportAccessDenied(req, folder.projectId);
    if (mismatch) return res.status(mismatch.status).json(mismatch.body);
    const body = (req.body && typeof req.body === 'object' && !Buffer.isBuffer(req.body))
      ? (req.body as Record<string, unknown>) : {};
    const name = typeof body.name === 'string' ? body.name.trim() : '';
    if (!name) return res.status(400).json({ error: 'missing_name', message: '请填写文件夹名称' });
    return res.json({ folder: stateService.renameReportFolder(req.params.id, name) });
  });

  // DELETE /api/report-folders/:id — 删除文件夹（内部报告改为未归类，不删内容）。
  router.delete('/report-folders/:id', (req: Request, res: Response) => {
    const folder = stateService.getReportFolder(req.params.id);
    if (!folder) return res.status(404).json({ error: 'not_found', message: '文件夹不存在' });
    const mismatch = reportAccessDenied(req, folder.projectId);
    if (mismatch) return res.status(mismatch.status).json(mismatch.body);
    stateService.deleteReportFolder(req.params.id);
    return res.json({ success: true });
  });

  return router;
}

/**
 * E6 公开分享路由（**不经登录网关**，由 token 本身鉴权）。挂在顶层 `/r`，
 * 服务端在 server.ts 的认证白名单里放行 `/r/`。token 不可枚举（128-bit 随机），
 * 撤销即 404。内容仍走 sandbox CSP（唯一 origin，禁 same-origin），与 `/raw` 同源安全模型。
 */
export function createPublicReportShareRouter(deps: ReportsRouterDeps): Router {
  const router = Router();
  const { stateService } = deps;

  router.get('/:token', async (req: Request, res: Response) => {
    try {
      const meta = stateService.getReportByShareToken(req.params.token);
      if (!meta || !meta.shareToken) {
        // 不区分「token 错」与「已撤销」，统一 404，避免 token 探测。
        return res.status(404).type('text/plain; charset=utf-8').send('链接不存在或已失效');
      }
      const content = await stateService.readAcceptanceReportContentAsync(meta.id);
      if (content === undefined) {
        return res.status(404).type('text/plain; charset=utf-8').send('报告内容文件已丢失');
      }
      return sendReportContent(res, meta.format, content);
    } catch {
      return res.status(500).type('text/plain; charset=utf-8').send('服务内部错误');
    }
  });

  return router;
}
