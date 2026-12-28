import { coeditsByRegion, coeditOutcomes } from './design-feedback.js';
import { designProgramStatus, designSceneCoverage, designVisualKey, designVisualReference, designVisualSlots, designVisualStatus } from './design-visual.js';
import { designImplementationTargetVersion, designProgramEvidenceRequired, type DesignEntry, type DesignVersion } from './design-workspace.js';

// A versioned read model. No second copy of the design, no implicit approval or assignment.
function excerpt(source?: string, limit = 160) {
  const text = (source ?? '').replace(/\[([^\]\n]+)\]\([^\n)]+\)/g, '$1')
    .replace(/^#{1,6}\s+/gm, '').replace(/[*`]+/g, '').replace(/\s+/g, ' ').trim();
  return text.length <= limit ? text : text.slice(0, limit - 1) + '…';
}

function sections(value?: string) {
  return (value ?? '').split(/(?=^#{1,6}\s)/m).map(s => s.trim()).filter(Boolean).map(s => {
    const [heading, ...rest] = s.split('\n');
    return { title: excerpt(heading, 70), text: excerpt(rest.join(' '), 220) };
  });
}

export function designArchive(entry: DesignEntry, version: DesignVersion) {
  const n = version.version;
  const target = designImplementationTargetVersion(entry);
  const deployment = entry.recordDeployment?.version === n ? entry.recordDeployment : undefined;
  const candidate = deployment?.status === 'verified' && deployment.commit && target === n && entry.upgrade?.status !== 'cancelled'
    ? entry.runs.find(r => r.id === deployment.runId && r.version === n && r.commit === deployment.commit
      && (r.target ?? 'preview') === deployment.target && r.upgradeId === entry.upgrade?.id) : undefined;
  const proof = candidate && designProgramStatus(version, candidate);
  const run = proof?.invalid ? undefined : candidate;
  const signed = !!run && run.target === 'installed' && entry.currentSignoffRunId === run.id
    && entry.implementedVersion === n && run.signed?.verdict === 'passed' && run.verdict === 'passed';
  const reviewed = !designProgramEvidenceRequired(version) || (proof && proof.total === proof.reviewed);
  const coverage = designSceneCoverage(version, run);
  const threads = entry.feedback ?? [];
  const notes = threads.flatMap(thread => thread.replies.flatMap(reply =>
    reply.message?.kind === 'coedit' ? [{ version: reply.revision ?? thread.version, message: reply.message,
      at: reply.at, id: thread.id, from: thread.version, reason: excerpt(reply.body) }] : []));
  const regions = [...coeditsByRegion(notes, n).values()].map(([latest, ...others]) => ({
    screen: latest.message.screenId, region: latest.message.region, outcome: latest.message.outcome,
    decision: coeditOutcomes[latest.message.outcome], base: latest.message.baseVersion,
    lead: excerpt(latest.message.lead), reason: latest.reason, id: latest.id, from: latest.from,
    at: latest.at, history: others.length,
  }));
  const open = threads.filter(t => t.version <= n && t.status !== 'closed' && t.stage !== 'done')
    .map(t => ({ id: t.id, from: t.version, title: excerpt(t.title, 100), screen: t.screenId, category: t.category }));
  const rulebook = sections(version.spec?.rules);
  const results = new Map(run?.cells.map(c => [c.itemId + '/' + c.slot, c.status]));
  const screens = version.screens.map(screen => {
    const slots = designVisualSlots(screen);
    const views = slots.map(slot => {
      const shot = run?.visual?.[designVisualKey(screen.id, slot)];
      const same = !shot?.commit || shot.commit === run?.commit;
      return { slot, status: same ? designVisualStatus(version, screen, slot, run, coverage) : 'unverified' as const,
        reference: designVisualReference(version, screen.id, slot, same ? shot : undefined),
        image: same ? shot?.imageId : undefined };
    });
    const rules = version.acceptance.filter(r => r.screenId === screen.id);
    const cells = rules.flatMap(r => r.slots.map(slot => ({ rule: r,
      status: results.get(r.id + '/' + slot) })));
    const failed = cells.filter(c => c.status === 'failed');
    const changes = version.highlights?.changes.filter(change => change.screens.includes(screen.id)) ?? [];
    const local = regions.filter(r => r.screen === screen.id);
    const pending = local.filter(r => r.outcome === 'pending').length;
    const feedback = open.filter(t => t.screen === screen.id);
    const issues = (entry.knownIssues ?? []).filter(t => t.screenIds.includes(screen.id))
      .map(t => ({ id: t.id, problem: excerpt(t.problem), check: excerpt(t.check), status: run?.regress?.[t.id]?.status ?? 'missing' }));
    const comments = (entry.comments ?? []).filter(c => c.version === n && c.screenId === screen.id && !c.closed).length;
    const missing = cells.filter(c => !c.status || c.status === 'unverified' || c.status === 'missing').length;
    const stable = signed && reviewed && !!screen.impl && cells.length && !missing && views.length && views.every(v => v.status === 'passed')
      && !feedback.length && !comments && !open.some(t => !t.screen) && issues.every(i => i.status === 'passed');
    const status = failed.some(c => c.rule.priority === 'high') ? '功能异常'
      : failed.length || views.some(v => v.status === 'failed') || issues.some(i => i.status === 'failed') ? '需要修复'
      : pending ? '多人修改中' : stable ? '已验证'
      : version.highlights?.newScreens.includes(screen.id) ? '新增画面'
      : changes.some(c => c.kind === 'improve') ? '本版优化' : '待核对';
    return { id: screen.id, name: screen.name, viewport: screen.viewport, status, bound: !!screen.impl,
      views, pending, regions: local, feedback, issues, comments,
      changes: changes.map(c => ({ kind: c.kind, text: excerpt(c.text) })),
      checks: rules.map(r => ({ id: r.id, how: r.how, text: excerpt(r.rule) })),
      failed: [...new Set(failed.map(c => c.rule.id))], missing };
  });
  return {
    ...(entry.relations && { relations: entry.relations }),
    designId: entry.id, version: n, latestVersion: entry.versions.at(-1)?.version, targetVersion: target,
    sourceCommit: version.sourceCommit, framework: version.framework, frameworkVersion: version.frameworkVersion,
    deployment: deployment?.status ?? 'unverified', invalidEvidence: !!proof?.invalid, runId: run?.id, commit: run?.commit, signed,
    reason: excerpt(version.highlights?.why || version.note || version.rationale, 240),
    intent: (version.goals ?? []).map(g => ({ goal: excerpt(g.goal), done: excerpt(g.doneWhen) })),
    rules: rulebook, components: sections(version.spec?.components).map(r => r.title),
    tokens: Object.keys(version.spec?.tokens ?? {}), decisions: version.decisionIds ?? [],
    sharedChecks: version.acceptance.filter(r => !r.screenId).map(r => r.id),
    general: open.filter(t => !screens.some(s => s.id === t.screen)),
    pending: regions.filter(r => r.outcome === 'pending').length,
    screens,
  };
}

// Keep the initial link receipt small. Every screen can be addressed by its stable id.
export function archiveReceipt(entry: DesignEntry, version: DesignVersion, screenId?: string) {
  const archive = designArchive(entry, version);
  const selected = screenId ? archive.screens.find(s => s.id === screenId) : undefined;
  return { ...archive, projectId: entry.projectId, readOnly: true, controlId: entry.control?.control?.id,
    intent: archive.intent.slice(0, 6), intentCount: archive.intent.length, rules: archive.rules.slice(0, 12),
    ruleCount: archive.rules.length, components: archive.components.slice(0, 12),
    tokens: archive.tokens.slice(0, 20), general: archive.general.slice(0, 8), generalCount: archive.general.length,
    screens: archive.screens.map(s => ({ id: s.id, name: s.name, viewport: s.viewport, status: s.status,
      pending: s.pending, bound: s.bound, failed: s.failed, missing: s.missing, feedback: s.feedback.length,
      issues: s.issues.length, comments: s.comments, regions: s.regions.length,
      views: s.views.map(v => ({ slot: v.slot, status: v.status, reference: !!v.reference, image: !!v.image })) })),
    ...(selected && { screen: selected }) };
}
