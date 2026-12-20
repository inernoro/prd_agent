import { describe, expect, it } from 'vitest';
import { archivedRecordRun, type DesignFixtureSnapshot } from '../../src/services/design-acceptance-fixtures.js';
import type { DesignEntry, DesignRun } from '../../src/shared/design-workspace.js';
import { recordSnapshot } from '../../web/src/pages/design-workspace/record-snapshot';

describe('历史摘要与同轮图证', () => {
  const projectId = 'demo';
  const designId = 'DSN-demo';
  const links = { imageId: 'actual', referenceImageId: 'reference' };
  const key = 'home/desktop-light';
  const metadata = { upgradeId: 'upgrade', taskId: 'task', commit: 'source', version: 2 };
  const run = { ...metadata, id: 'run', visual: { [key]: links } } as unknown as DesignRun;
  const info = { ...metadata, projectId, designId, runId: run.id, ...links, pairs: [key] };
  const draft = (patch = {}) => ({ projectId, id: designId, runs: [run], recordSnapshot: { ...info, ...patch } }) as unknown as DesignEntry;
  const link = new URL('https://demo.test/design?tab=log&version=2&project=demo&design=DSN-demo');
  function read(entry: DesignEntry, url = link) {
    const fixtures: DesignFixtureSnapshot = { artifacts: {}, responses: [['/api/projects/demo/design', { designs: [entry] }]] };
    return archivedRecordRun(fixtures, projectId, url);
  }
  it('allows the recorded tab transition only on the exact archived round', () => {
    expect(read(draft())).toEqual(run.id);
    expect(recordSnapshot(draft(), 2, run)).toEqual(info);
    expect(recordSnapshot(draft(), 2)).toBeUndefined();
    expect(recordSnapshot({ ...draft(), recordSnapshot: undefined } as DesignEntry, 2, run)).toBeUndefined();
    for (const param of ['tab', 'design', 'version', 'project']) {
      const other = new URL(link);
      other.searchParams.set(param, 'other');
      expect(read(draft(), other)).toBeUndefined();
    }
  });
  it.each(['version', 'designId', 'projectId', 'runId', 'upgradeId', 'commit', 'taskId'])('rejects a different %s', field => {
    const entry = draft({ [field]: field === 'version' ? 3 : 'other' });
    expect(read(entry)).toBeUndefined();
    expect(recordSnapshot(entry, 2, run)).toBeUndefined();
  });
  it('never uses a mismatched image, repeated pair or missing slot', () => {
    for (const patch of [{ imageId: 'unrelated' }, { referenceImageId: 'wrong' }, { pairs: ['missing'] }, { pairs: [key, key] }]) {
      expect(recordSnapshot(draft(patch), 2, run)).toBeUndefined();
    }
  });
});
