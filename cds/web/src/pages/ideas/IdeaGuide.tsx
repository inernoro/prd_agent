import { useState } from 'react';
import { ArrowRight, Check, ClipboardList, Compass, Copy, DoorOpen, Hammer, Lightbulb, Rocket, ShieldCheck, Users } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { defaultIdeaBudget } from '../../../../src/shared/idea-flow';

/**
 * 引导页由 CDS 自己讲清楚这条路：推广不靠流程负责人的记忆，新人打开这一页就知道
 * 自己在哪、下一步做什么、谁来放行。文案只讲人话，命令放在可复制的块里。
 */

const phases = [
  {
    icon: Compass, name: '开始期', gate: '立项门',
    doing: '说清楚给谁用、要办成哪几件事、第一版做什么不做什么。Codex 只问选择题，替你起草，你逐条确认。方向稿放进这个想法在 CDS 的设计画板，你在两三个方向里选一个。',
    budget: `${defaultIdeaBudget.startSessions} 次会话或 ${defaultIdeaBudget.startDays} 天内收口`,
    pass: '机器检查全过（含画板上有方向稿并已选定），发起人确认，流程负责人审查',
  },
  {
    icon: Hammer, name: '迭代期', gate: '开工门',
    doing: '做出能点的原型，配好页面清单、数据和规则。每个页面都推一张到想法画板，研发和流程负责人在 CDS 上就能看、能批注。每次提交 CDS 都记一轮分，看得到在不在进步。',
    budget: `最多 ${defaultIdeaBudget.iterateRounds} 轮；连续 ${defaultIdeaBudget.stallRounds} 轮不涨分算停滞`,
    pass: '机器检查全过（含每个页面都已推到画板），发起人确认，研发审查并给出估算',
  },
  {
    icon: Rocket, name: '上线期', gate: '上线门',
    doing: '研发接手开发、测试和上线。发起人看预览、提意见，不再改方向。',
    budget: '按研发排期',
    pass: '完全按《上线验收规定》，这道门不能豁免',
  },
] as const;

const rules = [
  '进度只记在 CDS 里。本地的 idea/idea.json 只是副本，改它不会让想法换期。',
  '设计草稿也只认 CDS：每个想法登记时自动有一张团队可见的设计画板，方向稿和原型页面都推到那里，门禁核对的是画板本身。',
  '换期只能过门。过门要三样都齐：CDS 在服务器上对同一个提交复查通过、发起人本人确认、流程负责人审查放行。',
  '谁也不能审自己的想法。发起人确认，审查必须是另一个人。',
  '预算用完或打转时只能收口，三选一：按现在的版本申请过门、缩小范围再申请、暂停。没有「继续聊聊」。',
  '流程负责人可以发纠偏指令（提醒、收口、冻结范围、退回、清洗、暂停）。Codex 下次开工先执行指令再做别的。',
];

const routine = [
  ['cdscli idea status', '记一次会话，拿回最新阶段、预算和待办指令'],
  ['cdscli idea check', '跑门禁检查，提交后的结果自动上报 CDS 记分'],
  ['cdscli idea draft idea/drafts/A.html', '把一张方向稿推到想法画板；同一代号再推就是覆盖'],
  ['cdscli idea pick A --note "…"', '记录发起人选定的方向'],
  ['cdscli idea draft --pages', '迭代期：在 prototype/ 里 npm run board 之后，把每个页面推到画板'],
  ['cdscli idea request-gate start', '缺项清零后申请过门，CDS 会在服务器上再查一遍'],
  ['cdscli idea decide A --note "…"', '预算用完时记录收口选择'],
] as const;

function CopyBlock({ text, label }: { text: string; label: string }): JSX.Element {
  const [copied, setCopied] = useState(false);
  const copy = async (): Promise<void> => {
    try {
      await navigator.clipboard.writeText(text);
      setCopied(true);
      window.setTimeout(() => setCopied(false), 1800);
    } catch { setCopied(false); }
  };
  return <div className="relative rounded-md border border-border bg-muted/60 p-3">
    <pre className="overflow-x-auto whitespace-pre-wrap break-all pr-11 font-mono text-xs leading-relaxed text-foreground">{text}</pre>
    <Button size="icon" variant="ghost" className="absolute right-1.5 top-1.5" aria-label={copied ? '已复制' : `复制${label}`}
      title={copied ? '已复制' : `复制${label}`} onClick={() => void copy()}>{copied ? <Check /> : <Copy />}</Button>
  </div>;
}

function Section({ title, children, id }: { title: string; children: React.ReactNode; id?: string }): JSX.Element {
  return <section id={id} className="space-y-3"><h2 className="text-base font-semibold text-foreground">{title}</h2>{children}</section>;
}

export function IdeaGuide({ onOpenBoard }: { onOpenBoard: () => void }): JSX.Element {
  const origin = typeof window === 'undefined' ? '' : window.location.origin;
  const install = `curl -fsSL -o cds-init.sh "${origin}/api/bootstrap/idea-project" && sh cds-init.sh`;
  const firstWords = '我有个想法：（用一两句话说你想做什么、给谁用）';
  const migrate = '接入 CDS 想法流程，清洗这个项目';
  return <div className="mx-auto flex w-full max-w-5xl flex-col gap-8 pb-10">
    <header className="rounded-lg border border-border bg-card p-6">
      <div className="flex items-start gap-4">
        <span className="hidden size-11 shrink-0 items-center justify-center rounded-md bg-primary/10 text-primary sm:flex"><Lightbulb className="size-6" /></span>
        <div className="min-w-0 space-y-2">
          <h1 className="text-xl font-semibold text-foreground">从想法到上线</h1>
          <p className="text-sm leading-relaxed text-muted-foreground">
            有想法的人只管说、看、选；CDS 负责带路。整条路固定为三期三门，每一期做什么、做到什么程度算完、谁来放行，都写在这一页。
            想法进行到哪一步，以 CDS 的记录为准，不靠谁记得。
          </p>
          <div className="flex flex-wrap gap-2 pt-1">
            <Button asChild><a href="#idea-start"><Lightbulb />我有一个想法</a></Button>
            <Button variant="outline" onClick={onOpenBoard}><ClipboardList />查看想法看板</Button>
          </div>
        </div>
      </div>
    </header>

    <Section title="整条路只有三期三门">
      <ol className="grid gap-3 md:grid-cols-3">
        {phases.map((phase, index) => <li key={phase.name} className="flex flex-col gap-3 rounded-lg border border-border bg-card p-4">
          <div className="flex items-center gap-2">
            <span className="flex size-8 items-center justify-center rounded-md bg-primary/10 text-primary"><phase.icon className="size-[1.125rem]" /></span>
            <span className="text-sm font-semibold text-foreground">{index + 1}. {phase.name}</span>
          </div>
          <p className="text-sm leading-relaxed text-muted-foreground">{phase.doing}</p>
          <dl className="mt-auto space-y-1.5 border-t border-border pt-3 text-xs">
            <div className="flex gap-2"><dt className="shrink-0 text-muted-foreground">预算</dt><dd className="text-foreground">{phase.budget}</dd></div>
            <div className="flex gap-2"><dt className="flex shrink-0 items-center gap-1 text-muted-foreground"><DoorOpen className="size-3.5" />{phase.gate}</dt><dd className="text-foreground">{phase.pass}</dd></div>
          </dl>
        </li>)}
      </ol>
    </Section>

    <Section title="按你的角色开始" id="idea-start">
      <div className="grid gap-3 lg:grid-cols-3">
        <article className="flex flex-col gap-3 rounded-lg border border-primary/40 bg-card p-4 lg:col-span-2">
          <h3 className="flex items-center gap-2 text-sm font-semibold text-foreground"><Lightbulb className="size-[1.125rem] text-primary" />我有一个想法</h3>
          <ol className="space-y-3 text-sm text-muted-foreground">
            <li><span className="font-medium text-foreground">1. 准备账号和项目。</span>请流程负责人给你开 CDS 账号，并在项目列表里为这个想法建一个项目（一个想法一个仓库）。</li>
            <li className="space-y-2"><span className="font-medium text-foreground">2. 在一个新的空文件夹里执行这条命令。</span>它会装好想法技能和 CDS 技能，只往当前文件夹写文件，不带任何密钥。
              <CopyBlock text={install} label="安装命令" /></li>
            <li className="space-y-2"><span className="font-medium text-foreground">3. 打开 Codex，对它说：</span>
              <CopyBlock text={firstWords} label="开场白" />
              Codex 会先请你在浏览器里授权连接 CDS，然后登记想法，从开始期的选择题问起。</li>
            <li><span className="font-medium text-foreground">4. 以后每次打开 Codex，</span>它都会先同步状态、执行流程负责人的指令、跑一遍检查，再告诉你离下一道门还差什么。</li>
          </ol>
          <div className="rounded-md border border-border bg-muted/40 p-3 text-xs leading-relaxed text-muted-foreground">
            <p className="mb-2 font-medium text-foreground">已经有一个做了一半的本地项目？</p>
            在那个项目的文件夹里执行同一条安装命令，然后对 Codex 说下面这句。它会把原来的内容收进 idea/materials/ 作为原料，从开始期重新收敛，不会删你的东西。
            <div className="mt-2"><CopyBlock text={migrate} label="清洗启动词" /></div>
          </div>
        </article>
        <div className="flex flex-col gap-3">
          <article className="flex flex-col gap-2 rounded-lg border border-border bg-card p-4">
            <h3 className="flex items-center gap-2 text-sm font-semibold text-foreground"><Users className="size-[1.125rem] text-primary" />研发和设计同事</h3>
            <p className="text-sm leading-relaxed text-muted-foreground">
              想法过了立项门才会到你手上。开工门由你审查：看原型和页面清单是否能开发，给出估算再放行；做不了就退回并写清要补什么。上线期按《上线验收规定》走，和平常的项目一样。
            </p>
          </article>
          <article className="flex flex-col gap-2 rounded-lg border border-border bg-card p-4">
            <h3 className="flex items-center gap-2 text-sm font-semibold text-foreground"><ShieldCheck className="size-[1.125rem] text-primary" />流程负责人</h3>
            <p className="text-sm leading-relaxed text-muted-foreground">
              在想法看板上，排在最前面的是等你审查的、等执行纠偏的、待收口的和停滞的想法。点开一个想法可以审查过门、豁免单项检查、发纠偏指令、调整预算或恢复暂停。
            </p>
            <Button variant="outline" size="sm" className="self-start" onClick={onOpenBoard}>打开想法看板<ArrowRight /></Button>
          </article>
        </div>
      </div>
    </Section>

    <Section title="CDS 守住的几条规矩">
      <ul className="grid gap-2 rounded-lg border border-border bg-card p-4 text-sm leading-relaxed text-muted-foreground">
        {rules.map(rule => <li key={rule} className="flex gap-2"><Check className="mt-0.5 size-4 shrink-0 text-primary" /><span>{rule}</span></li>)}
      </ul>
    </Section>

    <Section title="Codex 在背后用的命令">
      <p className="text-sm text-muted-foreground">不需要你记，Codex 会自己运行。列在这里，方便研发排查。</p>
      <div className="overflow-hidden rounded-lg border border-border bg-card">
        {routine.map(([command, meaning]) => <div key={command} className="grid gap-1 border-b border-border px-4 py-2.5 text-sm last:border-b-0 sm:grid-cols-[minmax(0,18rem)_1fr] sm:gap-4">
          <code className="font-mono text-xs text-foreground">{command}</code><span className="text-muted-foreground">{meaning}</span>
        </div>)}
      </div>
    </Section>
  </div>;
}
