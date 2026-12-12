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

export async function getCdsHostedLoginStatus(configured: boolean, projectStatusUrl?: string | null) {
  if (!configured) return { enabled: false, panelBinding: false };
  try {
    const response = await fetch(projectStatusUrl || '/_cds/api/hosted-sso/panel/status', {
      headers: { Accept: 'application/json' },
      credentials: 'omit',
      redirect: 'error',
      cache: 'no-store',
      signal: AbortSignal.timeout(3000),
    });
    if (!response.ok || !response.headers.get('content-type')?.includes('application/json')) {
      return { enabled: false, panelBinding: false };
    }
    const status = await response.json();
    return { enabled: status?.enabled === true, panelBinding: status?.panelBinding === true };
  } catch {
    return { enabled: false, panelBinding: false };
  }
}

export async function isCdsHostedLoginReady(configured: boolean, projectStatusUrl?: string | null): Promise<boolean> {
  return (await getCdsHostedLoginStatus(configured, projectStatusUrl)).enabled;
}

export const getCdsBinding = () =>
  apiRequest<{ eligible: boolean; linked: boolean; verification?: 'enterprise' | 'password' | 'enterprise_required' }>(api.auth.cdsBinding(), { method: 'GET' });

export const startCdsBinding = (password: string) =>
  apiRequest<{ url: string }>(api.auth.cdsBindingStart(), { method: 'POST', body: { password } });

export const getHostedAccountLink = () =>
  apiRequest<{ eligible: boolean; linked: boolean; verification: 'recent' | 'reauth'; account?: string }>(
    api.auth.cdsBinding() + '?panel=true', { method: 'GET' });

export const startHostedAccountLink = (panelReturnUrl: string) =>
  apiRequest<{ url: string }>(api.auth.cdsBindingStart(), { method: 'POST', body: { panelReturnUrl } });

export const getHostedAccountConfirmation = () =>
  apiRequest<{ account: string; cdsAccount: string }>(api.auth.cdsBindingConfirmation(), { method: 'GET' });

export const cancelHostedAccountLink = () =>
  apiRequest<{ cancelled: boolean }>(api.auth.cdsBindingCancel(), { method: 'POST' });

export const completeCdsBinding = () =>
  apiRequest<{ linked: boolean }>(api.auth.cdsBindingComplete(), { method: 'POST' });

export type HostedProjectAccount = { id: string; username: string; displayName: string };

export const getHostedProjectAccounts = () =>
  apiRequest<{ accounts: HostedProjectAccount[] }>(api.auth.cdsProjectAccounts(), { method: 'GET', auth: false });

export const selectHostedProjectAccount = (accountId: string) =>
  apiRequest<{ selected: boolean }>(api.auth.cdsSelectProjectAccount(), { method: 'POST', auth: false, body: { accountId } });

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
