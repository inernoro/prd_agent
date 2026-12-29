import { mobileTitles } from '@/components/mobile/pageTitle';
import { useNavigate } from 'react-router-dom';
import {
  Palette,
  Bell,
  ScrollText,
  GraduationCap,
  FolderOpen,
  LogOut,
  ChevronRight,
  type LucideIcon,
} from 'lucide-react';
import { useMemo } from 'react';
import { useAuthStore } from '@/stores/authStore';
import { resolveAvatarUrl } from '@/lib/avatar';
import { UserAvatar } from '@/components/ui/UserAvatar';
import { iconFor } from '@/lib/agentAccent';
import { buildStaticInfra, deriveLauncherPerms } from '@/lib/homeLauncherItems';
import '@/pages/mobile-home/mobile-home.css';

/* ── 固定菜单：只保留用户真正需要的功能 ── */
const MENU_ITEMS: Array<{ key: string; label: string; icon: LucideIcon; path: string }> = [
  { key: 'assets', label: '我的资产', icon: FolderOpen, path: '/my-assets' },
  { key: 'notify', label: '系统通知', icon: Bell, path: '/notifications' },
  { key: 'learn', label: '学习中心', icon: GraduationCap, path: '/learning-center' },
  { key: 'theme', label: '主题设置', icon: Palette, path: '/settings?tab=skin' },
  { key: 'logs', label: '请求日志', icon: ScrollText, path: '/logs' },
];

/**
 * 移动端「我的」：自己是谁、自己的东西、平台能力、退出登录。
 * 管理功能（权限、资源、数据、导航顺序）留在左上角抽屉里。行的样式与手机首页共用。
 */
export default function MobileProfilePage() {
  const navigate = useNavigate();
  const user = useAuthStore((s) => s.user);
  const logout = useAuthStore((s) => s.logout);
  const isRoot = useAuthStore((s) => s.isRoot);
  const permissions = useAuthStore((s) => s.permissions ?? []);

  // 平台能力快捷入口（知识库置首）—— 与首页、桌面同一数据源
  const infra = useMemo(() => buildStaticInfra(deriveLauncherPerms(permissions, isRoot)), [permissions, isRoot]);

  const avatarUrl = user ? resolveAvatarUrl(user) : null;
  const name = user?.displayName || user?.username || '';

  const roleLabel = (() => {
    if (isRoot) return '超级管理员';
    switch (user?.role) {
      case 'ADMIN': return '管理员';
      case 'PM': return '产品经理';
      case 'DEV': return '开发者';
      case 'QA': return '测试';
      default: return user?.role ?? '用户';
    }
  })();

  const handleLogout = () => {
    logout('manual');
    navigate('/home', { replace: true });
  };

  return (
    <div className="mobile-home no-scrollbar">
      <div className="mh-section flex items-center gap-4 pt-2">
        {avatarUrl
          ? <UserAvatar src={avatarUrl} className="h-14 w-14 rounded-full object-cover" />
          : <span className="flex h-14 w-14 items-center justify-center rounded-full bg-token-nested text-[20px] font-semibold">{(name || '?')[0]}</span>}
        <div className="min-w-0">
          <div className="truncate text-[20px] font-semibold">{name}</div>
          <div className="text-[14px] text-token-muted">{roleLabel}</div>
        </div>
      </div>

      <section className="mh-section" aria-label="我的">
        <div className="mh-block">
          {MENU_ITEMS.map((item) => (
            <button key={item.key} type="button" className="mh-row" onClick={() => navigate(item.path)}>
              <item.icon size={18} className="shrink-0 text-token-secondary" />
              <span className="mh-row-title flex-1">{item.label}</span>
              <ChevronRight size={16} className="shrink-0 text-token-muted" />
            </button>
          ))}
        </div>
      </section>

      {infra.length > 0 && (
        <section className="mh-section" aria-label="平台能力">
          <div className="mh-heading"><h2>平台能力</h2></div>
          <div className="mh-block">
            {infra.map((it) => {
              const InfraIcon = iconFor(it.icon);
              return (
                <button key={it.id} type="button" className="mh-row" onClick={() => it.routePath && navigate(it.routePath)}>
                  <InfraIcon size={18} className="shrink-0 text-token-secondary" />
                  <span className="min-w-0 flex-1">
                    <span className="mh-row-title">{mobileTitles[it.routePath ?? ''] ?? it.name}</span>
                    <span className="mh-row-meta">{it.routePath === '/team-activity' ? '查看团队使用情况和动态' : it.description}</span>
                  </span>
                  <ChevronRight size={16} className="shrink-0 text-token-muted" />
                </button>
              );
            })}
          </div>
        </section>
      )}

      <section className="mh-section">
        <button type="button" className="mh-block mh-row justify-center text-[15px] font-medium text-token-error" onClick={handleLogout}>
          <LogOut size={16} />退出登录
        </button>
      </section>
    </div>
  );
}
