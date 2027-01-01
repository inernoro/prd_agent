import { apiRequest } from '@/services/real/apiClient';
import { api } from '@/services/api';
import type { AccountConfirmation, BulkDeleteUsersResponse } from '@/services/contracts/adminUsers';

export type AccountAction = 'account.remove' | 'account.restore' | 'account.switch';
export type AccountPlan = AccountConfirmation & {
  items: { userId: string; displayName: string; state: string; blocked?: string | null }[];
};
export type AccountEvent = {
  eventId: string; operationId: string; parentId?: string; requestId: string; at: string;
  identity: {
    actorId: string; effectiveId: string; source: string; sessionRef: string;
    parentSessionRef?: string; grantId?: string; grantOperationId?: string;
  };
  action: string; stage: string; result: string; permission: string;
  targetId?: string; targets?: string[]; before?: string; after?: string;
};
export type AuditPage = { events: AccountEvent[]; head: number; next?: number; gaps: string[] };

export type InvestigationAnchor = { targetId: string; eventId?: string };
export type InvestigationReport = {
  targetId: string; summary: string; advice: string; canReview: boolean; limits: string[];
  findings: { title: string; detail: string; evidence: AccountEvent }[];
};
export const investigateAccount = (body: InvestigationAnchor | { question: string }) =>
  apiRequest<InvestigationReport>(api.users.investigate(), { method: 'POST', body, timeoutMs: 45000 });

export const prepareAccounts = (action: AccountAction, userIds: string[]) =>
  apiRequest<AccountPlan>(api.users.prepare(), { method: 'POST', body: { action, userIds } });

export const restoreAccounts = (userIds: string[], review: AccountConfirmation) =>
  apiRequest<BulkDeleteUsersResponse>(api.users.restore(), {
    method: 'POST', headers: { 'X-Account-Operation': review.operationId },
    body: { userIds, confirmation: review.confirmation },
  });

export const queryAccounts = (field: string, value: string, cursor?: number) => {
  const params = new URLSearchParams({ field, value });
  if (cursor != null) params.set('cursor', String(cursor));
  return apiRequest<AuditPage>(`${api.users.audit()}?${params}`);
};

export const endView = () => apiRequest<{ ended: boolean }>(api.users.endView(), { method: 'POST', timeoutMs: 4000 });
export const endSession = () => apiRequest<{ ended: boolean }>(api.users.endSession(), { method: 'POST', timeoutMs: 4000 });
