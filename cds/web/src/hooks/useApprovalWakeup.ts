import { useEffect, useRef } from 'react';
import { OPEN_APPROVAL_INBOX } from './approvalPolling';
import { useCdsEvents } from './useCdsEvents';

/** Never decide anything from SSE. An invalidation must read a snapshot started after that event. */
export function useApprovalWakeup(source: 'operator' | 'access', refresh: (fresh?: boolean) => Promise<void>) {
  const { connection, lastHeartbeatAt, lastOperatorRequestEvent, lastAccessRequestEvent } = useCdsEvents();
  const event = source === 'operator' ? lastOperatorRequestEvent : lastAccessRequestEvent;
  const last = useRef(event);
  const connected = useRef(connection === 'connected');
  const lastHeartbeat = useRef(lastHeartbeatAt);

  useEffect(() => {
    const changed = event !== last.current && event && event.type !== 'log';
    const reconnected = !connected.current && connection === 'connected';
    const heartbeat = source === 'operator' && lastHeartbeat.current !== lastHeartbeatAt;
    last.current = event;
    connected.current = connection === 'connected';
    lastHeartbeat.current = lastHeartbeatAt;
    if (changed || reconnected) void refresh(true);
    else if (heartbeat && !document.hidden) void refresh();
  }, [source, event, connection, lastHeartbeatAt, refresh]);

  useEffect(() => {
    void refresh();
    const show = () => { if (!document.hidden) void refresh(true); };
    window.addEventListener(OPEN_APPROVAL_INBOX, show);
    document.addEventListener('visibilitychange', show);
    // Heartbeats and operator events share a connection. Neither can recover a lost stream alone.
    const timer = window.setInterval(() => {
      if (!connected.current && !document.hidden) void refresh();
    }, 30_000);
    return () => {
      window.clearInterval(timer);
      window.removeEventListener(OPEN_APPROVAL_INBOX, show);
      document.removeEventListener('visibilitychange', show);
    };
  }, [refresh]);
}
