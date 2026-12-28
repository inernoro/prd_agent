// One browser, one output stream and one export per renderer. Reserve CPU for
// FFmpeg and memory for the primary page before admitting extra sandboxed pages.
export function frameConcurrency(cpus: number, availableBytes: number, htmlBytes: number): number {
  const mib = 1024 * 1024;
  if (![cpus, availableBytes, htmlBytes].every(Number.isFinite) || htmlBytes <= 0) return 1;
  const perPage = 1536 * mib + 18 * htmlBytes;
  return Math.max(1, Math.min(4, Math.floor(cpus / 4), Math.floor((availableBytes - 2048 * mib) / perPage)));
}

export interface FrameSource {
  capture(index: number, independent: boolean): Promise<Buffer>;
  close(): Promise<void>;
}

export function canContinueParallelFrames(bytes: number) {
  return Number.isFinite(bytes) && bytes > 1536 * 1024 * 1024;
}

async function closeExtraPages(sources: readonly FrameSource[]) {
  await Promise.allSettled(sources.slice(1).map(source => source.close()));
  return sources.slice(0, 1);
}

export async function prepareFrameSources(
  primary: FrameSource, cpus: number, available: () => number, htmlBytes: number,
  openExtra: () => Promise<FrameSource | null>,
): Promise<FrameSource[]> {
  const sources = [primary];
  // Opening a page loads a complete film and may take seconds. Recheck the
  // budget after each allocation. A brief recovery must not expand this job.
  let lanes = frameConcurrency(cpus, available(), htmlBytes);
  while (sources.length < lanes) {
    const extra = await openExtra();
    if (!extra) break;
    sources.push(extra);
    const remaining = available();
    if (!canContinueParallelFrames(remaining)) return closeExtraPages(sources);
    lanes = Math.min(lanes, frameConcurrency(cpus, remaining, htmlBytes));
  }
  return sources;
}

// Render contiguous half-seconds. Each block starts with its own VP8 keyframe
// so the decoder never needs a reference from another page. Wait for writes to
// drain before asking for another batch. The PNG fallback stays single-frame.
export async function sendFrameSequence(
  sources: readonly FrameSource[], count: number,
  write: (index: number, data: Buffer) => Promise<void>,
  onCapture: (index: number) => void,
  canContinueParallel: () => boolean,
) {
  if (!sources.length || sources.length > 4) throw Error('Invalid frame source count');
  let active = sources;
  let next = 0;
  let reset = false;
  while (next < count) {
    if (active.length > 1 && !canContinueParallel()) {
      active = await closeExtraPages(active);
      reset = true;
    }
    if (active.length === 1) {
      onCapture(next);
      await write(next, await active[0].capture(next, reset));
      reset = false;
      next++;
      continue;
    }
    const span = 12;
    const blocks = await Promise.allSettled(active.map(async (source, lane) => {
      const start = next + lane * span;
      const end = Math.min(start + span, count);
      const frames: Buffer[] = [];
      for (let i = start; i < end; ++i) {
        if (lane === 0) onCapture(i);
        frames.push(await source.capture(i, i === start));
      }
      return frames;
    }));
    for (const [lane, block] of blocks.entries()) {
      if (block.status === 'rejected') {
        if (lane === 0) throw block.reason;
        // An optional tab failed. Discard uncommitted packets and restart
        // exactly at the first missing frame in the original page.
        active = await closeExtraPages(active);
        reset = true;
        break;
      }
      for (const packet of block.value) {
        await write(next, packet);
        next++;
      }
    }
  }
}
