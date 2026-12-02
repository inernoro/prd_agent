import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { BrowserFilmProgress, makeBrowserFilmContract } from '../src/engine/browser-film.js';

describe('browser film delivery and live preview', () => {
  it('declares the trial and complete deliveries separately', () => {
    expect(makeBrowserFilmContract(60, 4, true)).toMatchObject({ mode: 'trial', targetSeconds: 30, expectedScenes: 2 });
    expect(makeBrowserFilmContract(60, 4, false)).toMatchObject({ mode: 'complete', targetSeconds: 60, expectedScenes: 4 });
  });

  it('publishes only actual work and rejects obsolete file revisions', async () => {
    const workspace = mkdtempSync(path.join(os.tmpdir(), 'map-progress-'));
    try {
      const project = path.join(workspace, 'adr-film');
      const scenes = path.join(project, 'scenes');
      const voice = path.join(project, 'voice', 'out');
      const progress = new BrowserFilmProgress(workspace, 2);
      expect(progress.snapshot()).toEqual([]);
      mkdirSync(scenes, { recursive: true });
      mkdirSync(voice, { recursive: true });
      writeFileSync(path.join(project, 'TREATMENT.md'), '# ADR');
      const scenePath = path.join(scenes, '1.mjs');
      const program = 'export const prepare = () => {}; export const renderFrame = () => {};';
      writeFileSync(scenePath, program);
      expect(progress.snapshot()[0].status).toBe('waiting');
      await vi.waitFor(() => expect(progress.snapshot()[0].status).toBe('drawn'));
      const ready = progress.snapshot();
      expect(ready[0]).toMatchObject({ index: 1, status: 'drawn' });
      expect(ready[1]).toEqual({ index: 2, status: 'waiting' });
      const revision = ready[0].previewRevision!;
      expect(progress.read(1, revision)?.toString()).toBe(program);
      expect(progress.read(2, revision)).toBeUndefined();
      const wave = Buffer.alloc(46);
      wave.write('RIFF', 0);
      wave.write('WAVE', 8);
      const audio = path.join(voice, '1.wav');
      writeFileSync(audio, wave);
      expect(progress.snapshot()[0].status).toBe('voicing');
      wave.writeUInt32LE(38, 4);
      writeFileSync(audio, wave);
      expect(progress.snapshot()[0].status).toBe('ready');
      writeFileSync(scenePath, program + '\n// another revision');
      expect(progress.read(1, revision)).toBeUndefined();
      await vi.waitFor(() => expect(progress.snapshot()[0].status).toBe('ready'));
      expect(progress.snapshot()[0].previewRevision).not.toBe(revision);
    } finally {
      rmSync(workspace, { recursive: true, force: true });
    }
  });
});
