const MAX_CARRY = 64 * 1024;

/** 与录音机、波形播放器一样显示完整秒数，避免保存前后同一段录音相差一秒。 */
export function formatRecordingDuration(seconds: number): string {
  if (!Number.isFinite(seconds) || seconds <= 0) return '';
  const total = Math.floor(seconds);
  const pad = (value: number) => String(value).padStart(2, '0');
  const minutes = Math.floor(total / 60);
  const clock = `${pad(minutes % 60)}:${pad(total % 60)}`;
  return minutes < 60 ? clock : `${Math.floor(minutes / 60)}:${clock}`;
}

export function createRecordingClock(mime: string) {
  if (/^audio\/webm\b/i.test(mime)) return new WebmOpusClock();
  if (/^audio\/mp4\b.*\bmp4a\.40\.2\b/i.test(mime)) return new AacClock();
  return null;
}

/**
 * 限于 MediaRecorder 生成的单轨 WebM/Opus。Android 的块时间戳可能随系统时钟
 * 跳跃，不能代表音频长度。逐包读 TOC，累加实际编码的采样时长（RFC 6716 §3）。
 * 不解码、不改写文件。其他封装或无法识别的块交回计时器估算。
 */
function opusPacketMs(bytes: Uint8Array, start: number, end: number) {
  const toc = bytes[start];
  const config = toc >> 3;
  const frameMs = config >= 16 ? 2.5 * (1 << (config & 3))
    : config >= 12 ? 10 * (1 << (config & 1))
    : [10, 20, 40, 60][config & 3];
  const code = toc & 3;
  if (code === 3 && start + 1 >= end) return 0;
  const frames = code === 3 ? bytes[start + 1] & 63 : code === 0 ? 1 : 2;
  return frameMs * frames;
}

const SEGMENT = 0x18538067;
const CLUSTER = 0x1f43b675;
const TRACKS = 0x1654ae6b;
const SIMPLE_BLOCK = 0xa3;

class WebmOpusClock {
  private carry = new Uint8Array(0);
  private opus = false;
  private totalMs = 0;
  private unsupported = false;

  append(part: Uint8Array): number | null {
    if (this.unsupported) return null;
    let data = part;
    if (this.carry.length) {
      data = new Uint8Array(this.carry.length + part.length);
      data.set(this.carry);
      data.set(part, this.carry.length);
    }
    let offset = 0;
    while (offset < data.length) {
      // EBML 的 ID 和长度均为变长整数，分片边界可以落在任何字节。
      const idBytes = Math.clz32(data[offset]) - 23;
      if (idBytes > 4) return this.disable();
      const lengthOffset = offset + idBytes;
      if (lengthOffset >= data.length) break;
      const lengthBytes = Math.clz32(data[lengthOffset]) - 23;
      if (lengthBytes > 8) return this.disable();
      const body = lengthOffset + lengthBytes;
      if (body > data.length) break;
      let id = 0;
      for (let i = offset; i < lengthOffset; i++) id = id * 256 + data[i];
      if (id === SEGMENT || id === CLUSTER) {
        // 这两种容器常以未知长度开始，继续读取其子元素。
        offset = body;
        continue;
      }
      let size = data[lengthOffset] & (0xff >> lengthBytes);
      for (let i = lengthOffset + 1; i < body; i++) size = size * 256 + data[i];
      if (size > MAX_CARRY) return this.disable();
      const end = body + size;
      if (end > data.length) break;
      if (id === TRACKS) {
        this.opus = new TextDecoder().decode(data.subarray(body, end)).includes('A_OPUS');
        if (!this.opus) return this.disable();
      } else if (id === SIMPLE_BLOCK) {
        // 仅处理轨道 1、每块一个包；跳过轨道号、相对时间戳和标志。
        if (!this.opus || size < 5 || data[body] !== 0x81 || (data[body + 3] & 6)) return this.disable();
        const ms = opusPacketMs(data, body + 4, end);
        if (!ms || ms > 120) return this.disable();
        this.totalMs += ms;
      } else if (id === 0xa0) {
        return this.disable(); // BlockGroup 不属于这里支持的单包格式
      }
      offset = end;
    }
    this.carry = data.slice(offset);
    return this.totalMs;
  }

  private disable() {
    this.unsupported = true;
    this.carry = new Uint8Array(0);
    return null;
  }
}

// 仅匹配录音器选择的单轨、分片式 AAC-LC。逐层找指定子框，避免在音频载荷中误匹配。
function childBox(parent: DataView, ...path: string[]): DataView | null {
  let box = parent;
  for (const type of path) {
    let found: DataView | null = null;
    for (let p = 0; p + 8 <= box.byteLength;) {
      const size = box.getUint32(p);
      if (size < 8 || p + size > box.byteLength) return null;
      if (boxType(box, p) === type) {
        if (found) return null;
        found = new DataView(box.buffer, box.byteOffset + p + 8, size - 8);
      }
      p += size;
    }
    if (!found) return null;
    box = found;
  }
  return box;
}

function boxType(box: DataView, p: number) {
  return String.fromCharCode(box.getUint8(p + 4), box.getUint8(p + 5), box.getUint8(p + 6), box.getUint8(p + 7));
}

class AacClock {
  private carry = new Uint8Array(0);
  private sampleRate = 0;
  private pendingFrames = 0;
  private samples = 0;

  append(part: Uint8Array): number | null {
    const data = new Uint8Array(this.carry.length + part.length);
    data.set(this.carry);
    data.set(part, this.carry.length);
    const view = new DataView(data.buffer);
    let p = 0;
    while (p + 8 <= data.length) {
      const size = view.getUint32(p);
      if (size < 8) return null;
      if (p + size > data.length) break;
      const type = boxType(view, p);
      const box = new DataView(data.buffer, p + 8, size - 8);
      if (type === 'moov') {
        const stsd = childBox(box, 'trak', 'mdia', 'minf', 'stbl', 'stsd');
        // stsd 全框头、条目数、唯一的 mp4a 音频条目，采样率为 16.16 定点数。
        if (!stsd || stsd.byteLength < 44 || stsd.getUint32(4) !== 1 || boxType(stsd, 8) !== 'mp4a') return null;
        this.sampleRate = stsd.getUint16(40);
        if (!this.sampleRate) return null;
      } else if (type === 'moof') {
        const run = childBox(box, 'traf', 'trun');
        if (!this.sampleRate || this.pendingFrames || !run || run.byteLength < 8) return null;
        this.pendingFrames = run.getUint32(4);
      } else if (type === 'mdat') {
        // 只计已收到对应完整 mdat 的帧，不能拿片段开始时间或锁屏间隔推算。
        if (!this.pendingFrames || this.pendingFrames > box.byteLength) return null;
        this.samples += this.pendingFrames * 1024;
        this.pendingFrames = 0;
      }
      p += size;
    }
    if (data.length - p > MAX_CARRY) return null;
    this.carry = data.slice(p);
    return this.sampleRate ? this.samples * 1000 / this.sampleRate : 0;
  }
}
