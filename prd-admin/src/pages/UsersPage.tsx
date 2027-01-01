import { LoginPageEditor } from './LoginPageEditor';
import type { LoginPageUpdate, MiduoSsoConfig } from '@/services/contracts/adminUsers';
import { useShallow } from 'zustand/react/shallow';
import { MapSectionLoader } from '@/components/ui/VideoLoader';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Button } from '@/components/design/Button';
import { TipsEntryButton } from '@/components/daily-tips/TipsEntryButton';
import { Select } from '@/components/design/Select';
import './users-mobile.css';
import { useBreakpoint } from '@/hooks/useBreakpoint';
import { MobileBottomSheet } from '@/components/mobile/MobileBottomSheet';
import { Dialog } from '@/components/ui/Dialog';
import { getUsers, createUser, updateUserPassword, updateUserRole, updateUserStatus, unlockUser, unlockEmergencyPassword, forceExpireUser, forceExpireAll, updateUserDisplayName, adminImpersonate, getSystemRoles, getUserAuthz, updateUserAuthz, getAdminPermissionCatalog, getUserRateLimit, updateUserRateLimit, bulkDeleteUsers, getMiduoSsoConfig, updateLoginPage, importMiduoSsoBindings, updateMiduoSsoConfig } from '@/services';
import { SlidersHorizontal, MoreVertical, Pencil, Search, UserCog, Gauge, Trash2, FolderOpen, Image, Bug, Zap, Link2, RefreshCw } from 'lucide-react';
import { getRoleMeta, ALL_ROLES } from '@/lib/roleConfig';
import { AvatarEditDialog } from '@/components/ui/AvatarEditDialog';
import { UserProfilePopover } from '@/components/ui/UserProfilePopover';
import { resolveAvatarUrl, resolveNoHeadAvatarUrl } from '@/lib/avatar';
import { UserAvatar } from '@/components/ui/UserAvatar';
import * as DropdownMenu from '@radix-ui/react-dropdown-menu';
import { useNavigate } from 'react-router-dom';
import { systemDialog } from '@/lib/systemDialog';
import { toast } from '@/lib/toast';
import { hasEffectivePermission } from '@/lib/permissionAccess';
import { useAuthStore } from '@/stores/authStore';
import { useThemeStore } from '@/stores/themeStore';
import { glassPanel } from '@/lib/glassStyles';
import { useNavOrderStore } from '@/stores/navOrderStore';

type UserRow = {
  userId: string;
  username: string;
  displayName: string;
  role: import('@/types/admin').UserRole;
  status: 'Active' | 'Disabled';
  userType?: 'Human' | 'Bot' | string;
  botKind?: 'PM' | 'DEV' | 'QA' | string;
  avatarFileName?: string | null;
  avatarUrl?: string | null;
  createdAt: string;
  lastLoginAt?: string;
  lastActiveAt?: string;
  isLocked?: boolean;
  lockoutRemainingSeconds?: number;
  /** 系统角色 key（决定后台权限），与业务 role 解耦 */
  systemRoleKey?: string | null;
  // 统计信息
  groupCount?: number;
  totalRunCount?: number;
  totalImageCount?: number;
  defectCount?: number;
  emergencyPasswordRemaining?: number | null;
  miduoSsoSubjectType?: string | null;
  miduoSsoSubjectMasked?: string | null;
  miduoSsoDisplayNameSnapshot?: string | null;
  miduoSsoBoundAt?: string | null;
};

// 格式化相对时间（保留供 profile popover 使用）
function fmtRelativeTime(v?: string | null) {
  if (!v) return '';
  const d = new Date(v);
  const t = d.getTime();
  if (Number.isNaN(t)) return '';
  const diff = Date.now() - t;
  const abs = Math.abs(diff);

  const sec = Math.floor(abs / 1000);
  const min = Math.floor(sec / 60);
  const hr = Math.floor(min / 60);
  const day = Math.floor(hr / 24);

  const suffix = diff >= 0 ? '前' : '后';
  if (sec < 60) return `${sec} 秒${suffix}`;
  if (min < 60) return `${min} 分钟${suffix}`;
  if (hr < 24) return `${hr} 小时${suffix}`;
  if (day < 30) return `${day} 天${suffix}`;
  return '';
}

/** 统计数字单元格（表格内使用） */
function StatCell({ icon: Icon, value }: { icon: typeof FolderOpen; value?: number }) {
  const v = value ?? 0;
  if (v === 0) return <span className="text-[11px]" style={{ color: 'var(--text-tertiary)' }}>-</span>;
  return (
    <span className="inline-flex items-center gap-1 text-[11px] text-token-secondary">
      <Icon size={11} style={{ color: 'var(--text-tertiary)' }} />
      {v}
    </span>
  );
}

export default function UsersPage() {
  const { isMobile } = useBreakpoint();
  const [toolsOpen, setToolsOpen] = useState(false);
  const navigate = useNavigate();
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState(false);
  const [observedAt, setObservedAt] = useState<number | null>(null);
  const loadSequence = useRef(0);
  const successfulQuery = useRef<string | null>(null);
  const [items, setItems] = useState<UserRow[]>([]);
  const [total, setTotal] = useState(0);
  const [page, setPage] = useState(1);
  const [search, setSearch] = useState('');
  const [role, setRole] = useState<UserRow['role'] | ''>('');
  const [status, setStatus] = useState<UserRow['status'] | ''>('');

  const [createOpen, setCreateOpen] = useState(false);
  const [createUsername, setCreateUsername] = useState('');
  const [createDisplayName, setCreateDisplayName] = useState('');
  const [createDisplayNameManuallyEdited, setCreateDisplayNameManuallyEdited] = useState(false);
  const [createRole, setCreateRole] = useState<UserRow['role']>('DEV');
  const [createPwd, setCreatePwd] = useState('');
  const [createSystemRoleKey, setCreateSystemRoleKey] = useState('agent_tester');
  const [createSystemRoles, setCreateSystemRoles] = useState<Array<{ key: string; name: string }>>([]);
  const [createSubmitting, setCreateSubmitting] = useState(false);
  const [createError, setCreateError] = useState<string | null>(null);
  const [createMiduoMobile, setCreateMiduoMobile] = useState('');

  const [miduoConfigOpen, setMiduoConfigOpen] = useState(false);
  const [miduoConfigLoading, setMiduoConfigLoading] = useState(false);
  const [miduoConfigSaving, setMiduoConfigSaving] = useState(false);
  const [miduoEnabled, setMiduoEnabled] = useState(false);
  const [miduoBaseUrl, setMiduoBaseUrl] = useState('');
  const [miduoAppCode, setMiduoAppCode] = useState('');
  const [miduoAppSecret, setMiduoAppSecret] = useState('');
  const [miduoHasSecret, setMiduoHasSecret] = useState(false);
  const [miduoRedirectUri, setMiduoRedirectUri] = useState('');
  const [miduoLabel, setMiduoLabel] = useState('米多星球');
  const [loginConfig, setLoginConfig] = useState<MiduoSsoConfig | null>(null);
  const [editingPage, setEditingPage] = useState(true);
  const [miduoConfigError, setMiduoConfigError] = useState<string | null>(null);
  const [miduoHandoffText, setMiduoHandoffText] = useState('');

  const [miduoImportText, setMiduoImportText] = useState('');
  const [miduoImportSubmitting, setMiduoImportSubmitting] = useState(false);
  const [miduoImportResult, setMiduoImportResult] = useState<{
    importedCount: number;
    failedCount: number;
    failedItems: Array<{ line: string; message: string }>;
  } | null>(null);
  const miduoConfigLoadSeqRef = useRef(0);

  const [pwdOpen, setPwdOpen] = useState(false);
  const [pwdUser, setPwdUser] = useState<UserRow | null>(null);
  const [pwd, setPwd] = useState('');
  const [pwdSubmitError, setPwdSubmitError] = useState<string | null>(null);
  const [pwdSubmitting, setPwdSubmitting] = useState(false);

  const [forceExpireOpen, setForceExpireOpen] = useState(false);
  const [forceExpireTargetUser, setForceExpireTargetUser] = useState<UserRow | null>(null);
  const [forceExpireSubmitting, setForceExpireSubmitting] = useState(false);
  const [forceExpireError, setForceExpireError] = useState<string | null>(null);
  const [forceTargets, setForceTargets] = useState<{ admin: boolean; desktop: boolean }>({ admin: true, desktop: true });

  const [unlockingUserId, setUnlockingUserId] = useState<string | null>(null);
  const [roleUpdatingUserId, setRoleUpdatingUserId] = useState<string | null>(null);
  const [statusUpdatingUserId, setStatusUpdatingUserId] = useState<string | null>(null);

  const [avatarOpen, setAvatarOpen] = useState(false);
  const [avatarTargetUser, setAvatarTargetUser] = useState<UserRow | null>(null);

  const [nameOpen, setNameOpen] = useState(false);
  const [nameTargetUser, setNameTargetUser] = useState<UserRow | null>(null);
  const [nameValue, setNameValue] = useState('');
  const [nameSubmitting, setNameSubmitting] = useState(false);
  const [nameError, setNameError] = useState<string | null>(null);

  const [switchingUserId, setSwitchingUserId] = useState<string | null>(null);
  const { login: authLogin, logout, setPermissionsLoaded, setMenuCatalogLoaded } = useAuthStore(useShallow((s) => ({ login: s.login, logout: s.logout, setPermissionsLoaded: s.setPermissionsLoaded, setMenuCatalogLoaded: s.setMenuCatalogLoaded })));
  const loadThemeFromServer = useThemeStore((s) => s.loadFromServer);
  const loadNavOrderFromServer = useNavOrderStore((s) => s.loadFromServer);
  const canManagePassword = useAuthStore((s) => hasEffectivePermission(s.permissions ?? [], 'users.write', s.user?.userId === 'root'));
  const canAuthzManage = useAuthStore((s) => Array.isArray(s.permissions) && s.permissions.includes('authz.manage'));

  // 用户后台权限（systemRoleKey + allow/deny）
  const [authzOpen, setAuthzOpen] = useState(false);
  const [authzUser, setAuthzUser] = useState<UserRow | null>(null);
  const [authzLoading, setAuthzLoading] = useState(false);
  const [authzSaving, setAuthzSaving] = useState(false);
  const [authzSystemRoles, setAuthzSystemRoles] = useState<Array<{ key: string; name: string }>>([]);
  const [authzSystemRoleKey, setAuthzSystemRoleKey] = useState<string>('none');
  const [authzCatalog, setAuthzCatalog] = useState<Array<{ key: string; name: string; description?: string | null }>>([]);
  const [authzAllowSet, setAuthzAllowSet] = useState<Set<string>>(new Set());
  const [authzDenySet, setAuthzDenySet] = useState<Set<string>>(new Set());

  // 限流配置
  const [rateLimitOpen, setRateLimitOpen] = useState(false);
  const [rateLimitUser, setRateLimitUser] = useState<UserRow | null>(null);
  const [rateLimitLoading, setRateLimitLoading] = useState(false);
  const [rateLimitSaving, setRateLimitSaving] = useState(false);
  const [rateLimitIsExempt, setRateLimitIsExempt] = useState(false);
  const [rateLimitUseCustom, setRateLimitUseCustom] = useState(false);
  const [rateLimitMaxRpm, setRateLimitMaxRpm] = useState(600);
  const [rateLimitMaxConcurrent, setRateLimitMaxConcurrent] = useState(100);
  const [rateLimitGlobalMaxRpm, setRateLimitGlobalMaxRpm] = useState(600);
  const [rateLimitGlobalMaxConcurrent, setRateLimitGlobalMaxConcurrent] = useState(100);

  // 批量操作
  const [expandedUserId, setExpandedUserId] = useState<string | null>(null);
  const [selectedUserIds, setSelectedUserIds] = useState<Set<string>>(new Set());
  const [bulkDeleting, setBulkDeleting] = useState(false);
  const currentUserId = useAuthStore((s) => s.user?.userId);

  const createUsernameOk = useMemo(() => {
    const u = (createUsername ?? '').trim();
    if (!u) return false;
    if (u.length < 4 || u.length > 32) return false;
    return /^[a-zA-Z0-9_]+$/.test(u);
  }, [createUsername]);

  const createPwdNonEmptyOk = useMemo(() => {
    return (createPwd ?? '').trim().length > 0;
  }, [createPwd]);

  const query = useMemo(
    () => ({ page, pageSize: 50, search: search.trim() || undefined, role: role || undefined, status: status || undefined }),
    [page, search, role, status]
  );

  const load = useCallback(async () => {
    const sequence = ++loadSequence.current;
    const queryIdentity = JSON.stringify(query);
    if (successfulQuery.current !== queryIdentity) {
      setItems([]);
      setTotal(0);
      setObservedAt(null);
    }
    setLoading(true);
    setLoadError(false);
    try {
      const res = await getUsers(query);
      if (sequence !== loadSequence.current) return;
      if (res.success) {
        setItems(res.data.items);
        setTotal(res.data.total);
        setObservedAt(Date.now());
        successfulQuery.current = queryIdentity;
      } else {
        setLoadError(true);
      }
    } catch {
      if (sequence === loadSequence.current) setLoadError(true);
    } finally {
      if (sequence === loadSequence.current) setLoading(false);
    }
  }, [query]);

  useEffect(() => {
    const sequence = loadSequence;
    void load();
    return () => { ++sequence.current; };
  }, [load]);

  useEffect(() => {
    const refresh = () => { if (document.visibilityState === 'visible') void load(); };
    window.addEventListener('focus', refresh);
    document.addEventListener('visibilitychange', refresh);
    return () => {
      window.removeEventListener('focus', refresh);
      document.removeEventListener('visibilitychange', refresh);
    };
  }, [load]);

  const openMiduoConfig = async () => {
    const seq = miduoConfigLoadSeqRef.current + 1;
    miduoConfigLoadSeqRef.current = seq;
    setEditingPage(true);
    setLoginConfig(null);
    setMiduoConfigOpen(true);
    setMiduoConfigLoading(true);
    setMiduoConfigError(null);
    setMiduoAppSecret('');
    try {
      const res = await getMiduoSsoConfig();
      if (seq !== miduoConfigLoadSeqRef.current) return;
      if (!res.success) {
        setMiduoConfigError(res.error?.message || '加载配置失败');
        return;
      }
      setMiduoEnabled(res.data.enabled);
      setMiduoBaseUrl(res.data.baseUrl || '');
      setMiduoAppCode(res.data.appCode || '');
      setMiduoHasSecret(res.data.hasAppSecret);
      setMiduoRedirectUri(res.data.redirectUri || '');
      setMiduoLabel(res.data.label || '米多星球');
      setLoginConfig(res.data);
    } finally {
      if (seq === miduoConfigLoadSeqRef.current) setMiduoConfigLoading(false);
    }
  };

  const buildMiduoBindingTemplate = () => {
    const rows = items
      .filter((u) => isHumanUser(u))
      .map((u) => `${u.username} ${u.displayName || u.username} `);
    return rows.length > 0
      ? rows.join('\n')
      : 'zhangsan 张三 \nlisi 李四 ';
  };

  const fillMiduoBindingTemplate = () => {
    setMiduoImportText(buildMiduoBindingTemplate());
    setMiduoImportResult(null);
  };

  const applyMiduoHandoffText = () => {
    const text = miduoHandoffText;
    const findValue = (labels: string[]) => {
      for (const raw of text.split('\n')) {
        const line = raw.replace(/[`*]/g, '').replace(/^-+\s*/, '').trim();
        const hit = labels.find((label) => line.includes(label));
        if (!hit) continue;
        const idx = Math.max(line.indexOf('：'), line.indexOf(':'));
        if (idx >= 0) return line.slice(idx + 1).trim();
      }
      return '';
    };
    const normalizeUrl = (value: string, fallback: string, defaultPath?: string) => {
      const raw = value.trim();
      if (!raw || raw === '/') return fallback;
      const withScheme = /^https?:\/\//i.test(raw) ? raw : `https://${raw}`;
      try {
        const url = new URL(withScheme);
        if (defaultPath && (!url.pathname || url.pathname === '/')) url.pathname = defaultPath;
        return url.toString().replace(/\/$/, '');
      } catch {
        return fallback;
      }
    };

    const appCode = findValue(['应用编码', 'appCode']);
    const appSecret = findValue(['应用密钥', 'appSecret']);
    const appName = findValue(['应用名称', 'appName']);
    const baseUrl = findValue(['baseUrl', '米多星球 Base URL']);
    const callbackUrl = findValue(['callbackUrl', '快捷入口落地页']);

    if (appCode) setMiduoAppCode(appCode);
    if (appSecret) setMiduoAppSecret(appSecret);
    if (appName) setMiduoLabel(appName);
    setMiduoBaseUrl(normalizeUrl(baseUrl, ''));
    setMiduoRedirectUri(normalizeUrl(callbackUrl, `${window.location.origin}/login`, '/login'));
    setMiduoEnabled(true);
    toast.success('已识别交接信息', '请确认后保存配置');
  };

  const saveLoginPage = async (update: LoginPageUpdate) => {
    setMiduoConfigSaving(true);
    setMiduoConfigError(null);
    try {
      const result = await updateLoginPage(update);
      if (!result.success) {
        setMiduoConfigError(result.error?.message || '登录页未保存，请稍后重试。');
        return;
      }
      setMiduoConfigOpen(false);
      toast.success('登录页已保存', '仅当前部署生效，已有账号绑定保持不变。');
    } finally {
      setMiduoConfigSaving(false);
    }
  };

  const saveMiduoConfig = async () => {
    if (!loginConfig) return;
    setMiduoConfigSaving(true);
    setMiduoConfigError(null);
    try {
      const res = await updateMiduoSsoConfig({
        enabled: miduoEnabled,
        baseUrl: miduoBaseUrl.trim(),
        appCode: miduoAppCode.trim(),
        appSecret: miduoAppSecret.trim() || undefined,
        redirectUri: miduoRedirectUri.trim(),
        label: miduoLabel.trim() || '米多星球',
        subjectType: 'mobile',
        // Older servers still require this field when saving the provider during a rolling upgrade.
        passwordLoginDisabled: loginConfig.passwordLoginDisabled,
        hasAppSecret: miduoHasSecret,
      });
      if (!res.success) {
        setMiduoConfigError(res.error?.message || '保存失败');
        return;
      }
      setMiduoHasSecret(res.data.hasAppSecret);
      setLoginConfig(res.data);
      setMiduoAppSecret('');
      setMiduoConfigOpen(false);
      toast.success('米多星球 SSO 配置已保存');
    } finally {
      setMiduoConfigSaving(false);
    }
  };

  const submitMiduoImport = async () => {
    setMiduoImportSubmitting(true);
    setMiduoImportResult(null);
    try {
      const res = await importMiduoSsoBindings(miduoImportText, 'mobile');
      if (!res.success) {
        toast.error(res.error?.message || '导入失败');
        return;
      }
      setMiduoImportResult({
        importedCount: res.data.importedCount,
        failedCount: res.data.failedCount,
        failedItems: res.data.failedItems.map((x) => ({ line: x.line, message: x.message })),
      });
      if (res.data.failedCount === 0) {
        toast.success('导入完成', `已绑定 ${res.data.importedCount} 个用户`);
      } else {
        toast.warning('导入完成', `成功 ${res.data.importedCount} 条，失败 ${res.data.failedCount} 条`);
      }
      await load();
    } finally {
      setMiduoImportSubmitting(false);
    }
  };

  const openCreateUser = async () => {
    setCreateUsername('');
    setCreateDisplayName('');
    setCreateDisplayNameManuallyEdited(false);
    setCreateRole('DEV');
    setCreatePwd('');
    setCreateSystemRoleKey('agent_tester');
    setCreateError(null);
    setCreateSubmitting(false);
    setCreateMiduoMobile('');
    setCreateOpen(true);

    // 加载系统角色列表
    try {
      const res = await getSystemRoles();
      if (res.success) {
        setCreateSystemRoles(res.data.map((r) => ({ key: r.key, name: r.name })));
      }
    } catch {
      // ignore
    }
  };

  const submitCreateUser = async () => {
    if (!createUsernameOk) return;
    if (!createPwdNonEmptyOk) return;

    setCreateSubmitting(true);
    setCreateError(null);
    try {
      const res = await createUser({
        username: createUsername.trim(),
        displayName: createDisplayName.trim() || createUsername.trim(),
        role: createRole,
        password: createPwd,
        miduoSsoSubjectType: 'mobile',
        miduoSsoSubjectValue: createMiduoMobile.trim() || undefined,
      });
      if (!res.success) {
        setCreateError(res.error?.message || '创建失败');
        return;
      }

      // 设置权限角色
      if (createSystemRoleKey && createSystemRoleKey !== 'none') {
        try {
          await updateUserAuthz(res.data.userId, {
            systemRoleKey: createSystemRoleKey,
            permAllow: [],
            permDeny: [],
          });
        } catch {
          // 权限设置失败不影响用户创建成功
        }
      }

      toast.success('创建成功', `用户 ${res.data.username} 已创建，可继续设置头像`);
      setCreateOpen(false);

      // 打开头像编辑对话框
      setAvatarTargetUser({
        userId: res.data.userId,
        username: res.data.username,
        displayName: res.data.displayName,
        role: res.data.role,
        status: res.data.status,
        createdAt: res.data.createdAt,
        avatarFileName: null,
        avatarUrl: null,
      });
      setAvatarOpen(true);

      await load();
    } finally {
      setCreateSubmitting(false);
    }
  };

  const openChangePassword = (u: UserRow) => {
    setPwdUser(u);
    setPwd('');
    setPwdSubmitError(null);
    setPwdOpen(true);
  };

  const openChangeAvatar = (u: UserRow) => {
    setAvatarTargetUser(u);
    setAvatarOpen(true);
  };

  const isHumanUser = (u: UserRow) => {
    const t = String(u?.userType ?? '').trim().toLowerCase();
    if (!t) return true; // 兼容历史数据：默认视为人类
    return t === 'human';
  };

  const openChangeDisplayName = (u: UserRow) => {
    setNameTargetUser(u);
    setNameValue(String(u.displayName ?? '').trim());
    setNameError(null);
    setNameSubmitting(false);
    setNameOpen(true);
  };

  const submitChangeDisplayName = async () => {
    const u = nameTargetUser;
    if (!u) return;
    if (!isHumanUser(u)) return;
    const v = (nameValue ?? '').trim();
    if (!v) {
      setNameError('姓名不能为空');
      return;
    }
    if (v.length > 50) {
      setNameError('姓名不能超过 50 字符');
      return;
    }

    setNameSubmitting(true);
    setNameError(null);
    try {
      const res = await updateUserDisplayName(u.userId, v);
      if (!res.success) {
        setNameError(res.error?.message || '修改失败');
        return;
      }
      setNameOpen(false);
      await load();
    } finally {
      setNameSubmitting(false);
    }
  };

  const isLockedUser = (u: UserRow) => {
    const remaining = typeof u.lockoutRemainingSeconds === 'number' ? u.lockoutRemainingSeconds : 0;
    if (remaining > 0) return true;
    return u.isLocked === true;
  };

  const onSwitchToUser = async (u: UserRow) => {
    if (!u?.userId) return;

    const confirmed = await systemDialog.confirm({
      title: '切换用户登录',
      message: `确定要切换到用户 "${u.displayName}" (${u.username}) 登录吗？\n\n切换后将以该用户身份进行操作，当前管理员会话将被替换。`,
      tone: 'neutral',
      confirmText: '确认切换',
      cancelText: '取消',
    });

    if (!confirmed) return;

    setSwitchingUserId(u.userId);
    try {
      const res = await adminImpersonate(u.userId, 3600); // 1小时有效期
      if (!res.success) {
        toast.error(res.error?.message || '切换用户失败');
        return;
      }

      // 更新认证状态（补充 avatar 信息，API 未返回但 UserRow 中有）
      authLogin(
        {
          userId: res.data.user.userId,
          username: res.data.user.username,
          displayName: res.data.user.displayName,
          role: res.data.user.role,
          avatarFileName: u.avatarFileName ?? null,
          avatarUrl: u.avatarUrl ?? null,
          userType: u.userType,
          botKind: u.botKind,
        },
        res.data.accessToken
      );

      // 重置权限和菜单，触发 App.tsx 中的 useEffect 重新加载新用户的权限
      setPermissionsLoaded(false);
      setMenuCatalogLoaded(false);

      // 重新加载新用户的主题配置和导航顺序
      void loadThemeFromServer();
      void loadNavOrderFromServer();

      // 提示并跳转到首页
      toast.info(`已切换到用户 "${res.data.user.displayName}" (${res.data.user.username})`, `会话有效期约 ${Math.floor(res.data.expiresIn / 60)} 分钟`);
      navigate('/');
    } catch (error) {
      toast.error(error instanceof Error ? error.message : '切换用户时发生错误');
    } finally {
      setSwitchingUserId(null);
    }
  };

  const openUserAuthz = async (u: UserRow) => {
    if (!canAuthzManage) {
      toast.warning('无权限：需要 authz.manage');
      return;
    }
    setAuthzUser(u);
    setAuthzOpen(true);
    setAuthzLoading(true);
    try {
      const [rolesRes, snapRes, catalogRes] = await Promise.all([getSystemRoles(), getUserAuthz(u.userId), getAdminPermissionCatalog()]);
      if (!rolesRes.success) {
        toast.error(rolesRes.error?.message || '加载系统角色失败');
        setAuthzOpen(false);
        return;
      }
      if (!snapRes.success) {
        toast.error(snapRes.error?.message || '加载用户权限失败');
        setAuthzOpen(false);
        return;
      }
      if (!catalogRes.success) {
        toast.error(catalogRes.error?.message || '加载权限清单失败');
        setAuthzOpen(false);
        return;
      }
      setAuthzSystemRoles((rolesRes.data || []).map((r) => ({ key: r.key, name: r.name })));
      setAuthzSystemRoleKey(String(snapRes.data.systemRoleKey || snapRes.data.effectiveSystemRoleKey || 'none'));
      setAuthzCatalog((catalogRes.data.items || []).map((x) => ({ key: String(x.key || ''), name: String(x.name || ''), description: x.description ?? null })));
      setAuthzAllowSet(new Set((snapRes.data.permAllow || []).map((x) => String(x || '').trim()).filter(Boolean)));
      setAuthzDenySet(new Set((snapRes.data.permDeny || []).map((x) => String(x || '').trim()).filter(Boolean)));
    } finally {
      setAuthzLoading(false);
    }
  };

  const toggleAuthzSet = (which: 'allow' | 'deny', key: string) => {
    const k = String(key || '').trim();
    if (!k) return;
    if (which === 'allow') {
      setAuthzAllowSet((prev) => {
        const n = new Set(prev);
        if (n.has(k)) n.delete(k);
        else n.add(k);
        return n;
      });
    } else {
      setAuthzDenySet((prev) => {
        const n = new Set(prev);
        if (n.has(k)) n.delete(k);
        else n.add(k);
        return n;
      });
    }
  };

  const saveUserAuthz = async () => {
    if (!authzUser) return;
    if (authzSaving) return;
    setAuthzSaving(true);
    try {
      const res = await updateUserAuthz(authzUser.userId, {
        systemRoleKey: String(authzSystemRoleKey || '').trim() || null,
        permAllow: Array.from(authzAllowSet).sort(),
        permDeny: Array.from(authzDenySet).sort(),
      });
      if (!res.success) {
        toast.error(res.error?.message || '保存失败');
        return;
      }
      toast.success('已保存该用户的后台权限');
      setAuthzOpen(false);
      await load();
    } finally {
      setAuthzSaving(false);
    }
  };

  // 限流配置相关函数
  const openRateLimitConfig = async (u: UserRow) => {
    setRateLimitUser(u);
    setRateLimitOpen(true);
    setRateLimitLoading(true);
    try {
      const res = await getUserRateLimit(u.userId);
      if (!res.success) {
        toast.error(res.error?.message || '加载限流配置失败');
        setRateLimitOpen(false);
        return;
      }
      setRateLimitIsExempt(res.data.isExempt);
      setRateLimitUseCustom(res.data.hasCustomConfig);
      setRateLimitMaxRpm(res.data.maxRequestsPerMinute);
      setRateLimitMaxConcurrent(res.data.maxConcurrentRequests);
      setRateLimitGlobalMaxRpm(res.data.globalMaxRequestsPerMinute);
      setRateLimitGlobalMaxConcurrent(res.data.globalMaxConcurrentRequests);
    } finally {
      setRateLimitLoading(false);
    }
  };

  const saveRateLimitConfig = async () => {
    if (!rateLimitUser) return;
    if (rateLimitSaving) return;
    setRateLimitSaving(true);
    try {
      const res = await updateUserRateLimit(rateLimitUser.userId, {
        isExempt: rateLimitIsExempt,
        useCustomConfig: rateLimitUseCustom,
        maxRequestsPerMinute: rateLimitUseCustom ? rateLimitMaxRpm : undefined,
        maxConcurrentRequests: rateLimitUseCustom ? rateLimitMaxConcurrent : undefined,
      });
      if (!res.success) {
        toast.error(res.error?.message || '保存失败');
        return;
      }
      toast.success('已保存用户限流配置');
      setRateLimitOpen(false);
    } finally {
      setRateLimitSaving(false);
    }
  };

  const onUnlockEmergencyPassword = async (u: UserRow) => {
    if (!canManagePassword || u.userId === currentUserId || unlockingUserId) return;
    const planetUserId = (await systemDialog.prompt({
      title: '授权应急密码登录',
      message: `请通过可信渠道核实 ${u.displayName || u.username}（${u.username}）的星球用户 ID。切勿仅凭姓名授权。授权 24 小时内有效，最多成功登录 3 次，原有密码锁定仍生效。`,
      placeholder: '输入已核实的米多星球用户 ID',
      confirmText: '确认授权', cancelText: '取消',
    }))?.trim();
    if (!planetUserId) return;
    setUnlockingUserId(u.userId);
    try {
      const res = await unlockEmergencyPassword(u.userId, planetUserId);
      if (!res.success) {
        toast.error(res.error.message);
        return;
      }
      toast.success('已授权 3 次应急密码登录，24 小时内有效');
      await load();
    } catch {
      toast.error('未能确认授权结果，请刷新用户列表后核对。');
    } finally {
      setUnlockingUserId(null);
    }
  };

  const onUnlock = async (u: UserRow) => {
    if (!u?.userId) return;
    setUnlockingUserId(u.userId);
    try {
      const res = await unlockUser(u.userId);
      if (!res.success) return;
      await load();
    } finally {
      setUnlockingUserId(null);
    }
  };

  // （原先这里给头像做了 5px 内描边圈；现已按需求移除，避免卡顿/加载阶段露出“头像内边框”）

  const confirmTwice = async (opts: { title: string; message: string; tone?: 'neutral' | 'danger' }) => {
    const ok1 = await systemDialog.confirm({
      title: opts.title,
      message: opts.message,
      tone: opts.tone ?? 'neutral',
      confirmText: '继续',
      cancelText: '取消',
    });
    if (!ok1) return false;
    const ok2 = await systemDialog.confirm({
      title: '再次确认',
      message: opts.message,
      tone: opts.tone ?? 'neutral',
      confirmText: '确认执行',
      cancelText: '取消',
    });
    return ok2;
  };

  const roleLabel = (r: UserRow['role']) => getRoleMeta(r).label;

  const onToggleStatus = async (u: UserRow) => {
    if (!u?.userId) return;
    if (statusUpdatingUserId) return;
    const next: UserRow['status'] = u.status === 'Active' ? 'Disabled' : 'Active';
    const actionLabel = next === 'Disabled' ? '停用' : '启用';
    const ok = await confirmTwice({
      title: '确认修改状态',
      message: `用户：${u.username}\n操作：${actionLabel}\nuserId：${u.userId}`,
      tone: next === 'Disabled' ? 'danger' : 'neutral',
    });
    if (!ok) return;

    setStatusUpdatingUserId(u.userId);
    try {
      await updateUserStatus(u.userId, next);
      await load();
    } finally {
      setStatusUpdatingUserId(null);
    }
  };

  const onSetRole = async (u: UserRow, nextRole: UserRow['role']) => {
    if (!u?.userId) return;
    if (roleUpdatingUserId) return;
    if (u.role === nextRole) return;
    const ok = await confirmTwice({
      title: '确认切换角色',
      message: `用户：${u.username}\n角色：${roleLabel(u.role)} → ${roleLabel(nextRole)}\nuserId：${u.userId}`,
      tone: 'neutral',
    });
    if (!ok) return;

    setRoleUpdatingUserId(u.userId);
    try {
      await updateUserRole(u.userId, nextRole);
      await load();
    } finally {
      setRoleUpdatingUserId(null);
    }
  };

  const submitChangePassword = async () => {
    if (!pwdUser) return;
    if (!pwd.trim()) return;

    setPwdSubmitting(true);
    setPwdSubmitError(null);
    try {
      const res = await updateUserPassword(pwdUser.userId, pwd);
      if (!res.success) {
        setPwdSubmitError(res.error?.message || '修改失败');
        return;
      }
      setPwdOpen(false);
    } finally {
      setPwdSubmitting(false);
    }
  };

  const openForceExpire = (u: UserRow) => {
    setForceExpireTargetUser(u);
    setForceExpireError(null);
    setForceExpireSubmitting(false);
    setForceTargets({ admin: true, desktop: true });
    setForceExpireOpen(true);
  };

  const submitForceExpire = async () => {
    if (!forceExpireTargetUser) return;
    const targets: Array<'admin' | 'desktop'> = [];
    if (forceTargets.admin) targets.push('admin');
    if (forceTargets.desktop) targets.push('desktop');
    if (targets.length === 0) {
      setForceExpireError('请至少选择一个端（admin/desktop）');
      return;
    }

    setForceExpireSubmitting(true);
    setForceExpireError(null);
    try {
      const res = await forceExpireUser(forceExpireTargetUser.userId, targets);
      if (!res.success) {
        setForceExpireError(res.error?.message || '踢下线失败');
        return;
      }
      setForceExpireOpen(false);
    } finally {
      setForceExpireSubmitting(false);
    }
  };

  const handleForceExpireAll = async () => {
    const confirmed = await systemDialog.confirm({
      title: '一键过期所有令牌',
      message: '此操作将强制所有用户（包括您自己）重新登录。所有已签发的访问令牌和刷新令牌将立即失效。\n\n确定继续吗？',
      confirmText: '确定过期',
      cancelText: '取消',
      tone: 'danger',
    });
    if (!confirmed) return;

    try {
      const res = await forceExpireAll();
      if (!res.success) {
        toast.error('操作失败', res.error?.message || '一键过期失败');
        return;
      }
      toast.success('已过期所有令牌', `共 ${res.data.expiredCount} 个用户的令牌已失效，3 秒后将退出登录...`);
      // 请求已成功发送，等待 toast 显示后再退出
      setTimeout(() => {
        logout();
      }, 3000);
    } catch (error) {
      console.error('Force expire all error:', error);
      toast.error('操作失败', '一键过期时发生错误');
    }
  };

  const toggleUserSelection = (userId: string) => {
    setSelectedUserIds((prev) => {
      const next = new Set(prev);
      if (next.has(userId)) next.delete(userId);
      else next.add(userId);
      return next;
    });
  };

  const toggleSelectAll = () => {
    setSelectedUserIds((prev) => {
      const selectableIds = items.filter((u) => u.userId !== currentUserId).map((u) => u.userId);
      const allSelected = selectableIds.length > 0 && selectableIds.every((id) => prev.has(id));
      if (allSelected) return new Set();
      return new Set(selectableIds);
    });
  };

  const handleBulkDelete = async () => {
    if (selectedUserIds.size === 0) return;

    const usernames = items
      .filter((u) => selectedUserIds.has(u.userId))
      .map((u) => u.username)
      .join(', ');

    const ok1 = await systemDialog.confirm({
      title: '批量删除用户',
      message: `确定要删除以下 ${selectedUserIds.size} 个用户吗？\n\n${usernames}\n\n此操作不可撤销！`,
      tone: 'danger',
      confirmText: '继续',
      cancelText: '取消',
    });
    if (!ok1) return;

    const ok2 = await systemDialog.confirm({
      title: '再次确认',
      message: `即将永久删除 ${selectedUserIds.size} 个用户，确认执行？`,
      tone: 'danger',
      confirmText: '确认删除',
      cancelText: '取消',
    });
    if (!ok2) return;

    setBulkDeleting(true);
    try {
      const res = await bulkDeleteUsers(Array.from(selectedUserIds));
      if (!res.success) {
        toast.error('批量删除失败', res.error?.message || '未知错误');
        return;
      }
      toast.success('批量删除成功', `已删除 ${res.data.deletedCount} 个用户`);
      setSelectedUserIds(new Set());
      await load();
    } catch (error) {
      toast.error('批量删除失败', error instanceof Error ? error.message : '未知错误');
    } finally {
      setBulkDeleting(false);
    }
  };

  // Clear selection when page/filter changes
  useEffect(() => {
    setSelectedUserIds(new Set());
  }, [page, search, role, status]);

  const filters = (
    <>
      <Select
        aria-label="角色"
        value={role}
        onChange={(e) => {
          setRole((e.target.value as UserRow['role'] | '') ?? '');
          setPage(1);
        }}
        uiSize="sm"
        style={{ background: 'var(--bg-secondary)', borderColor: 'transparent' }}
        className={`${isMobile ? 'flex-1 min-w-0' : 'min-w-[72px]'} font-medium`}
      >
        <option value="">角色</option>
        {ALL_ROLES.map((r) => (
          <option key={r} value={r}>{getRoleMeta(r).label}</option>
        ))}
      </Select>

      <Select
        aria-label="状态"
        value={status}
        onChange={(e) => {
          setStatus((e.target.value as UserRow['status'] | '') ?? '');
          setPage(1);
        }}
        uiSize="sm"
        style={{ background: 'var(--bg-secondary)', borderColor: 'transparent' }}
        className={`${isMobile ? 'flex-1 min-w-0' : 'min-w-[72px]'} font-medium`}
      >
        <option value="">状态</option>
        <option value="Active">已启用</option>
        <option value="Disabled">禁用</option>
      </Select>
    </>
  );
  const management = (
    <>
      <Button variant="secondary" size={isMobile ? 'sm' : 'xs'} disabled={loading} onClick={() => { setToolsOpen(false); void load(); }}>
        <RefreshCw size={12} className="mr-1" />
        {loading ? '读取中...' : '刷新状态'}
      </Button>
      <Button variant="secondary" size={isMobile ? 'sm' : 'xs'} onClick={() => { setToolsOpen(false); void openMiduoConfig(); }}>
        <Link2 size={12} className="mr-1" />
        SSO 接入
      </Button>
      <Button variant="danger" size={isMobile ? 'sm' : 'xs'} onClick={() => { setToolsOpen(false); void handleForceExpireAll(); }}>
        一键过期
      </Button>
    </>
  );

  return (
    <div className="h-full min-h-0 flex flex-col gap-5 overflow-x-hidden">
      {/* 原先顶上单独一条带框的栏只写着「用户管理」，下面才是搜索和动作。标题留给读屏，工具行就是页头。 */}
      <h1 className="sr-only">用户管理</h1>
      <div className="flex min-h-0 flex-1 flex-col">
        <div className={`flex ${isMobile ? 'items-center gap-2' : 'flex-wrap items-center gap-2.5'}`}>
          <div className={`flex items-center gap-2.5 ${isMobile ? 'flex-1 min-w-0' : 'min-w-0'}`}>
            <div className={`${isMobile ? 'w-full min-w-0' : 'flex-1 min-w-[200px] max-w-[320px]'}`}>
              <div className="relative">
                <Search size={15} className="absolute left-3 top-1/2 -translate-y-1/2 text-token-muted" />
                <input
                  value={search}
                  onChange={(e) => {
                    setSearch(e.target.value);
                    setPage(1);
                  }}
                  className="toolbar-fill h-[34px] w-full pl-9 pr-4 text-[13px] text-token-primary"
                  aria-label="搜索用户名或昵称"
                  placeholder={isMobile ? '搜索用户' : '搜索用户名或昵称'}
                />
              </div>
            </div>

            {!isMobile && filters}
          </div>

          <div className={`toolbar-actions ${isMobile ? '' : 'ml-auto'} flex items-center gap-2 shrink-0 flex-wrap justify-end`}>
            {!isMobile && <TipsEntryButton compact />}
            {isMobile ? (
              <Button variant="secondary" size="sm" aria-label="筛选与管理" aria-haspopup="dialog" onClick={() => setToolsOpen(true)}>
                <SlidersHorizontal size={15} />
                {Number(!!role) + Number(!!status) || null}
              </Button>
            ) : management}
            <Button variant="primary" size={isMobile ? 'sm' : 'xs'} onClick={openCreateUser}>
              创建用户
            </Button>
          </div>
        </div>

        {isMobile && (
          <MobileBottomSheet open={toolsOpen} onClose={() => setToolsOpen(false)} title="筛选与管理">
            <div className="grid gap-4 px-4 pb-5">
              <div className="flex gap-2">{filters}</div>
              <div className="grid gap-2">{management}</div>
              <Button onClick={() => setToolsOpen(false)}>查看用户</Button>
            </div>
          </MobileBottomSheet>
        )}
        {loadError && (
          <div className="mt-2 text-xs" role="alert" style={{ color: 'var(--semantic-danger-text)' }}>
            用户状态更新失败，{observedAt !== null ? '当前展示上次读取结果' : '暂未读取到用户'}。请刷新重试。
          </div>
        )}

        {/* Bulk action bar */}
        {selectedUserIds.size > 0 && (
          <div
            className="mt-3 flex flex-wrap items-center gap-3 rounded-lg px-4 py-2.5"
            style={{
              background: 'rgba(239,68,68,0.08)',
              border: '1px solid rgba(239,68,68,0.25)',
            }}
          >
            <label className="flex items-center gap-2 cursor-pointer shrink-0">
              <input
                type="checkbox"
                checked={items.filter((u) => u.userId !== currentUserId).length > 0 && items.filter((u) => u.userId !== currentUserId).every((u) => selectedUserIds.has(u.userId))}
                onChange={toggleSelectAll}
                className="accent-[var(--accent-gold)]"
              />
              <span className="text-[12px] font-medium text-token-primary">
                全选
              </span>
            </label>
            <span className="text-[12px] text-token-secondary">
              已选 {selectedUserIds.size} 个用户
            </span>
            <div className="ml-auto flex items-center gap-2">
              <Button
                variant="ghost"
                size="xs"
                onClick={() => setSelectedUserIds(new Set())}
              >
                取消选择
              </Button>
              <Button
                variant="danger"
                size="xs"
                disabled={bulkDeleting}
                onClick={handleBulkDelete}
              >
                <Trash2 size={12} className="mr-1" />
                {bulkDeleting ? '删除中...' : `批量删除 (${selectedUserIds.size})`}
              </Button>
            </div>
          </div>
        )}

        <div
          className="mt-3 min-h-0 flex-1 overflow-auto"
        >
          {loading ? (
            <MapSectionLoader />
          ) : items.length === 0 ? (
            <div className="py-12 text-center text-sm text-token-muted">
              {loadError ? '暂未读取到用户，请刷新重试' : '暂无数据'}
            </div>
          ) : (
            <div className="overflow-x-auto">
              <table className="users-directory w-full min-w-[1100px] text-[12px]">
                <thead>
                  <tr style={{ borderBottom: '1px solid var(--border-primary)' }}>
                    <th className="text-left py-2 px-2 font-medium w-8" style={{ color: 'var(--text-tertiary)' }}>
                      <label className="contents max-md:inline-flex max-md:size-11 max-md:items-center max-md:justify-center">
                        <input
                          type="checkbox"
                          aria-label="选择本页全部用户"
                          checked={items.filter((u) => u.userId !== currentUserId).length > 0 && items.filter((u) => u.userId !== currentUserId).every((u) => selectedUserIds.has(u.userId))}
                          onChange={toggleSelectAll}
                          className="accent-[var(--accent-gold)]"
                        />
                      </label>
                    </th>
                    <th className="text-left py-2 px-2 font-medium" style={{ color: 'var(--text-tertiary)' }}>用户</th>
                    <th className="text-center py-2 px-2 font-medium" style={{ color: 'var(--text-tertiary)' }}>角色</th>
                    <th className="text-center py-2 px-2 font-medium" style={{ color: 'var(--text-tertiary)' }}>
                      <span title="系统角色 key（决定后台权限）。空值表示走业务角色兜底：ADMIN→admin / 其它→none">权限</span>
                    </th>
                    <th className="text-center py-2 px-2 font-medium" style={{ color: 'var(--text-tertiary)' }}>米多 SSO</th>
                    <th className="text-center py-2 px-2 font-medium" style={{ color: 'var(--text-tertiary)' }}>状态</th>
                    <th className="text-center py-2 px-2 font-medium" style={{ color: 'var(--text-tertiary)' }}>
                      <span title="加入的群组数">群组</span>
                    </th>
                    <th className="text-center py-2 px-2 font-medium" style={{ color: 'var(--text-tertiary)' }}>
                      <span title="近30天生图任务">任务</span>
                    </th>
                    <th className="text-center py-2 px-2 font-medium" style={{ color: 'var(--text-tertiary)' }}>
                      <span title="近30天生成图片">图片</span>
                    </th>
                    <th className="text-center py-2 px-2 font-medium" style={{ color: 'var(--text-tertiary)' }}>
                      <span title="近30天缺陷数">缺陷</span>
                    </th>
                    <th className="text-left py-2 px-2 font-medium" style={{ color: 'var(--text-tertiary)' }}>最后活跃</th>
                    <th className="text-left py-2 px-2 font-medium" style={{ color: 'var(--text-tertiary)' }}>创建时间</th>
                    <th className="text-right py-2 px-2 font-medium w-10" style={{ color: 'var(--text-tertiary)' }}>操作</th>
                  </tr>
                </thead>
                <tbody>
                  {items.map((u) => {
                    const displayName = (u.displayName || u.username).trim();
                    const isBot = String(u.userType ?? '').toLowerCase() === 'bot';
                    const rm = getRoleMeta(u.role);
                    return (
                      <tr
                        key={u.userId}
                        data-expanded={expandedUserId === u.userId}
                        className="group transition-colors hover-bg-soft/[0.03]"
                        style={{ borderBottom: '1px solid var(--border-primary)' }}
                      >
                        {/* 选择框 */}
                        <td data-field="选择" className="py-2 px-2">
                          {u.userId !== currentUserId ? (
                            <label className="contents max-md:inline-flex max-md:size-11 max-md:items-center max-md:justify-center">
                              <input
                                type="checkbox"
                                aria-label={`选择 ${displayName}`}
                                checked={selectedUserIds.has(u.userId)}
                                onChange={() => toggleUserSelection(u.userId)}
                                className="accent-[var(--accent-gold)] cursor-pointer"
                              />
                            </label>
                          ) : <span className="inline-block w-[13px]" />}
                        </td>

                        {/* 用户信息：头像 + 名称 + 用户名 */}
                        <td data-field="用户" className="py-2 px-2">
                          <div className="flex items-center gap-2.5">
                            <UserProfilePopover
                              userId={u.userId}
                              username={u.username}
                              userType={u.userType}
                              botKind={u.botKind}
                              avatarFileName={u.avatarFileName}
                              avatarUrl={u.avatarUrl}
                              role={u.role}
                              onChangeAvatar={() => openChangeAvatar(u)}
                            >
                              <div className="surface-thumb-hover relative h-8 w-8 rounded-md overflow-hidden shrink-0 cursor-pointer border border-token-subtle transition-colors">
                                <UserAvatar
                                  src={resolveAvatarUrl({
                                    username: u.username,
                                    userType: u.userType,
                                    botKind: u.botKind,
                                    avatarFileName: u.avatarFileName ?? null,
                                    avatarUrl: u.avatarUrl,
                                  })}
                                  alt="avatar"
                                  className="h-full w-full object-cover"
                                />
                                {isBot && (
                                  <span
                                    className="absolute -bottom-0.5 -right-0.5 h-3 w-3 rounded-full flex items-center justify-center border-[1.5px]"
                                    style={{ background: 'rgba(34,197,94,0.9)', borderColor: 'rgba(0,0,0,0.5)', color: '#fff' }}
                                    title="机器人"
                                  >
                                    <svg className="w-1.5 h-1.5" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.5">
                                      <path strokeLinecap="round" strokeLinejoin="round" d="M12 3v2m-6 7a6 6 0 0112 0v5a3 3 0 01-3 3H9a3 3 0 01-3-3v-5z" />
                                    </svg>
                                  </span>
                                )}
                              </div>
                            </UserProfilePopover>
                            {isMobile ? (
                              <button type="button" className="min-h-11 min-w-0 flex-1 text-left"
                                aria-expanded={expandedUserId === u.userId}
                                aria-label={`${displayName} 的账号详情`}
                                onClick={() => setExpandedUserId(prev => prev === u.userId ? null : u.userId)}>
                                <span className="block text-sm font-semibold text-token-primary">
                                  {displayName}{isBot && ' · BOT'}
                                </span>
                                <span className="block text-xs text-token-secondary">@{u.username}</span>
                                <span className="text-xs font-medium text-token-secondary">{expandedUserId === u.userId ? '收起详情' : '展开详情'}</span>
                              </button>
                            ) : (
                              <div className="min-w-0">
                              <div className="flex items-center gap-1.5">
                                <span className="text-[12px] font-semibold truncate max-w-[140px] text-token-primary" title={displayName}>
                                  {displayName}
                                </span>
                                {isBot && (
                                  <span className="shrink-0 text-[9px] font-medium px-1 py-0 rounded" style={{ background: 'rgba(34,197,94,0.12)', color: 'var(--accent-fg-success)' }}>
                                    BOT
                                  </span>
                                )}
                              </div>
                              <div className="text-[11px] truncate text-token-muted" title={`@${u.username}`}>
                                @{u.username}
                              </div>
                            </div>
                            )}
                          </div>
                        </td>

                        {/* 角色 */}
                        <td data-field="角色" className="py-2 px-2 text-center whitespace-nowrap">
                          <span
                            className="inline-flex items-center gap-0.5 text-[10px] font-bold px-1.5 py-0.5 rounded"
                            style={{ background: rm.bg, border: `1px solid ${rm.border}`, color: rm.color }}
                          >
                            <rm.icon size={10} />
                            {rm.label}
                          </span>
                        </td>

                        {/* 权限（systemRoleKey）*/}
                        <td data-field="权限" className="py-2 px-2 text-center whitespace-nowrap">
                          {u.systemRoleKey ? (
                            <span
                              className="inline-block text-[10px] font-mono px-1.5 py-0.5 rounded"
                              style={{ background: 'var(--bg-elevated)', border: '1px solid var(--border-default)', color: 'var(--text-primary)' }}
                              title="系统角色 key"
                            >
                              {u.systemRoleKey}
                            </span>
                          ) : (
                            <span
                              className="inline-block text-[10px] font-mono px-1.5 py-0.5 rounded"
                              style={{ background: 'rgba(156,163,175,0.1)', color: 'var(--text-muted)' }}
                              title={u.role === 'ADMIN' ? '未显式设置；按业务角色兜底为 admin' : '未显式设置；按业务角色兜底为 none（无后台权限）'}
                            >
                              {u.role === 'ADMIN' ? '(admin*)' : '(none*)'}
                            </span>
                          )}
                        </td>

                        {/* 米多 SSO */}
                        <td data-field="米多 SSO" className="py-2 px-2 text-center whitespace-nowrap">
                          {u.miduoSsoSubjectMasked ? (
                            <span
                              className="inline-flex items-center gap-1 text-[10px] font-mono px-1.5 py-0.5 rounded"
                              style={{ background: 'rgba(34,197,94,0.10)', color: 'var(--semantic-success-text)', border: '1px solid rgba(34,197,94,0.20)' }}
                              title={u.miduoSsoDisplayNameSnapshot || '已绑定'}
                            >
                              {u.miduoSsoSubjectMasked}
                            </span>
                          ) : (
                            <span className="text-[10px]" style={{ color: 'var(--text-tertiary)' }}>未绑定</span>
                          )}
                        </td>

                        {/* 账户启用状态独立于临时登录限制；两者可以同时存在。 */}
                        <td data-field="状态" className="py-2 px-2 text-center whitespace-nowrap">
                          {u.status === 'Active' ? (
                            <span className="inline-block text-[10px] font-medium px-1.5 py-0.5 rounded" style={{ background: 'rgba(34,197,94,0.12)', color: 'var(--semantic-success-text)' }}>
                              已启用
                            </span>
                          ) : (
                            <span className="inline-block text-[10px] font-medium px-1.5 py-0.5 rounded" style={{ background: 'rgba(156,163,175,0.12)', color: 'var(--semantic-neutral-text)' }}>
                              已禁用
                            </span>
                          )}
                          {u.emergencyPasswordRemaining != null && (
                            <div className="mt-1 text-[11px] text-token-secondary">
                              {u.emergencyPasswordRemaining === 0 ? '应急密码未授权或已用完' : `应急密码剩余 ${u.emergencyPasswordRemaining} 次`}
                            </div>
                          )}
                          <div className="mt-1 text-[10px]" style={{ color: isLockedUser(u) ? 'var(--semantic-danger-text)' : 'var(--text-tertiary)' }}>
                            {isLockedUser(u) ? '登录暂时锁定' : (u.isLocked === false || typeof u.lockoutRemainingSeconds === 'number') ? '读取时未锁定' : '登录限制未确认'}
                          </div>
                        </td>

                        {/* 群组数 */}
                        <td data-field="群组" className="py-2 px-2 text-center">
                          <StatCell icon={FolderOpen} value={u.groupCount} />
                        </td>

                        {/* 任务数 (30d) */}
                        <td data-field="任务（30 天）" className="py-2 px-2 text-center">
                          <StatCell icon={Zap} value={u.totalRunCount} />
                        </td>

                        {/* 图片数 (30d) */}
                        <td data-field="图片（30 天）" className="py-2 px-2 text-center">
                          <StatCell icon={Image} value={u.totalImageCount} />
                        </td>

                        {/* 缺陷数 (30d) */}
                        <td data-field="缺陷（30 天）" className="py-2 px-2 text-center">
                          <StatCell icon={Bug} value={u.defectCount} />
                        </td>

                        {/* 最后活跃 */}
                        <td data-field="最后活跃" className="py-2 px-2 whitespace-nowrap text-token-muted">
                          {fmtRelativeTime(u.lastActiveAt || u.lastLoginAt) || (
                            <span style={{ color: 'var(--text-tertiary)' }}>-</span>
                          )}
                        </td>

                        {/* 创建时间 */}
                        <td data-field="创建时间" className="py-2 px-2 whitespace-nowrap text-token-muted">
                          {u.createdAt ? new Date(u.createdAt).toLocaleDateString() : '-'}
                        </td>

                        {/* 操作 */}
                        <td data-field="操作" className="py-2 px-2 text-right">
                          <DropdownMenu.Root>
                            <DropdownMenu.Trigger asChild>
                              <button
                                type="button"
                                className="inline-flex items-center justify-center h-6 w-6 rounded transition-colors opacity-0 group-hover:opacity-100 hover-bg-soft text-token-secondary"
                                aria-label="更多操作"
                              >
                                <MoreVertical size={14} />
                              </button>
                            </DropdownMenu.Trigger>
                            <DropdownMenu.Portal>
                              <DropdownMenu.Content
                                side="bottom"
                                align="end"
                                sideOffset={4}
                                className="users-row-menu rounded-lg p-1 min-w-[160px]"
                                style={{ zIndex: 90, ...glassPanel }}
                              >
                                <DropdownMenu.Item
                                  className="flex items-center gap-2 rounded px-2.5 py-1.5 text-[12px] outline-none cursor-pointer hover-bg-soft"
                                  style={{ color: u.status === 'Active' ? 'rgba(239,68,68,0.9)' : 'rgba(34,197,94,0.9)' }}
                                  disabled={statusUpdatingUserId === u.userId}
                                  onSelect={(e) => { e.preventDefault(); onToggleStatus(u); }}
                                >
                                  {statusUpdatingUserId === u.userId ? '处理中...' : u.status === 'Active' ? '停用账户' : '启用账户'}
                                </DropdownMenu.Item>

                                <DropdownMenu.Separator className="h-px my-1" style={{ background: 'var(--nested-block-border)' }} />

                                <DropdownMenu.Sub>
                                  <DropdownMenu.SubTrigger
                                    className="flex items-center justify-between gap-2 rounded px-2.5 py-1.5 text-[12px] outline-none cursor-pointer hover-bg-soft text-token-primary"
                                  >
                                    切换角色
                                    <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2"><path d="M9 18l6-6-6-6" /></svg>
                                  </DropdownMenu.SubTrigger>
                                  <DropdownMenu.Portal>
                                    <DropdownMenu.SubContent sideOffset={4} className="rounded-lg p-1 min-w-[120px] max-h-[320px] overflow-auto" style={{ zIndex: 91, ...glassPanel }}>
                                      {ALL_ROLES.map((r) => {
                                        const meta = getRoleMeta(r);
                                        const Icon = meta.icon;
                                        return (
                                          <DropdownMenu.Item
                                            key={r}
                                            className="flex items-center gap-2 rounded px-2.5 py-1.5 text-[12px] outline-none cursor-pointer hover-bg-soft"
                                            style={{ color: u.role === r ? meta.color : 'var(--text-primary)' }}
                                            disabled={roleUpdatingUserId === u.userId || u.role === r}
                                            onSelect={(e) => { e.preventDefault(); onSetRole(u, r); }}
                                          >
                                            <Icon size={13} style={{ color: meta.color, flexShrink: 0 }} />
                                            {meta.label}
                                            {u.role === r && <span className="w-1.5 h-1.5 rounded-full ml-auto" style={{ background: meta.color }} />}
                                          </DropdownMenu.Item>
                                        );
                                      })}
                                    </DropdownMenu.SubContent>
                                  </DropdownMenu.Portal>
                                </DropdownMenu.Sub>

                                <DropdownMenu.Separator className="h-px my-1" style={{ background: 'var(--nested-block-border)' }} />

                                {canManagePassword && u.userId !== currentUserId && u.status === 'Active' && isHumanUser(u) && u.emergencyPasswordRemaining === 0 && (
                                  <DropdownMenu.Item
                                    className="flex items-center gap-2 rounded px-2.5 py-1.5 text-[12px] outline-none cursor-pointer hover-bg-soft text-token-primary"
                                    disabled={!!unlockingUserId}
                                    onSelect={() => void onUnlockEmergencyPassword(u)}
                                  >
                                    授权或解锁应急密码登录
                                  </DropdownMenu.Item>
                                )}
                                {isLockedUser(u) && (
                                  <DropdownMenu.Item
                                    className="flex items-center gap-2 rounded px-2.5 py-1.5 text-[12px] outline-none cursor-pointer hover-bg-soft text-token-primary"
                                    disabled={unlockingUserId === u.userId}
                                    onSelect={(e) => { e.preventDefault(); onUnlock(u); }}
                                  >
                                    {unlockingUserId === u.userId ? '解除中...' : '解除锁定'}
                                  </DropdownMenu.Item>
                                )}
                                {isHumanUser(u) && (
                                  <DropdownMenu.Item
                                    className="flex items-center gap-2 rounded px-2.5 py-1.5 text-[12px] outline-none cursor-pointer hover-bg-soft text-token-primary"
                                    onSelect={(e) => { e.preventDefault(); openChangeDisplayName(u); }}
                                  >
                                    <Pencil size={12} /> 修改姓名
                                  </DropdownMenu.Item>
                                )}
                                <DropdownMenu.Item
                                  className="flex items-center gap-2 rounded px-2.5 py-1.5 text-[12px] outline-none cursor-pointer hover-bg-soft text-token-primary"
                                  onSelect={(e) => { e.preventDefault(); openChangeAvatar(u); }}
                                >
                                  修改头像
                                </DropdownMenu.Item>
                                <DropdownMenu.Item
                                  className="flex items-center gap-2 rounded px-2.5 py-1.5 text-[12px] outline-none cursor-pointer hover-bg-soft text-token-primary"
                                  onSelect={(e) => { e.preventDefault(); openChangePassword(u); }}
                                >
                                  修改密码
                                </DropdownMenu.Item>
                                <DropdownMenu.Item
                                  className="flex items-center gap-2 rounded px-2.5 py-1.5 text-[12px] outline-none cursor-pointer hover-bg-soft text-token-primary"
                                  onSelect={(e) => { e.preventDefault(); openForceExpire(u); }}
                                >
                                  一键过期
                                </DropdownMenu.Item>
                                {canAuthzManage && (
                                  <DropdownMenu.Item
                                    className="flex items-center gap-2 rounded px-2.5 py-1.5 text-[12px] outline-none cursor-pointer hover-bg-soft text-token-primary"
                                    onSelect={(e) => { e.preventDefault(); void openUserAuthz(u); }}
                                  >
                                    后台权限
                                  </DropdownMenu.Item>
                                )}
                                <DropdownMenu.Item
                                  className="flex items-center gap-2 rounded px-2.5 py-1.5 text-[12px] outline-none cursor-pointer hover-bg-soft text-token-primary"
                                  onSelect={(e) => { e.preventDefault(); void openRateLimitConfig(u); }}
                                >
                                  <Gauge size={12} /> 限流配置
                                </DropdownMenu.Item>

                                <DropdownMenu.Separator className="h-px my-1" style={{ background: 'var(--nested-block-border)' }} />

                                <DropdownMenu.Item
                                  className="flex items-center gap-2 rounded px-2.5 py-1.5 text-[12px] outline-none cursor-pointer hover-bg-soft text-token-primary"
                                  disabled={switchingUserId === u.userId}
                                  onSelect={(e) => { e.preventDefault(); onSwitchToUser(u); }}
                                >
                                  <UserCog size={12} /> {switchingUserId === u.userId ? '切换中...' : '切换登录'}
                                </DropdownMenu.Item>

                                <DropdownMenu.Separator className="h-px my-1" style={{ background: 'var(--nested-block-border)' }} />

                                <DropdownMenu.Item
                                  className="flex items-center gap-2 rounded px-2.5 py-1.5 text-[12px] outline-none cursor-pointer hover-bg-soft text-token-primary"
                                  onSelect={(e) => { e.preventDefault(); navigate(`/logs?tab=llm&userId=${encodeURIComponent(u.userId)}`); }}
                                >
                                  LLM 日志
                                </DropdownMenu.Item>
                                <DropdownMenu.Item
                                  className="flex items-center gap-2 rounded px-2.5 py-1.5 text-[12px] outline-none cursor-pointer hover-bg-soft text-token-primary"
                                  onSelect={(e) => { e.preventDefault(); navigate(`/logs?tab=system&userId=${encodeURIComponent(u.userId)}`); }}
                                >
                                  系统日志
                                </DropdownMenu.Item>
                              </DropdownMenu.Content>
                            </DropdownMenu.Portal>
                          </DropdownMenu.Root>
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
          )}
        </div>

        {/* 翻页跟着计数靠左：右下角是全局通知铃的位置，「下一页」原先正好压在它下面 */}
        <div className="mt-3 flex flex-wrap items-center gap-x-4 gap-y-2 border-t border-token-subtle pt-3 max-md:flex-col max-md:items-stretch">
          <div className="flex min-w-0 flex-wrap gap-x-3 text-[12px] text-token-muted">
            <span>共 {total} 人 · 第 {page} / {Math.max(1, Math.ceil(total / 50))} 页</span>
            <span role="status">
              {observedAt !== null && <>状态读取于 {new Date(observedAt).toLocaleTimeString('zh-CN', { hour12: false })}。账号启用与登录临时限制分别显示。</>}
            </span>
          </div>
          <div className="flex items-center gap-1.5 max-md:justify-end">
            <Button
              variant="secondary"
              size="xs"
              disabled={page <= 1}
              onClick={() => setPage((p) => Math.max(1, p - 1))}
            >
              上一页
            </Button>
            <Button
              variant="secondary"
              size="xs"
              disabled={page >= Math.ceil(total / 50)}
              onClick={() => setPage((p) => p + 1)}
            >
              下一页
            </Button>
          </div>
        </div>
      </div>

      <Dialog
        open={createOpen}
        onOpenChange={(v) => {
          setCreateOpen(v);
          if (!v) {
            setCreateUsername('');
            setCreateDisplayName('');
            setCreateDisplayNameManuallyEdited(false);
            setCreateRole('DEV');
            setCreatePwd('');
            setCreateSystemRoleKey('agent_tester');
            setCreateMiduoMobile('');
            setCreateError(null);
            setCreateSubmitting(false);
          }
        }}
        title="创建用户"
        description="创建账号（用户名）+ 密码 + 角色 + 权限"
        content={
          <div className="space-y-4">
            {/* 第一行：头像 + 用户名 + 显示名称 */}
            <div className="flex items-start gap-4">
              {/* 头像预览（点击提示创建后可修改） */}
              <div className="shrink-0">
                <div
                  className="h-16 w-16 rounded-lg overflow-hidden flex items-center justify-center relative group cursor-pointer bg-token-input-hover border border-token-default"
                  title="创建成功后可设置头像"
                  onClick={() => toast.info('提示', '请先完成用户创建，创建成功后将自动弹出头像设置')}
                >
                  <UserAvatar
                    src={resolveNoHeadAvatarUrl()}
                    alt="default avatar"
                    className="h-full w-full object-cover transition-opacity group-hover:opacity-70"
                  />
                  {/* 悬浮提示 */}
                  <div className="absolute inset-0 flex items-center justify-center bg-black/50 opacity-0 group-hover:opacity-100 transition-opacity">
                    <Pencil size={16} className="text-token-primary" />
                  </div>
                </div>
                <div className="text-[10px] text-center mt-1 text-token-muted">
                  创建后可改
                </div>
              </div>

              {/* 用户名 + 显示名称 */}
              <div className="flex-1 grid grid-cols-2 gap-3">
                <div>
                  <div className="text-sm font-semibold text-token-secondary">用户名</div>
                  <input
                    value={createUsername}
                    onChange={(e) => {
                      const val = e.target.value;
                      setCreateUsername(val);
                      setCreateError(null);
                      // 自动同步到显示名称（如果没有手动编辑过）
                      if (!createDisplayNameManuallyEdited) {
                        setCreateDisplayName(val);
                      }
                    }}
                    className="mt-1.5 h-9 w-full rounded-lg px-3 text-sm outline-none bg-token-input border border-token-default text-token-primary"
                    placeholder="4-32位"
                    autoComplete="off"
                  />
                </div>
                <div>
                  <div className="text-sm font-semibold text-token-secondary">显示名称</div>
                  <input
                    value={createDisplayName}
                    onChange={(e) => {
                      setCreateDisplayName(e.target.value);
                      setCreateDisplayNameManuallyEdited(true);
                      setCreateError(null);
                    }}
                    className="mt-1.5 h-9 w-full rounded-lg px-3 text-sm outline-none bg-token-input border border-token-default text-token-primary"
                    placeholder="自动同步"
                    autoComplete="off"
                  />
                </div>
              </div>
            </div>

            {/* 第二行：密码 */}
            <div className="grid grid-cols-2 gap-3">
              <div>
                <div className="text-sm font-semibold text-token-secondary">密码</div>
                <input
                  value={createPwd}
                  onChange={(e) => {
                    setCreatePwd(e.target.value);
                    setCreateError(null);
                  }}
                  type="password"
                  className="mt-1.5 h-9 w-full rounded-lg px-3 text-sm outline-none bg-token-input border border-token-default text-token-primary"
                  placeholder="设置登录密码"
                  autoComplete="new-password"
                />
              </div>
              <div>
                <div className="text-sm font-semibold text-token-secondary">米多手机号</div>
                <input
                  value={createMiduoMobile}
                  onChange={(e) => {
                    setCreateMiduoMobile(e.target.value);
                    setCreateError(null);
                  }}
                  className="mt-1.5 h-9 w-full rounded-lg px-3 text-sm outline-none bg-token-input border border-token-default text-token-primary"
                  placeholder="可选，仅保存 hash"
                  autoComplete="off"
                />
              </div>
            </div>

            {/* 第三行：角色 + 权限（等高布局） */}
            <div className="grid grid-cols-2 gap-4 items-stretch">
              {/* 角色选择 */}
              <div className="flex flex-col">
                <div className="text-sm font-semibold mb-2 text-token-secondary">角色</div>
                <div
                  className="rounded-lg p-2 space-y-1 flex-1 overflow-y-auto max-h-[260px] bg-token-nested border border-token-subtle"
                >
                  {ALL_ROLES.map((key) => {
                    const meta = getRoleMeta(key);
                    return (
                      <label
                        key={key}
                        className="flex items-center gap-2 px-2 py-1.5 rounded cursor-pointer transition-colors hover-bg-soft"
                      >
                        <input
                          type="radio"
                          name="createRole"
                          value={key}
                          checked={createRole === key}
                          onChange={() => setCreateRole(key)}
                          className="accent-[var(--accent-gold)]"
                        />
                        <span className="text-[12px] font-medium text-token-primary">{key}</span>
                        <span className="text-[11px] text-token-muted">{meta.label}</span>
                      </label>
                    );
                  })}
                </div>
              </div>

              {/* 权限选择 */}
              <div className="flex flex-col">
                <div className="text-sm font-semibold mb-2 text-token-secondary">权限</div>
                <div
                  className="rounded-lg p-2 space-y-1 flex-1 bg-token-nested border border-token-subtle"
                >
                  {(createSystemRoles.length > 0 ? createSystemRoles : [
                    { key: 'admin', name: '管理员' },
                    { key: 'operator', name: '运营/运维' },
                    { key: 'viewer', name: '只读' },
                    { key: 'agent_tester', name: 'Agent 体验者' },
                    { key: 'none', name: '无权限' },
                  ]).map((r) => (
                    <label
                      key={r.key}
                      className="flex items-center gap-2 px-2 py-1.5 rounded cursor-pointer transition-colors hover-bg-soft"
                    >
                      <input
                        type="radio"
                        name="createSystemRole"
                        value={r.key}
                        checked={createSystemRoleKey === r.key}
                        onChange={() => setCreateSystemRoleKey(r.key)}
                        className="accent-[var(--accent-gold)]"
                      />
                      <span className="text-[12px] text-token-primary">{r.name}</span>
                    </label>
                  ))}
                </div>
              </div>
            </div>

            {/* 错误提示 */}
            {!createUsernameOk && createUsername.trim().length > 0 && (
              <div className="text-sm" style={{ color: 'var(--accent-fg-danger)' }}>
                用户名不合法：4-32 位，仅字母/数字/下划线
              </div>
            )}

            {createError && (
              <div
                className="rounded-lg px-3 py-2 text-sm"
                style={{ background: 'rgba(239,68,68,0.10)', border: '1px solid rgba(239,68,68,0.28)', color: 'var(--accent-fg-danger)' }}
              >
                {createError}
              </div>
            )}

            {/* 按钮 */}
            <div className="flex items-center justify-end gap-2 pt-1">
              <Button variant="ghost" size="sm" onClick={() => setCreateOpen(false)} disabled={createSubmitting}>
                取消
              </Button>
              <Button
                variant="primary"
                size="sm"
                onClick={submitCreateUser}
                disabled={createSubmitting || !createUsernameOk || !createPwdNonEmptyOk}
              >
                {createSubmitting ? '创建中...' : '确认创建'}
              </Button>
            </div>
          </div>
        }
      />

      <Dialog
        open={miduoConfigOpen}
        onOpenChange={open => { if (!miduoConfigSaving && !miduoImportSubmitting) setMiduoConfigOpen(open); }}
        title="SSO 接入"
        maxWidth={820}
        content={
          <div className="space-y-4">
            {miduoConfigLoading ? (
              <MapSectionLoader />
            ) : (
              <>
                {loginConfig?.availableMethods && canManagePassword && (
                  <>
                    <div className="flex gap-2" role="group" aria-label="登录设置">
                      <Button size="sm" variant={editingPage ? 'primary' : 'secondary'} aria-pressed={editingPage}
                        disabled={miduoConfigSaving || miduoImportSubmitting} onClick={() => { setEditingPage(true); setMiduoConfigError(null); }}>登录页</Button>
                      <Button size="sm" variant={!editingPage ? 'primary' : 'secondary'} aria-pressed={!editingPage}
                        disabled={miduoConfigSaving || miduoImportSubmitting} onClick={() => { setEditingPage(false); setMiduoConfigError(null); }}>企业接入与绑定</Button>
                    </div>
                    <div hidden={!editingPage}>
                      <LoginPageEditor config={loginConfig} saving={miduoConfigSaving} onSave={saveLoginPage} />
                    </div>
                  </>
                )}
                {miduoConfigError && <p role="alert" className="text-sm text-token-primary">{miduoConfigError}</p>}
                <div className="space-y-4" hidden={!loginConfig || (!!loginConfig.availableMethods && canManagePassword && editingPage)}>
                <div className="rounded-lg p-3 bg-token-nested border border-token-subtle">
                  <div className="flex items-center justify-between gap-2">
                    <div>
                      <div className="text-sm font-semibold text-token-secondary">第一步：粘贴交接信息</div>
                      <div className="mt-0.5 text-[12px] text-token-muted">直接粘贴 APP00013 交接 Markdown，系统会自动填 appCode、密钥、回调地址。</div>
                    </div>
                    <Button variant="secondary" size="xs" onClick={applyMiduoHandoffText} disabled={!miduoHandoffText.trim()}>
                      自动识别
                    </Button>
                  </div>
                  <textarea
                    value={miduoHandoffText}
                    onChange={(e) => setMiduoHandoffText(e.target.value)}
                    className="mt-3 min-h-[88px] w-full rounded-lg px-3 py-2 text-sm outline-none font-mono bg-token-input border border-token-default text-token-primary"
                    placeholder="把 APP00013 接入交付信息粘贴到这里"
                  />
                </div>

                <div className="text-sm font-semibold text-token-secondary">第二步：确认并保存配置</div>
                <label className="flex items-center gap-2 text-sm text-token-primary">
                  <input
                    type="checkbox"
                    checked={miduoEnabled}
                    onChange={(e) => setMiduoEnabled(e.target.checked)}
                    className="accent-[var(--accent-gold)]"
                  />
                  启用米多星球 SSO 接入
                </label>
                <div className="grid grid-cols-2 gap-3">
                  <div>
                    <div className="text-sm font-semibold text-token-secondary">Base URL</div>
                    <input
                      value={miduoBaseUrl}
                      onChange={(e) => setMiduoBaseUrl(e.target.value)}
                      className="mt-1.5 h-9 w-full rounded-lg px-3 text-sm outline-none bg-token-input border border-token-default text-token-primary"
                      placeholder="https://admin.example.com"
                    />
                  </div>
                  <div>
                    <div className="text-sm font-semibold text-token-secondary">appCode</div>
                    <input
                      value={miduoAppCode}
                      onChange={(e) => setMiduoAppCode(e.target.value)}
                      className="mt-1.5 h-9 w-full rounded-lg px-3 text-sm outline-none bg-token-input border border-token-default text-token-primary"
                      placeholder="APP00013"
                    />
                  </div>
                </div>
                <div>
                  <div className="text-sm font-semibold text-token-secondary">
                    appSecret {miduoHasSecret ? '（已配置，留空则不修改）' : ''}
                  </div>
                  <input
                    value={miduoAppSecret}
                    onChange={(e) => setMiduoAppSecret(e.target.value)}
                    type="password"
                    className="mt-1.5 h-9 w-full rounded-lg px-3 text-sm outline-none bg-token-input border border-token-default text-token-primary"
                    placeholder={miduoHasSecret ? '留空保持原密钥' : '输入 appSecret'}
                    autoComplete="new-password"
                  />
                </div>
                <div>
                  <div className="text-sm font-semibold text-token-secondary">回调地址</div>
                  <input
                    value={miduoRedirectUri}
                    onChange={(e) => setMiduoRedirectUri(e.target.value)}
                    className="mt-1.5 h-9 w-full rounded-lg px-3 text-sm outline-none bg-token-input border border-token-default text-token-primary"
                    placeholder={`${window.location.origin}/login`}
                  />
                </div>
                <div>
                  <div className="text-sm font-semibold text-token-secondary">登录项名称</div>
                  <input
                    value={miduoLabel}
                    onChange={(e) => setMiduoLabel(e.target.value)}
                    className="mt-1.5 h-9 w-full rounded-lg px-3 text-sm outline-none bg-token-input border border-token-default text-token-primary"
                    placeholder="米多星球"
                  />
                </div>
                <div className="flex items-center justify-end gap-2 border-b border-token-subtle pb-4">
                  <Button variant="primary" size="sm" onClick={saveMiduoConfig} disabled={miduoConfigSaving}>
                    {miduoConfigSaving ? '保存中...' : '保存配置'}
                  </Button>
                </div>

                <div className="rounded-lg p-3 bg-token-nested border border-token-subtle">
                  <div className="flex items-center justify-between gap-2">
                    <div>
                      <div className="text-sm font-semibold text-token-secondary">第三步：导入用户绑定</div>
                      <div className="mt-0.5 text-[12px] text-token-muted">生成模板后只需要补手机号。每行格式：用户名 姓名 手机号。</div>
                    </div>
                    <Button variant="secondary" size="xs" onClick={fillMiduoBindingTemplate}>
                      生成当前列表模板
                    </Button>
                  </div>
                  <textarea
                    value={miduoImportText}
                    onChange={(e) => setMiduoImportText(e.target.value)}
                    className="mt-3 min-h-[180px] w-full rounded-lg px-3 py-2 text-sm outline-none font-mono bg-token-input border border-token-default text-token-primary"
                    placeholder={'zhangsan 张三 13800001111\nlisi 李四 13900002222'}
                  />
                  {miduoImportResult && (
                    <div className="mt-3 rounded-lg px-3 py-2 text-sm bg-token-input border border-token-default text-token-primary">
                      <div>成功 {miduoImportResult.importedCount} 条，失败 {miduoImportResult.failedCount} 条</div>
                      {miduoImportResult.failedItems.length > 0 && (
                        <div className="mt-2 max-h-[120px] overflow-auto space-y-1" style={{ color: 'rgba(239,68,68,0.95)' }}>
                          {miduoImportResult.failedItems.slice(0, 20).map((item, idx) => (
                            <div key={`${item.line}-${idx}`}>{item.line}：{item.message}</div>
                          ))}
                        </div>
                      )}
                    </div>
                  )}
                  <div className="mt-3 flex items-center justify-end gap-2">
                    <Button variant="ghost" size="sm" onClick={() => setMiduoConfigOpen(false)} disabled={miduoImportSubmitting || miduoConfigSaving}>关闭</Button>
                    <Button variant="primary" size="sm" onClick={submitMiduoImport} disabled={miduoImportSubmitting || !miduoImportText.trim()}>
                      {miduoImportSubmitting ? '导入中...' : '导入绑定'}
                    </Button>
                  </div>
                </div>
                </div>
              </>
            )}
          </div>
        }
      />

      <AvatarEditDialog
        open={avatarOpen}
        onOpenChange={(v) => {
          setAvatarOpen(v);
          if (!v) setAvatarTargetUser(null);
        }}
        title={avatarTargetUser ? `修改头像：${avatarTargetUser.username}` : '修改头像'}
        description={avatarTargetUser ? `${avatarTargetUser.displayName} · ${avatarTargetUser.userId}` : undefined}
        userId={avatarTargetUser?.userId ?? null}
        username={avatarTargetUser?.username}
        userType={avatarTargetUser?.userType ?? null}
        avatarFileName={avatarTargetUser?.avatarFileName ?? null}
        onPersisted={() => {
          void load();
        }}
      />

      <Dialog
        open={nameOpen}
        onOpenChange={(v) => {
          setNameOpen(v);
          if (!v) {
            setNameTargetUser(null);
            setNameValue('');
            setNameError(null);
            setNameSubmitting(false);
          }
        }}
        title={nameTargetUser ? `修改姓名：${nameTargetUser.username}` : '修改姓名'}
        description={nameTargetUser ? `${nameTargetUser.userId}` : undefined}
        content={
          <div className="space-y-4">
            <div>
              <div className="text-sm font-semibold text-token-secondary">姓名</div>
              <input
                value={nameValue}
                onChange={(e) => {
                  setNameValue(e.target.value);
                  setNameError(null);
                }}
                className="mt-2 h-10 w-full rounded-xl px-4 text-sm outline-none bg-token-input border border-token-default text-token-primary"
                placeholder="请输入姓名（1-50 字符）"
                autoComplete="off"
              />
            </div>

            {nameError && (
              <div
                className="rounded-xl px-4 py-3 text-sm"
                style={{ background: 'rgba(239,68,68,0.10)', border: '1px solid rgba(239,68,68,0.28)', color: 'var(--accent-fg-danger)' }}
              >
                {nameError}
              </div>
            )}

            <div className="flex items-center justify-end gap-2 pt-1">
              <Button variant="ghost" size="sm" onClick={() => setNameOpen(false)} disabled={nameSubmitting}>
                取消
              </Button>
              <Button variant="primary" size="sm" onClick={submitChangeDisplayName} disabled={nameSubmitting}>
                {nameSubmitting ? '保存中...' : '保存'}
              </Button>
            </div>
          </div>
        }
      />

      <Dialog
        open={pwdOpen}
        onOpenChange={(v) => {
          setPwdOpen(v);
          if (!v) {
            setPwdUser(null);
            setPwd('');
            setPwdSubmitError(null);
            setPwdSubmitting(false);
          }
        }}
        title={pwdUser ? `修改密码：${pwdUser.username}` : '修改密码'}
        description={pwdUser ? `${pwdUser.displayName} · ${pwdUser.userId}` : undefined}
        content={
          <div className="space-y-4">
            <div>
              <div className="text-sm font-semibold text-token-secondary">新密码</div>
              <input
                value={pwd}
                onChange={(e) => {
                  setPwd(e.target.value);
                  setPwdSubmitError(null);
                }}
                type="password"
                className="mt-2 h-10 w-full rounded-xl px-4 text-sm outline-none bg-token-input border border-token-default text-token-primary"
                placeholder="设置登录密码"
                autoComplete="new-password"
              />
            </div>

            <div className="text-xs text-token-muted">
              该用户下次登录时将被要求重新设置密码
            </div>

            {pwdSubmitError && (
              <div
                className="rounded-xl px-4 py-3 text-sm"
                style={{ background: 'rgba(239,68,68,0.10)', border: '1px solid rgba(239,68,68,0.28)', color: 'var(--accent-fg-danger)' }}
              >
                {pwdSubmitError}
              </div>
            )}

            <div className="flex items-center justify-end gap-2 pt-1">
              <Button variant="ghost" size="sm" onClick={() => setPwdOpen(false)} disabled={pwdSubmitting}>
                取消
              </Button>
              <Button
                variant="primary"
                size="sm"
                onClick={submitChangePassword}
                disabled={pwdSubmitting || !pwd.trim()}
              >
                {pwdSubmitting ? '保存中...' : '保存'}
              </Button>
            </div>
          </div>
        }
      />

      <Dialog
        open={forceExpireOpen}
        onOpenChange={(v) => {
          setForceExpireOpen(v);
          if (!v) {
            setForceExpireTargetUser(null);
            setForceExpireError(null);
            setForceExpireSubmitting(false);
            setForceTargets({ admin: true, desktop: true });
          }
        }}
        title={forceExpireTargetUser ? `一键过期：${forceExpireTargetUser.username}` : '一键过期'}
        description={forceExpireTargetUser ? `${forceExpireTargetUser.displayName} · ${forceExpireTargetUser.userId}` : undefined}
        content={
          <div className="space-y-4">
            <div className="text-sm text-token-muted">
              说明：此操作会让所选端的登录态立刻失效（可用于测试过期/踢下线）。
            </div>

            <div className="grid gap-2">
              <label className="flex items-center gap-2 text-sm text-token-primary">
                <input
                  type="checkbox"
                  checked={forceTargets.admin}
                  onChange={(e) => setForceTargets((s) => ({ ...s, admin: e.target.checked }))}
                />
                踢 Admin（Web 管理端）
              </label>
              <label className="flex items-center gap-2 text-sm text-token-primary">
                <input
                  type="checkbox"
                  checked={forceTargets.desktop}
                  onChange={(e) => setForceTargets((s) => ({ ...s, desktop: e.target.checked }))}
                />
                踢 Desktop（桌面端）
              </label>
            </div>

            {forceExpireError && (
              <div
                className="rounded-xl px-4 py-3 text-sm"
                style={{ border: '1px solid rgba(239,68,68,0.35)', background: 'rgba(239,68,68,0.08)', color: 'var(--accent-fg-danger)' }}
              >
                {forceExpireError}
              </div>
            )}

            <div className="flex items-center justify-end gap-2">
              <Button variant="secondary" size="sm" disabled={forceExpireSubmitting} onClick={() => setForceExpireOpen(false)}>
                取消
              </Button>
              <Button variant="primary" size="sm" disabled={forceExpireSubmitting} onClick={submitForceExpire}>
                {forceExpireSubmitting ? '处理中...' : '确认踢下线'}
              </Button>
            </div>
          </div>
        }
      />

      <Dialog
        open={authzOpen}
        onOpenChange={(v) => {
          setAuthzOpen(v);
          if (!v) {
            setAuthzUser(null);
            setAuthzLoading(false);
            setAuthzSaving(false);
            setAuthzSystemRoles([]);
            setAuthzSystemRoleKey('none');
            setAuthzCatalog([]);
            setAuthzAllowSet(new Set());
            setAuthzDenySet(new Set());
          }
        }}
        title={authzUser ? `后台菜单权限：${authzUser.username}` : '后台菜单权限'}
        description={authzUser ? `${authzUser.displayName} · ${authzUser.userId}` : undefined}
        content={
          <div className="space-y-4">
            <div className="text-sm text-token-muted">
              说明：菜单/路由由 permission 推导。这里设置该用户的 system role（主）以及 allow/deny（例外）。
            </div>

            <div>
              <div className="text-sm font-semibold text-token-secondary">系统角色（systemRoleKey）</div>
              <Select
                value={authzSystemRoleKey}
                onChange={(e) => setAuthzSystemRoleKey(e.target.value)}
                disabled={authzLoading || authzSaving}
                uiSize="md"
                className="mt-2"
              >
                {authzSystemRoles.map((r) => (
                  <option key={r.key} value={r.key}>{r.name}（{r.key}）</option>
                ))}
                {authzSystemRoles.length === 0 ? <option value="none">无权限（none）</option> : null}
              </Select>
            </div>

            <div className="grid grid-cols-2 gap-3">
              <div className="min-w-0">
                <div className="text-sm font-semibold text-token-secondary">额外允许（勾选 permission）</div>
                <div className="mt-2 rounded-xl p-2 overflow-auto min-h-[160px] max-h-[220px] bg-token-input border border-token-default">
                  {authzCatalog.map((p) => {
                    const k = String(p.key || '').trim();
                    const checked = authzAllowSet.has(k);
                    return (
                      <label key={`allow-${k}`} className="flex items-start gap-2 px-2 py-1 rounded-lg hover-bg-soft">
                        <input
                          type="checkbox"
                          checked={checked}
                          disabled={authzLoading || authzSaving}
                          onChange={() => toggleAuthzSet('allow', k)}
                        />
                        <div className="min-w-0">
                          <div className="text-xs text-token-primary">{p.name}</div>
                          <div className="text-[11px] mt-0.5 text-token-muted">
                            <span className="opacity-80">{k}</span>
                            {p.description ? ` · ${p.description}` : ''}
                          </div>
                        </div>
                      </label>
                    );
                  })}
                  {authzCatalog.length === 0 && !authzLoading ? (
                    <div className="text-xs px-2 py-1 text-token-muted">权限清单为空</div>
                  ) : null}
                </div>
              </div>

              <div className="min-w-0">
                <div className="text-sm font-semibold text-token-secondary">禁止（勾选 permission）</div>
                <div className="mt-2 rounded-xl p-2 overflow-auto min-h-[160px] max-h-[220px] bg-token-input border border-token-default">
                  {authzCatalog.map((p) => {
                    const k = String(p.key || '').trim();
                    const checked = authzDenySet.has(k);
                    return (
                      <label key={`deny-${k}`} className="flex items-start gap-2 px-2 py-1 rounded-lg hover-bg-soft">
                        <input
                          type="checkbox"
                          checked={checked}
                          disabled={authzLoading || authzSaving}
                          onChange={() => toggleAuthzSet('deny', k)}
                        />
                        <div className="min-w-0">
                          <div className="text-xs text-token-primary">{p.name}</div>
                          <div className="text-[11px] mt-0.5 text-token-muted">
                            <span className="opacity-80">{k}</span>
                            {p.description ? ` · ${p.description}` : ''}
                          </div>
                        </div>
                      </label>
                    );
                  })}
                  {authzCatalog.length === 0 && !authzLoading ? (
                    <div className="text-xs px-2 py-1 text-token-muted">权限清单为空</div>
                  ) : null}
                </div>
              </div>
            </div>

            <div className="flex items-center justify-end gap-2">
              <Button variant="secondary" size="sm" disabled={authzLoading || authzSaving} onClick={() => setAuthzOpen(false)}>
                取消
              </Button>
              <Button variant="primary" size="sm" disabled={authzLoading || authzSaving || !authzUser} onClick={saveUserAuthz}>
                {authzSaving ? '保存中...' : '保存'}
              </Button>
            </div>
          </div>
        }
      />

      {/* 限流配置 Dialog */}
      <Dialog
        open={rateLimitOpen}
        onOpenChange={(v) => {
          setRateLimitOpen(v);
          if (!v) {
            setRateLimitUser(null);
            setRateLimitLoading(false);
            setRateLimitSaving(false);
          }
        }}
        title={rateLimitUser ? `限流配置：${rateLimitUser.username}` : '限流配置'}
        description={rateLimitUser ? `${rateLimitUser.displayName} · ${rateLimitUser.userId}` : undefined}
        content={
          <div className="space-y-4">
            {rateLimitLoading ? (
              <MapSectionLoader />
            ) : (
              <>
                <div className="text-sm text-token-muted">
                  全局默认：每分钟 {rateLimitGlobalMaxRpm} 次，最大并发 {rateLimitGlobalMaxConcurrent}
                </div>

                {/* 豁免开关 */}
                <div
                  className="rounded-xl p-4 bg-token-input border border-token-default"
                >
                  <label className="flex items-center gap-3 cursor-pointer">
                    <input
                      type="checkbox"
                      checked={rateLimitIsExempt}
                      onChange={(e) => setRateLimitIsExempt(e.target.checked)}
                      disabled={rateLimitSaving}
                      className="w-4 h-4"
                    />
                    <div>
                      <div className="text-sm font-semibold text-token-primary">
                        豁免限流
                      </div>
                      <div className="text-xs mt-0.5 text-token-muted">
                        开启后该用户不受任何限流约束（仅限特殊用户）
                      </div>
                    </div>
                  </label>
                </div>

                {/* 自定义配置 */}
                {!rateLimitIsExempt && (
                  <div
                    className="rounded-xl p-4 bg-token-input border border-token-default"
                  >
                    <label className="flex items-center gap-3 cursor-pointer">
                      <input
                        type="checkbox"
                        checked={rateLimitUseCustom}
                        onChange={(e) => setRateLimitUseCustom(e.target.checked)}
                        disabled={rateLimitSaving}
                        className="w-4 h-4"
                      />
                      <div>
                        <div className="text-sm font-semibold text-token-primary">
                          使用自定义配置
                        </div>
                        <div className="text-xs mt-0.5 text-token-muted">
                          不勾选则使用全局默认配置
                        </div>
                      </div>
                    </label>

                    {rateLimitUseCustom && (
                      <div className="mt-4 grid grid-cols-2 gap-4">
                        <div>
                          <label className="text-xs font-medium text-token-secondary">
                            每分钟最大请求数
                          </label>
                          <input
                            type="number"
                            value={rateLimitMaxRpm}
                            onChange={(e) => setRateLimitMaxRpm(Number(e.target.value) || 600)}
                            disabled={rateLimitSaving}
                            min={1}
                            max={100000}
                            className="mt-1 h-10 w-full rounded-lg px-3 text-sm outline-none bg-token-input-hover border border-token-default text-token-primary"
                          />
                        </div>
                        <div>
                          <label className="text-xs font-medium text-token-secondary">
                            最大并发请求数
                          </label>
                          <input
                            type="number"
                            value={rateLimitMaxConcurrent}
                            onChange={(e) => setRateLimitMaxConcurrent(Number(e.target.value) || 100)}
                            disabled={rateLimitSaving}
                            min={1}
                            max={10000}
                            className="mt-1 h-10 w-full rounded-lg px-3 text-sm outline-none bg-token-input-hover border border-token-default text-token-primary"
                          />
                        </div>
                      </div>
                    )}
                  </div>
                )}

                <div className="flex items-center justify-end gap-2">
                  <Button variant="secondary" size="sm" disabled={rateLimitSaving} onClick={() => setRateLimitOpen(false)}>
                    取消
                  </Button>
                  <Button variant="primary" size="sm" disabled={rateLimitSaving || !rateLimitUser} onClick={saveRateLimitConfig}>
                    {rateLimitSaving ? '保存中...' : '保存'}
                  </Button>
                </div>
              </>
            )}
          </div>
        }
      />

    </div>
  );
}
