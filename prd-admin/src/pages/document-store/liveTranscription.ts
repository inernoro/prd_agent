import { liveTranscriptionRetryDelayMs } from './recordingCaptureView';

export type LiveTranscriptionEvent = {
  type: 'ready' | 'status' | 'partial' | 'final' | 'degraded' | 'error';
  sequence?: number;
  text?: string;
  stable?: boolean;
  message?: string;
  provider?: string;
  model?: string;
  attempt?: number;
  totalAttempts?: number;
  errorCode?: string;
};

export type LiveTranscriptionState = 'connecting' | 'live' | 'finalizing' | 'completed' | 'degraded';

export function reduceLiveTranscriptionView(
  currentText: string,
  event: LiveTranscriptionEvent,
): { text: string; state: LiveTranscriptionState; message: string } {
  const text = event.text?.trim() || currentText;
  switch (event.type) {
    case 'final':
      return { text, state: 'completed', message: event.message || '实时转写已完成' };
    case 'degraded':
    case 'error':
      return { text, state: 'degraded', message: event.message || '实时转写已降级，结束后将自动校准' };
    case 'ready':
    case 'partial':
      return { text, state: 'live', message: event.message || '正在实时转写' };
    default:
      return { text, state: 'connecting', message: event.message || '正在连接实时转写' };
  }
}

const TARGET_SAMPLE_RATE = 16_000;
const FRAME_SAMPLES = 1_600;
const MAX_QUEUED_FRAMES = 300;
const MAX_RECONNECT_ATTEMPTS = 3;
export const MAX_PENDING_LIVE_PCM_FRAMES = 100;

/**
 * 会话创建前的 PCM 只允许短时缓冲。达到上限后返回 false 并清空已有帧，
 * 调用方必须停用本次实时转写，让完整录音在结束后统一校准；禁止跳过中段后
 * 继续生成连续序号，否则服务端无法识别音频缺口。
 */
export function bufferPendingLivePcm(
  pending: Int16Array[],
  pcm: Int16Array,
  capacity = MAX_PENDING_LIVE_PCM_FRAMES,
): boolean {
  if (pending.length >= capacity) {
    pending.length = 0;
    return false;
  }
  pending.push(pcm);
  return true;
}

export class StreamingPcm16Resampler {
  private nextSourcePosition = 0;
  private inputSamplesSeen = 0;
  private previousSample: number | null = null;

  constructor(
    private readonly inputSampleRate: number,
    private readonly outputSampleRate = TARGET_SAMPLE_RATE,
  ) {
    if (inputSampleRate <= 0 || outputSampleRate <= 0)
      throw new Error('采样率必须大于 0');
  }

  process(input: Float32Array): Int16Array {
    if (input.length === 0) return new Int16Array();
    const ratio = this.inputSampleRate / this.outputSampleRate;
    const blockStart = this.inputSamplesSeen;
    const blockEnd = blockStart + input.length;
    const lastAvailablePosition = blockEnd - 1;
    const samples: number[] = [];
    while (this.nextSourcePosition <= lastAvailablePosition) {
      const left = Math.floor(this.nextSourcePosition);
      const fraction = this.nextSourcePosition - left;
      // 非整数位置若落在块尾与下一块首样本之间，必须等下一次 process 再插值。
      // previousSample 保留上一块末样本，使分块输入与整段输入得到完全相同的 PCM。
      if (fraction > 0 && left + 1 >= blockEnd) break;
      const readSample = (position: number): number => {
        if (position === blockStart - 1 && this.previousSample != null)
          return this.previousSample;
        return input[position - blockStart];
      };
      const leftSample = readSample(left);
      const rightSample = fraction === 0 ? leftSample : readSample(left + 1);
      const sample = leftSample + (rightSample - leftSample) * fraction;
      samples.push(floatToPcm16(sample));
      this.nextSourcePosition += ratio;
    }
    this.previousSample = input[input.length - 1];
    this.inputSamplesSeen = blockEnd;
    return Int16Array.from(samples);
  }
}

export function floatToPcm16(value: number): number {
  const clamped = Math.max(-1, Math.min(1, value));
  return clamped < 0
    ? Math.round(clamped * 0x8000)
    : Math.round(clamped * 0x7fff);
}

export class PcmFrameAccumulator {
  private readonly pending: Int16Array;
  private pendingLength = 0;

  constructor(private readonly frameSamples = FRAME_SAMPLES) {
    if (!Number.isInteger(frameSamples) || frameSamples <= 0)
      throw new Error('PCM 分帧长度必须为正整数');
    this.pending = new Int16Array(frameSamples);
  }

  push(input: Int16Array): Int16Array[] {
    const frames: Int16Array[] = [];
    let offset = 0;
    while (offset < input.length) {
      const count = Math.min(this.frameSamples - this.pendingLength, input.length - offset);
      this.pending.set(input.subarray(offset, offset + count), this.pendingLength);
      this.pendingLength += count;
      offset += count;
      if (this.pendingLength === this.frameSamples) {
        frames.push(this.pending.slice());
        this.pendingLength = 0;
      }
    }
    return frames;
  }

  flush(): Int16Array | null {
    if (this.pendingLength === 0) return null;
    const tail = this.pending.slice(0, this.pendingLength);
    this.pendingLength = 0;
    return tail;
  }
}

/**
 * 将连续采样切成实时传输帧，并把暂停区间从实时 PCM 中明确隔离。
 * MediaRecorder 暂停时 AudioContext 仍会产出采样；若只在成帧后过滤，暂停前尾样本
 * 会和暂停区间或恢复后的样本混成一帧，序号却仍连续。这里在暂停边界先冲刷尾帧，
 * 暂停期间拒收采样，恢复时重置重采样相位，使实时流与最终录音的有效区间一致。
 */
export class LivePcmFrameGate {
  private resampler: StreamingPcm16Resampler;
  private readonly accumulator = new PcmFrameAccumulator();
  private accepting = true;
  private stopped = false;

  constructor(
    private readonly inputSampleRate: number,
    private readonly onPcm: (pcm: Int16Array) => void,
  ) {
    this.resampler = new StreamingPcm16Resampler(inputSampleRate);
  }

  push(samples: Float32Array): void {
    if (!this.accepting || this.stopped) return;
    for (const frame of this.accumulator.push(this.resampler.process(samples))) {
      this.onPcm(frame);
    }
  }

  pause(): void {
    if (!this.accepting || this.stopped) return;
    this.flushTail();
    this.accepting = false;
  }

  resume(): void {
    if (this.accepting || this.stopped) return;
    this.resampler = new StreamingPcm16Resampler(this.inputSampleRate);
    this.accepting = true;
  }

  stop(): void {
    if (this.stopped) return;
    if (this.accepting) this.flushTail();
    this.accepting = false;
    this.stopped = true;
  }

  private flushTail(): void {
    const tail = this.accumulator.flush();
    if (tail) this.onPcm(tail);
  }
}

export type LivePcmCaptureController = {
  pause: () => void;
  resume: () => void;
  stop: () => void;
};

export function encodeLivePcmFrame(sequence: number, pcm: Int16Array): ArrayBuffer {
  if (!Number.isInteger(sequence) || sequence <= 0)
    throw new Error('实时音频顺序号必须为正整数');
  const frame = new ArrayBuffer(4 + pcm.byteLength);
  const view = new DataView(frame);
  view.setInt32(0, sequence, true);
  new Int16Array(frame, 4).set(pcm);
  return frame;
}

function apiWebSocketUrl(sessionId: string, resumed = false): string {
  const configured = ((import.meta.env.VITE_API_BASE_URL as string | undefined) ?? '')
    .trim()
    .replace(/\/+$/, '');
  const relativePath = `/api/document-store/recording-uploads/${encodeURIComponent(sessionId)}/live-transcription`;
  const httpUrl = configured
    ? new URL(
        `${configured}${configured.endsWith('/api') ? relativePath.slice(4) : relativePath}`,
        window.location.origin,
      )
    : new URL(relativePath, window.location.origin);
  httpUrl.protocol = httpUrl.protocol === 'https:' ? 'wss:' : 'ws:';
  if (resumed) httpUrl.searchParams.set('resumed', 'true');
  return httpUrl.toString();
}

export class LiveTranscriptionSocket {
  private socket: WebSocket | null = null;
  private sequence = 0;
  private queuedFrames: Int16Array[] = [];
  private terminalEvent: LiveTranscriptionEvent | null = null;
  private terminalWaiters: Array<(event: LiveTranscriptionEvent | null) => void> = [];
  private state: LiveTranscriptionState = 'connecting';
  private reconnectAttempts = 0;
  private reconnectTimer: number | null = null;
  private intentionallyClosing = false;

  constructor(
    private readonly sessionId: string,
    private readonly token: string,
    private readonly onEvent: (event: LiveTranscriptionEvent) => void,
    private readonly onState: (state: LiveTranscriptionState) => void,
    /**
     * 已排期的下一次重连时刻（epoch ms），没有排期时为 null。
     * 采集屏那句「N 秒后重试」只能由它驱动：没有真的排期就不许显示倒计时，
     * 否则那行字是画上去的，不是系统真的打算做的事。
     */
    private readonly onRetryScheduled: (nextRetryAt: number | null) => void = () => undefined,
  ) {}

  connect(): void {
    if (this.socket || this.terminalEvent || this.intentionallyClosing) return;
    this.openSocket();
  }

  private openSocket(): void {
    this.onRetryScheduled(null);
    this.setState('connecting');
    const resumed = this.reconnectAttempts > 0;
    const socket = new WebSocket(
      apiWebSocketUrl(this.sessionId, resumed),
      ['map-live-asr', `bearer.${this.token}`],
    );
    socket.binaryType = 'arraybuffer';
    this.socket = socket;
    socket.onopen = () => {
      if (this.socket !== socket) return;
      /*
       * 这里**不**重置退避计数。「连上」不等于「这条连接有用」：弱网下的典型形态是
       * 握手成功、随即被中间设备掐断，一开就重置的话退避永远停在第一档，
       * 变成每 800ms 敲一次的死循环，既压不住抖动，也永远走不到「多次重连失败」那一档。
       * 重置放在真的收到第一条服务端事件之后（见 onmessage）。
       */
      this.sequence = 0;
      this.setState('live');
      for (const pcm of this.queuedFrames) socket.send(encodeLivePcmFrame(++this.sequence, pcm));
      this.queuedFrames = [];
    };
    socket.onmessage = (message) => {
      if (typeof message.data !== 'string') return;
      try {
        const event = JSON.parse(message.data) as LiveTranscriptionEvent;
        if (!event?.type) return;
        /*
         * 只有**真的吐出转写结果**才把退避归零：`partial`/`final` 是硬证据。
         * `ready` 不算——它在上游握手一完成就发（`DoubaoStreamAsrService`：发完 ready
         * 才开始消费 PCM），「握手成功后立刻断」这一圈照样能无限循环。
         * `status` 不算——服务端在挑选/连接上游的过程中就会发它（「正在连接实时转写」），
         * 一收到就归零的话，弱网下「连上→发 status→掉线」这一圈可以无限循环：
         * 退避永远停在第一档、计数永远到不了上限，稿面要的那一档降级态永远不出现
         * （Codex P1 抓到的正是这条）。
         */
        if (event.type === 'partial' || event.type === 'final') {
          this.reconnectAttempts = 0;
        }
        if (event.type === 'ready' || event.type === 'partial') this.setState('live');
        if (event.type === 'final') this.setState('completed');
        if (event.type === 'degraded' || event.type === 'error') this.setState('degraded');
        this.onEvent(event);
        if (event.type === 'final' || event.type === 'degraded' || event.type === 'error')
          this.resolveTerminal(event);
      } catch {
        // 无效消息不应打断录音与本地保险箱。
      }
    };
    socket.onerror = () => {
      this.handleDisconnect(socket);
    };
    socket.onclose = () => {
      this.handleDisconnect(socket);
    };
  }

  send(pcm: Int16Array): void {
    if (pcm.length === 0 || this.terminalEvent) return;
    if (this.socket?.readyState === WebSocket.OPEN) {
      this.socket.send(encodeLivePcmFrame(++this.sequence, pcm));
      return;
    }
    if (this.queuedFrames.length >= MAX_QUEUED_FRAMES) {
      this.setState('degraded');
      this.resolveTerminal({
        type: 'degraded',
        message: '网络过慢，实时转写已降级，录音仍在安全保存',
      });
      this.close();
      return;
    }
    this.queuedFrames.push(pcm.slice());
  }

  async finish(timeoutMs = 90_000): Promise<LiveTranscriptionEvent | null> {
    if (this.terminalEvent) {
      const terminal = this.terminalEvent;
      this.signalFinishAndClose();
      return terminal;
    }
    this.setState('finalizing');
    const socket = this.socket;
    if (!socket) {
      // 用户可能恰好在断线后的重连退避窗口点击结束。此时必须取消后续重连，
      // 并明确降级到完整音频校准，不能让抽屉关闭后又建立一条孤儿 WebSocket。
      this.setState('degraded');
      this.resolveTerminal({
        type: 'degraded',
        message: '实时转写正在重连，录音结束后将自动校准完整原文',
      });
      this.close();
      return this.terminalEvent;
    }

    // 必须先登记终态等待，再等待 WebSocket 建连。连接错误和 close 都可能在
    // 下面的 await 期间到达；若事后才登记 waiter，一次性终态事件会永久丢失。
    const terminalPromise = this.waitForTerminal(timeoutMs);

    if (socket.readyState === WebSocket.CONNECTING) {
      await this.waitForConnection(socket, terminalPromise);
    }
    if (this.terminalEvent) {
      this.signalFinishAndClose();
      return this.terminalEvent;
    }
    if (socket.readyState !== WebSocket.OPEN) {
      this.setState('degraded');
      this.resolveTerminal({
        type: 'degraded',
        message: '实时转写连接超时，录音结束后将自动转写',
      });
      this.close();
      return this.terminalEvent;
    }
    if (socket.readyState === WebSocket.OPEN) {
      socket.send(JSON.stringify({ type: 'finish', lastSequence: this.sequence }));
    }

    const terminal = await terminalPromise;
    if (!terminal) {
      this.setState('degraded');
      this.resolveTerminal({
        type: 'degraded',
        message: '实时转写收尾超时，录音结束后将自动校准',
      });
    }
    this.close();
    return terminal ?? this.terminalEvent;
  }

  private signalFinishAndClose(): void {
    const socket = this.socket;
    if (socket?.readyState === WebSocket.OPEN) {
      socket.send(JSON.stringify({ type: 'finish', lastSequence: this.sequence }));
    }
    this.close();
  }

  close(): void {
    this.intentionallyClosing = true;
    // 断网可能发生在 finish 正等待最后一句时，立即解除等待并改用完整录音。
    if (this.terminalWaiters.length) this.resolveTerminal({ type: 'degraded', message: '实时转写中断，结束后自动补转写' });
    this.onRetryScheduled(null);
    if (this.reconnectTimer != null) {
      window.clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
    const socket = this.socket;
    if (socket && socket.readyState < WebSocket.CLOSING)
      socket.close(1000, 'recording-finished');
    this.socket = null;
    this.queuedFrames = [];
  }

  private handleDisconnect(socket: WebSocket): void {
    if (this.socket !== socket || this.terminalEvent || this.intentionallyClosing) return;
    this.socket = null;
    if (this.reconnectTimer != null) return;
    if (this.reconnectAttempts >= MAX_RECONNECT_ATTEMPTS) {
      this.setState('degraded');
      this.resolveTerminal({
        type: 'degraded',
        message: '实时转写多次重连失败，录音结束后将自动校准完整原文',
      });
      return;
    }

    this.reconnectAttempts += 1;
    this.setState('connecting');
    this.onEvent({
      type: 'status',
      attempt: this.reconnectAttempts,
      totalAttempts: MAX_RECONNECT_ATTEMPTS,
      message: `实时转写连接中断，正在重连 ${this.reconnectAttempts}/${MAX_RECONNECT_ATTEMPTS}`,
    });
    const delayMs = liveTranscriptionRetryDelayMs(this.reconnectAttempts);
    this.onRetryScheduled(Date.now() + delayMs);
    this.reconnectTimer = window.setTimeout(() => {
      this.reconnectTimer = null;
      this.openSocket();
    }, delayMs);
  }

  private setState(state: LiveTranscriptionState): void {
    if (this.state === state) return;
    this.state = state;
    this.onState(state);
  }

  private resolveTerminal(event: LiveTranscriptionEvent): void {
    if (this.terminalEvent) return;
    this.terminalEvent = event;
    this.onRetryScheduled(null);
    for (const resolve of this.terminalWaiters.splice(0)) resolve(event);
  }

  private waitForTerminal(timeoutMs: number): Promise<LiveTranscriptionEvent | null> {
    if (this.terminalEvent) return Promise.resolve(this.terminalEvent);
    return new Promise((resolve) => {
      let settled = false;
      const timeout = { id: undefined as number | undefined };
      const waiter = (event: LiveTranscriptionEvent | null) => {
        if (settled) return;
        settled = true;
        if (timeout.id !== undefined) window.clearTimeout(timeout.id);
        const index = this.terminalWaiters.indexOf(waiter);
        if (index >= 0) this.terminalWaiters.splice(index, 1);
        resolve(event);
      };
      this.terminalWaiters.push(waiter);
      timeout.id = window.setTimeout(() => waiter(null), timeoutMs);
      // 保持终态为 sticky 状态，防止未来重构在登记 waiter 附近再次引入竞态。
      if (this.terminalEvent) waiter(this.terminalEvent);
    });
  }

  private async waitForConnection(
    socket: WebSocket,
    terminalPromise: Promise<LiveTranscriptionEvent | null>,
  ): Promise<void> {
    const timeout = { id: undefined as number | undefined };
    let handleOpen: () => void = () => undefined;
    const opened = new Promise<void>((resolve) => {
      handleOpen = () => resolve();
      socket.addEventListener('open', handleOpen, { once: true });
    });
    const timedOut = new Promise<void>((resolve) => {
      timeout.id = window.setTimeout(resolve, 2500);
    });
    try {
      await Promise.race([opened, terminalPromise.then(() => undefined), timedOut]);
    } finally {
      if (timeout.id !== undefined) window.clearTimeout(timeout.id);
      socket.removeEventListener('open', handleOpen);
    }
  }
}

// 申请麦克风时并行预热。拿到音轨就同步接入，不能等模块下载或编译才开始录音。
export function prepareLivePcmCapture(context: AudioContext) {
  let ready = false;
  if (context.audioWorklet && typeof AudioWorkletNode !== 'undefined') {
    const sourceCode = `
      class MapLivePcmProcessor extends AudioWorkletProcessor {
        constructor() {
          super();
          this.stopped = false;
          this.port.onmessage = () => { this.stopped = true; };
        }
        process(inputs) {
          if (this.stopped) return false;
          const input = inputs[0] && inputs[0][0];
          if (input && input.length) this.port.postMessage(input.slice());
          return true;
        }
      }
      registerProcessor('map-live-pcm', MapLivePcmProcessor);
    `;
    const moduleUrl = URL.createObjectURL(new Blob([sourceCode], { type: 'text/javascript' }));
    try {
      void context.audioWorklet.addModule(moduleUrl)
        .then(() => { ready = true; }, () => {})
        .finally(() => URL.revokeObjectURL(moduleUrl));
    } catch {
      URL.revokeObjectURL(moduleUrl);
    }
  }
  return (source: MediaStreamAudioSourceNode, onPcm: (pcm: Int16Array) => void) =>
    startLivePcmCapture(context, source, onPcm, ready);
}

function startLivePcmCapture(
  context: AudioContext,
  source: MediaStreamAudioSourceNode,
  onPcm: (pcm: Int16Array) => void,
  workletReady: boolean,
): LivePcmCaptureController {
  const gate = new LivePcmFrameGate(context.sampleRate, onPcm);
  if (workletReady) {
    try {
      const node = new AudioWorkletNode(context, 'map-live-pcm');
      const silent = context.createGain();
      silent.gain.value = 0;
      node.port.onmessage = (event: MessageEvent<Float32Array>) => gate.push(event.data);
      source.connect(node);
      node.connect(silent);
      silent.connect(context.destination);
      let disconnected = false;
      return {
        pause: () => gate.pause(),
        resume: () => gate.resume(),
        stop: () => {
          if (disconnected) return;
          disconnected = true;
          gate.stop();
          node.port.onmessage = null;
          node.port.postMessage('stop');
          source.disconnect(node);
          node.disconnect();
          silent.disconnect();
        },
      };
    } catch {
      // 部分 Safari 版本暴露 audioWorklet 但禁止 blob module；继续走 ScriptProcessor 兼容路径。
    }
  }

  const processor = context.createScriptProcessor(4096, 1, 1);
  const silent = context.createGain();
  silent.gain.value = 0;
  processor.onaudioprocess = (event) => {
    gate.push(event.inputBuffer.getChannelData(0));
  };
  source.connect(processor);
  processor.connect(silent);
  silent.connect(context.destination);
  let disconnected = false;
  return {
    pause: () => gate.pause(),
    resume: () => gate.resume(),
    stop: () => {
      if (disconnected) return;
      disconnected = true;
      gate.stop();
      processor.onaudioprocess = null;
      source.disconnect(processor);
      processor.disconnect();
      silent.disconnect();
    },
  };
}
