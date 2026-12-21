import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

import { readRegularFileNoFollow } from '../workspace/output-preflight.js';
import { sha256 } from '../workspace/primitives.js';
import { hasCompletedMovie } from './film-recovery.js';
import {
  BROWSER_FILM_MANIFEST_MAX_BYTES, describeBrowserSceneProblem, inspectBrowserSceneProgram, parseBrowserFilmSceneIndexes,
} from './browser-film.js';

const MIB = 1024 * 1024;
// A project retains separate scene encodes and uncompressed narration. Its
// working set can be larger than the final film even before the preview exists.
const MAX_PROJECT_BYTES = 80 * MIB;
export const MAX_CHECKPOINT_BYTES = Math.ceil(MAX_PROJECT_BYTES / 3) * 4 + 256 * 1024;
const MAX_STORE_BYTES = 3 * MAX_CHECKPOINT_BYTES;
const MAX_FILE_COUNT = 160;
const MAX_NODES = 512;
const RETENTION_MS = 24 * 60 * 60 * 1000;
const SLUG = /^[a-z0-9][a-z0-9-]{0,79}$/;
const FILE_SEGMENT = /^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,100}$/;
const RUN_ID = /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,127}$/;
const EXTENSIONS = new Set(['.md', '.txt', '.json', '.html', '.css', '.js', '.mjs', '.ts', '.svg', '.sh', '.py',
  '.png', '.jpg', '.webp', '.wav', '.mp3', '.srt', '.woff', '.woff2', '.ttf', '.mp4']);
const OMIT_DIRECTORIES = new Set(['node_modules', 'venv', '__pycache__', 'cache']);

type CheckpointFile = { path: string; sha: string; bytes: string };
type ProjectCheckpoint = { owner: string; inputHash: string; project: string; files: CheckpointFile[]; plannedScenes?: number };

function plannedSceneCount({ plannedScenes: n }: ProjectCheckpoint) {
  return n !== undefined && Number.isInteger(n) && (n === 2 || (n >= 4 && n <= 40)) ? n : undefined;
}

// A pause can freeze the writer in the middle of the last file. For recovery only,
// omit that fragment when MAP has a plan. A complete JSON document with an invalid
// scene order must still fail validation. Never swallow a file digest mismatch.
function checkpointManifest(checkpoint: ProjectCheckpoint): { indexes?: number[]; partial?: boolean } | undefined {
  const file = checkpoint.files.find(item => item.path === 'browser-film.json');
  if (!file) return;
  const bytes = decode(file);
  if (bytes.length > BROWSER_FILM_MANIFEST_MAX_BYTES) return {};
  const text = bytes.toString('utf8');
  const indexes = parseBrowserFilmSceneIndexes(text);
  if (!indexes && plannedSceneCount(checkpoint)) {
    try { JSON.parse(text); } catch { return { partial: true }; }
  }
  return { indexes };
}

// The agent writes browser-film.json last. Until then use only the count supplied by
// MAP, never filenames, to protect completed pairs. This is NOT a delivery manifest.
function checkpointScenes(checkpoint: ProjectCheckpoint): number[] | undefined {
  const manifest = checkpointManifest(checkpoint);
  if (manifest && !manifest.partial) return manifest.indexes;
  const n = plannedSceneCount(checkpoint);
  return n ? Array.from({ length: n }, (_, offset) => offset + 1) : undefined;
}

export function filmProjectInputHash(instruction: string, inputs: ReadonlyArray<{path: string; sha256: string}>): string {
  return sha256(JSON.stringify([instruction, inputs.map(input => [input.path, input.sha256])]));
}

function isNarration(relative: string): boolean {
  return /^(?:voice|narration|tts)\/(?:[^/]+\/)*[^/]+\.wav$/i.test(relative);
}

function isSceneVideo(relative: string): boolean {
  return /^scenes\/(?:[1-9]\d?|100)\.mp4$/.test(relative);
}

function isSceneProgram(relative: string): boolean {
  return /^scenes\/[1-9]\d?\.mjs$/.test(relative);
}

function isCompletedAsset(relative: string, bytes: Buffer): boolean {
  if (isSceneVideo(relative)) return hasCompletedMovie(bytes);
  if (!isNarration(relative) || bytes.length <= 44 || bytes.toString('ascii', 0, 4) !== 'RIFF'
    || bytes.toString('ascii', 8, 12) !== 'WAVE' || bytes.readUInt32LE(4) + 8 !== bytes.length) return false;
  let format = false;
  let data = false;
  for (let offset = 12; offset < bytes.length;) {
    if (bytes.length - offset < 8) return false;
    const tag = bytes.toString('ascii', offset, offset + 4);
    const size = bytes.readUInt32LE(offset + 4);
    if (size + (size % 2) > bytes.length - offset - 8) return false;
    format ||= tag === 'fmt ' && size >= 16;
    data ||= tag === 'data' && size > 0;
    offset += 8 + size + (size % 2);
  }
  return format && data;
}

function decode(file: CheckpointFile): Buffer {
  const bytes = Buffer.from(file.bytes, 'base64');
  if (sha256(bytes) !== file.sha) throw new Error('Film checkpoint file digest mismatch');
  return bytes;
}

type SceneAudit = { completed: CheckpointFile[]; rejected: Array<{ scene: number; path: string; reason: string }> };

/**
 * Splits a checkpoint into finished assets and browser scene programs that failed the packaging
 * check. A rejected program is never handed back to a resumed run: left in place, it looks like a
 * finished scene next to its narration and the resumed run packages the same failure again.
 */
function auditAssets(checkpoint: ProjectCheckpoint): SceneAudit {
  const saved = checkpoint.files.filter(file => (isNarration(file.path) || isSceneVideo(file.path))
    && isCompletedAsset(file.path, decode(file)));
  return auditPrograms(checkpoint, saved);
}

function auditPrograms(checkpoint: ProjectCheckpoint, saved: CheckpointFile[]): SceneAudit {
  const indexes = checkpointScenes(checkpoint);
  if (!indexes) return { completed: saved, rejected: [] };
  const finishedPaths = new Set(saved.map(file => file.path));
  const rejected: SceneAudit['rejected'] = [];
  const programs: CheckpointFile[] = [];
  for (const scene of indexes) {
    const program = checkpoint.files.find(file => file.path === `scenes/${scene}.mjs`);
    if (!program) continue;
    const problem = inspectBrowserSceneProgram(decode(program));
    if (problem) rejected.push({ scene, path: program.path, reason: describeBrowserSceneProblem(problem) });
    else if (finishedPaths.has(`voice/out/${scene}.wav`)) programs.push(program);
  }
  return { completed: saved.concat(programs), rejected };
}

function completedAssets(checkpoint: ProjectCheckpoint): CheckpointFile[] {
  return auditAssets(checkpoint).completed;
}

function summarize(checkpoint: ProjectCheckpoint, saved = completedAssets(checkpoint)) {
  const plan = checkpoint.files.find(file => file.path === 'scenes/plan.json');
  const indexes = new Set(saved.filter(file => isSceneVideo(file.path)).map(file => Number(path.parse(file.path).name)));
  const browserIndexes = new Set(saved.filter(file => isSceneProgram(file.path)).map(file => Number(path.parse(file.path).name)));
  const browserOrder = checkpointManifest(checkpoint)?.indexes;
  let incompleteScene: number | undefined;
  if (browserOrder && browserIndexes.size > 0 && browserOrder.length === browserIndexes.size + 1) {
    incompleteScene = browserOrder.find(index => !browserIndexes.has(index));
  } else if (plan && indexes.size >= 1) {
    try {
      const entries: unknown = JSON.parse(decode(plan).toString('utf8'));
      if (Array.isArray(entries) && entries.length <= 100 && entries.length === indexes.size + 1
          && entries.every((index, offset) => index === offset + 1)
          && [...indexes].every(index => entries.includes(index))) {
        incompleteScene = entries.find(index => !indexes.has(index));
      }
    } catch {
      // Other native projects can still retain progress without an ordered scene plan.
    }
  }
  return {
    completedScenes: new Set(saved.filter(file => isSceneVideo(file.path) || isSceneProgram(file.path))
      .map(file => Number(path.parse(file.path).name))).size,
    narrationClips: saved.filter(file => isNarration(file.path)).length,
    ...(incompleteScene ? { incompleteScene } : {}),
  };
}

function savedFilmProgress(checkpoint: ProjectCheckpoint, confirmed?: Set<string>) {
  const indexes = checkpointScenes(checkpoint);
  if (!indexes?.length) return;
  // Only show what restore() will actually protect, including gaps in the middle.
  const completed = confirmed ? checkpoint.files.filter(file => confirmed.has(file.path)) : completedAssets(checkpoint);
  let size = 0;
  const programs = new Map<number, { revision: string; source: Buffer }>();
  const scenes = indexes.map(index => {
    const file = completed.find(entry => entry.path === `scenes/${index}.mjs`);
    if (!file) return { index, status: 'waiting' };
    const source = decode(file);
    size += source.byteLength;
    programs.set(index, { revision: file.sha, source });
    return { index, status: 'ready', previewRevision: file.sha };
  });
  return {
    size, snapshot: () => scenes,
    read(index: number, revision: string) {
      const program = programs.get(index);
      return program?.revision === revision ? program.source : undefined;
    },
  };
}

export class FilmProjectCheckpointStore {
  // Reuse validated counts and scene paths only for the exact snapshot we just captured.
  private latest?: { digest: string; confirmed: Set<string>; summary: ReturnType<typeof summarize> };

  // A paused tab requests the manifest and several individual frames. Cache only the
  // validated scene modules for the last checkpoint, never its audio or the JSON snapshot.
  private lastPreview?: { identity: string; progress: NonNullable<ReturnType<typeof savedFilmProgress>> };
  private releasePreview?: NodeJS.Timeout;

  constructor(readonly directory: string) {}

  preview(runId: string, ownerDigest: string) {
    const target = this.file(runId);
    if (!target || !/^[a-f0-9]{64}$/.test(ownerDigest)) return;
    try {
      const stat = fs.lstatSync(target, { throwIfNoEntry: false });
      if (!stat?.isFile() || Date.now() - stat.mtimeMs >= RETENTION_MS) return;
      const identity = [runId, ownerDigest, stat.ino, stat.size, stat.mtimeMs, stat.ctimeMs].join(':');
      if (this.lastPreview?.identity === identity) return this.lastPreview.progress;
      const bytes = this.exportSnapshot(runId);
      if (!bytes) return;
      const checkpoint = JSON.parse(bytes.toString('utf8')) as ProjectCheckpoint;
      if (sha256(Buffer.from(checkpoint.owner)) !== ownerDigest) return;
      const confirmed = this.latest?.digest === sha256(bytes) ? this.latest.confirmed : undefined;
      const progress = savedFilmProgress(checkpoint, confirmed);
      if (progress && progress.size <= 8 * MIB) {
        clearTimeout(this.releasePreview);
        this.lastPreview = { identity, progress };
        this.releasePreview = setTimeout(() => { this.lastPreview = undefined; }, 45_000).unref();
      }
      return progress;
    } catch {
      // A rotated or damaged checkpoint cannot be used for preview.
      return;
    }
  }

  capture(runId: string, owner: string, inputHash: string, workspace: string, plannedScenes?: number): boolean {
    const output = this.file(runId);
    if (!output) return false;
    const projects = fs.readdirSync(workspace, { withFileTypes: true }).filter(entry => entry.isDirectory()
      && SLUG.test(entry.name)
      && fs.lstatSync(path.join(workspace, entry.name, 'TREATMENT.md'), { throwIfNoEntry: false })?.isFile());
    if (projects.length !== 1) return false;
    const project = projects[0].name;
    const root = path.join(workspace, project);
    if (fs.realpathSync(root) !== root) return false;
    let total = 0;
    let nodes = 0;
    const files: CheckpointFile[] = [];
    const walk = (directory: string, prefix: string, depth: number) => {
      if (depth > 5) return;
      for (const entry of fs.readdirSync(directory, { withFileTypes: true })) {
        if (++nodes > MAX_NODES) throw new Error('Film checkpoint has too many workspace entries');
        if (!FILE_SEGMENT.test(entry.name) || /^\s*(?:credentials|secrets?|tokens?)\./i.test(entry.name)) continue;
        const absolute = path.join(directory, entry.name);
        const relative = prefix + entry.name;
        if (entry.isDirectory() && !OMIT_DIRECTORIES.has(entry.name)) walk(absolute, relative + '/', depth + 1);
        const extension = path.extname(entry.name).toLowerCase();
        if (!entry.isFile() || !EXTENSIONS.has(extension) || (extension === '.mp4' && !isSceneVideo(relative))) continue;
        const stat = fs.lstatSync(absolute, { throwIfNoEntry: false });
        if (!stat?.isFile() || stat.size === 0 || fs.realpathSync(absolute) !== absolute) continue;
        if (stat.size > MAX_PROJECT_BYTES) throw new Error('Film checkpoint file exceeds the workspace storage limit');
        const bytes = readRegularFileNoFollow(absolute, MAX_PROJECT_BYTES);
        if ((isNarration(relative) || isSceneVideo(relative)) && !isCompletedAsset(relative, bytes)) continue;
        if (total + bytes.length > MAX_PROJECT_BYTES || files.length >= MAX_FILE_COUNT)
          throw new Error('Film checkpoint exceeds the workspace storage limit');
        total += bytes.length;
        files.push({ path: relative, sha: sha256(bytes), bytes: bytes.toString('base64') });
      }
    };
    walk(root, '', 1);
    if (!files.some(file => file.path === 'TREATMENT.md') || !files.some(file => isNarration(file.path) || isSceneVideo(file.path))) return false;
    const metadata = { owner, inputHash, project, plannedScenes };
    const checkpoint: ProjectCheckpoint = { ...metadata, files };
    // Keep the original JSON wire format, without building a second full Base64 string
    // and a third full UTF-8 buffer. Only the already encoded Base64 bypasses JSON escaping.
    const parts = [JSON.stringify(metadata).slice(0, -1), ',"files":['];
    for (const [i, file] of files.entries()) {
      if (i > 0) parts.push(',');
      parts.push(JSON.stringify({ path: file.path, sha: file.sha }).slice(0, -1), ',"bytes":"', file.bytes, '"}');
    }
    parts.push(']}');
    if (!this.retain(output, parts)) return false;
    const hash = createHash('sha256');
    for (const part of parts) hash.update(part);
    // walk already checked the media headers and sizes. Program checks still apply.
    const media = files.filter(file => isNarration(file.path) || isSceneVideo(file.path));
    const saved = auditPrograms(checkpoint, media).completed;
    this.latest = { digest: hash.digest('hex'), confirmed: new Set(saved.map(file => file.path)), summary: summarize(checkpoint, saved) };
    return true;
  }

  exportSnapshot(runId: string): Buffer | undefined {
    const target = this.file(runId);
    if (!target) return undefined;
    const stat = fs.lstatSync(target, { throwIfNoEntry: false });
    if (!stat?.isFile() || Date.now() - stat.mtimeMs >= RETENTION_MS) return undefined;
    return readRegularFileNoFollow(target, MAX_CHECKPOINT_BYTES);
  }

  importSnapshot(runId: string, serialized: Buffer, capturedAt = Date.now()): boolean {
    const target = this.file(runId);
    if (!Number.isSafeInteger(capturedAt) || Date.now() - capturedAt >= RETENTION_MS) return false;
    if (!target || serialized.length > MAX_CHECKPOINT_BYTES) return false;
    try {
      const checkpoint = JSON.parse(serialized.toString('utf8')) as ProjectCheckpoint;
      if (!SLUG.test(checkpoint.project) || !checkpoint.owner || !/^[a-f0-9]{64}$/.test(checkpoint.inputHash)
        || !Array.isArray(checkpoint.files) || checkpoint.files.length > MAX_FILE_COUNT) return false;
      const paths = new Set<string>();
      let bytes = 0;
      for (const file of checkpoint.files) {
        if (!file.path.split('/').every(segment => FILE_SEGMENT.test(segment)) || paths.has(file.path)
          || !EXTENSIONS.has(path.extname(file.path).toLowerCase())) return false;
        paths.add(file.path);
        bytes += decode(file).length;
        if (bytes > MAX_PROJECT_BYTES) return false;
      }
      const saved = completedAssets(checkpoint);
      if (!paths.has('TREATMENT.md') || !saved.length) return false;
      const incoming = summarize(checkpoint, saved);
      const current = this.inspect(runId);
      if (current && current.completedScenes >= incoming.completedScenes && current.narrationClips >= incoming.narrationClips) return true;
      return this.retain(target, [serialized], Math.min(Date.now(), capturedAt));
    } catch {
      return false;
    }
  }

  private retain(output: string, parts: readonly (string | Buffer)[], capturedAt?: number): boolean {
    const length = parts.reduce((sum, part) => sum + Buffer.byteLength(part), 0);
    if (length > MAX_CHECKPOINT_BYTES) return false;
    fs.mkdirSync(this.directory, { recursive: true, mode: 0o700 });
    const entries = fs.readdirSync(this.directory, { withFileTypes: true }).filter(entry => entry.isFile() && entry.name.endsWith('.json'))
      .map(entry => {
        const file = path.join(this.directory, entry.name);
        return { file, stat: fs.lstatSync(file) };
      }).sort((first, second) => first.stat.mtimeMs - second.stat.mtimeMs);
    let used = entries.reduce((sum, entry) => sum + (entry.file === output ? 0 : entry.stat.size), length);
    for (const { file, stat } of entries) {
      if (file !== output && (Date.now() - stat.mtimeMs >= RETENTION_MS || used > MAX_STORE_BYTES)) {
        fs.rmSync(file, { force: true });
        used -= stat.size;
      }
    }
    const pending = output + '.pending';
    fs.rmSync(pending, { force: true });
    try {
      const fd = fs.openSync(pending, 'wx', 0o600);
      try {
        for (const part of parts) fs.writeFileSync(fd, part);
        // Reopening a cloud checkpoint must not start another day of retention.
        if (capturedAt !== undefined) fs.futimesSync(fd, capturedAt / 1000, capturedAt / 1000);
      } finally {
        fs.closeSync(fd);
      }
      fs.renameSync(pending, output);
    } finally {
      fs.rmSync(pending, { force: true });
    }
    return true;
  }

  inspect(runId: string) {
    const snapshot = this.exportSnapshot(runId);
    return snapshot ? this.inspectSnapshot(snapshot) : undefined;
  }

  inspectSnapshot(bytes: Buffer) {
    if (this.latest && sha256(bytes) === this.latest.digest) return { ...this.latest.summary };
    return summarize(JSON.parse(bytes.toString('utf8')) as ProjectCheckpoint);
  }

  restore(runId: string, owner: string, inputHash: string, workspace: string, revisionScene?: number) {
    const checkpoint = this.read(runId);
    if (!checkpoint || checkpoint.owner !== owner || checkpoint.inputHash !== inputHash || !SLUG.test(checkpoint.project)) return undefined;
    const root = path.join(workspace, checkpoint.project);
    const protectedMedia: Array<{ absolute: string; sha: string; size: number }> = [];
    const { completed, rejected } = auditAssets(checkpoint);
    const manifest = checkpointManifest(checkpoint);
    const completedPaths = new Set(completed.map(file => file.path));
    const rejectedPaths = new Set(rejected.map(scene => scene.path));
    if (revisionScene !== undefined && !completedPaths.has(`scenes/${revisionScene}.mjs`)) return undefined;
    fs.mkdirSync(root, { mode: 0o755 });
    for (const file of checkpoint.files) {
      if (file.path === 'browser-film.json' && manifest?.partial) continue;
      if (file.path === `scenes/${revisionScene}.mjs` || file.path === `voice/out/${revisionScene}.wav`) continue;
      if (rejectedPaths.has(file.path)) continue;
      if (file.path.split('/').some(segment => !FILE_SEGMENT.test(segment))) throw new Error('Invalid film checkpoint path');
      const destination = path.join(root, file.path);
      const bytes = decode(file);
      fs.mkdirSync(path.dirname(destination), { recursive: true, mode: 0o755 });
      fs.writeFileSync(destination, bytes, { flag: 'wx', mode: 0o644 });
      if (completedPaths.has(file.path)) protectedMedia.push({ absolute: destination, sha: file.sha, size: bytes.length });
    }
    return { root, protectedMedia, rejectedScenes: rejected, ...summarize(checkpoint, completed) };
  }

  static hasCompletedScene(root: string, index: number): boolean {
    const directory = path.join(root, 'scenes');
    const file = path.join(directory, `${index}.mp4`);
    return fs.lstatSync(file, { throwIfNoEntry: false })?.isFile() === true && fs.realpathSync(file) === file
      && hasCompletedMovie(readRegularFileNoFollow(file, MAX_PROJECT_BYTES));
  }

  private read(runId: string): ProjectCheckpoint | undefined {
    const bytes = this.exportSnapshot(runId);
    return bytes ? JSON.parse(bytes.toString('utf8')) as ProjectCheckpoint : undefined;
  }

  private file(runId: string): string | undefined {
    return RUN_ID.test(runId) ? path.join(this.directory, runId + '.json') : undefined;
  }
}
