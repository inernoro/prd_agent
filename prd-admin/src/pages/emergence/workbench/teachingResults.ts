import { BookOpenCheck, Clapperboard, Globe, Lightbulb, PanelsTopLeft, Share2, type LucideIcon } from 'lucide-react';
import type { Lesson, TeachingArtifact } from '@/services/real/emergenceTeaching';

export const teachingLabels = {
  source: '开发成品', plan: '教学方向', host: '练习网页', video: '教学短片', tutorial: '图文教程', share: '培训合集',
};
export type TeachingView = keyof typeof teachingLabels;
export type TeachingCard = {
  id: string; kind: TeachingView; label: string; icon: LucideIcon; title: string; caption: string; artifact?: TeachingArtifact;
};
export type TeachingTask = Exclude<TeachingView, 'source'>;
const icons = { source: PanelsTopLeft, plan: Lightbulb, host: Globe, video: Clapperboard, tutorial: BookOpenCheck, share: Share2 };

export function chosenPlan(lesson: Lesson) {
  return lesson.artifacts.length ? [...lesson.turns].reverse().find(t => t.step === 'host' && t.choice)?.choice : undefined;
}

/** 一条交接下，先后重做的作品使用各自站点编号。没有验到的产物不占位置。 */
export function teachingCards(lesson: Lesson) {
  const cards: TeachingCard[] = [];
  function append(kind: TeachingView, title: string, caption: string, artifact?: TeachingArtifact) {
    cards.push({ kind, id: artifact?.siteId ?? kind, title, label: teachingLabels[kind], icon: icons[kind], caption, artifact });
  }
  append('source', lesson.source.title, 'V' + lesson.source.version);
  if (lesson.directions.length) append('plan', chosenPlan(lesson) ?? '选择教学方向', lesson.directions.length + ' 个方向');
  for (const file of lesson.artifacts) append(file.kind, file.title, file.kind === 'host' ? '已托管' : 'V' + file.version, file);
  if (lesson.share?.active) append('share', '密码访问', lesson.share.views + ' 次访问');
  return cards;
}

export function nextTeachingTask(lesson: Lesson): TeachingTask | undefined {
  if (lesson.share?.active) return;
  if (!lesson.directions.length) return 'plan';
  const newest = lesson.artifacts.at(-1);
  if (!newest) return 'host';
  return ({ host: 'video', video: 'tutorial', tutorial: 'share' } as const)[newest.kind];
}

export function shareAddress(value: string | undefined) {
  if (!value?.startsWith('/s/')) return;
  try {
    const url = new URL(value, location.origin);
    if (url.origin === location.origin && url.pathname.startsWith('/s/')) return url.href;
  } catch { /* 仅显示由当前服务生成的相对分享路径 */ }
}
