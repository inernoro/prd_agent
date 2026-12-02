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
const unsafeAnimation = /\b(?:Date\.now|performance\.now|Math\.random|requestAnimationFrame|fetch|XMLHttpRequest|WebSocket|localStorage|sessionStorage|indexedDB|importScripts)\b/;

function browserSceneCodeAllowed(code: Buffer): boolean {
  return code.length > 0 && code.length <= 2 * MiB && !unsafeAnimation.test(code.toString('utf8'));
}

export function isValidBrowserSceneProgram(code: Buffer): boolean {
  if (!browserSceneCodeAllowed(code)) return false;
  // 检查模块语法，不加载或执行用户产出的模块。
  return spawnSync(process.execPath, ['--input-type=module', '--check'], {
    input: code, timeout: 2000, env: {}, stdio: ['pipe', 'ignore', 'ignore'],
  }).status === 0;
}

function checkLiveSceneSyntax(code: Buffer): Promise<boolean> {
  return new Promise(resolve => {
    const child = spawn(process.execPath, ['--input-type=module', '--check'], {
      timeout: 2000, env: {}, stdio: ['pipe', 'ignore', 'ignore'],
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
      readyManifest: 'browser-film.json (JSON object: { "scenes": number[] } in exact consecutive 1-based playback order)',
      sceneModule: 'scenes/<number>.mjs (self-contained ES module, exports async prepare(canvas) and renderFrame(canvas, seconds); preload any assets from data URLs. No I/O, clocks, random, or animation loops.)',
      voiceFile: 'voice/out/<number>.wav (natural narration and any soundtrack for that scene, already aligned)',
      captions: 'subtitles_zh.srt (complete timed subtitle cues synchronized to the delivered narration. For a silent title, the voice WAV still sets its actual duration.)',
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

export function parseBrowserFilmSceneIndexes(text: string): number[] | undefined {
  try {
    const manifest = JSON.parse(text) as { scenes?: unknown } | null;
    const scenes = manifest?.scenes;
    if (Array.isArray(scenes) && scenes.length > 0 && scenes.length <= 40
        && scenes.every((value, index) => value === index + 1)) return scenes;
  } catch {
    // A partially written manifest cannot certify completed scenes.
  }
  return undefined;
}

export function findBrowserFilm(workspace: string): { root: string; indexes: number[] } | undefined {
  const roots = fs.readdirSync(workspace, { withFileTypes: true })
    .filter(entry => entry.isDirectory() && /^[a-z0-9][a-z0-9-]{0,79}$/.test(entry.name))
    .map(entry => path.join(workspace, entry.name))
    .filter(root => fs.lstatSync(path.join(root, 'browser-film.json'), { throwIfNoEntry: false })?.isFile());
  if (!roots.length) return undefined;
  if (roots.length !== 1) invalid('Provide one browser film project');
  const root = roots[0];
  const indexes = parseBrowserFilmSceneIndexes(regular(path.join(root, 'browser-film.json'), 8 * 1024).toString('utf8'));
  if (!indexes) invalid('Browser film scene order is invalid');
  return { root, indexes };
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
      const bytes = regular(file, 2 * MiB);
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
      if (!stat?.isFile() || stat.size === 0 || stat.size > 2 * MiB || fs.realpathSync(file) !== file) return;
      const signature = `${stat.dev}/${stat.ino}/${stat.size}/${stat.mtimeMs}/${stat.ctimeMs}`;
      const cached = this.revisions.get(file);
      if (cached?.signature === signature) return cached.digest;
      if (this.checking >= 2) return;
      const bytes = regular(file, 2 * MiB);
      const revision: { signature: string; digest?: string } = { signature };
      this.revisions.set(file, revision);
      if (!browserSceneCodeAllowed(bytes)) return;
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

export async function packageBrowserFilm(project: { root: string; indexes: number[] }, target: number,
    trial: boolean, signal: AbortSignal, aspect?: 'landscape' | 'portrait', defaultCaptions = true): Promise<WorkspacePackageFile[]> {
  if (trial && project.indexes.length !== 2) invalid('Trial must contain the title and first scene');
  const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'map-film-audio-'));
  try {
    const scenes: Array<{ code: string; durationSec: number }> = [];
    const formats = { aac: ['-c:a', 'aac', '-b:a', '96k', '-f', 'mp4'], opus: ['-c:a', 'libopus', '-b:a', '64k', '-f', 'webm'] };
    const options = { signal, timeout: 75_000, maxBuffer: 128 * 1024 };
    let elapsed = 0;
    let introPaddingSec = 0;
    const concat: string[] = [];
    for (const index of project.indexes) {
      const code = regular(path.join(project.root, 'scenes', `${index}.mjs`), 2 * MiB);
      if (!isValidBrowserSceneProgram(code)) invalid(`Scene ${index} has invalid browser animation code`);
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
    const bundle = { version: 1, ...filmCanvas(aspect), durationSec: elapsed, openingCover: true, openingHoldSeconds, defaultCaptions, scenes,
      aac: aac.toString('base64'), opus: opus.toString('base64'), captions };
    return [file('film-bundle.json', 'application/json', Buffer.from(JSON.stringify(bundle))),
      file('film.json', 'application/json', Buffer.from(JSON.stringify(metadata)))];
  } finally {
    fs.rmSync(scratch, { recursive: true, force: true });
  }
}
