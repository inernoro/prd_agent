import { describe, expect, it } from 'vitest';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { BUILTIN_TOOLS } from '@/stores/toolboxStore';
import { buildStaticAgents } from '@/lib/homeLauncherItems';
import {
  AgentCardArtwork,
  getAgentCardArtworkToken,
  getAgentCardTask,
  hasAgentCardArtwork,
} from './AgentCardArtwork';

describe('AgentCardArtwork', () => {
  const builtinAgents = Array.from(
    new Map([...BUILTIN_TOOLS, ...buildStaticAgents()].map((item) => [item.agentKey, item])).values(),
  );

  it('为全部内置百宝箱条目提供职责化背景', () => {
    const missingArtwork = builtinAgents
      .filter((item) => !hasAgentCardArtwork(item.agentKey))
      .map((item) => item.agentKey);

    expect(builtinAgents).toHaveLength(new Set([
      ...BUILTIN_TOOLS.map((item) => item.agentKey),
      ...buildStaticAgents().map((item) => item.agentKey),
    ]).size);
    expect(missingArtwork).toEqual([]);
  });

  it('为全部内置百宝箱条目提供直接任务说明', () => {
    const missingTasks = builtinAgents
      .filter((item) => !getAgentCardTask(item.agentKey))
      .map((item) => item.agentKey);

    expect(missingTasks).toEqual([]);
  });

  it('为每个内置百宝箱条目提供唯一的主题素材 token', () => {
    const artworkTokens = builtinAgents.map((item) => getAgentCardArtworkToken(item.agentKey));

    expect(artworkTokens.every(Boolean)).toBe(true);
    expect(new Set(artworkTokens).size).toBe(builtinAgents.length);
    expect(getAgentCardArtworkToken('visual-agent')).toBe('--agent-card-artwork-visual-agent');
    expect(getAgentCardArtworkToken('web-pages')).toBe('--agent-card-artwork-web-pages');
    expect(getAgentCardTask('web-pages')).toBe('生成并发布网页');
  });

  it('支持按智能体类别给灰阶插画注入色彩层', () => {
    const html = renderToStaticMarkup(
      createElement(AgentCardArtwork, { agentKey: 'visual-agent', tint: 'hsl(271 68% 64%)' }),
    );

    expect(html).toContain('agent-card-artwork-tint');
    expect(html).toContain('--agent-card-tint:hsl(271 68% 64%)');
  });

  it('不在组件里判断明暗主题', () => {
    const html = renderToStaticMarkup(createElement(AgentCardArtwork, { agentKey: 'visual-agent' }));

    expect(html).toContain('background-image:var(--agent-card-artwork-visual-agent)');
    expect(html).not.toContain('data-theme');
  });
});
