import { api } from '@/services/api';
import { apiRequest } from './apiClient';

export type ReaderSource = { kind: 'web' | 'doc'; id: string };
export type ReaderDraft = { revisionId: string } | { version: string; offset: number; original: string; replacement: string };
export type ReaderQuestion = { id: string; question: string };
export type ReaderAnswer = { answer: string; quote: string; supported: boolean; model: string; version: string };

function path(source: ReaderSource) {
  return (source.kind === 'web' ? api.webPages : api.documentStore).readerChecks(source.id);
}

type List = { items: ReaderQuestion[] };
export const readerChecks = {
  list: (source: ReaderSource, signal: AbortSignal) => apiRequest<List>(path(source), { signal }),
  save: (source: ReaderSource, question: string) => apiRequest<List>(path(source), { method: 'PUT', body: { question } }),
  remove: (source: ReaderSource, id: string) => apiRequest<List>(path(source) + '/' + encodeURIComponent(id), { method: 'DELETE' }),
  run: (source: ReaderSource, questionId: string, signal: AbortSignal, version?: string, draft?: ReaderDraft) =>
    apiRequest<ReaderAnswer>(path(source) + '/run', {
      method: 'POST', signal, timeoutMs: 120000,
      body: { questionId, draft: !!draft, ...draft, version },
    }),
};
