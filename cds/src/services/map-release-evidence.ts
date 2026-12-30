import type { StateService } from './state.js';
import type { GitHubAppClient } from './github-app-client.js';
import type { ServerEventLogSink } from './server-event-log-store.js';
import { createExternalResponseAudit } from './standby-response-audit.js';
import { mapVersionUrl, type MapMainEvidence } from './map-main-release.js';
import { verifyProjectReleaseCI } from './project-release-ci.js';

/** 核对只读接口。仅记录判定所用的版本、工作流与状态，不把认证头或 GitHub 原文写入任务日志。 */
export function mapReleaseEvidence(
  state: StateService, git: MapMainEvidence['git'], app: () => GitHubAppClient | undefined,
  sink: ServerEventLogSink | null | undefined, deployPreview: MapMainEvidence['deployPreview'],
): MapMainEvidence {
  async function verify<T extends { ok: boolean }>(
    projectId: string, sha: string, source: string, run: (read: typeof fetch) => Promise<T>,
  ): Promise<T> {
    const audit = createExternalResponseAudit(sink, { projectId, remoteProjectId: sha, policy: 'map-main', dryRun: true },
      { source: 'map-main', action: 'release.main.response', message: '主线自动发布核对依据' });
    audit.assertAvailable();
    const start = Date.now();
    let url = '';
    let response: Response | undefined;
    let result: T | undefined;
    try {
      result = await run(async (endpoint, options) => {
        url = String(endpoint);
        const res = await fetch(endpoint, { ...options, redirect: 'error' });
        response = res.clone();
        return res;
      });
      return result;
    } finally {
      if (url) {
        const data = await response?.json().catch(() => undefined);
        const json = source === 'map' ? { commitSha: data?.actualCommit, status: data?.commitMatch }
          : { commitSha: sha, status: data?.total_count, data: data?.workflow_runs?.slice?.(0, 100).map(
            (row: Record<string, unknown>) => ({ id: row.id, commitSha: row.head_sha, status: row.status, code: row.conclusion }),
          ) };
        await audit.record({ peerId: source, url, method: 'GET', startedAt: new Date(start).toISOString(),
          durationMs: Date.now() - start, timeoutMs: 10_000, responseReceived: !!response,
          httpStatus: response?.status ?? null, upstreamRequestId: response?.headers.get('x-github-request-id') ?? null,
          contentType: response?.headers.get('content-type') ?? null, parseState: data ? 'json' : 'unavailable',
          localDecision: result?.ok ? 'verified' : 'blocked', json, text: JSON.stringify(json), secrets: [] });
      }
    }
  }
  return {
    git, deployPreview,
    async version(projectId, sha) {
      const version = await verify(projectId, sha, 'map', async read => {
        const response = await read(mapVersionUrl, { headers: { 'cache-control': 'no-cache' }, signal: AbortSignal.timeout(10_000) });
        const body = response.ok && await response.json();
        return { ok: body?.commitMatch === 'match' && body.actualCommit === sha && body.expectedCommit === sha };
      });
      return version.ok;
    },
    workflow: (branch, sha, file) => verify(branch.projectId, sha, file, read =>
      verifyProjectReleaseCI(state.getProject(branch.projectId), app(), branch, sha,
        { mode: 'existing-script', ciWorkflowFile: file }, read, 'push')),
  };
}
