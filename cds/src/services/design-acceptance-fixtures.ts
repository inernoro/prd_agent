import type { AcceptanceCaseResult, AcceptanceTask } from '../acceptance-types.js';
import { designDemoImplementationPath, designSlots, type DesignFeedback, type DesignFeedbackTransition, type DesignRun, type DesignVersion, type DesignWorkspace } from '../shared/design-workspace.js';
import { designActiveQuestionWays, designQuestionCases, designQuestionWays, designQuestions, type DesignQuestion } from '../shared/design-questions.js';
import { designVisualKey } from '../shared/design-visual.js';
import { acceptanceSummary } from './acceptance-tasks.js';
import { designDigest } from './design-package.js';

export type DesignFixtureSnapshot = { responses: Array<[string, unknown]>; artifacts: Record<string, string>; now?: number };
const fixtureWorkspace = (snapshot: DesignFixtureSnapshot, project: string) =>
  snapshot.responses.find(([path]) => path === '/api/projects/' + project + '/design')?.[1] as DesignWorkspace | undefined;

// Archived record navigation must return to the exact task that supplied the snapshot.
export function archivedRecordRun(snapshot: DesignFixtureSnapshot, project: string, target: URL) {
  if (target.searchParams.get('tab') !== 'log' || target.searchParams.get('project') !== project) return;
  const entry = fixtureWorkspace(snapshot, project)?.designs?.find(row => row.id === target.searchParams.get('design'));
  const saved = (entry as { recordSnapshot?: Partial<DesignRun> & { designId?: string; projectId?: string; runId?: string } })?.recordSnapshot;
  if (!entry || !saved?.runId || !saved.taskId || !saved.commit || !saved.upgradeId ||
      saved.projectId !== entry.projectId || saved.designId !== entry.id ||
      saved.version !== Number(target.searchParams.get('version'))) return;
  return entry.runs.find(run => run.id === saved.runId && run.version === saved.version && run.taskId === saved.taskId &&
    run.commit === saved.commit && run.upgradeId === saved.upgradeId)?.id;
}

export function isRecordedDemoStep(snapshot: DesignFixtureSnapshot, target: URL, project: string, selector: string) {
  const action = /^\[data-action=(["'])(switch-upgrade|round-start)\1\](?::not\(\[disabled\]\))?$/.exec(selector)?.[2];
  if (!action) return false;
  const entry = fixtureWorkspace(snapshot, project)?.designs.find(row => row.id === target.searchParams.get('design'));
  const version = Number(target.searchParams.get('version'));
  if (!entry || version < 1 || entry.frozen !== version) return false;
  if (action === 'switch-upgrade') return entry.upgrade?.status === 'active' && entry.upgrade.targetVersion === version;
  return entry.runs.some(run => run.version === version && run.taskId);
}
type OldDemoResult = { state: string; image?: string; actual?: string; by?: string; at?: string;
  marks?: Array<{ x: number; y: number; w: number; h: number }>; judgedBy?: string; judgedAt?: string; from?: number };
type OldDemoRun = DesignRun & { checks?: Record<string, OldDemoResult>; scope?: 'all' | 'changed'; startedBy?: string;
  answerer?: string; versus?: Record<string, 'design' | 'last' | 'live'> };
type OldDemoVersion = DesignVersion & { tests?: Array<{ id: string; ruleId: string; screenId: string;
  method: string; steps?: Array<{ act: string; on: string; value?: string }>; expect: { see: string; value?: string } }> };
type OldDemoTestResult = { testId: string; version: number; where: string; result: string; actual?: string; at: string; by: string };
type OldDemoFeedback = Omit<DesignFeedback, 'turn'> & { turn?: { no?: number; since?: string; seat?: 'raiser' | 'handler' | 'confirmer';
  round?: number; started?: { by: DesignFeedback['author']; at: string } };
  moves?: Array<{ no: number; seat: 'raiser' | 'handler' | 'confirmer' | 'cds'; by?: DesignFeedback['author']; act: string;
    to?: 'raiser' | 'handler' | 'confirmer'; at: string }> };

function demoFeedback(row: OldDemoFeedback): DesignFeedback {
  if (row.turn?.no || !row.stage || !row.handler) return row as DesignFeedback;
  const moves: DesignFeedbackTransition[] = (row.moves ?? []).map(move => ({
    action: move.act.includes('退回') ? 'return' : move.act.includes('复验') ? 'verify'
      : move.act.includes('完结') ? 'confirm' : move.act.includes('交付') ? 'deliver' : 'assign',
    body: move.act, author: move.by ?? row.author, at: move.at, turn: move.no,
    ...(move.seat === 'cds' ? {} : { seat: move.seat }), next: move.to,
  }));
  return { ...row, turn: { no: (moves.at(-1)?.turn ?? 0) + 1, round: row.turn?.round ?? 0,
    seat: row.turn?.seat ?? (row.stage === 'review' ? row.confirmer || row.author.kind === 'person' ? 'confirmer' : 'raiser' : 'handler'),
    at: row.turn?.since ?? row.stageAt ?? row.createdAt, start: row.turn?.started },
    transitions: [...(row.transitions ?? []), ...moves] };
}

function demoAuthoredQuestions(version: OldDemoVersion): DesignQuestion[] {
  return (Array.isArray(version.tests) ? version.tests : []).flatMap(test => {
    const screen = version.screens.find(row => row.id === test.screenId);
    const rule = version.acceptance.find(row => row.id === test.ruleId);
    if (!screen || !rule || !test.expect || !['smoke', 'flow', 'regress'].includes(test.method)) return [];
    const { see, value } = test.expect;
    const expected = see === 'text' ? `应看到「${value}」` : see === 'absent' ? `看不到「${value}」`
      : see === 'disabled' ? `「${value}」不可用` : '页面放得下，无横向滚动';
    const steps = (test.steps ?? []).map(step => step.act === 'click' ? `点「${step.on}」` : `在「${step.on}」填「${step.value}」`);
    const title = [...(steps.length ? steps : ['打开这屏']), expected].join('，');
    return [{ id: test.id, wayId: test.method, title, expect: `为了「${rule.rule}」`, expected, type: 'equal', state: 'idle',
      path: screen.impl ?? designDemoImplementationPath(screen), screenId: screen.id, slot: `${screen.viewport}-${screen.themes[0]}`,
      ruleIds: [rule.id], steps: steps.map(action => ({ action, expected })) }];
  });
}

// Only the disposable isolated renderer consumes prototype fixtures.
// The live task service never imports answers from a draft or demo workspace.
export function prepareDesignFixtureSnapshot(snapshot: DesignFixtureSnapshot, project: string): DesignFixtureSnapshot {
  const base = '/api/projects/' + project;
  const raw = fixtureWorkspace(snapshot, project);
  if (!Array.isArray(raw?.designs) || raw.designs.some(entry => !entry || !Array.isArray(entry.runs) || !Array.isArray(entry.versions))
    || !raw.designs.some(entry => entry.runs.some(run => (run as OldDemoRun).checks))) return snapshot;
  const result = structuredClone(snapshot);
  const workspace = fixtureWorkspace(result, project)!;
  const provided = new Set(result.responses.map(([path]) => path));
  const previews = new Map<string, { projectId: string; url: string; commit: string }>();
  const catalogue = [...designQuestionWays, ...(workspace.ways ?? []).filter(way => typeof way.id === 'string' && Array.isArray(way.types))];
  const statuses: Record<string, AcceptanceCaseResult['status']> = {
    passed: 'pass', failed: 'fail', judge: 'judging', judging: 'judging', returned: 'returned',
  };
  for (const entry of workspace.designs) {
    // Legacy prototypes report the old implementation target as fromVersion after a switch.
    // Its recorded run identifies the replaced upgrade; an initial upgrade has no such transition.
    const upgrade = entry.upgrade;
    if (upgrade?.status === 'active' && !upgrade.replaces && upgrade.fromVersion !== entry.implementedVersion
        && upgrade.fromVersion !== upgrade.targetVersion) {
      const previous = entry.runs.slice().reverse().find(run => run.version === upgrade.fromVersion && run.upgradeId);
      if (previous?.upgradeId && previous.upgradeId !== upgrade.id) {
        upgrade.replaces = { id: previous.upgradeId, targetVersion: previous.version };
      }
    }
    const oldTests = (entry as { testResults?: OldDemoTestResult[] }).testResults ?? [];
    entry.feedback = entry.feedback?.map(row => demoFeedback(row as OldDemoFeedback));
    const actorId = workspace.permissions?.actorId ?? 'demo-member';
    entry.knownIssues = entry.knownIssues?.map(issue => ({ ...issue, screenIds: issue.screenIds ?? [] }));
    for (const version of entry.versions) {
      version.acceptanceMode = 'objective';
      version.ways ??= [];
      const requested = version.ways;
      version.ways = requested.filter(way => catalogue.some(row => row.id === way.id && row.version === way.version));
      const authored = demoAuthoredQuestions(version);
      if (authored.length && !entry.versionQuestions?.[version.version]) {
        entry.versionQuestions = { ...entry.versionQuestions, [version.version]: authored };
      }
      if (version.highlights) {
        version.highlights.newScreens ??= [];
        version.highlights.sources ??= [];
        version.highlights.changes.forEach(change => { change.screens ??= []; });
      }
    }
    for (const run of entry.runs as OldDemoRun[]) {
      const version = entry.versions.find(row => row.version === run.version);
      if (!version || !run.checks || run.taskId) continue;
      const waySettings = designActiveQuestionWays(entry, version, undefined, catalogue);
      const authored = entry.versionQuestions?.[run.version] ?? [];
      const explicitSmoke = new Set((run.smoke ?? []).map(row => 'smoke/' + row.id));
      const cases = designQuestionCases(entry, version, actorId, waySettings, [], run).filter(item => !explicitSmoke.size
        || item.wayId !== 'smoke' || explicitSmoke.has(item.caseId) || authored.some(row => row.id === item.caseId)
        || (run.smoke ?? []).some(row => row.target === 'page' && row.path === item.entryPath));
      const descriptions = new Map(designQuestions(entry, version, run, undefined, waySettings).map(row => [row.id, row]));
      const id = 'demo-' + designDigest(JSON.stringify([entry.id, run.id, run.version])).slice(0, 32);
      const results: AcceptanceTask['results'] = {};
      const carried: NonNullable<AcceptanceTask['carried']> = {};
      for (const item of cases) {
        const legacy = descriptions.get(item.caseId);
        const tested = oldTests.filter(row => row.where === 'page' && row.version === run.version && row.testId === item.caseId).at(-1);
        const flow = run.flows?.find(row => 'flow/' + row.id === item.caseId);
        const smoke = run.smoke?.find(row => 'smoke/' + row.id === item.caseId || row.path === item.entryPath && item.wayId === 'smoke');
        const lastStep = flow?.steps.find(row => row.status === 'failed') ?? flow?.steps.at(-1);
        const slot = designSlots.find(slot => slot === item.slot);
        const coverage = item.wayId === 'mece' && cases.filter(row => row.wayId !== 'mece' && (row.ruleIds?.some(id => item.ruleIds?.includes(id)
          || item.coveredQuestionIds?.includes(id)) || item.coveredQuestionIds?.some(id => row.caseId === id || row.caseId.endsWith('/' + id))));
        const example = run.checks[item.caseId] ?? run.checks[item.caseId.replace(/^(regress|flow|smoke)\//, '')]
          ?? (tested && { state: tested.result, actual: tested.actual ?? item.assertions[0].description, at: tested.at, by: tested.by,
            image: item.screenId && slot ? run.visual?.[designVisualKey(item.screenId, slot)]?.imageId : undefined })
          ?? (lastStep?.actual && { state: lastStep.status, actual: lastStep.actual, at: flow?.at, by: flow?.by })
          ?? (smoke?.actual && { state: smoke.status, actual: smoke.actual, at: smoke.at, by: smoke.by })
          ?? (coverage && { state: coverage.length ? 'passed' : 'failed', by: 'cds:program',
            actual: coverage.length ? `本轮有 ${coverage.length} 项检查覆盖该风险` : '本轮没有检查项覆盖该风险' })
          ?? (legacy && legacy.state !== 'idle' && { state: legacy.state, actual: legacy.actual ?? item.assertions[0].description, image: legacy.image });
        const status = example && Object.hasOwn(statuses, example.state) ? statuses[example.state] : undefined;
        if (!example || !status || !example.image && !example.actual && status !== 'returned') continue;
        const proof = example.image && /^[a-z0-9_.-]+$/i.test(example.image) && Object.hasOwn(snapshot.artifacts, example.image) ? example.image : undefined;
        const actual = example.actual ?? '有演示图证';
        const attempt: Omit<AcceptanceCaseResult, 'flaky' | 'attempts'> = {
          caseId: item.caseId, submissionId: 'demo-' + item.caseId, status, actual,
          submittedAt: example.at ?? run.createdAt, submittedBy: !example.by || example.by === 'CDS 自动' ? 'cds:program' : example.by,
          submittedByLabel: example.by, judgedByLabel: example.judgedBy,
          evidence: proof ? [{ kind: 'image', commit: run.commit, assertionId: 'observed',
            url: base + '/design/artifacts/' + proof, caption: actual, marks: example.marks }]
            : [{ kind: 'trace', commit: run.commit, assertionId: 'observed', text: actual, caption: actual }],
          assertions: [{ id: 'observed', actual, ...(status === 'pass' || status === 'fail' ? { passed: status === 'pass' } : {}) }],
          cleanup: { status: 'not-required', details: '' }, judgedBy: example.judgedBy, judgedAt: example.judgedAt,
        };
        const comparison = run.versus?.[item.caseId];
        const prior = example.from !== undefined && entry.runs.slice().reverse().find(row => row.version === example.from);
        const from = prior && { version: prior.version, taskId: 'demo-' + designDigest(JSON.stringify([entry.id, prior.id, prior.version])).slice(0, 32) };
        if (from && attempt.status === 'pass') carried[item.caseId] = from;
        results[item.caseId] = { ...attempt, attempts: [attempt], flaky: false, ...(from ? { from } : {}),
          ...(comparison ? { versus: comparison === 'live' ? 'production' : comparison } : {}) };
      }
      run.taskId = id;
      const task: AcceptanceTask = { id, projectId: project, designId: entry.id, version: run.version, upgradeId: run.upgradeId,
        templateId: 'demo', templateVersion: version.version, title: version.title,
        templateSnapshot: { id: 'demo', projectId: project, title: version.title, description: '', cases: [], version: version.version, createdAt: run.createdAt },
        environment: 'cds', commit: run.commit, scope: run.scope ?? 'all', startedBy: actorId, startedByLabel: run.startedBy,
        ...(run.answerer ? { lease: { agentName: run.answerer, expiresAt: run.createdAt, generation: 1 } } : {}),
        cases, ways: waySettings, results, carried, summary: acceptanceSummary(cases, results), status: 'pending',
        createdAt: run.createdAt, updatedAt: run.createdAt };
      result.responses.push(['/api/acceptance/tasks/' + id, { task }]);
      if (run.pullRequest) {
        previews.set(base + '/planning/preview/' + run.pullRequest, { projectId: project, url: run.previewUrl, commit: run.commit });
      } else if (run.target === 'installed') {
        previews.set(base + '/design/installed', { projectId: project, url: run.previewUrl, commit: run.commit });
      }
    }
  }
  for (const response of previews) if (!provided.has(response[0])) result.responses.push(response);
  return result;
}
