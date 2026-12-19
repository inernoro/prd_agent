import { GitPullRequest, Plug } from 'lucide-react';
import { useLocation, useNavigate } from 'react-router-dom';
import { hasEffectivePermission } from '@/lib/permissionAccess';
import { useAuthStore } from '@/stores/authStore';
import { BUILTIN_TOOLS } from '@/stores/toolboxStore';

const shortcuts = [
  { path: '/pr-review', title: '添加 PR', Icon: GitPullRequest },
  { path: '/mcp-console', title: '接入客户端', Icon: Plug },
];

/** 当前页面的同名动作由页面自己提供，避免在加号菜单里重复。 */
export function MobileToolShortcuts({ onClose }: { onClose: () => void }) {
  const { pathname } = useLocation();
  const navigate = useNavigate();
  const permissions = useAuthStore(s => s.permissions);
  const isRoot = useAuthStore(s => s.isRoot);
  const available = shortcuts.filter(({ path }) => {
    const tool = BUILTIN_TOOLS.find(item => item.routePath === path);
    return pathname !== path && tool && hasEffectivePermission(permissions, tool.permission ?? 'access', isRoot);
  });
  if (!available.length) return null;
  return (
    <div className="mt-4 flex gap-2">
      {available.map(({ path, title, Icon }) => (
        <button key={path} type="button"
          className="flex min-h-11 flex-1 items-center justify-center gap-2 rounded-xl bg-token-card text-[14px] text-token-primary active:opacity-70"
          onClick={() => { onClose(); navigate(path + '?create=1'); }}>
          <Icon aria-hidden size={17} className="text-token-secondary" />{title}
        </button>
      ))}
    </div>
  );
}
