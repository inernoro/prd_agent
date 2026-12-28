import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import {
  BROWSER_SCENE_LIMITS, browserSceneRepairMessage, describeBrowserSceneRejections, findBrowserFilm, findBrowserSceneRejections,
  browserFilmCaptionSource, inspectBrowserSceneProgram, makeBrowserFilmContract, packageBrowserFilm, parseBrowserFilmManifest,
} from '../src/engine/browser-film.js';

const valid = 'export async function prepare(canvas) {}\nexport function renderFrame(canvas, seconds) { return seconds; }\n';
// The shape a copied three.js bundle takes: a valid module whose library code uses clocks and frame loops.
const bundledLibrary = [
  'const SECRET_SOURCE_MARKER = "scene-only-text";',
  'function WebGLAnimation() { let id = null; const loop = t => { id = requestAnimationFrame(loop); }; return { start() { loop(0); } }; }',
  'class Clock { getDelta() { return performance.now() / 1000; } }',
  valid,
].join('\n');

function project(scenes: Record<number, string | Buffer>, manifest: object = { scenes: Object.keys(scenes).map(Number) }) {
  const workspace = fs.mkdtempSync(path.join(os.tmpdir(), 'scene-check-'));
  const root = path.join(workspace, 'mini-city');
  fs.mkdirSync(path.join(root, 'scenes'), { recursive: true });
  fs.writeFileSync(path.join(root, 'browser-film.json'), JSON.stringify(manifest));
  for (const [index, code] of Object.entries(scenes)) fs.writeFileSync(path.join(root, 'scenes', `${index}.mjs`), code);
  return { workspace, root };
}

describe('browser scene packaging check', () => {
  it('names the rule a scene broke instead of a bare "invalid"', () => {
    expect(inspectBrowserSceneProgram(Buffer.from(valid))).toBeUndefined();
    expect(inspectBrowserSceneProgram(Buffer.alloc(0))).toEqual({ kind: 'empty' });
    expect(inspectBrowserSceneProgram(Buffer.from(bundledLibrary)))
      .toEqual({ kind: 'forbidden_identifiers', identifiers: ['performance.now', 'requestAnimationFrame'] });
    const oversized = Buffer.alloc(BROWSER_SCENE_LIMITS.maxBytes + 1, 0x20);
    expect(inspectBrowserSceneProgram(oversized))
      .toEqual({ kind: 'too_large', bytes: BROWSER_SCENE_LIMITS.maxBytes + 1, limitBytes: BROWSER_SCENE_LIMITS.maxBytes });
    const broken = inspectBrowserSceneProgram(Buffer.from('export const a = 1;\nexport function renderFrame( {\n'));
    expect(broken).toMatchObject({ kind: 'syntax', line: expect.any(Number) });
    expect(broken && 'error' in broken ? broken.error : '').toMatch(/^SyntaxError: /);
  });

  it('tells the agent exactly the limits the check enforces', () => {
    const contract = makeBrowserFilmContract(60, 4, false);
    expect(contract.sceneLimits.maxBytesPerScene).toBe(BROWSER_SCENE_LIMITS.maxBytes);
    expect(contract.sceneLimits.forbiddenIdentifiers).toEqual([...BROWSER_SCENE_LIMITS.forbiddenIdentifiers]);
    expect(contract.sceneLimits.libraries).toMatch(/three\.js/);
    // Every identifier the agent is warned about is rejected, and nothing else in a plain scene is.
    for (const identifier of contract.sceneLimits.forbiddenIdentifiers) {
      expect(inspectBrowserSceneProgram(Buffer.from(`${valid}// ${identifier}\n`)))
        .toEqual({ kind: 'forbidden_identifiers', identifiers: [identifier] });
    }
    expect(contract.deliverables.readyManifest).toContain('captionsInFrame');
  });

  it('lists every rejected scene for one repair turn without echoing scene source', () => {
    const { workspace, root } = project({ 1: bundledLibrary, 2: valid }, { scenes: [1, 2, 3] });
    try {
      const film = findBrowserFilm(workspace)!;
      const rejections = findBrowserSceneRejections(film);
      expect(rejections).toEqual([
        { scene: 1, problem: { kind: 'forbidden_identifiers', identifiers: ['performance.now', 'requestAnimationFrame'] } },
        { scene: 3, problem: { kind: 'missing' } },
      ]);
      const message = browserSceneRepairMessage(rejections);
      expect(message).toContain('scenes/1.mjs: the source contains forbidden identifiers: performance.now, requestAnimationFrame');
      expect(message).toContain('scenes/3.mjs: the module file is missing');
      expect(message).toContain(`at most ${BROWSER_SCENE_LIMITS.maxBytes / 1024 / 1024} MiB`);
      expect(message).not.toContain('scenes/2.mjs');
      expect(message).not.toContain('SECRET_SOURCE_MARKER');
      expect(describeBrowserSceneRejections(rejections)).not.toContain('scene-only-text');
      fs.writeFileSync(path.join(root, 'scenes', '3.mjs'), Buffer.alloc(BROWSER_SCENE_LIMITS.maxBytes + 10, 0x20));
      expect(findBrowserSceneRejections(film)[1]).toEqual({
        scene: 3, problem: { kind: 'too_large', bytes: BROWSER_SCENE_LIMITS.maxBytes + 10, limitBytes: BROWSER_SCENE_LIMITS.maxBytes },
      });
    } finally {
      fs.rmSync(workspace, { recursive: true, force: true });
    }
  });

  it('fails packaging with the specific reason before touching audio', async () => {
    const { workspace } = project({ 1: valid, 2: bundledLibrary });
    try {
      await expect(packageBrowserFilm(findBrowserFilm(workspace)!, 30, false, new AbortController().signal))
        .rejects.toMatchObject({
          code: 'design_output_invalid',
          message: expect.stringContaining('Scene 2 has invalid browser animation code: the source contains forbidden identifiers: '
            + 'performance.now, requestAnimationFrame'),
        });
    } finally {
      fs.rmSync(workspace, { recursive: true, force: true });
    }
  });

  it.each([
    [true, {}, 'overlay'],
    [false, {}, 'embedded'],
    [true, { captionsInFrame: true }, 'embedded'],
    [false, { captionsInFrame: false }, 'overlay'],
  ] as const)('prefers the actual film declaration over the template default %s (%j)', (fallback, declaration, expected) => {
    const manifest = parseBrowserFilmManifest(JSON.stringify({ scenes: [1, 2], ...declaration }));
    expect(browserFilmCaptionSource(fallback, { root: '', ...manifest! })).toBe(expected);
  });

  it.each([0, 0.75, 2])('keeps the caption source and records only added silence for a %s second lead-in', async (leadIn) => {
    if (spawnSync('ffmpeg', ['-version']).status !== 0 || spawnSync('ffprobe', ['-version']).status !== 0) {
      console.warn('[skip] ffmpeg/ffprobe not on PATH; the pure overlay decision is covered by the previous case');
      return;
    }
    const { workspace, root } = project({ 1: valid, 2: valid }, { scenes: [1, 2], captionsInFrame: true });
    try {
      fs.mkdirSync(path.join(root, 'voice', 'out'), { recursive: true });
      for (const index of [1, 2]) {
        const samples = 48_000 * 15;
        const wav = Buffer.alloc(44 + samples * 2);
        wav.write('RIFF'); wav.writeUInt32LE(36 + samples * 2, 4); wav.write('WAVEfmt ', 8); wav.writeUInt32LE(16, 16);
        wav.writeUInt16LE(1, 20); wav.writeUInt16LE(1, 22); wav.writeUInt32LE(48_000, 24); wav.writeUInt32LE(96_000, 28);
        wav.writeUInt16LE(2, 32); wav.writeUInt16LE(16, 34); wav.write('data', 36); wav.writeUInt32LE(samples * 2, 40);
        wav.writeInt16LE(1000, 44 + Math.round(leadIn * 48_000) * 2);
        fs.writeFileSync(path.join(root, 'voice', 'out', `${index}.wav`), wav);
      }
      fs.writeFileSync(path.join(root, 'subtitles_zh.srt'), '1\n00:00:03,000 --> 00:00:06,000\n玩具城的早高峰\n');
      const outputs = await packageBrowserFilm(findBrowserFilm(workspace)!, 30, false, new AbortController().signal);
      const bundle = JSON.parse(Buffer.from(outputs.find(file => file.path === 'film-bundle.json')!.contentBase64, 'base64').toString('utf8'));
      expect(bundle.captionSource).toBe('embedded');
      expect(bundle.defaultCaptions).toBe(false);
      expect(bundle.captions.length).toBe(1);
      const added = 2 - leadIn;
      expect(bundle.introPaddingSec).toBe(added);
      expect(bundle.captions[0].fromSec).toBe(3 + added);
      expect(bundle.scenes.map((scene: { durationSec: number }) => scene.durationSec)).toEqual([15 + added, 15]);
    } finally {
      fs.rmSync(workspace, { recursive: true, force: true });
    }
  }, 60_000);
});

describe('executor wiring for scene repair', () => {
  // The executor has no code-film harness; these guards keep the repair turn and the resume note connected.
  const source = fs.readFileSync(path.join(path.dirname(fileURLToPath(import.meta.url)), '../src/executor.ts'), 'utf8');

  it('checks scenes and asks the agent to repair them before packaging', () => {
    const check = source.indexOf('findBrowserSceneRejections(browserProject)');
    const repair = source.indexOf('startFilmTurn(browserSceneRepairMessage(rejections)');
    const packaging = source.indexOf('packageBrowserFilm(browserProject');
    expect(check).toBeGreaterThan(0);
    expect(repair).toBeGreaterThan(check);
    expect(packaging).toBeGreaterThan(repair);
  });

  it('tells a resumed run which scenes were dropped and why', () => {
    expect(source).toMatch(/rejectedScenes: restoredFilm\.rejectedScenes\.map/);
  });
});
