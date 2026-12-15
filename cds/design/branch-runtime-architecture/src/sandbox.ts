/* 让原型在 CDS 的预览容器里正常工作（只用于预览，不属于源码差异）。
 * CDS 用 sandbox="allow-scripts" 打开原型，原型是不透明源，访问 localStorage / sessionStorage 会抛 SecurityError → 换成内存版。 */
class MemoryStorage implements Storage {
  private data = new Map<string, string>();
  get length() { return this.data.size; }
  clear() { this.data.clear(); }
  getItem(key: string) { return this.data.has(key) ? this.data.get(key)! : null; }
  key(index: number) { return [...this.data.keys()][index] ?? null; }
  removeItem(key: string) { this.data.delete(key); }
  setItem(key: string, value: string) { this.data.set(key, String(value)); }
}

export function installSandboxStorage() {
  for (const name of ['localStorage', 'sessionStorage'] as const) {
    let usable = false;
    try {
      const s = window[name];
      s.setItem('__cds_probe', '1');
      s.removeItem('__cds_probe');
      usable = true;
    } catch {
      /* 不透明源 */
    }
    if (!usable) {
      try {
        Object.defineProperty(window, name, { value: new MemoryStorage(), configurable: true });
      } catch {
        /* 浏览器不允许覆盖时保持原样 */
      }
    }
  }
}
