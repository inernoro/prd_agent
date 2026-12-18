// @vitest-environment jsdom
import { describe, expect, it } from 'vitest';
import { defectShareTask, isDefectShareUrl, mapSkillUrl, mapTaskPrompt } from '../agentAccessPrompts';

describe('统一 MAP 技能入口', () => {
  it('保留部署前缀，丢弃查询参数和片段', () => {
    expect(mapSkillUrl('https://map.test/path/api/mcp?token=private#secret'))
      .toBe('https://map.test/path/api/official-skills/map-agent/SKILL.md');
    expect(() => mapSkillUrl('https://user:pwd@map.test/api/mcp')).toThrow();
    expect(() => mapSkillUrl('https://map.test/api/wrong')).toThrow();
  });

  it('复用连接，缺陷分享只携带站内路径，不携带页面登录信息', () => {
    const url = window.location.origin + '/api/defect-agent/share/view/token_2-A?key=hidden';
    const task = mapTaskPrompt(defectShareTask(url));
    expect(task).toBe('read ' + window.location.origin + '/api/official-skills/map-agent/SKILL.md\n仅处理此分享范围内的缺陷 /api/defect-agent/share/view/token_2-A');
    expect(task).not.toMatch(/hidden|Bearer|配对码/);
  });

  it.each(['https://other.test/api/defect-agent/share/view/abc', '/admin', '/api/defect-agent/share/view/ab%0Acd', null])('拒绝不受信任的分享 %s', value => {
    expect(isDefectShareUrl(value)).toBe(false);
  });
});
