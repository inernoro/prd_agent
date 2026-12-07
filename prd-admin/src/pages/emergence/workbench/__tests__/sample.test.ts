import { beforeEach, expect, it, vi } from 'vitest';

const api = vi.hoisted(() => ({
  sample: vi.fn(), create: vi.fn(), upload: vi.fn(), run: vi.fn(), tree: vi.fn(), watch: vi.fn(),
}));
vi.mock('@/services', async (load) => ({
  ...await load<object>(),
  getEmergenceSample: api.sample, createEmergenceTree: api.create, addEmergenceUpload: api.upload,
  startEmergenceRun: api.run, getEmergenceTree: api.tree, watchEmergenceRun: api.watch,
}));
vi.mock('@/lib/toast', () => ({ toast: { error: vi.fn(), info: vi.fn() } }));

import { sampleOn, useWorkbench } from '../store';

const SAMPLE = { title: '示例：明年销售额多做 100 万', content: '正文第一段。\n\n正文第二段。', paragraphs: ['正文第一段。', '正文第二段。'] };
const fresh = useWorkbench.getState();
beforeEach(() => {
  Object.values(api).forEach((f) => f.mockReset());
  useWorkbench.setState(fresh, true);
  useWorkbench.getState().startNew();
});

it('什么都没放、示例在：示例就是范围；开过一次、放了自己的、关掉示例，就不是', async () => {
  api.sample.mockResolvedValue({ success: true, data: SAMPLE });
  await useWorkbench.getState().loadSample();
  const s = useWorkbench.getState();
  expect(sampleOn(s)).toBe(true);
  expect(s.session.system, '有示例时系统能力默认不进范围').toBe(false);
  expect(sampleOn({ ...s, useSample: false })).toBe(false);
  expect(sampleOn({ ...s, session: { ...s.session, id: 't' } })).toBe(false);
  expect(sampleOn({ ...s, session: { ...s.session, materials: [{ id: 'm', kind: 'upload' } as never] } })).toBe(false);
});

it('示例读不到：退回系统能力，范围不空着', async () => {
  api.sample.mockResolvedValue({ success: false, error: { message: '读不到' } });
  await useWorkbench.getState().loadSample();
  const s = useWorkbench.getState();
  expect(sampleOn(s)).toBe(false);
  expect(s.session.system).toBe(true);
});

it('点直接涌现：先把示例放进这一次，再开始长方向', async () => {
  api.sample.mockResolvedValue({ success: true, data: SAMPLE });
  api.create.mockResolvedValue({ success: true, data: { tree: { id: 't' } } });
  api.upload.mockResolvedValue({ success: true, data: {} });
  api.tree.mockResolvedValue({ success: false, error: { code: 'OTHER' } });
  api.run.mockResolvedValue({ success: false, error: { message: '停在这里' } });
  await useWorkbench.getState().loadSample();
  await useWorkbench.getState().launch();
  expect(api.create).toHaveBeenCalledWith({ injectSystemCapabilities: false });
  expect(api.upload).toHaveBeenCalledWith('t', SAMPLE.title, SAMPLE.content);
  expect(api.upload.mock.invocationCallOrder[0]).toBeLessThan(api.run.mock.invocationCallOrder[0]);
});

it('关掉示例再涌现：不放示例', async () => {
  api.sample.mockResolvedValue({ success: true, data: SAMPLE });
  api.create.mockResolvedValue({ success: true, data: { tree: { id: 't' } } });
  api.run.mockResolvedValue({ success: false, error: { message: '停在这里' } });
  await useWorkbench.getState().loadSample();
  await useWorkbench.getState().setSystem(true);
  useWorkbench.getState().setSample(false);
  await useWorkbench.getState().launch();
  expect(api.create).toHaveBeenCalledWith({ injectSystemCapabilities: true });
  expect(api.upload).not.toHaveBeenCalled();
});
