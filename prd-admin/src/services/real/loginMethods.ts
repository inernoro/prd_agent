import {
  browserSupportsWebAuthn, browserSupportsWebAuthnAutofill, startAuthentication, startRegistration,
  WebAuthnAbortService, type PublicKeyCredentialCreationOptionsJSON, type PublicKeyCredentialRequestOptionsJSON,
} from '@simplewebauthn/browser';
import { api } from '@/services/api';
import type { LoginResponse } from '@/services/contracts/auth';
import { apiRequest } from './apiClient';
import { fail, type ApiResponse } from '@/types/api';

export type LoginMethod = {
  bindingId: string;
  provider: 'passkey' | 'google';
  maskedEmail?: string | null;
  createdAt: string;
  lastUsedAt?: string | null;
};

export type LoginMethods = {
  available: boolean;
  verified: boolean;
  passkeyEnabled: boolean;
  googleEnabled: boolean;
  items: LoginMethod[];
};

type Challenge<T> = { flowId: string; publicKey: T };
export const supportsPasskeys = () => window.isSecureContext && browserSupportsWebAuthn();
export const cancelPasskey = () => WebAuthnAbortService.cancelCeremony();

export const getLoginMethods = () => apiRequest<LoginMethods>(api.auth.loginMethods());
export const removeLoginMethod = (id: string) =>
  apiRequest<{ removed: boolean }>(api.auth.removeLoginMethod(id), { method: 'DELETE' });
export const bindGoogle = () => apiRequest<{ linked: boolean }>(api.auth.googleBind(), { method: 'POST' });
export const loginGoogle = () => apiRequest<LoginResponse>(api.auth.googleLogin(), { method: 'POST', auth: false });

export async function beginGoogle(returnUrl?: string) {
  const bind = returnUrl === undefined;
  const result = await apiRequest<{ url: string }>(bind ? api.auth.googleBindStart() : api.auth.googleStart(), {
    method: 'POST', auth: bind, body: bind ? {} : { returnUrl },
  });
  if (!result.success) return result;
  const url = new URL(result.data.url);
  if (url.origin !== 'https://accounts.google.com' || url.pathname !== '/o/oauth2/v2/auth')
    return fail('GOOGLE_UNAVAILABLE', '暂时无法连接 Google，请稍后重试。');
  window.location.assign(url.href);
  return result;
}

export function googleError(reason: string) {
  switch (reason) {
    case 'cancelled': return '已取消 Google 验证。你可以重新选择账号。';
    case 'unbound': return '此 Google 账号未绑定 MAP。请先用原方式登录，再到「设置 → 账户管理」绑定。';
    case 'conflict': return '此 Google 账号已绑定，请选择其他账号。';
    case 'expired': return 'Google 验证已过期，请重新开始。';
    case 'denied': return 'Google 账号验证未通过，请重新选择账号。';
    default: return '暂时无法完成 Google 验证，请稍后重试。';
  }
}

export async function createPasskey(): Promise<ApiResponse<{ linked: boolean }>> {
  const options = await apiRequest<Challenge<PublicKeyCredentialCreationOptionsJSON>>(
    api.auth.passkeyCreateOptions(), { method: 'POST' });
  if (!options.success) return options;
  const { flowId, publicKey } = options.data;
  try {
    const credential = await startRegistration({ optionsJSON: publicKey });
    return apiRequest(api.auth.passkeyCreate(), { method: 'POST', body: { flowId, credential } });
  } catch (error) {
    if (error instanceof Error && error.name === 'InvalidStateError')
      return fail('PASSKEY_EXISTS', '此设备已有通行密钥，请选择其他设备。');
    return fail('PASSKEY_CANCELLED', '未保存通行密钥。请在设备上确认，或稍后重试。');
  }
}

export async function loginPasskey(autofill?: AbortSignal): Promise<ApiResponse<LoginResponse> | null> {
  if (autofill && (!await browserSupportsWebAuthnAutofill() || autofill.aborted)) return null;
  const options = await apiRequest<Challenge<PublicKeyCredentialRequestOptionsJSON>>(
    api.auth.passkeyLoginOptions(), { method: 'POST', auth: false, signal: autofill });
  if (!options.success) return autofill ? null : options;
  if (autofill?.aborted) return null;
  const { flowId, publicKey } = options.data;
  try {
    const credential = await startAuthentication({ optionsJSON: publicKey, useBrowserAutofill: !!autofill });
    if (autofill?.aborted) return null;
    return apiRequest(api.auth.passkeyLogin(), {
      method: 'POST', auth: false, body: { flowId, credential }, signal: autofill,
    });
  } catch {
    return autofill ? null : fail('PASSKEY_CANCELLED', '未完成通行密钥验证，请重试或使用其他方式登录。');
  }
}
