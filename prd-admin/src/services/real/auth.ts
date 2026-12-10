import { ok, type ApiResponse } from '@/types/api';
import type {
  ChangePasswordContract,
  GetSsoOptionsContract,
  LoginContract,
  LoginResponse,
  MiduoPlanetLoginContract,
  ResetPasswordContract,
  ResetPasswordResponse,
  SsoOptionsResponse,
  SyntheticLoginContract,
} from '@/services/contracts/auth';
import { apiRequest } from '@/services/real/apiClient';
import { api } from '@/services/api';

type BackendLoginResponse = {
  accessToken: string;
  refreshToken: string;
  sessionKey: string;
  clientType: string;
  expiresIn: number;
  user: LoginResponse['user'];
  mustResetPassword?: boolean;
};

export const loginReal: LoginContract = async (username, password): Promise<ApiResponse<LoginResponse>> => {
  const res = await apiRequest<BackendLoginResponse>(api.auth.login(), {
    method: 'POST',
    auth: false,
    body: { username, password, clientType: 'admin' },
  });

  if (!res.success) return res;

  return ok({
    user: res.data.user,
    accessToken: res.data.accessToken,
    refreshToken: res.data.refreshToken,
    sessionKey: res.data.sessionKey,
    mustResetPassword: res.data.mustResetPassword,
  });
};

export const getSsoOptionsReal: GetSsoOptionsContract = async (): Promise<ApiResponse<SsoOptionsResponse>> => {
  return apiRequest<SsoOptionsResponse>(api.auth.ssoOptions(), {
    method: 'GET',
    auth: false,
  });
};

const CDS_HOSTED_STATUS_PATH = '/_cds/api/hosted-sso/panel/status';
const CDS_HOSTED_SESSION_PATH = '/api/hosted-sso/panel/session';

async function readCdsHostedStatus(url: string, credentials: 'omit' | 'include') {
  try {
    const response = await fetch(url, {
      headers: { Accept: 'application/json' },
      credentials,
      redirect: 'error',
      cache: 'no-store',
      signal: AbortSignal.timeout(3000),
    });
    if (!response.ok || !response.headers.get('content-type')?.includes('application/json')) return null;
    return await response.json() as { enabled?: unknown; sessionCheckUrl?: unknown; ready?: unknown } | null;
  } catch {
    return null;
  }
}

export async function isCdsHostedLoginReady(configured: boolean): Promise<boolean> {
  return configured && (await readCdsHostedStatus(CDS_HOSTED_STATUS_PATH, 'omit'))?.enabled === true;
}

export const getCdsBinding = () =>
  apiRequest<{ eligible: boolean; linked: boolean; sessionCheckUrl?: string | null }>(api.auth.cdsBinding(), { method: 'GET' });

export async function canOfferCdsQuickLogin(): Promise<boolean> {
  const options = await getSsoOptionsReal();
  if (!options.success || options.data.cdsEnabled !== true) return false;

  const status = await readCdsHostedStatus(CDS_HOSTED_STATUS_PATH, 'omit');
  if (status?.enabled !== true || typeof status.sessionCheckUrl !== 'string') return false;

  const binding = await getCdsBinding();
  if (!binding.success || binding.data.eligible !== true || binding.data.linked !== false
      || binding.data.sessionCheckUrl !== status.sessionCheckUrl) return false;

  let check: URL;
  try {
    check = new URL(status.sessionCheckUrl);
  } catch {
    return false;
  }
  if (check.protocol !== 'https:' || check.pathname !== CDS_HOSTED_SESSION_PATH
      || check.username || check.password || check.search || check.hash) return false;

  return (await readCdsHostedStatus(check.href, 'include'))?.ready === true;
}

export const startCdsBinding = (password: string) =>
  apiRequest<{ url: string }>(api.auth.cdsBindingStart(), { method: 'POST', body: { password } });

export const completeCdsBinding = () =>
  apiRequest<{ linked: boolean }>(api.auth.cdsBindingComplete(), { method: 'POST' });

export const completeCdsLoginReal = (): Promise<ApiResponse<LoginResponse>> =>
  apiRequest<LoginResponse>(api.auth.cdsComplete(), { method: 'POST', auth: false });

export const loginWithMiduoPlanetTokenReal: MiduoPlanetLoginContract = async (token): Promise<ApiResponse<LoginResponse>> => {
  const res = await apiRequest<BackendLoginResponse>(api.auth.miduoPlanetLogin(), {
    method: 'POST',
    auth: false,
    body: { token, clientType: 'admin' },
  });

  if (!res.success) return res;

  return ok({
    user: res.data.user,
    accessToken: res.data.accessToken,
    refreshToken: res.data.refreshToken,
    sessionKey: res.data.sessionKey,
    mustResetPassword: res.data.mustResetPassword,
  });
};

export const loginWithSyntheticTicketReal: SyntheticLoginContract = async (code): Promise<ApiResponse<LoginResponse>> => {
  const res = await apiRequest<BackendLoginResponse>(api.auth.syntheticLoginExchange(), {
    method: 'POST',
    auth: false,
    body: { code },
  });

  if (!res.success) return res;

  return ok({
    user: res.data.user,
    accessToken: res.data.accessToken,
    refreshToken: res.data.refreshToken,
    sessionKey: res.data.sessionKey,
    mustResetPassword: false,
  });
};

export const resetPasswordReal: ResetPasswordContract = async (userId, newPassword, confirmPassword, accessToken): Promise<ApiResponse<ResetPasswordResponse>> => {
  return apiRequest<ResetPasswordResponse>(api.auth.resetPassword(), {
    method: 'POST',
    auth: !accessToken,
    headers: accessToken ? { Authorization: `Bearer ${accessToken}` } : undefined,
    body: { userId, newPassword, confirmPassword },
  });
};

export const changePasswordReal: ChangePasswordContract = async (
  currentPassword,
  newPassword,
  confirmPassword,
): Promise<ApiResponse<LoginResponse>> => {
  const res = await apiRequest<BackendLoginResponse>(api.auth.changePassword(), {
    method: 'POST',
    body: { currentPassword, newPassword, confirmPassword },
  });

  if (!res.success) return res;

  return ok({
    user: res.data.user,
    accessToken: res.data.accessToken,
    refreshToken: res.data.refreshToken,
    sessionKey: res.data.sessionKey,
    mustResetPassword: false,
  });
};
