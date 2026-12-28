/* V24（用户：把「/cds 帮我设计一个页面」「/cds 帮我实现 [编号]」放进设计，替换右上角的 CLI，教用户怎么触发技能、走完开发的整个生命周期；
 * 教程要直观：一眼知道这是什么环节、该做什么、会得到什么结果，预期可控、结果也可控）。
 * 一屏一条流水线：六个环节连成一条线，点哪个看哪个（打开时自动走一遍，点了就停）。每个环节固定五块，顺序不变：
 *   你说（一句 /cds，能复制）→ 会发生什么（三步，程序做）→ 你会得到（结果的样子）→ 怎么算完成（可核对）→ 没做到会怎样（被拦在哪）。
 * 说法和 CDS 技能的路由表一致（技能 reference/menu-intents.json，由程序核对）。稿件「···」里只列和这份稿件有关的三步，编号自动填好。 */
import { useEffect, useRef, useState } from 'react';
import { Activity, ArrowRight, BookOpen, CalendarRange, Check, CheckCircle2, ClipboardCheck, Code2, Copy, Download, HelpCircle, Maximize2, PenTool, Rocket, TriangleAlert, Upload } from 'lucide-react';
import type { LucideIcon } from 'lucide-react';
import { CdsGem } from '@/components/brand/CdsGem';
import { Dialog, DialogContent, DialogDescription, DialogTitle } from '@/components/ui/dialog';
import { copyTextToClipboard } from '@/lib/clipboard';
import { reducedSurfaceMotion } from '@/lib/surfaceMotion';
import { AGENT_SETUP_PATH } from '../../../../src/shared/agent-setup';
import { designImplementationTargetVersion, type DesignEntry } from '../../../../src/shared/design-workspace';
import menuIntents from '../../../../../.claude/skills/cds/reference/menu-intents.json';
import './design-skills.css';

type DesignBuildPrompt = { version: number; command: string; path: string };
const pendingBuildHint = '请有权评审人先在「更多稿件操作」中选择「定为实施基线」。';

export function designBuildPrompt(entry: Pick<DesignEntry, 'id' | 'projectId' | 'frozen' | 'upgrade'>): DesignBuildPrompt | null {
  const version = designImplementationTargetVersion(entry);
  if (version === null) return null;
  const query = new URLSearchParams({ project: entry.projectId, design: entry.id, version: String(version), tab: 'delivery' });
  return { version, command: `/cds-build 帮我实现 ${entry.id} V${version}`, path: `/design?${query}` };
}

export function CopyDesignBuildPrompt({ prompt, compact = false }: {
  prompt: DesignBuildPrompt | null; compact?: boolean;
}) {
  const [manual, setManual] = useState('');
  const [copiedAt, setCopiedAt] = useState(0);
  const copied = copiedAt > 0;
  useEffect(() => {
    if (!copiedAt) return;
    const timer = window.setTimeout(() => setCopiedAt(0), 1600);
    return () => window.clearTimeout(timer);
  }, [copiedAt]);

  async function copy() {
    if (!prompt) return;
    setCopiedAt(0);
    const link = new URL(prompt.path, window.location.origin);
    const text = `${prompt.command}\n${link.href}`;
    try {
      await copyTextToClipboard(text);
      setCopiedAt(Date.now());
    } catch {
      setManual(text);
    }
  }

  const Icon = copied ? Check : Copy;
  return <>
    <button type="button" className={compact ? 'ep-button ep-icon-button' : 'ep-button dw-copy-build'}
      data-action={compact ? 'copy-skill' : 'copy-build-prompt'} data-copied={copied || undefined}
      aria-label={compact && prompt ? `复制「${prompt.command}」` : '复制实现提示词'}
      aria-description={prompt ? `实施 V${prompt.version}` : undefined}
      title={prompt ? `${copied ? '已复制' : '复制'} V${prompt.version} 实现提示词` : pendingBuildHint}
      disabled={prompt === null} onClick={() => void copy()}>
      <Icon aria-hidden="true" />
      {!compact && <><span className="dw-copy-build-label">复制实现提示词</span><small>{prompt ? `V${prompt.version}` : '待定稿'}</small></>}
    </button>
    <span role="status" className="sr-only">{prompt && copied ? `已复制 V${prompt.version} 实现提示词` : ''}</span>
    {manual && <Dialog open onOpenChange={open => { if (!open) setManual(''); }}>
      <DialogContent>
        <DialogTitle>实现提示词</DialogTitle>
        <DialogDescription>浏览器未允许自动复制。请选择下方文字手动复制。</DialogDescription>
        <textarea className="w-full rounded border bg-background p-2 text-sm" aria-label="实现提示词" rows={4}
          readOnly value={manual} onFocus={event => event.currentTarget.select()} />
      </DialogContent>
    </Dialog>}
  </>;
}

const menuPhrases = new Set(menuIntents.menus.flatMap(menu => menu.intents.flatMap(intent => intent.say)));
function guidePrompt(phrase: string) {
  if (!menuPhrases.has(phrase)) throw new Error(`CDS 技能路由表缺少「${phrase}」`);
  return `/cds ${phrase}`;
}
const prompts = {
  plan: guidePrompt('排进落地计划'), design: guidePrompt('帮我设计一个页面'), build: guidePrompt('帮我实现 DSN-xxx'),
  accept: guidePrompt('跑 DSN-xxx 的验收'), release: guidePrompt('发布到 xx 环境'), monitor: guidePrompt('加一个 xx 的监控'),
  revise: guidePrompt('改 xx 模块的设计'),
};

type Stage = {
  key: string; stage: string; icon: LucideIcon; who: string; say: string; steps: [string, string, string];
  result: { title: string; badge: string; lines: string[] }; done: string[]; ifNot: string; where: string;
};
export const lifecycle: Stage[] = [
  { key: 'plan', stage: '规划', icon: CalendarRange, who: '负责人', say: prompts.plan,
    steps: ['读需求和相关的决策、债务', '在时间线上建落地计划，挂上编号关联', '写清到期日和卡在哪'],
    result: { title: 'PLN-0007 成员批量导出', badge: '截止 12-03', lines: ['挡住：ADR-021 待定', '关联：ATL-0270'] },
    done: ['时间线上能看到这条计划', '和决策、债务有编号关联'], ifNot: '没有编号关联，就不会出现在因果里', where: '工程规划' },
  { key: 'design', stage: '设计', icon: PenTool, who: '设计方', say: prompts.design,
    steps: ['读设计接入清单和框架', '出原型，写目标和验收项', '运行发布门禁 G-01 至 G-15（含源草稿保真），通过后私有发布'],
    result: { title: 'DSN-0043 · V1', badge: '私有', lines: ['目标 6 条 · 验收项 24 条', '交接清单.md 已生成'] },
    done: ['设计库出现这份稿件', '门禁通过，验收计划与覆盖已校验', '交接清单按目标生成'], ifNot: '门禁不过不发布，按规则编号修完再发', where: '设计' },
  { key: 'build', stage: '实现', icon: Code2, who: '实现方', say: prompts.build,
    steps: ['确认要实施的稿件版本', '实现方逐条回复固定版本的验收项，检查并应用源码差异', '用演示数据模式自测'],
    result: { title: '交接回复', badge: '24/24', lines: ['接受 23 · 说明理由 1', '提交 a1b2c3 已部署到预览'] },
    done: ['每个验收项都有回复', '偏离源码差异的文件写了理由'], ifNot: '先请评审人锁定版本，再开始实现。没回复的编号视为没有接受', where: '设计 · 交付 · 反馈' },
  { key: 'accept', stage: '验收', icon: ClipboardCheck, who: '实现方跑，设计方复核', say: prompts.accept,
    steps: ['CDS 按提交、同一份演示数据截图', '程序重算测量，逐项写结论', '设计方独立重跑，一致才签收'],
    result: { title: '验收 · DSN-0043 V1', badge: '可签收', lines: ['目标达成 6/6', '验收项 24/24 通过'] },
    done: ['每处证据带数据集、提交、由 CDS 截', '设计方复核一致'], ifNot: '缺一个字段就不算证据，签收按钮不可用', where: '设计 · 验收' },
  { key: 'release', stage: '发布', icon: Rocket, who: '负责人', say: prompts.release,
    steps: ['预检：构建、配置、回滚点', '发布，留下证据', '出问题一键回滚'],
    result: { title: '发布 #128 · 生产', badge: '已上线', lines: ['可回滚到 #127', '证据已归档'] },
    done: ['发布记录有证据', '有可用的回滚点'], ifNot: '预检不过不发布', where: '发布中心' },
  { key: 'monitor', stage: '监控', icon: Activity, who: '负责人', say: prompts.monitor,
    steps: ['选指标和阈值', '接到监控中心', '超阈值变成反馈，回到规划'],
    result: { title: '设计页首屏 < 2 秒', badge: '监控中', lines: ['告警 → 反馈 → 规划', '最近 7 天 0 次超阈值'] },
    done: ['监控中心能看到这条', '告警能变成下一个需求'], ifNot: '没有阈值就不会告警', where: '监控中心' },
];
const designFollowUpPrompts = (id: string, version: number) => [
  { stage: '验收', who: '实现方跑，设计方复核', say: prompts.accept.replace('DSN-xxx', `${id} V${version}`), what: '程序逐项判定，由设计方独立复跑' },
  { stage: '续版', who: '设计方', say: prompts.revise.replace('xx 模块', `${id} V${version} `), what: '在原稿件读反馈并提交新版本' },
];

function useCopy() {
  const [result, setResult] = useState<{ text: string; copied: boolean }>();
  const sequence = useRef(0);
  const copy = async (text: string) => {
    const attempt = ++sequence.current;
    setResult(undefined);
    try {
      await copyTextToClipboard(text);
      if (attempt === sequence.current) setResult({ text, copied: true });
    } catch {
      if (attempt === sequence.current) setResult({ text, copied: false });
    }
  };
  return { result, copy };
}

type SkillGuideProps = { designId: string; version: number; buildPrompt: DesignBuildPrompt | null; handoffBlocks?: boolean; onAccess?: never; onOpenTutorial?: never }
  | { designId?: undefined; projectId: string; onAccess: () => void; onOpenTutorial?: () => void };

export function DesignSkillsMenu({ linked, dismiss, projectId, onAccess, onOpenTutorial }: {
  linked: boolean; dismiss: () => void; projectId: string; onAccess: () => void; onOpenTutorial?: () => void;
}) {
  const [open, setOpen] = useState(linked);
  const detailsRef = useRef<HTMLDetailsElement>(null);
  const handleOpenTutorial = onOpenTutorial ? () => {
    if (detailsRef.current) detailsRef.current.open = false;
    setOpen(false);
    if (linked) dismiss();
    onOpenTutorial();
  } : undefined;
  return <details ref={detailsRef} className="ep-new dw-skills" data-design-panel="cli" open={linked || undefined}
    onToggle={event => {
      const visible = event.currentTarget.open;
      setOpen(visible);
      if (!visible && linked) dismiss();
    }}>
    <summary className="ep-button" data-action="design-skills" data-testid="design-skills-trigger"><HelpCircle />怎么做？</summary>
    {(open || linked) && <SkillGuide projectId={projectId} onAccess={onAccess} onOpenTutorial={handleOpenTutorial} />}
  </details>;
}

export function SkillGuide(props: SkillGuideProps) {
  const { result, copy } = useCopy();
  const [index, setIndex] = useState(0);
  const [auto, setAuto] = useState(() => !props.designId && typeof window !== 'undefined' && !reducedSurfaceMotion());
  const playing = auto && index < lifecycle.length - 1;
  useEffect(() => {
    if (!playing) return;
    const timer = window.setTimeout(() => setIndex(index + 1), 4000);
    return () => window.clearTimeout(timer);
  }, [index, playing]);
  const message = (say: string) => result?.text === say && <small role="status" className="dw-sg-copy-status" data-result={result.copied ? 'copied' : 'failed'}>
    {result.copied ? '已复制' : '复制失败，请选择指令文字手动复制。'}
  </small>;
  const copyButton = (say: string) => <button type="button" className="ep-button ep-icon-button"
    aria-label={`复制「${say}」`} data-action="copy-skill" onClick={() => void copy(say)}>
    {result?.text === say && result.copied ? <Check /> : <Copy />}
  </button>;
  if (props.designId !== undefined) return <div className="dw-skill-guide" data-compact>
    <header><strong>让智能体接着做</strong><small>在接入的智能体里说这句话</small></header>
    <ol className="dw-sg-mini">
      <li>
        <span className="dw-sg-tag">实现</span>
        {props.buildPrompt ? <>
          <div><code>{props.buildPrompt.command}</code><small>实现方 · 按实施与验收清单执行</small></div>
          <CopyDesignBuildPrompt key={props.buildPrompt.path} prompt={props.buildPrompt} compact />
        </> : <div>
          <strong>待定稿</strong>
          <small>{props.handoffBlocks ? '请先查看交接检查。通过后请有权评审人选择「定为实施基线」。' : pendingBuildHint}</small>
        </div>}
      </li>
      {designFollowUpPrompts(props.designId, props.version).map(step => <li key={step.stage}>
        <span className="dw-sg-tag">{step.stage}</span>
        <div><code>{step.say}</code><small>{step.who} · {step.what}</small>{message(step.say)}</div>
        {copyButton(step.say)}
      </li>)}
    </ol>
  </div>;
  const stage = lifecycle[index];
  const Icon = stage.icon;
  const buildAccess = stage.key === 'build';
  const buildSetupQuery = new URLSearchParams({ target: 'existing', project: props.projectId, skills: 'cds-build' });
  return <div className="dw-skill-guide" data-stage={stage.key} role="dialog" aria-label="怎么做？">
    <header><div className="dw-sg-brand-head"><CdsGem mode="brand" detail="simple" className="db-brand-gem--sm" aria-hidden /><strong>怎么做？ · 用 /cds 走完整个开发流程</strong></div><small>在 Claude Code 或接入的智能体里说一句话；每一步做什么、得到什么、怎么算完成都在这里</small></header>
    <ol className="dw-sg-flow" aria-label="开发流程">{lifecycle.map((row, i) => { const RowIcon = row.icon;
      return <li key={row.key} data-state={i < index ? 'past' : i === index ? 'current' : 'next'}>
        <button type="button" aria-current={i === index ? 'step' : undefined} onClick={() => { setAuto(false); setIndex(i); }}>
          <span className="dw-sg-node"><RowIcon /></span><strong>{row.stage}</strong><small>{row.who}</small>
        </button>
        {i === index && playing && <i className="dw-sg-timer" aria-hidden="true" key={index} />}
      </li>; })}</ol>
    <section className="dw-sg-card" key={stage.key} aria-live="polite">
      <div className="dw-sg-say">
        <h5><Icon />{stage.stage} · 你说</h5>
        <div className="dw-sg-bubble"><code>{stage.say}</code>{copyButton(stage.say)}</div>
        {message(stage.say)}
        {stage.key === 'design' && (
          <div className="dw-sg-demo-shortcut" data-testid="skill-guide-cds-demo-shortcut">
            <span className="dw-sg-tag">直画设计草稿（免申权 · 别名 /cds-draw · /cds-draft · 「画一下」）</span>
            <div className="dw-sg-bubble">
              <code>/cds-demo 画一个 xx 的双方案对比原型</code>
              {copyButton('/cds-demo 画一个 xx 的双方案对比原型')}
            </div>
            {message('/cds-demo 画一个 xx 的双方案对比原型')}
          </div>
        )}
        <h5>会发生什么</h5>
        <ol className="dw-sg-steps">{stage.steps.map((step, i) => <li key={i} style={{ animationDelay: `${i * 160}ms` }}><b>{i + 1}</b>{step}</li>)}</ol>
      </div>
      <ArrowRight className="dw-sg-arrow" aria-hidden="true" />
      <div className="dw-sg-get">
        <h5>你会得到</h5>
        <div className="dw-sg-result" aria-label="示例结果"><header><strong>{stage.result.title}</strong><span>{stage.result.badge}</span></header>
          {stage.result.lines.map(line => <p key={line}>{line}</p>)}<small>在「{stage.where}」里看</small></div>
        <h5>怎么算完成</h5>
        <ul className="dw-sg-done">{stage.done.map(item => <li key={item}><CheckCircle2 />{item}</li>)}</ul>
        <p className="dw-sg-ifnot"><TriangleAlert />没做到：{stage.ifNot}</p>
      </div>
    </section>
    <footer>
      <small>{buildAccess ? '首次使用时，把接入说明的链接发给智能体。' : '做 Demo 草稿免申设计发布权；定稿发正式设计稿再授权。'}</small>
      <div className="dw-sg-footer-actions">
        {props.onOpenTutorial && (
          <button className="ep-button" type="button" data-testid="skill-guide-open-tutorial-btn" onClick={props.onOpenTutorial}>
            <BookOpen />新人 Demo 教程
          </button>
        )}
        {buildAccess ? <a className="ep-button shrink-0 whitespace-nowrap" href={`${AGENT_SETUP_PATH}?${buildSetupQuery}`} target="_blank" rel="noreferrer">接入 Agent</a>
          : <button className="ep-button" type="button" onClick={props.onAccess}>接入 Agent</button>}
      </div>
    </footer>
  </div>;
}

export function DesignDemoOnboardingTutorial({
  projectId,
  open,
  onClose,
  onOpenNewBoard,
}: {
  projectId: string;
  open: boolean;
  onClose: () => void;
  onOpenNewBoard?: () => void;
}) {
  const { result, copy } = useCopy();
  const [activeStep, setActiveStep] = useState<0 | 1 | 2>(0);
  if (!open) return null;

  const origin = typeof window !== 'undefined' && window.location?.origin ? window.location.origin : 'https://example.com';
  const setupQuery = new URLSearchParams({
    target: 'existing',
    project: projectId,
    skills: 'cds,cds-design,preview-url',
  });
  const setupUrl = `${origin}${AGENT_SETUP_PATH}?${setupQuery.toString()}`;
  const onboardingPrompt = `请读取 ${setupUrl}，按说明接入当前仓库（常规项目接入即可，无需申请设计发布权限）。接入自检通过后告诉我，准备开始设计交互 Demo。`;
  const checkCmd = `python3 .claude/skills/cds/cli/cdscli.py setup-check --host '${origin}' --project '${projectId}' --skills 'cds,cds-design'`;

  const demoPrompts = [
    {
      tag: '指向性直画 · /cds-demo（别名 /cds-draw · /cds-draft · 「画一下」）',
      say: '/cds-demo 画一个「服务健康与证书巡检台」的交互 Demo，给现状基准与双栏对比两个方向',
    },
    {
      tag: '在同一份草稿内新增纸张续画 · /cds-draw',
      say: '/cds-draw BRD-XXXX 在这份草稿里新增一张纸张，补齐空状态与 375 移动端视图，不另建重复草稿',
    },
    {
      tag: '自然口语免提命令 · 「画一下」',
      say: '帮我画一下「团队模型配额与用量告警面板」的前端交互原型，带可切换筛选与空态',
    },
  ];

  const cliIoSnippet = [
    `# 上传导入（支持 .html 单画面 / .dc.html 多画框便携包 / .zip 标准草稿包）`,
    `python3 .claude/skills/cds/cli/cdscli.py design draft put-frame BRD-XXXX --project '${projectId}' --file ./demo-bundle.zip`,
    ``,
    `# 下载导出（支持 dc-html / zip / canvas / tokens / png / pdf 六种格式）`,
    `python3 .claude/skills/cds/cli/cdscli.py design draft export BRD-XXXX --project '${projectId}' --format zip --out ./demo-export.zip`,
  ].join('\n');

  const renderCopyBtn = (text: string, label: string, testId: string) => {
    const copied = result?.text === text && result.copied;
    return (
      <button
        type="button"
        className="ep-button"
        data-testid={testId}
        data-copied={copied || undefined}
        aria-label={label}
        onClick={() => void copy(text)}
      >
        {copied ? <Check /> : <Copy />}
        <span>{copied ? '已复制' : label}</span>
      </button>
    );
  };

  const tutorialInner = (
    <>
      <header className="dw-dt-head">
        <div>
          <span className="dw-sg-tag">新人全链路教程 · 免申设计发布权 · 一题一草稿多张纸</span>
          {typeof document === 'undefined' ? (
            <h2>从接入 Agent 到一句话生成交互 Demo（无需提示「草稿」）</h2>
          ) : (
            <DialogTitle>从接入 Agent 到一句话生成交互 Demo（无需提示「草稿」）</DialogTitle>
          )}
          {typeof document === 'undefined' ? (
            <p>
              新人按常规项目接入 CDS 后，只需自然说出「帮我设计一个某某 Demo」，智能体即自动拉取项目框架模板、过 9 道合规门禁并落入项目草稿（同一对话复用同一份草稿并在内部新增纸张迭代），全程支持全屏无遮挡审阅与上传下载闭环。
            </p>
          ) : (
            <DialogDescription>
              新人按常规项目接入 CDS 后，只需自然说出「帮我设计一个某某 Demo」，智能体即自动拉取项目框架模板、过 9 道合规门禁并落入项目草稿（同一对话复用同一份草稿并在内部新增纸张迭代），全程支持全屏无遮挡审阅与上传下载闭环。
            </DialogDescription>
          )}
        </div>
      </header>

      <nav className="dw-dt-stepper" role="tablist" aria-label="新人三步全链路">
        {[
          ['1. 接入 Agent', '常规项目接入 · 免申设计发布权'],
          ['2. 一句话出 Demo', '一题一草稿 · 多轮新增纸张迭代'],
          ['3. 全屏审阅与上传下载', '无遮挡大画布 · 六格式导入导出'],
        ].map(([title, sub], idx) => (
          <button
            key={title}
            type="button"
            role="tab"
            aria-selected={activeStep === idx}
            data-testid={`tutorial-step-tab-${idx + 1}`}
            className="dw-dt-step-tab"
            data-active={activeStep === idx || undefined}
            onClick={() => setActiveStep(idx as 0 | 1 | 2)}
          >
            <strong>{title}</strong>
            <small>{sub}</small>
          </button>
        ))}
      </nav>

      {activeStep === 0 && (
        <section className="dw-dt-body" data-testid="tutorial-step-panel-1" aria-label="第一步：接入 Agent">
          <div className="dw-dt-grid">
            <div className="dw-dt-pane">
              <h4>第一步：发送常规项目接入口令给你的 Agent</h4>
              <p>
                复制下方口令发给 Claude Code、Codex 或任意支持命令行的智能体。注意该链接不带
                <code>design-publish</code> 提权参数——已有普通项目凭据直接自检复用；首次接入只需在项目列表点一次常规「批准」。
              </p>
              <pre className="dw-dt-code" data-testid="tutorial-setup-prompt-box">{onboardingPrompt}</pre>
              <div className="dw-dt-actions">
                {renderCopyBtn(onboardingPrompt, '复制接入口令', 'tutorial-copy-setup-btn')}
                {renderCopyBtn(checkCmd, '复制自检命令', 'tutorial-copy-check-btn')}
              </div>
            </div>
            <div className="dw-dt-pane dw-dt-pane--card">
              <h4>权限与防打扰契约（自动生效）</h4>
              <ul className="dw-sg-done">
                <li><CheckCircle2 />免申请设计发布权限：设计草稿（BRD-*）直接复用常规项目凭据读写</li>
                <li><CheckCircle2 />一题一草稿 + 多张纸（Sheets）：同一对话续画自动在原草稿内新增纸张，不生成重复草稿</li>
                <li><CheckCircle2 />正式设计稿（DSN-*）才需 design-publish 权限，把早期探索阻力降为零</li>
              </ul>
              <div className="dw-sg-result">
                <header><strong>自检通过回执示例</strong><span>常规凭据可用</span></header>
                <p>目标项目：{projectId} · 技能 cds / cds-design 已就绪</p>
                <small>无需额外审批，可直接进入第二步说业务 Demo 需求</small>
              </div>
            </div>
          </div>
        </section>
      )}

      {activeStep === 1 && (
        <section className="dw-dt-body" data-testid="tutorial-step-panel-2" aria-label="第二步：一句话生成 Demo">
          <div className="dw-dt-grid">
            <div className="dw-dt-pane">
              <h4>第二步：直接对 Agent 说出你的 Demo 诉求</h4>
              <p>
                新人完全不需要记住底层接口名。直接复制任一自然业务指令发给已接入的智能体：
              </p>
              <ul className="dw-dt-prompt-list">
                {demoPrompts.map((item, idx) => (
                  <li key={item.tag} className="dw-dt-prompt-item">
                    <div>
                      <span className="dw-sg-tag">{item.tag}</span>
                      <code>{item.say}</code>
                    </div>
                    {renderCopyBtn(item.say, '复制这句话', `tutorial-copy-demo-prompt-${idx}`)}
                  </li>
                ))}
              </ul>
            </div>
            <div className="dw-dt-pane dw-dt-pane--card">
              <h4>Agent 在后台自动替你完成的 4 步</h4>
              <ol className="dw-sg-steps">
                <li><b>1</b><span>识别属于前端 Demo 探索，自动路由至零申权设计草稿轨道</span></li>
                <li><b>2</b><span>调用 <code>cdscli design draft frameworks</code> 与 <code>template</code> 拉取项目权威框架与真实企业图标</span></li>
                <li><b>3</b><span>调用 <code>cdscli design draft validate --strict</code> 通过 9 道视觉与双主题合规门禁</span></li>
                <li><b>4</b><span>复用当前话题草稿（或首次 <code>create --topic</code>）并在纸张上写入画框与「定义/做法/代价」便签，返回直达深链</span></li>
              </ol>
            </div>
          </div>
        </section>
      )}

      {activeStep === 2 && (
        <section className="dw-dt-body" data-testid="tutorial-step-panel-3" aria-label="第三步：全屏审阅与上传下载">
          <div className="dw-dt-grid">
            <div className="dw-dt-pane">
              <h4>第三步：无遮挡全屏大画布审阅 + 上传下载全链路</h4>
              <div className="dw-dt-io-cards">
                <div className="dw-dt-io-box">
                  <strong><Maximize2 />全屏无遮挡对称画布</strong>
                  <p>顶栏单行收拢不盖画框，自动左右上下对称居中；按 <code>F</code> 或点「全屏画布」一键铺满整个屏幕，点「演示」进入逐帧交互剧场。</p>
                </div>
                <div className="dw-dt-io-box">
                  <strong><Upload />三格式上传导入（拖拽 / 按钮 / CLI）</strong>
                  <p>支持直接拖入或上传 <code>.html</code> 单画面、<code>.dc.html</code> 多画框便携包、<code>.zip</code> 标准多文件草稿归档包。</p>
                </div>
                <div className="dw-dt-io-box">
                  <strong><Download />六格式无损下载导出</strong>
                  <p>支持导出 <code>.dc.html</code>、<code>.zip</code>（无损回导）、<code>.canvas</code>（JSON Canvas 1.0）、<code>.tokens.json</code>（W3C DTCG）、<code>2x PNG</code> 与 <code>PDF</code>。</p>
                </div>
              </div>
            </div>
            <div className="dw-dt-pane dw-dt-pane--card">
              <h4>命令行上传与下载一键复现</h4>
              <pre className="dw-dt-code" data-testid="tutorial-cli-io-box">{cliIoSnippet}</pre>
              <div className="dw-dt-actions">
                {renderCopyBtn(cliIoSnippet, '复制上传下载命令', 'tutorial-copy-cli-io-btn')}
              </div>
            </div>
          </div>
        </section>
      )}

      <footer className="dw-dt-foot">
        <div className="dw-dt-foot-left">
          {activeStep > 0 && (
            <button type="button" className="ep-button" onClick={() => setActiveStep((activeStep - 1) as 0 | 1 | 2)}>
              上一步
            </button>
          )}
          {activeStep < 2 && (
            <button
              type="button"
              className="ep-button"
              data-testid="tutorial-next-step-btn"
              onClick={() => setActiveStep((activeStep + 1) as 0 | 1 | 2)}
            >
              下一步
            </button>
          )}
        </div>
        <div className="dw-dt-foot-right">
          {onOpenNewBoard && (
            <button
              type="button"
              className="ep-button"
              data-testid="tutorial-try-new-board-btn"
              onClick={() => {
                onClose();
                onOpenNewBoard();
              }}
            >
              手工新建/导入草稿
            </button>
          )}
          <button
            type="button"
            className="ep-button ep-button--primary"
            data-testid="tutorial-close-btn"
            onClick={onClose}
          >
            完成阅读
          </button>
        </div>
      </footer>
    </>
  );

  const tutorialDialogStyle = {
    width: '68rem',
    maxWidth: 'min(68rem, calc(100vw - 2.5rem))',
    maxHeight: 'min(86dvh, 48rem)',
  } as const;

  if (typeof document === 'undefined') {
    return (
      <div
        role="dialog"
        aria-label="新人全链路教程"
        className="dw-demo-tutorial-dialog ep-dialog"
        data-testid="demo-onboarding-tutorial-dialog"
        style={tutorialDialogStyle}
      >
        {tutorialInner}
      </div>
    );
  }

  return (
    <Dialog open onOpenChange={nextOpen => { if (!nextOpen) onClose(); }}>
      <DialogContent
        frame
        className="dw-demo-tutorial-dialog ep-dialog"
        data-testid="demo-onboarding-tutorial-dialog"
        style={tutorialDialogStyle}
      >
        {tutorialInner}
      </DialogContent>
    </Dialog>
  );
}
