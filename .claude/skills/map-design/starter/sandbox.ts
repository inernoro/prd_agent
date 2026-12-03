/* 让正式页面在稿件里独立运行，只用于原型，不属于源码差异。必须在入口的第一行引入：
 * 1. CDS 用 sandbox="allow-scripts" 打开原型，读写 localStorage 会抛错，换成内存版；
 * 2. 没有后端：所有请求由 demoApi 用演示数据回答。 */
class MemoryStorage implements Storage {
  private data = new Map<string, string>();
  get length() { return this.data.size; }
  clear() { this.data.clear(); }
  getItem(key: string) { return this.data.get(key) ?? null; }
  key(index: number) { return [...this.data.keys()][index] ?? null; }
  removeItem(key: string) { this.data.delete(key); }
  setItem(key: string, value: string) { this.data.set(key, String(value)); }
}
for (const name of ['localStorage', 'sessionStorage'] as const) {
  try { window[name].setItem('__probe', '1'); window[name].removeItem('__probe'); }
  catch { Object.defineProperty(window, name, { value: new MemoryStorage(), configurable: true }); }
}

type Handler = (url: URL, init?: RequestInit) => unknown;
const handlers: Array<[RegExp, Handler]> = [];
/** 登记演示数据：地址匹配时返回 data，页面照常走正式的 services/real。没登记的请求一律返回失败，不编数据 */
export const demoApi = (pattern: RegExp, handler: Handler) => { handlers.unshift([pattern, handler]); };

window.fetch = async (input, init) => {
  const url = new URL(input instanceof Request ? input.url : String(input), 'https://demo.invalid');
  const match = handlers.find(([pattern]) => pattern.test(url.pathname));
  const body = match
    ? { success: true, data: match[1](url, init), error: null }
    : { success: false, data: null, error: { code: 'DEMO_ONLY', message: '原型里没有这项演示数据' } };
  return new Response(JSON.stringify(body), { headers: { 'content-type': 'application/json' } });
};
