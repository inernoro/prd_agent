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
    take(signal:AbortSignal) {
      const current=item;
      item=undefined;
      if (!current || performance.now()-current.at>=5000) return;
      // The page owns the network request. The panel owns only its wait:
      // timeout, refresh or close must release the panel's polling slot.
      if (signal.aborted) return Promise.reject(signal.reason);
      return new Promise<T>((resolve,reject)=>{
        const stop=()=>reject(signal.reason);
        const detach=()=>signal.removeEventListener('abort',stop);
        signal.addEventListener('abort',stop,{once:true});
        current.promise.then(
          value=>{detach();resolve(value);},
          error=>{detach();reject(error);},
        );
      });
    },
  };
}
