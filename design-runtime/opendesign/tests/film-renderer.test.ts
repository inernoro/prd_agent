import { EventEmitter } from 'node:events';
import { fork } from 'node:child_process';
import { describe, expect, it, vi } from 'vitest';
import { captureTimes, putObject, readObject, renderInput } from '../src/film-renderer.js';
import { runBrowserFilmExport, verifyTracks } from '../src/engine/browser-film-export.js';

vi.mock('node:child_process', async importOriginal => ({
  ...await importOriginal<typeof import('node:child_process')>(), fork: vi.fn(),
}));

describe('MAP dedicated film renderer', () => {
  const player = '<!doctype html><script type="application/json">__MAP_FILM_DATA__</script>';
  const bytes = Buffer.from(JSON.stringify({ durationSec: 10, aac: 'QUFB', opus: 'QkJC',
    scenes: [{ title: '</script><img src=x>$&' }] }));

  it('derives automatic and manually selected cover frames from private scene data', () => {
    const film = { openingCover: true, scenes: [{ durationSec: 8 }, { durationSec: 10 }] };
    expect(captureTimes(film, 0)).toEqual([0, 2.8, 4.96, 7.04, 14.2, 16.8]);
    expect(captureTimes(film, 1)).toEqual([0]);
    expect(captureTimes(film, 2)).toEqual([11.5, 14.2, 16.8]);
    expect(() => captureTimes(film, 3)).toThrow();
    expect(() => captureTimes(film, -1)).toThrow();
    expect(renderInput(player, bytes, null, 'AwQ=')).toMatchObject({ aac: 'AwQ=' });
  });

  it('reports bounded evidence without COS URLs, private keys or media', async () => {
    const url = 'https://map-123.cos.ap-shanghai.myqcloud.com/web-hosting/video/sample.mp4?q-signature=example';
    const reply = (msg: string) => new Response('<Error><Code>AccessDenied</Code><Message>' + msg +
      '</Message><Resource>private-file</Resource></Error>', { status: 403, headers: { 'x-cos-request-id': 'cmVxdWVzdC0xMg==' } });
    vi.stubGlobal('fetch', vi.fn().mockResolvedValueOnce(reply('Access Denied.')).mockResolvedValueOnce(reply(url))
      .mockRejectedValueOnce(new Error(url)));
    const audit = vi.fn();
    try {
      for (let i = 0; i < 3; i++)
        await expect(readObject(url, 32, 'video/mp4', new AbortController().signal, audit)).rejects.toThrow();
      expect(audit.mock.calls[0][0]).toMatchObject({ status: 403, requestId: 'cmVxdWVzdC0xMg==', code: 'AccessDenied', reason: 'Access Denied.' });
      expect(audit.mock.calls[1][0].outcome).toBe('redacted');
      expect(audit.mock.calls[2][0]).toMatchObject({ status: null, outcome: 'no_response' });
      expect(JSON.stringify(audit.mock.calls)).not.toMatch(/example|signature|private-file/);
    } finally { vi.unstubAllGlobals(); }
  });

  it('bounds reads, disables redirects and rejects different bytes before or after PUT', async () => {
    const url = 'https://map-123.cos.ap-shanghai.myqcloud.com/test/web-hosting/video/sample.mp4?q-signature=example';
    const signal = new AbortController().signal;
    const headers = { 'content-type': 'video/mp4', 'content-length': '4' };
    const fetch = vi.fn().mockResolvedValueOnce(new Response('abcd', { headers }))
      .mockResolvedValueOnce(new Response('abc', { headers }))
      .mockResolvedValueOnce(new Response('abcd', { headers }));
    vi.stubGlobal('fetch', fetch);
    try {
      await expect(readObject('https://untrusted.invalid/path', 4, 'video/mp4', signal)).rejects.toThrow();
      expect(fetch).not.toHaveBeenCalled();
      expect((await readObject(url, 4, 'video/mp4', signal)).toString()).toEqual('abcd');
      expect(fetch).toHaveBeenCalledWith(new URL(url), expect.objectContaining({ method: 'GET', redirect: 'error', credentials: 'omit' }));
      await expect(readObject(url, 4, 'video/mp4', signal)).rejects.toThrow('Incomplete');
      await expect(readObject(url, 3, 'video/mp4', signal)).rejects.toThrow('Unexpected');
      const blob = new Blob(['abcd'], { type: 'video/mp4' });
      const sha = 'a'.repeat(64), md5 = 'b'.repeat(32);
      const write = { url, headers: { ...headers, 'content-md5': Buffer.from(md5, 'hex').toString('base64'),
        'x-cos-acl': 'private', 'x-cos-forbid-overwrite': 'true', 'x-cos-meta-sha256': sha } };
      await expect(putObject(write, blob, 'other', md5, signal)).rejects.toThrow('Mismatched');
      expect(fetch).toHaveBeenCalledTimes(3);
      fetch.mockResolvedValueOnce(new Response(null, { headers: { etag: 'bad' } }))
        .mockResolvedValueOnce(new Response(null, { headers: { etag: '"' + md5 + '"' } }));
      await expect(putObject(write, blob, sha, md5, signal)).rejects.toThrow('integrity');
      await putObject(write, blob, sha, md5, signal);
      expect(fetch).toHaveBeenLastCalledWith(new URL(url), expect.objectContaining({ method: 'PUT', body: blob, headers: write.headers }));
    } finally { vi.unstubAllGlobals(); }
  });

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
