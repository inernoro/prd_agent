import { mkdir, readFile, stat, writeFile } from 'node:fs/promises';
import path from 'node:path';

const [input, output, ...rest] = process.argv.slice(2);
if (!input || !output || rest.length || path.extname(output) !== '.wav') {
  console.error('用法：node speak.mjs 旁白.txt 输出.wav');
  process.exit(2);
}

try {
  const config = JSON.parse(await readFile('brief/map-film-voice.json', 'utf8'));
  const endpoint = new URL(config.endpoint);
  if (endpoint.protocol !== 'http:' || endpoint.hostname !== '127.0.0.1' || !endpoint.port
      || endpoint.pathname !== '/narration' || endpoint.search || endpoint.hash || endpoint.username || endpoint.password
      || typeof config.token !== 'string' || !/^[a-f0-9]{64}$/.test(config.token))
    throw Error('配音能力未就绪');
  const inputStat = await stat(input);
  if (inputStat.size <= 0 || inputStat.size > 4096) throw Error('请将旁白分为较短的片段');
  const text = new TextDecoder('utf-8', { fatal: true }).decode(await readFile(input)).trim();
  if (!text || text.length > 600) throw Error('请填写 1 至 600 字的旁白');
  const response = await fetch(endpoint, { method: 'POST', redirect: 'error', body: text, signal: AbortSignal.timeout(125_000),
    headers: { Authorization: `Bearer ${config.token}`, 'content-type': 'text/plain; charset=utf-8' } });
  if (!response.ok || response.headers.get('content-type') !== 'audio/wav')
    throw Error('MAP 配音暂未生成，请检查当前任务的配音选项');
  const audio = Buffer.from(await response.arrayBuffer());
  if (audio.length <= 44 || audio.length > 8 * 1024 * 1024 || audio.toString('ascii', 0, 4) !== 'RIFF'
      || audio.toString('ascii', 8, 12) !== 'WAVE') throw Error('没有取得有效的 WAV 音轨');
  await mkdir(path.dirname(output), { recursive: true });
  await writeFile(output, audio, { flag: 'wx' });
} catch {
  console.error('未取得可用配音。请确认本轮已配置 MAP 配音、旁白是 1 至 600 字的 UTF-8 文本，且未覆盖已完成的音轨。');
  process.exitCode = 1;
}
