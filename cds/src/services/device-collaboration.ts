import type { StateService } from './state.js';
import { credentialUsability, hasActiveGrant } from './identity.js';
import { principalRecoveryBlock } from './access-recovery.js';

/** A scope change can only affect one previously confirmed, still-active connection. */
export function collaborationTarget(state: StateService, projectId: string, keyId: string, principalId: string) {
  const project = state.getProject(projectId);
  if (!project?.agentKeyCollaboration || project.mirror || !principalId.startsWith('human:')
      || principalRecoveryBlock(state, principalId, projectId)
      || !hasActiveGrant(state.getProjectGrants(), principalId, projectId)) return;
  const principal = state.getPrincipal(principalId);
  const key = state.getAgentKeys(projectId).find(k => k.id === keyId && k.principalId === principalId);
  if (!key?.issuedByCredentialId || key.scope !== 'rw' || !credentialUsability(key, principal, Date.now(), true).usable) return;
  const source = state.getUserCredentials().find(c => c.id === key.issuedByCredentialId && c.principalId === principalId);
  if (!source?.memberScoped || source.projectIds?.length !== 1 || source.projectIds[0] !== projectId
      || !credentialUsability(source, principal, Date.now(), true).usable) return;
  if (state.getAgentKeys(projectId).some(k => k.id !== keyId && k.issuedByCredentialId === source.id
      && credentialUsability(k, principal, Date.now(), true).usable)) return;
  return source;
}
