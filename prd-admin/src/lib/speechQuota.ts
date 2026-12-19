import type { SpeechQuotaStatus } from '@/services/contracts/mcpSpeech';

const clock = new Intl.DateTimeFormat('zh-CN', {
  timeZone: 'Asia/Shanghai', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hour12: false,
});

export function speechQuotaTime(iso: string) {
  return clock.format(new Date(iso));
}

export function speechQuotaSummary(quota: SpeechQuotaStatus) {
  const used = quota.used.toLocaleString('zh-CN');
  const remaining = quota.remaining.toLocaleString('zh-CN');
  const expiry = quota.expandedUntil ? '，扩容至 ' + speechQuotaTime(quota.expandedUntil) : '';
  return `今日已用 ${used} 字，剩余 ${remaining} 字。北京时间 ${speechQuotaTime(quota.resetsAt)} 重置${expiry}。`;
}
