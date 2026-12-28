import { recordSnapshot } from './record-snapshot';
import { useEffect, useRef, useState } from 'react';
import { Check, Copy, FileCheck2, RefreshCw, ScrollText } from 'lucide-react';
import { Link, useSearchParams } from 'react-router-dom';
import { ContentLoading } from '@/components/skeletons/ContentLoading';
import { Dialog, DialogContent, DialogDescription, DialogTitle } from '@/components/ui/dialog';
import { designAcceptanceTarget, designDemoImplementationPath, designExternalAppVisualBackfillAllowed, designProgramEvidenceRequired, designSlots, type DesignCell, type DesignEntry, type DesignRequirement, type DesignRun, type DesignVersion } from '../../../../src/shared/design-workspace';
import { designProgramStatus, designVisualKey, designVisualRequired, designVisualSlots, designVisualSummary } from '../../../../src/shared/design-visual';
import { designMethodPlanEnabled, designMethodsState, designRuleApplicable, type DesignMethodStatus } from '../../../../src/shared/design-methods';
import { AcceptanceMethodDetails, AcceptanceMethodIntro, AcceptanceMethodOverview, AcceptanceMethodTabs,
  type AcceptanceCheck } from './DesignAcceptanceMethods';
import { AcceptanceScreens, AcceptanceTrace, EvidenceCauses, HistoricalAcceptance, ObjectiveCoverage, ObjectiveMethodIntro,
  ObjectiveMethodTable, acceptanceImpact, groupEvidence, type OpenAcceptance, type RuleStatus } from './DesignAcceptanceObjective';
import { needTrace } from './DesignNeed';
import { DesignVisualAcceptance } from './DesignVisualAcceptance';
import { DesignSourceFidelityPanel } from './DesignSourceFidelityPanel';
import { DesignQuestionActions, DesignQuestionView } from './DesignQuestionView';
import { matchesDesignTask, designActiveQuestionWays, designQuestionPlanEnabled, designQuestionWays, lockedDesignQuestions, type DesignQuestionWay } from '../../../../src/shared/design-questions';
import { designHandoffQuestionExpectation, type DesignHandoffStep } from '../../../../src/shared/design-handoff';
import type { AcceptanceTask } from '../../../../src/acceptance-types';
import { copyTextToClipboard } from '@/lib/clipboard';
import { DesignAcceptanceVideo } from './DesignAcceptanceVideo';
import { DesignAcceptanceAnimation, videoChapters } from './DesignAcceptanceAnimation';
import { cellNames, designArtifact, designCheckRows, designDate, designPath, ruleModes, slotNames, verdictNames, type DesignCommand } from './design-ui';
import { planningPath, usePlanningRead } from '../engineering-planning/planning-ui';
import './design-v17-acceptance.css';

function BindImplementation({ choices, preferred, busy, close, bind }: {
  choices: DesignVersion['screens']; preferred: string | null; busy: boolean; close: () => void;
  bind: (fields: Record<string, unknown>) => Promise<boolean>;
}) {
  const initial = choices.find(screen => screen.id === preferred) ?? choices.find(screen => !screen.impl) ?? choices[0];
  const [screenId, selectScreen] = useState(initial.id);
  const [path, setPath] = useState(initial.impl ?? '');
  const [ready, setReady] = useState(initial.readySelector ?? '');
  const select = (id: string) => {
    const screen = choices.find(row => row.id === id);
    selectScreen(id);
    setPath(screen?.impl ?? '');
    setReady(screen?.readySelector ?? '');
  };
  return <Dialog open onOpenChange={open => { if (!open && !busy) close(); }}><DialogContent className="dw-modal dw-surface">
    <DialogTitle>绑定实现画面</DialogTitle>
    <DialogDescription>填写该画面在项目预览中的相对地址，以及只能在目标状态出现的元素选择器。</DialogDescription>
    <form onSubmit={async event => {
      event.preventDefault();
      if (await bind({ screens: [{ screenId, path: path.trim(), readySelector: ready.trim() }] })) close();
    }}>
      <label>原型画面<select value={screenId} onChange={event => select(event.target.value)}>
        {choices.map(row => <option key={row.id} value={row.id}>{row.name} · {row.viewport === 'phone' ? '手机' : '桌面'}{row.impl ? ' · 已绑定' : ''}</option>)}
      </select></label>
      <label>预览内地址<input value={path} onChange={event => setPath(event.target.value)} placeholder="/页面?参数=值" maxLength={1200} required /></label>
      <label>就绪选择器<input value={ready} onChange={event => setReady(event.target.value)} maxLength={300} placeholder="#当前画面" required /></label>
      <footer><button className="ep-button" type="button" onClick={close} disabled={busy}>取消</button>
        <button className="ep-button ep-button--primary" disabled={busy}>保存定位</button></footer>
    </form>
  </DialogContent></Dialog>;
}

const questionKinds = {
  smoke: ['冒烟', '页面能打开，主要内容看得到。'],
  flow: ['流程', '按步骤走完一件事，结果对不对。'],
  regress: ['历史易错', '以前坏过的地方，每一版都再查一次。'],
} as const;
type QuestionKind = keyof typeof questionKinds;
type QuestionOperation = 'open' | 'click' | 'scene';
const questionKindIds = Object.keys(questionKinds) as QuestionKind[];

function AddDesignQuestion({ entry, version, method, busy, record, close }: {
  entry: DesignEntry; version: DesignVersion; method: string; busy: boolean;
  record: (fields: Record<string, unknown>) => Promise<boolean>; close: () => void;
}) {
  const rules = version.acceptance.filter(rule => version.screens.some(screen => !rule.screenId || rule.screenId === screen.id));
  const covered = new Set(entry.versionQuestions?.[version.version]?.flatMap(question => question.ruleIds ?? []));
  const initial = rules.find(rule => !covered.has(rule.id)) ?? rules[0];
  const [ruleId, setRuleId] = useState(initial?.id ?? '');
  const [screenId, setScreenId] = useState(initial?.screenId ?? version.screens[0]?.id ?? '');
  const [kind, setKind] = useState(questionKindIds.find(id => id === method) ?? 'flow');
  const willEnableKind = !designActiveQuestionWays(entry, version).some(way => way.id === kind);
  const [operation, setOperation] = useState<QuestionOperation>(initial?.interaction ? 'click' : 'open');
  const [sceneId, setSceneId] = useState('');
  const [buttons, setButtons] = useState(['']);
  const [expectedText, setExpected] = useState('');
  const [clipboard, setClipboard] = useState<{ prompt: string; copied: boolean }>();
  const rule = rules.find(row => row.id === ruleId);
  const screens = version.screens.filter(screen => !rule?.screenId || rule.screenId === screen.id);
  const screen = screens.find(row => row.id === screenId);
  const choices = version.handoffPlan?.cases.filter(row => row.screenId === screenId && row.ruleIds.includes(ruleId)) ?? [];
  const scene = operation === 'scene' ? choices.find(row => row.id === sceneId) : undefined;
  const expectation = designHandoffQuestionExpectation(scene?.steps.at(-1));
  const targets = buttons.map(label => label.trim()).filter(Boolean);
  const expected = expectedText.trim();
  const action = operation === 'click' ? targets.map(label => `点「${label}」`).join('，') || '点「……」'
    : operation === 'scene' ? scene?.title ?? '执行选定的交接场景' : '打开这一屏';
  const sentence = `在「${screen?.name ?? '……'}」，${action}，应该看到「${expected || '……'}」。`;
  const prompt = `/cds 给 ${entry.id} V${version.version} 的 ${ruleId} 加一项${questionKinds[kind][0]}检查：${sentence}先在设计稿上试查一遍，通过后登记。`;
  const ready = Boolean(rule && screen && expected && (operation === 'open' || (operation === 'click' ? targets.length : scene)));
  const resetInputs = (mode: QuestionOperation) => {
    setOperation(mode); setSceneId(''); setButtons(['']); setExpected('');
  };
  return <Dialog open onOpenChange={open => { if (!open && !busy) close(); }}>
    <DialogContent className="dw-modal dw-surface dc-add-question" data-design-panel="add-test">
      <DialogTitle>加一项检查</DialogTitle>
      <DialogDescription>选好三件事：在哪一屏，做什么，应该看到什么。不用写代码。</DialogDescription>
      {screen && rule ? <form onSubmit={async event => {
        event.preventDefault();
        if (!ready) return;
        const steps: DesignHandoffStep[] = operation === 'click' ? targets.map(label => ({
          action: 'click', selector: ':is(button, [role="button"]):text-is(' + JSON.stringify(label) + ')',
        })) : [];
        steps.push({ action: 'expect', check: 'text', selector: ':text-is(' + JSON.stringify(expected) + ')', equals: expected });
        if (await record({ method: kind, version: version.version, ruleId, screenId,
          ...(scene ? { scenarioId: scene.id } : { steps }), path: screen.impl ?? designDemoImplementationPath(screen) ?? '/design',
          title: (operation === 'open' ? `打开「${screen.name}」` : action).slice(0, 200), action, expected })) close();
      }}>
        <label>证明哪条要求<select name="rule" value={ruleId} disabled={busy} onChange={event => {
          const next = rules.find(row => row.id === event.target.value);
          if (!next) return;
          setRuleId(next.id); setScreenId(next.screenId ?? screenId);
          resetInputs(next.interaction ? 'click' : 'open');
        }}>{rules.map(row => <option key={row.id} value={row.id}>{row.id} {row.rule}{covered.has(row.id) ? '' : '（还没有检查项）'}</option>)}</select></label>
        <fieldset disabled={busy}><legend>属于哪一种</legend>
          <div className="dc-question-kinds">{questionKindIds.map(id => <label key={id} data-selected={kind === id || undefined}>
            <input type="radio" name="method" value={id} checked={kind === id} onChange={() => setKind(id)} />
            <strong>{questionKinds[id][0]}</strong><small>{questionKinds[id][1]}</small>
          </label>)}</div>
          {willEnableKind && <small>试查通过后将启用「{questionKinds[kind][0]}」，从下一轮开始查。</small>}
        </fieldset>
        <label>1. 在哪一屏<select name="screen" value={screenId} disabled={busy} onChange={event => {
          setScreenId(event.target.value); resetInputs(rule.interaction ? 'click' : 'open');
        }}>{screens.map(row => <option key={row.id} value={row.id}>{row.name}</option>)}</select></label>
        <fieldset disabled={busy}><legend>2. 做什么{!rule.interaction && <small>也可以只打开这一屏</small>}</legend>
          <div className="dc-question-step"><select aria-label="动作" value={operation}
            onChange={event => resetInputs(event.target.value as QuestionOperation)}>
            {!rule.interaction && <option value="open">打开</option>}
            <option value="click">点</option>
            {choices.length > 0 && <option value="scene">用已有场景</option>}
          </select>
            {operation === 'scene' ? <select aria-label="交接场景" value={sceneId} onChange={event => {
              const next = choices.find(row => row.id === event.target.value);
              setSceneId(next?.id ?? ''); setExpected(designHandoffQuestionExpectation(next?.steps.at(-1))?.value ?? '');
            }}><option value="">选择交接场景</option>{choices.map(row => <option key={row.id} value={row.id}>{row.title}</option>)}</select>
              : <input aria-label="第 1 步点击的文字" value={operation === 'click' ? buttons[0] : ''} maxLength={90}
                disabled={operation === 'open'} placeholder={operation === 'open' ? '不做' : '照按钮上的字写'}
                onChange={event => setButtons([event.target.value, ...buttons.slice(1)])} />}
          </div>
          {operation === 'click' && buttons.slice(1).map((label, index) => <div className="dc-question-step" key={index}>
            <input aria-label={`第 ${index + 2} 步点击的文字`} value={label} maxLength={90} placeholder="照按钮上的字写"
              onChange={event => setButtons(buttons.map((value, i) => i === index + 1 ? event.target.value : value))} />
            <button type="button" className="ep-link" onClick={() => setButtons(buttons.filter((_, i) => i !== index + 1))}>移除</button>
          </div>)}
          {operation !== 'scene' && buttons.length < 7 && <button type="button" className="ep-link" data-action="test-step"
            onClick={() => operation === 'open' ? setOperation('click') : setButtons([...buttons, ''])}>再加一步</button>}
        </fieldset>
        <fieldset disabled={busy}><legend>3. 应该看到什么</legend>
          <div className="dc-question-step"><span>{scene ? '场景预期' : '出现这些字'}</span>
            <textarea aria-label="预期出现的文字" name="expected" rows={1} value={expectedText} maxLength={scene ? 1000 : 140}
              readOnly={Boolean(scene && !expectation?.editable)} placeholder="照页面上的字写" onChange={event => setExpected(event.target.value)} />
          </div>
        </fieldset>
        <p className="dc-question-sentence" aria-live="polite"><small>读一遍</small><span>{sentence}</span></p>
        <footer>
          <button type="button" className="ep-link dc-question-copy" disabled={busy} onClick={async () => {
            try { await copyTextToClipboard(prompt); setClipboard({ prompt, copied: true }); }
            catch { setClipboard({ prompt, copied: false }); }
          }}><Copy aria-hidden />{clipboard?.prompt !== prompt ? '复制成一句话，让智能体加'
            : clipboard.copied ? '已复制，发给智能体就行' : '复制失败，重试'}</button>
          <button type="button" className="ep-button" disabled={busy} onClick={close}>取消</button>
          <button type="submit" className="ep-button ep-button--primary" disabled={busy || !ready} data-action="question-save"
            title="试查通过后，从下一轮开始查">
            {busy ? '正在试查' : '加上，先在设计稿上查一遍'}</button>
        </footer>
      </form> : <p>登记画面和验收项后就能列检查项。</p>}
    </DialogContent>
  </Dialog>;
}

export function DesignAcceptancePanel({ entry, version, busy, canWrite, canReview, canSign, command, onSetBaseline, onPreviewStale, requirement, onOpen, onOpenPrototype, installedAcceptance, actorId, projectWays }: {
  entry: DesignEntry; version: DesignVersion; busy: boolean; canWrite: boolean; canReview: boolean; canSign: boolean;
  command: DesignCommand; onSetBaseline?: () => void; onPreviewStale: () => void;
  requirement?: DesignRequirement; onOpen?: OpenAcceptance; onOpenPrototype?: () => void; installedAcceptance?: boolean; actorId?: string;
  projectWays?: DesignQuestionWay[];
}) {
  const [params, setParams] = useSearchParams();
  const runId = params.get('run');
  const selectRun = (id: string) => setParams(former => {
    const next = new URLSearchParams(former);
    if (id) next.set('run', id);
    else next.delete('run');
    return next;
  });
  const [pr, setPr] = useState(String(entry.pullRequest ?? ''));
  const [selection, setSelection] = useState<{ runId: string; cell: DesignCell }>();
  const [binding, setBinding] = useState(false);
  const [disableReason, setDisableReason] = useState('');
  const [addQuestion, askQuestion] = useState<string>();
  const [previewRevision, refreshPreview] = useState(0);
  const runs = entry.runs.filter(row => row.version === version.version);
  const run = runs.find(row => row.id === runId) ?? runs.at(-1);
  const [taskRevision, refreshTask] = useState(0);
  const snapshot = !canWrite && recordSnapshot(entry, version.version, run);
  const taskRead = usePlanningRead<{ task: AcceptanceTask }>(!snapshot && run?.taskId ? '/api/acceptance/tasks/' + encodeURIComponent(run.taskId) : null, taskRevision);
  // 轮询中 usePlanningRead 保留同一路径的数据。收到空回执或另一轮时不能沿用旧判定。
  const liveTask = taskRead.data?.task;
  const sameRound = liveTask && run && matchesDesignTask(liveTask, entry, run);
  const task = sameRound && Array.isArray(liveTask.cases) && liveTask.cases.length && liveTask.results && liveTask.summary
    && liveTask.cases.every(row => row?.assertions?.length && Array.isArray(row.steps)) ? liveTask : undefined;
  const taskRunning = Boolean(task?.replay && !task.replay.finishedAt);
  const refreshedTask = useRef('');
  useEffect(() => {
    const key = task?.replay?.finishedAt && task.id + '/' + task.replay.finishedAt;
    if (key && refreshedTask.current !== key) {
      refreshedTask.current = key;
      onPreviewStale();
    }
  }, [task?.id, task?.replay?.finishedAt, onPreviewStale]);
  useEffect(() => {
    if (snapshot || !run?.taskId || run.signed) return;
    const refresh = () => { if (document.visibilityState === 'visible') refreshTask(value => value + 1); };
    window.addEventListener('focus', refresh);
    const timer = window.setInterval(refresh, taskRunning ? 3000 : 10_000);
    return () => { window.removeEventListener('focus', refresh); window.clearInterval(timer); };
  }, [run?.taskId, run?.signed, taskRunning, snapshot]);
  const selected = selection?.runId === run?.id ? selection?.cell : undefined;
  const setSelected = (cell?: DesignCell) => setSelection(cell && run ? { runId: run.id, cell } : undefined);
  const installed = run?.target === 'installed';
  const [source, chooseSource] = useState(installedAcceptance && (installed || !entry.pullRequest) ? 'installed' : 'preview');
  const targetInstalled = installedAcceptance && source === 'installed';
  const installedPath = `${designPath(entry.projectId)}/installed`;
  const previewPath = run ? (installed ? installedPath : `${planningPath(entry.projectId)}/preview/${run.pullRequest}`)
    : targetInstalled ? installedPath : null;
  const preview = usePlanningRead<{ projectId: string; commit?: string; url?: string }>(previewPath, previewRevision);
  const previewKey = previewPath ? (run?.id ?? 'start') + '\n' + previewPath : undefined;
  const settledPreview = useRef<{ key: string; data: typeof preview.data }>();
  useEffect(() => {
    if (previewKey && !preview.loading) settledPreview.current = { key: previewKey, data: preview.data };
  }, [previewKey, preview.loading, preview.data]);
  const cachedPreview = settledPreview.current?.key === previewKey ? settledPreview.current : undefined;
  const previewReady = !preview.loading || Boolean(cachedPreview);
  const previewData = preview.loading ? cachedPreview?.data : preview.data;
  const startCommit = !run && targetInstalled ? previewData?.commit : undefined;
  useEffect(() => {
    if (!previewPath) return;
    const refresh = () => { if (document.visibilityState === 'visible') refreshPreview(value => value + 1); };
    window.addEventListener('focus', refresh);
    const timer = window.setInterval(refresh, 30_000);
    return () => {
      window.removeEventListener('focus', refresh);
      window.clearInterval(timer);
    };
  }, [previewPath]);
  const items = version.acceptance;
  const applicableItems = items.filter(item => designRuleApplicable(version, item, entry, run));
  const applicableIds = new Set(applicableItems.map(item => item.id));
  const cells = run?.cells.filter(cell => applicableIds.has(cell.itemId)) ?? [];
  const failures = applicableItems.filter(item => cells.some(cell => cell.itemId === item.id && cell.status === 'failed'));
  const pending = cells.filter(cell => (cell.status === 'missing' || cell.status === 'unverified') && !cell.debtId);
  const counts = [
    ['通过', cells.filter(cell => cell.status === 'passed').length],
    ['不通过', cells.filter(cell => cell.status === 'failed').length],
    ['待补证据', pending.length],
    ['已记债', new Set(cells.flatMap(cell => cell.debtId ? [cell.debtId] : [])).size],
  ] as const;
  const allMethods = designMethodsState(version, run, entry);
  const methodData = designMethodPlanEnabled(version) ? allMethods : undefined;
  const objective = methodData?.objective === true;
  const structuredOverview = Boolean(methodData || version.goals?.length);
  const programRequired = designProgramEvidenceRequired(version);
  const proof = designProgramStatus(version, run);
  const activeMethod = allMethods.displayMethods.find(method => method.id === params.get('check'));
  const methodOpen = activeMethod?.status !== 'not_applicable' && activeMethod?.status !== 'disabled';
  const requestedCheck = params.get('check');
  const fallbackComparison = !methodData && version.screens.length > 0;
  const check: AcceptanceCheck = requestedCheck === 'rules' && items.length ? 'rules' : activeMethod?.id ?? 'overview';
  const video = version.videos?.find(item => item.page === 'accept');
  const generateDemo = programRequired || (objective && !video && Boolean(version.goals?.length));
  const animation = generateDemo && methodData
    ? videoChapters(methodData.methods.map(method => ({ key: method.id, name: method.name }))) : [];
  const hasDemo = Boolean(video || animation.length);
  const go = (next: string) => setParams(former => {
    const value = new URLSearchParams(former);
    if (next === 'overview') value.delete('check');
    else value.set('check', next);
    if (value.get('panel') === 'add-way') value.delete('panel');
    if (next !== check) {
      value.delete('demo');
      value.delete('compare-screen');
      if (value.get('panel') === 'disable-method') value.delete('panel');
    }
    return value;
  });
  const toggleDemo = (show: boolean) => setParams(former => {
    const value = new URLSearchParams(former);
    if (show && activeMethod) value.set('demo', activeMethod.id);
    else value.delete('demo');
    return value;
  }, { replace: !show });
  const showOverview = check === 'overview';
  const showRules = check === 'rules' || (!methodData && check === 'overview') || check === 'mece' && methodOpen;
  const comparisonSkipped = methodData?.methods.some(method => method.id === 'compare' && (method.status === 'not_applicable' || method.status === 'disabled'));
  const visualOnly = comparisonSkipped === true && check === 'visual' && methodOpen;
  const showComparison = version.screens.length > 0 && (fallbackComparison && (showOverview || check === 'compare') || visualOnly || check === 'compare' && (methodOpen || programRequired));
  const blockers = methodData?.blockers ?? [];
  const requiresVisual = programRequired || !methodData && designVisualRequired(version, run);
  const visualRemaining = requiresVisual && run && !run.signed ? designVisualSummary(version, run).remaining : 0;
  const recordedState = run?.verdict ?? 'needs_evidence';
  const state = run?.signed ? recordedState
    : blockers.some(method => method.status === 'failed') ? 'failed'
      : blockers.length && recordedState !== 'failed' ? 'needs_evidence' : recordedState;
  const activeCommit = previewData?.projectId === entry.projectId ? previewData.commit : undefined;
  const linkedChanged = !!run && !installed && run.pullRequest !== entry.pullRequest;
  const locationChanged = !!run && previewData?.projectId === entry.projectId && Boolean(previewData.url && previewData.url !== run.previewUrl);
  const stale = !!run && (linkedChanged || locationChanged || (!!activeCommit && activeCommit !== run.commit));
  const staleSignature = stale && !!run && entry.currentSignoffRunId === run.id;
  useEffect(() => { if (staleSignature) onPreviewStale(); }, [staleSignature, onPreviewStale]);
  const isBaseline = entry.frozen === version.version;
  const questionVersion = Boolean(run?.taskId || !run && (designQuestionPlanEnabled(version)
    || !version.goals?.length && (!version.acceptancePlan || programRequired)));
  const canSetMethods = objective && (questionVersion ? canWrite : canReview) && isBaseline && !run?.signed;
  const setDisablePanel = (open: boolean) => {
    setDisableReason('');
    setParams(former => {
      const value = new URLSearchParams(former);
      if (open) value.set('panel', 'disable-method');
      else value.delete('panel');
      return value;
    }, { replace: !open });
  };
  const methodToDisable = params.get('panel') === 'disable-method' && canSetMethods && methodOpen ? activeMethod : undefined;
  const upgradeMatched = entry.upgrade?.status !== 'active' || (entry.upgrade.targetVersion === version.version && run?.upgradeId === entry.upgrade.id);
  const latestRun = run?.id === entry.runs.at(-1)?.id;
  const activeRun = !!run && !run.signed && isBaseline && latestRun && upgradeMatched && !stale && activeCommit === run.commit && previewReady;
  const evidenceWritable = canWrite && activeRun && !programRequired;
  const signable = activeRun && (run.taskId ? task?.summary.gate === 'pass'
      && (!programRequired || !proof.invalid && proof.reviewed === proof.captured)
    : !visualRemaining && !blockers.length
      && (!programRequired || !proof.invalid && proof.total > 0 && proof.reviewed === proof.total && state === 'passed')
      && (state === 'passed' || state === 'conditional'));
  const send = (action: string, fields: Record<string, unknown>) => command(action, { designId: entry.id, ...fields });
  const sendEvidence = (action: string, fields: Record<string, unknown>) => run
    ? send(action, { runId: run.id, commit: run.commit, ...fields }) : Promise.resolve(false);
  const start = async (scope?: 'all' | 'changed') => {
    if (scope && !run && targetInstalled && !startCommit) return;
    const started = await send('acceptance.start', { version: version.version, ...(scope ? { scope } : {}),
      ...(scope && startCommit ? { commit: startCommit } : {}),
      ...(targetInstalled ? { target: 'installed' } : { pullRequest: Number(pr) }) });
    if (started) selectRun('');
    if (started || startCommit) refreshPreview(value => value + 1);
  };
  const sign = async () => {
    if (run && !(await send('acceptance.sign', { runId: run.id }))) refreshPreview(value => value + 1);
  };
  const allBindingsRequired = requiresVisual || methodData?.required.some(method => method.id === 'compare' || method.id === 'visual');
  const workDone = !!run && (state === 'passed' || state === 'conditional') && !visualRemaining && !blockers.length;
  const bound = version.screens.filter(screen => screen.impl).length;
  const demoReady = programRequired ? version.screens.filter(screen => !screen.impl && designDemoImplementationPath(screen)).length : 0;
  const located = bound + demoReady;
  const bindingSummary = `${bound}/${version.screens.length} 个真实入口已绑定${demoReady ? `，${demoReady} 个可用演示数据进入` : ''}`;
  const latestEvidence = runs.at(-1)?.programEvidence;
  const bindingChoices = runs.length ? version.screens.filter(screen => !screen.impl
    && !designVisualSlots(screen).some(slot => latestEvidence?.[designVisualKey(screen.id, slot)])) : version.screens;
  const canBindMissing = (requiresVisual || methodData) && runs.length > 0 && !runs.some(row => row.signed) && bindingChoices.length > 0;
  const externalVisualBackfill = designExternalAppVisualBackfillAllowed(version);
  const visualWritable = (evidenceWritable || (canWrite && activeRun && externalVisualBackfill))
    && isBaseline && run?.id === entry.runs.at(-1)?.id;
  const verdictWord = linkedChanged ? '针对旧 PR' : locationChanged ? '针对旧预览' : stale ? '针对旧提交' : run?.signed ? '已签收' : run ? verdictNames[state] : '还没开始';
  const lead = linkedChanged ? '关联的 PR 已经换了，这次结果只针对旧 PR。请对当前 PR 重新运行。'
    : locationChanged ? '预览地址已经变化，这次证据对应原预览。请重新运行。'
    : stale ? `预览已经更新到 ${activeCommit?.slice(0, 8)}，这次结果只针对旧提交。请重新运行。`
    : run?.signed ? `已按 V${version.version} 签收（${designDate(run.signed.at)}）。`
    : !isBaseline ? `正式验收使用登记的实施基线${entry.frozen === undefined ? '。当前尚未定稿。' : ` V${entry.frozen}。当前查看 V${version.version}。`}`
    : run && blockers.length ? `还有 ${blockers.length} 个已启用的验收手段待通过。`
    : visualRemaining ? `还有 ${visualRemaining} 行逐画面对照待处理。`
    : run && state === 'conditional' ? '已有附条件的验收结果。可查看关联债务。'
    : run ? (failures.length || pending.length ? `还差 ${[failures.length ? `${failures.length} 项要修` : '', pending.length ? `${pending.length} 处待补证据` : ''].filter(Boolean).join('、')}。`
      : state === 'passed' ? '所有验收项已通过。' : '还需补齐验收证据。')
    : `尚无真实页面验收证据。${installedAcceptance ? '可选择主用 CDS 运行验收。' : '用关联 PR 的预览运行验收。'}`;
  const pendingGroups = structuredOverview ? groupEvidence(pending) : [];
  const pendingText = [...new Set(pending.map(cell => cell.itemId))].length;
  const methodProgress = blockers.map(method => `${method.name}${method.progress?.total ? ` ${method.progress.done}/${method.progress.total}` : ''}`);
  type Step = { key: string; title: string; detail: string; done: boolean; action?: JSX.Element };
  const steps: Step[] = [
    { key: 'baseline', title: '定为实施基线', done: isBaseline,
      detail: isBaseline ? `V${version.version} 是实施基线` : entry.frozen === undefined
        ? '请有权评审人选择正式对照稿。' : `登记基线 V${entry.frozen}，当前查看 V${version.version}。`,
      action: !isBaseline && onSetBaseline ? <button type="button" className="ep-button" onClick={onSetBaseline}>定为实施基线</button>
        : !isBaseline && entry.frozen !== undefined ? <Link className="ep-button" to={`/design?${new URLSearchParams({ project: entry.projectId, design: entry.id, version: String(entry.frozen), tab: 'accept' })}`}>打开基线 V{entry.frozen} 的验收</Link> : undefined },
    { key: 'bind', title: '绑定实现画面', done: located === version.screens.length || !allBindingsRequired && (!items.length || located > 0 || runs.length > 0),
      detail: programRequired ? bindingSummary : canBindMissing ? `${bound}/${version.screens.length} 个画面已绑定；可以补充未绑定的画面`
        : runs.length && bound < version.screens.length ? `${bound}/${version.screens.length} 个画面已绑定；运行后不能再改，没绑的画面会缺证据` : `${bound}/${version.screens.length} 个画面已绑定预览内地址；实拍时进入该画面的目标状态`,
      action: canReview && !!version.screens.length && (!runs.length || canBindMissing) ? <button className="ep-button" type="button" onClick={() => setBinding(true)}>绑定实现画面</button> : undefined },
    { key: 'run', title: run ? '重新运行验收' : '运行验收', done: !!run && !stale && upgradeMatched,
      detail: run ? `${installed ? '主用 CDS' : `PR #${run.pullRequest}`} · 提交 ${run.commit.slice(0, 8)} · ${designDate(run.createdAt)}`
        : targetInstalled ? '使用主用正在服务的 CDS 提交记录实拍与结果' : '填写关联 PR 编号，用它的预览逐条实拍',
      action: canWrite ? <form className="dw-row" onSubmit={event => { event.preventDefault(); void start(); }}>
        {installedAcceptance && <select aria-label="验收环境" value={source} onChange={event => chooseSource(event.target.value)}>
          <option value="installed">主用 CDS</option><option value="preview">PR 预览</option></select>}
        {!targetInstalled && <input aria-label="关联 PR 编号" placeholder="PR 编号" type="number" min={1} required value={pr} onChange={event => setPr(event.target.value)} />}
        <button className="ep-button" disabled={busy || !isBaseline || !items.length && !methodData}><RefreshCw />{run ? '重新运行' : '运行验收'}</button>
      </form> : undefined },
    { key: 'fix', title: '修问题、补证据', done: workDone,
      detail: workDone ? state === 'conditional' ? '有条件通过，相关问题已记债' : '验收证据已齐'
        : run && blockers.length ? blockers.map(method => method.name).join('、') + '待通过'
        : visualRemaining ? `逐画面对照还有 ${visualRemaining} 行待处理`
        : run && state === 'conditional' ? '已有附条件的验收结果。可查看关联债务。'
    : run ? (failures.length || pending.length ? `${failures.length} 项要修，${pending.length} 处待补证据` : '还有证据待补') : '运行后才知道' },
    { key: 'sign', title: '签收', done: !!run?.signed,
      detail: run?.signed ? `签收于 ${designDate(run.signed.at)}`
        : objective && (pending.length || failures.length || methodProgress.length) ? `还差 ${[
          failures.length ? `修 ${failures.length} 项` : '', pending.length ? `补 ${pending.length} 处证据` : '', ...methodProgress,
        ].filter(Boolean).join('、')}`
        : methodData ? '所有适用手段通过，稿件验收项达到签收条件后可签收'
          : requiresVisual ? '稿件验收项达到签收条件，逐画面对照通过后签收' : '全部通过或有条件通过后签收',
      action: canSign ? <button className="ep-button" type="button" disabled={busy || !signable} onClick={() => void sign()}><Check />签收</button> : undefined },
  ];
  const current = steps.findIndex(step => !step.done);
  const statusOf = (itemId: string): RuleStatus => {
    const evidence = cells.filter(cell => cell.itemId === itemId);
    const slots = items.find(item => item.id === itemId)?.slots ?? [];
    if (evidence.some(cell => cell.status === 'failed')) return 'failed';
    if (evidence.some(cell => (cell.status === 'missing' || cell.status === 'unverified') && !cell.debtId)) return 'missing';
    if (slots.length && slots.every(slot => evidence.some(cell => cell.slot === slot && cell.status === 'passed'))) return 'passed';
    if (evidence.some(cell => cell.debtId)) return 'debt';
    return 'unverified';
  };
  const goalStatus = { elsewhere: '在别处', failed: '未达成', passed: '已达成', missing: '待证据' };
  const goalRows = (version.goals ?? []).map(goal => {
    const status = goal.items.map(statusOf);
    const state: keyof typeof goalStatus = !status.length ? 'elsewhere' : status.includes('failed') ? 'failed'
      : status.every(value => value === 'passed') ? 'passed' : 'missing';
    return { ...goal, state };
  });
  const handoff = version.delivery?.files.find(file => file.path === '交接清单.md');
  const groups = ([['failed', '不通过'], ['missing', '待补证据'], ['debt', '已记债'], ['unverified', '未验证'], ['passed', '通过'], ['excluded', '本次不适用']] as const)
    .map(([key, label]) => [key, label, items.filter(item => applicableIds.has(item.id) ? statusOf(item.id) === key : key === 'excluded')] as const).filter(([, , list]) => list.length);
  const selfChecks = designCheckRows(version);
  const selfFailed = selfChecks.filter(row => row.status !== '通过');
  const origins = new Map<string, typeof version.screens>();
  for (const screen of version.screens) { const key = `${screen.viewport}:${screen.route}`; origins.set(key, [...(origins.get(key) ?? []), screen]); }
  const shared = [...origins.values()].filter(list => list.length > 1);
  const visualNumber = Number(showComparison && !methodData);
  const issueNumber = structuredOverview ? 6 + Number(hasDemo) : 3 + visualNumber;
  const ruleNumber = objective ? 4 : methodData ? 3 : issueNumber + Number(failures.length > 0) + Number(pending.length > 0);
  const moreNumber = methodData ? issueNumber + Number(failures.length > 0) + Number(pending.length > 0) : ruleNumber + 1;
  const overall: DesignMethodStatus = !run ? 'notrun' : stale ? 'missing'
    : state === 'failed' ? 'failed' : state === 'needs_evidence' ? 'missing' : 'passed';
  const jump = (anchor: string) => document.getElementById(anchor)?.scrollIntoView({ block: 'start' });
  const previewBlocked = !!run && !run.signed && !stale && previewReady && !activeCommit;
  const blockingFailure = failures.filter(rule => rule.priority === 'high' || cells.some(cell => cell.itemId === rule.id && cell.status === 'failed' && !cell.debtId));
  const gaps = structuredOverview && showOverview ? needTrace(entry, version, requirement, run) : undefined;
  type Cause = Parameters<typeof EvidenceCauses>[0]['causes'][number];
  const causes: Cause[] = [];
  if (structuredOverview && showOverview && !run?.signed) {
    if (run && (stale || previewBlocked || !upgradeMatched || programRequired && proof.invalid)) causes.push({ key: 'preview', tone: 'block', who: '实现方',
      title: programRequired && proof.invalidProvenance ? '图证来源核对失败，本次作废'
        : programRequired && proof.invalid ? '独立复验有差异，本次作废' : linkedChanged ? '关联的 PR 已变更' : locationChanged ? '预览地址已变更' : stale ? `预览已更新到 ${activeCommit?.slice(0, 8)}`
        : previewBlocked ? '预览提交没核对上' : '运行早于当前升级目标',
      affected: items.length, effect: '暂停本轮补证据和签收',
      detail: `当前运行的证据和签收暂不可用${pending.length ? `，挡住 ${pending.length} 处待补证据` : ''}。`,
      action: previewBlocked ? <a className="ep-button" href={run.previewUrl} target="_blank" rel="noreferrer">打开真实预览</a>
        : <button className="ep-button" type="button" onClick={() => jump('dw-ac-steps')}>重新运行</button> });
    else if (!isBaseline) causes.push({ key: 'baseline', tone: 'block', title: '当前稿件未定为实施基线', who: '项目评审人',
      affected: items.length, effect: '等待锁定实施版本',
      detail: '选定要验收的实施目标后，才能运行并签收这一版。', action: <button className="ep-button" type="button" onClick={() => jump('dw-ac-steps')}>看实施基线</button> });
    else if (!run) causes.push({ key: 'start', tone: 'block', title: '还没有真实预览的验收运行', who: '实现方',
      affected: items.length, effect: '建好运行后才能取证',
      detail: bindingSummary + '。运行验收时会锁定提交。',
      action: <button className="ep-button" type="button" onClick={() => jump('dw-ac-steps')}>{located < version.screens.length ? '绑定实现画面' : '开始运行'}</button> });
    if (blockingFailure.length) causes.push({ key: 'fail', tone: 'fail', title: '有验收项不通过', who: '实现方',
      affected: blockingFailure.length, effect: '阻止签收',
      detail: `${blockingFailure.map(rule => rule.id).join('、')}${acceptanceImpact(blockingFailure, version) ? ` · 影响 ${acceptanceImpact(blockingFailure, version)}` : ''}`,
      action: <button className="ep-button" type="button" onClick={() => jump('dw-ac-fix')}>看不通过的项</button> });
    for (const category of ['evidence', 'demo', 'conflict']) {
      const group = pendingGroups.find(([key]) => key === category)?.[1];
      if (!group?.length) continue;
      const total = new Set(group.map(cell => cell.itemId)).size;
      const title = category === 'demo' ? '需要演示数据'
        : category === 'conflict' ? '验收规则冲突' : '缺少实拍或对照';
      const label = category === 'demo' ? '用演示数据截' : category === 'conflict' ? '看冲突' : '补证据';
      causes.push({ key: category, tone: 'missing', title, who: category === 'conflict' ? '设计方' : '实现方',
        affected: total, effect: category === 'conflict' ? '暂时无法判定' : '缺少签收所需证据',
        detail: <ul>{group.map(cell => <li key={`${cell.itemId}/${cell.slot}`}>{cell.itemId} · {slotNames[cell.slot]} · {cell.actual}</li>)}</ul>,
        action: <button className="ep-button" type="button" onClick={() =>
          category === 'conflict' ? jump('dw-ac-evidence') : go('compare')}>{label}</button> });
    }
    if (blockers.length || gaps?.gaps || programRequired && run && proof.reviewed < proof.total) {
      const nextMethod = blockers[0];
      const missingReview = programRequired && proof.captured === proof.total && proof.reviewed < proof.total;
      causes.push({ key: 'methods', tone: 'open', who: missingReview || !nextMethod ? '设计方' : nextMethod.id === 'human' ? '评审人' : '实现方',
        title: missingReview ? '待设计方独立复验' : nextMethod ? '验收手段未完成' : '需求条款待关联',
        affected: missingReview ? proof.total - proof.reviewed : nextMethod ? blockers.length : gaps?.gaps ?? 0,
        unit: missingReview ? '图位' : nextMethod ? '个验收手段' : '条需求',
        effect: missingReview || nextMethod ? '阻止签收' : '需求覆盖暂不可核对',
        detail: [methodProgress.join(' · '), gaps?.gaps ? `${gaps.gaps} 条需求没有关联验收项` : ''].filter(Boolean).join(' · '),
        action: <button className="ep-button" type="button" onClick={() =>
          missingReview ? go('compare') : nextMethod ? go(nextMethod.id) : onOpen ? onOpen('need') : jump('dw-ac-steps')}>
          {missingReview ? '看复验清单' : nextMethod ? '做下一个手段' : '看需求'}</button> });
    }
  }
  const openPair = (screen: string, slot: string) => setParams(former => {
    const next = new URLSearchParams(former);
    next.set('check', 'compare');
    next.set('compare-screen', screen);
    next.set('compare-slot', slot);
    return next;
  });
  const questionView = objective && questionVersion;
  if (questionView && !params.get('compare-screen')) {
    const reason = taskRead.error || (liveTask && !sameRound
      ? '返回的检查项与本轮验收不一致。' : '未能读到本轮的完整检查项。');
    if (snapshot && run) {
      const returnToRecord = (proof: boolean) => setParams(former => {
        const next = new URLSearchParams(former);
        next.set('tab', 'log');
        for (const field of ['check', 'run', 'log', 'recordProof', 'thread']) next.delete(field);
        if (proof) next.set('recordProof', run.id);
        return next;
      }, { state: { recordPlan: run.id } });
      return <section className="dw-surface rt-snapshot" data-archived-round={run.id}>
        <small>V{run.version} · 历史快照 · {run.signed ? '已签收' : '未签收'}</small>
        <h2>这轮验收只保留了摘要和 {snapshot.pairs.length} 组图证</h2>
        <p>完整检查项和独立重拍图未收录。可查看同轮设计图和实拍，逐项判定请回到原稿查看。</p>
        <p>构建 <code>{run.commit.slice(0, 9)}</code> · {run.createdAt.slice(0, 10)}</p>
        <div>
          {snapshot.pairs.length > 0 && <button type="button" className="ep-button" data-snapshot-proof onClick={() => returnToRecord(true)}>查看同轮图证</button>}
          <button type="button" className="ep-button" data-back-plan onClick={() => returnToRecord(false)}>返回后续计划</button>
        </div>
      </section>;
    }
    const readNotice = run?.taskId && !task && (taskRead.loading
      ? <ContentLoading label="读取已锁定的检查项" variant="table" />
      : <p className="dw-dl-missing" role="alert">{reason} <button type="button" className="ep-link"
        onClick={() => refreshTask(value => value + 1)}>重试</button></p>);
    const sendQuestion = async (type: string, fields: Record<string, unknown>) => {
      if (!run) return false;
      const saved = await send(type, { runId: run.id, ...fields });
      if (saved) refreshTask(value => value + 1);
      return saved;
    };
    const availableWays = [...designQuestionWays, ...(projectWays ?? [])];
    const disableWay = params.get('panel') === 'disable-method' && canSetMethods
      ? (task?.ways ?? availableWays).find(way => way.id === requestedCheck) : undefined;
    const waiting = task?.cases.filter(item => (!task.results[item.caseId] || task.results[item.caseId].status === 'not-run')
      && (item.programCase || item.wayId === 'mece' || item.screenId && ['smoke', 'compare', 'visual'].includes(item.wayId ?? ''))) ?? [];
    return <>
      {(version.sourceAnchor || version.fidelityReport || requirement?.sourceAnchor) && (
        <DesignSourceFidelityPanel entry={entry} version={version} requirement={requirement} />
      )}
      <DesignQuestionView entry={entry} version={version} run={run} active={requestedCheck} busy={busy}
      readNotice={readNotice} lockedQuestions={task && run ? lockedDesignQuestions(task, entry, version, run) : undefined}
      availableWays={availableWays} lockedWays={task?.ways} round={task}
      startAllowed={canWrite && isBaseline && (targetInstalled ? Boolean(run || startCommit) : Number(pr) > 0)} changeMethod={go}
      openCompare={openPair} onStart={scope => void start(scope)} onPrepare={!isBaseline ? onSetBaseline : undefined}
      onEnable={canSetMethods ? method => send('acceptance.enable', { version: version.version, method }) : undefined}
      onDisable={canSetMethods ? () => setDisablePanel(true) : undefined}
      onReplay={canWrite && activeRun ? () => void sendQuestion('acceptance.answer', { items: waiting.map(item => item.caseId) }) : undefined}
      replayable={waiting.length} copyHandoff={canWrite && activeRun}
      onAddQuestion={canWrite && isBaseline ? askQuestion : undefined}
      showAdd={params.get('panel') === 'add-way'} onOpenAdd={open => setParams(former => {
        const next = new URLSearchParams(former);
        if (open) next.set('panel', 'add-way'); else if (next.get('panel') === 'add-way') next.delete('panel');
        return next;
      }, { replace: !open })}
      questionDetails={task && activeRun ? (item, editor) => <DesignQuestionActions item={item} actorId={actorId} editor={editor}
        canReview={canReview} canWrite={canWrite} busy={busy} send={sendQuestion}
        allowReask={actorId !== undefined && (task.startedBy === actorId || task.cases.find(row => row.caseId === item.id)?.owner === actorId)} /> : undefined}
      readiness={!isBaseline ? <p>{entry.frozen === undefined ? '先定好要实施哪一版。' : `现在实施 V${entry.frozen}，这页查看 V${version.version}。`}</p>
        : !canWrite ? <p>当前为只读。</p> : stale || previewBlocked ? <p role="status">{stale ? lead : '预览提交没核对上'}</p>
          : proof.invalid ? <p role="status">独立复验与本轮证据不一致，请开始新一轮</p>
          : taskRead.error ? <p role="status">{taskRead.error}</p>
            : task?.summary.gate === 'pass' && programRequired && proof.reviewed < proof.captured ? <p>等设计方独立复验 {proof.captured - proof.reviewed} 处</p> : undefined}
      verdict={run?.signed ? '已签收' : signable ? '可以签收' : '还不能签收'}
      actions={canSign && signable ? <button type="button" className="ep-button ep-button--primary" onClick={() => void sign()}>签收</button> : undefined}
      runDetails={run && <span>{installed ? '主用 CDS' : `PR #${run.pullRequest}`} · 提交 <code>{run.commit.slice(0, 8)}</code></span>}
      roundTarget={targetInstalled ? <p>查主站 {startCommit ? <code>{startCommit.slice(0, 7)}</code>
        : preview.loading ? '· 正在核对提交' : <>· 暂时无法核对提交 <button className="ep-link" type="button"
          onClick={() => refreshPreview(value => value + 1)}>重试</button></>}</p>
        : Number(pr) > 0 ? <p>查 PR #{Number(pr)} 的预览</p> : undefined}
      targetOptions={(!entry.pullRequest || installedAcceptance) && <div className="dc-target">
        {installedAcceptance && <select aria-label="查哪个环境" value={source} onChange={event => chooseSource(event.target.value)}>
          <option value="installed">主用 CDS</option><option value="preview">PR 预览</option></select>}
        {!targetInstalled && <label>PR 编号<input type="number" min={1} value={pr} onChange={event => setPr(event.target.value)} /></label>}
      </div>} />
      {!readNotice && disableWay && <Dialog open onOpenChange={open => { if (!open && !busy) setDisablePanel(false); }}>
        <DialogContent className="dw-modal dw-surface dw-disable-dialog">
          <DialogTitle>这一版不查「{disableWay.name}」</DialogTitle>
          <DialogDescription>{run?.taskId ? '这一轮的检查项已经锁定，下一轮开始不查。' : '确认后，这一版暂不查这一类。'}</DialogDescription>
          <form onSubmit={async event => {
            event.preventDefault();
            if (disableReason.trim() && await send('acceptance.disable', { version: version.version, method: disableWay.id, reason: disableReason.trim() })) {
              setDisablePanel(false);
              if (!run?.taskId) go('overview');
            }
          }}>
            <label>为什么不查<textarea value={disableReason} onChange={event => setDisableReason(event.target.value)} required rows={3} maxLength={1000} /></label>
            <footer><button type="button" className="ep-button" disabled={busy} onClick={() => setDisablePanel(false)}>取消</button>
              <button type="submit" className="ep-button ep-button--primary" data-action="confirm-disable" disabled={busy || !disableReason.trim()}>不查了</button></footer>
          </form>
        </DialogContent>
      </Dialog>}
      {addQuestion && <AddDesignQuestion entry={entry} version={version} method={addQuestion} busy={busy}
        close={() => askQuestion(undefined)} record={fields => send('acceptance.question', fields)} />}
    </>;
  }
  return <section className="dw-acceptance dw-ac" data-objective={objective || undefined}>
    <AcceptanceMethodTabs active={check} methods={allMethods.displayMethods}
      overall={overall} objective={objective} ruleCount={items.length} go={go} />
    <div id="dw-ac-method-panel" role="tabpanel" aria-labelledby={`dw-ac-tab-${check}`}>
    {!methodData && <p className="dw-dl-missing dw-acceptance-plan-missing" role="status"><strong>验收计划待配置</strong> · 可查看本版已有的规则和运行记录。在续版中补齐验收计划。</p>}
    <ol className="dw-dl-items dw-surface dw-ac-items">
      {activeMethod && animation.length > 0 && <li data-item="method-video">
        <DesignAcceptanceAnimation key={activeMethod.id} title={activeMethod.name} compact chapters={animation.filter(chapter => chapter.key === activeMethod.id)} /></li>}
      {activeMethod && !animation.length && video?.chapters.some(chapter => chapter.method === activeMethod.id) && <li data-item="method-video">
        <DesignAcceptanceVideo key={activeMethod.id} projectId={entry.projectId} video={video} method={activeMethod.id} /></li>}
      {activeMethod && (objective ? <ObjectiveMethodIntro key={activeMethod.id} method={activeMethod} canEnable={canSetMethods} busy={busy}
        demo={params.get('demo') === activeMethod.id} setDemo={toggleDemo}
        disable={canSetMethods && methodOpen ? () => setDisablePanel(true) : undefined}
        enable={() => void send('acceptance.enable', { version: version.version, method: activeMethod.id })} /> : <AcceptanceMethodIntro method={activeMethod} />)}
      {objective && methodData && check === 'mece' && methodOpen && <ObjectiveCoverage data={methodData} version={version}
        executable={canReview && canWrite && activeRun} send={sendEvidence} busy={busy} />}
      {check === 'regress' && methodOpen && <HistoricalAcceptance entry={entry} version={version} run={run} busy={busy}
        canRegister={objective && canWrite && isBaseline} executable={objective && evidenceWritable} command={command} send={sendEvidence} />}
      {activeMethod && methodOpen && check !== 'regress' && (!objective || check !== 'mece') && <AcceptanceMethodDetails
        method={activeMethod} data={allMethods} version={version} run={run} entry={entry} busy={busy} writable={Boolean(methodData) && evidenceWritable}
        onRule={setSelected} onDebt={itemId => { if (run) void send('acceptance.debt', { runId: run.id, itemId }); }}
        savedCompare={comparisonSkipped ? undefined : () => go('compare')} />}
      {showOverview && (version.sourceAnchor || version.fidelityReport || requirement?.sourceAnchor) && (
        <li data-item="source-fidelity">
          <DesignSourceFidelityPanel entry={entry} version={version} requirement={requirement} />
        </li>
      )}
      {showOverview && <li data-item="verdict"><h4><b>1</b>结论{structuredOverview && causes.length > 0 && <small>还不能签收的原因和处理入口</small>}</h4>
        {structuredOverview ? <div className="dw-ac-hero"><strong>{run?.signed ? '已签收' : signable ? '可以签收' : '暂不能签收'}</strong>
          {goalRows.length > 0 && <span>目标达成 {goalRows.filter(goal => goal.state === 'passed').length}/{goalRows.length}</span>}
          <span>验收项 {applicableItems.length}</span><span>通过 {applicableItems.filter(item => statusOf(item.id) === 'passed').length}</span>
          <span>不通过 {failures.length}</span><span>缺证据 {applicableItems.filter(item => ['missing', 'unverified'].includes(statusOf(item.id))).length}</span>
        </div> : <p className="dw-dl-lead-text"><span className="dw-status" data-state={stale ? 'needs_evidence' : run?.signed ? 'passed' : run ? state : 'draft'}>{verdictWord}</span> {lead}</p>}
        {structuredOverview && !goalRows.length && <EvidenceCauses causes={causes} />}
        <p className="dw-dl-factline">
          {programRequired && proof.total > 0 && <span>程序取证 {proof.captured}/{proof.total} · 复验一致 {proof.reviewed}/{proof.total}</span>}
          {!isBaseline && onSetBaseline && entry.frozen !== undefined &&
            <Link className="ep-link" to={`/design?${new URLSearchParams({ project: entry.projectId, design: entry.id, version: String(entry.frozen), tab: 'accept' })}`}>查看基线 V{entry.frozen} 的验收</Link>}
          {!structuredOverview && run && counts.filter(([, count]) => count > 0).map(([label, count]) => <span key={label} data-status={label}>{label} {count}</span>)}
          {run && <a className="ep-link" href={run.previewUrl} target="_blank" rel="noreferrer">打开真实预览</a>}
          {handoff && <Link className="ep-link" to={'/design?' + new URLSearchParams({ project: entry.projectId, design: entry.id,
            version: String(version.version), tab: 'delivery', part: 'files', file: handoff.id })}>查看交接清单</Link>}
          {runs.length > 1 && <select aria-label="查看历史运行" value={run?.id ?? ''} onChange={event => selectRun(event.target.value)}>
            {[...runs].reverse().map(row => <option key={row.id} value={row.id}>{row.commit.slice(0, 8)}{row.signed ? row.id === runs.at(-1)?.id ? ' · 已签收' : ' · 历史签收' : ' · ' + verdictNames[row.verdict]}</option>)}
          </select>}
        </p>
        {run && !run.signed && !stale && (!previewReady ? <ContentLoading label="核对当前预览提交" variant="inline" className="dw-dl-missing" />
          : !objective && !activeCommit ? <p className="dw-dl-missing" role="status">暂时无法核对当前预览提交，请确认预览已部署；核对上之前不能补证据、不能签收。</p> : null)}</li>}
      {showOverview && goalRows.length > 0 && <li data-item="goals"><h4>目标 → 验收项 → 结论</h4>
        <ol className="dw-ac-goals" aria-label="目标与验收结果">{goalRows.map(goal => <li key={goal.id} data-state={goal.state}>
          <div><strong>{goal.goal}</strong><small>{goal.doneWhen}</small></div>
          <span>{goal.items.length ? goal.items.map(id => <code className="dw-ac-goal-rule" data-state={statusOf(id)} key={id}>{id}</code>)
            : goal.where && /^DSN-[A-Z0-9]+$/.test(goal.where)
              ? <Link className="ep-link" to={'/design?' + new URLSearchParams({ project: entry.projectId, design: goal.where })}>{goal.where}</Link>
              : goal.where}</span>
          <span className="dw-status" data-state={goal.state}>{goalStatus[goal.state]}</span>
        </li>)}</ol>
      </li>}
      {showOverview && goalRows.length > 0 && causes.length > 0 && <li data-item="causes"><h4>为什么还不能签收</h4>
        <EvidenceCauses causes={causes} /></li>}
      {showOverview && structuredOverview && <AcceptanceTrace entry={entry} version={version} run={run} requirement={requirement} statusOf={statusOf}
        onOpen={onOpen} openRules={() => go('rules')} />}
      {showOverview && structuredOverview && <AcceptanceScreens version={version} statusOf={statusOf} onOpen={onOpen}
        thumbnailProject={hasDemo ? entry.projectId : undefined} />}
      {showOverview && <li data-item="methods"><h4>{methodData && <b>4</b>}验收手段<small>{objective ? '按执行顺序排列，已启用的在前' : '每种手段的状态及不适用理由'}</small></h4>
        {objective ? <ObjectiveMethodTable methods={allMethods.displayMethods} go={go} cards={hasDemo} />
          : <AcceptanceMethodOverview methods={allMethods.displayMethods} go={go} />}</li>}
      {showOverview && hasDemo && <li data-item="videos"><h4><b>5</b>验收方式演示</h4>
        {animation.length ? <DesignAcceptanceAnimation title="全部验收手段" chapters={animation} />
          : video && <DesignAcceptanceVideo projectId={entry.projectId} video={video} />}
        {animation.length > 0 && video && <a className="ep-link" href={designArtifact(entry.projectId, video.artifactId) + '?download=true'}>下载演示影片</a>}</li>}
      {showOverview && <li data-item="steps" id="dw-ac-steps"><h4><b>{structuredOverview ? 5 + Number(hasDemo) : 2}</b>下一步</h4>
        <ol className="dw-ac-steps">{steps.map((step, index) => <li key={step.key} data-state={step.done ? 'done' : index === current ? 'current' : 'later'}>
          <span className="dw-ac-step-mark">{step.done ? <Check /> : index + 1}</span>
          <div><strong>{step.title}</strong><small>{step.detail}</small>
            {step.key === 'bind' && !!version.screens.length && <details className="dw-ac-screens" open={(index === current && bound < version.screens.length) || undefined}><summary>画面和实现地址 {version.screens.length}</summary>
              <ul>{version.screens.map(screen => <li key={screen.id}><span><Link className="ep-link" to={`/design?${new URLSearchParams({ project: entry.projectId, design: entry.id, version: String(version.version), tab: 'preview', screen: screen.id })}`}>{screen.name}</Link><small> · {screen.viewport === 'phone' ? '手机' : '桌面'}</small></span>
                <code>{screen.route}</code><span>{screen.impl ? <code>{screen.impl}</code>
                  : <em>{programRequired && designDemoImplementationPath(screen) ? '演示数据场景' : '未绑定'}</em>}</span></li>)}</ul></details>}</div>
          {index === current && step.action ? <div className="dw-ac-step-action" data-primary>{step.action}</div>
            : step.done ? ((step.key === 'run' || step.key === 'bind' && bound < version.screens.length) && step.action
              ? <div className="dw-ac-step-action">{step.action}</div> : null)
            : current >= 0 && index > current && step.action ? <small className="dw-ac-step-wait">先完成第 {current + 1} 步</small> : null}
        </li>)}</ol></li>}
      {showComparison && <li data-item="screens"><h4><b>{objective && visualOnly ? 4 : objective || !methodData || visualOnly ? 3 : 2}</b>{visualOnly ? '逐画面实拍与检查' : '逐画面对照'}
        <small>{visualOnly ? '按画面记录实际截图和十项检查' : methodData ? '查看同条件的两张图和对照结论' : requiresVisual ? '缺实拍或缺证据的画面需补齐后签收' : '选择画面查看同条件下的两张截图'}</small></h4>
        <DesignVisualAcceptance key={version.version} entry={entry} version={version} run={run} busy={busy} writable={visualWritable}
          canGenerateReferences={canReview} onOpenPrototype={onOpenPrototype}
          program={programRequired && !externalVisualBackfill ? { capture: canWrite && activeRun && !proof.invalid,
            recheck: Boolean((version.publisher.id === actorId || canReview && entry.reviewers?.some(reviewer => reviewer.id === actorId))
              && activeRun && !proof.invalid), actor: actorId } : undefined}
          command={command} onRule={setSelected} visualOnly={visualOnly} />
      </li>}
      {showOverview && !!failures.length && <li data-item="fix" id="dw-ac-fix"><h4><b>{issueNumber}</b>要修的问题<small>{failures.length} 项 · 修复后重跑，或把普通问题记成债务</small></h4>
        <div className="dw-issues">{failures.map(item => {
          const unmatched = run!.cells.filter(cell => cell.itemId === item.id && cell.status !== 'passed');
          const cells = unmatched.filter(cell => cell.status === 'failed');
          const evidence = cells.find(cell => cell.imageId);
          const issue = run!.issues[item.id];
          const needsLink = issue && unmatched.some(cell => cell.debtId !== issue.id);
          return <article className="dw-issue dw-surface" key={item.id}>
            <button className="dw-issue-shot" type="button" aria-label={`查看 ${item.id} 证据`} disabled={!evidence} onClick={() => setSelected(evidence)}>
              {evidence?.imageId ? <img src={designArtifact(entry.projectId, evidence.imageId)} alt={item.rule} /> : '缺少截图'}
            </button>
            <div><small>{item.id} · {ruleModes[item.how]} · {item.priority === 'high' ? '高级别' : '普通'}</small>
              <h4>{item.rule}</h4>
              <div className="dw-row">{cells.map(cell => <span className="ep-badge" key={cell.slot}>{slotNames[cell.slot]}</span>)}</div>
              <dl className="dw-details"><dt>实测</dt><dd>{cells.map(cell => cell.actual).join(' · ')}</dd><dt>期望</dt><dd>{item.expected ?? item.rule}</dd>
                {objective && acceptanceImpact([item], version) && <><dt>影响</dt><dd>{acceptanceImpact([item], version)}</dd></>}</dl>
              <div className="dw-row">
                {canWrite && !run!.signed && <button className="ep-button" disabled={busy || !!issue && !issue.pending && !needsLink} type="button"
                  onClick={() => void send('acceptance.debt', { runId: run!.id, itemId: item.id })}>
                  <ScrollText />{issue ? issue.pending ? '核对待确认提案' : needsLink ? '重新关联债务' : '已记债' : '记成债务'}</button>}
                {issue && !issue.pending && <Link className="ep-link" to={`/engineering-planning?project=${encodeURIComponent(entry.projectId)}&view=debts&kind=debt&item=${encodeURIComponent(issue.id)}`}>{issue.id}</Link>}
                {evidence && <button className="ep-text-button" type="button" onClick={() => setSelected(evidence)}>看证据</button>}
              </div>
            </div>
          </article>;
        })}</div></li>}
      {showOverview && !!pending.length && <li data-item="evidence" id="dw-ac-evidence"><details open={!structuredOverview || undefined}>
        <summary>待补证据 · {pending.length} 处</summary><h4><b>{issueNumber + Number(failures.length > 0)}</b>待补证据
        <small>{pending.length} 处{objective ? ` · ${pendingText} 项验收` : ' · 上传实拍并写判断依据'}</small></h4>
        {(structuredOverview ? pendingGroups : [['', pending] as const]).map(([reason, group]) => <div className="dw-pending-group" key={reason}>
        {reason && <h5>{reason === 'demo' ? '要用演示数据' : reason === 'conflict' ? '规则冲突' : '缺实拍或对照'} <small>{group.length} 处</small></h5>}
        <div className="dw-pending">{group.map(cell => {
          const item = items.find(row => row.id === cell.itemId)!;
          return <div className="dw-pending-row" key={`${cell.itemId}-${cell.slot}`}><span className="dw-status" data-state="needs_evidence">{cellNames[cell.status]}</span>
            <div><strong><code>{item.id}</code> {item.rule}</strong><small>{slotNames[cell.slot]} · {cell.actual}</small></div>
            {evidenceWritable && <button type="button" className="ep-button" onClick={() => setSelected(cell)}>{item.how === 'human' ? '人工核对' : '补充证据'}</button>}
          </div>;
        })}</div></div>)}</details></li>}
      {showRules && <li data-item="rules" id="dw-ac-rules"><h4>{check !== 'rules' && <b>{ruleNumber}</b>}全部验收项
        <small>{items.length} 条 · 按状态分组</small></h4>
        {check === 'rules' && <p className="dw-dl-factline">{(Object.keys(ruleModes) as Array<keyof typeof ruleModes>).map(mode => {
          const count = items.filter(item => item.how === mode).length;
          return count > 0 ? <span key={mode}>{ruleModes[mode]} {count}</span> : null;
        })}</p>}
        {!items.length && <p className="dw-dl-missing">这版稿件未声明验收项。</p>}
        {groups.map(([key, label, list]) => <details key={key} className="dw-dl-rulegroup" open={check === 'rules' || key === 'failed' || key === 'missing' || undefined}>
          <summary><span className="dw-status" data-state={key === 'missing' ? 'needs_evidence' : key === 'unverified' ? 'draft' : key}>{label}</span> <small>{list.length}</small></summary>
          <ul className="dw-dl-rules">{list.map(item => <li key={item.id} data-rule={item.id}><code>{item.id}</code><span><strong>{item.rule}</strong>
            <small>{ruleModes[item.how]}{item.priority === 'high' ? ' · 高级别' : ''}{item.expected ? ` · 预期：${item.expected}` : ''}</small>
            <span className="dw-ac-slots">{designSlots.filter(slot => item.slots.includes(slot)).map(slot => {
              const cell = cells.find(value => value.itemId === item.id && value.slot === slot);
              return cell ? <button key={slot} type="button" className="dw-status" data-state={cell.status} onClick={() => setSelected(cell)}>{slotNames[slot]} · {cellNames[cell.status]}</button>
                : <span key={slot} className="dw-ac-slot">{slotNames[slot]}</span>;
            })}</span></span></li>)}</ul>
        </details>)}</li>}
      {showOverview && (shared.length > 0 || selfChecks.length > 0 || version.checks) && <li data-item="more"><h4><b>{moreNumber}</b>原型检查</h4>
        {!selfChecks.length && version.checks && <p className="dw-dl-factline">
          <span>作者自检{typeof version.checks.passed === 'number' && typeof version.checks.total === 'number'
            ? ` ${version.checks.passed}/${version.checks.total}` : ''}（未附明细）</span>
        </p>}
        {selfChecks.length > 0 && <details className="dw-dl-rulegroup"><summary>作者自检 <small>{selfChecks.length - selfFailed.length}/{selfChecks.length} 通过 · 作者发布时自己记录的，不是稿件状态</small></summary>
          <ul className="dw-dl-plain">{[...selfFailed, ...selfChecks.filter(row => row.status === '通过')].map((row, index) => <li key={`${row.id}/${index}`}>{row.name} <small>· {row.status}</small></li>)}</ul></details>}
        {shared.length > 0 && <details className="dw-dl-rulegroup"><summary>共用原型入口的画面 <small>{shared.length} 组</small></summary>
          <ul className="dw-dl-plain">{shared.map(items => <li key={items[0].id}>{items.map(screen => screen.name).join('、')} <code>{items[0].route}</code> · 在画布内切换状态</li>)}</ul></details>}</li>}
    </ol>
    </div>
    {binding && bindingChoices.length > 0 && <BindImplementation choices={bindingChoices} preferred={params.get('screen')} busy={busy}
      close={() => setBinding(false)} bind={fields => send('implementation.bind', { version: version.version, ...fields })} />}
    {methodToDisable && <Dialog open onOpenChange={open => { if (!open && !busy) setDisablePanel(false); }}>
      <DialogContent className="dw-modal dw-surface dw-disable-dialog">
        <DialogTitle>这一版不查「{methodToDisable.name}」</DialogTitle>
        <DialogDescription>{run?.taskId ? '这一轮的检查项已经锁定，下一轮开始不查。' : '核对不查的影响并填写理由。'}</DialogDescription>
        <ul className="dw-consequences" aria-label="停用影响">
          <li>该方式的 {methodToDisable.progress?.total ?? 0} 个检查条目暂不计入{run?.taskId ? '下一轮' : '本版'}验收。</li>
          <li>已有证据会保留，重新启用时恢复计入。</li>
          <li>记录停用理由、操作人和时间。</li>
        </ul>
        <form onSubmit={async event => {
          event.preventDefault();
          const reason = disableReason.trim();
          if (reason && await send('acceptance.disable', { version: version.version, method: methodToDisable.id, reason })) setDisablePanel(false);
        }}>
          <label>为什么不查<textarea value={disableReason} onChange={event => setDisableReason(event.target.value)} required rows={3} maxLength={1000} /></label>
          <footer><button type="button" className="ep-button" disabled={busy} onClick={() => setDisablePanel(false)}>取消</button>
            <button type="submit" className="ep-button ep-button--primary" data-action="confirm-disable" disabled={busy || !disableReason.trim()}>不查了</button></footer>
        </form>
      </DialogContent>
    </Dialog>}
    {run && selected && <DesignEvidenceDialog entry={entry} run={run} cell={selected} version={version} command={command}
      canWrite={evidenceWritable && applicableIds.has(selected.itemId)} canReview={canReview} busy={busy} close={() => setSelected(undefined)} />}
  </section>;
}

function DesignEvidenceDialog({ entry, run, cell, version, command, canWrite, canReview, busy, close }: {
  entry: DesignEntry; run: DesignRun; cell: DesignCell; version: DesignVersion; command: DesignCommand;
  canWrite: boolean; canReview: boolean; busy: boolean; close: () => void;
}) {
  const rule = version.acceptance.find(row => row.id === cell.itemId)!;
  const [actual, setActual] = useState(cell.imageId && cell.recordedBy ? cell.actual : '');
  const [file, setFile] = useState<File>();
  const [issue, setIssue] = useState('');
  const [uploading, setUploading] = useState(false);
  const [, theme] = cell.slot.split('-');
  const path = designAcceptanceTarget(version, rule, cell.slot)?.impl;
  const canSubmit = canWrite && !!path && !run.signed && (rule.how !== 'human' || canReview);
  const hasScreenshot = !!file || !!cell.imageId;
  const submit = async (status: 'passed' | 'failed') => {
    if (!hasScreenshot || !actual.trim() || !path) return;
    setUploading(true);
    setIssue('');
    try {
      let evidence: { image: string; measured: { width: number; height: number; path: string; theme: string } } | undefined;
      if (file) {
        if (file.type !== 'image/png' || file.size > 1.5 * 1024 * 1024) throw new Error('请提供 1.5 MiB 以内的 PNG 截图');
        const shot = await createImageBitmap(file);
        const { width, height } = shot;
        shot.close();
        const image = await new Promise<string>((resolve, reject) => {
          const reader = new FileReader();
          reader.onload = () => resolve(String(reader.result));
          reader.onerror = reject;
          reader.readAsDataURL(file);
        });
        evidence = { image, measured: { width, height, path, theme } };
      }
      if (await command('acceptance.record', { designId: entry.id, runId: run.id, commit: run.commit,
        cells: [{ itemId: cell.itemId, slot: cell.slot, status, actual: actual.trim(), ...evidence }] })) close();
    } catch (error) { setIssue(error instanceof Error ? error.message : '无法读取截图'); }
    finally { setUploading(false); }
  };
  return <Dialog open onOpenChange={open => { if (!open) close(); }}><DialogContent className="dw-modal dw-surface">
    <DialogTitle><FileCheck2 />{rule.id} · {slotNames[cell.slot]}</DialogTitle>
    <DialogDescription>{rule.rule}</DialogDescription>
    <p><strong>{cellNames[cell.status]}</strong> · {cell.actual}</p>
    {cell.imageId && <a href={designArtifact(entry.projectId, cell.imageId)} target="_blank" rel="noreferrer">
      <img className="dw-evidence-image" src={designArtifact(entry.projectId, cell.imageId)} alt={`${slotNames[cell.slot]}实拍`} /></a>}
    {cell.recordedBy && <p>判断人 {cell.recordedBy}</p>}
    {cell.debtId && <p>关联债务 {cell.debtId}</p>}
    {canSubmit && <form onSubmit={event => { event.preventDefault(); void submit('passed'); }}>
      <label>实测与判断依据<textarea value={actual} required maxLength={2000} onChange={event => setActual(event.target.value)} /></label>
      <label>{cell.imageId ? '替换真实页面截图' : '真实页面截图'}<input type="file" accept="image/png" required={!cell.imageId}
        onChange={event => setFile(event.target.files?.item(0) ?? undefined)} /></label>
      <p><code>{run.commit.slice(0, 8)}</code> · {path}</p>
      {issue && <p role="alert">{issue}</p>}
      <footer><button className="ep-button" type="button" disabled={busy || uploading || !hasScreenshot || !actual.trim()} onClick={() => void submit('failed')}>我看过，需要修正</button>
        <button className="ep-button ep-button--primary" type="submit" disabled={busy || uploading || !hasScreenshot || !actual.trim()}>我看过，通过</button></footer>
    </form>}
  </DialogContent></Dialog>;
}
