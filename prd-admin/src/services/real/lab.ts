import { apiRequest } from '@/services/real/apiClient';
import { api } from '@/services/api';
import { ok, type ApiResponse } from '@/types/api';
import type { AdminImpersonateContract, AdminImpersonateResponse } from '@/services/contracts/lab';

type BackendImpersonateResponse = AdminImpersonateResponse;

export const adminImpersonateReal: AdminImpersonateContract = async (
  userId: string,
  review
): Promise<ApiResponse<AdminImpersonateResponse>> => {
  const res = await apiRequest<BackendImpersonateResponse>(api.lab.impersonate(), {
    method: 'POST',
    headers: { 'X-Account-Operation': review.operationId },
    body: { userId, confirmation: review.confirmation, expiresInSeconds: 900 },
  });
  if (!res.success) return res;
  return ok(res.data);
};


