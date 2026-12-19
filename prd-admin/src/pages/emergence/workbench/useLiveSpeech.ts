import { useEffect, useRef, useState } from 'react';
import { useSpeechInput } from '@/lib/useSpeechInput';
import { api } from '@/services/api';
import { apiRequest } from '@/services/real/apiClient';

const path = api.emergence.live.dictation();
type Options = Parameters<typeof useSpeechInput>[0];
type Session = { stream?: MediaStream; recorder?: MediaRecorder; timer?: number; abort: AbortController };

// Produce bounded mono PCM in the browser so the host never needs to decode arbitrary uploads.
async function asPcm(blob: Blob) {
  const context = new OfflineAudioContext(1, 1, 16000);
  const decoded = await context.decodeAudioData(await blob.arrayBuffer());
  const samples = decoded.getChannelData(0).subarray(0, 16000 * 21);
  const shorts = new Int16Array(samples.length);
  for (let i = 0; i < shorts.length; i++) shorts[i] = Math.max(-32768, Math.min(32767, Math.round(samples[i] * 32768)));
  const bytes = new Uint8Array(shorts.buffer);
  let data = '';
  for (let i = 0; i < bytes.length; i += 8192) data += String.fromCharCode(...bytes.subarray(i, i + 8192));
  return btoa(data);
}

function release(s: Session) {
  window.clearTimeout(s.timer);
  s.stream?.getTracks().forEach(track => track.stop());
}

function discard(s?: Session | null) {
  if (!s) return;
  s.abort.abort();
  if (s.recorder?.state === 'recording') s.recorder.stop();
  release(s);
}

export function useLiveSpeech(opts: Options) {
  const native = useSpeechInput(opts);
  const [local, setLocal] = useState<boolean>();
  const [listening, listen] = useState(false);
  const [transcribing, wait] = useState(false);
  const current = useRef<Session | null>(null);
  const callbacks = useRef(opts);
  callbacks.current = opts;
  useEffect(() => {
    const check = new AbortController();
    void apiRequest<{ available: boolean }>(path, { signal: check.signal, timeoutMs: 5000 })
      .then(r => !check.signal.aborted && setLocal(Boolean(r.success && r.data?.available)))
      .catch(() => { if (!check.signal.aborted) setLocal(false); });
    return () => {
      check.abort();
      discard(current.current);
      current.current = null;
    };
  }, []);
  const cancel = () => {
    discard(current.current);
    current.current = null;
    listen(false);
    wait(false);
  };
  const stop = () => {
    const s = current.current;
    if (s?.recorder?.state !== 'recording') return cancel();
    listen(false);
    wait(true);
    s.recorder.stop();
    release(s);
  };
  const start = async () => {
    if (current.current) return;
    const s: Session = { abort: new AbortController() };
    current.current = s;
    const active = () => current.current === s && !s.abort.signal.aborted;
    const fail = (info: string) => {
      if (!active()) return;
      cancel();
      callbacks.current.onError?.(info);
    };
    try {
      wait(true);
      s.stream = await navigator.mediaDevices.getUserMedia({ audio: { channelCount: 1 } });
      if (!active()) { release(s); return; }
      const rec = new MediaRecorder(s.stream);
      s.recorder = rec;
      const chunks: Blob[] = [];
      rec.ondataavailable = e => { if (active()) chunks.push(e.data); };
      rec.onerror = () => fail('录音中断了，请重说或手动输入。');
      rec.onstop = async () => {
        release(s);
        if (!active()) return;
        listen(false);
        wait(true);
        try {
          const pcm = await asPcm(new Blob(chunks, { type: rec.mimeType }));
          if (!active()) return;
          const reply = await apiRequest<{ text: string }>(path, { method: 'POST', body: { pcm }, signal: s.abort.signal, timeoutMs: 40000 });
          if (!active()) return;
          if (!reply.success || !reply.data?.text) return fail(reply.error?.message || '没有听清，请再说一次。');
          callbacks.current.onResult(reply.data.text, '');
          cancel();
        } catch { fail('这次没听清，可以再说一次或手动输入。'); }
      };
      rec.start();
      wait(false);
      listen(true);
      s.timer = window.setTimeout(stop, 20000);
    } catch { fail('麦克风没有开启，请检查录音权限或直接输入。'); }
  };
  if (!local) return { ...native, supported: local === false && native.supported, transcribing: false, local: false };
  return {
    supported: !!navigator.mediaDevices?.getUserMedia && typeof MediaRecorder === 'function' && typeof OfflineAudioContext === 'function',
    local, listening, transcribing, start, stop, cancel, toggle: () => listening ? stop() : start(),
  };
}
