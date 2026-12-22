import type { QcNarrationChoice, QcNarrationOptions } from './types';

export type NarrationCommand =
  | { kind: 'apply'; choice: QcNarrationChoice }
  | { kind: 'choose' }
  | { kind: 'message'; text: string };

// Only act on a clear request for the whole narration. Scene edits stay in the existing revision flow.
const voiceCommand = /^(?:请|麻烦)?(?:帮我|给我)?(?:把)?(?:(?:整片|全片|原片)的?)?(?:(?:配音|音色|旁白|声音)\s*)?(?:换成|改成|换用|改用|切换到|更换为|替换成|使用|用|换)\s*(.+)$/u;
const chooseVoice = /^(?:请|麻烦)?(?:帮我)?(?:(?:换|改|更换|调整)(?:一个|个)?(?:配音|音色|声音|男声|女声)|(?:换成|改成|用)(?:男声|女声))$/u;
const speedCommand = /^(?:把)?(?:配音)?语速\s*(?:调整为|调到|调成|改成|设为|设成)?\s*(\d+(?:\.\d+)?)\s*倍?$/u;
const keepPicture = /^(?:原)?画面(?:保持不变|不变|别动|别改|不要改|保持原样)$|^(?:保留|别改|不要改)(?:原)?画面$/u;
const isVoiceName = (expected: string, name: string) => name.normalize('NFKC').toLowerCase()
  .split('/').some(alias => alias.trim() === expected ||
    (/\d+\.\d+$/u.test(expected) && alias.replace(/\s/g, '') === expected.replace(/\s/g, '')));

export function readNarrationCommand(text: string, options: QcNarrationOptions | null | undefined, current?: QcNarrationChoice | null): NarrationCommand | undefined {
  const clauses = text.normalize('NFKC').split(/[,，。；;！!\n]/u).map(part => part.trim()).filter(Boolean);
  const profiles = options?.profiles ?? (options ? [options] : []);
  const voices = profiles.flatMap(profile => profile.voices.map(voice => ({ profile, voice })));
  const requested = clauses.map(part => {
    const target = part.match(voiceCommand)?.[1].trim().replace(/^[「“"']|[」”"']$/gu, '').toLowerCase();
    const matches = target ? voices.filter(({ voice }) => isVoiceName(target, voice.name) || target === voice.id.toLowerCase()) : [];
    return { matches, wantsVoice: matches.length > 0 || chooseVoice.test(part) || Boolean(target && /配音|音色|旁白|声音/u.test(part)), speed: part.match(speedCommand)?.[1] };
  });
  if (/[?？]/u.test(text) || !requested.some(part => part.wantsVoice || part.speed)) return undefined;
  if (clauses.some((part, index) => !requested[index].wantsVoice && !requested[index].speed && !keepPicture.test(part))) {
    return { kind: 'message', text: '这条要求还包含其他修改。请单独发一条换配音的要求。' };
  }
  if (!options || !voices.length) {
    return { kind: 'message', text: options === undefined ? '正在读取配音选项，请稍后再发送。' : '当前环境暂时没有可用配音，原影片仍可播放。' };
  }
  const voiceRequests = requested.filter(part => part.wantsVoice);
  const speeds = requested.flatMap(part => part.speed ? [Number(part.speed)] : []);
  if (speeds.length > 1 || voiceRequests.length > 1) {
    return { kind: 'message', text: '请只指定一个音色和一个语速。' };
  }
  const match = voiceRequests.length === 1
    ? voiceRequests[0].matches.length === 1 ? voiceRequests[0].matches[0] : undefined
    : voices.find(({ profile, voice }) => profile.profileId === current?.profileId && voice.id === current?.voiceId);
  if (!match) return { kind: 'choose' };
  const { profile, voice } = match;
  const speed = speeds[0] ?? Math.min(profile.maxSpeed, Math.max(profile.minSpeed, current?.speed ?? 1));
  if (speed < profile.minSpeed || speed > profile.maxSpeed) {
    return { kind: 'message', text: `「${voice.name}」支持 ${profile.minSpeed}–${profile.maxSpeed} 倍语速，请换个语速重试。` };
  }
  const sameVoice = current?.profileId === profile.profileId && current.voiceId === voice.id;
  const styleId = sameVoice ? current.styleId : undefined;
  if (styleId && !voice.styles?.some(style => style.id === styleId)) return { kind: 'choose' };
  return { kind: 'apply', choice: { profileId: profile.profileId, profileRevision: profile.profileRevision,
    voiceId: voice.id, speed, ...(styleId ? { styleId } : {}) } };
}
