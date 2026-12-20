import { useEffect, useRef, useState } from 'react';
import { api } from '@/services/api';
import { apiRequest } from '@/services/real/apiClient';
import type { ApiResponse } from '@/types/api';

type Options = {
  roomId?: string;
  guest?: boolean;
  audience?: boolean;
  onResult: (text: string, partial: string) => void;
  onError?: (message: string) => void;
};
type Method = 'map' | 'local';
type Session = { stream?: MediaStream; recorder?: MediaRecorder; timer?: number; abort: AbortController; clientId?: string };
type Phase = 'idle' | 'opening' | 'listening' | 'transcribing';
const sampleRate = 16000;
const seconds = 20;
const keyboard = '可以用键盘上的语音输入。';

// 访客只向当前页面的同源接口发送会场 Cookie，不能带上 MAP 登录信息，也不能跟随跳转。
async function request<T>(roomId: string | undefined, guest: boolean, signal: AbortSignal,
  body?: { pcm: string; mode: Method; clientId?: string; roomId?: string }, audience = false): Promise<ApiResponse<T>> {
  const method = body ? 'POST' : 'GET';
  // 访客全员场允许等待 65 秒，再给识别及回传留出时间。录音只上传一次。
  const timeoutMs = !body ? 6000 : guest && audience ? 110000 : 40000;
  if (!guest) return apiRequest<T>(api.emergence.live.dictation(), { method, ...(body ? { body } : {}), signal, timeoutMs });
  if (!roomId) throw new Error('未进入会场');
  const timeout = new AbortController();
  const abort = () => timeout.abort();
  const timer = window.setTimeout(abort, timeoutMs);
  signal.addEventListener('abort', abort, { once: true });
  try {
    const response = await fetch(api.emergence.live.guestDictation(roomId), {
      method, mode: 'same-origin', credentials: 'same-origin', redirect: 'error', cache: 'no-store',
      headers: { 'X-Live-Intent': 'join', ...(body?.clientId ? { 'Content-Type': 'application/json', 'Idempotency-Key': body.clientId } : {}) },
      body: body ? JSON.stringify(body) : undefined,
      signal: timeout.signal,
    });
    return await response.json();
  } finally {
    signal.removeEventListener('abort', abort);
    window.clearTimeout(timer);
  }
}

function decoder() {
  return window.OfflineAudioContext ??
    (window as Window & { webkitOfflineAudioContext?: typeof OfflineAudioContext }).webkitOfflineAudioContext;
}

// 让浏览器解码自己的容器（iOS Safari 通常是 MP4），只发送单声道、16 kHz、16 位小端 PCM。
async function asPcm(blob: Blob) {
  const Decoder = decoder();
  if (!Decoder || !blob.size) return;
  const context = new Decoder(1, 1, sampleRate);
  const decoded = await context.decodeAudioData(await blob.arrayBuffer());
  const samples = decoded.getChannelData(0).subarray(0, sampleRate * seconds);
  if (samples.length < sampleRate / 5) return;
  const bytes = new Uint8Array(samples.length * 2);
  const view = new DataView(bytes.buffer);
  for (let i = 0; i < samples.length; i++) {
    view.setInt16(i * 2, Math.max(-32768, Math.min(32767, Math.round(samples[i] * 32768))), true);
  }
  let data = '';
  for (let i = 0; i < bytes.length; i += 8192) data += String.fromCharCode(...bytes.subarray(i, i + 8192));
  return btoa(data);
}

function release(s: Session) {
  window.clearTimeout(s.timer);
  s.stream?.getTracks().forEach(track => track.stop());
  s.stream = undefined;
}

function discard(s: Session | null) {
  if (!s) return;
  s.abort.abort();
  try {
    if (s.recorder?.state === 'recording') s.recorder.stop();
  } finally {
    release(s);
  }
}

export function useLiveSpeech(opts: Options) {
  const { roomId, guest = false, audience = false } = opts;
  const [mode, setMode] = useState<Method>();
  const [phase, setPhase] = useState<Phase>('idle');
  const [elapsed, setElapsed] = useState(0);
  useEffect(() => {
    if (!audience || phase !== 'transcribing') return;
    const since = Date.now();
    const timer = window.setInterval(() => setElapsed(Math.floor((Date.now() - since) / 1000)), 1000);
    return () => window.clearInterval(timer);
  }, [audience, phase]);
  const current = useRef<Session | null>(null);
  const callbacks = useRef(opts);
  callbacks.current = opts;
  useEffect(() => {
    setMode(undefined);
    setPhase('idle');
    if (window.isSecureContext === false || !navigator.mediaDevices?.getUserMedia ||
        typeof MediaRecorder !== 'function' || !decoder() || (guest && !roomId)) return;
    const check = new AbortController();
    void request<{ available: boolean; mode?: Method }>(roomId, guest, check.signal).then(r => {
      if (!check.signal.aborted && r.success && r.data?.available) {
        // 未指定 mode 的旧服务只会在本地模式返回 available=true。
        if (!r.data.mode || r.data.mode === 'local') setMode('local');
        else if (r.data.mode === 'map' && roomId) setMode('map');
      }
    }).catch(() => { /* 保留输入法语音，不能在预检失败后悄悄更换听写服务。 */ });
    return () => {
      check.abort();
      discard(current.current);
      current.current = null;
    };
  }, [roomId, guest]);
  const cancel = () => {
    discard(current.current);
    current.current = null;
    setPhase('idle');
  };
  const stop = () => {
    const s = current.current;
    if (s?.recorder?.state !== 'recording') return;
    setPhase('transcribing');
    s.recorder.stop();
    release(s);
  };
  const start = async () => {
    if (!mode || current.current) return;
    const s: Session = { abort: new AbortController() };
    setElapsed(0);
    current.current = s;
    const active = () => current.current === s && !s.abort.signal.aborted;
    const fail = (info: string) => {
      if (!active()) return;
      cancel();
      callbacks.current.onError?.(info);
    };
    try {
      setPhase('opening');
      if (guest) s.clientId = crypto.randomUUID();
      s.timer = window.setTimeout(() => fail('麦克风还没开启，请允许录音。' + keyboard), 20000);
      s.stream = await navigator.mediaDevices.getUserMedia({ audio: { channelCount: 1 } });
      if (!active()) { release(s); return; }
      window.clearTimeout(s.timer);
      const rec = new MediaRecorder(s.stream);
      s.recorder = rec;
      const chunks: Blob[] = [];
      rec.ondataavailable = e => { if (active() && e.data.size) chunks.push(e.data); };
      rec.onerror = () => fail('录音中断了，请重说。' + keyboard);
      rec.onstop = async () => {
        release(s);
        if (!active()) return;
        setPhase('transcribing');
        try {
          const pcm = await asPcm(new Blob(chunks, { type: rec.mimeType || chunks[0]?.type }));
          if (!active()) return;
          if (!pcm) return fail('没有录到完整的话，请重说。' + keyboard);
          const reply = await request<{ text: string }>(roomId, guest, s.abort.signal,
            guest ? { pcm, mode, clientId: s.clientId } : { pcm, mode, roomId }, audience);
          if (!active()) return;
          if (!reply.success || !reply.data?.text) return fail(reply.error?.message || '没有听清，请再说一次。' + keyboard);
          callbacks.current.onResult(reply.data.text, '');
          cancel();
        } catch { fail('这次听写没有完成，原来的输入已保留。' + keyboard); }
      };
      rec.start();
      setPhase('listening');
      s.timer = window.setTimeout(stop, seconds * 1000);
    } catch { fail('麦克风没有开启，请检查录音权限。' + keyboard); }
  };
  return {
    supported: !!mode,
    local: mode === 'local',
    hint: audience && phase === 'transcribing' && elapsed >= 2
      ? `已等 ${elapsed} 秒，请勿重复录音`
      : mode === 'map' ? '录音将发送至 MAP 听写 · 最长 20 秒' : mode === 'local' ? '本地听写 · 最长 20 秒' : keyboard,
    listening: phase === 'listening', requesting: phase === 'opening',
    transcribing: phase === 'opening' || phase === 'transcribing',
    start, stop, cancel, toggle: () => phase === 'listening' ? stop() : start(),
  };
}
