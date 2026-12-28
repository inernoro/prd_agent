import { describe, expect, it } from 'vitest';
import { designStatus, effectiveDesignFeedbackAt } from '../../web/src/pages/design-workspace/design-ui';
import type { DesignEntry, DesignRun, DesignVersion } from '../../src/shared/design-workspace.js';

const at = '2026-11-21T09:05:00.000Z';
const first: DesignVersion = { version: 1, title: 'Fixture', sourceCommit: 'a'.repeat(40), sha256: '1'.repeat(64),
  prototypeId: 'fixture-prototype', createdAt: at, publisher: { id: 'author', label: 'Author' }, rationale: 'Fixture',
  screens: [], acceptance: [], spec: {}, tags: [], decisionIds: [], resolves: {} };
const signed: DesignRun = { id: 'first-run', version: 1, pullRequest: 7, commit: 'a'.repeat(40), previewUrl: 'https://fixture.test/',
  createdAt: at, cells: [], verdict: 'passed', signed: { by: 'reviewer', at, verdict: 'passed' }, issues: {} };
const entry: DesignEntry = { id: 'DSN-fixture', projectId: 'fixture', versions: [first], frozen: 1, pullRequest: 7, comments: [], runs: [signed] };

describe('design board signatures', () => {
  it('only displays a signature for the current draft, frozen version and linked PR', () => {
    expect(designStatus(entry)).toBe('passed');
    const second = { ...first, version: 2 };
    expect(designStatus({ ...entry, versions: [first, second] })).toBe('draft');
    expect(designStatus({ ...entry, versions: [first, second], frozen: 2 })).toBe('draft');
    expect(designStatus({ ...entry, pullRequest: 8 })).toBe('draft');
    expect(designStatus({ ...entry, pullRequest: undefined })).toBe('draft');
    expect(designStatus({ ...entry, runs: [] })).toBe('draft');
    expect(designStatus({ ...entry, currentSignoffRunId: null })).toBe('draft');
    expect(designStatus({ ...entry, currentSignoffRunId: signed.id })).toBe('passed');
  });

  it('keeps the latest run authoritative for the currently linked PR', () => {
    const open = { ...signed, id: 'new-run', signed: undefined, verdict: 'needs_evidence' as const };
    expect(designStatus({ ...entry, runs: [signed, open] })).toBe('draft');
    expect(designStatus({ ...entry, runs: [signed, { ...open, pullRequest: 8 }] })).toBe('passed');
    const failure = { ...open, verdict: 'failed' as const };
    expect(designStatus({ ...entry, versions: [first, { ...first, version: 2 }], runs: [failure] })).toBe('failed');
  });

  it('falls back to librarySummary.latestFeedbackAt when feedback has not hydrated yet and picks the newest timestamp', () => {
    const summaryOnly: DesignEntry = {
      ...entry,
      feedback: [],
      librarySummary: { latestFeedbackAt: '2026-12-28T05:00:00.000Z', reviewVersions: {} },
    };
    expect(effectiveDesignFeedbackAt(summaryOnly)).toBe('2026-12-28T05:00:00.000Z');

    const hydratedNewer: DesignEntry = {
      ...summaryOnly,
      feedback: [{
        id: 'fb-1',
        version: 1,
        category: 'gap',
        text: '补充细节',
        author: { id: 'u1', label: 'Reviewer' },
        handler: { id: 'u2', label: 'Author' },
        createdAt: '2026-12-28T04:00:00.000Z',
        stage: 'open',
        stageAt: '2026-12-28T06:30:00.000Z',
        replies: [],
        decisions: [],
      }],
    };
    expect(effectiveDesignFeedbackAt(hydratedNewer)).toBe('2026-12-28T06:30:00.000Z');

    const summaryNewer: DesignEntry = {
      ...hydratedNewer,
      librarySummary: { latestFeedbackAt: '2026-12-28T07:00:00.000Z', reviewVersions: {} },
    };
    expect(effectiveDesignFeedbackAt(summaryNewer)).toBe('2026-12-28T07:00:00.000Z');
    expect(effectiveDesignFeedbackAt({ ...entry, feedback: [], librarySummary: undefined })).toBeUndefined();

    // Direct open loads `view=content` which omits `librarySummary`; passing the cached/workspace summary
    // `latestFeedbackAt` must immediately resolve the unread feedback timestamp before comments hydrate.
    const contentOnlyDetail: DesignEntry = {
      ...entry,
      feedback: [],
      librarySummary: undefined,
    };
    const workspaceSummary: DesignEntry = {
      ...entry,
      feedback: undefined,
      librarySummary: { latestFeedbackAt: '2026-12-28T08:15:00.000Z', reviewVersions: {} },
    };
    expect(
      effectiveDesignFeedbackAt(contentOnlyDetail, workspaceSummary.librarySummary?.latestFeedbackAt),
    ).toBe('2026-12-28T08:15:00.000Z');
  });
});
