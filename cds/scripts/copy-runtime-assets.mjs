import { mkdir, copyFile, rm } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
const cdsRoot = fileURLToPath(new URL('../',import.meta.url));
export const runtimeAssets = ['services/host-capacity-probe.py','services/preview-demo-snapshot.json','shared/notification-templates.json','shared/design-preview-contract.json','shared/design-acceptance-policy.json','shared/design-acceptance-standard.mjs','shared/design-publication-rules.mjs','shared/design-question-ways.json','services/release-source-preparation.py','services/remote-release-reclaim.py','services/static-artifact-proof.py','services/disk-resource-native.py','services/backup-retention-native.py','shared/cds-dialog.js','shared/cds-dialog.css','widget-v13/cds-panel.js','widget-v13/cds-panel.css','widget-v13/cds-hole.js'];
export async function copyRuntimeAssets(outDir=path.join(cdsRoot,'dist')){
 for(const relative of runtimeAssets){const destination=path.join(outDir,relative);await mkdir(path.dirname(destination),{recursive:true});await copyFile(path.join(cdsRoot,'src',relative),destination);}
 // Only the full repository builds the MAP catalog. A standalone CDS build must never retain a stale copy.
 const catalog=path.join(outDir,'services/map-index-catalog.txt');
 try {
   await copyFile(path.join(cdsRoot,'../scripts/mongodb-indexes.js'),catalog);
 } catch (error) {
   if (error?.code !== 'ENOENT') throw error;
   await rm(catalog,{force:true});
 }
}
if(process.argv[1]===fileURLToPath(import.meta.url))await copyRuntimeAssets();
