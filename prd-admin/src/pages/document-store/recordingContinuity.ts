// MediaRecorder 在后台可能把许多秒合成一个大 Blob。传输层按后端上限再切，
// 只在服务端同时确认了序号和总字节数后前进。重试原样重放同一段，不按时间推算。
const PART_BYTES = 512 * 1024;

type ChunkReceipt = { accepted: boolean; nextChunkIndex: number; uploadedBytes: number };

export class RecordingUploadBuffer {
  private pending: Blob[] = [];
  private index = 0;
  private confirmed = 0;

  append(blob: Blob) {
    for (let offset = 0; offset < blob.size; offset += PART_BYTES) {
      this.pending.push(blob.slice(offset, offset + PART_BYTES, blob.type));
    }
  }

  get hasPending() { return this.pending.length > 0; }

  fullyConfirmed(totalBytes: number) {
    return totalBytes > 0 && !this.hasPending && this.confirmed === totalBytes;
  }

  // 调用方与切库、补传共用同一条串行队列，避免并发发送同一序号。
  async drain(
    send: (index: number, part: Blob) => Promise<ChunkReceipt | null>,
    onProgress: (bytes: number) => void,
  ) {
    while (this.hasPending) {
      const part = this.pending[0];
      const receipt = await send(this.index, part);
      if (!receipt?.accepted || receipt.nextChunkIndex !== this.index + 1
          || receipt.uploadedBytes !== this.confirmed + part.size) return false;
      this.index++;
      this.confirmed = receipt.uploadedBytes;
      this.pending.shift();
      onProgress(this.confirmed);
    }
    return true;
  }
}

/** 切后台前尽力交出当前分片。暂停是用户的选择，不能在回来时擅自继续。 */
export function flushRecording(recorder: Pick<MediaRecorder, 'state' | 'requestData'>) {
  if (recorder.state !== 'recording') return;
  try { recorder.requestData(); } catch { /* 系统可能已先终止轨道，等最后一次 dataavailable。 */ }
}

export type RecordingInputIssue = 'muted' | 'stalled' | 'paused';

// 录音器约每秒交一片。给解锁后的音轨和分片几次恢复机会，不把安静当成停麦。
const INPUT_GRACE_MS = 4_000;

export class RecordingInputWatch {
  private lastInputAt = 0;
  private audioMs = 0;

  restart(now: number) {
    this.lastInputAt = now;
  }

  // 传入分片到达时间，不用异步读完 Blob 的时间。已知格式只认完整音频包的增长。
  // 未识别的格式以非空分片为依据，不依赖实时转写、网络或音量。
  received(at: number, totalMs: number | null, usable: boolean) {
    const advanced = totalMs === null || totalMs > this.audioMs;
    if (totalMs !== null) this.audioMs = totalMs;
    if (usable && advanced) this.lastInputAt = Math.max(this.lastInputAt, at);
  }

  issue(now: number, state: RecordingState, track: Pick<MediaStreamTrack, 'muted' | 'enabled' | 'readyState'>): RecordingInputIssue | null {
    if (state === 'inactive' || track.readyState === 'ended' || now - this.lastInputAt < INPUT_GRACE_MS) return null;
    if (state === 'paused') return 'paused';
    if (track.muted || !track.enabled) return 'muted';
    return 'stalled';
  }
}

/** 仅在前台录音时申请常亮。请求返回时，用户可能已经暂停、切走或结束。 */
export function keepRecordingScreenAwake() {
  if (!navigator.wakeLock || document.visibilityState !== 'visible') return;
  let released = false;
  let lock: WakeLockSentinel | undefined;
  void navigator.wakeLock.request('screen').then(sentinel => {
    if (released) return sentinel.release();
    lock = sentinel;
  }).catch(() => { /* 低电量或无常亮权限时仍可录制。 */ });
  return () => {
    released = true;
    void lock?.release().catch(() => {});
  };
}
