import { useEffect, useRef } from 'react';
import { readPublishedVersion, type HostedReviewSource } from '@/services/real/webPages';

const CHANNEL = 'hosted-page-published';
const INTERVAL = 5000;

// 通知只告诉同源窗口需要核对哪个网页。内容和权限一律从当前窗口自己的接口读取。
export function announcePublication(siteId: string) {
  if (typeof BroadcastChannel === 'undefined') return;
  try {
    const channel = new BroadcastChannel(CHANNEL);
    channel.postMessage(siteId);
    channel.close();
  } catch { /* 浏览器未开放跨窗口消息时仍可定时核对。 */ }
}

/** 聚焦和联网时补查，其他设备只在页面可见时轮询轻量版本号。慢响应不能把页面切回旧版。 */
export function usePublicationSync(source: HostedReviewSource | null, version: string | undefined,
  refresh: () => Promise<unknown>) {
  const latest = useRef(refresh);
  latest.current = refresh;
  const siteId = source?.siteId;
  const token = source?.mode === 'share' ? source.token : undefined;
  const password = source?.mode === 'share' ? source.password : undefined;
  useEffect(() => {
    if (!siteId || !version) return;
    let stopped = false, running = false, queued = false;
    let lastCheck = -Infinity, retryAt = 0, backoff = INTERVAL;
    const current: HostedReviewSource = token === undefined ? { mode: 'site', siteId } : { mode: 'share', token, password, siteId };
    const check = async (published = false) => {
      const now = Date.now();
      if (stopped || !navigator.onLine || now < retryAt) return;
      // 标签页可见与聚焦常成对触发。只有写入通知可能比在途读更新，需要紧跟一次补查。
      if (running) { queued ||= published; return; }
      if (!published && now - lastCheck < 750) return;
      lastCheck = now;
      running = true;
      try {
        const result = await readPublishedVersion(current);
        if (stopped) return;
        if (!result.success && result.error?.code === 'RATE_LIMITED') {
          backoff = Math.min(60_000, backoff * 2);
          retryAt = Date.now() + backoff;
          return;
        }
        if (result.success) backoff = INTERVAL;
        if (result.success && result.data.contentVersionKey
          && BigInt(result.data.contentVersionKey) > BigInt(version)) await latest.current();
      } catch { /* 暂时离线时保留可读内容，下次检查重试。 */ }
      finally {
        running = false;
        if (queued && !stopped) { queued = false; void check(true); }
      }
    };
    const visible = () => { if (!document.hidden) void check(); };
    const online = () => { if (!document.hidden) void check(true); };
    let channel: BroadcastChannel | undefined;
    try {
      if (typeof BroadcastChannel !== 'undefined') {
        channel = new BroadcastChannel(CHANNEL);
        channel.onmessage = event => { if (event.data === siteId) void check(true); };
      }
    } catch { /* 受限环境只使用版本检查。 */ }
    const timer = window.setInterval(visible, INTERVAL);
    document.addEventListener('visibilitychange', visible);
    window.addEventListener('focus', visible);
    window.addEventListener('online', online);
    return () => {
      stopped = true;
      channel?.close();
      window.clearInterval(timer);
      document.removeEventListener('visibilitychange', visible);
      window.removeEventListener('focus', visible);
      window.removeEventListener('online', online);
    };
  }, [siteId, version, token, password]);
}
