import { describe, expect, it, vi } from 'vitest';
import type { Collection, FindOptions } from 'mongodb';
import { DesignLibraryCheckpoints, libraryCheckpointStats, type LibraryCheckpoint } from '../../src/services/design-library-checkpoint.js';

describe('设计库快照的分批核验', () => {
  it.each(['stalled', 'deadline', 'short', 'missing', 'gap'] as const)('失败后不写半份快照，下一笔仍能保存 · %s', async failure => {
    let broken = true;
    const controller = new AbortController();
    const alarm = vi.spyOn(AbortSignal, 'timeout').mockReturnValueOnce(controller.signal);
    const replaceOne = vi.fn();
    const createIndex = vi.fn().mockResolvedValue('ok');
    const rows = failure === 'deadline' ? 20_000 : 1024;
    const find = vi.fn((_query, options: FindOptions) => {
      expect(options).toMatchObject({ timeoutMS: 1500, timeoutMode: 'iteration' });
      if (broken) expect(options.signal).toBe(controller.signal);
      return {
        sort() { return this; },
        batchSize() { return this; },
        async *[Symbol.asyncIterator]() {
          for (let revision = 1; revision <= rows; revision++) {
            if (broken && revision === 33) {
              if (failure === 'stalled') throw Object.assign(new Error('private detail'), { name: 'MongoOperationTimeoutError' });
              if (failure === 'short') return;
              if (failure === 'gap') continue;
              if (failure === 'missing') { yield { revision }; return; }
            }
            yield { revision, request: { key: String(revision), fingerprint: 'not-for-logs' } };
          }
          // Also reject a cursor which ignores cancellation and returns a complete prefix.
          if (broken && failure === 'deadline') controller.abort();
        },
      };
    });
    const snapshots = new DesignLibraryCheckpoints(
      async () => ({ createIndex, find }) as unknown as Collection<{ _id: string; projectId: string; revision: number }>,
      async () => ({ createIndex, replaceOne }) as unknown as Collection<LibraryCheckpoint>,
    );
    const before = libraryCheckpointStats();
    try {
      await expect(snapshots.schedule('project', rows, () => 'cards')).rejects.toThrow();
      expect(alarm).toHaveBeenCalledWith(failure === 'deadline' ? 12_000 : 3000);
      expect(find).toHaveBeenCalledTimes(1);
      expect(replaceOne).not.toHaveBeenCalled();
      const fault = { stalled: 'proofTimeout', deadline: 'proofLimit', missing: 'proofInvalid',
        short: 'proofIncomplete', gap: 'proofInvalid' } as const;
      const key = fault[failure];
      expect(libraryCheckpointStats()).toMatchObject({
        proofError: before.proofError + 1, [key]: before[key] + 1,
        proofComplete: before.proofComplete, written: before.written,
      });
      broken = false;
      await snapshots.schedule('project', rows, () => 'cards');
      expect(replaceOne).toHaveBeenCalledTimes(1);
      expect(libraryCheckpointStats().proofComplete).toBe(before.proofComplete + 1);
      expect(JSON.stringify(libraryCheckpointStats())).not.toMatch(/private detail|not-for-logs/);
    } finally {
      alarm.mockRestore();
      await snapshots.finish();
    }
  });
});
