import { useShallow } from 'zustand/react/shallow';
import { useEffect, useMemo, useState } from 'react';
import { useLocation, useNavigate } from 'react-router-dom';
import { useHistoryBackedView } from '@/hooks/useHistoryBackedView';
import { Trash2 } from 'lucide-react';
import { listWorkflows, createWorkflow, deleteWorkflow } from '@/services';
import type { Workflow, WorkflowNode } from '@/services/contracts/workflowAgent';
import { GlassCard } from '@/components/design/GlassCard';
import { MapSectionLoader } from '@/components/ui/VideoLoader';
import { Button } from '@/components/design/Button';
import { TabBar } from '@/components/design/TabBar';
import { useWorkflowStore } from '@/stores/workflowStore';
import { getCapsuleType } from './capsuleRegistry';
import { NodeTypeLabels } from '@/services/contracts/workflowAgent';
import { TemplatePickerDialog } from './TemplatePickerDialog';
import type { WorkflowTemplate } from './workflowTemplates';
import { ExecutionListPanel } from './ExecutionListPanel';
import { ExecutionDetailPanel } from './ExecutionDetailPanel';

// ═══════════════════════════════════════════════════════════════
// 工作流列表页 — 卡片网格 + 统计总览 + Mini DAG 预览
// ═══════════════════════════════════════════════════════════════

// ── 工具函数 ─────────────────────────────────────────────────

function timeAgo(iso: string | null | undefined): string {
  const s = String(iso ?? '').trim();
  if (!s) return '从未';
  const d = new Date(s);
  if (Number.isNaN(d.getTime())) return '从未';
  const diff = Date.now() - d.getTime();
  if (diff < 60_000) return '刚刚';
  if (diff < 3600_000) return `${Math.floor(diff / 60_000)} 分钟前`;
  if (diff < 86400_000) return `${Math.floor(diff / 3600_000)} 小时前`;
  return `${Math.floor(diff / 86400_000)} 天前`;
}

/** 去掉重复的步骤名，保留先后 */
function stepNames(nodes: WorkflowNode[]): string[] {
  return [...new Set(nodes.map((n) => getCapsuleType(n.nodeType)?.name ?? NodeTypeLabels[n.nodeType] ?? n.nodeType))];
}

// ── 工作流卡片 ───────────────────────────────────────────────

function WorkflowCard({ workflow, onEdit, onCanvas, onExecutions, onDelete }: {
  workflow: Workflow;
  onEdit: () => void;
  onCanvas: () => void;
  onExecutions: () => void;
  onDelete: () => void;
}) {
  return (
    <GlassCard
      interactive
      padding="none"
      onClick={onEdit}
      className="group flex flex-col h-full overflow-hidden"
    >
      <div className="flex flex-1 flex-col p-4 pb-2">
        <div className="flex items-center gap-2.5">
          {workflow.avatarUrl && <img src={workflow.avatarUrl} alt="" className="h-8 w-8 shrink-0 rounded-[8px] object-cover" />}
          <h3 className="min-w-0 flex-1 truncate text-[14px] font-semibold text-token-primary">{workflow.name || '未命名工作流'}</h3>
          {!workflow.isEnabled && <span className="shrink-0 text-[11px] text-token-muted">已停用</span>}
        </div>
        {workflow.description && <p className="mt-1 line-clamp-2 text-[12px] leading-relaxed text-token-secondary">{workflow.description}</p>}
        <p className="mt-2 line-clamp-2 text-[12px] leading-relaxed text-token-muted">{stepNames(workflow.nodes).join(' → ') || '还没有步骤'}</p>
        <p className="mt-auto pt-3 text-[11px] text-token-muted">
          {workflow.executionCount ? `${workflow.executionCount} 次执行${workflow.lastExecutedAt ? ` · ${timeAgo(workflow.lastExecutedAt)}` : ''}` : '还没执行过'}
        </p>
      </div>

      {/* 操作栏 */}
      <div className="flex items-center gap-1 px-2 pb-2">
        <Button size="sm" variant="ghost" className="flex-1" onClick={(e) => { e.stopPropagation(); onEdit(); }}>编辑</Button>
        <Button size="sm" variant="ghost" className="flex-1" onClick={(e) => { e.stopPropagation(); onCanvas(); }}>画布</Button>
        <Button size="sm" variant="ghost" className="flex-1" onClick={(e) => { e.stopPropagation(); onExecutions(); }}>执行</Button>
        <Button size="sm" variant="ghost" aria-label="删除工作流" title="删除" className="text-token-muted" onClick={(e) => { e.stopPropagation(); onDelete(); }}><Trash2 size={14} /></Button>
      </div>
    </GlassCard>
  );
}

// ── 一句话起步（AI 生成入口） ───────────────────────────────

const AI_STARTER_EXAMPLES = [
  '每天定时抓取 TAPD 缺陷数据，用 LLM 分析后生成网页报告',
  '调用一个 REST API 拉数据，提取关键字段导出 CSV',
  '收到 Webhook 后用 LLM 总结并发站内通知',
];

function WorkflowAiStarter({ onStart, busy }: { onStart: (prompt: string) => void; busy: boolean }) {
  const [prompt, setPrompt] = useState('');
  function submit() { const t = prompt.trim(); if (t && !busy) onStart(t); }
  return (
    <div className="toolbar-fill rounded-[16px] px-4 pb-3 pt-4">
      <div className="flex flex-col gap-2">
        <div className="flex items-center gap-2 flex-wrap">
          <span className="text-[14px] font-semibold text-token-primary">一句话生成工作流</span>
          <span className="text-[12px] text-token-muted">描述你想做什么，AI 自动搭好并接线，缺的再补</span>
        </div>
        <textarea
          value={prompt}
          onChange={(e) => setPrompt(e.target.value)}
          onKeyDown={(e) => { if (e.key === 'Enter' && (e.metaKey || e.ctrlKey)) submit(); }}
          placeholder="例如：每天定时抓取 TAPD 缺陷数据，用 LLM 分析后生成网页报告（Cmd/Ctrl+Enter 发送）"
          rows={2}
          disabled={busy}
          className="w-full resize-none border-0 bg-transparent py-1 text-[14px] text-token-primary outline-none no-focus-ring placeholder:text-token-muted"
        />
        <div className="flex items-center justify-between gap-2 flex-wrap">
          <div className="flex items-center gap-1.5 flex-wrap">
            {AI_STARTER_EXAMPLES.map((ex) => (
              <button
                key={ex}
                onClick={() => setPrompt(ex)}
                disabled={busy}
                className="surface-inset text-token-muted text-[11px] px-2 py-1 rounded-full hover-bg-soft transition-colors disabled:opacity-50"
              >
                {ex.length > 18 ? ex.slice(0, 18) + '…' : ex}
              </button>
            ))}
          </div>
          <Button variant="secondary" size="sm" onClick={submit} disabled={busy || !prompt.trim()}>
            {busy ? '生成中…' : 'AI 生成工作流'}
          </Button>
        </div>
      </div>
    </div>
  );
}

// ── 空状态 ─────────────────────────────────────────────────

function EmptyState({ onCreate, creating }: { onCreate: () => void; creating: boolean }) {
  return (
    <div className="flex flex-col items-center gap-2 py-24 text-center">
      <h3 className="text-[16px] font-semibold text-token-primary">还没有工作流</h3>
      <p className="text-[13px] text-token-muted">在上面写一句话让 AI 搭好，或者自己从空白画布开始</p>
      <Button variant="secondary" size="sm" className="mt-3" onClick={onCreate} disabled={creating}>{creating ? '创建中' : '空白画布'}</Button>
    </div>
  );
}

// ── 主页面 ─────────────────────────────────────────────────

export function WorkflowListPage() {
  const navigate = useNavigate();
  const location = useLocation();
  const { viewMode, setViewMode, setSelectedWorkflow, setSelectedExecution } = useWorkflowStore(useShallow((s) => ({ viewMode: s.viewMode, setViewMode: s.setViewMode, setSelectedWorkflow: s.setSelectedWorkflow, setSelectedExecution: s.setSelectedExecution })));
  const [workflows, setWorkflows] = useState<Workflow[]>([]);
  const [loading, setLoading] = useState(true);
  const [creating, setCreating] = useState(false);
  const [templateOpen, setTemplateOpen] = useState(false);
  const [templateImporting, setTemplateImporting] = useState(false);
  const initialTemplateId = useMemo(() => {
    const params = new URLSearchParams(location.search);
    return params.get('template');
  }, [location.search]);

  useEffect(() => {
    reload();
  }, []);

  useEffect(() => {
    if (initialTemplateId) setTemplateOpen(true);
  }, [initialTemplateId]);

  async function reload() {
    setLoading(true);
    try {
      const res = await listWorkflows({ pageSize: 100 });
      if (res.success && res.data) {
        setWorkflows(res.data.items);
      }
    } catch { /* ignore */ }
    setLoading(false);
  }

  async function handleCreate() {
    setCreating(true);
    try {
      const res = await createWorkflow({
        name: '新建工作流',
        description: '',
        icon: 'WF',
        tags: [],
      });
      if (res.success && res.data) {
        navigate(`/workflow-agent/${res.data.workflow.id}/canvas`);
      }
    } catch { /* ignore */ }
    setCreating(false);
  }

  // 一句话起步：建一个空白工作流后，带着需求进画布让 AI 自动生成
  async function handleStartFromAi(prompt: string) {
    const text = prompt.trim();
    if (!text || creating) return;
    setCreating(true);
    try {
      const res = await createWorkflow({ name: 'AI 工作流', description: '', icon: 'WF', tags: [] });
      if (res.success && res.data) {
        navigate(`/workflow-agent/${res.data.workflow.id}/canvas`, { state: { aiPrompt: text } });
      }
    } catch { /* ignore */ }
    setCreating(false);
  }

  async function handleDelete(wf: Workflow) {
    if (!confirm(`确定删除「${wf.name || '未命名'}」？`)) return;
    try {
      const res = await deleteWorkflow(wf.id);
      if (res.success) {
        setWorkflows((prev) => prev.filter((w) => w.id !== wf.id));
      }
    } catch { /* ignore */ }
  }

  async function handleImportTemplate(template: WorkflowTemplate, inputs: Record<string, string>) {
    setTemplateImporting(true);
    try {
      const { nodes, edges, variables } = template.build(inputs);
      const res = await createWorkflow({
        name: template.name,
        description: template.description,
        icon: template.icon,
        tags: template.tags,
        nodes,
        edges,
        variables,
      });
      if (res.success && res.data) {
        setTemplateOpen(false);
        navigate(`/workflow-agent/${res.data.workflow.id}/canvas`);
      }
    } catch { /* ignore */ }
    setTemplateImporting(false);
  }

  function handleOpenExecutions(wf: Workflow) {
    setSelectedWorkflow(wf);
    setSelectedExecution(null);
    setViewMode('execution-list');
  }

  // 列表 -> 执行历史 -> 执行详情是全屏切换链，必须逐级进浏览器历史：
  // 右滑/浏览器返回 = 详情回历史列表、再回工作流列表。
  // 刷新恢复依赖 store 里的 selectedWorkflow/selectedExecution（内存态），
  // 恢复不了时 hook 会清掉 param 回落列表。
  useHistoryBackedView({
    param: 'panel',
    value:
      viewMode === 'execution-list' ? 'executions'
      : viewMode === 'execution-detail' ? 'execution-detail'
      : null,
    onExit: () => setViewMode('list'),
    onRestore: (v) => {
      const store = useWorkflowStore.getState();
      if (v === 'executions') {
        if (!store.selectedWorkflow) return false;
        setViewMode('execution-list');
      } else if (v === 'execution-detail') {
        if (!store.selectedExecution) return false;
        setViewMode('execution-detail');
      } else {
        return false;
      }
    },
  });

  function closeTemplatePicker() {
    setTemplateOpen(false);
    if (initialTemplateId) navigate('/workflow-agent', { replace: true });
  }

  if (viewMode === 'execution-list') return <ExecutionListPanel />;
  if (viewMode === 'execution-detail') return <ExecutionDetailPanel />;

  return (
    <div className="h-full min-h-0 flex flex-col overflow-x-hidden overflow-y-auto gap-4">
      <TabBar
        title="工作流自动化"
        actions={
          <div className="flex items-center gap-2">
            <Button
              data-tour-id="workflow-from-template-btn"
              variant="ghost"
              size="xs"
              onClick={() => setTemplateOpen(true)}
              disabled={creating}
              title="从预定义模板一键创建工作流"
            >
              从模板创建
            </Button>
            <Button
              data-tour-id="workflow-create-btn"
              variant="primary"
              size="xs"
              onClick={handleCreate}
              disabled={creating}
            >
              {creating ? '创建中' : '新建工作流'}
            </Button>
          </div>
        }
      />

      {/* 一句话起步：描述需求 → AI 自动生成可执行工作流 */}
      <WorkflowAiStarter onStart={handleStartFromAi} busy={creating} />

      <div data-tour-id="workflow-list" className="pb-6 w-full">

        {/* 加载态 */}
        {loading && <MapSectionLoader text="加载中..." />}

        {/* 空状态 */}
        {!loading && workflows.length === 0 && (
          <EmptyState onCreate={handleCreate} creating={creating} />
        )}

        {/* 卡片网格 */}
        {!loading && workflows.length > 0 && (
          <div className="grid grid-cols-1 items-stretch gap-4 sm:grid-cols-2 lg:grid-cols-3">
            {workflows.map((wf) => (
              <WorkflowCard
                key={wf.id}
                workflow={wf}
                onEdit={() => navigate(`/workflow-agent/${wf.id}`)}
                onCanvas={() => navigate(`/workflow-agent/${wf.id}/canvas`)}
                onExecutions={() => handleOpenExecutions(wf)}
                onDelete={() => handleDelete(wf)}
              />
            ))}
          </div>
        )}
      </div>

      {/* 模板选择器弹窗 */}
      <TemplatePickerDialog
        open={templateOpen}
        onClose={closeTemplatePicker}
        onImport={handleImportTemplate}
        importing={templateImporting}
        initialTemplateId={initialTemplateId}
      />
    </div>
  );
}
