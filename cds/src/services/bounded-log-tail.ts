type Boundary = { open: boolean; marker: string; newline: boolean };
const fresh = (): Boundary => ({ open: false, marker: '', newline: true });

/** Track the PEM grammar used by maskSecrets on the discarded side only.
 * Split markers can cross both Docker chunks and the byte/line replay boundary.
 * Never keep an old line or any part of the key body as extra context. */
function past(before: Boundary, discarded: string): Boundary {
  if (!discarded) return before;
  const text = before.marker + discarded;
  let open = before.open;
  if (text.includes('-----')) {
    for (const m of text.matchAll(/-----(BEGIN|END) (?:[A-Z ]+ )?PRIVATE KEY-----/g)) open = m[1] === 'BEGIN';
  }
  const suffix = /-----[A-Z ]*-{0,4}$|-{1,4}$/.exec(text)?.[0] || '';
  // The optional algorithm label can be arbitrarily long. Only the edge
  // tokens and the end of the label matter to the next transition.
  const marker = suffix.length > 64 ? suffix.slice(0, 11) + ' ' + suffix.slice(-28) : suffix;
  // Detach a small suffix from the potentially multi-megabyte input.
  return { open, marker: marker ? Buffer.from(marker).toString() : '', newline: text.endsWith('\n') };
}

/** 日志归档只保存有界UTF-8尾部；截断明确可见，不保留原全文。 */
export class BoundedLogTail {
  private boundary = fresh();
  private chunks: Buffer[] = [];
  private bytes = 0;
  private total = 0;
  constructor(private readonly limit = 256 * 1024) {
    if (!Number.isSafeInteger(limit) || limit < 4) throw new Error('Invalid log tail capacity');
  }
  append(text: string): void {
    const chunk = Buffer.from(text);
    this.total += chunk.length;
    if (!chunk.length) return;
    const last = this.chunks[this.chunks.length - 1];
    if (last && last.length + chunk.length <= 4096) this.chunks[this.chunks.length - 1] = Buffer.concat([last, chunk]);
    else this.chunks.push(chunk);
    this.bytes += chunk.length;
    while (this.bytes > this.limit && this.chunks.length) {
      const first = this.chunks[0];
      const excess = this.bytes - this.limit;
      if (first.length <= excess) {
        this.boundary = past(this.boundary, first.toString('utf8'));
        this.chunks.shift(); this.bytes -= first.length;
      } else {
        let offset = excess;
        while (offset < first.length && (first[offset] & 0xc0) === 0x80) offset++;
        this.boundary = past(this.boundary, first.toString('utf8', 0, offset));
        // copy避免小尾部slice仍引用已经裁掉的大Buffer。
        this.chunks[0] = Buffer.from(first.subarray(offset)); this.bytes -= offset;
      }
    }
  }
  text(lines?: number, completeStart = false): string {
    const full = Buffer.concat(this.chunks, this.bytes).toString('utf8');
    // A clipped line could have lost the credential name. Read its PEM
    // boundary before omitting it, including on a late shared subscription.
    let start = 0;
    if ((completeStart || lines) && !this.boundary.newline) {
      const end = full.indexOf('\n');
      start = end < 0 ? full.length : end + 1;
    }
    if (lines) {
      const parts = full.split('\n');
      const count = parts[parts.length - 1] === '' ? lines + 1 : lines;
      start = Math.max(start, full.length - parts.slice(-count).join('\n').length);
    }
    const context = past(this.boundary, full.slice(0, start));
    // Pass a missing opener through replay into the existing multi-line
    // masker, including an unfinished key that spans future stream chunks.
    const prefix = this.total > this.bytes ? '[日志前部已截断，仅保留末尾记录]\n' : '';
    const opener = context.open ? '-----BEGIN PRIVATE KEY-----\n' : '';
    return prefix + opener + full.slice(start);
  }
  getStats(): { retainedBytes: number; totalBytes: number; chunks: number } {
    return { retainedBytes: this.bytes, totalBytes: this.total, chunks: this.chunks.length };
  }
  clear(): void { this.boundary = fresh(); this.chunks = []; this.bytes = 0; this.total = 0; }
}
