/** A single-use handoff from a mounted page to its own dialog. Never shared across pages. */
export function firstRead<T>() {
  const maxAge = 5000;
  type Item = { at: number; promise: Promise<T>; owner?: AbortController; timer: ReturnType<typeof setTimeout> };
  let item: Item | undefined;

  function discard(entry: Item) {
    clearTimeout(entry.timer);
    if (item === entry) item = undefined;
    entry.owner?.abort();
  }

  function fresh() {
    if (item && performance.now() - item.at >= maxAge) discard(item);
    return item;
  }

  function offer(promise: Promise<T>, owner?: AbortController) {
    if (item) discard(item);
    const clear = () => discard(entry);
    const entry: Item = { at: performance.now(), promise, owner, timer: setTimeout(clear, maxAge) };
    item = entry;
    // A failed badge is optional. A failed click must reach the panel, even if
    // the chunk is still loading, without an immediate second request.
    promise.catch(() => { if (!owner) clear(); });
    return clear;
  }

  return {
    offer,
    start(read: (signal: AbortSignal) => Promise<T>) {
      if (fresh()) return;
      const owner = new AbortController();
      return offer(read(owner.signal), owner);
    },
    take(signal: AbortSignal) {
      const current = fresh();
      if (!current) return;
      item = undefined;
      clearTimeout(current.timer);
      // A click belongs to the panel. A shared badge stays with the page.
      if (signal.aborted) {
        current.owner?.abort();
        return Promise.reject(signal.reason);
      }
      return new Promise<T>((resolve, reject) => {
        const stop = () => {
          current.owner?.abort();
          reject(signal.reason);
        };
        const detach = () => signal.removeEventListener('abort', stop);
        signal.addEventListener('abort', stop, { once: true });
        current.promise.then(
          value => { detach(); resolve(value); },
          error => { detach(); reject(error); },
        );
      });
    },
  };
}
