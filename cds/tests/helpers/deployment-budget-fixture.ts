import { afterAll, afterEach, beforeEach, vi } from 'vitest';
import { installEphemeralLoopbackFixture } from './ephemeral-loopback-fixture.js';
import { deploymentPhaseBudget, setDeploymentPhaseMemoryProvider } from '../../src/services/deployment-phase-budget.js';

const restoreEphemeralLoopbackFixture = installEphemeralLoopbackFixture();
afterAll(restoreEphemeralLoopbackFixture);

// vi.waitFor 默认只等 1 秒，云端机器一忙就会误判失败、整轮重跑。条件一满足就返回，放宽上限不拖慢正常用例；
// 上限仍小于单条用例的 5 秒，超时时报的是等不到的那个条件。
const waitFor = vi.waitFor.bind(vi);
vi.waitFor = (callback, options) => waitFor(callback, options ?? { timeout: 4_000 });

// 现有路由/容器用例模拟Docker；内存前提同样固定，不借宿主瞬时空闲内存放大测试期限。
// 实际容量等待、并发预留和恢复由deployment-phase-budget.test独立注入并断言。
beforeEach(() => setDeploymentPhaseMemoryProvider(() => 8192));
afterEach(() => {
  for (const reservation of deploymentPhaseBudget.memorySnapshot()) deploymentPhaseBudget.releaseMemory(reservation.key);
  setDeploymentPhaseMemoryProvider(null);
});
