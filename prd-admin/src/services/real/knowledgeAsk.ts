import { apiRequest } from './apiClient';

export type AskScope = 'document' | 'store' | 'all';
export type KnowledgeSource = { entryId: string; title: string; storeId: string; storeName: string };
export type KnowledgeHit = KnowledgeSource & { excerpt: string };
export type KnowledgeResults = { items: KnowledgeHit[]; hasMore: boolean; total: number; storeCount: number };
export type AskMemory = {
  enabled: boolean;
  revision: number;
  items: { id: string; text: string; kind: string }[];
};
export type QuestionFocus = 'time' | 'cost' | 'division' | 'priority' | 'eligibility';
export type MemoryAction =
  | { action: 'enable'; enabled: boolean }
  | { action: 'remove'; id: string }
  | { action: 'clear' }
  | { action: 'learn'; question?: string; focus?: QuestionFocus };

export function searchKnowledge(body: {
  scope: 'store' | 'all'; query: string; storeId?: string; page?: number;
  forAnswer?: boolean; previousEntryIds?: string[];
}, signal: AbortSignal) {
  return apiRequest<KnowledgeResults>('/api/document-store/entries/search', {
    method: 'POST', body, signal, timeoutMs: 30000,
  });
}

const memoryUrl = '/api/document-store/entries/ask-memory';
export function readAskMemory(signal?: AbortSignal) {
  return apiRequest<AskMemory>(memoryUrl, { signal });
}
export function changeAskMemory(revision: number, action: MemoryAction) {
  return apiRequest<AskMemory>(memoryUrl, { method: 'POST', body: { revision, ...action } });
}
