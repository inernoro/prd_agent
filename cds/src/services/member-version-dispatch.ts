import { randomUUID } from 'node:crypto';
import type { Request } from 'express';
import type { DeploymentVersion } from '../types.js';
import { trustedClusterIdentity } from './cluster-identity-context.js';
import type { ClusterIdentityConfig } from './cluster-identity.js';
import { isLoopbackAddress } from './self-check-auth.js';

export const versionDispatchHeader = 'x-cds-version-dispatch';

/** Link the local version dispatcher to its original request without putting a
 * browser cookie or Agent key on the internal HTTP hop. This grants no access:
 * the member must still resolve the caller for POST /deploy. */
export class MemberVersionDispatch {
  private readonly pending = new Map<string, {
    caller: Request; config: ClusterIdentityConfig; path: string; versionId: string; expires: number;
  }>();

  begin(caller: Request, config: ClusterIdentityConfig, version: DeploymentVersion) {
    if (config.role !== 'member' || !trustedClusterIdentity(caller)) return;
    const id = randomUUID();
    this.pending.set(id, { caller, config, path: '/api/branches/' + encodeURIComponent(version.branchId) + '/deploy',
      versionId: version.id, expires: Date.now() + 30_000 });
    return { id, release: () => this.pending.delete(id) };
  }

  consume(req: Request, config: ClusterIdentityConfig | undefined | null): Request | undefined {
    const id = req.get(versionDispatchHeader);
    if (!id || !isLoopbackAddress(req.socket.remoteAddress)) return;
    const pending = this.pending.get(id);
    this.pending.delete(id);
    if (!pending || pending.config !== config || Date.now() >= pending.expires || req.method !== 'POST'
      || req.originalUrl !== pending.path || req.url !== pending.path || req.body?.versionId !== pending.versionId
      || Object.keys(req.body).length !== 1) return;
    return pending.caller;
  }
}
