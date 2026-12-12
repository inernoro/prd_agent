import { BookOpenText, ClipboardCheck, Clapperboard, FlaskConical, Globe2, Image, Presentation, type LucideIcon } from 'lucide-react';
import type { EmergenceWork, EmergenceWorkKind } from '@/services/contracts/emergence';

/**
 * 一条方向能做成的东西。接一种新作品在这里加一行：叫什么、谁来做、在哪打开。
 * 涌现页和各个接手页都从这里取，不各写一份。
 */
export const WORK_REGISTRY: Record<EmergenceWorkKind, { icon: LucideIcon; label: string; action: string; /** 试一次就在画布上写，没有自己的页面 */ path?: (work: EmergenceWork) => string }> = {
  web: { icon: Globe2, label: '网页', action: '做成网页，发个链接就能看', path: (w) => `/web-pages?emergenceWork=${w.id}` },
  video: { icon: Clapperboard, label: '短片', action: '做成一分钟短片', path: (w) => `/quick-creation-agent?emergenceWork=${w.id}` },
  /* 做演示的页面已经下线，不在 OUTLETS 里，也就不能新做。以前做好的是一张托管网页，直接打开它 */
  deck: { icon: Presentation, label: '演示', action: '', path: (w) => `/web-pages?openSite=${w.siteId ?? ''}` },
  poster: { icon: Image, label: '海报', action: '做成一张海报', path: (w) => `/visual-agent/${w.workspaceId}?emergenceWork=${w.id}` },
  plan: { icon: ClipboardCheck, label: '方案', action: '写成方案，送去评审', path: (w) => w.submissionId ? `/review-agent/submissions/${w.submissionId}` : `/review-agent/submit?emergenceWork=${w.id}` },
  trial: { icon: FlaskConical, label: '找人试', action: '找人试一次，把结果写回来' },
  knowledge: { icon: BookOpenText, label: '知识库条目', action: '存进知识库', path: (w) => `/document-store?store=${w.storeId ?? ''}&entry=${w.entryId ?? ''}&emergenceWork=${w.id}` },
};

/** 三种去处：讲给别人、往前推、留下来 */
export const OUTLETS: { name: string; kinds: Exclude<EmergenceWorkKind, 'deck'>[] }[] = [
  { name: '讲给别人', kinds: ['web', 'video', 'poster'] }, { name: '往前推', kinds: ['plan', 'trial'] }, { name: '留下来', kinds: ['knowledge'] },
];

/** 某一版是什么时候的，说给人听 */
export const versionLabel = (at?: string | null) => at ? `${new Date(at).toLocaleString('zh-CN', { month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit', hour12: false })} 的那一版` : '';
