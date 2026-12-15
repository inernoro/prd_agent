import { describe, expect, it, vi } from 'vitest';
import { MongoSplitStateBackingStore, type GlobalRest, type ISplitMongoHandle } from '../../src/infra/state-store/mongo-split-store.js';
import type { CdsState } from '../../src/types.js';

const limit = 12 * 1024 * 1024;
const size = (value: unknown) => Buffer.byteLength(JSON.stringify(value));

async function persist(global: GlobalRest): Promise<GlobalRest> {
  let saved: GlobalRest | undefined;
  const store = new MongoSplitStateBackingStore({
    globalCollection: () => ({
      replaceOne: async (_: unknown, doc: { state: GlobalRest }) => { saved = doc.state; },
    }),
  } as unknown as ISplitMongoHandle);
  const state: CdsState = { ...global, projects: [], branches: {} };
  store.save(state, [{ kind: 'global' }]);
  await store.flush();
  if (!saved) throw new Error('global was not persisted');
  return saved;
}

const empty = (): GlobalRest => ({
  routingRules: [], buildProfiles: [], nextPortIndex: 0, logs: {}, defaultBranch: null,
  customEnv: {}, infraServices: [], previewMode: 'multi',
});

describe('global 文档历史字段按实际 UTF-8 字节保留', () => {
  it('空集合与缺省字段保持原有投影', async () => {
    const state = empty();
    expect(await persist(state)).toStrictEqual({ ...state, serviceDeployments: {}, containerLogArchives: {} });
  });

  it.each([0, 1])('上限加 %i 字节，按对象的真实键顺序与转义长度选档', async extra => {
    const state = empty();
    const keys = ['42', 'a', '2', '10', '3', 'b', 'c', 'd', 'e', 'f', '引"号', '分支\\反斜杠', '空\n行'];
    state.logs = Object.fromEntries(keys.map(id => [id, []]));
    state.containerLogArchives = Object.fromEntries(keys.map(id => [id, []]));
    state.serviceDeployments = Object.fromEntries(keys.map(id => [id, {
      id, projectId: 'p', hostId: 'h', status: 'running', startedAt: 't', seq: 1,
      phase: undefined, logs: [{ at: 't', level: 'info', message: '中文\\日文"\n' }],
    }]));
    state.customEnv = { _global: { pad: '' } };
    state.customEnv._global.pad = 'x'.repeat(limit + extra - size(state));
    const saved = await persist(state);
    const expected = Object.keys(state.logs).slice(extra ? -10 : 0);
    for (const field of ['logs', 'containerLogArchives', 'serviceDeployments'] as const) {
      expect(Object.keys(saved[field]!)).toEqual(expected);
    }
    expect(size(saved)).toBeLessThanOrEqual(limit);
    if (!extra) expect(size(saved)).toBe(limit);
  });

  it('按档位反复裁剪时不再重复编码相同服务历史', async () => {
    const state = empty();
    state.serviceDeployments = Object.fromEntries(Array.from({ length: 40 }, (_, i) => [String(i), {
      id: String(i), projectId: 'p', hostId: 'h', status: 'running', startedAt: 't', seq: 100,
      logs: Array.from({ length: 100 }, () => ({ at: 't', level: 'info', message: 'x'.repeat(4000) })),
    }]));
    const stringify = vi.spyOn(JSON, 'stringify');
    try {
      const saved = await persist(state);
      expect(Object.keys(saved.serviceDeployments!)).toEqual(Object.keys(state.serviceDeployments).slice(-20));
      // 包含最终 diff 的整份序列化，最新一条至多参与两次，最旧一条无需编码。
      const encodings = (id: string) => stringify.mock.calls.filter(([value]) =>
        value?.serviceDeployments?.[id] || value?.[id]?.id === id).length;
      expect(encodings('39')).toBeLessThanOrEqual(2);
      expect(encodings('0')).toBe(0);
    } finally { stringify.mockRestore(); }
  });
});
