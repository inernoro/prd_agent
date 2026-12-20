import { afterEach, describe, expect, it, vi } from 'vitest';
import { flushRecording, keepRecordingScreenAwake, RecordingInputWatch, RecordingUploadBuffer } from '../recordingContinuity';

describe('回到前台后的收音检查', () => {
  const live = { muted: false, enabled: true, readyState: 'live' } as const;

  it('锁屏时间不算等待时间，音频持续增长时即使房间安静也不提示', () => {
    const watch = new RecordingInputWatch();
    watch.received(1000, 960, true);
    watch.restart(90_000);
    expect(watch.issue(93_999, 'recording', live)).toBeNull();
    for (let i = 1; i <= 7; i++) {
      watch.received(92_000 + i * 1000, 960 + i * 1000, true);
      expect(watch.issue(92_500 + i * 1000, 'recording', live)).toBeNull();
    }
  });

  it('录音器仍在运行，旧分片迟到或没有新音频包时仍提醒。恢复后自动消除', () => {
    const watch = new RecordingInputWatch();
    watch.restart(10_000);
    watch.received(9000, 6000, true);
    watch.received(12_000, 6000, true);
    expect(watch.issue(14_000, 'recording', live)).toBe('stalled');
    watch.received(14_500, 7000, true);
    expect(watch.issue(14_501, 'recording', live)).toBeNull();
    expect(watch.issue(19_000, 'recording', live)).toBe('stalled');
  });

  it.each([{ ...live, muted: true }, { ...live, enabled: false }])('系统静音或禁用时，空白音轨仍交分片也不当成收音', track => {
    const watch = new RecordingInputWatch();
    watch.restart(2000);
    watch.received(5000, 3000, false);
    expect(watch.issue(5500, 'recording', track)).toBeNull();
    expect(watch.issue(6000, 'recording', track)).toBe('muted');
    expect(watch.issue(6100, 'recording', live)).toBe('stalled');
    watch.received(6500, 4000, true);
    expect(watch.issue(6600, 'recording', live)).toBeNull();
  });

  it('无法解析时长时检查非空分片，二次回前台重新等待，停麦交给结束流程', () => {
    const watch = new RecordingInputWatch();
    watch.restart(1000);
    watch.received(4000, null, true);
    expect(watch.issue(7500, 'recording', live)).toBeNull();
    expect(watch.issue(8500, 'recording', live)).toBe('stalled');
    watch.restart(10000);
    expect(watch.issue(10500, 'recording', live)).toBeNull();
    expect(watch.issue(15000, 'paused', live)).toBe('paused');
    expect(watch.issue(15000, 'inactive', live)).toBeNull();
    expect(watch.issue(15000, 'recording', { ...live, readyState: 'ended' })).toBeNull();
  });
});

describe('断网补传', () => {
  it('后台积累的大分片中途掉线，重连后从未确认的部分继续，后到的音频排在后面', async () => {
    const buffer = new RecordingUploadBuffer();
    const size = 512 * 1024;
    buffer.append(new Blob([new Uint8Array(size), '中间']));
    const progress = vi.fn();
    const sent: number[] = [];
    await expect(buffer.drain(async (index, chunk) => {
      sent.push(index);
      if (index === 1) throw new Error('响应丢失');
      return { accepted: true, nextChunkIndex: 1, uploadedBytes: chunk.size };
    }, progress)).rejects.toThrow('响应丢失');
    expect(buffer.fullyConfirmed(size)).toBe(false);
    buffer.append(new Blob(['最后']));
    let bytes = size;
    const text: string[] = [];
    const replay = async (index: number, chunk: Blob) => {
      sent.push(index);
      text.push(await chunk.text());
      bytes += chunk.size;
      return { accepted: true, duplicate: index === 1, nextChunkIndex: index + 1, uploadedBytes: bytes };
    };
    expect(await buffer.drain(replay, progress)).toBe(true);
    expect(await buffer.drain(replay, progress)).toBe(true);
    expect(sent).toEqual([0, 1, 1, 2]);
    expect(text).toEqual(['中间', '最后']);
    expect(progress).toHaveBeenCalledTimes(3);
    expect(buffer.fullyConfirmed(size + 12)).toBe(true);
    expect(buffer.fullyConfirmed(size + 13)).toBe(false);
  });

  it.each([null, { accepted: true, nextChunkIndex: 2, uploadedBytes: 4 },
    { accepted: true, nextChunkIndex: 1, uploadedBytes: 3 },
    { accepted: false, nextChunkIndex: 1, uploadedBytes: 4 }])('无有效回执不跳过分片 %j', async receipt => {
    const buffer = new RecordingUploadBuffer();
    const progress = vi.fn();
    buffer.append(new Blob(['test']));
    expect(await buffer.drain(async () => receipt, progress)).toBe(false);
    expect(progress).not.toHaveBeenCalled();
    expect(buffer.hasPending).toBe(true);
    expect(buffer.fullyConfirmed(4)).toBe(false);
    expect(await buffer.drain(async index => ({ accepted: index === 0, nextChunkIndex: 1, uploadedBytes: 4 }), progress)).toBe(true);
    expect(buffer.fullyConfirmed(4)).toBe(true);
  });
});

describe('录音进入后台', () => {
  afterEach(() => vi.unstubAllGlobals());

  it('只在采集中刷新分片，已经暂停或停止时不碰录音机', () => {
    const requestData = vi.fn();
    for (const state of ['recording', 'paused', 'inactive'] as const) flushRecording({ state, requestData });
    expect(requestData).toHaveBeenCalledTimes(1);
    expect(() => flushRecording({ state: 'recording', requestData: () => { throw new Error('已停止'); } })).not.toThrow();
  });

  it('常亮请求晚于切后台完成时立即释放，不残留锁', async () => {
    const release = vi.fn();
    const request = vi.fn().mockResolvedValue({ release });
    vi.stubGlobal('document', { visibilityState: 'hidden' });
    vi.stubGlobal('navigator', { wakeLock: { request } });
    expect(keepRecordingScreenAwake()).toBeUndefined();
    expect(request).not.toHaveBeenCalled();
    vi.stubGlobal('document', { visibilityState: 'visible' });
    const leave = keepRecordingScreenAwake();
    leave?.();
    await Promise.resolve();
    expect(request).toHaveBeenCalledWith('screen');
    expect(release).toHaveBeenCalledTimes(1);
  });
});
