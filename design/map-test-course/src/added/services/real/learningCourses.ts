import { apiRequest } from '@/services/real/apiClient';
import type { ApiResponse } from '@/types/api';
import type { Course, CourseSummary, LessonMediaKind, StepCheck } from '@/pages/learning-course/types';

/* 学员侧：课程、学习进度、跟着做。全部走 apiRequest：以 success 判断，错误取 error.message。 */
const base = '/api/learning';
const seg = encodeURIComponent;

export function listCourses(): Promise<ApiResponse<{ items: CourseSummary[] }>> {
  return apiRequest(`${base}/courses`);
}

export function getCourse(courseId: string): Promise<ApiResponse<Course>> {
  return apiRequest(`${base}/courses/${seg(courseId)}`);
}

/** 记录学习位置：视频秒数、PDF 页码或图文读完 */
export function saveLessonProgress(courseId: string, lessonId: string, body: { media: LessonMediaKind; positionSec?: number; page?: number; completed?: boolean }) {
  return apiRequest<{ status: 'done' | 'current' }>(`${base}/courses/${seg(courseId)}/lessons/${seg(lessonId)}/progress`, { method: 'PUT', body });
}

/** 勾选或撤销「我做完了」；全部步骤完成时服务端把本课记为学完 */
export function setStepDone(courseId: string, lessonId: string, stepId: string, done: boolean) {
  return apiRequest<{ stepsDone: string[]; lessonStatus: 'done' | 'current' }>(`${base}/courses/${seg(courseId)}/lessons/${seg(lessonId)}/steps/${seg(stepId)}`, { method: 'PUT', body: { done } });
}

/** 贴回结果，请智能体对照「做完应该看到」核对；服务端 Run 执行，前端按编号轮询 */
/** 学员在跟着做里填的内容（同一课里同一个键只填一次，后面的步骤自动带上） */
export function saveLessonFields(courseId: string, lessonId: string, fields: Record<string, string>) {
  return apiRequest<{ fields: Record<string, string> }>(`${base}/courses/${seg(courseId)}/lessons/${seg(lessonId)}/fields`, { method: 'PUT', body: { fields } });
}

export function checkStep(courseId: string, lessonId: string, stepId: string, result: string): Promise<ApiResponse<StepCheck>> {
  return apiRequest(`${base}/courses/${seg(courseId)}/lessons/${seg(lessonId)}/steps/${seg(stepId)}/checks`, { method: 'POST', body: { result } });
}

export function getStepCheck(checkId: string): Promise<ApiResponse<StepCheck>> {
  return apiRequest(`${base}/step-checks/${seg(checkId)}`);
}
