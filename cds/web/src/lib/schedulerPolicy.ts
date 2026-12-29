// Both editors must use the actual controller policy. An absent config is not
// the server's default and must never become editable after a failed read.
export type SchedulerReading = {
  enabled?:boolean;
  config?:{ idleTTLSeconds?:number; enabled?:boolean }|null;
  capacityUsage?:{max?:number|null};
  memoryCapacity?:unknown;
};

export function memoryScheduling(snapshot?:SchedulerReading | null) {
  return snapshot?.capacityUsage?.max === null || snapshot?.memoryCapacity !== undefined;
}

export function coolingConditions(dynamic:boolean) {
  return dynamic
    ? '内存紧张时才考虑休眠。启动持续等内存时，可能缩短空闲门槛。'
    : '资源充裕时保留空闲预览。热池满时也可能提前休眠。';
}

export function coolingRule(snapshot: SchedulerReading | null) {
  const enabled = snapshot?.enabled ?? snapshot?.config?.enabled;
  const ttl = snapshot?.config?.idleTTLSeconds;
  if (typeof enabled !== 'boolean' || typeof ttl !== 'number' || !Number.isInteger(ttl) || ttl < 60 || ttl > 86400) {
    throw new Error('未读到有效的调度配置，暂不能保存。请重新读取。');
  }
  const exactSeconds = ttl % 60 === 0 ? undefined : ttl;
  return { enabled, minutes: minuteText(ttl), exactSeconds };
}

function minuteText(ttl:number) {
  return String(Number((ttl / 60).toFixed(3)));
}

// The API accepts seconds. Toggling the switch must not round a 61 s
// threshold to a minute. New values in this editor use whole minutes.
export function coolingSeconds(text: string, exactSeconds?: number) {
  if (exactSeconds !== undefined && minuteText(exactSeconds) === text) return exactSeconds;
  const minutes = Number(text);
  if (!text.trim() || !Number.isInteger(minutes) || minutes < 1 || minutes > 1440) {
    throw new Error('空闲门槛必须为 1–1440 分钟的整数');
  }
  return minutes * 60;
}
