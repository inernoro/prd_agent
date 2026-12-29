import type { ShellAuthStatus } from './consoleAuthContext';

const STORAGE_KEY = 'cds:rail-contour:v1';

export interface RailContour {
  memberNav: boolean;
  adminNav: boolean;
  improvementNav: boolean;
}

/**
 * 仅在身份请求尚未返回（authPending && !status）期间用于维持左轨既有导航轮廓，
 * 避免刷新、重载或瞬时等待时左轨塌缩成 4 项（项目 / 审查 / 规划 / 设计）。
 *
 * 安全边界：与 projectActionsContour 一致，它从不授予任何管理权限，也不影响
 * OwnerConsoleRoute / canManageSystemSettings / 后端鉴权；一旦认证返回明确结果或
 * 退出登录，立即以服务端真实状态为准并同步覆盖或清空。
 */
export function readRailContour(storage?: Pick<Storage, 'getItem'>): RailContour | null {
  try {
    const store = storage ?? (typeof window !== 'undefined' ? window.localStorage : undefined);
    const raw = store?.getItem(STORAGE_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as Partial<RailContour> | null;
    if (!parsed || typeof parsed !== 'object') return null;
    return {
      memberNav: parsed.memberNav === true,
      adminNav: parsed.adminNav === true,
      improvementNav: parsed.improvementNav === true,
    };
  } catch {
    return null;
  }
}

export function rememberRailContour(
  status: ShellAuthStatus | null,
  storage?: Pick<Storage, 'setItem' | 'removeItem'>,
): void {
  try {
    const store = storage ?? (typeof window !== 'undefined' ? window.localStorage : undefined);
    if (!store) return;
    if (!status) return;
    if (!status.user && status.enabled !== false) {
      store.removeItem(STORAGE_KEY);
      return;
    }
    const adminNav = status.enabled === false || status.user?.isSystemOwner === true;
    const memberNav = adminNav || Boolean(status.user?.id);
    const improvementNav = Boolean(status.user?.id || status.improvementAccess);
    store.setItem(STORAGE_KEY, JSON.stringify({ memberNav, adminNav, improvementNav }));
  } catch {
    // Storage is optional in hardened browser contexts.
  }
}

export function clearRailContour(storage?: Pick<Storage, 'removeItem'>): void {
  try {
    const store = storage ?? (typeof window !== 'undefined' ? window.localStorage : undefined);
    store?.removeItem(STORAGE_KEY);
  } catch {
    // Storage is optional.
  }
}
