import { listReadFailure, type ListReadFailure } from '../../../src/shared/experience-diagnostics';
import { ApiError } from './api';

export type ListReadError = { status: 'error'; message: string; failure: ListReadFailure };

const labels = { project: '项目', projects: '项目列表', branches: '分支列表' };

// Only the original response may establish an HTTP status. Do not guess which hop failed.
export function listReadError(resource: ListReadFailure['resource'], cause: unknown): ListReadError {
  const response = cause instanceof ApiError ? cause : null;
  const failure = listReadFailure(resource, response?.status, response?.requestId);
  const status = failure.httpStatus;
  const help = status === 401 ? '请重新登录后查看。'
    : status === 403 ? '请向项目管理员确认查看权限。'
    : status === 404 ? '请返回项目列表确认项目是否仍然可用。'
    : status === 408 || status === 504 ? '等待超时，请稍后重试。'
    : status === 429 ? '请求过于频繁，请稍后再试。'
    : status && status >= 500 ? '服务暂时不可用，请稍后重试。'
    : status ? '请稍后重试。' : '请检查网络连接后重试。';
  const message = `${labels[resource]}读取失败。${help}`;
  return { status: 'error', message, failure };
}
