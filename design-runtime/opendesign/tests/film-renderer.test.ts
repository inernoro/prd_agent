import { EventEmitter } from 'node:events';
import { fork } from 'node:child_process';
import { describe, expect, it, vi } from 'vitest';
import { renderInput } from '../src/film-renderer.js';
import { runBrowserFilmExport, verifyTracks } from '../src/engine/browser-film-export.js';

vi.mock('node:child_process', async importOriginal => ({
  ...await importOriginal<typeof import('node:child_process')>(), fork: vi.fn(),
}));

describe('MAP dedicated film renderer', () => {
  const player = '<!doctype html><script type="application/json">__MAP_FILM_DATA__</script>';
  const bytes = Buffer.from(JSON.stringify({ durationSec: 10, aac: 'QUFB', opus: 'QkJC',
    scenes: [{ title: '</script><img src=x>$&' }] }));

  it('keeps both audio tracks out of frame HTML and only sends AAC to the muxer', () => {
    const job = renderInput(player, bytes, null);
    expect(job).toMatchObject({ aac: 'QUFB', durationSec: 10 });
    expect(job.html).not.toMatch(/QUFB|QkJC|<img/);
    expect(job.html).toContain('\\u003c/script>\\u003cimg src=x>$&');
    const cover = renderInput(player, bytes, [0, 2, 4]);
    expect(cover).not.toHaveProperty('aac');
    expect(cover).toMatchObject({ coverTimes: [0, 2, 4] });
  });

  it('accepts the opening frame and the five candidates selected across the first two scenes', () => {
    const times = [0, 2.8, 4.96, 7.04, 14.2, 16.8];
    expect(renderInput(player, bytes, times)).toMatchObject({ coverTimes: times });
  });

  it('allows active frames and MP4 finalization to continue but stops a stalled worker', async () => {
    vi.useFakeTimers();
    const getuid = process.getuid && vi.spyOn(process as { getuid: () => number }, 'getuid').mockReturnValue(1001);
    const start = () => {
      const child = Object.assign(new EventEmitter(), { send: vi.fn() });
      vi.mocked(fork).mockReturnValueOnce(child as unknown as ReturnType<typeof fork>);
      const done = runBrowserFilmExport(renderInput(player, bytes, null), '/work',
        { uid: 1001, gid: 1001, home: '/home' }, new AbortController().signal);
      return { child, done };
    };
    try {
      const { child, done } = start();
      for (let i = 0; i < 8; ++i) {
        vi.advanceTimersByTime(12_000);
        child.emit('message', i);
      }
      child.emit('message', 'finish_encoder');
      vi.advanceTimersByTime(90_000);
      child.emit('message', 'verify_tracks');
      child.emit('message', { ok: true });
      await expect(done).resolves.toMatch(/film\.mp4$/);
      const stalled = start();
      const failure = expect(stalled.done).rejects.toMatchObject({ stage: 'worker_stopped', frame: 1 });
      stalled.child.emit('message', 1);
      vi.advanceTimersByTime(60_001);
      await failure;
    } finally {
      getuid?.mockRestore();
      vi.useRealTimers();
    }
  });

  it('rejects invalid playback and excessive capture requests', () => {
    expect(() => renderInput('', bytes, null)).toThrow();
    expect(() => renderInput(player, bytes, [691])).toThrow();
    expect(() => renderInput(player, bytes, Array(7).fill(0))).toThrow();
  });

  it('rejects truncated exports even when both streams are present', () => {
    const probe = (duration: string) => JSON.stringify({ streams: [
      { codec_type: 'video', codec_name: 'h264', duration },
      { codec_type: 'audio', codec_name: 'aac', duration: '10' },
    ] });
    expect(() => verifyTracks(probe('9.333'), 10)).toThrow();
    expect(() => verifyTracks(probe('10'), 10)).not.toThrow();
    expect(() => verifyTracks('{"streams":[]}', 10)).toThrow();
  });
});
