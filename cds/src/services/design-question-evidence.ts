import type { AcceptanceCase, AcceptanceCaseResult, AcceptanceTask, DesignProgramAnswer } from '../acceptance-types.js';
import { designQuestionArtifactPrefix, uncoveredDesignRisk } from '../shared/design-questions.js';
import { concreteVisualEvidence, designComparisonTarget, designSceneCoverage, designVisualCheckStatus, designVisualKey, designVisualRowForSlot, designVisualSlots, designVisualStandard,
  visualSlotTheme, type DesignVisualCheckId } from '../shared/design-visual.js';
import { designDemoImplementationPath, designSlots, designViewports, designSmokeFailures, type DesignRun, type DesignSlot, type DesignSmokeEnvironment,
  type DesignSmokeFailure, type DesignVersion } from '../shared/design-workspace.js';

export function verifiedDesignProgramRow(version: DesignVersion, run: DesignRun, screenId: string, slot: DesignSlot) {
  const key = designVisualKey(screenId, slot);
  const source = run.programEvidence?.[key], row = run.visual?.[key];
  if (!source || !row?.imageId || !row.referenceImageId || source.review?.matched === false
    || source.capturedBy !== 'cds' || row.capturedBy !== 'cds' || source.commit !== run.commit || row.commit !== run.commit
    || !source.dataset || source.dataset !== row.dataset || (version.demoData && source.dataset !== version.demoData.sha256)) return;
  return { source, row, image: row.imageId };
}

export function reviewOfProgramImage(result: AcceptanceCaseResult | undefined, projectId: string, image: string, commit: string) {
  const url = designQuestionArtifactPrefix(projectId) + image;
  return result?.status === 'pass' && result.submittedBy && result.judgedBy && result.judgedAt && result.submittedBy !== result.judgedBy
    && result.evidence.length > 0 && result.evidence.every(row => row.kind === 'image' && row.url === url && row.commit === commit && row.marks?.length)
    ? result : undefined;
}

export function designComparisonCases(version: DesignVersion, item: AcceptanceCase) {
  if (item.wayId !== 'compare' || !item.screenId || !item.slot) return [];
  const slot = designSlots.find(slot => slot === item.slot);
  if (!slot) return [];
  return version.handoffPlan?.cases.filter(scene => scene.screenId === item.screenId && scene.theme === visualSlotTheme(slot)
    && scene.ruleIds.some(id => item.ruleIds?.includes(id) && version.acceptance.some(rule => rule.id === id && !rule.probe))) ?? [];
}

export function designSmokeAssertions(item: AcceptanceCase, environment: DesignSmokeEnvironment, readyMs?: number,
  failure?: DesignSmokeFailure): DesignProgramAnswer['assertions'] | undefined {
  const limit = item.assertions[1]?.standard?.max;
  if (item.wayId !== 'smoke' || item.smokeEnvironment && item.smokeEnvironment !== environment || limit === undefined) return;
  if (readyMs === undefined ? !failure : !Number.isFinite(readyMs) || readyMs < 0) return;
  return [{ id: 'observed', actual: failure ? designSmokeFailures[failure] : '已进入声明的就绪状态', passed: !failure },
    { id: 'elapsed', actual: readyMs === undefined ? '主内容未就绪，未取得就绪耗时' : `${readyMs} 毫秒`,
      passed: readyMs !== undefined && readyMs <= limit }];
}

export function designProgramAnswer(version: DesignVersion, run: DesignRun, task: AcceptanceTask, item: AcceptanceCase,
  sceneCoverage = designSceneCoverage(version, run)): DesignProgramAnswer | undefined {
  const result = task.results[item.caseId];
  if (item.programCase || (result && result.status !== 'not-run') || task.commit !== run.commit) return;
  if (item.wayId === 'mece' && item.assertions[0].type === 'number') {
    const covered = task.cases.filter(row => row.wayId !== 'mece' && (item.coveredQuestionIds?.includes(row.caseId)
      || row.ruleIds?.some(id => item.ruleIds?.includes(id)))).length;
    const actual = covered > 0 ? `本轮有 ${covered} 项检查覆盖该风险` : uncoveredDesignRisk;
    return { caseId: item.caseId, sourceId: version.sha256, assertions: [{ id: 'observed', actual, passed: covered >= 1 }],
      evidence: [{ kind: 'trace', assertionId: 'observed', caption: actual, value: covered, commit: run.commit }] };
  }
  const screen = version.screens.find(row => row.id === item.screenId);
  const slot = designSlots.find(slot => slot === item.slot) ?? (screen && designVisualSlots(screen)[0]);
  if (!screen || !slot) return;
  const verified = verifiedDesignProgramRow(version, run, screen.id, slot);
  if (!verified) return;
  const { source, row, image } = verified;
  const artifact = designQuestionArtifactPrefix(task.projectId) + encodeURIComponent(image);
  const checks = designVisualRowForSlot(screen, slot, run, sceneCoverage)?.checks;
  const measured = (id: DesignVisualCheckId) => {
    const status = designVisualCheckStatus(id, checks?.[id]);
    if (status === 'missing') return;
    return { id: 'observed', actual: checks![id]!.evidence, passed: status === 'passed' };
  };
  let assertions: DesignProgramAnswer['assertions'];
  let difference: number | undefined;
  let comparisonReview: DesignProgramAnswer['comparisonReview'];
  const sceneEvidence: DesignProgramAnswer['evidence'] = [];
  if (item.wayId === 'smoke') {
    const observed = designSmokeAssertions(item, row.smokeEnvironment ?? 'browser', row.readyMs, row.smokeFailure);
    if (!observed) return;
    assertions = observed;
  } else if (item.wayId === 'compare') {
    const maximum = item.assertions[0].standard?.maxDifferentPercent;
    const versus = designComparisonTarget(row, result?.versus, item.versus);
    difference = versus === 'design' ? row.pixelDifference : row.comparisons?.[versus]?.percentage;
    if (difference === undefined || !Number.isFinite(difference) || difference < 0 || difference > 100 || maximum === undefined) return;
    const problems = [...(row.layoutIssues ?? []), ...(['V-03', 'V-07'] as const).flatMap(id => checks?.[id]?.status === 'failed'
      ? [checks[id]!.evidence] : [])];
    const rules = (item.ruleIds ?? []).map(id => version.acceptance.find(rule => rule.id === id));
    const scenes = designComparisonCases(version, item);
    let needsReview = rules.length === 0;
    let missingScene = false;
    for (const rule of rules) {
      const cell = run.cells.find(cell => cell.itemId === rule?.id && cell.slot === slot);
      if (rule?.probe && cell?.programProbe === rule.probe.type && cell.commit === run.commit
        && cell.capturedBy === 'cds' && cell.dataset === source.dataset) {
        if (cell.status === 'failed') problems.push(`${rule.id} ${cell.actual}`);
        if (cell.status === 'passed' || cell.status === 'failed') continue;
      }
      const declared = scenes.filter(scene => rule && scene.ruleIds.includes(rule.id));
      if (!declared.length) needsReview = true;
      for (const scene of declared) {
        const proof = run.programCases?.[scene.id];
        if (!proof || proof.fixtureDigest !== source.fixtureDigest) {
          missingScene = true;
          continue;
        }
        const caption = `${scene.title}。 ${proof.actual}`;
        if (!proof.passed) problems.push(caption);
        if (!sceneEvidence.some(evidence => evidence.url?.endsWith('/' + proof.artifactId))) {
          sceneEvidence.push({ kind: 'image', assertionId: 'observed', caption,
            url: designQuestionArtifactPrefix(task.projectId) + encodeURIComponent(proof.artifactId), commit: run.commit });
        }
      }
    }
    const actual = `实测像素差 ${difference.toFixed(2)}%，自动通过上限 ${maximum}%。`;
    if (problems.length) assertions = [{ id: 'observed', actual: actual + [...new Set(problems)].join('。'), passed: false }];
    else if (missingScene) return;
    else if (needsReview || difference > maximum) {
      comparisonReview = { capturedBy: source.by };
      assertions = [{ id: 'observed', actual: actual + '请由独立评审核对两张图和本画面的验收要求。' }];
    } else {
      assertions = [{ id: 'observed', actual: actual + (sceneEvidence.length ? '已验证稿件声明的操作场景。' : ''), passed: true }];
    }
  } else if (item.wayId === 'visual') {
    const checkId = designVisualStandard.find(([id]) => item.caseId.endsWith('/' + id))?.[0];
    const check = checkId && measured(checkId);
    if (check) assertions = [check];
    else {
      // These scans leave a specific question for a reviewer. Never infer success
      // from a screenshot, or turn an absent capture / pending scene into a vote.
      if (!checkId || !['V-03', 'V-05', 'V-06', 'V-07', 'V-08', 'V-10'].includes(checkId)) return;
      const partial = row.checks[checkId];
      const path = screen.impl ?? designDemoImplementationPath(screen);
      const { width, height } = designViewports[screen.viewport];
      if (partial?.status !== 'missing' || partial.useDarkCapture || partial.useSceneCoverage
        || !concreteVisualEvidence(checkId, partial.evidence) || (checkId === 'V-07' && !/\d/.test(partial.evidence))
        || !source.by || !source.fixtureDigest || !row.referenceImageId || !row.imageSha256
        || !path || row.measured?.path !== path || row.measured.width !== width || row.measured.height !== height
        || row.measured.theme !== visualSlotTheme(slot) || item.slot !== slot
        || item.caseId !== 'visual/' + designVisualKey(screen.id, slot) + '/' + checkId) return;
      comparisonReview = { kind: 'visual', capturedBy: source.by };
      assertions = [{ id: 'observed', actual: partial.evidence }];
      sceneEvidence.push({ kind: 'image', assertionId: 'observed', caption: '同轮设计图。请核实剩余条件并写明依据。',
        url: designQuestionArtifactPrefix(task.projectId) + encodeURIComponent(row.referenceImageId), commit: run.commit });
    }
  } else return;
  return { caseId: item.caseId, sourceId: source.digest, assertions, ...(comparisonReview ? { comparisonReview } : {}),
    ...(result?.versus ? { versus: result.versus } : {}),
    evidence: [...assertions.map(assertion => ({ kind: 'image' as const, assertionId: assertion.id, caption: assertion.actual, url: artifact,
      ...(assertion.id === 'elapsed' ? { value: row.readyMs } :
        difference === undefined ? {} : { value: difference }), commit: run.commit })), ...sceneEvidence] };
}
