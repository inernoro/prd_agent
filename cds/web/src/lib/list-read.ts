import { listReadFailure, type ListReadFailure } from '../../../src/shared/experience-diagnostics';
import { ApiError } from './api';

export type ListReadError = { status: 'error'; message: string; failure: ListReadFailure };

const labels = { project: '项目', projects: '项目列表', branches: '分支列表' };

// Only the original response may establish an HTTP status. Do not guess which hop failed.
export function listReadError(resource: ListReadFailure['resource'], cause: unknown): ListReadError {
  const response = cause instanceof ApiError ? cause : null;
  const failure = listReadFailure(resource, response?.status, response?.requestId);
  const status = failure.httpStatus;
  const help = status === 401 || status === 403 ? '请检查登录状态和项目权限。'
    : status === 429 ? '请求过于频繁，请稍后再试。'
    : status ? '请稍后重试。' : '请检查网络连接后重试。';
  const message = `${labels[resource]}读取失败${status ? `（HTTP ${status}）` : ''}。${help}`;
  return { status: 'error', message, failure };
}
