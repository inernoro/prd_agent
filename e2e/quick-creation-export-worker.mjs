import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import { parseBrowserFilmExport, runBrowserFilmExport } from '/opt/map-design-runtime/dist/engine/browser-film-export.js';

const work = fs.mkdtempSync('/tmp/qc-export-audit-');
const id = flag => Number(execFileSync('id', [flag, 'open-design'], { encoding: 'utf8' }).trim());
try {
  const request = parseBrowserFilmExport(JSON.parse(fs.readFileSync('/tmp/qc-input.json', 'utf8')));
  const result = await runBrowserFilmExport(request, work, { uid: id('-u'), gid: id('-g'), home: '/home/open-design' }, AbortSignal.timeout(360_000));
  const tracks = execFileSync('ffprobe', ['-v', 'error', '-show_entries', 'stream=codec_type', '-of', 'csv=p=0', result], { encoding: 'utf8' });
  assert.ok(tracks.includes('audio') && tracks.includes('video'));
  console.log(JSON.stringify({ status: 'mp4-complete', bytes: fs.statSync(result).size, tracks: tracks.trim().split('\n') }));
} catch (error) {
  const failure = String(error?.message ?? 'unknown');
  console.error(failure.match(/^Film export failed at frame \d+$/)?.[0] ?? `export-failure ${error?.name}`);
  process.exitCode = 1;
} finally { fs.rmSync(work, { recursive: true, force: true }); }
