/** A single-use handoff from a mounted page to its own dialog. Never shared across pages. */
export function firstRead<T>() {
  let item: { at:number; promise:Promise<T> } | undefined;
  return {
    offer(promise:Promise<T>) {
      const current={ at:performance.now(), promise };
      item=current;
      const clear=()=>{ if (item===current) item=undefined; };
      const timer=setTimeout(clear,5000);
      promise.catch(clear);
      return ()=>{ clearTimeout(timer); clear(); };
    },
    take() {
      const current=item;
      item=undefined;
      return current && performance.now()-current.at<5000 ? current.promise : undefined;
    },
  };
}
