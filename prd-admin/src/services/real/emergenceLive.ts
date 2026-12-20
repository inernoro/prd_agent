import { api } from '@/services/api';
import { apiRequest } from './apiClient';

export type LiveSummary = { id: string; treeId: string; nodeId: string; closed: boolean; count: number };
export type LiveDirection = { title: string; detail: string };
export type LiveTake = {
  mine: boolean;
  state: 'queued' | 'running' | 'done' | 'failed';
  phase: string;
  treeId?: string | null;
  directions: LiveDirection[];
};
export type LiveRole = 'build' | 'teach';
export type LiveIdea = {
  id: string;
  number?: number | null;
  text: string;
  role: LiveRole;
  mine: boolean;
  isPublic: boolean;
  echoes: number;
  echoed: boolean;
  notes: string[];
  takes: LiveTake[];
};
export type LiveGroup = { title: string; ideaIds: string[] };
export type LiveRoom = {
  id: string;
  owner: boolean;
  treeId?: string | null;
  closed: boolean;
  seed: string;
  sourceTitle: string;
  hasTeaching: boolean;
  people: number;
  groups: LiveGroup[];
  ideas: LiveIdea[];
  phase: string;
  error?: string | null;
  revision: number;
  preview?: boolean;
  audience?: boolean;
  arrivals?: number;
  publicCount?: number;
  classifiedCount?: number;
  completedTakes?: number;
  pageNumbers?: number[];
  flightAt?: number;
  serverTime?: number;
  expiresAt?: string;
};
export type LiveSubmission = { clientId: string; text: string; role: LiveRole; isPublic: boolean };
export type LiveReaction = { clientId: string; ideaId: string; action: 'echo' | 'note' | 'take'; text?: string };
export type LiveWrite = LiveSubmission | LiveReaction;

const routes = api.emergence.live;

export function readLiveList(treeId: string, signal: AbortSignal) {
  return apiRequest<{ items: LiveSummary[] }>(routes.mine() + '?' + new URLSearchParams({ treeId }), { signal, timeoutMs: 15000 });
}
export function startLiveRoom(treeId: string, nodeId: string) {
  return apiRequest<LiveRoom>(routes.rooms(), { method: 'POST', body: { treeId, nodeId }, timeoutMs: 20000 });
}
const intent = { 'X-Live-Intent': 'join' };
export const isPreviewRoom = (id: string) => /^p[0-9a-f]{32}$/.test(id);
export type LiveQuery = { topic?: string; page?: number; number?: number; ideaId?: string };
type Unchanged = { unchanged: true; serverTime: number; flightAt: number };

export function readLiveRoom(id: string, stage: boolean, signal: AbortSignal, guest = false, query: LiveQuery = {}, since?: number) {
  if (isPreviewRoom(id)) {
    const params = new URLSearchParams();
    if (stage) params.set('stage', 'true');
    if (since != null) params.set('since', String(since));
    for (const [key, value] of Object.entries(query)) {
      if (value != null) params.set(key, String(value));
    }
    const search = params.toString();
    const url = (guest ? routes.preview(id) : routes.resume(id)) + (search ? '?' + search : '');
    return apiRequest<LiveRoom | Unchanged>(url, { auth: !guest, headers: intent, signal, timeoutMs: 12000 });
  }
  return apiRequest<LiveRoom>(routes.room(id) + (stage ? '?stage=true' : ''), { signal, timeoutMs: 12000 });
}
export function arriveInRoom(id: string, signal: AbortSignal) {
  const preview = isPreviewRoom(id);
  return apiRequest<LiveRoom>((preview ? routes.preview(id) : routes.room(id)) + '/arrive', {
    auth: !preview, method: 'POST', body: {}, signal, headers: intent, timeoutMs: 6500,
  });
}
export function sendLiveWrite(id: string, body: LiveWrite) {
  if (isPreviewRoom(id)) {
    const take = 'ideaId' in body && body.action === 'take';
    return apiRequest<LiveRoom>(take ? routes.resume(id) + '/take' : routes.preview(id) + ('ideaId' in body ? '/react' : '/ideas'),
      { auth: take, headers: { ...intent, 'Idempotency-Key': body.clientId }, method: 'POST', body, timeoutMs: 20000 });
  }
  return apiRequest<LiveRoom>('ideaId' in body ? routes.react(id) : routes.ideas(id), {
    method: 'POST', body, timeoutMs: 20000,
  });
}
export function closeLiveRoom(id: string) {
  return apiRequest<LiveRoom>(routes.close(id), { method: 'POST', body: {}, timeoutMs: 20000 });
}
