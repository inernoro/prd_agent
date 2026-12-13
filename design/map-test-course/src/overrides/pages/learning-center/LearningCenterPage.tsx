import { useEffect, useMemo } from 'react';
import { useNavigate } from 'react-router-dom';
import { ArrowRight, RotateCcw } from 'lucide-react';
import { useDailyTipsStore } from '@/stores/dailyTipsStore';
import { writeSpotlightPayload } from '@/components/daily-tips/TipsRotator';
import type { DailyTip, TutorialProgressItem, TutorialCategory } from '@/services/real/dailyTips';
import { trackTip } from '@/services/real/dailyTips';
import { isEditorPageGuide } from '@/components/daily-tips/pageGuideMatch';
import { difficultyMeta } from '@/components/daily-tips/difficultyMeta';
import { CourseShelf } from '@/pages/learning-course/CourseShelf';
import { Act } from '@/pages/learning-course/primitives';
import '@/pages/learning-course/learningCourse.css';

/**
 * 学习中心(诉求 11):一处看课程、全部官方教程与自己的掌握进度,随时点「跟我做 / 重看」开讲。
 * 2026-11-30 起与课程页同一套版式(视觉锚点 Next.js Learn):单栏、细线分节、编号列表、单行按钮。
 * 数据源 = GET /api/daily-tips/progress(BuildDefaultTips 的教程目录 SSOT)与课程列表;行为不变。
 * 「跟我做」复用 writeSpotlightPayload + 导航到教程所属页,根挂载的 SpotlightOverlay 接力高亮。
 */

const CATEGORY_META: Record<TutorialCategory, { label: string; hint: string }> = {
  onboarding: { label: '本页教程', hint: '走一遍就上手，计入掌握度' },
  task: { label: '快捷任务', hint: '常用操作的分步演示' },
  update: { label: '本周更新', hint: '新功能提醒' },
};
const CATEGORY_ORDER: TutorialCategory[] = ['onboarding', 'task', 'update'];
const estMinutes = (steps: number) => (steps > 0 ? Math.max(1, Math.round(steps * 0.5)) : 0);

export default function LearningCenterPage() {
  const navigate = useNavigate();
  const progress = useDailyTipsStore(s => s.progress);
  const loadProgress = useDailyTipsStore(s => s.loadProgress);
  useEffect(() => { void loadProgress({ force: true }); }, [loadProgress]);

  const grouped = useMemo(() => {
    const out: Record<TutorialCategory, TutorialProgressItem[]> = { onboarding: [], task: [], update: [] };
    (progress?.items ?? []).forEach(it => { (out[it.category] ?? out.task).push(it); });
    return out;
  }, [progress]);

  const total = progress?.total ?? 0;
  const learned = progress?.learned ?? 0;
  const xp = progress?.xp ?? 0;
  const xpToNext = progress?.xpToNext ?? 0;
  const maxed = xpToNext <= 0 || (progress?.nextLevelXp ?? 0) <= (progress?.levelFloorXp ?? 0);

  function start(item: TutorialProgressItem) {
    if (isEditorPageGuide(item.sourceId)) {
      navigate(item.actionUrl);
      return;
    }
    void trackTip(item.tipId, 'clicked');
    const tipLike: DailyTip = {
      id: item.tipId, kind: 'card', title: item.title, body: item.body ?? null, actionUrl: item.actionUrl, ctaText: item.ctaText ?? null,
      targetSelector: item.targetSelector ?? null, autoAction: item.autoAction ?? null, sourceId: item.sourceId, version: item.version,
    };
    writeSpotlightPayload(tipLike);
    // 从学习中心主动开讲时，直接进入资产库，避免最近交付或自动教程抢占当前引导。
    const url = item.autoAction?.steps?.[0]?.navigateTo ?? item.actionUrl;
    navigate(url, item.actionUrl === '/web-pages' ? { state: { webPagesEntry: 'tutorial' } } : undefined);
  }

  return (
    <div className="lc-root lc-scroll h-full" style={{ ['--col' as string]: '1120px' }} data-lc-ready="center-page">
      <div className="lc-col pb-16">
        <header className="pt-8">
          <h1 className="t-xl">学习中心</h1>
          <p className="t-mute mt-2">课程、官方教程与你的掌握进度</p>
        </header>

        <dl className="grid mt-8 lc-paper" style={{ gridTemplateColumns: 'repeat(auto-fit, minmax(200px, 1fr))', padding: '0 24px' }} aria-label="掌握进度">
          {[
            ['本页教程', progress ? `${learned} / ${total} 套` : '—'],
            ['等级', progress ? `Lv.${progress.level ?? 1} ${progress.levelName ?? '新手'}` : '—'],
            ['经验', progress ? `${xp}` : '—'],
            ['下一级', progress ? (maxed ? '已达最高' : `还差 ${xpToNext} 经验`) : '—'],
          ].map(([k, v], i) => (
            <div key={k} className="py-5" style={{ paddingLeft: i ? 24 : 0, borderLeft: i ? '1px solid var(--line)' : undefined }}>
              <dt className="t-s t-mute">{k}</dt>
              <dd className="t-l lc-num mt-1">{v}</dd>
            </div>
          ))}
        </dl>

        <section className="mt-12" aria-label="课程">
          <div className="flex items-baseline gap-3 mb-6"><h2 className="t-l">课程</h2><span className="t-s t-mute">成体系地学一项技能，视频、PDF 教材、图文任选，每课跟着做</span></div>
          <CourseShelf />
        </section>

        {!progress ? (
          <div className="lc-sec flex flex-col gap-3" aria-busy="true">{[0, 1, 2].map(i => <div key={i} className="lc-skel" style={{ height: 48 }} />)}</div>
        ) : CATEGORY_ORDER.map(cat => {
          const list = grouped[cat];
          if (!list?.length) return null;
          const meta = CATEGORY_META[cat];
          return (
            <section key={cat} className="lc-sec" aria-label={meta.label}>
              <div className="flex items-baseline gap-3"><h2 className="t-l">{meta.label}</h2><span className="t-s t-mute">{meta.hint} · {list.length} 套</span></div>
              <ul className="lc-outline mt-6">
                {list.map((it, i) => (
                  <li key={it.sourceId}>
                    <div className="lc-outline-row lc-tut-row" data-status={it.learned ? 'done' : undefined}>
                      <span className="lc-outline-dot" />
                      <span className="lc-outline-no">{String(i + 1).padStart(2, '0')}</span>
                      <span className="min-w-0">
                        <span className="block truncate">{it.title}</span>
                        <span className="block t-s t-mute truncate">{isEditorPageGuide(it.sourceId) ? '打开一个作品，在编辑器里点「本页教程」。' : it.body}</span>
                      </span>
                      <span className="t-s t-mute lc-num whitespace-nowrap">{difficultyMeta(it.difficulty).label} · {it.steps} 步 · 约 {estMinutes(it.steps)} 分钟 · {it.learned ? '已学会' : `+${it.xpReward} 经验`}</span>
                      <Act tone={it.learned ? 'ghost' : 'secondary'} onClick={() => start(it)}>{isEditorPageGuide(it.sourceId) ? <>去作品列表<ArrowRight size={16} /></> : it.learned ? <><RotateCcw size={16} />重看</> : <>跟我做<ArrowRight size={16} /></>}</Act>
                    </div>
                  </li>
                ))}
              </ul>
            </section>
          );
        })}

        {progress && (progress.items?.length ?? 0) === 0 && <p className="lc-sec t-mute">还没有官方教程。新功能上线时，教程会出现在这里。</p>}
      </div>
    </div>
  );
}
