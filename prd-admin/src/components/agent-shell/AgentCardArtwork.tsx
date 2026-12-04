import type { CSSProperties } from 'react';

interface AgentCardPresentation {
  task: string;
}

const AGENT_CARD_PRESENTATION: Readonly<Record<string, AgentCardPresentation>> = {
  'visual-agent': { task: '完成视觉创作' },
  'visual-storyboard': { task: '生成视频分镜' },
  'chat-agent': { task: '随时开口对话' },
  'literary-agent': { task: '撰写完整文章' },
  'mcp-console': { task: '接上你的智能体' },
  'defect-agent': { task: '闭环产品缺陷' },
  'video-agent': { task: '生成成片视频' },
  'report-agent': { task: '汇总本周进展' },
  'md-to-ppt-agent': { task: '生成演示页面' },
  'quick-creation-agent': { task: '把稿件做成视频或网页' },
  'task-tree-agent': { task: '梳理今日任务' },
  'speech-agent': { task: '组织上台表达' },
  'pm-agent': { task: '推进项目交付' },
  'product-agent': { task: '管理产品全链' },
  'pa-agent': { task: '拆解模糊想法' },
  'front-end-agent': { task: '完成前端交付' },
  arena: { task: '对比模型表现' },
  'review-agent': { task: '评审产品方案' },
  'project-route-agent': { task: '定位项目路径' },
  'ccas-agent': { task: '生成赋码方案' },
  'email-agent': { task: '起草流程邮件' },
  'shitu-agent': { task: '解答制度问题' },
  'pr-review': { task: '审查代码变更' },
  'cds-agent': { task: '运行远程任务' },
  'tech-doc-format-agent': { task: '校验技术文档' },
  'emergence-agent': { task: '发现交叉价值' },
  'tapd-bug-agent': { task: '规范提交缺陷' },
  'marketplace-openapi': { task: '授权技能接口' },
  'shortcuts-agent': { task: '执行快捷操作' },
  'web-pages': { task: '生成并发布网页' },
  'my-shares': { task: '统管分享链接' },
  'learning-center': { task: '推进学习进度' },
  'share-link-tester': { task: '校验分享链路' },
  'transcript-agent': { task: '编辑音频转录' },
  'short-video-parser': { task: '拆解短视频素材' },
  'code-reviewer': { task: '审查代码质量' },
  translator: { task: '完成多语言翻译' },
  summarizer: { task: '提炼长文要点' },
  'data-analyst': { task: '解析数据洞察' },
};

export function hasAgentCardArtwork(agentKey?: string): boolean {
  return !!agentKey && !!AGENT_CARD_PRESENTATION[agentKey];
}

export function getAgentCardTask(agentKey?: string): string | null {
  return agentKey ? AGENT_CARD_PRESENTATION[agentKey]?.task ?? null : null;
}

export function getAgentCardArtworkToken(agentKey?: string): string | null {
  return agentKey && AGENT_CARD_PRESENTATION[agentKey]
    ? `--agent-card-artwork-${agentKey}`
    : null;
}

/**
 * 智能体插画的统一渲染层：只画图，名称和用途写在图的下方。
 * 明暗主题的差异都在 media-card.css 与 tokens.css，这里不判断主题。
 */
export function AgentCardArtwork({ agentKey, tint }: {
  agentKey?: string;
  /** 按智能体类别注入的轻量色彩提示，不承担主题转换。 */
  tint?: string;
}) {
  const artworkToken = getAgentCardArtworkToken(agentKey);
  if (!artworkToken) return null;

  return (
    <div aria-hidden className="agent-card-artwork absolute inset-0 pointer-events-none">
      <div className="agent-card-artwork-image absolute inset-0 bg-cover bg-center" style={{ backgroundImage: `var(${artworkToken})` }} />
      {tint && <div className="agent-card-artwork-tint absolute inset-0" style={{ '--agent-card-tint': tint } as CSSProperties} />}
    </div>
  );
}
