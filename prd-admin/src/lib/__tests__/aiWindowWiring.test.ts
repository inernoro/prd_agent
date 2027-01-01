import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import ts from 'typescript';

// 入口清单只管理会把用户输入交给 AI 的视图。普通评论、模板字段、资料编辑都不应被强制改为聊天。
// 检查 JSX 实际使用的标签，导入同名组件、注释和样例字符串均不算接通。交互另有组件和业务测试。
const entryPoints: Record<string, string[]> = {
  AiComposer: [
    'components/assistant/AssistantConversation',
    'components/context-ask/AskField',
    'components/doc-browser/OrganizeStylePanel',
    'components/doc-browser/RecordingAskComposer',
    'components/doc-browser/SelectionAiPopover',
    'components/doc-browser/SelectionRewriteInline',
    'components/ui/AvatarEditDialog',
    'components/visual-agent/BackdropSettings',
    'components/visual-agent/DrawingBoardDialog',
    'components/visual-agent/ImageQuickEditInput',
    'components/visual-creation/VisualCreationMiniPanel',
    'components/web-hosting/SiteEditComposer',
    'components/web-hosting/SiteEditPanel',
    'components/web-hosting/ask/AskDock',
    'components/web-hosting/workbench/WorkbenchParts',
    'pages/SkillsPage',
    'pages/active-tasks/ImportSheet',
    'pages/active-tasks/SuggestionsSheet',
    'pages/ai-chat/AdvancedVisualAgentTab',
    'pages/ai-toolbox/components/BasicCapabilities',
    'pages/ai-toolbox/components/QuickCreateWizard',
    'pages/ai-toolbox/components/ToolDetail',
    'pages/ai-toolbox/components/ToolEditor',
    'pages/arena/ArenaPage',
    'pages/ccas-agent/CcasEquipmentTab',
    'pages/ccas-agent/CcasFlowTab',
    'pages/ccas-agent/CcasPrdReviseChat',
    'pages/ccas-agent/CcasPrdTab',
    'pages/ccas-agent/CcasQaTab',
    'pages/ccas-agent/sql/CcasSqlAiAssistant',
    'pages/cds-agent/CdsAgentPage',
    'pages/channel-trace-agent/CasesTab',
    'pages/channel-trace-agent/DiffTab',
    'pages/channel-trace-agent/KnowledgeTab',
    'pages/chat/ChatPage',
    'pages/document-store/TranscribeFlowDrawer',
    'pages/email-agent/EmailAiDrawer',
    'pages/emergence/workbench/DirectionPanel',
    'pages/emergence/workbench/EmergenceWorkbench',
    'pages/emergence/workbench/OriginPanel',
    'pages/emergence/workbench/PosterSheet',
    'pages/front-end-agent/FrontEndAgentPage',
    'pages/infra-services/InfraServicesPage',
    'pages/lab-llm/LlmLabTab',
    'pages/literary-agent/ArticleIllustrationEditorPage',
    'pages/mcp-console/SpeechPanel',
    'pages/open-platform/TutorialEmailPanel',
    'pages/pm-agent/DecomposePanel',
    'pages/pm-agent/PmBriefingSection',
    'pages/product-agent/MarketingConsultPanel',
    'pages/product-agent/RequirementCreateForm',
    'pages/quick-creation-agent/QuickCreationAgentPage',
    'pages/quick-creation-agent/RunNotes',
    'pages/settings/SystemImagerySettings',
    'pages/shitu-agent/ShituQaTab',
    'pages/tapd-bug-agent/TapdBugReportPage',
    'pages/task-tree/TaskTreePage',
    'pages/tech-doc-format-agent/TechDocFormatAgentPage',
    'pages/video-agent/VideoGenDirectPanel',
    'pages/video-agent/VideoNarrationPanel',
    'pages/video-agent/VideoProjectStudio',
    'pages/video-agent/VideoStoryboardEditor',
    'pages/video-agent/VideoStudioDemo',
    'pages/visual-agent/MobileVisualAgentEditor',
    'pages/visual-agent/VisualAgentWorkspaceListPage',
    'pages/workflow-agent/WorkflowChatPanel',
    'pages/workflow-agent/WorkflowListPage',
  ],
  AskField: [
    'components/context-ask/ContextAsk',
    'components/context-ask/MicroReplace',
  ],
  AssistantComposer: [
    'pages/pm-agent/PmAssistantPanel',
    'pages/product-agent/ProductAssistantPanel',
  ],
  ContextAsk: [
    'components/web-hosting/ask/AskPanel',
    'pages/document-store/ReprocessChatDrawer',
  ],
  RecordingAskComposer: [
    'components/doc-browser/TranscriptKaraoke',
  ],
  WorkbenchComposer: [
    'components/web-hosting/workbench/NewSiteStage',
    'components/web-hosting/workbench/SiteEditStage',
  ],
};

function renderedTags(path: string) {
  const name = resolve(__dirname, '../../', path + '.tsx');
  const file = ts.createSourceFile(name, readFileSync(name, 'utf8'), ts.ScriptTarget.Latest);
  const tags = new Set<string>();
  function visit(node: ts.Node) {
    if (ts.isJsxSelfClosingElement(node) || ts.isJsxOpeningElement(node)) tags.add(node.tagName.getText(file));
    ts.forEachChild(node, visit);
  }
  visit(file);
  return tags;
}

describe('AI 窗口使用公共输入和回答', () => {
  for (const [component, paths] of Object.entries(entryPoints)) {
    it(`${component} 入口保持接通`, () => {
      const disconnected = paths.filter(path => !renderedTags(path).has(component));
      expect(disconnected).toEqual([]);
    });
  }

  it('网页、知识库、局部改写、助手和普通对话接入同一套输出', () => {
    const answers: Record<string, string> = {
      'components/context-ask/ContextAsk': 'AskThread',
      'components/web-hosting/ask/AskDock': 'AskThread',
      'components/context-ask/MicroReplace': 'StreamingText',
      'components/assistant/AssistantConversation': 'AiAnswer',
      'pages/chat/ChatPage': 'AiAnswer',
      'pages/email-agent/EmailAiDrawer': 'AiAnswer',
      'pages/tech-doc-format-agent/TechDocFormatAgentPage': 'StreamingText',
      'pages/tapd-bug-agent/TapdBugReportPage': 'StreamingText',
      'pages/product-agent/RequirementCreateForm': 'StreamingText',
      'pages/ccas-agent/CcasQaTab': 'ReferenceAnswer',
      'pages/shitu-agent/ShituQaTab': 'ReferenceAnswer',
      'components/streaming/ReferenceAnswer': 'MarkdownContent',
    };
    for (const [path, expected] of Object.entries(answers)) {
      expect(renderedTags(path).has(expected), path).toBe(true);
    }
  });
});
