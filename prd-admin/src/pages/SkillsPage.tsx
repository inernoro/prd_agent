import { MapSectionLoader } from '@/components/ui/VideoLoader';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { ModelTypePicker } from '@/components/model/ModelTypePicker';
import { GlassCard } from '@/components/design/GlassCard';
import { PageHeader } from '@/components/design/PageHeader';
import { Button } from '@/components/design/Button';
import { EmptyState, SearchField } from '@/components/design/ListPage';
import { SegmentPills } from '@/components/design/SegmentPills';
import { useBreakpoint } from '@/hooks/useBreakpoint';
import { Dialog } from '@/components/ui/Dialog';
import { readSseStream } from '@/lib/sse';
import { useAuthStore } from '@/stores/authStore';
import { SystemPromptsPanel } from '@/components/skills/SystemPromptsPanel';
import { ArrowLeft, Copy, PanelLeftClose, PanelLeftOpen, Plus, Save, Sparkles, Square, Trash2 } from 'lucide-react';
import {
  listAdminSkills,
  createAdminSkill,
  updateAdminSkill,
  deleteAdminSkill,
  type AdminSkill,
  type AdminCreateSkillRequest,
  type SkillExecutionConfig,
  type SkillInputConfig,
  type SkillOutputConfig,
} from '@/services/real/skills';

// ━━━ 技能模板 ━━━━━━━━

interface SkillTemplate {
  title: string;
  description: string;
  category: string;
  tags: string[];
  roles: string[];
  contextScope: string;
  acceptsUserInput: boolean;
  promptTemplate: string;
  outputMode: string;
}

const SKILL_TEMPLATES: SkillTemplate[] = [
  {
    title: 'PRD 需求审查',
    description: '对 PRD 文档进行全面审查，检查需求完整性、一致性和可行性',
    category: 'analysis',
    tags: ['审查', '需求', 'PRD'],
    roles: ['PM'],
    contextScope: 'prd',
    acceptsUserInput: false,
    promptTemplate: '请对当前 PRD 文档进行全面审查，包括：\n1. 需求完整性检查\n2. 逻辑一致性验证\n3. 技术可行性评估\n4. 边界条件分析\n5. 改进建议',
    outputMode: 'chat',
  },
  {
    title: '测试用例生成',
    description: '根据 PRD 自动生成测试用例，覆盖功能测试、边界测试和异常场景',
    category: 'testing',
    tags: ['测试', 'QA', '用例'],
    roles: ['QA'],
    contextScope: 'prd',
    acceptsUserInput: true,
    promptTemplate: '根据当前 PRD 内容，生成完整的测试用例，包括：\n1. 正向功能测试\n2. 边界值测试\n3. 异常场景测试\n4. 兼容性测试\n5. 性能测试建议\n\n输出格式：表格（编号/模块/测试点/步骤/预期结果/优先级）',
    outputMode: 'chat',
  },
  {
    title: '技术方案评估',
    description: '从开发角度分析 PRD，评估技术复杂度并给出架构建议',
    category: 'development',
    tags: ['技术', '架构', '评估'],
    roles: ['DEV'],
    contextScope: 'prd',
    acceptsUserInput: true,
    promptTemplate: '请从技术角度分析当前 PRD，包括：\n1. 技术复杂度评估（高/中/低）\n2. 推荐技术架构方案\n3. 数据模型设计建议\n4. API 接口设计\n5. 潜在技术风险\n6. 工作量估算（人天）',
    outputMode: 'chat',
  },
  {
    title: '用户故事拆分',
    description: '将 PRD 拆分为用户故事，按优先级排序并估算故事点',
    category: 'analysis',
    tags: ['用户故事', '拆分', '敏捷'],
    roles: ['PM'],
    contextScope: 'prd',
    acceptsUserInput: false,
    promptTemplate: '将当前 PRD 拆分为用户故事：\n1. 按功能模块分组\n2. 每个故事包含：标题、As a/I want/So that 描述、验收标准\n3. 标注优先级（P0/P1/P2）\n4. 估算故事点\n5. 标注依赖关系',
    outputMode: 'chat',
  },
  {
    title: 'API 文档生成',
    description: '根据 PRD 中的功能描述，自动生成 RESTful API 接口文档',
    category: 'development',
    tags: ['API', '文档', '接口'],
    roles: ['DEV'],
    contextScope: 'prd',
    acceptsUserInput: true,
    promptTemplate: '根据 PRD 生成 RESTful API 文档：\n1. 接口列表（路径/方法/描述）\n2. 请求参数（Query/Body/Path）\n3. 响应结构（JSON Schema）\n4. 错误码定义\n5. 认证方式说明\n\n格式：Markdown，每个接口一个章节',
    outputMode: 'chat',
  },
  {
    title: '竞品对比分析',
    description: '将 PRD 功能与市场竞品对比，找出差异化优势和改进空间',
    category: 'analysis',
    tags: ['竞品', '分析', '市场'],
    roles: [],
    contextScope: 'prd',
    acceptsUserInput: true,
    promptTemplate: '基于当前 PRD 进行竞品分析：\n1. 核心功能对比矩阵\n2. 差异化优势识别\n3. 功能缺口分析\n4. 用户体验对比\n5. 改进建议（优先级排序）\n\n{{userInput}}',
    outputMode: 'chat',
  },
  {
    title: '数据库设计',
    description: '从 PRD 中提取数据实体，生成数据库表结构设计',
    category: 'development',
    tags: ['数据库', '设计', '建模'],
    roles: ['DEV'],
    contextScope: 'prd',
    acceptsUserInput: false,
    promptTemplate: '根据 PRD 设计数据库结构：\n1. 实体识别与关系分析（ER 图描述）\n2. 集合/表结构设计（字段名/类型/说明/索引）\n3. 数据关联关系\n4. 索引设计建议\n5. 数据迁移注意事项',
    outputMode: 'chat',
  },
  {
    title: '风险评估报告',
    description: '识别项目中的风险点，评估影响程度并制定应对策略',
    category: 'analysis',
    tags: ['风险', '评估', '项目管理'],
    roles: ['PM'],
    contextScope: 'prd',
    acceptsUserInput: false,
    promptTemplate: '对当前 PRD 进行风险评估：\n1. 风险识别（技术/业务/资源/时间）\n2. 风险矩阵（概率 × 影响程度）\n3. 每个风险的应对策略\n4. 关键里程碑风险预警\n5. 风险监控建议',
    outputMode: 'chat',
  },
  {
    title: '验收标准生成',
    description: '为 PRD 中每个功能点生成可量化的验收标准',
    category: 'testing',
    tags: ['验收', '标准', 'DoD'],
    roles: ['QA', 'PM'],
    contextScope: 'prd',
    acceptsUserInput: false,
    promptTemplate: '为 PRD 中每个功能模块生成验收标准（Definition of Done）：\n1. 功能验收标准（可测试的条目）\n2. 性能验收标准（响应时间/吞吐量）\n3. 安全验收标准\n4. 兼容性验收标准\n5. 文档验收标准\n\n格式：复选框列表，每个条目可直接用于验收',
    outputMode: 'chat',
  },
];

const CATEGORY_LABEL: Record<string, string> = {
  analysis: '分析',
  testing: '测试',
  development: '开发',
  general: '通用',
};

// ━━━ 默认配置 ━━━━━━━━

const defaultInput: SkillInputConfig = {
  contextScope: 'prd',
  acceptsUserInput: false,
  acceptsAttachments: false,
  parameters: [],
};

const defaultExecution: SkillExecutionConfig = {
  promptTemplate: '',
  modelType: 'chat',
  toolChain: [],
};

const defaultOutput: SkillOutputConfig = {
  mode: 'chat',
  echoToChat: false,
};

const ROLE_OPTIONS = ['PM', 'DEV', 'QA'] as const;
const CONTEXT_OPTIONS = [
  { value: 'prd', label: 'PRD 文档' },
  { value: 'all', label: '全部消息' },
  { value: 'current', label: '当前对话' },
  { value: 'none', label: '无上下文' },
];
const OUTPUT_MODES = [
  { value: 'chat', label: '对话输出' },
  { value: 'download', label: '文件下载' },
  { value: 'clipboard', label: '复制到剪贴板' },
];
const VISIBILITY_OPTIONS = [
  { value: 'system', label: '系统' },
  { value: 'public', label: '公共' },
];

// ━━━ Helpers ━━━━━━━━

function getApiBaseUrl() {
  const raw = (import.meta.env.VITE_API_BASE_URL as string | undefined) ?? '';
  return raw.trim().replace(/\/+$/, '');
}

function joinUrl(base: string, path: string) {
  const b = base.replace(/\/+$/, '');
  const p = path.replace(/^\/+/, '');
  if (!b) return `/${p}`;
  return `${b}/${p}`;
}

type PromptOptimizeStreamEvent = {
  type: 'start' | 'delta' | 'done' | 'error';
  content?: string;
  errorCode?: string;
  errorMessage?: string;
};

// ━━━ Tabs ━━━━━━━━

type TabKey = 'skills' | 'system' | 'templates';

const TABS: Array<{ key: TabKey; label: string }> = [
  { key: 'skills', label: '技能管理' },
  { key: 'system', label: '系统指令' },
  { key: 'templates', label: '模板市场' },
];

// ━━━ 主组件 ━━━━━━━━

export default function SkillsPage() {
  const { isMobile } = useBreakpoint();
  const [skills, setSkills] = useState<AdminSkill[]>([]);
  const [loading, setLoading] = useState(true);
  const [selected, setSelected] = useState<AdminSkill | null>(null);
  const [isCreating, setIsCreating] = useState(false);
  const [saving, setSaving] = useState(false);
  const [msg, setMsg] = useState<{ type: 'ok' | 'err'; text: string } | null>(null);
  const [activeTab, setActiveTab] = useState<TabKey>('skills');
  const [searchQuery, setSearchQuery] = useState('');
  const [categoryFilter, setCategoryFilter] = useState<string>('all');
  const [listCollapsed, setListCollapsed] = useState(false);
  const [advancedOpen, setAdvancedOpen] = useState(false);

  // ━━━ 表单状态 ━━━

  const [title, setTitle] = useState('');
  const [description, setDescription] = useState('');
  const [skillKey, setSkillKey] = useState('');
  const [icon, setIcon] = useState('');
  const [category, setCategory] = useState('general');
  const [tags, setTags] = useState('');
  const [roles, setRoles] = useState<string[]>([]);
  const [visibility, setVisibility] = useState('system');
  const [order, setOrder] = useState(1);
  const [isEnabled, setIsEnabled] = useState(true);
  const [isBuiltIn, setIsBuiltIn] = useState(false);
  const [contextScope, setContextScope] = useState('prd');
  const [acceptsUserInput, setAcceptsUserInput] = useState(false);
  const [acceptsAttachments, setAcceptsAttachments] = useState(false);
  const [promptTemplate, setPromptTemplate] = useState('');
  const [systemPromptOverride, setSystemPromptOverride] = useState('');
  const [modelType, setModelType] = useState('chat');
  const [outputMode, setOutputMode] = useState('chat');
  const [echoToChat, setEchoToChat] = useState(false);

  // ━━━ 魔法棒（提示词优化）━━━

  const token = useAuthStore((s) => s.token);
  const [optOpen, setOptOpen] = useState(false);
  const [optBusy, setOptBusy] = useState(false);
  const [optError, setOptError] = useState<string | null>(null);
  const [optText, setOptText] = useState('');
  const [optOriginal, setOptOriginal] = useState('');
  const optAbortRef = useRef<AbortController | null>(null);

  // ━━━ 拖拽排序 ━━━

  const [dragOverKey, setDragOverKey] = useState<string | null>(null);

  // ━━━ 加载 ━━━

  const fetchSkills = useCallback(async () => {
    setLoading(true);
    const res = await listAdminSkills();
    if (res.success && res.data) {
      setSkills(res.data.skills);
    }
    setLoading(false);
  }, []);

  useEffect(() => { fetchSkills(); }, [fetchSkills]);

  // ━━━ 统计 ━━━

  const enabledCount = useMemo(() => skills.filter(s => s.isEnabled).length, [skills]);

  // ━━━ 填充表单 ━━━

  const fillForm = useCallback((s: AdminSkill | null) => {
    if (!s) {
      setTitle(''); setDescription(''); setSkillKey(''); setIcon('');
      setCategory('general'); setTags(''); setRoles([]); setVisibility('system');
      setOrder(1); setIsEnabled(true); setIsBuiltIn(false);
      setContextScope('prd'); setAcceptsUserInput(false); setAcceptsAttachments(false);
      setPromptTemplate(''); setSystemPromptOverride(''); setModelType('chat');
      setOutputMode('chat'); setEchoToChat(false);
      return;
    }
    setTitle(s.title);
    setDescription(s.description);
    setSkillKey(s.skillKey);
    setIcon(s.icon ?? '');
    setCategory(s.category);
    setTags(s.tags.join(', '));
    setRoles(s.roles);
    setVisibility(s.visibility);
    setOrder(s.order);
    setIsEnabled(s.isEnabled);
    setIsBuiltIn(s.isBuiltIn);
    setContextScope(s.input?.contextScope ?? 'prd');
    setAcceptsUserInput(s.input?.acceptsUserInput ?? false);
    setAcceptsAttachments(s.input?.acceptsAttachments ?? false);
    setPromptTemplate(s.execution?.promptTemplate ?? '');
    setSystemPromptOverride(s.execution?.systemPromptOverride ?? '');
    setModelType(s.execution?.modelType ?? 'chat');
    setOutputMode(s.output?.mode ?? 'chat');
    setEchoToChat(s.output?.echoToChat ?? false);
  }, []);

  const handleSelect = useCallback((s: AdminSkill) => {
    setSelected(s); setIsCreating(false); fillForm(s); setMsg(null);
  }, [fillForm]);

  const handleNew = useCallback(() => {
    setSelected(null); setIsCreating(true); fillForm(null); setMsg(null);
    setActiveTab('skills');
  }, [fillForm]);

  // ━━━ 从模板创建 ━━━

  const handleCreateFromTemplate = useCallback((tpl: SkillTemplate) => {
    setSelected(null);
    setIsCreating(true);
    setMsg(null);
    setActiveTab('skills');

    setTitle(tpl.title);
    setDescription(tpl.description);
    setSkillKey('');
    setIcon('');
    setCategory(tpl.category);
    setTags(tpl.tags.join(', '));
    setRoles(tpl.roles);
    setVisibility('system');
    setOrder(skills.length + 1);
    setIsEnabled(true);
    setIsBuiltIn(false);
    setContextScope(tpl.contextScope);
    setAcceptsUserInput(tpl.acceptsUserInput);
    setAcceptsAttachments(false);
    setPromptTemplate(tpl.promptTemplate);
    setSystemPromptOverride('');
    setModelType('chat');
    setOutputMode(tpl.outputMode);
    setEchoToChat(false);
  }, [skills.length]);

  // ━━━ 构建请求体 ━━━

  const buildRequest = useCallback((): AdminCreateSkillRequest => ({
    skillKey: skillKey || undefined,
    title,
    description,
    icon: icon || undefined,
    category,
    tags: tags.split(',').map(t => t.trim()).filter(Boolean),
    roles,
    visibility,
    order,
    isEnabled,
    isBuiltIn,
    input: {
      ...defaultInput,
      contextScope,
      acceptsUserInput,
      acceptsAttachments,
    },
    execution: {
      ...defaultExecution,
      promptTemplate,
      systemPromptOverride: systemPromptOverride || undefined,
      modelType,
    },
    output: {
      ...defaultOutput,
      mode: outputMode,
      echoToChat,
    },
  }), [title, description, skillKey, icon, category, tags, roles, visibility, order,
       isEnabled, isBuiltIn, contextScope, acceptsUserInput, acceptsAttachments,
       promptTemplate, systemPromptOverride, modelType, outputMode, echoToChat]);

  // ━━━ 保存 ━━━

  const handleSave = useCallback(async () => {
    if (!title.trim()) { setMsg({ type: 'err', text: '名称不能为空' }); return; }
    setSaving(true);
    const req = buildRequest();
    const res = isCreating
      ? await createAdminSkill(req)
      : selected
        ? await updateAdminSkill(selected.skillKey, req)
        : null;

    if (res?.success) {
      setMsg({ type: 'ok', text: isCreating ? '创建成功' : '保存成功' });
      setIsCreating(false);
      await fetchSkills();
      if (isCreating && res.data && 'skillKey' in res.data) {
        const newKey = (res.data as { skillKey: string }).skillKey;
        const updated = await listAdminSkills();
        if (updated.success && updated.data) {
          setSkills(updated.data.skills);
          const found = updated.data.skills.find(s => s.skillKey === newKey);
          if (found) { setSelected(found); fillForm(found); }
        }
      }
    } else {
      setMsg({ type: 'err', text: res?.error?.message ?? '操作失败' });
    }
    setSaving(false);
  }, [title, buildRequest, isCreating, selected, fetchSkills, fillForm]);

  // ━━━ 删除 ━━━

  const handleDelete = useCallback(async () => {
    if (!selected) return;
    if (!window.confirm(`确定删除技能「${selected.title}」？`)) return;
    const res = await deleteAdminSkill(selected.skillKey);
    if (res?.success) {
      setMsg({ type: 'ok', text: '已删除' });
      setSelected(null); fillForm(null);
      fetchSkills();
    } else {
      setMsg({ type: 'err', text: res?.error?.message ?? '删除失败' });
    }
  }, [selected, fetchSkills, fillForm]);

  // ━━━ 魔法棒函数 ━━━

  const cancelOptimize = useCallback(() => {
    try { optAbortRef.current?.abort(); } catch { /* ignore */ }
    optAbortRef.current = null;
    setOptBusy(false);
  }, []);

  const startOptimize = useCallback(async () => {
    if (!token) { setOptError('未登录或 Token 缺失'); return; }
    const pt = promptTemplate.trim();
    if (!pt) { setOptError('当前提示词为空，无法优化'); return; }

    cancelOptimize();
    const ac = new AbortController();
    optAbortRef.current = ac;
    setOptBusy(true);
    setOptError(null);
    setOptText('');
    setOptOriginal(pt);

    let res: Response;
    try {
      const url = joinUrl(getApiBaseUrl(), '/api/prompts/optimize/stream');
      res = await fetch(url, {
        method: 'POST',
        headers: { Accept: 'text/event-stream', 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
        body: JSON.stringify({ promptTemplate: pt, title, mode: 'strict' }),
        signal: ac.signal,
      });
    } catch (e) {
      setOptBusy(false);
      optAbortRef.current = null;
      setOptError(`请求失败：${e instanceof Error ? e.message : '网络错误'}`);
      return;
    }

    if (!res.ok) {
      setOptBusy(false);
      optAbortRef.current = null;
      const t = await res.text().catch(() => '');
      setOptError(t || `HTTP ${res.status} ${res.statusText}`);
      return;
    }

    try {
      await readSseStream(res, (evt) => {
        if (!evt.data) return;
        try {
          const obj = JSON.parse(evt.data) as PromptOptimizeStreamEvent;
          if (obj.type === 'delta' && obj.content) setOptText((prev) => prev + obj.content);
          else if (obj.type === 'error') { setOptError(obj.errorMessage || '优化失败'); setOptBusy(false); optAbortRef.current = null; }
          else if (obj.type === 'done') { setOptBusy(false); optAbortRef.current = null; }
        } catch { /* ignore */ }
      }, ac.signal);
    } finally {
      if (ac.signal.aborted) { setOptBusy(false); optAbortRef.current = null; }
    }
  }, [token, promptTemplate, title, cancelOptimize]);

  const applyOptimized = useCallback(() => {
    const next = optText.trim();
    if (!next) return;
    setPromptTemplate(next);
    setOptOpen(false);
    setMsg({ type: 'ok', text: '已替换为优化后的提示词（别忘了点保存）' });
  }, [optText]);

  // ━━━ 拖拽排序处理 ━━━

  const handleDragStart = useCallback((e: React.DragEvent, skillKey: string) => {
    e.dataTransfer.setData('text/plain', skillKey);
    e.dataTransfer.effectAllowed = 'move';
  }, []);

  const handleDragOver = useCallback((e: React.DragEvent, skillKey: string) => {
    e.preventDefault();
    setDragOverKey(skillKey);
  }, []);

  const handleDragLeave = useCallback(() => {
    setDragOverKey(null);
  }, []);

  const handleDrop = useCallback(async (e: React.DragEvent, toKey: string) => {
    e.preventDefault();
    setDragOverKey(null);
    const fromKey = e.dataTransfer.getData('text/plain');
    if (!fromKey || fromKey === toKey) return;

    // Find skills and swap order
    const fromSkill = skills.find(s => s.skillKey === fromKey);
    const toSkill = skills.find(s => s.skillKey === toKey);
    if (!fromSkill || !toSkill) return;

    // Get list in same visibility group, sorted by order
    const group = skills.filter(s => s.visibility === fromSkill.visibility).sort((a, b) => a.order - b.order);
    const fromIdx = group.findIndex(s => s.skillKey === fromKey);
    const toIdx = group.findIndex(s => s.skillKey === toKey);
    if (fromIdx < 0 || toIdx < 0) return;

    // Reorder
    const reordered = [...group];
    const [moved] = reordered.splice(fromIdx, 1);
    reordered.splice(toIdx, 0, moved);

    // Update local state with new orders
    const orderUpdates = new Map<string, number>();
    reordered.forEach((s, i) => { orderUpdates.set(s.skillKey, i + 1); });

    setSkills(prev => prev.map(s => {
      const newOrder = orderUpdates.get(s.skillKey);
      return newOrder !== undefined ? { ...s, order: newOrder } : s;
    }));

    // Persist changed skills silently
    const changedSkills = reordered.filter((s, i) => s.order !== i + 1);
    for (const s of changedSkills) {
      const newOrder = orderUpdates.get(s.skillKey)!;
      await updateAdminSkill(s.skillKey, {
        title: s.title, description: s.description, icon: s.icon, category: s.category,
        tags: s.tags, roles: s.roles, visibility: s.visibility, order: newOrder,
        isEnabled: s.isEnabled, isBuiltIn: s.isBuiltIn, input: s.input, execution: s.execution, output: s.output,
      });
    }

    // Update selected skill's order in form if needed
    if (selected && orderUpdates.has(selected.skillKey)) {
      setOrder(orderUpdates.get(selected.skillKey)!);
    }
  }, [skills, selected]);

  // ━━━ 角色切换 ━━━

  const toggleRole = useCallback((r: string) => {
    setRoles(prev => prev.includes(r) ? prev.filter(x => x !== r) : [...prev, r]);
  }, []);

  // ━━━ 分组显示 ━━━

  const groups = useMemo(() => {
    const q = searchQuery.trim().toLowerCase();
    const hit = (s: AdminSkill) => !q || s.title.toLowerCase().includes(q) || s.skillKey.toLowerCase().includes(q);
    return [
      { label: '系统技能', items: skills.filter(s => s.visibility === 'system' && hit(s)) },
      { label: '公共技能', items: skills.filter(s => s.visibility === 'public' && hit(s)) },
    ].filter(group => group.items.length > 0);
  }, [skills, searchQuery]);

  // ━━━ 模板过滤 ━━━

  const filteredTemplates = useMemo(() => {
    let result = SKILL_TEMPLATES;
    if (searchQuery) {
      const q = searchQuery.toLowerCase();
      result = result.filter(t =>
        t.title.toLowerCase().includes(q) ||
        t.description.toLowerCase().includes(q) ||
        t.tags.some(tag => tag.toLowerCase().includes(q))
      );
    }
    if (categoryFilter !== 'all') {
      result = result.filter(t => t.category === categoryFilter);
    }
    return result;
  }, [searchQuery, categoryFilter]);

  // ━━━ 模板中已创建检查 ━━━

  const isTemplateCreated = useCallback((tpl: SkillTemplate) => {
    return skills.some(s => s.title === tpl.title);
  }, [skills]);

  // ━━━ 渲染 ━━━

  const showEditor = selected || isCreating;
  const mobileShowEditor = isMobile && showEditor;

  const handleMobileBack = useCallback(() => {
    setSelected(null);
    setIsCreating(false);
    setMsg(null);
  }, []);

  return (
    <div className="flex h-full min-h-0 flex-col gap-4">
      {/* ━━━ 顶部 Header ━━━ */}
      <PageHeader
        title="技能管理"
        tabs={TABS}
        activeTab={activeTab}
        onTabChange={(k) => { setActiveTab(k as TabKey); setSelected(null); setIsCreating(false); }}
        actions={
          activeTab === 'skills' ? (
            <Button size="sm" variant="primary" onClick={handleNew}><Plus size={14} />新建技能</Button>
          ) : undefined
        }
      />


      {/* ━━━ Tab: 技能管理 ━━━ */}
      {activeTab === 'skills' && (
        <div className={`flex min-h-0 flex-1 gap-8 ${isMobile ? 'flex-col' : ''}`}>
          {/* 左侧列表，和正文同一个面；收起后由编辑区左上角的按钮展开 */}
          {(isMobile ? !mobileShowEditor : !listCollapsed) && (
            <div className={`flex min-h-0 flex-col gap-3 ${isMobile ? 'flex-1' : 'w-[268px] shrink-0'}`}>
              <div className="flex items-center gap-1.5">
                <SearchField value={searchQuery} onChange={setSearchQuery} placeholder="查找技能" className="min-w-0 flex-1 sm:w-auto" />
                {!isMobile && (
                  <button type="button" aria-label="收起列表" title="收起列表" onClick={() => setListCollapsed(true)}
                    className="inline-flex h-8 w-8 shrink-0 cursor-pointer items-center justify-center rounded-lg text-token-muted hover-bg-soft hover-text-primary">
                    <PanelLeftClose size={15} />
                  </button>
                )}
              </div>
              <div className="flex min-h-0 flex-1 flex-col gap-4 overflow-y-auto" style={{ overscrollBehavior: 'contain' }}>
                {loading && <MapSectionLoader />}
                {!loading && groups.map(group => (
                  <section key={group.label}>
                    <h3 className="mb-1 px-2.5 text-[12px] text-token-muted">{group.label} {group.items.length}</h3>
                    {group.items.map(s => (
                      <SkillListItem
                        key={s.skillKey} skill={s}
                        active={selected?.skillKey === s.skillKey}
                        onClick={() => handleSelect(s)}
                        dragOver={dragOverKey === s.skillKey}
                        onDragStart={(e) => handleDragStart(e, s.skillKey)}
                        onDragOver={(e) => handleDragOver(e, s.skillKey)}
                        onDragLeave={handleDragLeave}
                        onDrop={(e) => handleDrop(e, s.skillKey)}
                      />
                    ))}
                  </section>
                ))}
                {!loading && skills.length > 0 && groups.length === 0 && (
                  <p className="px-2.5 text-[13px] text-token-muted">没有叫「{searchQuery}」的技能</p>
                )}
                {!loading && skills.length === 0 && <p className="px-2.5 text-[13px] text-token-muted">还没有技能</p>}
              </div>
            </div>
          )}

          {/* 右侧编辑器 - 占满剩余空间 */}
          {(!isMobile || mobileShowEditor) && (
            <div className="flex-1 min-w-0 flex flex-col min-h-0">
            <GlassCard className="flex-1 flex flex-col h-full" overflow="hidden" padding="none">
              {!showEditor ? (
                <EmptyState
                  title={skills.length ? '从左边选一个技能来改' : '先建第一个技能'}
                  description={skills.length ? `一共 ${skills.length} 个，启用了 ${enabledCount} 个` : '可以从模板开始，也可以自己写'}
                  action={(
                    <div className="flex gap-2">
                      {!isMobile && listCollapsed && <Button size="sm" onClick={() => setListCollapsed(false)}>展开列表</Button>}
                      <Button size="sm" variant="primary" onClick={() => setActiveTab('templates')}>从模板创建</Button>
                    </div>
                  )}
                />
              ) : (
                <>
                  {/* 顶栏 */}
                  <div className="flex shrink-0 flex-wrap items-center gap-2 pb-4">
                    {isMobile && <Button size="sm" variant="ghost" onClick={handleMobileBack}><ArrowLeft size={14} />返回</Button>}
                    {!isMobile && listCollapsed && (
                      <button type="button" aria-label="展开列表" title="展开列表" onClick={() => setListCollapsed(false)}
                        className="inline-flex h-8 w-8 cursor-pointer items-center justify-center rounded-lg text-token-muted hover-bg-soft hover-text-primary">
                        <PanelLeftOpen size={15} />
                      </button>
                    )}
                    <h2 className="min-w-0 flex-1 truncate text-[17px] font-semibold text-token-primary">
                      {isCreating ? '新技能' : selected?.title}
                      {selected && !selected.isEnabled && <span className="ml-2 text-[12px] font-normal text-token-muted">已停用</span>}
                    </h2>
                    {msg && <span role="status" className="text-[12px]" style={{ color: msg.type === 'ok' ? 'var(--accent-fg-success)' : 'var(--accent-fg-danger)' }}>{msg.text}</span>}
                    {selected && !isCreating && <Button size="sm" variant="ghost" onClick={handleDelete}><Trash2 size={14} />删除</Button>}
                    <Button size="sm" variant="primary" onClick={handleSave} disabled={saving}>{saving ? '保存中' : '保存'}</Button>
                  </div>

                  {/* 编辑表单 */}
                  <div className="min-h-0 flex-1 space-y-5 overflow-y-auto" style={{ overscrollBehavior: 'contain' }}>
                    {/* ━━━ 核心区：名称 + 角色 + 提示词模板 ━━━ */}
                    <div className="grid grid-cols-1 sm:grid-cols-[1fr_auto] gap-3 items-end">
                      <Field label="名称 *">
                        <input value={title} onChange={e => setTitle(e.target.value)} className="field-input" placeholder="技能名称" />
                      </Field>
                      <div>
                        <label className="text-xs text-token-secondary mb-1 block">适用角色</label>
                        <div className="flex gap-1.5">
                          {ROLE_OPTIONS.map(r => (
                            <button key={r} onClick={() => toggleRole(r)}
                              aria-pressed={roles.includes(r)}
                              className={`h-8 cursor-pointer rounded-lg px-3 text-[12px] transition-colors ${
                                roles.includes(r) ? 'bg-token-elevated font-semibold text-token-primary shadow-sm' : 'bg-token-nested text-token-muted hover-text-primary'
                              }`}
                            >{r}</button>
                          ))}
                          {roles.length === 0 && <span className="text-[10px] text-token-muted self-center ml-1">全部</span>}
                        </div>
                      </div>
                    </div>

                    <Field label="提示词模板">
                      <div className="relative">
                        <textarea value={promptTemplate} onChange={e => setPromptTemplate(e.target.value)}
                          className="field-input min-h-[200px] font-mono text-xs pr-12" placeholder="支持 {{userInput}} 占位符" />
                        <button
                          type="button"
                          onClick={() => {
                            if (optBusy) { cancelOptimize(); return; }
                            setOptOriginal(promptTemplate.trim());
                            setOptText('');
                            setOptError(null);
                            setOptOpen(true);
                            void startOptimize();
                          }}
                          className="absolute bottom-2 right-2 h-8 w-8 inline-flex items-center justify-center rounded-lg transition-colors"
                          style={{
                            background: optBusy ? 'rgba(239,68,68,0.12)' : 'var(--nested-block-bg)',
                            border: optBusy ? '1px solid rgba(239,68,68,0.28)' : '1px solid var(--border-subtle)',
                            color: optBusy ? 'rgba(239,68,68,0.95)' : 'var(--text-secondary)',
                          }}
                          title={optBusy ? '停止优化' : '魔法棒：优化提示词（大模型）'}
                        >
                          {optBusy ? <Square size={14} /> : <Sparkles size={14} />}
                        </button>
                      </div>
                    </Field>

                    <div className="flex items-center gap-3 flex-wrap">
                      <label className="flex items-center gap-1.5 text-xs text-token-secondary">
                        <input type="checkbox" checked={isEnabled} onChange={e => setIsEnabled(e.target.checked)} />
                        启用
                      </label>
                      <label className="flex items-center gap-1.5 text-xs text-token-secondary">
                        <input type="checkbox" checked={isBuiltIn} onChange={e => setIsBuiltIn(e.target.checked)} />
                        内置
                      </label>
                                            <Field label="排序">
                        <input type="number" value={order} onChange={e => setOrder(Number(e.target.value))}
                          className="field-input w-16" />
                      </Field>
                    </div>

                    {/* ━━━ 高级配置：折叠 ━━━ */}
                    <div>
                      <button
                        type="button"
                        onClick={() => setAdvancedOpen(!advancedOpen)}
                        className="text-xs text-token-muted hover-text-primary transition flex items-center gap-1.5"
                      >
                        <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2"
                          className={`transition-transform ${advancedOpen ? 'rotate-90' : ''}`}
                        ><path d="M9 18l6-6-6-6"/></svg>
                        高级配置
                      </button>

                      {advancedOpen && (
                        <div className="mt-4 space-y-6">
                          <Section title="基本信息">
                            <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                              <Field label="SkillKey">
                                <input value={skillKey} onChange={e => setSkillKey(e.target.value)}
                                  className="field-input" placeholder="自动生成" disabled={!isCreating} />
                              </Field>
                              <Field label="分类">
                                <select value={category} onChange={e => setCategory(e.target.value)} className="field-input">
                                  {Object.entries(CATEGORY_LABEL).map(([k, v]) => (
                                    <option key={k} value={k}>{v}</option>
                                  ))}
                                </select>
                              </Field>
                              <Field label="可见性">
                                <select value={visibility} onChange={e => setVisibility(e.target.value)} className="field-input">
                                  {VISIBILITY_OPTIONS.map(o => (
                                    <option key={o.value} value={o.value}>{o.label}</option>
                                  ))}
                                </select>
                              </Field>
                            </div>
                            <Field label="描述" className="mt-3">
                              <input value={description} onChange={e => setDescription(e.target.value)}
                                className="field-input" placeholder="简要描述技能的功能和用途" />
                            </Field>
                            <Field label="标签" className="mt-3">
                              <input value={tags} onChange={e => setTags(e.target.value)}
                                className="field-input" placeholder="逗号分隔，如: 分析, PRD, 审查" />
                            </Field>
                          </Section>

                          <Section title="输入配置">
                            <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                              <Field label="上下文范围">
                                <select value={contextScope} onChange={e => setContextScope(e.target.value)} className="field-input">
                                  {CONTEXT_OPTIONS.map(o => (
                                    <option key={o.value} value={o.value}>{o.label}</option>
                                  ))}
                                </select>
                              </Field>
                              <div className="flex flex-wrap items-end gap-4 pb-1">
                                <label className="flex items-center gap-1.5 text-xs text-token-secondary">
                                  <input type="checkbox" checked={acceptsUserInput} onChange={e => setAcceptsUserInput(e.target.checked)} />
                                  接受用户输入
                                </label>
                                <label className="flex items-center gap-1.5 text-xs text-token-secondary">
                                  <input type="checkbox" checked={acceptsAttachments} onChange={e => setAcceptsAttachments(e.target.checked)} />
                                  接受附件
                                </label>
                              </div>
                            </div>
                          </Section>

                          <Section title="执行配置">
                            <Field label="系统提示词覆盖（可选）">
                              <textarea value={systemPromptOverride} onChange={e => setSystemPromptOverride(e.target.value)}
                                className="field-input min-h-[80px] font-mono text-xs" placeholder="留空使用默认角色系统提示词" />
                            </Field>
                            <Field label="模型类型" className="mt-3">
                              <ModelTypePicker value={modelType} onChange={setModelType} compact />
                            </Field>
                          </Section>

                          <Section title="输出配置">
                            <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                              <Field label="输出模式">
                                <select value={outputMode} onChange={e => setOutputMode(e.target.value)} className="field-input">
                                  {OUTPUT_MODES.map(o => (
                                    <option key={o.value} value={o.value}>{o.label}</option>
                                  ))}
                                </select>
                              </Field>
                              <div className="flex items-end pb-1">
                                <label className="flex items-center gap-1.5 text-xs text-token-secondary">
                                  <input type="checkbox" checked={echoToChat} onChange={e => setEchoToChat(e.target.checked)} />
                                  同时回显到对话
                                </label>
                              </div>
                            </div>
                          </Section>
                        </div>
                      )}
                    </div>
                  </div>
                </>
              )}
            </GlassCard>
            </div>
          )}
        </div>
      )}

      {/* ━━━ Tab: 模板市场 ━━━ */}
      {activeTab === 'templates' && (
        <div className="flex flex-col gap-4 flex-1 min-h-0">
          <div className="flex flex-wrap items-center gap-3">
            <SearchField value={searchQuery} onChange={setSearchQuery} placeholder="查找模板" />
            <SegmentPills
              ariaLabel="模板分类"
              value={categoryFilter}
              onChange={setCategoryFilter}
              options={[{ value: 'all', label: '全部' }, ...Object.entries(CATEGORY_LABEL).map(([value, label]) => ({ value, label }))]}
            />
          </div>

          {/* 模板网格 */}
          <div className="flex-1 overflow-y-auto">
            <div className={`grid gap-4 pb-4 ${isMobile ? 'grid-cols-1' : 'grid-cols-2 xl:grid-cols-3'}`}>
              {filteredTemplates.map((tpl, i) => {
                const created = isTemplateCreated(tpl);
                return (
                  <TemplateCard
                    key={i}
                    template={tpl}
                    created={created}
                    onUse={() => handleCreateFromTemplate(tpl)}
                  />
                );
              })}
            </div>
            {filteredTemplates.length === 0 && <EmptyState title="没有对得上的模板" description="换个词，或者看看全部分类" />}
          </div>
        </div>
      )}

      {/* ━━━ Tab: 系统指令 ━━━ */}
      {activeTab === 'system' && <SystemPromptsPanel />}

      {/* ━━━ 魔法棒对话框 ━━━ */}
      <Dialog
        open={optOpen}
        onOpenChange={(o) => { if (!o) cancelOptimize(); setOptOpen(o); }}
        title="提示词优化（魔法棒）"
        description="大模型会在不改变意图的前提下，让提示词更清晰、更可执行。先预览再替换。"
        maxWidth={1040}
        content={
          <div className="min-h-0 flex flex-col gap-4">
            {optError && (
              <div className="rounded-xl px-4 py-3 text-sm"
                style={{ border: '1px solid transparent', background: 'var(--nested-block-bg)', color: 'var(--accent-fg-danger)' }}>
                {optError}
              </div>
            )}
            <div className="flex items-center justify-between gap-2">
              <div className="text-xs" style={{ color: 'var(--text-muted)' }}>
                技能：{title || '—'}
              </div>
              <div className="flex items-center gap-2">
                {optBusy
                  ? <Button size="sm" onClick={cancelOptimize}><Square size={13} />停止</Button>
                  : <Button size="sm" onClick={() => void startOptimize()}><Sparkles size={13} />重新优化</Button>}
                <Button size="sm" disabled={optBusy || !optText.trim()} onClick={async () => {
                  try { await navigator.clipboard.writeText(optText.trim()); setMsg({ type: 'ok', text: '已复制优化结果' }); } catch { /* 剪贴板不可用时保留原文供手动复制 */ }
                }}><Copy size={13} />复制</Button>
                <Button size="sm" variant="primary" onClick={applyOptimized} disabled={optBusy || !optText.trim()}><Save size={13} />用这一版</Button>
              </div>
            </div>
            <div className="grid gap-4 min-h-0" style={{ gridTemplateColumns: isMobile ? '1fr' : '1fr 1fr' }}>
              <GlassCard className="p-4 min-h-0 flex flex-col">
                <div className="text-sm font-semibold" style={{ color: 'var(--text-primary)' }}>原文</div>
                <textarea value={optOriginal} readOnly
                  className="mt-3 flex-1 min-h-[360px] w-full rounded-xl px-3 py-3 text-sm outline-none resize-none"
                  style={{ border: '1px solid transparent', background: 'var(--nested-block-bg)', color: 'var(--text-primary)', lineHeight: 1.6,
                    fontFamily: 'ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, "Liberation Mono", "Courier New", monospace' }} />
              </GlassCard>
              <GlassCard className="p-4 min-h-0 flex flex-col">
                <div className="flex items-center justify-between gap-2">
                  <div className="text-sm font-semibold" style={{ color: 'var(--text-primary)' }}>优化结果（流式）</div>
                  <div className="text-[11px]" style={{ color: 'var(--text-muted)' }}>字符：{optText.length.toLocaleString()}</div>
                </div>
                <textarea value={optText} readOnly
                  className="mt-3 flex-1 min-h-[360px] w-full rounded-xl px-3 py-3 text-sm outline-none resize-none"
                  style={{ border: '1px solid transparent', background: 'var(--nested-block-bg)', color: 'var(--text-primary)', lineHeight: 1.6,
                    fontFamily: 'ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, "Liberation Mono", "Courier New", monospace' }} />
              </GlassCard>
            </div>
          </div>
        }
      />

      <style>{`
        .field-input {
          width: 100%;
          padding: 7px 10px;
          border-radius: 8px;
          border: 1px solid transparent;
          background: var(--nested-block-bg);
          color: var(--text-primary);
          font-size: 13px;
          outline: none;
          transition: border-color 0.15s;
        }
        .field-input:focus { border-color: var(--border-default); }
        .field-input:disabled { opacity: 0.4; cursor: not-allowed; }
        select.field-input { cursor: pointer; }
        select.field-input option { background: var(--bg-elevated); color: var(--text-primary); }
        textarea.field-input { resize: vertical; }
      `}</style>

    </div>
  );
}

// ━━━ 子组件 ━━━━━━━━

function TemplateCard({ template, created, onUse }: { template: SkillTemplate; created: boolean; onUse: () => void }) {
  return (
    <GlassCard interactive={!created} padding="none" className={created ? 'bg-token-nested' : undefined}>
      <button type="button" onClick={onUse} disabled={created}
        className="flex h-full w-full cursor-pointer flex-col gap-1.5 p-4 text-left disabled:cursor-default">
        <span className="text-[14px] font-semibold text-token-primary">{template.title}</span>
        <span className="line-clamp-2 flex-1 text-[13px] leading-6 text-token-secondary">{template.description}</span>
        <span className="mt-1 text-[12px] text-token-muted">
          {created ? '已经建过了' : [CATEGORY_LABEL[template.category] ?? CATEGORY_LABEL.general, template.roles.join('、')].filter(Boolean).join(' · ')}
        </span>
      </button>
    </GlassCard>
  );
}

function Section({ title, children }: { title: string; children: React.ReactNode }) {
  return (
    <div>
      <h3 className="mb-2 text-[13px] font-semibold text-token-primary">
        {title}
      </h3>
      {children}
    </div>
  );
}

function Field({ label, className, children }: { label: string; className?: string; children: React.ReactNode }) {
  return (
    <div className={className}>
      <label className="text-xs text-token-secondary mb-1 block">{label}</label>
      {children}
    </div>
  );
}

function SkillListItem({ skill, active, onClick, dragOver, onDragStart, onDragOver, onDragLeave, onDrop }: {
  skill: AdminSkill; active: boolean; onClick: () => void;
  dragOver?: boolean;
  onDragStart?: (e: React.DragEvent) => void;
  onDragOver?: (e: React.DragEvent) => void;
  onDragLeave?: () => void;
  onDrop?: (e: React.DragEvent) => void;
}) {
  return (
    <button
      type="button"
      draggable
      onDragStart={onDragStart}
      onDragOver={onDragOver}
      onDragLeave={onDragLeave}
      onDrop={onDrop}
      onClick={onClick}
      title="拖动可以调整顺序"
      className="mobile-tap-target side-nav-item w-full"
      data-active={active || dragOver || undefined}
    >
      <span className={`min-w-0 flex-1 truncate text-left ${skill.isEnabled ? '' : 'opacity-55'}`}>{skill.title || '未命名'}</span>
      <span className="shrink-0 text-[12px] text-token-muted">
        {skill.isEnabled ? (skill.usageCount > 0 ? `${skill.usageCount.toLocaleString()} 次` : '') : '已停用'}
      </span>
    </button>
  );
}
