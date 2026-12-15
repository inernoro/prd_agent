import { describe, it, expect } from 'vitest';
import { runDeploymentLayers, runLayerWithSharedAbort } from '../../src/services/deploy-layer-runner.js';

const tick = () => new Promise<void>((r) => setImmediate(r));

describe('deploy-layer-runner 层内共享 abort 执行器', () => {
  it('全部成功时正常返回，signal 不触发', async () => {
    const seen: string[] = [];
    let aborted = false;
    await runLayerWithSharedAbort(['a', 'b', 'c'], async (item, signal) => {
      signal.addEventListener('abort', () => { aborted = true; });
      seen.push(item);
    });
    expect(seen.sort()).toEqual(['a', 'b', 'c']);
    expect(aborted).toBe(false);
  });

  it('首个失败会 abort 共享 signal，踢醒仍在等待的兄弟', async () => {
    const events: string[] = [];
    await expect(runLayerWithSharedAbort(['fail', 'wait'], async (item, signal) => {
      if (item === 'fail') {
        await tick();
        events.push('fail-throw');
        throw new Error('boom');
      }
      // 兄弟停在「排队等待」，只有 signal abort 才醒
      await new Promise<void>((_, reject) => {
        signal.addEventListener('abort', () => {
          events.push('sibling-kicked');
          reject(new Error('kicked'));
        }, { once: true });
      });
    })).rejects.toThrow(/boom|kicked/);
    expect(events).toContain('fail-throw');
    expect(events).toContain('sibling-kicked');
  });

  it('等全部闭包终结（含 finally）才向上抛错——不留脱管兄弟', async () => {
    const finalized: string[] = [];
    let slowDone = false;
    await expect(runLayerWithSharedAbort(['fast-fail', 'slow'], async (item) => {
      try {
        if (item === 'fast-fail') throw new Error('boom');
        // 慢兄弟：不理会 abort，模拟正在跑的构建，跑完自己的收尾
        await new Promise<void>((r) => setTimeout(r, 30));
        slowDone = true;
      } finally {
        finalized.push(item);
      }
    })).rejects.toThrow('boom');
    // 抛错时两个闭包的 finally 都必须已执行
    expect(finalized.sort()).toEqual(['fast-fail', 'slow']);
    expect(slowDone).toBe(true);
  });

  it('pickError 决定多错并存时抛哪个（supersede 优先场景）', async () => {
    class SupersededLike extends Error {}
    const result = runLayerWithSharedAbort(
      ['a', 'b'],
      async (item) => {
        if (item === 'a') throw new Error('generic');
        throw new SupersededLike('superseded');
      },
      {
        pickError: (errors) => errors.find((e) => e instanceof SupersededLike) ?? errors[0],
      },
    );
    await expect(result).rejects.toBeInstanceOf(SupersededLike);
  });

  it('空清单直接返回', async () => {
    await expect(runLayerWithSharedAbort([], async () => { throw new Error('never'); })).resolves.toBeUndefined();
  });
});

function barrier() {
  let release!: () => void;
  const wait = new Promise<void>(resolve => { release = resolve; });
  return { wait, release };
}

describe('runDeploymentLayers', () => {
  const plan = [
    { layer: 0, items: [{ id: 'api' }, { id: 'worker' }, { id: 'slow' }] },
    { layer: 1, items: [{ id: 'web', dependsOn: ['api', 'worker', 'redis'] }] },
  ];
  const defaults = { overlap: true, onStart: async () => {}, onDone: () => {} };

  it('等待全部直接依赖就绪，跨过同层慢服务，不再等待层外已就绪的基础设施', async () => {
    const worker = barrier(), slow = barrier(), progress = barrier();
    const events: string[] = [];
    const result = runDeploymentLayers(plan, async ({ id }) => {
      events.push(id);
      if (id === 'worker') await worker.wait;
      if (id === 'slow') await slow.wait;
    }, {
      overlap: true,
      onStart: async (_, index) => {
        events.push('start' + index);
        if (index === 1) await progress.wait;
      },
      onDone: ({ layer }) => events.push('done' + layer),
    });
    await tick();
    expect(events).toEqual(['start0', 'api', 'worker', 'slow']);
    worker.release();
    await tick();
    expect(events.slice(4)).toEqual(['start1']);
    progress.release();
    await tick();
    expect(events.slice(4)).toEqual(['start1', 'web', 'done1']);
    slow.release();
    await result;
    expect(events.slice(4)).toEqual(['start1', 'web', 'done1', 'done0']);
  });

  it('多层同时可调度时，按计划顺序填空且总并发不超过最宽层', async () => {
    const slow = barrier(), first = barrier(), second = barrier();
    const seen: string[] = [];
    const result = runDeploymentLayers([
      { layer: 0, items: [{ id: 'parent' }, { id: 'slow' }] },
      { layer: 1, items: [{ id: 'first', dependsOn: ['parent'] }, { id: 'second', dependsOn: ['parent'] }] },
      { layer: 2, items: [{ id: 'last', dependsOn: ['first'] }] },
    ], async ({ id }) => {
      seen.push(id);
      if (id === 'slow') await slow.wait;
      if (id === 'first') await first.wait;
      if (id === 'second') await second.wait;
    }, defaults);
    await tick();
    expect(seen).toEqual(['parent', 'slow', 'first']);
    first.release();
    await tick();
    expect(seen).toEqual(['parent', 'slow', 'first', 'second']);
    second.release();
    await tick();
    expect(seen).toEqual(['parent', 'slow', 'first', 'second', 'last']);
    slow.release();
    await result;
  });

  it.each([false, true])('关闭并行或依赖失败时保留前层屏障，overlap=%s', async overlap => {
    const slow = barrier();
    const events: string[] = [];
    const result = runDeploymentLayers(plan, async ({ id }) => {
      events.push(id);
      if (id === 'slow') await slow.wait;
    }, {
      overlap,
      dependencyReady: ({ id }) => !overlap || id !== 'worker',
      onStart: async ({ layer }) => { events.push('start' + layer); },
      onDone: ({ layer }) => events.push('done' + layer),
    });
    await tick();
    expect(events).toEqual(['start0', 'api', 'worker', 'slow']);
    slow.release();
    await result;
    expect(events.slice(4)).toEqual(['done0', 'start1', 'web', 'done1']);
  });

  it('跨层出错立即取消排队，等待所有收尾，租约被取代的错误优先', async () => {
    const cleanup = barrier(), superseded = new Error('superseded');
    const events: string[] = [];
    const result = runDeploymentLayers([
      ...plan, { layer: 2, items: [{ id: 'never', dependsOn: ['web'] }] },
    ], async ({ id }, signal) => {
      if (id === 'slow') {
        await new Promise<void>(resolve => signal.addEventListener('abort', () => resolve(), { once: true }));
        events.push('aborted');
        await cleanup.wait;
        throw superseded;
      }
      if (id === 'web') throw new Error('web failed');
      if (id === 'never') events.push('unexpected');
    }, {
      ...defaults,
      pickError: errors => {
        events.push('picked');
        return errors.find(error => error === superseded) ?? errors[0];
      },
    });
    await tick();
    expect(events).toEqual(['aborted']);
    cleanup.release();
    await expect(result).rejects.toBe(superseded);
    expect(events).toEqual(['aborted', 'picked']);
  });

  it('取消时等待已发出的进度更新，晚到的响应不会触发新服务', async () => {
    const progress = barrier(), fail = barrier();
    const events: string[] = [];
    const result = runDeploymentLayers(plan, async ({ id }) => {
      if (id === 'slow') {
        await fail.wait;
        throw new Error('superseded');
      }
      if (id === 'web') events.push('unexpected');
    }, {
      ...defaults,
      onStart: async ({ layer }) => {
        if (layer === 1) {
          events.push('pending');
          await progress.wait;
          events.push('received');
        }
      },
    }).finally(() => events.push('end'));
    await tick();
    fail.release();
    await tick();
    expect(events).toEqual(['pending']);
    progress.release();
    await expect(result).rejects.toThrow('superseded');
    expect(events).toEqual(['pending', 'received', 'end']);
  });

  it.each(['start', 'done'])('进度回调 %s 失败也等待仍在运行的服务，不再启动后续层', async phase => {
    const slow = barrier(), events: string[] = [];
    const result = runDeploymentLayers([
      ...plan, { layer: 2, items: [{ id: 'never', dependsOn: ['web'] }] },
    ], async ({ id }, signal) => {
      if (id === 'slow') {
        signal.addEventListener('abort', () => events.push('abort'));
        await slow.wait;
      }
      if (id === 'web' || id === 'never') events.push(id);
    }, {
      overlap: true,
      onStart: async ({ layer }) => { if (phase === 'start' && layer === 1) throw new Error('progress'); },
      onDone: ({ layer }) => { if (phase === 'done' && layer === 1) throw new Error('progress'); },
    }).finally(() => events.push('end'));
    await tick();
    expect(events).toEqual(phase === 'start' ? ['abort'] : ['web', 'abort']);
    slow.release();
    await expect(result).rejects.toThrow('progress');
    expect(events.at(-1)).toBe('end');
  });
});
