/**
 * GitHubAppClient — talks to GitHub as a GitHub App (not an OAuth App).
 *
 * Unlike the existing GitHubOAuthClient (Device Flow for a single user),
 * this client mints short-lived installation access tokens so the server
 * can:
 *   1. Verify incoming webhook HMAC signatures
 *   2. Post / update "check runs" on commits — the panel Railway shows
 *      in PRs under "Some checks were not successful" / "✅ Success"
 *   3. List installations (repos the App has been granted access to)
 *
 * Zero new dependencies: JWT RS256 uses Node's built-in `crypto`, and
 * HTTP calls use the global `fetch` already used elsewhere in CDS.
 *
 * Design notes:
 * - Installation tokens last 1h. We cache them in-memory keyed by
 *   installationId and re-mint when <60s remaining. Lost on restart —
 *   acceptable because mint cost is ~1 HTTPS call.
 * - All API calls are isolated behind the instance so tests can inject
 *   a `fetchImpl`, same pattern as GitHubOAuthClient.
 */

import { createSign, createHmac, timingSafeEqual } from 'node:crypto';

/** Minimal subset of the fetch API we rely on. Mirrors GitHubOAuthClient. */
export type FetchLike = (url: string, init?: {
  method?: string;
  headers?: Record<string, string>;
  body?: string;
  signal?: AbortSignal;
  redirect?: 'error';
}) => Promise<{
  ok: boolean;
  status: number;
  statusText: string;
  headers?: { get(name: string): string | null };
  json: () => Promise<any>;
  text: () => Promise<string>;
}>;

export interface GitHubAppClientOptions {
  /** Numeric GitHub App id (string so leading zeros survive env parsing). */
  appId: string;
  /** PEM-encoded RSA private key — real newlines, not `\n` escapes. */
  privateKey: string;
  /** Lowercase App slug — optional, only for the install URL helper. */
  appSlug?: string;
  /** Injection point for tests. Defaults to the global `fetch`. */
  fetchImpl?: FetchLike;
  /**
   * Clock skew tolerance when verifying JWT-issued-at fields during tests.
   * Production code pins to the system clock.
   */
  clockSkewSec?: number;
}

export interface CheckRunCreatePayload {
  /** Display name, e.g. "CDS Deploy". Required. */
  name: string;
  /** Commit SHA the check belongs to. Required. */
  headSha: string;
  /** Lifecycle — defaults to 'in_progress' when omitted. */
  status?: 'queued' | 'in_progress' | 'completed';
  /** Set only with status='completed'. Defaults to 'success'. */
  conclusion?: 'success' | 'failure' | 'neutral' | 'cancelled' | 'skipped' | 'timed_out' | 'action_required';
  /** URL GitHub links to from the "Details" button. */
  detailsUrl?: string;
  /** ISO timestamp for started_at. Defaults to now. */
  startedAt?: string;
  /** ISO timestamp for completed_at. Only with status='completed'. */
  completedAt?: string;
  /** Free-form correlation id — CDS uses the branch id. */
  externalId?: string;
  output?: { title: string; summary: string };
}

export interface CheckRunUpdatePayload {
  status?: 'queued' | 'in_progress' | 'completed';
  conclusion?: 'success' | 'failure' | 'neutral' | 'cancelled' | 'skipped' | 'timed_out' | 'action_required';
  detailsUrl?: string;
  completedAt?: string;
  output?: {
    title: string;
    summary: string;
    /**
     * Optional markdown body shown under "Show more" in GitHub's check-run
     * panel. Useful for embedding deploy log tails on failure. Capped at
     * 65535 chars by GitHub; callers should trim before passing.
     */
    text?: string;
  };
}

export interface InstallationSummary {
  id: number;
  account: {
    login: string;
    type: string;
    avatarUrl: string | null;
  };
  targetType: string;
  repositorySelection: 'all' | 'selected';
}

export interface InstallationRepoSummary {
  id: number;
  name: string;
  fullName: string;
  private: boolean;
  defaultBranch: string | null;
  htmlUrl: string;
}

interface TokenCacheEntry {
  token: string;
  /** Epoch milliseconds when this token is no longer safe to use. */
  expiresAtMs: number;
}

export class GitHubAppError extends Error {
  constructor(public code: string, message: string, public status?: number) {
    super(message);
    this.name = 'GitHubAppError';
  }
}

/** 只记录响应的有限特征。补丁、提交正文、文件名、作者和认证头不进入日志。 */
interface BranchHeadAudit {
  startedAt: string;
  durationMs: number;
  timeoutMs: number;
  received: boolean;
  parsed: boolean;
  contentType?: string;
  contentLength?: number;
  invalidField?: string;
  invalidValue?: string;
  fileCount?: number;
}

function fieldShape(value: unknown): string {
  if (value === undefined) return 'missing';
  if (value === null) return 'null';
  if (Array.isArray(value)) return 'array:' + value.length;
  if (typeof value !== 'string') return typeof value;
  if (!value) return 'empty';
  return (value.trim() ? 'string:' : 'blank:') + value.length;
}

export type BranchHeadResult = { upstreamId?: string; audit: BranchHeadAudit } & (
  | { ok: true; status: number; sha: string; parent: string; message: string; paths: string[] }
  | { ok: false; reason: 'installation' | 'timeout' | 'network' | 'http' | 'invalid-json' | 'incomplete'; status?: number; upstreamError?: string }
);

export class GitHubAppClient {
  private readonly appId: string;
  private readonly privateKey: string;
  readonly appSlug: string | undefined;
  private readonly fetchImpl: FetchLike;
  private readonly tokenCache = new Map<number, TokenCacheEntry>();

  constructor(opts: GitHubAppClientOptions) {
    this.appId = opts.appId;
    this.privateKey = opts.privateKey;
    this.appSlug = opts.appSlug;
    this.fetchImpl = opts.fetchImpl || (globalThis.fetch as unknown as FetchLike);
  }

  /**
   * Sign a fresh App JWT. Valid for ≤10 minutes per GitHub's spec; we use
   * 9 minutes to stay under the limit with clock skew.
   *
   * The `iat` is backdated 30s to tolerate clock drift on the GitHub side
   * (documented workaround in GitHub's own examples).
   */
  generateAppJwt(nowSec = Math.floor(Date.now() / 1000)): string {
    const header = { alg: 'RS256', typ: 'JWT' };
    const payload = {
      iat: nowSec - 30,
      exp: nowSec + 9 * 60,
      iss: this.appId,
    };
    const headerB64 = base64urlJson(header);
    const payloadB64 = base64urlJson(payload);
    const signingInput = `${headerB64}.${payloadB64}`;
    const signer = createSign('RSA-SHA256');
    signer.update(signingInput);
    signer.end();
    const signature = signer.sign(this.privateKey);
    const signatureB64 = base64url(signature);
    return `${signingInput}.${signatureB64}`;
  }

  /**
   * Mint (or reuse a cached) installation access token. Tokens live an hour
   * on GitHub's side; we refresh when <60s remain.
   */
  async getInstallationToken(installationId: number, signal?: AbortSignal): Promise<string> {
    const cached = this.tokenCache.get(installationId);
    if (cached && cached.expiresAtMs - Date.now() > 60_000) {
      return cached.token;
    }
    const jwt = this.generateAppJwt();
    const res = await this.fetchImpl(
      `https://api.github.com/app/installations/${installationId}/access_tokens`,
      {
        method: 'POST',
        ...(signal && { signal, redirect: 'error' as const }),
        headers: {
          Authorization: `Bearer ${jwt}`,
          Accept: 'application/vnd.github+json',
          'X-GitHub-Api-Version': '2022-11-28',
          'User-Agent': 'CDS-GitHubApp/1.0',
        },
      },
    );
    if (!res.ok) {
      const text = await res.text().catch(() => '');
      throw new GitHubAppError(
        'installation_token_failed',
        `Failed to mint installation token (HTTP ${res.status}): ${text.slice(0, 200)}`,
        res.status,
      );
    }
    const body = (await res.json()) as { token: string; expires_at: string };
    const entry: TokenCacheEntry = {
      token: body.token,
      expiresAtMs: new Date(body.expires_at).getTime(),
    };
    this.tokenCache.set(installationId, entry);
    return entry.token;
  }

  /** Drop a cached token — call after a 401 so the next request re-mints. */
  invalidateTokenCache(installationId: number): void {
    this.tokenCache.delete(installationId);
  }

  /**
   * Create a check run on a commit. Returns the numeric id so the caller
   * can PATCH it later via `updateCheckRun`.
   *
   * Errors here don't crash the deploy — the caller treats them as "best
   * effort" so a CDS outage of GitHub connectivity doesn't block a deploy.
   */
  async createCheckRun(
    installationId: number,
    owner: string,
    repo: string,
    payload: CheckRunCreatePayload,
  ): Promise<{ id: number; htmlUrl: string }> {
    const token = await this.getInstallationToken(installationId);
    const body: Record<string, unknown> = {
      name: payload.name,
      head_sha: payload.headSha,
      status: payload.status || 'in_progress',
    };
    if (payload.conclusion) body.conclusion = payload.conclusion;
    if (payload.detailsUrl) body.details_url = payload.detailsUrl;
    if (payload.startedAt) body.started_at = payload.startedAt;
    if (payload.completedAt) body.completed_at = payload.completedAt;
    if (payload.externalId) body.external_id = payload.externalId;
    if (payload.output) body.output = payload.output;

    const url = `https://api.github.com/repos/${owner}/${repo}/check-runs`;
    const res = await this.fetchImpl(url, {
      method: 'POST',
      headers: {
        Authorization: `token ${token}`,
        Accept: 'application/vnd.github+json',
        'X-GitHub-Api-Version': '2022-11-28',
        'User-Agent': 'CDS-GitHubApp/1.0',
        'Content-Type': 'application/json',
      },
      body: JSON.stringify(body),
    });
    if (!res.ok) {
      const text = await res.text().catch(() => '');
      throw new GitHubAppError(
        'create_check_run_failed',
        `POST /check-runs failed (HTTP ${res.status}): ${text.slice(0, 300)}`,
        res.status,
      );
    }
    const json = (await res.json()) as { id: number; html_url: string };
    return { id: json.id, htmlUrl: json.html_url };
  }

  /**
   * Patch an existing check run. Typically used to move from 'in_progress'
   * to 'completed' with a conclusion + summary.
   */
  async updateCheckRun(
    installationId: number,
    owner: string,
    repo: string,
    checkRunId: number,
    payload: CheckRunUpdatePayload,
  ): Promise<void> {
    const token = await this.getInstallationToken(installationId);
    const body: Record<string, unknown> = {};
    if (payload.status) body.status = payload.status;
    if (payload.conclusion) body.conclusion = payload.conclusion;
    if (payload.detailsUrl) body.details_url = payload.detailsUrl;
    if (payload.completedAt) body.completed_at = payload.completedAt;
    if (payload.output) body.output = payload.output;

    const url = `https://api.github.com/repos/${owner}/${repo}/check-runs/${checkRunId}`;
    const res = await this.fetchImpl(url, {
      method: 'PATCH',
      headers: {
        Authorization: `token ${token}`,
        Accept: 'application/vnd.github+json',
        'X-GitHub-Api-Version': '2022-11-28',
        'User-Agent': 'CDS-GitHubApp/1.0',
        'Content-Type': 'application/json',
      },
      body: JSON.stringify(body),
    });
    if (!res.ok) {
      const text = await res.text().catch(() => '');
      throw new GitHubAppError(
        'update_check_run_failed',
        `PATCH /check-runs/${checkRunId} failed (HTTP ${res.status}): ${text.slice(0, 300)}`,
        res.status,
      );
    }
  }

  /**
   * Post a comment to a PR (or issue). PR comments go through the issues
   * API — `POST /repos/:owner/:repo/issues/:number/comments`. Used for
   * the Railway-style "preview URL on PR open" bot comment.
   *
   * Returns the comment id + HTML url so callers can cache it and edit
   * later (e.g. update the preview URL when the slug changes).
   */
  async createIssueComment(
    installationId: number,
    owner: string,
    repo: string,
    issueNumber: number,
    body: string,
  ): Promise<{ id: number; htmlUrl: string }> {
    const token = await this.getInstallationToken(installationId);
    const res = await this.fetchImpl(
      `https://api.github.com/repos/${owner}/${repo}/issues/${issueNumber}/comments`,
      {
        method: 'POST',
        headers: {
          Authorization: `token ${token}`,
          Accept: 'application/vnd.github+json',
          'X-GitHub-Api-Version': '2022-11-28',
          'User-Agent': 'CDS-GitHubApp/1.0',
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ body }),
      },
    );
    if (!res.ok) {
      const text = await res.text().catch(() => '');
      throw new GitHubAppError(
        'create_comment_failed',
        `POST /issues/${issueNumber}/comments failed (HTTP ${res.status}): ${text.slice(0, 300)}`,
        res.status,
      );
    }
    const json = (await res.json()) as { id: number; html_url: string };
    return { id: json.id, htmlUrl: json.html_url };
  }

  /**
   * Update an existing issue/PR comment. Used to refresh the preview-URL
   * bot comment when a subsequent push changes the preview state.
   */
  async updateIssueComment(
    installationId: number,
    owner: string,
    repo: string,
    commentId: number,
    body: string,
  ): Promise<void> {
    const token = await this.getInstallationToken(installationId);
    const res = await this.fetchImpl(
      `https://api.github.com/repos/${owner}/${repo}/issues/comments/${commentId}`,
      {
        method: 'PATCH',
        headers: {
          Authorization: `token ${token}`,
          Accept: 'application/vnd.github+json',
          'X-GitHub-Api-Version': '2022-11-28',
          'User-Agent': 'CDS-GitHubApp/1.0',
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ body }),
      },
    );
    if (!res.ok) {
      const text = await res.text().catch(() => '');
      throw new GitHubAppError(
        'update_comment_failed',
        `PATCH /issues/comments/${commentId} failed (HTTP ${res.status}): ${text.slice(0, 300)}`,
        res.status,
      );
    }
  }

  /**
   * 查询仓库指定 ref 下某文件是否存在（GET /contents，200=exists / 404=missing /
   * 其他或网络异常=unknown）。极速版入口校验用：push 进 waiting 前确认
   * `.github/workflows/branch-image.yml` 真的存在，缺文件的仓库 CI 完成事件
   * 永远不会来，不该让分支苦等 15 分钟看门狗（https://github.com/inernoro/prd_agent/blob/853023509128fb785541408fd88591db860ce9bf/doc/debt.cds.md「CDS 过期分支预览页」 #7）。
   * unknown 一律由调用方 fail-open（照旧 waiting，看门狗兜底），本方法不抛错。
   */
  async workflowFileExists(
    installationId: number,
    owner: string,
    repo: string,
    ref: string,
    filePath = '.github/workflows/branch-image.yml',
  ): Promise<'exists' | 'missing' | 'unknown'> {
    try {
      const token = await this.getInstallationToken(installationId);
      const res = await this.fetchImpl(
        `https://api.github.com/repos/${owner}/${repo}/contents/${filePath}?ref=${encodeURIComponent(ref)}`,
        {
          method: 'GET',
          headers: {
            Authorization: `token ${token}`,
            Accept: 'application/vnd.github+json',
            'X-GitHub-Api-Version': '2022-11-28',
            'User-Agent': 'CDS-GitHubApp/1.0',
          },
        },
      );
      if (res.ok) return 'exists';
      if (res.status === 404) return 'missing';
      return 'unknown';
    } catch {
      return 'unknown';
    }
  }

  /** 用完整的 heads 引用查询，不能以回执给出的 SHA 查询自身，也不能误读同名 tag。 */
  async readBranchHead(installationId: number, repository: string, branch: string): Promise<BranchHeadResult> {
    const start = Date.now();
    const audit: BranchHeadAudit = {
      startedAt: new Date(start).toISOString(), durationMs: 0, timeoutMs: 4000, received: false, parsed: false,
    };
    const signal = AbortSignal.timeout(audit.timeoutMs);
    let status: number | undefined;
    let upstreamId: string | undefined;
    let stage: 'installation' | 'network' | 'invalid-json' = 'installation';
    try {
      const token = await this.getInstallationToken(installationId, signal);
      stage = 'network';
      const ref = encodeURIComponent('refs/heads/' + branch);
      const response = await this.fetchImpl(
        `https://api.github.com/repos/${repository}/commits/${ref}?per_page=100`,
        {
          method: 'GET', signal, redirect: 'error',
          headers: {
            Authorization: `Bearer ${token}`, Accept: 'application/vnd.github+json',
            'X-GitHub-Api-Version': '2022-11-28', 'User-Agent': 'CDS-GitHubApp/1.0',
          },
        },
      );
      status = response.status;
      audit.received = true;
      const contentType = response.headers?.get('content-type')?.split(';')[0].toLowerCase();
      audit.contentType = !contentType ? 'missing' : ['application/json', 'text/plain', 'text/html'].includes(contentType) ? contentType : 'other';
      const length = response.headers?.get('content-length');
      if (length && /^\d{1,12}$/.test(length)) audit.contentLength = Number(length);
      const requestId = response.headers?.get('x-github-request-id');
      if (requestId && /^[a-z0-9:-]{1,96}$/i.test(requestId)) upstreamId = requestId;
      stage = 'invalid-json';
      const head = await response.json();
      audit.parsed = true;
      if (!response.ok) {
        // 不回显任意错误文本、仓库路径或凭据。仅记录 GitHub 的标准原因与请求编号。
        const upstreamError = ['Not Found', 'Bad credentials', 'Resource not accessible by integration',
          'Validation Failed', 'API rate limit exceeded'].find(message => message === head?.message) ?? 'other';
        return { ok: false, status, upstreamId, audit, reason: 'http', upstreamError };
      }
      // 只核对增量明确的一步提交。满页可能还有下一页，不能据此决定项目范围。
      const incomplete = (field: string, value: unknown): BranchHeadResult => {
        audit.invalidField = field;
        audit.invalidValue = fieldShape(value);
        return { ok: false, reason: 'incomplete', status, upstreamId, audit };
      };
      const validSha = (s: unknown) => typeof s === 'string' && /^[a-f0-9]{40}$/.test(s);
      if (!validSha(head?.sha)) return incomplete('sha', head?.sha);
      if (!Array.isArray(head.parents) || head.parents.length !== 1) return incomplete('parents', head.parents);
      if (!validSha(head.parents[0]?.sha)) return incomplete('parents.sha', head.parents[0]?.sha);
      if (typeof head.commit?.message !== 'string') return incomplete('commit.message', head.commit?.message);
      if (!Array.isArray(head.files) || !head.files.length || head.files.length >= 100) return incomplete('files', head.files);
      audit.fileCount = head.files.length;
      const paths = new Set<string>();
      for (const file of head.files) {
        if (typeof file?.filename !== 'string' || !file.filename.trim()) return incomplete('files.filename', file?.filename);
        paths.add(file.filename);
        if (file.status === 'renamed') {
          if (typeof file.previous_filename !== 'string' || !file.previous_filename.trim()) {
            return incomplete('files.previous_filename', file.previous_filename);
          }
          paths.add(file.previous_filename);
        }
      }
      return { ok: true, status, upstreamId, audit, sha: head.sha, parent: head.parents[0].sha, message: head.commit.message, paths: [...paths] };
    } catch (error) {
      if (error instanceof GitHubAppError) status = error.status;
      const timedOut = signal.aborted || (error instanceof Error && error.name === 'TimeoutError');
      return { ok: false, status, upstreamId, audit, reason: timedOut ? 'timeout' : stage };
    } finally {
      audit.durationMs = Math.max(0, Date.now() - start);
    }
  }

  /**
   * List every installation of this App. Used by the Settings UI so the
   * operator can associate a project with one of the App's install
   * targets (their user or org).
   */
  async listInstallations(): Promise<InstallationSummary[]> {
    const jwt = this.generateAppJwt();
    const res = await this.fetchImpl('https://api.github.com/app/installations?per_page=100', {
      method: 'GET',
      headers: {
        Authorization: `Bearer ${jwt}`,
        Accept: 'application/vnd.github+json',
        'X-GitHub-Api-Version': '2022-11-28',
        'User-Agent': 'CDS-GitHubApp/1.0',
      },
    });
    if (!res.ok) {
      const text = await res.text().catch(() => '');
      throw new GitHubAppError(
        'list_installations_failed',
        `GET /app/installations failed (HTTP ${res.status}): ${text.slice(0, 200)}`,
        res.status,
      );
    }
    const json = (await res.json()) as Array<{
      id: number;
      account: { login: string; type: string; avatar_url: string } | null;
      target_type: string;
      repository_selection: 'all' | 'selected';
    }>;
    return json.map((inst) => ({
      id: inst.id,
      account: {
        login: inst.account?.login || '(unknown)',
        type: inst.account?.type || 'Unknown',
        avatarUrl: inst.account?.avatar_url || null,
      },
      targetType: inst.target_type,
      repositorySelection: inst.repository_selection,
    }));
  }

  /**
   * List repos accessible to a particular installation. Called after the
   * user picks an installation so we can show them the repos available
   * for linking to a CDS project.
   */
  async listInstallationRepos(installationId: number): Promise<InstallationRepoSummary[]> {
    const token = await this.getInstallationToken(installationId);
    const res = await this.fetchImpl(
      'https://api.github.com/installation/repositories?per_page=100',
      {
        method: 'GET',
        headers: {
          Authorization: `token ${token}`,
          Accept: 'application/vnd.github+json',
          'X-GitHub-Api-Version': '2022-11-28',
          'User-Agent': 'CDS-GitHubApp/1.0',
        },
      },
    );
    if (!res.ok) {
      const text = await res.text().catch(() => '');
      throw new GitHubAppError(
        'list_repos_failed',
        `GET /installation/repositories failed (HTTP ${res.status}): ${text.slice(0, 200)}`,
        res.status,
      );
    }
    const json = (await res.json()) as {
      repositories: Array<{
        id: number;
        name: string;
        full_name: string;
        private: boolean;
        default_branch: string;
        html_url: string;
      }>;
    };
    return (json.repositories || []).map((r) => ({
      id: r.id,
      name: r.name,
      fullName: r.full_name,
      private: r.private,
      defaultBranch: r.default_branch || null,
      htmlUrl: r.html_url,
    }));
  }
}

/**
 * Verify a webhook signature. GitHub signs the raw request body with
 * `HMAC-SHA256(secret, body)` and sends the hex digest as
 * `X-Hub-Signature-256: sha256=<hex>`. Use a constant-time compare so
 * an attacker can't deduce the secret via timing attacks.
 *
 * Returns true on match, false on any kind of mismatch (including a
 * missing header or incorrect prefix). Does NOT throw — let the route
 * map `false` to a 401 so signature failures stay out of observability.
 */
export function verifyWebhookSignature(
  rawBody: Buffer,
  signatureHeader: string | undefined,
  secret: string,
): boolean {
  if (!signatureHeader || !signatureHeader.startsWith('sha256=')) return false;
  const providedHex = signatureHeader.slice('sha256='.length).trim();
  if (providedHex.length !== 64) return false;
  const hmac = createHmac('sha256', secret);
  hmac.update(rawBody);
  const expectedHex = hmac.digest('hex');
  // timingSafeEqual requires equal-length buffers.
  const expected = Buffer.from(expectedHex, 'hex');
  let provided: Buffer;
  try {
    provided = Buffer.from(providedHex, 'hex');
  } catch {
    return false;
  }
  if (provided.length !== expected.length) return false;
  return timingSafeEqual(provided, expected);
}

/** Build the install-URL an operator clicks to grant the App access. */
export function buildInstallUrl(appSlug: string | undefined, state?: string): string | null {
  if (!appSlug) return null;
  const base = `https://github.com/apps/${encodeURIComponent(appSlug)}/installations/new`;
  return state ? `${base}?state=${encodeURIComponent(state)}` : base;
}

function base64url(buf: Buffer): string {
  return buf
    .toString('base64')
    .replace(/=+$/, '')
    .replace(/\+/g, '-')
    .replace(/\//g, '_');
}

function base64urlJson(obj: unknown): string {
  return base64url(Buffer.from(JSON.stringify(obj), 'utf-8'));
}
