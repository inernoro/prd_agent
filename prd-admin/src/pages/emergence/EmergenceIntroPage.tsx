import { Plus } from 'lucide-react';
import { Button } from '@/components/design/Button';

const STEPS = [
  { title: '放进一段内容', desc: '上传文档、粘贴想法，或者选一个现成的题目。' },
  { title: '让它往下长', desc: '点一下「探索」，AI 会顺着它想出几个能落地的方向。' },
  { title: '把想法组合起来', desc: '有三个以上想法后，AI 会交叉组合，找出你没想到的。' },
];

const BRANCHES = [
  'M170 330V242', 'M170 242C170 206 110 202 96 166', 'M170 242C170 206 230 202 244 166',
  'M96 166C86 140 64 132 56 104', 'M96 166C106 140 128 132 134 104', 'M244 166C234 140 212 132 206 104', 'M244 166C254 140 276 132 284 104',
];
const IDEAS = [[56, 96], [134, 96], [206, 96], [284, 96], [96, 166], [244, 166], [170, 242]];

/** 还没有涌现树，或者点了「怎么用」时看到的说明。 */
export function EmergenceIntroPage({ onCreate }: { onCreate: () => void }) {
  return (
    <div className="m-auto grid w-full max-w-[920px] items-center gap-12 py-8 lg:grid-cols-[1fr_320px]">
      <div>
        <h2 data-tour-id="emergence-hero-title" className="text-[26px] font-semibold leading-9 text-token-primary">从一段内容，长出一棵想法树</h2>
        <ol data-tour-id="emergence-steps" className="mt-7 flex flex-col gap-5">
          {STEPS.map((step, index) => (
            <li key={step.title} className="flex gap-4">
              <span aria-hidden className="w-4 shrink-0 text-[15px] font-semibold leading-6 tabular-nums text-token-muted">{index + 1}</span>
              <div>
                <p className="text-[15px] font-semibold leading-6 text-token-primary">{step.title}</p>
                <p className="text-[13px] leading-6 text-token-secondary">{step.desc}</p>
              </div>
            </li>
          ))}
        </ol>
        <p data-tour-id="emergence-dimensions" className="mt-6 text-[13px] leading-6 text-token-muted">
          想法分三种：系统里现在就能做的、几个功能合起来才有的、以及放开限制的大胆设想。
        </p>
        <Button className="mt-7" variant="primary" data-tour-id="emergence-seed-input" onClick={onCreate}><Plus size={15} />新建涌现树</Button>
      </div>
      <svg aria-hidden viewBox="40 76 260 272" fill="none" className="hidden w-full text-token-muted lg:block">
        <g stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" opacity="0.55">{BRANCHES.map((d) => <path key={d} d={d} />)}</g>
        <g fill="var(--bg-site-card)" stroke="currentColor" strokeWidth="1.5">{IDEAS.map(([cx, cy]) => <circle key={`${cx}-${cy}`} cx={cx} cy={cy} r={cy < 100 ? 11 : 7} />)}</g>
        <circle cx="170" cy="334" r="9" fill="var(--accent-primary)" />
      </svg>
    </div>
  );
}
