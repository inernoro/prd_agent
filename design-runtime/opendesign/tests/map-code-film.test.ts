import { execFile } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { expect, it, vi } from 'vitest';
import { packageBrowserFilm } from '../src/engine/browser-film.js';
import { CODE_FILM_SKILL_ID, registerCodeFilmSkill, verifyCodeFilmInput } from '../src/engine/code-film.js';
import { startFilmSpeechTool } from '../src/engine/film-speech.js';
import { OPEN_DESIGN_CODEX_HOME_RELATIVE } from '../src/prompts.js';
import { sha256 } from '../src/workspace/primitives.js';

const exec = promisify(execFile);
const skillSource = fileURLToPath(new URL('../skills/map-code-film', import.meta.url));

function testWav(seconds = 1) {
  const count = 48_000 * seconds;
  const bytes = Buffer.alloc(44 + count * 2);
  bytes.write('RIFF'); bytes.writeUInt32LE(36 + count * 2, 4); bytes.write('WAVEfmt ', 8); bytes.writeUInt32LE(16, 16);
  bytes.writeUInt16LE(1, 20); bytes.writeUInt16LE(1, 22); bytes.writeUInt32LE(48_000, 24); bytes.writeUInt32LE(96_000, 28);
  bytes.writeUInt16LE(2, 32); bytes.writeUInt16LE(16, 34); bytes.write('data', 36); bytes.writeUInt32LE(count * 2, 40);
  for (let i = 0; i < count; i++) bytes.writeInt16LE(Math.round(2000 * Math.sin(i * 2 * Math.PI / 110)), 44 + i * 2);
  return bytes;
}

it('registers and verifies only the two first-party skill files, and rejects changed inputs', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'map-film-skill-'));
  try {
    const oracle = registerCodeFilmSkill(root, () => {}, skillSource);
    const target = path.join(root, OPEN_DESIGN_CODEX_HOME_RELATIVE, 'skills', CODE_FILM_SKILL_ID);
    expect(fs.readdirSync(target).sort()).toEqual(['SKILL.md', 'scripts']);
    expect(fs.readdirSync(path.join(target, 'scripts'))).toEqual(['speak.mjs']);
    expect(fs.readFileSync(path.join(target, 'SKILL.md'), 'utf8')).toMatch(/步骤清单[\s\S]*预览图/);
    const input = Buffer.from('original manuscript');
    fs.writeFileSync(path.join(root, 'source.md'), input);
    expect(verifyCodeFilmInput(root, root, [{ path: 'source.md', sha256: sha256(input), size: input.length }], oracle))
      .toMatchObject({ skillId: 'map-code-film', sourceSha256: sha256(input) });
    fs.writeFileSync(path.join(root, 'source.md'), Buffer.alloc(input.length, 'x'));
    expect(() => verifyCodeFilmInput(root, root, [{ path: 'source.md', sha256: sha256(input), size: input.length }], oracle))
      .toThrow(/original material/);
    fs.appendFileSync(path.join(target, 'scripts', 'speak.mjs'), 'changed');
    expect(() => verifyCodeFilmInput(root, root, [], oracle)).toThrow(/did not remain intact/);
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

it('the native skill obtains WAV through the scoped tool, without the workspace ticket crossing into the agent', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'map-film-tool-'));
  const fixtureAudio = testWav();
  const upstream = vi.fn<typeof fetch>(async (url, headers) => {
    expect(String(url)).toBe('https://map.example.test/api/design-artifacts/runtime/run-a/workspace/film-narration');
    expect(new Headers(headers?.headers).get('authorization')).toBe('Bearer workspace-secret');
    expect(headers?.redirect).toBe('error');
    if (headers?.body === 'fail') return new Response(null, { status: 503 });
    return new Response(new Uint8Array(fixtureAudio), { headers: { 'content-type': 'audio/wav' } });
  });
  const relay = await startFilmSpeechTool('https://map.example.test/api/design-artifacts/runtime/run-a/workspace/result', 'workspace-secret', upstream);
  try {
    expect(relay.token).not.toContain('workspace-secret');
    expect((await fetch(relay.endpoint, { method: 'POST', body: 'invalid' })).status).toBe(401);
    expect(upstream).not.toHaveBeenCalled();
    expect((await fetch(relay.endpoint, { method: 'POST', headers: { Authorization: `Bearer ${relay.token}` }, body: 'a'.repeat(601) })).status).toBe(400);
    expect(upstream).not.toHaveBeenCalled();
    fs.mkdirSync(path.join(root, 'brief'));
    fs.writeFileSync(path.join(root, 'brief', 'map-film-voice.json'), JSON.stringify({ endpoint: relay.endpoint, token: relay.token }));
    fs.writeFileSync(path.join(root, 'line.txt'), '先讲原稿，再看画面。');
    const tool = path.join(skillSource, 'scripts', 'speak.mjs');
    const invoke = (output: string) => exec(process.execPath, [tool, 'line.txt', output], { cwd: root });
    await invoke('voice/out/1.wav');
    await invoke('voice/out/2.wav');
    expect(upstream).toHaveBeenCalledTimes(1);
    expect(fs.readFileSync(path.join(root, 'voice/out/1.wav'))).toEqual(fixtureAudio);
    expect(relay.includesAudioSha256(sha256(fixtureAudio))).toBe(true);
    fs.writeFileSync(path.join(root, 'line.txt'), 'fail');
    await expect(invoke('voice/out/3.wav')).rejects.toThrow();
    expect(fs.existsSync(path.join(root, 'voice/out/3.wav'))).toBe(false);
  } finally {
    await relay.close();
    fs.rmSync(root, { recursive: true, force: true });
  }
});

it('packages a real two-scene timeline only after checking task narration bytes', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'map-style-film-'));
  try {
    fs.mkdirSync(path.join(root, 'scenes'));
    fs.mkdirSync(path.join(root, 'voice/out'), { recursive: true });
    const wav = testWav(10);
    for (const i of [1, 2]) {
      fs.writeFileSync(path.join(root, 'scenes', `${i}.mjs`),
        'export async function prepare(canvas) {}\nexport function renderFrame(canvas, seconds) { const c=canvas.getContext("2d"); c.fillStyle="#18324f"; c.fillRect(0,0,canvas.width,canvas.height); c.fillStyle="#fff"; c.fillRect(40,40,180,100); }');
      fs.writeFileSync(path.join(root, 'voice/out', `${i}.wav`), wav);
    }
    fs.writeFileSync(path.join(root, 'subtitles_zh.srt'), '1\n00:00:01,000 --> 00:00:06,000\n这是 MAP 的独立成片测试。\n');
    const project = { root, indexes: [1, 2] };
    const signal = new AbortController().signal;
    await expect(packageBrowserFilm(project, 22, true, signal, 'portrait', true,
      { isVerified: () => false, allNew: true })).rejects.toThrow(/verified narration/);
    const result = await packageBrowserFilm(project, 22, true, signal, 'portrait', true,
      { isVerified: (_, hash) => hash === sha256(wav), allNew: true });
    const read = (name: string) => JSON.parse(Buffer.from(result.find(f => f.path === name)!.contentBase64, 'base64').toString());
    expect(read('film.json')).toMatchObject({ platformNarration: true, hasAudio: true, sceneCount: 2 });
    expect(read('film-bundle.json')).toMatchObject({ width: 1080, height: 1920, openingCover: true });
    expect(read('film-bundle.json').durationSec).toBeCloseTo(22, 1);
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
}, 30_000);
