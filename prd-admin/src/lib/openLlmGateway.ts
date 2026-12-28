import { resolveLlmGatewaySso } from '@/lib/llmGatewaySso';
import { toast } from '@/lib/toast';
import { toUserReadableErrorMessage } from '@/lib/userReadableError';
import { createLlmGatewaySsoTicket } from '@/services';
import { useAuthStore } from '@/stores/authStore';

const title = '模型网关暂时无法打开';
let openingEpoch: number | undefined;

/** 菜单、通知和教程共用一次跳转。只防同次登录重复点击，不缓存票据或跨账号复用。 */
export async function openLlmGateway(returnTo?: string, options?: { newTab?: boolean }): Promise<void> {
  const { authSessionEpoch: epoch } = useAuthStore.getState();
  if (openingEpoch === epoch) return;
  openingEpoch = epoch;
  let tab: Window | null = null;
  try {
    // 配音稿只留在创作页。点击时先打开空白页，等单点登录完成后再交给网关。
    if (options?.newTab) {
      tab = window.open('about:blank', '_blank');
      if (!tab) {
        toast.error(title, '浏览器拦截了扩容页。请允许打开新标签页后重试，配音稿仍在当前页。');
        return;
      }
      tab.opener = null;
    }
    const ticket = await createLlmGatewaySsoTicket();
    if (useAuthStore.getState().authSessionEpoch !== epoch) return;
    if (!ticket.success) {
      toast.error(title, toUserReadableErrorMessage(ticket.error, {
        fallbackMessage: '未能确认网关访问权限',
        recoveryMessage: '请稍后重试。',
      }));
      return;
    }
    const target = resolveLlmGatewaySso(ticket.data.code, ticket.data.console, returnTo);
    if (!target.ok) {
      toast.error(title, target.message);
      return;
    }
    if (tab) {
      if (tab.closed || tab.location.href !== 'about:blank') return;
      tab.location.replace(target.href);
      tab = null;
    } else window.location.assign(target.href);
  } catch {
    if (useAuthStore.getState().authSessionEpoch === epoch) {
      toast.error(title, '未能打开网关，请稍后重试。');
    }
  } finally {
    if (openingEpoch === epoch) openingEpoch = undefined;
    try {
      if (tab && !tab.closed && tab.location.href === 'about:blank') tab.close();
    } catch { /* 用户已切换到其他站点，保留该标签页。 */ }
  }
}
