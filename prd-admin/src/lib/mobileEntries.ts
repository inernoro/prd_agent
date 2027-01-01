import {
  BookOpen, Bug, CalendarCheck, Clapperboard, Feather, FileText, FilePlus, Globe, Image, FolderOpen, Library, Megaphone, MessageSquare, Mic, Newspaper, Store,
  type LucideIcon,
} from 'lucide-react';
import { INK_HUES } from '@/lib/tileAccent';

/** 手机上的一个入口。hue 只给图形上色，底永远是同一块浅底。 */
export interface MobileEntry {
  key: string;
  title: string;
  route: string;
  Icon: LucideIcon;
  hue: number;
}

/** 首页两行八个：去看、去接着做。点一下就到。 */
export const MOBILE_APPS: MobileEntry[] = [
  { key: 'document-store', title: '知识库', route: '/document-store', Icon: BookOpen, hue: INK_HUES.olive },
  { key: 'report-agent', title: '周报', route: '/report-agent?tab=report', Icon: FileText, hue: INK_HUES.slate },
  { key: 'visual-agent', title: '生图', route: '/visual-agent', Icon: Image, hue: INK_HUES.clay },
  { key: 'defect-agent', title: '缺陷', route: '/defect-agent', Icon: Bug, hue: INK_HUES.caramel },
  { key: 'literary-agent', title: '文学创作', route: '/literary-agent', Icon: Feather, hue: INK_HUES.pine },
  { key: 'marketplace', title: '海鲜市场', route: '/marketplace', Icon: Store, hue: INK_HUES.amber },
  { key: 'daily-post', title: '米多早报', route: '/daily-post', Icon: Newspaper, hue: INK_HUES.steel },
  { key: 'bookshelf', title: '藏书阁', route: '/bookshelf', Icon: Library, hue: INK_HUES.celadon },
];

/**
 * 底部「+」：新建一样东西。点「+」、点一项，落地就能说话或打字，不许停在列表上让人再找一次新建。
 * 落地参数都是一次性的，目标页用掉就从地址里删。
 */
export const MOBILE_CREATE: MobileEntry[] = [
  { key: 'record', title: '录音', route: '/document-store?quickRecord=1', Icon: Mic, hue: INK_HUES.clay },
  { key: 'doc', title: '写文档', route: '/document-store?quickDoc=1', Icon: FilePlus, hue: INK_HUES.olive },
  { key: 'defect', title: '提缺陷', route: '/defect-agent?action=submit', Icon: Bug, hue: INK_HUES.caramel },
  { key: 'daily-log', title: '记日报', route: '/report-agent?tab=dailyLog', Icon: CalendarCheck, hue: INK_HUES.slate },
  { key: 'image', title: '生图', route: '/visual-agent', Icon: Image, hue: INK_HUES.clay },
  { key: 'article', title: '写文章', route: '/literary-agent?new=1', Icon: Feather, hue: INK_HUES.pine },
  { key: 'quick', title: '快速创作', route: '/quick-creation-agent', Icon: Clapperboard, hue: INK_HUES.steel },
  { key: 'web', title: '传网页', route: '/web-pages?new=1', Icon: Globe, hue: INK_HUES.celadon },
];

/** 编辑器、浏览和更多应用共用。录音直达与底栏共用一个深链。 */
export const HOME_APPS: MobileEntry[] = [
  ...MOBILE_APPS.slice(0, -1),
  { key: 'changelog', title: '更新中心', route: '/changelog', Icon: Megaphone, hue: INK_HUES.clay },
  MOBILE_APPS[MOBILE_APPS.length - 1],
  { ...MOBILE_CREATE.find((entry) => entry.key === 'record')!, title: '快速录音' },
  { key: 'web-pages', title: '网页托管', route: '/web-pages', Icon: Globe, hue: INK_HUES.steel },
  { key: 'my-assets', title: '我的资产', route: '/my-assets', Icon: FolderOpen, hue: INK_HUES.amber },
  { key: 'chat-agent', title: '通用对话', route: '/chat', Icon: MessageSquare, hue: INK_HUES.clay },
];

export const MAX_HOME_APPS = 8;

/** 存储中只信任已注册且当前可用的 key，不读出路由或标签。 */
export function resolveHomeApps(stored: unknown, available: MobileEntry[]) {
  const byKey = new Map(available.map((entry) => [entry.key, entry]));
  const ordered = Array.isArray(stored) ? [...new Set(stored)].flatMap((key) => byKey.get(key) ?? []) : [];
  if (ordered.length) return ordered.slice(0, MAX_HOME_APPS);
  return [...new Set([...MOBILE_APPS, ...available])].filter((entry) => byKey.has(entry.key)).slice(0, MAX_HOME_APPS);
}
