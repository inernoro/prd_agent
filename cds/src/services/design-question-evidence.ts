import type { AcceptanceCase, AcceptanceCaseResult, AcceptanceTask, DesignProgramAnswer } from '../acceptance-types.js';
import { designQuestionArtifactPrefix, uncoveredDesignRisk } from '../shared/design-questions.js';
import { designComparisonTarget, designSceneCoverage, designVisualCheckStatus, designVisualKey, designVisualRowForSlot, designVisualSlots, designVisualStandard,
  type DesignVisualCheckId } from '../shared/design-visual.js';
import { designSlots, type DesignRun, type DesignSlot, type DesignVersion } from '../shared/design-workspace.js';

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

export function designProgramAnswer(version: DesignVersion, run: DesignRun, task: AcceptanceTask, item: AcceptanceCase,
  sceneCoverage = designSceneCoverage(version, run)): DesignProgramAnswer | undefined {
  const result = task.results[item.caseId];
  if (item.programCase || (result && result.status !== 'not-run') || task.commit !== run.commit) return;
  if (item.wayId === 'mece' && item.assertions[0].type === 'number') {
    const covered = task.cases.filter(row => row.wayId !== 'mece' && (item.coveredQuestionIds?.includes(row.caseId)
      || row.ruleIds?.some(id => item.ruleIds?.includes(id)))).length;
    const actual = covered > 0 ? `本轮有 ${covered} 道题覆盖该风险` : uncoveredDesignRisk;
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
  if (item.wayId === 'smoke' && row.readyMs !== undefined && Number.isFinite(row.readyMs) && row.readyMs >= 0) {
    assertions = [{ id: 'observed', actual: '已进入声明的就绪状态', passed: true },
      { id: 'elapsed', actual: `${row.readyMs} 毫秒`, passed: row.readyMs <= (item.assertions[1]?.standard?.max ?? 0) }];
  } else if (item.wayId === 'compare') {
    const maximum = item.assertions[0].standard?.maxDifferentPercent;
    const versus = designComparisonTarget(row, result?.versus, item.versus);
    difference = versus === 'design' ? row.pixelDifference : row.comparisons?.[versus]?.percentage;
    const cells = (item.ruleIds ?? []).map(id => run.cells.find(cell => cell.itemId === id && cell.slot === slot));
    if (difference === undefined || difference < 0 || difference > 100 || maximum === undefined
      || cells.some(cell => cell && (cell.commit !== run.commit || cell.capturedBy !== 'cds' || cell.dataset !== source.dataset))) return;
    const failed = cells.filter(cell => cell?.status === 'failed');
    const problems = [...(row.layoutIssues ?? []), ...(['V-03', 'V-07'] as const).flatMap(id => checks?.[id]?.status === 'failed'
      ? [checks[id]!.evidence] : [])];
    if (failed.length) problems.push('未达到画面要求 ' + failed.map(cell => cell!.itemId).join('、'));
    const actual = `实测像素差 ${difference.toFixed(2)}%，自动通过上限 ${maximum}%。`;
    if (problems.length) assertions = [{ id: 'observed', actual: actual + [...new Set(problems)].join('。'), passed: false }];
    else if (difference > maximum && row.layoutIssues !== undefined) {
      comparisonReview = { capturedBy: source.by };
      assertions = [{ id: 'observed', actual: actual + '程序未发现硬布局缺陷，请由独立评审查看两张图。' }];
    } else {
      if (difference > maximum || cells.some(cell => cell?.status !== 'passed')) return;
      assertions = [{ id: 'observed', actual, passed: true }];
    }
  } else if (item.wayId === 'visual') {
    const checkId = designVisualStandard.find(([id]) => item.caseId.endsWith('/' + id))?.[0];
    const check = checkId && measured(checkId);
    if (!check) return;
    assertions = [check];
  } else return;
  return { caseId: item.caseId, sourceId: source.digest, assertions, ...(comparisonReview ? { comparisonReview } : {}),
    ...(result?.versus ? { versus: result.versus } : {}),
    evidence: assertions.map(assertion => ({ kind: 'image', assertionId: assertion.id, caption: assertion.actual, url: artifact,
      ...(assertion.id === 'elapsed' ? { value: row.readyMs } :
        difference === undefined ? {} : { value: difference }), commit: run.commit })) };
}
