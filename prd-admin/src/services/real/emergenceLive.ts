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
export function readLiveRoom(id: string, stage: boolean, signal: AbortSignal) {
  return apiRequest<LiveRoom>(routes.room(id) + (stage ? '?stage=true' : ''), { signal, timeoutMs: 12000 });
}
export function sendLiveWrite(id: string, body: LiveWrite) {
  return apiRequest<LiveRoom>('ideaId' in body ? routes.react(id) : routes.ideas(id), {
    method: 'POST', body, timeoutMs: 20000,
  });
}
export function closeLiveRoom(id: string) {
  return apiRequest<LiveRoom>(routes.close(id), { method: 'POST', body: {}, timeoutMs: 20000 });
}
