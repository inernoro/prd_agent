// 演示身份：固定的虚构用户与租户，不读取任何真实会话。
export const useAuth = () => ({
  user: { username: 'demo-admin', displayName: '演示管理员' },
  tenant: { id: 'tenant-demo', name: 'MAP Internal', role: 'owner' },
  authed: true,
  initializing: false,
  mustChangePassword: false,
  logout: () => location.reload(),
})
