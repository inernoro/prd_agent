// A Responses stream can start with HTTP 200 and still end with a permanent
// billing refusal. Observe the gateway envelope only, never the model's text.
import type { IncomingMessage } from 'node:http';

export type BalanceCode = 'credit_balance_exhausted' | 'insufficient_balance';
const MAX_EVENT_BYTES = 64 * 1024;

function balanceCode(data: string, stream: boolean): BalanceCode | undefined {
  if (!data.includes('credit_balance_exhausted') && !data.includes('insufficient_balance')) return;
  try {
    const frame = JSON.parse(data);
    if (stream && frame?.type !== 'response.failed' && frame?.type !== 'error') return;
    const code = frame?.type === 'response.failed' ? frame.response?.error?.code : frame?.error?.code;
    if (code === 'credit_balance_exhausted' || code === 'insufficient_balance') return code;
  } catch { /* Malformed diagnostics must never break forwarding. */ }
}

/** Pass through the first failure intact. Do not buffer the response or alter backpressure. */
export function observeFilmBalance(response: IncomingMessage, stop: (code: BalanceCode) => void): void {
  if (response.headers['content-encoding'] && response.headers['content-encoding'] !== 'identity') return;
  const type = response.headers['content-type']?.split(';')[0].trim().toLowerCase();
  const stream = type === 'text/event-stream';
  if (!stream && (type !== 'application/json' || (response.statusCode ?? 0) < 400)) return;
  let pending = '';
  let skipping = false;
  const accept = (value: string) => {
    const code = balanceCode(value, stream);
    if (code) stop(code);
  };
  response.on('data', (chunk: Buffer) => {
    // Latin-1 is one-to-one with the wire bytes. Only ASCII field names,
    // delimiters and codes are examined, including across chunk boundaries.
    const text = pending + chunk.toString('latin1');
    if (!stream) {
      skipping ||= text.length > MAX_EVENT_BYTES;
      pending = skipping ? '' : text;
      return;
    }
    const events = text.split(/\r?\n\r?\n/);
    pending = events.pop()!;
    for (const event of events) {
      if (!skipping && event.length <= MAX_EVENT_BYTES && event.includes('balance'))
        accept(event.split(/\r?\n/).filter(line => line.startsWith('data:')).map(line => line.slice(5)).join('\n'));
      skipping = false;
    }
    if (pending.length > MAX_EVENT_BYTES || skipping) {
      skipping = true;
      pending = pending.slice(-3); // Keep a possible split CRLF separator.
    }
  });
  if (!stream) response.once('end', () => { if (!skipping) accept(pending); });
}
