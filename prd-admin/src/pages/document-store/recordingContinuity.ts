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
