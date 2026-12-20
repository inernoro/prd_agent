import { createContext } from 'react';
import type { Lesson } from '@/services/real/emergenceTeaching';

export type HandoffTarget = { nodeId: string; title: string; version: number };

// 工作区和方向架分别加载。上下文独立于两边的热更新边界，确保共用同一份交接状态。
export const TeachingContext = createContext<{
  lessons: Lesson[];
  open: (id: string, work?: string) => void;
  anchor?: HTMLElement;
  handoff: (target: HandoffTarget, anchor: HTMLElement) => void;
} | null>(null);
