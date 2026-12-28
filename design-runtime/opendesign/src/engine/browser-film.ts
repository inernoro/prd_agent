import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFile, spawn, spawnSync } from 'node:child_process';
import { promisify } from 'node:util';
import { AgentWorkspaceRuntimeError } from '../errors.js';
import { readRegularFileNoFollow } from '../workspace/output-preflight.js';
import { sha256 } from '../workspace/primitives.js';
import type { WorkspacePackageFile } from '../workspace/transfer.js';
import { parseFilmCaptions } from './code-film.js';

const exec = promisify(execFile);
const MiB = 1024 * 1024;
export const BROWSER_FILM_MANIFEST_MAX_BYTES = 8 * 1024;

/**
 * The single source of the scene module limits. The delivery contract tells the agent exactly
 * these values and the packaging check enforces exactly these values, so the two cannot drift.
 */
export const BROWSER_SCENE_LIMITS = {
  maxBytes: 2 * MiB,
  forbiddenIdentifiers: ['Date.now', 'performance.now', 'Math.random', 'requestAnimationFrame', 'fetch', 'XMLHttpRequest',
    'WebSocket', 'localStorage', 'sessionStorage', 'indexedDB', 'importScripts'],
  // The final verdict may run while the host is busy; a slow checker is not a broken scene.
  syntaxCheckMs: 10_000,
} as const;
const LIVE_PREVIEW_SYNTAX_CHECK_MS = 2000;
const forbiddenPattern = new RegExp(`\\b(?:${BROWSER_SCENE_LIMITS.forbiddenIdentifiers
  .map(name => name.replace('.', '\\.')).join('|')})\\b`, 'g');

/** Why a scene module was rejected. Carries no source text, only the rule it broke. */
export type BrowserSceneProblem =
  | { kind: 'missing' }
  | { kind: 'empty' }
  | { kind: 'too_large'; bytes: number; limitBytes: number }
  | { kind: 'forbidden_identifiers'; identifiers: string[] }
  | { kind: 'syntax'; line?: number; error: string }
  | { kind: 'syntax_check_timeout'; limitMs: number }
  | { kind: 'syntax_check_unavailable' };

function sourceProblem(code: Buffer): BrowserSceneProblem | undefined {
  if (code.length === 0) return { kind: 'empty' };
  if (code.length > BROWSER_SCENE_LIMITS.maxBytes) return { kind: 'too_large', bytes: code.length, limitBytes: BROWSER_SCENE_LIMITS.maxBytes };
  const found = new Set(Array.from(code.toString('utf8').matchAll(forbiddenPattern), match => match[0]));
  if (found.size) return { kind: 'forbidden_identifiers', identifiers: BROWSER_SCENE_LIMITS.forbiddenIdentifiers.filter(name => found.has(name)) };
  return undefined;
}

/** Keeps the location and the error class from `node --check`, never the echoed source line. */
function syntaxProblem(stderr: string): BrowserSceneProblem {
  const line = /^\[stdin\]:(\d+)/m.exec(stderr)?.[1];
  const error = /^([A-Za-z]*Error: [^\n]*)/m.exec(stderr)?.[1]?.slice(0, 160) ?? 'SyntaxError';
  return { kind: 'syntax', ...(line ? { line: Number(line) } : {}), error };
}

/** Full verdict for one scene module: source rules first, then the module syntax. */
export function inspectBrowserSceneProgram(code: Buffer): BrowserSceneProblem | undefined {
  const problem = sourceProblem(code);
  if (problem) return problem;
  // 检查模块语法，不加载或执行用户产出的模块。
  const result = spawnSync(process.execPath, ['--input-type=module', '--check'], {
    input: code, timeout: BROWSER_SCENE_LIMITS.syntaxCheckMs, env: {}, stdio: ['pipe', 'ignore', 'pipe'], maxBuffer: 64 * 1024,
  });
  if ((result.error as NodeJS.ErrnoException | undefined)?.code === 'ETIMEDOUT')
    return { kind: 'syntax_check_timeout', limitMs: BROWSER_SCENE_LIMITS.syntaxCheckMs };
  if (result.error) return { kind: 'syntax_check_unavailable' };
  return result.status === 0 ? undefined : syntaxProblem(result.stderr?.toString('utf8') ?? '');
}

export function isValidBrowserSceneProgram(code: Buffer): boolean {
  return inspectBrowserSceneProgram(code) === undefined;
}

export function describeBrowserSceneProblem(problem: BrowserSceneProblem): string {
  switch (problem.kind) {
    case 'missing': return 'the module file is missing';
    case 'empty': return 'the module is empty';
    case 'too_large': return `the module is ${(problem.bytes / MiB).toFixed(2)} MiB, above the ${problem.limitBytes / MiB} MiB limit`;
    case 'forbidden_identifiers': return `the source contains forbidden identifiers: ${problem.identifiers.join(', ')}`;
    case 'syntax': return `the module does not parse${problem.line ? ` (line ${problem.line})` : ''}: ${problem.error}`;
    case 'syntax_check_timeout': return `the syntax check did not finish within ${problem.limitMs / 1000} s`;
    case 'syntax_check_unavailable': return 'the syntax checker could not start';
  }
}

export type BrowserSceneRejection = { scene: number; problem: BrowserSceneProblem };

/** Inspects every declared scene, so one repair turn can fix all of them together. */
export function findBrowserSceneRejections(project: BrowserFilmProject): BrowserSceneRejection[] {
  const rejected: BrowserSceneRejection[] = [];
  for (const scene of project.indexes) {
    const file = path.join(project.root, 'scenes', `${scene}.mjs`);
    const stat = fs.lstatSync(file, { throwIfNoEntry: false });
    if (!stat?.isFile() || fs.realpathSync(file) !== file) {
      rejected.push({ scene, problem: { kind: 'missing' } });
      continue;
    }
    const problem = stat.size > BROWSER_SCENE_LIMITS.maxBytes
      ? { kind: 'too_large' as const, bytes: stat.size, limitBytes: BROWSER_SCENE_LIMITS.maxBytes }
      : inspectBrowserSceneProgram(readRegularFileNoFollow(file, BROWSER_SCENE_LIMITS.maxBytes));
    if (problem) rejected.push({ scene, problem });
  }
  return rejected;
}

/** Every rejected scene with the rule it broke; goes to the run diagnostic, never the source text. */
export function describeBrowserSceneRejections(rejections: BrowserSceneRejection[]): string {
  return rejections.map(({ scene, problem }) =>
    `Scene ${scene} has invalid browser animation code: ${describeBrowserSceneProblem(problem)}`).join('; ');
}

/** The follow-up instruction for the agent. Scene numbers and rules only, no source excerpts. */
export function browserSceneRepairMessage(rejections: BrowserSceneRejection[]): string {
  return [
    'Packaging rejected these scene modules. Fix them now in the same project:',
    ...rejections.map(({ scene, problem }) => `- scenes/${scene}.mjs: ${describeBrowserSceneProblem(problem)}`),
    'Rewrite only the listed scenes/<number>.mjs files. Keep every other scene module, every voice/out WAV, subtitles_zh.srt,'
      + ' TREATMENT.md and browser-film.json unchanged.',
    `Each module must be at most ${BROWSER_SCENE_LIMITS.maxBytes / MiB} MiB, must parse as an ES module, and its source text must not`
      + ` contain any of: ${BROWSER_SCENE_LIMITS.forbiddenIdentifiers.join(', ')} (not in code, comments, strings or copied library code).`,
    'Do not bundle third-party libraries such as three.js; write the drawing directly with Canvas 2D or WebGL so the scene stays'
      + ' deterministic for renderFrame(canvas, seconds).',
  ].join('\n');
}

function checkLiveSceneSyntax(code: Buffer): Promise<boolean> {
  return new Promise(resolve => {
    const child = spawn(process.execPath, ['--input-type=module', '--check'], {
      timeout: LIVE_PREVIEW_SYNTAX_CHECK_MS, env: {}, stdio: ['pipe', 'ignore', 'ignore'],
    });
    child.once('error', () => resolve(false));
    child.once('close', status => resolve(status === 0));
    child.stdin.on('error', () => {});
    child.stdin.end(code);
  });
}

function filmCanvas(aspect?: 'landscape' | 'portrait') {
  return aspect === 'portrait' ? { width: 1080, height: 1920, fps: 24 } : { width: 1920, height: 1080, fps: 24 };
}

export function makeBrowserFilmContract(target: number, scenes: number, trial: boolean, aspect?: 'landscape' | 'portrait') {
  return {
    mode: trial ? 'trial' : 'complete',
    targetSeconds: trial ? Math.max(12, Math.min(45, Math.round(target * 2 / scenes))) : target,
    expectedScenes: trial ? 2 : scenes,
    delivery: 'Organize a playable project with the original style and skill. Render the user\'s source as deterministic Canvas frames and audio assets. Do not encode or render video on the server.',
    projectFolder: '<film-slug>', treatment: 'TREATMENT.md',
    deliverables: {
      readyManifest: 'browser-film.json (JSON object: { "scenes": number[], "captionsInFrame": boolean }; scenes in exact consecutive 1-based'
        + ' playback order. Use one narration subtitle source for the whole film. Set captionsInFrame true when the scene modules draw all narration cues.'
        + ' Set it false when the player should draw the timed cues, and leave narration subtitles out of the scene modules. Keep ordinary titles and graphic text in the scene.)',
      sceneModule: 'scenes/<number>.mjs (self-contained ES module, exports async prepare(canvas) and renderFrame(canvas, seconds); preload any assets from data URLs. No I/O, clocks, random, or animation loops.)'
        + ' Each timestamp must draw a complete frame independently, including transitions and partial text. If a glyph is missing from a strokes table, draw the character with fillText instead of indexing missing data.',
      voiceFile: 'voice/out/<number>.wav (natural narration and any soundtrack for that scene, already aligned). Use the language requested by the user, or the main language of the source. Never narrate a second translation solely because a style sample uses bilingual graphics.',
      captions: 'subtitles_zh.srt (complete timed cues containing only the words spoken in each cue, regardless of the style sample. Put any visual translation in the scene only. For a silent title, the voice WAV still sets its actual duration.)',
    },
    opening: {
      scene: 1, firstFrame: 'A complete, readable cover with title, subtitle, and a visual cue in the original style.',
      hold: 'Keep the full cover visible for about two seconds before the narration and main action.',
    },
    userNotes: {
      file: 'brief/user-film-notes.ndjson',
      scope: 'Read this file before starting each unfinished scene. Each line contains the original user note and the 1-based scenes it can affect. Never revise already finished scenes.',
    },
    canvas: filmCanvas(aspect),
    sceneLimits: {
      maxBytesPerScene: BROWSER_SCENE_LIMITS.maxBytes,
      forbiddenIdentifiers: [...BROWSER_SCENE_LIMITS.forbiddenIdentifiers],
      check: `Packaging rejects a scene module that is larger than ${BROWSER_SCENE_LIMITS.maxBytes} bytes, that does not parse as an ES module,`
        + ' or whose source text contains any forbidden identifier anywhere: code, comments, strings and copied library code alike.',
      libraries: 'Do not bundle or copy third-party libraries such as three.js into a scene. Write the drawing directly with Canvas 2D or'
        + ' WebGL; helpers the scenes share are written per scene and stay small.',
    },
    required: trial ? 'Deliver only the complete title and first content scene. Stop after these two scenes and their audio. The next approved run will resume the project.'
      : 'Deliver all scenes and the complete narration. Preserve any completed source modules and WAV tracks from the checkpoint. Agent writes the project files, the application packages playback.',
  };
}

function invalid(message: string): never {
  throw new AgentWorkspaceRuntimeError('design_output_invalid', message);
}

function regular(file: string, maxBytes: number) {
  if (fs.realpathSync(file) !== file) invalid('Browser film contains a linked output');
  return readRegularFileNoFollow(file, maxBytes);
}

export function parseBrowserFilmManifest(text: string): { indexes: number[]; captionsInFrame?: boolean } | undefined {
  try {
    const manifest = JSON.parse(text) as { scenes?: unknown; captionsInFrame?: unknown } | null;
    const scenes = manifest?.scenes;
    if (Array.isArray(scenes) && scenes.length > 0 && scenes.length <= 40
        && scenes.every((value, index) => value === index + 1)) {
      const captionsInFrame = manifest?.captionsInFrame;
      return typeof captionsInFrame === 'boolean' ? { indexes: scenes, captionsInFrame } : { indexes: scenes };
    }
  } catch {
    // A partially written manifest cannot certify completed scenes.
  }
  return undefined;
}

export function parseBrowserFilmSceneIndexes(text: string): number[] | undefined {
  return parseBrowserFilmManifest(text)?.indexes;
}

export type BrowserFilmProject = { root: string; indexes: number[]; captionsInFrame?: boolean };

export function findBrowserFilm(workspace: string): BrowserFilmProject | undefined {
  const roots = fs.readdirSync(workspace, { withFileTypes: true })
    .filter(entry => entry.isDirectory() && /^[a-z0-9][a-z0-9-]{0,79}$/.test(entry.name))
    .map(entry => path.join(workspace, entry.name))
    .filter(root => fs.lstatSync(path.join(root, 'browser-film.json'), { throwIfNoEntry: false })?.isFile());
  if (!roots.length) return undefined;
  if (roots.length !== 1) invalid('Provide one browser film project');
  const root = roots[0];
  const manifest = parseBrowserFilmManifest(regular(path.join(root, 'browser-film.json'), BROWSER_FILM_MANIFEST_MAX_BYTES).toString('utf8'));
  if (!manifest) invalid('Browser film scene order is invalid');
  return { root, ...manifest };
}

/** The live preview reads artifacts from the active task's isolated workspace. */
export class BrowserFilmProgress {
  private readonly revisions = new Map<string, { signature: string; digest?: string }>();
  private checking = 0;

  constructor(private readonly workspace: string, private readonly count: number) {}

  snapshot() {
    const project = this.project();
    if (!project) return [];
    return Array.from({ length: this.count }, (_, offset) => {
      const index = offset + 1;
      const modulePath = path.join(project, 'scenes', `${index}.mjs`);
      const revision = this.revision(modulePath);
      const status = revision ? this.voiceState(path.join(project, 'voice', 'out', `${index}.wav`)) : 'waiting';
      return { index, status, ...(revision ? { previewRevision: revision } : {}) };
    });
  }

  unfinishedScenes() {
    const project = this.project();
    return Array.from({ length: this.count }, (_, offset) => offset + 1)
      // Existing WAVs also exclude resumed scenes while their source modules warm up.
      .filter(index => !project || this.voiceState(path.join(project, 'voice', 'out', `${index}.wav`)) !== 'ready');
  }

  read(index: number, revision: string): Buffer | undefined {
    if (index < 1 || index > this.count || !/^[a-f0-9]{64}$/.test(revision)) return;
    const project = this.project();
    if (!project) return;
    try {
      const file = path.join(project, 'scenes', `${index}.mjs`);
      if (this.revision(file) !== revision || fs.realpathSync(file) !== file) return;
      const bytes = regular(file, BROWSER_SCENE_LIMITS.maxBytes);
      if (sha256(bytes) === revision) return bytes;
    } catch {
      // The producer can replace a file between the snapshot and the preview request.
    }
  }

  private project(): string | undefined {
    const projects = fs.readdirSync(this.workspace, { withFileTypes: true })
      .filter(entry => entry.isDirectory() && /^[a-z0-9][a-z0-9-]{0,79}$/.test(entry.name))
      .map(entry => path.join(this.workspace, entry.name))
      .filter(root => fs.lstatSync(path.join(root, 'TREATMENT.md'), { throwIfNoEntry: false })?.isFile()
        || fs.lstatSync(path.join(root, 'browser-film.json'), { throwIfNoEntry: false })?.isFile());
    return projects.length === 1 ? projects[0] : undefined;
  }

  private revision(file: string): string | undefined {
    try {
      const stat = fs.lstatSync(file, { throwIfNoEntry: false });
      if (!stat?.isFile() || stat.size === 0 || stat.size > BROWSER_SCENE_LIMITS.maxBytes || fs.realpathSync(file) !== file) return;
      const signature = `${stat.dev}/${stat.ino}/${stat.size}/${stat.mtimeMs}/${stat.ctimeMs}`;
      const cached = this.revisions.get(file);
      if (cached?.signature === signature) return cached.digest;
      if (this.checking >= 2) return;
      const bytes = regular(file, BROWSER_SCENE_LIMITS.maxBytes);
      const revision: { signature: string; digest?: string } = { signature };
      this.revisions.set(file, revision);
      if (sourceProblem(bytes)) return;
      this.checking++;
      void checkLiveSceneSyntax(bytes).then(valid => {
        if (valid) revision.digest = sha256(bytes);
      }).finally(() => { this.checking--; });
    } catch {
      // A preview must not interrupt generation while files are being written.
    }
  }

  private voiceState(file: string): 'drawn' | 'voicing' | 'ready' {
    try {
      const stat = fs.lstatSync(file, { throwIfNoEntry: false });
      if (!stat?.isFile() || fs.realpathSync(file) !== file) return 'drawn';
      if (stat.size < 44 || stat.size > 16 * MiB) return 'voicing';
      const handle = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
      try {
        const header = Buffer.alloc(12);
        const size = fs.fstatSync(handle).size;
        return fs.readSync(handle, header, 0, header.length, 0) === header.length
          && header.toString('ascii', 0, 4) === 'RIFF' && header.toString('ascii', 8, 12) === 'WAVE'
          && header.readUInt32LE(4) + 8 === size ? 'ready' : 'voicing';
      } finally {
        fs.closeSync(handle);
      }
    } catch {
      return 'drawn';
    }
  }
}

function file(path: string, mediaType: string, bytes: Buffer): WorkspacePackageFile {
  return { path, mediaType, size: bytes.length, sha256: sha256(bytes), contentBase64: bytes.toString('base64') };
}

const openingHoldSeconds = 2;
const normalizedSampleRate = 48_000;

function leadingSilence(wav: Buffer): number {
  for (let offset = 12; offset + 8 <= wav.length;) {
    const length = wav.readUInt32LE(offset + 4);
    const start = offset + 8;
    if (wav.toString('ascii', offset, offset + 4) === 'data') {
      const samples = Math.min(normalizedSampleRate * openingHoldSeconds, Math.floor(Math.min(length, wav.length - start) / 2));
      for (let sample = 0; sample < samples; sample++) {
        // -60 dBFS allows negligible decoder noise.
        if (Math.abs(wav.readInt16LE(start + sample * 2)) > 32) return sample / normalizedSampleRate;
      }
      return samples / normalizedSampleRate;
    }
    offset = start + length + (length % 2);
  }
  return 0;
}

/** The delivered film declares its subtitle source. The template is a fallback for older manifests. */
export function browserFilmCaptionSource(templateDefault: boolean, project: BrowserFilmProject): 'embedded' | 'overlay' {
  const captionsInFrame = project.captionsInFrame ?? !templateDefault;
  return captionsInFrame ? 'embedded' : 'overlay';
}

export async function packageBrowserFilm(project: BrowserFilmProject, target: number,
    trial: boolean, signal: AbortSignal, aspect?: 'landscape' | 'portrait', defaultCaptions = true): Promise<WorkspacePackageFile[]> {
  if (trial && project.indexes.length !== 2) invalid('Trial must contain the title and first scene');
  const rejections = findBrowserSceneRejections(project);
  if (rejections.length) invalid(describeBrowserSceneRejections(rejections));
  const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'map-film-audio-'));
  try {
    const scenes: Array<{ code: string; durationSec: number }> = [];
    const formats = { aac: ['-c:a', 'aac', '-b:a', '96k', '-f', 'mp4'], opus: ['-c:a', 'libopus', '-b:a', '64k', '-f', 'webm'] };
    const options = { signal, timeout: 75_000, maxBuffer: 128 * 1024 };
    let elapsed = 0;
    let introPaddingSec = 0;
    const concat: string[] = [];
    for (const index of project.indexes) {
      const code = regular(path.join(project.root, 'scenes', `${index}.mjs`), BROWSER_SCENE_LIMITS.maxBytes);
      const wav = regular(path.join(project.root, 'voice', 'out', `${index}.wav`), 16 * MiB);
      if (wav.toString('ascii', 0, 4) !== 'RIFF' || wav.toString('ascii', 8, 12) !== 'WAVE') invalid(`Scene ${index} has no valid narration`);
      const input = path.join(scratch, `${index}.wav`);
      const pcm = path.join(scratch, `${index}-normalized.wav`);
      fs.writeFileSync(input, wav, { flag: 'wx' });
      await exec('ffmpeg', ['-v', 'error', '-nostdin', '-protocol_whitelist', 'file,pipe', '-i', input,
        '-map', '0:a:0', '-vn', '-ar', '48000', '-ac', '1', '-c:a', 'pcm_s16le', pcm], options);
      let normalized = pcm;
      if (index === 1) {
        const paddingSamples = Math.max(0, Math.round((openingHoldSeconds - leadingSilence(fs.readFileSync(pcm))) * normalizedSampleRate));
        introPaddingSec = paddingSamples / normalizedSampleRate;
        if (paddingSamples > 0) {
          normalized = path.join(scratch, '1-with-opening-hold.wav');
          await exec('ffmpeg', ['-v', 'error', '-nostdin', '-protocol_whitelist', 'file,pipe', '-i', pcm,
            '-af', `adelay=${paddingSamples}S`, '-c:a', 'pcm_s16le', normalized], options);
        }
      }
      const probe = await exec('ffprobe', ['-v', 'error', '-protocol_whitelist', 'file,pipe',
        '-show_entries', 'format=duration', '-of', 'default=nw=1:nk=1', normalized], options);
      const durationSec = Number(probe.stdout.trim());
      if (!Number.isFinite(durationSec) || durationSec <= 0 || durationSec > 180) invalid(`Scene ${index} has invalid audio timing`);
      elapsed += durationSec;
      scenes.push({ code: code.toString('base64'), durationSec });
      concat.push(`file '${path.basename(normalized)}'`);
    }
    if (trial ? elapsed < 12 || elapsed > 45 : Math.abs(elapsed - target) > target * 0.15)
      invalid(`The verified audio lasts ${Math.round(elapsed)} seconds, outside the requested ${trial ? 'trial' : 'film'} duration`);
    fs.writeFileSync(path.join(scratch, 'concat.txt'), concat.join('\n'), { flag: 'wx' });
    const encode = async (format: keyof typeof formats) => {
      const audioName = `${format}.audio`;
      await exec('ffmpeg', ['-v', 'error', '-nostdin', '-protocol_whitelist', 'file,pipe',
        '-f', 'concat', '-safe', '1', '-i', path.join(scratch, 'concat.txt'), '-map', '0:a:0', '-vn',
        ...formats[format], path.join(scratch, audioName)], options);
      return regular(path.join(scratch, audioName), 12 * MiB);
    };
    const [aac, opus] = await Promise.all([encode('aac'), encode('opus')]);
    const captions = parseFilmCaptions(regular(path.join(project.root, 'subtitles_zh.srt'), 128 * 1024).toString('utf8'), elapsed - introPaddingSec)
      .map(cue => ({ ...cue, fromSec: Math.max(openingHoldSeconds, cue.fromSec + introPaddingSec), toSec: cue.toSec + introPaddingSec }))
      .filter(cue => cue.toSec > cue.fromSec);
    if (!captions.length) invalid('Browser film is missing timed captions');
    const metadata = { durationSec: elapsed, sceneCount: scenes.length, hasAudio: true, captionsBurnedIn: false, hasSubtitleFreePreview: false, captions };
    const captionSource = browserFilmCaptionSource(defaultCaptions, project);
    const bundle = { version: 1, ...filmCanvas(aspect), durationSec: elapsed, openingCover: true, openingHoldSeconds, introPaddingSec,
      captionSource, defaultCaptions: captionSource === 'overlay', scenes,
      aac: aac.toString('base64'), opus: opus.toString('base64'), captions };
    return [file('film-bundle.json', 'application/json', Buffer.from(JSON.stringify(bundle))),
      file('film.json', 'application/json', Buffer.from(JSON.stringify(metadata)))];
  } finally {
    fs.rmSync(scratch, { recursive: true, force: true });
  }
}
