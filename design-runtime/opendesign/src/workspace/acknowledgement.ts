import { setTimeout as delay } from 'node:timers/promises';
import { AgentWorkspaceRuntimeError } from '../errors.js';
import { readResponseLimited } from './transfer.js';

type RepeatableRequest = 'workspaceTransfer.inputPackageUrl' | 'workspaceTransfer.corrections' | 'workspaceTransfer.resultCommitUrl' | 'OpenDesign.runStatus';

// MAP uses the same lease and revision for corrections, and the same package hash for commits.
// A lost response must not start another agent turn. Never use this for POST /api/runs.
export async function readAcknowledgement(
  field: RepeatableRequest, send: () => Promise<Response>, maxBytes: number, signal?: AbortSignal | null,
): Promise<{ response: Response; bytes: Buffer }> {
  for (let attempt = 1; ; attempt++) {
    signal?.throwIfAborted();
    let response: Response | undefined;
    try {
      response = await send();
      const bytes = await readResponseLimited(response, maxBytes);
      if (attempt === 3 || ![502, 503, 504].includes(response.status)) return { response, bytes };
    } catch (error) {
      signal?.throwIfAborted();
      if (response && !response.ok && ![502, 503, 504].includes(response.status)) throw error;
      if (!(error instanceof TypeError) || !/^(fetch failed|terminated)$/i.test(error.message)) throw error;
      if (attempt === 3) throw new AgentWorkspaceRuntimeError(
        'open_design_execution_failed', field + ': response interrupted after 3 attempts', true,
      );
    }
    await delay(250 * attempt, undefined, { signal: signal ?? undefined });
  }
}
