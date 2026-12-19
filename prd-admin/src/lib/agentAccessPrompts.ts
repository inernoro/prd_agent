import { getMcpConsoleOverview } from '@/services';
import { secureSameSiteEndpoint } from '@/pages/mcp-console/endpointUrl';
import { copyToClipboard } from '@/pages/mcp-console/clipboard';

/** 全部智能体入口共用同一份公开 MAP 技能。私有配对码只放在指令第二行。 */
export const MAP_CONSOLE = '/mcp-console';

export function mapSkillUrl(endpointUrl: string, file: 'SKILL.md' | 'manifest' = 'SKILL.md'): string {
  const url = new URL(endpointUrl);
  if (!['https:', 'http:'].includes(url.protocol) || url.username || url.password || !url.pathname.endsWith('/api/mcp')) {
    throw new Error('连接地址不完整，请刷新接入台后重试');
  }
  url.pathname = url.pathname.slice(0, -'/api/mcp'.length) + '/api/official-skills/map-agent/' + file;
  url.search = '';
  url.hash = '';
  return url.toString();
}

export function mapTaskPrompt(task: string, endpointUrl: string): string {
  return `read ${mapSkillUrl(endpointUrl)}\n${task}`;
}

/** 缺陷页没有接入台的上下文，复制时从同一接口取得实际公开地址。 */
export async function loadMapTaskPrompt(task: string): Promise<string> {
  const overview = await getMcpConsoleOverview();
  if (!overview.success || !overview.data?.endpointUrl) throw new Error('无法获取 MAP 接入地址，请稍后重试');
  return mapTaskPrompt(task, secureSameSiteEndpoint(overview.data.endpointUrl, window.location.origin));
}

/**
 * 在点击事件内向浏览器申请写入，把网络请求和附件准备留给 ClipboardItem 的 Promise。
 * 返回 null 表示已复制。浏览器不允许自动写入时返回完整任务，供用户直接选取。
 */
export async function copyMapTask(pending: Promise<string>): Promise<string | null> {
  if (typeof ClipboardItem !== 'undefined' && typeof navigator.clipboard?.write === 'function') {
    const content = pending.then(text => new Blob([text], { type: 'text/plain' }));
    try {
      await navigator.clipboard.write([new ClipboardItem({ 'text/plain': content })]);
      return null;
    } catch {
      // 旧浏览器可能拒绝异步内容。任务生成失败时保留原始错误，不写入残缺的口令。
      await content;
    }
  }
  const text = await pending;
  return await copyToClipboard(text) ? null : text;
}

export function isDefectShareUrl(value: unknown): value is string {
  if (typeof value !== 'string') return false;
  try {
    const url = new URL(value, window.location.origin);
    return url.origin === window.location.origin && /^\/api\/defect-agent\/share\/view\/[\w-]+$/.test(url.pathname);
  } catch { return false; }
}

export function defectShareTask(shareUrl: string): string {
  if (!isDefectShareUrl(shareUrl)) throw new Error('分享地址无效，请重新生成');
  return `仅处理此分享范围内的缺陷 ${new URL(shareUrl, window.location.origin).pathname}`;
}
