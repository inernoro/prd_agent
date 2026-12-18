import type { AlarmChannelConfig, AlarmMessage } from './alarm-route.js';

const DEFAULT_BARK_SERVER = 'https://api.day.app';
/** Bark 支持的时效级别。写别的它会忽略，所以这里先挡住。 */
export const BARK_LEVELS: ReadonlyArray<string> = ['critical', 'active', 'timeSensitive', 'passive'];

export function buildBarkUrl(channel: Pick<AlarmChannelConfig, 'bark'>, message: AlarmMessage): string {
  const bark = channel.bark;
  if (!bark) throw new Error('bark 通道缺少配置');
  const base = (bark.serverUrl || DEFAULT_BARK_SERVER).trim().replace(/\/+$/, '');
  const url = new URL(
    `${base}/${encodeURIComponent(bark.key.trim())}`
    + `/${encodeURIComponent(message.title)}/${encodeURIComponent(message.body)}`,
  );
  url.searchParams.set('group', message.group || bark.group?.trim() || 'CDS 监控');
  if (bark.sound?.trim()) url.searchParams.set('sound', bark.sound.trim());
  // 通道未指定时采用事件级别；未确认业务影响的检查异常不升级为紧急打断。
  const level = bark.level?.trim() || message.level;
  if (BARK_LEVELS.includes(level)) url.searchParams.set('level', level);
  if (message.icon) url.searchParams.set('icon', message.icon);
  if (message.url) url.searchParams.set('url', message.url);
  if (bark.call) url.searchParams.set('call', '1');
  return url.toString();
}
