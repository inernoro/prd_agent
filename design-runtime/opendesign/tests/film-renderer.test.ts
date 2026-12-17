import { describe, expect, it } from 'vitest';
import { renderInput } from '../src/film-renderer.js';
import { verifyTracks } from '../src/engine/browser-film-export.js';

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
