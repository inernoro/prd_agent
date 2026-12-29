import { phoneIncidentUrl } from './monitor-incident-link.js';
import { alarmNotification } from './notification-report.js';
import { NOTIFICATION_ENVIRONMENTS, type NotificationFacts } from '../shared/notification-templates.js';
import { identityLabel, type AlarmIdentity } from './alarm-identity.js';
import { classifyAlert as sharedClassifyAlert, type AlarmEventKind } from '../shared/alarm-classification.js';
export type { AlarmEventKind } from '../shared/alarm-classification.js';
/*
 * alarm-route —— 「哪些出问题通知谁」的判定层，纯函数。
 *
 * 这一层单独存在，是因为通知这件事有两个完全不同的问题混在一起，混着写就都写不对：
 *   1. **该不该通知**（这条事件落不落进这条通道的口径）—— 纯判定，可测，不碰网络；
 *   2. **怎么送出去**（Bark 的 URL 怎么拼、webhook 的 body 怎么渲染）—— 有副作用，在 alarm-dispatch。
 *
 * 判定层刻意不认识任何协议：它只回答「这条事件该发给哪几条通道」。于是加一种协议
 * 不会动到口径，改口径也不会动到协议。
 *
 * 另一条刻意为之的约束：**口径是有限枚举，不是表达式**。给一个「条件表达式」输入框
 * 看着更强，实际会立刻滑向自由文本解析器——下一轮就得加同义词、加嵌套、加转义
 * （CLAUDE.md 5.5 的熔断条件之一）。这里只有两个维度：哪些项目、哪几类事件，
 * 都是勾选。答不上来的需求宁可先不做，也不开那个口子。
 */
import type { ProbeSource, UptimeAlertEventType } from './uptime-monitor.js';

/** 通道协议。加一种就在这里加一个值，并在 alarm-dispatch 里补它的渲染。 */
export type AlarmChannelKind = 'bark' | 'webhook' | 'map';

/**
 * 事件类别。两个维度相乘：**业务还是基础设施** × **坏了还是好了**。
 *
 * 业务与基础设施必须分开，因为下一步完全不同：业务挂了是用户现在用不了，
 * 容器挂了往往是分支预览在重建。把两者塞进同一个开关，等于逼人要么被预览刷屏、
 * 要么连真故障一起关掉——而多数人会选后者，那条铃就此变成摆设。
 *
 * 「恢复」也必须按来源拆，这一条是 2026-09-15 配第一条真通道时当场量出来的：
 * 第一版把恢复合成一档，而 CDS 实例上有 254 个分支预览目标，创建通道后 3 秒内
 * 就有 5 条推送打到手机。**合并的那一档里，业务的份额接近于零**——
 * 它名义上叫「恢复」，实际上是「分支预览重建播报」。
 */

export const ALARM_EVENT_KINDS: ReadonlyArray<AlarmEventKind> = [
  'business-down', 'business-recovered', 'infra-down', 'infra-recovered',
];

export const ALARM_EVENT_LABEL: Record<AlarmEventKind, string> = {
  'business-down': '业务故障',
  'business-recovered': '业务恢复',
  'infra-down': '基础设施故障',
  'infra-recovered': '基础设施恢复',
};

/**
 * 存量事件名 → 现在的名字。
 *
 * 只有一条：早先的 `recovered` 不分来源。它按「业务恢复」算而不是两个都算——
 * 把一条旧订阅静默升级成「连 254 个预览容器的恢复也推给你」，是替用户做了一个
 * 他没同意的扩张，而这个方向的错会直接变成刷屏。
 */
const LEGACY_EVENT: Record<string, AlarmEventKind> = { recovered: 'business-recovered' };

export function normalizeEventKind(raw: string): AlarmEventKind | null {
  if ((ALARM_EVENT_KINDS as ReadonlyArray<string>).includes(raw)) return raw as AlarmEventKind;
  return LEGACY_EVENT[raw] ?? null;
}

export interface AlarmBarkConfig {
  /** 自建 Bark 服务器；留空走官方 */
  serverUrl?: string;
  key: string;
  group?: string;
  sound?: string;
  /** Bark 时效级别，见 BARK_LEVELS */
  level?: string;
  /** 重要告警响铃 30 秒 */
  call?: boolean;
}

export interface AlarmWebhookConfig {
  method: 'GET' | 'POST' | 'PUT';
  url: string;
  contentType?: string;
  /** 请求体模板，支持 {{title}} 这类占位符；GET 时忽略 */
  bodyTemplate?: string;
  /** 附加请求头。值里可以放密钥——所以读接口永远不回它们的值。 */
  headers?: Record<string, string>;
}

/** MAP 站内通知的四件套。与既有 AlarmNotifyConfig 同形，作为通道之一。 */
export interface AlarmMapConfig {
  endpoint: string;
  keyId: string;
  username: string;
  privateKey: string;
}

export interface AlarmLastDelivery {
  at: number;
  ok: boolean;
  kind: 'alert' | 'drill';
  reason?: string;
  status?: number;
}

/** Persisted selection; an absent default preserves existing subscriptions. */
export interface MonitorNotificationSettings {
  defaultChannelIds?: string[];
  overrides?: Record<string, string[]>;
  mutedUntil?: Record<string, number>;
  acknowledgedAt?: Record<string, number>;
}

export function notificationChannelSelected(settings: MonitorNotificationSettings | undefined, targetId: string | undefined, channelId: string, now = Date.now()): boolean {
  if (targetId && (settings?.mutedUntil?.[targetId] ?? 0) > now) return false;
  const selected = targetId && Object.prototype.hasOwnProperty.call(settings?.overrides ?? {}, targetId)
    ? settings?.overrides?.[targetId] : settings?.defaultChannelIds;
  return selected === undefined || selected.includes(channelId);
}

export interface AlarmChannelConfig {
  /** 独立事件入口，保留目标深链。 */
  incidentPageUrl?: string;
  id: string;
  /** 给人看的名字：「我的手机」「运维群」。出现在面板与投递记录里。 */
  name: string;
  kind: AlarmChannelKind;
  enabled: boolean;
  /** 只通知这些项目；空数组 = 全部项目 */
  projects: string[];
  /** 通知哪几类事件。至少一项，写接口拒收空数组——静音要靠 enabled，不靠「一类都不选」。 */
  events: AlarmEventKind[];
  bark?: AlarmBarkConfig;
  webhook?: AlarmWebhookConfig;
  map?: AlarmMapConfig;
  /**
   * 最近一次投递的结果，随配置持久化。台账在内存里，进程一重启全部通道都退回
   * 「没发过」；没有这一份，每次自更新之后自检都会把已经验证过的通道当成未知（Codex #1543）。
   */
  lastDelivery?: AlarmLastDelivery;
  createdAt: number;
  updatedAt: number;
}

/**
 * 投递目标的指纹：只看真正决定「发到哪、怎么发」的字段。
 *
 * 换了 Bark key、改了 Webhook 地址 / 请求头 / 模板、换了 MAP 凭据，就是换了一个从没验证过的
 * 目的地；这时沿用旧的 lastDelivery 会让通道继续显示 healthy、自检的「通知通道」继续绿，
 * 而新目的地一次都没通过（Codex #1543 P1）。改名、改事件、改项目不在指纹里——那些不影响投递。
 */
export function alarmTransportFingerprint(c: Pick<AlarmChannelConfig, 'kind' | 'bark' | 'webhook' | 'map'>): string {
  const bark = c.bark ? { key: c.bark.key, serverUrl: c.bark.serverUrl ?? '' } : null;
  const webhook = c.webhook
    ? { url: c.webhook.url, method: c.webhook.method, contentType: c.webhook.contentType ?? '', bodyTemplate: c.webhook.bodyTemplate ?? '', headers: c.webhook.headers ?? {} }
    : null;
  const map = c.map ? { endpoint: c.map.endpoint, keyId: c.map.keyId, username: c.map.username, privateKey: c.map.privateKey } : null;
  return JSON.stringify({ kind: c.kind, bark, webhook, map });
}

/** 一条要发出去的事。已经过分类，协议层只认它，不认 uptime 的原始事件。 */
export interface AlarmEvent {
  storage?: import('./state-capacity.js').CapacityAlert['storage'];
  incidentId?: string;
  notificationFacts?: NotificationFacts;
  reportId?: string;
  eventId?: string;
  firstOccurredAt?: string;
  lastOccurredAt?: string;
  occurrenceCount?: number;
  /** 服务端根据已确认的生产可用性故障判定；不读取标题或推送音效。 */
  urgency?: 'urgent' | 'normal';
  businessName?: string;
  correlationKey?: string;
  recoveryConfirmed?: boolean;
  drill?: boolean;
  finding?: string;
  identity?: AlarmIdentity;
  assessment?: 'observation-unavailable' | 'check-failed';
  affectedChecks?: number;
  environmentLabel?: string;
  targetId?: string;
  kind: AlarmEventKind;
  projectId: string;
  targetName: string;
  /** 探测器给的原因，例如「HTTP 500」 */
  message: string;
  detectedAt: string;
  probeUrl?: string;
  consecutiveFailures: number;
}

/**
 * 把 uptime 的原始翻转事件分类。
 *
 * 用 `source` 这个**状态**判业务还是基础设施，不去切 targetId 的前缀：
 * 前缀是 id 生成函数的实现细节，在这里再解析一遍就是第二个判定源
 * （能用状态就用状态，拿不到状态才退回匹配字符串）。
 */
export function classifyAlert(type: UptimeAlertEventType, source: ProbeSource): AlarmEventKind {
  return sharedClassifyAlert(type, source);
}

/**
 * 这条事件该发给哪几条通道。
 *
 * 三道闸依次收窄：开着的 → 订了这类事件的 → 管这个项目的。
 * 空项目列表表示「全部项目」——不是「一个都不要」，因为新建一条通道时最常见的
 * 意图就是「先什么都收着」，把它默认成静音会造出一条从落地那天起就不响的铃。
 */
export function routeAlarm(
  channels: ReadonlyArray<AlarmChannelConfig>,
  event: AlarmEvent,
  settings?: MonitorNotificationSettings,
): AlarmChannelConfig[] {
  return channels.filter((c) => {
    if (!c.enabled || !notificationChannelSelected(settings, event.targetId, c.id)) return false;
    // 存量订阅里可能还写着旧名字，这里归一化后再比，不要求写方先迁移。
    if (!c.events.some((e) => normalizeEventKind(e) === event.kind)) return false;
    if (c.projects.length > 0 && !c.projects.includes(event.projectId)) return false;
    return true;
  });
}

/** 一条渲染好的通知。协议层只管把它变成各自的请求，不再自己拼句子。 */
export interface AlarmMessage {
  contentFirst?: boolean;
  notificationOrigin?: Pick<NotificationFacts, 'environment' | 'system'>;
  icon?: string;
  group?: string;
  title: string;
  body: string;
  /** 给 Bark 这类支持分级的协议；webhook 模板也能用 */
  level: 'critical' | 'active' | 'passive';
  /** 点通知跳到哪 —— 没有就没有，不编一个 */
  url?: string;
}

/**
 * 唯一的句子构造器。
 *
 * 三类事件不许各自拼字符串：那样「结论掉到第二句」「没给下一步」这类漏法会一条一条
 * 地犯，然后靠十几条守卫去抽查措辞（external-cause-first 第四节的原话）。
 * 顺序写死在这里：**谁出了什么事 → 要不要紧 → 下一步**，分支只填值。
 */
export function renderAlarmMessage(event: AlarmEvent, opts: { boardUrl?: string } = {}): AlarmMessage {
  const message = renderAlarmContent(event, opts);
  if (!event.identity) return message;
  const { observer } = event.identity;
  return { ...message, icon: observer.iconUrl,
    group: `${event.businessName || event.projectId} · ${NOTIFICATION_ENVIRONMENTS[message.notificationOrigin?.environment || 'unknown']}` };
}
/** 手机锁屏只展示经过模板脱敏的业务首句，环境次之。图标来源只用配置的控制台域名。 */
export function renderPhoneMessage(event: AlarmEvent, url?: string, consoleUrl?: string): AlarmMessage {
  // 仅在控制台默认落点是报告时改用原事件。显式配置的独立入口仍优先。
  const boardUrl = url && url === consoleUrl ? phoneIncidentUrl(url, event) : url;
  const base = renderAlarmMessage(event, { boardUrl });
  let icon = base.icon;
  if (consoleUrl) {
    try {
      const host = new URL(consoleUrl);
      if (host.protocol === 'https:' && !host.username && !host.password) {
        icon = host.origin + (event.kind.endsWith('-recovered') ? '/assets/monitor-recovered.png' : '/assets/monitor-failed.png');
      }
    } catch { /* 沿用已登记的检查方图标 */ }
  }
  return { ...base, contentFirst: true, icon, title: base.body, body: base.title };
}

function renderAlarmContent(event: AlarmEvent, opts: { boardUrl?: string }): AlarmMessage {
  // Only the internal capacity monitor supplies this structured status.
  // Its text is generated from numeric samples and fixed remediation advice.
  if (event.storage) {
    const name = { warning: '容量预警', critical: '存储异常', unknown: '采样中断', ok: '存储恢复' }[event.storage];
    return { title: `CDS · ${name}`, body: event.targetName + ' · ' + event.message,
      notificationOrigin: { environment: event.notificationFacts?.environment || 'unknown', system: 'cds' },
      level: event.storage === 'critical' ? 'critical' : event.storage === 'ok' ? 'passive' : 'active' };
  }
  const notification = alarmNotification(event);
  return { title: notification.title, body: notification.body, notificationOrigin: { environment: notification.facts.environment, system: notification.id === 'MON-02' ? 'cds' : notification.facts.system },
    level: event.kind.endsWith('-recovered') ? 'passive' : 'active',
    ...(opts.boardUrl ? { url: opts.boardUrl } : {}) };
}

/** 模板占位符。有限的一张表——模板里写别的名字就是原样留着，不静默变空。 */
export function alarmPlaceholders(event: AlarmEvent, message: AlarmMessage): Record<string, string> {
  return {
    title: message.title,
    body: message.body,
    level: message.level,
    url: message.url ?? '',
    observerName: event.identity ? identityLabel(event.identity.observer) : '未配置',
    subjectName: event.identity ? identityLabel(event.identity.subject) : '未配置',
    projectId: event.projectId,
    targetName: event.targetName,
    message: event.message,
    detectedAt: event.detectedAt,
    kind: event.kind,
    probeUrl: event.probeUrl ?? '',
  };
}

/**
 * 这条通道的必填项齐了没有。
 *
 * 「齐没齐」必须是判定，不是感觉：半套凭据存进去只会在真出事那天以 401 的形式暴露，
 * 而那正是最不该出意外的时刻。面板上「铃通不通」那句话的第一档就读它。
 */
export function channelConfigured(channel: AlarmChannelConfig): boolean {
  if (channel.kind === 'bark') return Boolean(channel.bark?.key?.trim());
  if (channel.kind === 'webhook') return Boolean(channel.webhook?.url?.trim());
  const m = channel.map;
  return Boolean(m?.endpoint?.trim() && m.keyId?.trim() && m.username?.trim() && m.privateKey?.trim());
}

export const CHANNEL_KIND_LABEL: Record<AlarmChannelKind, string> = {
  bark: 'Bark 手机推送',
  webhook: 'Webhook（等价于一条 curl）',
  map: 'MAP 站内通知',
};
