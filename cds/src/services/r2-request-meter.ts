/**
 * 当前主控调用 R2 的累计计数，随进程重置。不采集路径、对象名或请求内容。
 * 只记录已有网络调用，不发读取请求，也不写离机事件（避免审计上传递归）。
 */
type Source = 'backup' | 'audit' | 'report' | 'object' | 'verification';
type Method = 'PUT' | 'HEAD' | 'GET' | 'DELETE';
interface Counts {
  source: Source;
  method: Method;
  attempts: number;
  inFlight: number;
  succeeded: number;
  notFound: number;
  throttled: number;
  otherHttpErrors: number;
  transportErrors: number;
  acceptedPutBytes: number;
}

export class R2RequestMeter {
  private readonly startedAt = Date.now();
  private readonly counters = new Map<string, Counts>();

  private bucket(source: Source, method: Method) {
    const key = source + '.' + method;
    let row = this.counters.get(key);
    if (!row) {
      row = { source, method, attempts: 0, inFlight: 0, succeeded: 0, notFound: 0, throttled: 0,
        otherHttpErrors: 0, transportErrors: 0, acceptedPutBytes: 0 };
      this.counters.set(key, row);
    }
    return row;
  }

  observe(source: Source, send: typeof fetch, putBytes = 0): typeof fetch {
    // 只接收代码中固定的来源。即使运行时传入未知标签，也不将外部字符串带入统计。
    if (!['backup', 'audit', 'report', 'object', 'verification'].includes(source)) return send;
    return async (input, init) => {
      const method = init?.method;
      if (method !== 'PUT' && method !== 'GET' && method !== 'HEAD' && method !== 'DELETE') {
        return send(input, init);
      }
      const row = this.bucket(source, method);
      row.attempts++;
      row.inFlight++;
      try {
        const response = await send(input, init);
        if (response.ok) {
          row.succeeded++;
          // 仅为 PUT 成功响应对应的声明长度，不表示已通过后续校验，也不是桶的净增量。
          if (method === 'PUT' && Number.isSafeInteger(putBytes) && putBytes > 0) row.acceptedPutBytes += putBytes;
        } else if (response.status === 404) row.notFound++;
        else if (response.status === 429) row.throttled++;
        else row.otherHttpErrors++;
        return response;
      } catch (error) {
        row.transportErrors++;
        throw error;
      } finally {
        row.inFlight--;
      }
    };
  }

  snapshot() {
    return { startedAt: this.startedAt, rows: Array.from(this.counters.values(), row => ({ ...row })) };
  }
}

export const r2RequestMeter = new R2RequestMeter();
