import { apiRequest } from './apiClient';
import { api } from '@/services/api';
import type {
  GetMcpConsoleOverviewContract,
  GetMcpVisibleToolsContract,
  ListMcpCallsContract,
  GetMapAgentSkillManifestContract,
  McpClientDto,
  McpLimitState,
  McpReliefEvent,
} from '@/services/contracts/mcpConsole';

export const getMcpConsoleOverviewReal: GetMcpConsoleOverviewContract = async () => {
  return await apiRequest(api.mcpConsole.overview(), { method: 'GET' });
};

export const listMcpCallsReal: ListMcpCallsContract = async (input) => {
  const qs = new URLSearchParams();
  if (input.keyId) qs.set('keyId', input.keyId);
  if (input.capability) qs.set('capability', input.capability);
  if (input.status) qs.set('status', input.status);
  if (input.todayOnly) qs.set('todayOnly', 'true');
  if (input.skip) qs.set('skip', String(input.skip));
  if (input.limit) qs.set('limit', String(input.limit));
  const suffix = qs.toString() ? `?${qs.toString()}` : '';
  return await apiRequest(api.mcpConsole.calls(suffix), { method: 'GET' });
};


export const getMcpVisibleToolsReal: GetMcpVisibleToolsContract = async (keyId) => {
  return await apiRequest(api.mcpConsole.visibleTools(encodeURIComponent(keyId)), { method: 'GET' });
};

export const getMapAgentSkillManifestReal: GetMapAgentSkillManifestContract = async () => {
  return await apiRequest('/api/official-skills/map-agent/manifest', { method: 'GET', auth: false });
};

export const authorizeMcpCall = (id: string, scope: string) =>
  apiRequest<{ keyId: string; grantedScope: string }>(`${api.mcpConsole.callDetail(encodeURIComponent(id))}/authorize`, { method: 'POST', body: { scope } });


export const revokeMcpClients = (clients: Record<string, NonNullable<McpClientDto['cleanupReason']>>) =>
  apiRequest<{ revoked: number; skipped: number }>(api.mcpConsole.revokeClients(), { method: 'POST', body: { clients } });

export const deleteMcpClients = (input: { keyIds?: string[]; unusedOnly?: boolean; pendingOnly?: boolean }) =>
  apiRequest<{ deleted: number; deletedIds: string[]; skipped: number }>(api.mcpConsole.deleteClients(), {
    method: 'POST',
    body: input,
  });

export const disableMcpClients = (keyIds: string[]) =>
  apiRequest<{ disabled: number; skipped: number }>(api.mcpConsole.disableClients(), {
    method: 'POST',
    body: { keyIds },
  });

export const changeVoiceWriteGrant = (client: McpClientDto, action: { deviceCode: string } | { revokeId: string }) =>
  apiRequest<{ voiceGrant: McpClientDto['voiceGrant'] }>(api.mcpConsole.voiceWrite(encodeURIComponent(client.keyId)), {
    method: 'POST',
    body: { revision: client.reliefRevision, ...action },
  });

export const changeMcpLimit = (client: McpClientDto, state: McpLimitState, restore: boolean, sourceLogId?: string) =>
  apiRequest<{ keyId: string; stamp: McpReliefEvent }>(api.mcpConsole.relief(encodeURIComponent(client.keyId)), {
    method: 'POST',
    body: { kind: state.kind, expectedLimit: state.current, revision: client.reliefRevision, dayUtc: client.dayUtc, restore, sourceLogId },
  });
