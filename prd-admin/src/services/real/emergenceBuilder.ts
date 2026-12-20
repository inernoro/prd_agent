import { api } from '@/services/api';
import { apiRequest } from './apiClient';

type Step = 'board' | 'redraw' | 'design' | 'revise' | 'confirm' | 'build';
export type BuilderTask = {
  treeId: string; nodeId: string; requestId: string; previousId: string; projectId: string;
  step: Step; words: string; brief: string; frameId: string; boardId: string; revision: number;
  designId: string; version: number; shareConsent: boolean; confirmed: boolean;
};
export type BuilderJob = {
  id: string; treeId: string; nodeId: string; requestId: string;
  state: 'idle' | 'queued' | 'running' | 'interrupted' | 'failed'; phase: string;
  delivery: {
    boardId: string; revision: number; frames: { id: string; title: string; html: string }[];
    frameId: string; designId: string; version: number; prototype: string; frozen: number;
    checks: { rule: string; status: 'passed' | 'pending' | 'failed' }[];
    previewUrl: string; previewHtml: string;
  };
  turns?: { id: string; step: Step; words: string; reply: string; failure: string; startedAt: string;
    result: '' | 'board' | 'design' | 'preview' }[] | null;
};
export type BuilderTree = { configured: false } | {
  configured: true; online: boolean; projectId: string; projectName: string; cdsUrl: string; items: BuilderJob[];
};
export function readBuilderTree(treeId: string, nodeId: string | undefined, signal: AbortSignal) {
  const path = api.emergence.builder.tree(encodeURIComponent(treeId));
  return apiRequest<BuilderTree>(nodeId ? path + '?' + new URLSearchParams({ nodeId }) : path, { signal, timeoutMs: 20000 });
}
export function sendBuilderTask(body: BuilderTask) {
  return apiRequest<{ id: string }>(api.emergence.builder.tasks(), { method: 'POST', body, timeoutMs: 25000 });
}
