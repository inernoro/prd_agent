import { BookOpenText, FileText, PlayCircle, type LucideIcon } from 'lucide-react';
import type { LessonMediaKind } from './types';

/* 课程页与教程智能体的类型映射统一放在这里（注册表模式），组件里不写 switch。 */

export const MEDIA_REGISTRY: Record<LessonMediaKind, { label: string; icon: LucideIcon; unit: (n: number) => string }> = {
  video: { label: '视频', icon: PlayCircle, unit: n => formatClock(n) },
  pdf: { label: 'PDF 教材', icon: FileText, unit: n => `${n} 页` },
  article: { label: '图文', icon: BookOpenText, unit: n => `${n} 分钟` },
};

export const MEDIA_ORDER: LessonMediaKind[] = ['video', 'pdf', 'article'];

export const PART_REGISTRY: Record<string, { label: string }> = {
  article: { label: '图文' },
  steps: { label: '跟着做步骤' },
  pdf: { label: 'PDF 教材' },
  video: { label: '视频' },
};

export const DRAFT_STATUS_REGISTRY: Record<string, { label: string; tone: 'hi' | 'pass' | 'mute' }> = {
  outlining: { label: '正在拟大纲', tone: 'hi' },
  outline: { label: '大纲待确认', tone: 'hi' },
  generating: { label: '生成中', tone: 'hi' },
  ready: { label: '待发布', tone: 'hi' },
  published: { label: '已发布', tone: 'pass' },
};

export const AUTHOR_STEPS = [
  { key: 'outline', label: '拟大纲' },
  { key: 'generate', label: '生成教材' },
  { key: 'publish', label: '发布' },
] as const;

export function formatClock(sec: number): string {
  const s = Math.max(0, Math.round(sec));
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`;
}

export function formatDuration(sec: number): string {
  if (sec < 60) return `${Math.max(1, Math.round(sec))} 秒`;
  const m = Math.round(sec / 60);
  return m < 60 ? `${m} 分钟` : `${Math.floor(m / 60)} 小时 ${m % 60} 分钟`;
}
