import { reconnectDelayMs } from './cdsReconnectPolicy';
import type { observeExperienceStream } from './experience-diagnostics';

// The independent activity feed can be quiet for hours. Its keepalives are
// comments, so only bound the handshake, not the time between messages.
export function subscribeActivityStream<T>(
  observe: () => ReturnType<typeof observeExperienceStream>,
  decode: (event: MessageEvent) => T,
  receive: (value: T) => void,
): () => void {
  let failures = 0;
  let retry: number | undefined;
  let disconnect: () => void;
  function connect() {
    const diagnostics = observe();
    let source: EventSource | undefined;
    let openedAt: number | undefined;
    let closed = false;
    const handshake = window.setTimeout(fail, 15_000);

    function close() {
      if (closed) return;
      closed = true;
      window.clearTimeout(handshake);
      source?.close();
      diagnostics.stop();
    }
    function fail() {
      if (closed) return;
      diagnostics.error();
      close(); // Disable native retries before scheduling our own.
      // A proxy may open, replay buffered events and reset immediately.
      if (openedAt !== undefined && performance.now() - openedAt >= 30_000) failures = 0;
      retry = window.setTimeout(connect, reconnectDelayMs(++failures));
    }

    disconnect = close;
    try {
      source = new EventSource(diagnostics.url);
    } catch {
      fail();
      return;
    }
    source.onopen = () => {
      if (closed) return;
      window.clearTimeout(handshake);
      openedAt = performance.now();
      diagnostics.open();
    };
    source.onerror = fail;
    source.onmessage = event => {
      if (!closed) receive(diagnostics.frame(event.data, () => decode(event)));
    };
  }

  connect();
  return () => {
    window.clearTimeout(retry);
    disconnect();
  };
}
