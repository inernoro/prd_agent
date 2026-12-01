import { inkOf, toneOf } from './registry';

/* 画面部件：让一份教程、一个模板、一组学习数据以「实物」出现，而不是一行字。
 * 颜色只取 tokens.css 变量；data-visual 供层次审计识别为画面。 */

/** 教程封面：平面卡片，右上角是这份教程自己的结构图形（每列一课，列里的块是步骤），左下是模板、课数与标题。
 * 步骤数取自真实大纲；没有时按标题稳定地生成，同一份教程每次都长一样。 */
export function Cover({ title, kicker, lessons, templateId, size = 'm', steps }: {
  title: string; kicker: string; lessons: number; templateId?: string; size?: 's' | 'm' | 'l'; steps?: number[];
}) {
  let h = 0; for (const ch of title) h = (h * 31 + ch.charCodeAt(0)) >>> 0;
  const cols = Math.max(3, Math.min(7, lessons + 1));
  const stepOf = (i: number) => steps?.[i] ?? 2 + ((h >> (i * 3)) % 4);
  return (
    <div className="lc-cover" data-size={size} data-visual style={{ ['--cv' as string]: toneOf(templateId), ['--ci' as string]: inkOf(templateId) }} aria-hidden>
      <div className="lc-cover-art">
        {Array.from({ length: cols }, (_, i) => (
          <div key={i} className="lc-cover-col" data-extra={i >= lessons}>
            <i className="lc-cover-head" />
            {Array.from({ length: stepOf(i) }, (_, j) => <i key={j} />)}
          </div>
        ))}
      </div>
      <div className="lc-cover-body">
        <span className="lc-cover-kicker lc-num">{kicker} · {lessons} 课</span>
        <strong className="lc-cover-title">{title}</strong>
      </div>
    </div>
  );
}

/** 模板结构示意：几课 × 每课几步，一眼看出这个模板生成的教程是什么形状 */
export function TemplateShape({ lessons, steps, templateId }: { lessons: number; steps: number; templateId: string }) {
  return (
    <div className="lc-shape" data-visual style={{ ['--cv' as string]: toneOf(templateId) }} aria-hidden>
      {Array.from({ length: lessons }, (_, i) => (
        <div key={i} className="lc-shape-lesson">
          <i className="lc-shape-head" />
          <div className="lc-shape-steps">{Array.from({ length: steps }, (_, j) => <i key={j} />)}</div>
        </div>
      ))}
    </div>
  );
}

/** 每课学完人数：柱子越矮学完的人越少；掉得最多的那一课标出来 */
export function FinishBars({ counts, learners, titles }: { counts: number[]; learners: number; titles: string[] }) {
  const drops = counts.map((c, i) => (i === 0 ? learners - c : counts[i - 1] - c));
  const worst = learners > 0 ? drops.indexOf(Math.max(...drops)) : -1;
  return (
    <div className="lc-bars" data-visual role="img" aria-label={`每课学完人数：${counts.map((c, i) => `第 ${i + 1} 课 ${c} 人`).join('，')}`}>
      {counts.map((c, i) => (
        <div key={i} className="lc-bar" data-worst={i === worst && drops[i] > 0} title={titles[i]}>
          <span className="lc-bar-n lc-num">{c}</span>
          <span className="lc-bar-col"><i style={{ height: `${learners ? Math.max(4, (c / learners) * 100) : 4}%` }} /></span>
          <span className="lc-bar-x lc-num">第 {i + 1} 课</span>
        </div>
      ))}
    </div>
  );
}
