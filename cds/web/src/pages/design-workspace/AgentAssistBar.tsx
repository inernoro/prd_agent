import { useEffect, useState } from 'react';
import { Check, Copy } from 'lucide-react';
import { CdsGem } from '@/components/brand/CdsGem';
import { copyTextToClipboard } from '@/lib/clipboard';
import { AGENT_SETUP_PATH } from '../../../../src/shared/agent-setup';

export type AgentAssistTask =
  | 'upload-design'
  | 'create-draft'
  | 'import-frames'
  | 'export-handoff'
  | 'extract-framework';

export function buildCdsAgentAssistPrompt(options: {
  projectId: string;
  task: AgentAssistTask;
  boardId?: string;
  designId?: string;
  origin?: string;
}): string {
  const resolvedOrigin =
    options.origin ??
    (typeof window !== 'undefined' && window.location?.origin
      ? window.location.origin
      : 'https://cds.miduo.org');
  const query = new URLSearchParams({
    target: 'existing',
    project: options.projectId,
    skills: 'cds,cds-design,preview-url',
  });
  const setupUrl = `${resolvedOrigin}${AGENT_SETUP_PATH}?${query.toString()}`;

  switch (options.task) {
    case 'upload-design': {
      const targetNote = options.designId ? `（续版目标稿件：${options.designId}）` : '';
      return `请读取 ${setupUrl} 按说明接入整个 CDS（目标项目：${options.projectId}）。我正在上传设计稿件${targetNote}，请你帮我采集本地要上传的 HTML 原型或设计目录、稿件名称、画面说明与当前 Git 提交信息；若我只有单个 HTML 文件，也请帮我自动补齐所需元数据或按我确认的方式完成校验与上传发布，完成后返回 CDS 预览链接。`;
    }
    case 'create-draft':
      return `请读取 ${setupUrl} 按说明接入整个 CDS（目标项目：${options.projectId}，设计草稿免申请发布权限）。我正在上传或新建设计草稿，请你帮我采集本地 HTML 文件（或询问我想画的界面需求），自动校验并上传到同一份 CDS 草稿纸张中，完成后返回草稿预览深链。`;
    case 'import-frames':
      return `请读取 ${setupUrl} 按说明接入整个 CDS（目标项目：${options.projectId}，设计草稿免申请发布权限）。我正在向草稿 ${options.boardId || '当前草稿'} 增补画面，请你帮我采集本地 HTML 原型或根据我的诉求生成新画面，推送到草稿 ${options.boardId || ''} 并返回预览深链。`;
    case 'export-handoff':
      return `请读取 ${setupUrl} 按说明接入整个 CDS（目标项目：${options.projectId}）。请读取设计草稿 ${options.boardId || ''} 的最新纸张画面、已拍板胜出方案与结构化说明便签，向我确认目标代码模块后按该方案落地实现。`;
    case 'extract-framework':
      return `请读取 ${setupUrl} 按说明接入整个 CDS（目标项目：${options.projectId}）。我正在从稿件 ${options.designId || ''} 提炼或更新设计框架规范，请你帮我采集视觉令牌、公共壳骨架、核心组件与门禁规则，结构化同步到项目设计框架中。`;
  }
}

export function AgentAssistBar({
  projectId,
  task,
  boardId,
  designId,
  title = '让 Agent 帮你完成',
  summary = '默认接入整个 CDS，并附带本次采集与上传指令；复制发给 Claude Code 或 Codex 即可代你操作。',
  buttonLabel = '复制提示词交给 Agent',
  testId = 'agent-assist-copy-btn',
}: {
  projectId: string;
  task: AgentAssistTask;
  boardId?: string;
  designId?: string;
  title?: string;
  summary?: string;
  buttonLabel?: string;
  testId?: string;
}): JSX.Element {
  const [copiedAt, setCopiedAt] = useState(0);
  const [manualPrompt, setManualPrompt] = useState('');
  const copied = copiedAt > 0;

  useEffect(() => {
    if (!copiedAt) return;
    const timer = window.setTimeout(() => setCopiedAt(0), 2200);
    return () => window.clearTimeout(timer);
  }, [copiedAt]);

  const handleCopy = async () => {
    const prompt = buildCdsAgentAssistPrompt({ projectId, task, boardId, designId });
    setCopiedAt(0);
    try {
      await copyTextToClipboard(prompt);
      setCopiedAt(Date.now());
      setManualPrompt('');
    } catch {
      setManualPrompt(prompt);
    }
  };

  return (
    <div className="dw-agent-assist-bar" data-testid={`agent-assist-bar-${task}`}>
      <div className="dw-agent-assist-main">
        <span className="dw-agent-assist-gem" aria-hidden="true">
          <CdsGem mode="brand" detail="simple" className="db-brand-gem--sm" />
        </span>
        <div className="dw-agent-assist-copy">
          <strong>{title}</strong>
          <small>{summary}</small>
        </div>
      </div>
      <button
        type="button"
        className="ep-button dw-agent-assist-btn"
        data-testid={testId}
        data-copied={copied || undefined}
        onClick={() => void handleCopy()}
      >
        {copied ? <Check size={14} /> : <Copy size={14} />}
        <span>{copied ? '已复制提示词' : buttonLabel}</span>
      </button>
      {manualPrompt && (
        <input
          type="text"
          readOnly
          aria-label="Agent 协助提示词"
          className="dw-agent-assist-manual"
          value={manualPrompt}
          onFocus={event => event.currentTarget.select()}
        />
      )}
    </div>
  );
}
