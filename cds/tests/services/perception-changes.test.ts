import { expect, it } from 'vitest';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { cdsEventsBus } from '../../src/services/cds-events-bus.js';
import { attachProductionChanges, productionChange } from '../../src/services/perception-changes.js';

it('正式变更只接受已登记的生产目标，保留回滚且不写入原始日志', async () => {
  const dir = mkdtempSync(join(tmpdir(),'perception-'));
  const lookup = (id: string) => ({ id, projectId: 'prd-agent', environment: id === 'prod' ? 'production' as const : 'staging' as const });
  const data = { releaseId:'private-id',projectId:'prd-agent',targetId:'prod',operator:'private-name',errorMessage:'private-error' };
  try {
    expect(productionChange({type:'release.failed',data},()=>undefined,4)).toBeUndefined();
    const stop = attachProductionChanges(lookup,dir);
    cdsEventsBus.publish('release.started',{...data,targetId:'stage'});
    cdsEventsBus.publish('release.started',{...data,projectId:'other'});
    cdsEventsBus.publish('release.succeeded',{...data,status:'failed'});
    cdsEventsBus.publish('release.started',{...data,status:'healthchecking'});
    cdsEventsBus.publish('release.started',{...data,status:'queued'});
    cdsEventsBus.publish('release.failed',data);
    cdsEventsBus.publish('release.started',{...data,rollbackOf:'private-release'});
    cdsEventsBus.publish('release.rolled-back',{...data,status:'rollback_success'});
    await stop!();
    const file = readFileSync(join(dir,'cds-changes.jsonl'),'utf8');
    expect(file).not.toContain('private');
    const records = file.trim().split('\n').map(line=>JSON.parse(line));
    expect(records.map(r=>r.kind)).toEqual(['release.start','release.fail','rollback.start','rollback.success']);
    expect(records[0].run).toMatch(/^[a-f0-9]{64}$/);
    expect(records[0].run).toEqual(records[1].run);
  } finally { rmSync(dir,{recursive:true,force:true}); }
});
