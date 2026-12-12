/**
 * 源码守卫：运行画布的 WEB / API 角色只能来自服务端（service-graph inferServiceRole），
 * 前端不得再自己按服务名正则猜（predicate-and-wiring-discipline 形状 3：判据分裂后各自漂移）。
 * 2026-09-02 之前画布里有一条 /web|admin|front|console|ui/ 正则，和 forwarder 的按名约定、
 * 后端角色判定三处各写各的；本守卫同时覆盖 ReplicaSetPanel 与 RuntimeArchitectureStage，防止它被抄回来。
 */
import { describe, it, expect } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';

const PANEL = path.resolve(__dirname, '../../web/src/components/branch/ReplicaSetPanel.tsx');
const STAGE = path.resolve(__dirname, '../../web/src/components/branch/RuntimeArchitectureStage.tsx');

describe('运行画布角色判定不在前端按名字猜', () => {
  const panelSrc = fs.readFileSync(PANEL, 'utf8');
  const stageSrc = fs.readFileSync(STAGE, 'utf8');
  const combined = `${panelSrc}\n${stageSrc}`;

  it('没有按服务名判 web / api 的正则', () => {
    expect(panelSrc).not.toMatch(/\/(?:[a-z]+\|)+[a-z]+\/i?\.test\(\s*(?:id|pid|profileId)\s*\)/);
    expect(stageSrc).not.toMatch(/\/(?:[a-z]+\|)+[a-z]+\/i?\.test\(\s*(?:id|pid|profileId)\s*\)/);
    expect(combined).not.toContain('isWebLike');
  });

  it('徽标读的是服务端给的 role，并把非声明来源标成推断', () => {
    expect(stageSrc).toContain('node?.role');
    expect(stageSrc).toContain("roleSource !== 'declared'");
    expect(stageSrc).toContain('data-role-source');
  });

  it('入口只连站点的壳，前缀成员由壳下面的前缀线承接', () => {
    expect(stageSrc).toContain('prefixEdges');
    expect(stageSrc).toContain('graph.sites');
  });
});
