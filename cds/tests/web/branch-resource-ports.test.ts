import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { BranchPortMenu } from '../../web/src/components/branch/BranchPortMenu';
import { ArchivedBranchCard } from '../../web/src/components/branch/BranchLifecycleControls';
import type { BranchResourceCard } from '../../web/src/lib/resources';

const redis = (serviceName: string, port: number, status: BranchResourceCard['status']): BranchResourceCard =>
  ({ id: 'infra:' + serviceName, serviceName, displayName: 'Redis', source: 'infra', kind: 'cache',
    port, status, runtime: 'Redis', access: 'internal' });

describe('分支的资源菜单', () => {
  it('逐项显示服务名、归属和状态，仅收起已停和未运行的共享设施', () => {
    const applications: BranchResourceCard[] = [{ ...redis('worker', 22000, 'stopped'),
      source: 'app', kind: 'app', id: 'app:worker', runtime: 'Node' }];
    const shared = [redis('消息', 12201, 'running'), redis('通知', 12202, 'error'),
      redis('实验', 12203, 'stopped'), redis('回放', 12204, 'idle'), redis('同步', 12205, 'starting')];
    const view = renderToStaticMarkup(createElement(BranchPortMenu, { applications, shared, onSelect: () => {} }));
    expect(view).toContain('本分支 · worker :22000 · 已停止');
    expect(view).toContain('项目共享 · Redis · 消息 :12201 · 运行中');
    expect(view).toContain('项目共享 · Redis · 通知 :12202 · 异常');
    expect(view).toContain('项目共享 · Redis · 同步 :12205 · 启动中');
    expect(view).toContain('运行中 1/5');
    expect(view).toContain('未运行的共享设施 · 2');
    expect(view).not.toMatch(/1220[34]/);
    expect(view).toContain('aria-expanded="false"');
  });

  it('共享均停用时仍可展开，空分组不占位', () => {
    const view = renderToStaticMarkup(createElement(BranchPortMenu, {
      applications: [], shared: [redis('临时', 20100, 'stopped')], onSelect: () => {},
    }));
    expect(view).toContain('运行中 0/1');
    expect(view).toContain('未运行的共享设施 · 1');
    expect(view).not.toContain('本分支服务');
  });

  it('保留快照的归档不能误报已回收日期，普通归档仍显示到期日期', () => {
    const base = { id: 'a', branch: 'archived', archive: {
      reason: '闲置', actor: 'auto', archivedAt: '2026-01-01', retireAt: '2026-02-01',
    } };
    const props = { projectId: 'x', onRefresh: async () => {}, onToast: () => {} };
    const held = renderToStaticMarkup(createElement(ArchivedBranchCard, { ...props, branch: { ...base,
      retiredExtraProfileIds: ['temp-cache'], retirementNeedsDeploy: true, retirementSnapshotPreserved: true } }));
    expect(held).toContain('已保留快照和停用容器');
    expect(held).toContain('temp-cache');
    expect(held).toContain('当前配置完整部署');
    expect(held).not.toContain('保留至');
    const normal = renderToStaticMarkup(createElement(ArchivedBranchCard, { ...props, branch: base }));
    expect(normal).toContain('保留至');
    expect(normal).not.toContain('退役');
  });
});
