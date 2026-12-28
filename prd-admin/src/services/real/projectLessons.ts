import { api } from '@/services/api';
import { apiRequest } from './apiClient';

export interface ProjectLesson {
  id: string;
  title: string;
  entryUrl: string;
  version: string;
}

export type LessonAction = 0 | 1 | 2 | 'next' | 'retry';
export type LessonEdit = { revision: string } & (
  | { op: 'step'; action: LessonAction }
  | { op: 'reset' }
  | { op: 'import'; history: LessonAction[] }
);
export type LessonProgress = {
  revision: string;
  history: LessonAction[];
  allowImport: boolean;
  updatedAt?: string | null;
};

export function getProjectLessons(signal: AbortSignal) {
  return apiRequest<{ items: ProjectLesson[] }>(api.projectLessons.list(), { signal, timeoutMs: 8000 });
}

export function readProgress(lesson: ProjectLesson, signal: AbortSignal) {
  return apiRequest<LessonProgress>(api.projectLessons.progress(lesson.id) + '?version=' + encodeURIComponent(lesson.version),
    { signal, timeoutMs: 7000 });
}

export function saveProgress(lesson: ProjectLesson, edit: LessonEdit, signal: AbortSignal) {
  return apiRequest<LessonProgress>(api.projectLessons.progress(lesson.id),
    { method: 'PUT', body: { ...edit, version: lesson.version }, signal, timeoutMs: 7000 });
}
