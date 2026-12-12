// Both CDS status and branch streams send a snapshot immediately. An open
// socket alone does not prove that proxies are forwarding event bodies.
export function watchStreamDeadline(onTimeout: () => void) {
  let stopped = false;
  const expire = () => {
    if (stopped) return;
    stopped = true;
    onTimeout();
  };
  let timer = window.setTimeout(expire, 8_000);
  return {
    // Only CDS status has visible heartbeat events (every 25 seconds).
    // Allow two missed beats and 10 seconds of scheduling/network jitter.
    statusFrame() {
      if (stopped) return;
      window.clearTimeout(timer);
      timer = window.setTimeout(expire, 60_000);
    },
    stop() {
      stopped = true;
      window.clearTimeout(timer);
    },
  };
}
