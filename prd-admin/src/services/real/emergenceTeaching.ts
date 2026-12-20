import { api } from '@/services/api';
import { apiRequest } from './apiClient';

const routes = api.emergence.teaching;

export type TeachingArtifact = {
  kind: 'host' | 'video' | 'tutorial';
  title: string;
  siteId: string;
  url: string;
  version: number;
  html?: string;
};
export type TeachingStep = 'plan' | TeachingArtifact['kind'] | 'share' | 'unshare' | 'revoke' | 'cancel';
export type TeachingAction = {
  step: TeachingStep;
  words: string;
  choice?: string;
  password?: string;
  previousId?: string;
};
export type Lesson = {
  id: string;
  treeId: string;
  nodeId: string;
  nodeTitle: string;
  ownerName: string;
  teacherName: string;
  role: 'owner' | 'teacher' | 'self';
  note: string;
  state: 'idle' | 'queued' | 'running' | 'failed' | 'revoked';
  phase: string;
  failure: string;
  source: { title: string; designId: string; version: number; hash: string; html?: string; checks: string[] };
  turns: { step: TeachingStep; words: string; reply: string; choice?: string; requestId: string }[];
  directions: { title: string; detail: string }[];
  artifacts: TeachingArtifact[];
  share?: { url: string; active: boolean; views: number } | null;
  updatedAt: string;
};
export type Handoff = { treeId: string; nodeId: string; version: number; note: string } &
  ({ self: true; teacherId?: never } | { teacherId: string; self?: never });

export function readTeachingList(treeId: string, signal: AbortSignal) {
  const query = treeId ? '?' + new URLSearchParams({ treeId }) : '';
  return apiRequest<{ items: Lesson[]; online: boolean }>(routes.mine() + query, { signal, timeoutMs: 15000 });
}
export function readLesson(id: string, signal: AbortSignal) {
  return apiRequest<Lesson>(routes.lesson(id), { signal, timeoutMs: 30000 });
}
export function handoffToTeacher(body: Handoff) {
  return apiRequest<Lesson>(routes.handoff(), { method: 'POST', body, timeoutMs: 30000 });
}
export function sendTeachingAction(id: string, input: TeachingAction) {
  return apiRequest<Lesson>(input.step === 'video' ? routes.video(id) : routes.act(id), {
    method: 'POST', body: { ...input, requestId: crypto.randomUUID() }, timeoutMs: 60000,
  });
}
