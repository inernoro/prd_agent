export const roles: Record<string, string> = {
  api: '业务 API', admin: '管理后台', llmgw: '模型网关', 'llmgw-serve': '模型服务',
  'design-opendesign': '设计服务', 'llmgw-web': '网关前端', other: '其他服务',
};
export const stamp = (at: number) => new Date(at + 8 * 3600_000).toISOString().slice(11, 19);
const formatter = new Intl.NumberFormat('en-US', { maximumFractionDigits: 0 });
export const count = (n: number) => formatter.format(n);
export const span = (ms: number) => {
  const seconds = Math.max(0, Math.floor(ms / 1000));
  return Math.floor(seconds / 60) + ' 分 ' + String(seconds % 60).padStart(2, '0') + ' 秒';
};
