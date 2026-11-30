import { apiMultipartRequest, apiRequest } from '@/services/real/apiClient';
import type { ApiResponse } from '@/types/api';
import type { OutlineLesson, TutorialDraft, TutorialFormats, TutorialListItem, TutorialSource, TutorialTemplate } from '@/pages/learning-course/types';

/* 教程智能体（作者侧）：模板、资料、拟大纲、生成、发布。拟大纲与生成在服务端 Run 执行，离开页面不取消。 */
const base = '/api/tutorial-agent';
const seg = encodeURIComponent;

export function listTemplates(): Promise<ApiResponse<{ items: TutorialTemplate[] }>> {
  return apiRequest(`${base}/templates`);
}

export function listTutorials(): Promise<ApiResponse<{ mine: TutorialListItem[]; learnable: TutorialListItem[] }>> {
  return apiRequest(`${base}/tutorials`);
}

/** 上传资料文件（Markdown / TXT / PDF / Word） */
export function uploadSource(file: File): Promise<ApiResponse<TutorialSource>> {
  return apiMultipartRequest(`${base}/sources/upload`, {
    createFormData: () => { const form = new FormData(); form.append('file', file); return form; },
  });
}

/** 粘贴的文字或知识库里选的文档 */
export function addSource(body: { kind: 'paste'; text: string } | { kind: 'knowledge' | 'sample'; entryId: string }): Promise<ApiResponse<TutorialSource>> {
  return apiRequest(`${base}/sources`, { method: 'POST', body });
}

/** 新建草稿并开始拟大纲 */
export function createDraft(body: { templateId: string; title: string; sourceIds: string[]; formats: TutorialFormats }): Promise<ApiResponse<TutorialDraft>> {
  return apiRequest(`${base}/drafts`, { method: 'POST', body });
}

export function getDraft(draftId: string): Promise<ApiResponse<TutorialDraft>> {
  return apiRequest(`${base}/drafts/${seg(draftId)}`);
}

export function saveOutline(draftId: string, outline: OutlineLesson[]): Promise<ApiResponse<TutorialDraft>> {
  return apiRequest(`${base}/drafts/${seg(draftId)}/outline`, { method: 'PUT', body: { outline } });
}

/** 按确认的大纲逐课生成 */
export function generateDraft(draftId: string): Promise<ApiResponse<TutorialDraft>> {
  return apiRequest(`${base}/drafts/${seg(draftId)}/generate`, { method: 'POST', body: {} });
}

/** 单课某部分失败后只重做那一部分 */
export function retryLessonPart(draftId: string, lessonId: string, part: string): Promise<ApiResponse<TutorialDraft>> {
  return apiRequest(`${base}/drafts/${seg(draftId)}/lessons/${seg(lessonId)}/retry`, { method: 'POST', body: { part } });
}

export function publishDraft(draftId: string): Promise<ApiResponse<TutorialDraft>> {
  return apiRequest(`${base}/drafts/${seg(draftId)}/publish`, { method: 'POST', body: {} });
}
