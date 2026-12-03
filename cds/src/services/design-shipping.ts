import type { DesignApplicationDeployment } from '../shared/design-control.js';
import type { GitHubAppClient } from './github-app-client.js';
import type { PullRequestMerge } from './pull-request-merges.js';
import { FULL_SHA } from './release-governance-git.js';
import { isSuccessfulReleaseRun } from './release-retention.js';
import type { ServerEventLogSink } from './server-event-log-store.js';
import { createExternalResponseAudit } from './standby-response-audit.js';
import type { StateService } from './state.js';

type Deployment = { commit: string; at?: string };
type RepositoryState = Pick<StateService, 'getProject'>;
type GitHubReadAccess = Pick<GitHubAppClient, 'getInstallationToken'>;
type PullRequestDeployment = { state: 'open' } | {
  state: 'merged'; mergedAt: string; included?: boolean; deployedAt?: string; deployments?: DesignApplicationDeployment[];
};
export type DesignShippingFacts = { installedAt?: string; pullRequests: Map<number, PullRequestDeployment> };

// The MAP production release publishes the Web application, API, gateway and design runtime.
// CDS upgrades its own instance. Desktop installers have their own release lifecycle.
const applications: ReadonlyArray<{ app: string; label: string; source?: 'instance' | 'production' }> = [
  { app: 'cds', label: 'CDS', source: 'instance' },
  { app: 'prd-admin', label: 'MAP 前端', source: 'production' },
  { app: 'prd-api', label: 'MAP 后端', source: 'production' },
  { app: 'llmgw', label: 'LLM 网关', source: 'production' },
  { app: 'design-runtime', label: '设计运行时', source: 'production' },
  { app: 'prd-desktop', label: '桌面端' },
];

export function createDesignShippingLookup(deps: {
  merges: (projectId: string, numbers: readonly number[]) => Promise<Map<number, PullRequestMerge>>;
  paths: (projectId: string, number: number, commit: string) => Promise<string[] | undefined>;
  cdsAt: (installed: string) => string | undefined;
  production: (projectId: string) => Deployment | undefined;
  applicationRoots?: (projectId: string) => string[];
  contains: (projectId: string, merge: string, deployed: string, mergedAt: string) => Promise<boolean | undefined>;
}) {
  return async (projectId: string, numbers: readonly number[], installed?: { commit: string }): Promise<DesignShippingFacts> => {
    const installedAt = installed && deps.cdsAt(installed.commit);
    let production: Deployment | undefined;
    let readProduction = false;
    const configured = new Set(deps.applicationRoots?.(projectId) ?? []);
    const projectApps = [...applications, ...[...configured].filter(root => !applications.some(row => row.app === root))
      .map(root => ({ app: root, label: root, source: undefined }))];
    const lookup = async (number: number, row: PullRequestMerge): Promise<[number, PullRequestDeployment]> => {
      if (row.state === 'open') return [number, row];
      const merge = { state: row.state, mergedAt: row.mergedAt };
      if (!row.commit || !FULL_SHA.test(row.commit)) return [number, merge];
      const commit = row.commit.toLowerCase();
      const paths = await deps.paths(projectId, number, commit).catch(() => undefined);
      const affected = projectApps.filter(application => paths?.some(file => file.startsWith(application.app + '/')));
      if (!affected.length) return [number, merge];

      if (!readProduction && affected.some(application => application.source === 'production')) {
        production = deps.production(projectId);
        readProduction = true;
      }
      const compared = new Map<string, Promise<boolean | undefined>>();
      const observations = await Promise.all(affected.map(async ({ app, label, source }) => {
        const deployment = source === 'instance' ? installed && { commit: installed.commit, at: installedAt }
          : source === 'production' ? production : undefined;
        let included: boolean | undefined;
        if (deployment && FULL_SHA.test(deployment.commit)) {
          const sha = deployment.commit.toLowerCase();
          let comparison = compared.get(sha);
          if (!comparison) {
            comparison = deps.contains(projectId, commit, sha, row.mergedAt).catch(() => undefined);
            compared.set(sha, comparison);
          }
          included = await comparison;
        }
        const state: DesignApplicationDeployment['state'] = included === undefined ? 'unknown' : included ? 'live' : 'pending';
        return { deployment: { app, label, state }, at: included ? deployment?.at : undefined };
      }));
      const deployments = observations.map(row => row.deployment);
      const included = deployments.some(row => row.state === 'pending') ? false
        : deployments.some(row => row.state === 'unknown') ? undefined : true;
      const times = observations.map(row => row.at).filter((value): value is string => Boolean(value));
      const deployedAt = included && times.length === deployments.length ? times.sort().at(-1) : undefined;
      return [number, { ...merge, deployments, ...(included === undefined ? {} : { included }), ...(deployedAt ? { deployedAt } : {}) }];
    };
    const rows = await deps.merges(projectId, numbers);
    return { pullRequests: new Map(await Promise.all([...rows].map(([number, row]) => lookup(number, row)))), ...(installedAt ? { installedAt } : {}) };
  };
}

/** The active canonical production target owns the verified project release, independent of CDS self-update. */
export function readDesignProductionRelease(state: Pick<StateService, 'getProject' | 'getReleaseTargets' | 'getReleaseRuns'>,
  projectId: string): Deployment | undefined {
  const repository = state.getProject(projectId)?.githubRepoFullName?.toLowerCase();
  const targets = state.getReleaseTargets(projectId).filter(target => target.projectId === projectId
    && target.isEnabled && target.isCanonical && target.environment === 'production'
    && (!target.projectIdentity || target.projectIdentity.projectId === projectId
      && (!target.projectIdentity.repository || target.projectIdentity.repository.toLowerCase() === repository)));
  if (targets.length !== 1) return undefined;
  const runs = state.getReleaseRuns({ projectId, targetId: targets[0].id });
  const latest = runs[0];
  const current = latest && isSuccessfulReleaseRun(latest) ? latest
    : latest?.autoRestoredAt ? runs.find(isSuccessfulReleaseRun) : undefined;
  if (!current || !FULL_SHA.test(current.commitSha) || current.artifact?.commitSha?.toLowerCase() !== current.commitSha.toLowerCase()) return undefined;
  return { commit: current.commitSha, at: latest?.autoRestoredAt ?? current.finishedAt };
}

function connectedRepository(state: RepositoryState, projectId: string) {
  const project = state.getProject(projectId), repository = project?.githubRepoFullName, installation = project?.githubInstallationId;
  return repository && installation && /^[\w.-]+\/[\w.-]+$/.test(repository) ? { repository, installation } : undefined;
}

function designGitHubReader(projectId: string, remoteProjectId: string, readToken: () => Promise<string>,
  fetchImpl: typeof fetch, sink?: ServerEventLogSink | null) {
  const audit = createExternalResponseAudit(sink, { projectId, remoteProjectId, policy: 'design-shipping', dryRun: true },
    { source: 'design-shipping', action: 'design.shipping.github-response', message: '稿件上线状态 GitHub 回读' });
  const timeoutMs = 5_000;
  const signal = AbortSignal.timeout(timeoutMs);
  let token: string | undefined;
  return async <T>(url: string, decode: (data: unknown, response: Response) => { value: T; snapshot: unknown } | undefined) => {
    audit.assertAvailable();
    const started = Date.now();
    let response: Response | undefined, text: string | undefined, json: unknown;
    let parseState = 'no-response', localDecision = 'token-unavailable';
    let result: ReturnType<typeof decode>;
    try {
      token ??= await readToken();
      localDecision = 'no-response';
      response = await fetchImpl(url, { headers: { Authorization: `Bearer ${token}`, Accept: 'application/vnd.github+json' },
        signal, redirect: 'error' });
      parseState = 'body-read-failed';
      localDecision = 'body-read-failed';
      text = await response.text();
      parseState = 'invalid-json';
      localDecision = 'invalid-json';
      try { json = JSON.parse(text); parseState = 'json'; } catch { /* Retain the response digest when parsing fails. */ }
      if (!response.ok) localDecision = response.status === 403 ? 'http-forbidden' : response.status === 429 ? 'rate-limited' : 'http-error';
      else if (parseState === 'json') {
        localDecision = 'invalid-result';
        result = decode(json, response);
        if (result) localDecision = 'success';
      }
    } catch (error) {
      if (error instanceof Error && error.name === 'TimeoutError') localDecision = 'timeout';
    }
    await audit.record({
      peerId: 'github', url, method: 'GET', startedAt: new Date(started).toISOString(), durationMs: Date.now() - started, timeoutMs,
      responseReceived: Boolean(response), httpStatus: response?.status ?? null,
      contentType: response?.headers.get('content-type') ?? null,
      upstreamRequestId: response?.headers.get('x-github-request-id') ?? null,
      text, json: result?.snapshot ?? json, parseState, localDecision, secrets: token ? [token] : [],
    });
    return result?.value;
  };
}

/** GitHub's full PR file list also covers squash, rebase, and renamed files. */
export function createDesignPullRequestPaths(state: RepositoryState, app?: GitHubReadAccess, fetchImpl: typeof fetch = fetch,
  sink?: ServerEventLogSink | null) {
  const cached = new Map<string, { promise: Promise<string[] | undefined>; until: number }>();
  async function read(projectId: string, repository: string, installation: number, number: number) {
    const get = designGitHubReader(projectId, `${repository}#${number}`, () => app!.getInstallationToken(installation), fetchImpl, sink);
    const paths = new Set<string>();
    for (let page = 1; page <= 30; page += 1) {
      const result = await get(`https://api.github.com/repos/${repository}/pulls/${number}/files?per_page=100&page=${page}`, (files, response) => {
        if (!Array.isArray(files) || files.length > 100) return undefined;
        const more = response.headers.get('link')?.includes('rel="next"') ?? false;
        if (page === 30 && (more || files.length === 100)) return undefined;
        const filenames: string[] = [];
        for (const file of files) {
          if (typeof file?.filename !== 'string') return undefined;
          filenames.push(file.filename);
          if (typeof file.previous_filename === 'string') filenames.push(file.previous_filename);
        }
        return { value: { filenames, more }, snapshot: { sourceCount: files.length, status: more ? 'next-page' : 'complete' } };
      });
      if (!result) return undefined;
      result.filenames.forEach(file => paths.add(file));
      if (!result.more) return [...paths];
    }
  }
  return async (projectId: string, number: number, commit: string): Promise<string[] | undefined> => {
    const binding = connectedRepository(state, projectId);
    if (!app || !binding || !Number.isSafeInteger(number) || number < 1) return undefined;
    const { repository, installation } = binding;
    const key = `${projectId}:${repository.toLowerCase()}:${number}:${commit}`, now = Date.now();
    const prior = cached.get(key);
    if (prior && prior.until > now) return prior.promise;
    if (cached.size >= 500) cached.delete(cached.keys().next().value!);
    const row = { promise: read(projectId, repository, installation, number).catch(() => undefined), until: now + 60_000 };
    cached.set(key, row);
    const files = await row.promise;
    if (files) row.until = Infinity;
    return files;
  };
}

/** A production release may come from a ref no longer present in the local clone. */
export function createDesignGitHubAncestry(state: RepositoryState, app?: GitHubReadAccess, fetchImpl: typeof fetch = fetch,
  sink?: ServerEventLogSink | null) {
  const known = new Map<string, boolean>();
  return async (projectId: string, merge: string, deployed: string) => {
    if (!FULL_SHA.test(merge) || !FULL_SHA.test(deployed)) return undefined;
    if (merge === deployed) return true;
    const binding = connectedRepository(state, projectId);
    if (!app || !binding) return undefined;
    const key = `${projectId}:${binding.repository.toLowerCase()}:${merge}:${deployed}`, cached = known.get(key);
    if (cached !== undefined) return cached;
    try {
      const get = designGitHubReader(projectId, binding.repository, () => app.getInstallationToken(binding.installation), fetchImpl, sink);
      const included = await get(`https://api.github.com/repos/${binding.repository}/compare/${merge}...${deployed}?per_page=1`, data => {
        const row = data as { status?: string; base_commit?: { sha?: string }; merge_base_commit?: { sha?: string } } | null;
        if (row?.base_commit?.sha !== merge || !FULL_SHA.test(row.merge_base_commit?.sha ?? '')
          || !row.status || !['ahead', 'behind', 'diverged', 'identical'].includes(row.status)) return undefined;
        const contains = row.merge_base_commit?.sha === merge;
        if (contains !== (row.status === 'ahead' || row.status === 'identical')) return undefined;
        return { value: contains, snapshot: { status: row.status, commitSha: row.merge_base_commit?.sha } };
      });
      if (included === undefined) return undefined;
      if (known.size >= 500) known.delete(known.keys().next().value!);
      known.set(key, included);
      return included;
    } catch {
      return undefined;
    }
  };
}
