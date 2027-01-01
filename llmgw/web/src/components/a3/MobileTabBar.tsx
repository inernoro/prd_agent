import { useState, type ReactNode } from 'react';
import { useLocation, useNavigate } from 'react-router-dom';
import {
  Activity,
  BookOpen,
  Bug,
  Building2,
  Check,
  CircleDollarSign,
  FileClock,
  KeyRound,
  Layers3,
  LayoutDashboard,
  LayoutGrid,
  LogOut,
  MessageSquare,
  Moon,
  Plus,
  Server,
  Settings,
  ShieldCheck,
  SlidersHorizontal,
  Sun,
  Tags,
  UserRound,
} from 'lucide-react';
import { OPEN_BUG_REPORT_EVENT } from '@/components/BugReportDialog';
import { canAccessPage, canUseCapability, type ConsolePage } from '@/lib/access';
import type { AvailableTenant, TenantSession } from '@/lib/types';
import { MobileBottomSheet } from './MobileBottomSheet';
import './mobile-shell.css';

type MobileModuleItem = {
  to: string;
  label: string;
  page: ConsolePage;
  icon: ReactNode;
};

const ALL_MOBILE_MODULES: MobileModuleItem[] = [
  { to: '/governance', label: '防中断检查', page: 'governance', icon: <ShieldCheck size={18} /> },
  { to: '/app-callers', label: '调用方', page: 'appCallers', icon: <Tags size={18} /> },
  { to: '/logical-models', label: '公开模型', page: 'routeConfig', icon: <Layers3 size={18} /> },
  { to: '/platforms', label: '上游供应方', page: 'routeConfig', icon: <Server size={18} /> },
  { to: '/service-keys', label: '接入密钥', page: 'serviceKeys', icon: <KeyRound size={18} /> },
  { to: '/usage', label: '预算与用量', page: 'usage', icon: <CircleDollarSign size={18} /> },
  { to: '/audits', label: '操作审计', page: 'audits', icon: <FileClock size={18} /> },
  { to: '/settings', label: '提醒与费用校准', page: 'settings', icon: <Settings size={18} /> },
  { to: '/quickstart', label: '对话接入', page: 'quickstart', icon: <MessageSquare size={18} /> },
  { to: '/organization', label: '团队与成员', page: 'organization', icon: <Building2 size={18} /> },
  { to: '/learn', label: '学习中心', page: 'learn', icon: <BookOpen size={18} /> },
  { to: '/gateway-settings', label: '网关设置', page: 'gatewaySettings', icon: <SlidersHorizontal size={18} /> },
];

export interface MobileTabBarProps {
  tenant: TenantSession | null | undefined;
  tenants: AvailableTenant[];
  switchingTenant: boolean;
  theme: 'light' | 'dark';
  onSwitchTenant: (tenantId: string) => void;
  onToggleTheme: () => void;
  onLogout: () => void;
}

/**
 * 手机端五槽镜片底栏（对齐 MAP 移动端规范 R-24 / R-33 / R-34 / R-35）：
 * - 固定五槽：概览 / 记录 / +（独立中央动作）/ 路由 / 更多，每格热区 >= 44x44px
 * - 作为 .lg-console-shell 的正常底部 flex 子节点占位，绝不遮挡正文最后一行
 */
export function MobileTabBar({
  tenant,
  tenants,
  switchingTenant,
  theme,
  onSwitchTenant,
  onToggleTheme,
  onLogout,
}: MobileTabBarProps) {
  const location = useLocation();
  const navigate = useNavigate();
  const [createOpen, setCreateOpen] = useState(false);
  const [moreOpen, setMoreOpen] = useState(false);

  const path = location.pathname;
  const isOverview = path === '/';
  const isLogs = path === '/logs' || path.startsWith('/logs/');
  const isRoutes =
    path === '/platforms' ||
    path.startsWith('/platforms/') ||
    path === '/models' ||
    path.startsWith('/models/') ||
    path === '/exchanges' ||
    path === '/logical-models';
  const isMore = !isOverview && !isLogs && !isRoutes;

  const canOverview = canAccessPage(tenant, 'home');
  const canLogs = canAccessPage(tenant, 'logs');
  const canRoutes = canAccessPage(tenant, 'routeConfig');
  const canWriteConfig = canUseCapability(tenant?.role, 'configWrite');
  const canWriteKeys = canUseCapability(tenant?.role, 'serviceKeyWrite');
  const canGovernance = canAccessPage(tenant, 'governance');

  const visibleModules = ALL_MOBILE_MODULES.filter((item) => canAccessPage(tenant, item.page));

  function go(to: string) {
    setCreateOpen(false);
    setMoreOpen(false);
    navigate(to);
  }

  return (
    <>
      <nav className="lg-mobile-tabbar-shell" aria-label="移动端主导航" data-a3="mobile-tabbar">
        <div className="lg-mobile-tabbar">
          <button
            type="button"
            className={`lg-mtab-item${isOverview ? ' is-active' : ''}`}
            aria-current={isOverview ? 'page' : undefined}
            disabled={!canOverview}
            onClick={() => go('/')}
          >
            <LayoutDashboard size={19} aria-hidden="true" />
            <span>概览</span>
          </button>

          <button
            type="button"
            className={`lg-mtab-item${isLogs ? ' is-active' : ''}`}
            aria-current={isLogs ? 'page' : undefined}
            disabled={!canLogs}
            onClick={() => go('/logs')}
          >
            <Activity size={19} aria-hidden="true" />
            <span>记录</span>
          </button>

          <button
            type="button"
            className="lg-mtab-plus"
            aria-label="快捷新建与常用操作"
            aria-expanded={createOpen}
            data-a3="mobile-create-trigger"
            onClick={() => {
              setMoreOpen(false);
              setCreateOpen(true);
            }}
          >
            <span>
              <Plus size={20} strokeWidth={2.4} aria-hidden="true" />
            </span>
          </button>

          <button
            type="button"
            className={`lg-mtab-item${isRoutes ? ' is-active' : ''}`}
            aria-current={isRoutes ? 'page' : undefined}
            disabled={!canRoutes}
            onClick={() => go('/platforms')}
          >
            <Layers3 size={19} aria-hidden="true" />
            <span>路由</span>
          </button>

          <button
            type="button"
            className={`lg-mtab-item${isMore || moreOpen ? ' is-active' : ''}`}
            aria-expanded={moreOpen}
            data-a3="mobile-more-trigger"
            onClick={() => {
              setCreateOpen(false);
              setMoreOpen(true);
            }}
          >
            <LayoutGrid size={19} aria-hidden="true" />
            <span>更多</span>
          </button>
        </div>
      </nav>

      <MobileBottomSheet
        open={createOpen}
        onClose={() => setCreateOpen(false)}
        title="新建与常用操作"
        testid="mobile-create-sheet"
      >
        <div className="lg-mbs-action-list">
          {canRoutes && canWriteConfig ? (
            <button type="button" className="lg-mbs-action" onClick={() => go('/platforms?open=create')}>
              <span className="lg-mbs-action-ic"><Server size={16} /></span>
              <span>
                <strong>添加上游供应方</strong>
                <small>接入新的模型服务商或配置多口袋轮换</small>
              </span>
            </button>
          ) : null}
          {canRoutes && canWriteConfig ? (
            <button type="button" className="lg-mbs-action" onClick={() => go('/logical-models')}>
              <span className="lg-mbs-action-ic"><Layers3 size={16} /></span>
              <span>
                <strong>管理与新建公开模型</strong>
                <small>配置对外模型标识与主备线路切换</small>
              </span>
            </button>
          ) : null}
          {canWriteKeys ? (
            <button type="button" className="lg-mbs-action" onClick={() => go('/service-keys?open=create')}>
              <span className="lg-mbs-action-ic"><KeyRound size={16} /></span>
              <span>
                <strong>签发接入密钥</strong>
                <small>为单个应用或业务生成最小权限访问密钥</small>
              </span>
            </button>
          ) : null}
          {canGovernance ? (
            <button type="button" className="lg-mbs-action" onClick={() => go('/governance')}>
              <span className="lg-mbs-action-ic"><ShieldCheck size={16} /></span>
              <span>
                <strong>防中断备用方案检查</strong>
                <small>无损探活备用密钥与跨上游容灾状态</small>
              </span>
            </button>
          ) : null}
          <button
            type="button"
            className="lg-mbs-action"
            onClick={() => {
              setCreateOpen(false);
              window.dispatchEvent(new Event(OPEN_BUG_REPORT_EVENT));
            }}
          >
            <span className="lg-mbs-action-ic"><Bug size={16} /></span>
            <span>
              <strong>提交缺陷反馈</strong>
              <small>随时上报页面异常或交互问题</small>
            </span>
          </button>
        </div>
      </MobileBottomSheet>

      <MobileBottomSheet
        open={moreOpen}
        onClose={() => setMoreOpen(false)}
        title={tenant?.name ? `全部模块 · ${tenant.name}` : '全部模块'}
        testid="mobile-more-sheet"
      >
        <div className="lg-mbs-module-grid">
          {visibleModules.map((mod) => {
            const active = path === mod.to || path.startsWith(`${mod.to}/`);
            return (
              <button
                key={mod.to}
                type="button"
                className={`lg-mbs-module-tile${active ? ' is-active' : ''}`}
                onClick={() => go(mod.to)}
              >
                {mod.icon}
                <span>{mod.label}</span>
              </button>
            );
          })}
        </div>

        {tenants.length > 1 ? (
          <div className="lg-mbs-section">
            <div className="lg-mbs-section-label">切换组织</div>
            <div className="lg-mbs-tenant-list">
              {tenants.map((item) => {
                const selected = item.id === tenant?.id || item.current;
                return (
                  <button
                    key={item.id || item.name}
                    type="button"
                    className={`lg-mbs-tenant-item${selected ? ' is-selected' : ''}`}
                    disabled={switchingTenant}
                    onClick={() => {
                      setMoreOpen(false);
                      onSwitchTenant(item.id);
                    }}
                  >
                    <span>
                      <strong>{item.name}</strong>
                      <small>{item.role}</small>
                    </span>
                    {selected ? <Check size={16} /> : null}
                  </button>
                );
              })}
            </div>
          </div>
        ) : null}

        <div className="lg-mbs-footer-row">
          <button
            type="button"
            className="lg-mbs-pill-btn"
            onClick={() => {
              onToggleTheme();
            }}
          >
            {theme === 'dark' ? <Sun size={15} /> : <Moon size={15} />}
            <span>{theme === 'dark' ? '切浅色' : '切深色'}</span>
          </button>
          <button type="button" className="lg-mbs-pill-btn" onClick={() => go('/account')}>
            <UserRound size={15} />
            <span>账号安全</span>
          </button>
          <button
            type="button"
            className="lg-mbs-pill-btn is-danger"
            onClick={() => {
              setMoreOpen(false);
              onLogout();
            }}
          >
            <LogOut size={15} />
            <span>退出</span>
          </button>
        </div>
      </MobileBottomSheet>
    </>
  );
}
