import { resolveLlmGatewaySso } from '@/lib/llmGatewaySso';
import { toast } from '@/lib/toast';
import { toUserReadableErrorMessage } from '@/lib/userReadableError';
import { createLlmGatewaySsoTicket } from '@/services';
import { useAuthStore } from '@/stores/authStore';

const title = '模型网关暂时无法打开';
let openingEpoch: number | undefined;

/** 菜单、通知和教程共用一次跳转。只防同次登录重复点击，不缓存票据或跨账号复用。 */
export async function openLlmGateway(returnTo?: string): Promise<void> {
  const { authSessionEpoch: epoch } = useAuthStore.getState();
  if (openingEpoch === epoch) return;
  openingEpoch = epoch;
  try {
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
    window.location.assign(target.href);
  } catch {
    if (useAuthStore.getState().authSessionEpoch === epoch) {
      toast.error(title, '未能打开网关，请稍后重试。');
    }
  } finally {
    if (openingEpoch === epoch) openingEpoch = undefined;
  }
}
