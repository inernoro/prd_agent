import { afterEach, describe, expect, it, vi } from 'vitest';
import { flushRecording, keepRecordingScreenAwake, RecordingUploadBuffer } from '../recordingContinuity';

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
