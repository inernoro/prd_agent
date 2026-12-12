import { canAccessPage } from '@/lib/access';
import type { TenantSession } from '@/lib/types';
import type { EntryAudio } from './entryAudio';

/** How long a login still counts as arriving, and how long its cue may wait for the sound device. */
const ARRIVAL_WINDOW_MS = 10000;
/** `ended` precedes the speaker by the output latency, so the device stays open for the tail. */
const SOUND_TAIL_MS = 400;

let arrivalUntil = 0;
let arrivalAudio: EntryAudio | null = null;
let arrivalPlayback: Promise<boolean> | null = null;
let soundDeadline: ReturnType<typeof setTimeout> | undefined;

export function gatewayLoginDestination(candidate?: string | null, tenant?: TenantSession | null) {
  if (!candidate || candidate === '/' || !candidate.startsWith('/') || candidate.startsWith('//') || candidate.startsWith('/login') || /[\u0000-\u001f\u007f]/.test(candidate)) return canAccessPage(tenant, 'quickstart') ? '/quickstart' : '/';
  return candidate;
}
export const hasQuickstartArrivalAudio = () => arrivalAudio !== null;
export const waitForQuickstartArrivalSound = () => arrivalPlayback ?? Promise.resolve(false);
export function stopQuickstartArrivalSound() {
  clearTimeout(soundDeadline); soundDeadline = undefined;
  arrivalAudio?.dispose(); arrivalAudio = null;
  arrivalPlayback = null;
}
/** A one-time backdrop reveal and audio cue. Workspace controls render immediately. */
export function markQuickstartArrival(audio?: EntryAudio | null) {
  stopQuickstartArrivalSound();
  if (window.matchMedia('(prefers-reduced-motion: reduce)').matches) { arrivalUntil = 0; return false; }
  arrivalUntil = Date.now() + ARRIVAL_WINDOW_MS;
  if (audio) {
    arrivalAudio = audio;
    // Device startup takes over a second in some browsers. The deadline only bounds that wait:
    // once the cue is audible, its own end releases the device, never a clock started at login.
    soundDeadline = setTimeout(stopQuickstartArrivalSound, ARRIVAL_WINDOW_MS);
    arrivalPlayback = audio.play('reveal', () => {
      if (arrivalAudio === audio) soundDeadline = setTimeout(stopQuickstartArrivalSound, SOUND_TAIL_MS);
    }).then(started => {
      const audible = started && arrivalAudio === audio && audio.running;
      if (audible) clearTimeout(soundDeadline);
      return audible;
    });
  }
  return audio !== null;
}
export const hasQuickstartArrival = () => Date.now() < arrivalUntil;
export function consumeQuickstartArrival() { arrivalUntil = 0; }
