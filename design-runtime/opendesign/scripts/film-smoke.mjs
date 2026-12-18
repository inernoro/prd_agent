import { execFileSync, spawn } from 'node:child_process';
import { once } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import { runBrowserFilmExport } from './dist/engine/browser-film-export.js';
import { enterRendererUser, renderInput } from './dist/film-renderer.js';

// 与取帧进程相同的用户和独立进程组。确保取消时确实能回收，不只检查成功编码的路径。
const isolation = enterRendererUser();
{
  const probe = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 2000)'], {
    detached: true, stdio: 'ignore',
  });
  await once(probe, 'spawn');
  const exit = once(probe, 'exit');
  process.kill(-probe.pid, 'SIGKILL');
  const [, signal] = await exit;
  if (signal !== 'SIGKILL') throw Error('Renderer did not release its process group');
}

const root = fs.mkdtempSync(os.tmpdir() + '/map-smoke-');
const audio = root + '/test.m4a';
const frame = `<!doctype html><script type="application/json">__MAP_FILM_DATA__</script>
<script>
onmessage = async ({ data }) => {
  // 同时覆盖封面、视频首帧依赖浏览器绘制节奏的场景。
  await new Promise(requestAnimationFrame);
  const c = document.createElement('canvas');
  c.width = 320; c.height = 180;
  const g = c.getContext('2d');
  g.fillStyle = '#13203c'; g.fillRect(0, 0, 320, 180);
  g.fillStyle = '#fff'; g.font = '26px sans-serif'; g.fillText('MAP', 60, 80);
  g.fillRect(0, 121, 100 + 120 * data.time, 12);
  const bitmap = await createImageBitmap(c);
  parent.postMessage({type:'map-film-bitmap',id:data.id,bitmap},'*',[bitmap]);
};
parent.postMessage({type:'map-film-ready'},'*');
</script>`;
try {
  execFileSync('ffmpeg', ['-loglevel','error','-f','lavfi','-i','anullsrc=r=48000:cl=mono','-t','1','-c:a','aac',audio]);
  const bundle = Buffer.from(JSON.stringify({ durationSec: 1, aac: fs.readFileSync(audio).toString('base64') }));
  for (const times of [[0.4], null]) {
    const work = fs.mkdtempSync(os.tmpdir() + '/map-film-');
    try {
      const file = await runBrowserFilmExport(renderInput(frame, bundle, times), work,
        isolation, AbortSignal.timeout(60_000));
      if (fs.statSync(file).size < 64) throw Error('Incomplete smoke output');
      execFileSync('ffmpeg', ['-v','error','-xerror','-i',file,'-f','null','-']);
    } finally { fs.rmSync(work, { recursive: true, force: true }); }
  }
  console.log('MAP film smoke passed');
} finally { fs.rmSync(root, { recursive: true, force: true }); }
