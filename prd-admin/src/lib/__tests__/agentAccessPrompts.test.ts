// @vitest-environment jsdom
import { describe, expect, it, vi } from 'vitest';
import { defectShareTask, isDefectShareUrl, mapSkillUrl, mapTaskPrompt, loadMapTaskPrompt } from '../agentAccessPrompts';

const getOverview = vi.hoisted(() => vi.fn());
vi.mock('@/services', () => ({ getMcpConsoleOverview: getOverview }));

describe('统一 MAP 技能入口', () => {
  it('保留部署前缀，丢弃查询参数和片段', () => {
    expect(mapSkillUrl('https://map.test/path/api/mcp?token=private#secret'))
      .toBe('https://map.test/path/api/official-skills/map-agent/SKILL.md');
    expect(() => mapSkillUrl('https://user:pwd@map.test/api/mcp')).toThrow();
    expect(() => mapSkillUrl('https://map.test/api/wrong')).toThrow();
  });

  it('复用连接，缺陷分享只携带站内路径，不携带页面登录信息', () => {
    const url = window.location.origin + '/api/defect-agent/share/view/token_2-A?key=hidden';
    const task = mapTaskPrompt(defectShareTask(url), window.location.origin + '/api/mcp');
    expect(task).toBe('read ' + window.location.origin + '/api/official-skills/map-agent/SKILL.md\n仅处理此分享范围内的缺陷 /api/defect-agent/share/view/token_2-A');
    expect(task).not.toMatch(/hidden|Bearer|配对码/);
  });

  it('从接入台获取外部实例和前缀，缺陷分享与批量任务均使用该实例', async () => {
    getOverview.mockResolvedValue({ success: true, data: { endpointUrl: 'https://public.test/team/map/api/mcp' } });
    for (const task of [defectShareTask('/api/defect-agent/share/view/s1'), '批量处理缺陷']) {
      expect(await loadMapTaskPrompt(task)).toBe('read https://public.test/team/map/api/official-skills/map-agent/SKILL.md\n' + task);
    }
  });

  it('接入台没有返回公开地址时停止复制，避免发给错误的实例', async () => {
    getOverview.mockResolvedValueOnce({ success: false });
    await expect(loadMapTaskPrompt('缺陷处理')).rejects.toThrow('无法获取 MAP 接入地址');
  });

  it.each(['https://other.test/api/defect-agent/share/view/abc', '/admin', '/api/defect-agent/share/view/ab%0Acd', null])('拒绝不受信任的分享 %s', value => {
    expect(isDefectShareUrl(value)).toBe(false);
  });
});
