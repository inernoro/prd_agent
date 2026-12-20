// @vitest-environment jsdom
import { Blob as NodeBlob } from 'node:buffer';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { useLiveSpeech } from '../useLiveSpeech';

const apiRequest = vi.hoisted(() => vi.fn());
vi.mock('@/services/real/apiClient', () => ({ apiRequest }));
vi.mock('@/services/api', () => ({ api: { emergence: { live: {
  dictation: () => '/api/emergence/live/dictation',
  guestDictation: (id: string) => '/api/live-preview/' + encodeURIComponent(id) + '/dictation',
} } } }));
const ok = (data: object) => ({ success: true, data });
const response = (data: object) => ({ json: async () => ok(data) });
const record = vi.fn();
const done = vi.fn();
const warn = vi.fn();
const fetchGuest = vi.fn();
const stopTrack = vi.fn();
const stream = { getTracks: () => [{ stop: stopTrack }] };

class Recorder {
  state = 'inactive';
  mimeType = 'audio/mp4';
  ondataavailable?: (e: { data: Blob }) => void;
  onstop?: () => void;
  start() { this.state = 'recording'; }
  stop() {
    this.state = 'inactive';
    this.ondataavailable?.({ data: new Blob([new Uint8Array(24)], { type: 'audio/mp4' }) });
    this.onstop?.();
  }
}
class Decoder {
  async decodeAudioData() {
    return { getChannelData: () => new Float32Array(16000 * 21).fill(0.5) };
  }
}

let root: Root, host: HTMLElement, speech: ReturnType<typeof useLiveSpeech>;
function Input({ guest, audience }: { guest: boolean; audience?: boolean }) {
  speech = useLiveSpeech({ roomId: 'p1', guest, audience, onResult: done, onError: warn });
  return null;
}
const mount = (guest = true) => act(async () => root.render(<Input guest={guest} />));

beforeEach(() => {
  vi.clearAllMocks();
  vi.useFakeTimers();
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  vi.stubGlobal('isSecureContext', true);
  vi.stubGlobal('Blob', NodeBlob);
  vi.stubGlobal('navigator', { mediaDevices: { getUserMedia: record } });
  vi.stubGlobal('MediaRecorder', Recorder);
  vi.stubGlobal('OfflineAudioContext', undefined);
  vi.stubGlobal('webkitOfflineAudioContext', Decoder);
  vi.stubGlobal('fetch', fetchGuest);
  host = document.body.appendChild(document.createElement('div'));
  root = createRoot(host);
  record.mockResolvedValue(stream);
  fetchGuest.mockResolvedValue(response({ available: true, mode: 'map' }));
});
afterEach(async () => {
  await act(async () => root.unmount());
  host.remove();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

it('访客预检不触发录音，Safari 容器只提交同源 20 秒小端 PCM，结果回填等待确认', async () => {
  await mount();
  expect(speech.hint).toContain('录音将发送至 MAP');
  expect(record).not.toHaveBeenCalled();
  expect(fetchGuest.mock.calls[0][1].headers['X-Live-Intent']).toBe('join');
  await act(async () => speech.start());
  expect(speech.listening).toBe(true);
  fetchGuest.mockResolvedValue(response({ text: '把重复录入变成一次确认。' }));
  await act(async () => { await vi.advanceTimersByTimeAsync(20000); });
  expect(fetchGuest).toHaveBeenCalledTimes(2);
  const [url, request] = fetchGuest.mock.calls[1];
  expect(url).toBe('/api/live-preview/p1/dictation');
  expect(request).toMatchObject({
    method: 'POST', mode: 'same-origin', credentials: 'same-origin', redirect: 'error',
    headers: { 'X-Live-Intent': 'join', 'Content-Type': 'application/json' },
  });
  expect(request.headers.Authorization).toBeUndefined();
  const body = JSON.parse(request.body);
  expect(body.mode).toBe('map');
  expect(body.clientId).toBeTruthy();
  expect(body.clientId).toBe(request.headers['Idempotency-Key']);
  expect(atob(body.pcm)).toHaveLength(640000);
  expect(atob(body.pcm).slice(0, 2)).toBe('\x00\x40');
  expect(apiRequest).not.toHaveBeenCalled();
  expect(done).toHaveBeenCalledWith('把重复录入变成一次确认。', '');
  expect(stopTrack).toHaveBeenCalledOnce();
  expect(speech.transcribing || speech.listening).toBe(false);
});

it('只在本地服务明确启用时发送本地模式，不触发访客请求', async () => {
  apiRequest.mockResolvedValueOnce(ok({ available: true, mode: 'local' })).mockResolvedValueOnce(ok({ text: '听写结果' }));
  await mount(false);
  expect(speech.hint).toContain('本地听写');
  await act(async () => speech.start());
  await act(async () => speech.stop());
  expect(apiRequest.mock.calls[1][1].body).toMatchObject({ mode: 'local', roomId: 'p1' });
  expect(fetchGuest).not.toHaveBeenCalled();
  expect(done).toHaveBeenCalledWith('听写结果', '');
});

it('拒绝录音保留原始输入，提示键盘语音，不上传', async () => {
  record.mockRejectedValueOnce(new Error('NotAllowed'));
  await mount();
  await act(async () => speech.start());
  expect(warn).toHaveBeenCalledWith(expect.stringContaining('键盘上的语音输入'));
  expect(fetchGuest).toHaveBeenCalledOnce();
  expect(speech.listening || speech.transcribing).toBe(false);
  expect(done).not.toHaveBeenCalled();
});

it('长时间没有确认权限会解锁输入框，迟到的录音授权立即释放', async () => {
  let grant!: (streamData: typeof stream) => void;
  record.mockReturnValueOnce(new Promise(resolve => { grant = resolve; }));
  await mount();
  await act(async () => { void speech.start(); });
  expect(speech.requesting && speech.transcribing).toBe(true);
  await act(async () => { await vi.advanceTimersByTimeAsync(20000); });
  expect(speech.transcribing).toBe(false);
  await act(async () => grant(stream));
  expect(stopTrack).toHaveBeenCalledOnce();
  expect(fetchGuest).toHaveBeenCalledOnce();
  expect(speech.listening).toBe(false);
});

it('全员场集中听写时只上传一次，显示已等待时间并接收排队后的草稿', async () => {
  let resolve!: (reply: ReturnType<typeof response>) => void;
  await act(async () => root.render(<Input guest audience />));
  fetchGuest.mockReturnValueOnce(new Promise(r => { resolve = r; }));
  await act(async () => speech.start());
  await act(async () => speech.stop());
  await act(async () => { await vi.advanceTimersByTimeAsync(56000); });
  expect(speech.hint).toContain('已等 56 秒');
  expect(fetchGuest.mock.calls[1][1].signal.aborted).toBe(false);
  expect(fetchGuest).toHaveBeenCalledTimes(2);
  await act(async () => resolve(response({ text: '核对排班' })));
  expect(done).toHaveBeenCalledWith('核对排班', '');
  expect(speech.transcribing).toBe(false);
  expect(speech.hint).not.toContain('已等');
});

it('访客取消听写后忽略迟到的结果', async () => {
  let resolve!: (reply: ReturnType<typeof response>) => void;
  await mount();
  fetchGuest.mockReturnValueOnce(new Promise(r => { resolve = r; }));
  await act(async () => speech.start());
  await act(async () => speech.stop());
  expect(speech.transcribing).toBe(true);
  await act(async () => speech.cancel());
  expect(fetchGuest.mock.calls[1][1].signal.aborted).toBe(true);
  await act(async () => resolve(response({ text: '迟到的结果' })));
  expect(done).not.toHaveBeenCalled();
  expect(warn).not.toHaveBeenCalled();
});

it('不安全的页面无法录音，只保留键盘输入', async () => {
  vi.stubGlobal('isSecureContext', false);
  await mount();
  expect(speech.supported).toBe(false);
  expect(fetchGuest).not.toHaveBeenCalled();
});

it('网关不可用时不切换其他听写服务', async () => {
  fetchGuest.mockResolvedValueOnce(response({ available: false, mode: 'map' }));
  await mount();
  expect(speech.supported).toBe(false);
  expect(speech.hint).toContain('键盘');
  await act(async () => speech.start());
  expect(record).not.toHaveBeenCalled();
  expect(fetchGuest).toHaveBeenCalledOnce();
});
