import type { SpeechProfile, SpeechRun } from '@/services/contracts/mcpSpeech';
import { getSpeechRun } from '@/services/real/mcpSpeech';

type VoicePlan = Pick<SpeechProfile, 'id' | 'revision' | 'maxTextChars' | 'dailyCharacterQuota'>;

// 标签页只记配置、请求序号和配音编号。刷新后完成状态仍须向服务端查证。
export function deliveryVoiceProgress(scope: string) {
  const memory = new Map<string, string>();
  const completed = new Set<string>();
  const field = (name: string) => `map-delivery-speech:${scope}:${name}`;
  function read(name: string) {
    if (memory.has(name)) return memory.get(name);
    try { return sessionStorage.getItem(field(name)); } catch { return null; }
  }
  function write(name: string, value: string) {
    memory.set(name, value);
    try { sessionStorage.setItem(field(name), value); } catch { /* 本页仍可续查。 */ }
  }
  function profile(): VoicePlan | undefined {
    const raw = read('profile');
    if (!raw) return;
    const item = JSON.parse(raw);
    if (!item?.id || !Number.isSafeInteger(item.revision) || !Number.isSafeInteger(item.maxTextChars)
      || !Number.isSafeInteger(item.dailyCharacterQuota)) throw new Error('无法核对之前使用的语音配置');
    return item;
  }
  return {
    read, write, completed, profile,
    pin({ id, revision, maxTextChars, dailyCharacterQuota }: VoicePlan) {
      write('profile', JSON.stringify({ id, revision, maxTextChars, dailyCharacterQuota }));
    },
  };
}

const retryDelays = [2500, 5000, 10000];
// 入口短时以 HTML 代替进度 JSON 时，只重查已受理的编号，不重发配音。
const transientReads = new Set(['SERVER_UNAVAILABLE', 'NETWORK_ERROR', 'DISCONNECTED', 'TIMEOUT', 'INVALID_FORMAT']);

function waitForPoll(ms: number, signal: AbortSignal) {
  return new Promise<void>(resolve => {
    const finish = () => {
      window.clearTimeout(timer);
      signal.removeEventListener('abort', finish);
      resolve();
    };
    const timer = window.setTimeout(finish, ms);
    signal.addEventListener('abort', finish, { once: true });
  });
}

// 只重查已经受理的编号。任何查询错误都不能在此创建新的计费请求。
export async function waitForDeliveryVoice(id: string, voice: SpeechRun | undefined, position: string,
  signal: AbortSignal, show: (text: string) => void) {
  let deadline = Date.now() + 180_000;
  let windowObserved = false;
  let failures = 0;
  while (!signal.aborted) {
    if (voice && ['completed', 'failed', 'unknown', 'cancelled'].includes(voice.status)) return voice;
    if (!windowObserved && voice && (voice.status === 'queued' || voice.status === 'generating')
      && (voice.stage === '正在等待下一分钟的配音额度' || voice.stage?.startsWith('配音排队中'))) {
      // 原有合成时间之外只多留一个分钟窗口及轮询余量，反复查询不能无限延长。
      deadline += 65_000;
      windowObserved = true;
    }
    const delay = failures ? retryDelays[failures - 1] : voice ? 2500 : 0;
    if (delay) await waitForPoll(Math.min(delay, Math.max(0, deadline - Date.now())), signal);
    if (signal.aborted) return;
    const remaining = deadline - Date.now();
    if (remaining <= 0) throw new Error(`${position} · 仍在等待配音结果，可以继续查询原任务`);
    const response = await getSpeechRun(id, { signal, timeoutMs: Math.min(remaining, 12_000) });
    if (signal.aborted) return;
    if (!response.success) {
      if (transientReads.has(response.error.code) && failures < retryDelays.length) {
        failures += 1;
        show(`${position} · 暂时无法读取配音进度，正在自动重试（${failures} / ${retryDelays.length}）`);
        continue;
      }
      throw new Error(`${position} · ${response.error.message || '无法读取配音进度'}`);
    }
    if (response.data?.id !== id) throw new Error(`${position} · 配音任务编号不一致，已暂停合成`);
    failures = 0;
    voice = response.data;
    show(`${(voice.status === 'queued' || voice.status === 'generating') && voice.stage ? voice.stage : '正在配音'} · ${position}`);
  }
}
