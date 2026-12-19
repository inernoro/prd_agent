import { describe, expect, it } from 'vitest';
import { createRecordingClock, formatRecordingDuration } from '../recordingDuration';

it('处理页、转写进度和结果页显示播放器已走完的整秒', () => {
  expect(formatRecordingDuration(36.778188)).toBe('00:36');
  expect(formatRecordingDuration(59.999)).toBe('00:59');
  expect(formatRecordingDuration(162.18)).toBe('02:42');
  expect(formatRecordingDuration(3600.9)).toBe('1:00:00');
  expect(formatRecordingDuration(0)).toBe('');
  expect(formatRecordingDuration(Infinity)).toBe('');
});

const webm = [
  0x1a, 0x45, 0xdf, 0xa3, 0x80,
  0x18, 0x53, 0x80, 0x67, 0x01, 255, 255, 255, 255, 255, 255, 255,
  0x16, 0x54, 0xae, 0x6b, 0x86, ...new TextEncoder().encode('A_OPUS'),
  0x1f, 0x43, 0xb6, 0x75, 0xff, 0xe7, 0x81, 0,
];
const packet = (pts: number, toc = 0xff, count = 3) =>
  [0xa3, 0x86, 0x81, pts >> 8, pts & 255, 0x80, toc, count];

describe('录音时长与系统时钟独立', () => {
  it('时间戳跳变、重复和末尾缺块头时，只累计完整的 2703 个 Opus 包', () => {
    const clock = createRecordingClock('audio/webm;codecs=opus')!;
    const blocks = Array.from({ length: 2703 }, (_, i) => packet(i % 3 === 0 ? 27000 : 0));
    const bytes = new Uint8Array([...webm, ...blocks.flat(), 0xa3]);
    const split = webm.length + 2555 * 8 + 1;
    expect(clock.append(bytes.subarray(0, split))).toBe(153300);
    expect(clock.append(bytes.subarray(split))).toBe(162180);
  });

  it('分片可切在长度、包头、TOC 或帧数中间，跨片只计一次', () => {
    const clock = createRecordingClock('audio/webm')!;
    const bytes = [...webm, ...packet(0), ...packet(0, 0x18), ...packet(0, 0x81), ...packet(0, 0x62)];
    let ms: number | null = null;
    for (const byte of bytes) ms = clock.append(Uint8Array.of(byte));
    expect(ms).toBe(60 + 60 + 5 + 20);
  });

  it('无效时长、无法识别的编码或不支持的容器回到录制用时', () => {
    expect(createRecordingClock('audio/ogg')).toBeNull();
    expect(createRecordingClock('audio/mp4')).toBeNull();
    for (const invalid of [[0], [...webm, ...packet(0, 255, 7)], packet(0), [0xa0, 0x80]]) {
      expect(createRecordingClock('audio/webm')!.append(new Uint8Array(invalid))).toBeNull();
    }
  });
});

function box(type: string, ...data: number[]) {
  return [0, 0, 0, data.length + 8, ...new TextEncoder().encode(type), ...data];
}

describe('分片 AAC-LC', () => {
  const track = box('mp4a', ...new Array(24).fill(0), 0xbb, 0x80, 0, 0);
  const init = ['stbl', 'minf', 'mdia', 'trak', 'moov'].reduce(
    (content, key) => box(key, ...content), box('stsd', 0, 0, 0, 0, 0, 0, 0, 1, ...track),
  );
  const run = box('moof', ...box('traf', ...box('trun', 0, 0, 0, 0, 0, 0, 0, 48)));
  const payload = box('mdat', ...new Array(96).fill(1));
  it('48 kHz 下每 48 帧为 1024 ms，等待完整的 mdat 再计入', () => {
    const clock = createRecordingClock('audio/mp4;codecs=mp4a.40.2')!;
    expect(clock.append(new Uint8Array([...init, ...run, ...payload.slice(0, -1)]))).toBe(0);
    expect(clock.append(new Uint8Array([1, ...run, ...payload]))).toBe(2048);
  });
  it('缺少采样率或帧数时不推测音频时长', () => {
    const mime = 'audio/mp4;codecs=mp4a.40.2';
    expect(createRecordingClock(mime)!.append(new Uint8Array(run))).toBeNull();
    expect(createRecordingClock(mime)!.append(new Uint8Array([...init, ...payload]))).toBeNull();
  });
});
