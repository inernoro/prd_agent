// @vitest-environment jsdom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ExperienceMapGroup, ExperienceMapLeaf } from '@/services/contracts/teamActivity';
import { experienceRows, MobileExperience } from '../MobileExperience';

const leaf = (target: string, value: number, status = 'ok'): ExperienceMapLeaf => ({
  target, value, status, method: 'GET', label: '同一前缀的接口名称',
  errorRate: status === 'error' ? 0.8 : 0, slowRate: status === 'slow' ? 0.2 : 0,
  metric: status === 'ok' ? `${value} 次调用` : status === 'error' ? '报错率 80%（8 次）' : '20 次慢请求',
});
const leaves = [
  ...Array.from({ length: 9 }, (_, i) => leaf(`GET /reports/${i}`, 1000 + i)),
  leaf('GET /reports/hourly', 100, 'slow'), leaf('GET /reports/monthly', 10, 'error'),
];
const groups: ExperienceMapGroup[] = [{
  key: 'reports', label: '报表', value: leaves.reduce((sum, l) => sum + l.value, 0),
  errorLeaves: 1, slowLeaves: 1, leaves,
}];

describe('手机行为洞察', () => {
  let host: HTMLDivElement, root: Root;
  beforeEach(() => {
    Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
    host = document.createElement('div');
    document.body.append(host);
    root = createRoot(host);
  });
  afterEach(() => { act(() => root.unmount()); host.remove(); });
  function tap(label: string) {
    const button = Array.from(host.querySelectorAll('button')).find(b => b.textContent?.includes(label));
    expect(button, label).toBeTruthy();
    act(() => button!.click());
  }

  it('低频错误和高频正常项均可找到，不改原始次数和次序', () => {
    expect(experienceRows(groups, 'all')[0].leaf.target).toBe('GET /reports/monthly');
    expect(experienceRows(groups, 'volume')[0].leaf.value).toBe(1008);
    expect(experienceRows(groups, 'pain').map(r => r.leaf.value)).toEqual([10, 100]);
    expect(leaves[0].value).toBe(1000);
  });
  it('同名端点按路径下钻，保留筛选，原图沿用痛点范围', () => {
    const onSelect = vi.fn(), onMap = vi.fn();
    act(() => root.render(<MobileExperience groups={groups} bySite={false} onSelect={onSelect} onMap={onMap} />));
    tap('痛点');
    tap('/monthly');
    expect(onSelect).toHaveBeenCalledWith('GET /reports/monthly', expect.objectContaining({ kind: 'api-error' }));
    expect(host.textContent).toContain('报错率 80%（8 次）');
    expect(host.textContent).not.toContain('GET /reports/0');
    tap('原图');
    expect(onMap).toHaveBeenCalledWith('pain');
    tap('按调用量');
    tap('查看全部');
    expect(host.textContent).toContain('GET /reports/monthly');
  });
  it('站点保留第八条以后的端点，空异常可回全域', () => {
    const render = (bySite: boolean) => act(() => root.render(
      <MobileExperience groups={[{ ...groups[0], leaves: leaves.slice(0, 9) }]} bySite={bySite} onSelect={vi.fn()} onMap={vi.fn()} />
    ));
    render(true);
    expect(host.textContent).toContain('GET /reports/8');
    render(false);
    tap('痛点');
    expect(host.querySelector('[role="status"]')?.textContent).toContain('没有');
    tap('全域');
    expect(host.textContent).toContain('GET /reports/8');
  });
});
