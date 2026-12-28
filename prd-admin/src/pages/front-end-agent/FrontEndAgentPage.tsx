import { useCallback, useMemo, useRef, useState, type ChangeEvent } from 'react';
import type { LucideIcon } from 'lucide-react';
import {
  AlertCircle,
  Bug,
  Clipboard,
  Code2,
  FileText,
  FolderSearch,
  Image as ImageIcon,
  PanelsTopLeft,
  RefreshCw,
  Smartphone,
  Sparkles,
  StopCircle,
} from 'lucide-react';
import { connectSse } from '@/lib/useSseStream';
import { Button } from '@/components/design/Button';
import { EmptyState } from '@/components/design/ListPage';
import { PageHeader } from '@/components/design/PageHeader';
import { MapSectionLoader } from '@/components/ui/VideoLoader';
import { StreamingText } from '@/components/streaming/StreamingText';
import { toast } from '@/lib/toast';
import {
  FRONT_END_AGENT_STREAM_URL,
  type FrontEndAgentRequest,
  type FrontEndAgentTaskType,
} from '@/services/real/frontEndAgent';
import { FrontEndPdaGuideModal } from './FrontEndPdaGuide';
import { FrontEndProjectTableModal } from './FrontEndProjectTable';
import { FrontEndScreenshotInput, type ScreenshotAttachment } from './FrontEndScreenshotInput';

interface TaskDefinition {
  key: FrontEndAgentTaskType;
  title: string;
  shortTitle: string;
  description: string;
  icon: LucideIcon;
  placeholder: string;
  primaryContextLabel: string;
  primaryContextKey: keyof Pick<FrontEndAgentRequest, 'apiSpec' | 'existingCode' | 'errorLog' | 'screenshotNotes'>;
  contextPlaceholder: string;
}

const TASK_DEFINITIONS: TaskDefinition[] = [
  {
    key: 'api-adapter',
    title: '后端 API 前端适配器',
    shortTitle: '接 API',
    description: '把接口契约变成 TypeScript 类型、service 调用和页面示例。',
    icon: Code2,
    placeholder: '例：帮我把用户列表接口接到 React 页面，支持搜索、分页、错误提示。',
    primaryContextLabel: 'API 契约 / Controller / JSON 示例',
    primaryContextKey: 'apiSpec',
    contextPlaceholder: '粘贴接口路径、请求体、响应 JSON、Controller 方法或 OpenAPI 片段。',
  },
  {
    key: 'component',
    title: 'UI 组件代码生成',
    shortTitle: '写组件',
    description: '根据自然语言生成可复制的 React/Vue 组件和接入步骤。',
    icon: PanelsTopLeft,
    placeholder: '例：做一个可编辑的配置表单，左侧分组，右侧表单，保存时校验必填项。',
    primaryContextLabel: '现有代码 / 组件约束',
    primaryContextKey: 'existingCode',
    contextPlaceholder: '粘贴已有组件、设计系统约束、字段配置或希望复用的代码。',
  },
  {
    key: 'debug',
    title: '前端报错诊断',
    shortTitle: '修报错',
    description: '解析控制台、构建、接口错误，给出定位路径和最小修复代码。',
    icon: Bug,
    placeholder: '例：页面白屏，控制台提示 Cannot read properties of undefined，帮我定位并修。',
    primaryContextLabel: '报错日志 / 构建输出',
    primaryContextKey: 'errorLog',
    contextPlaceholder: '粘贴浏览器 console、pnpm tsc、pnpm lint、接口错误或堆栈信息。',
  },
  {
    key: 'visual-diagnosis',
    title: '截图视觉诊断',
    shortTitle: '看截图',
    description: '根据截图现象或设计稿差异描述，输出 CSS 和布局修复方案。',
    icon: ImageIcon,
    placeholder: '例：弹窗内容超过屏幕，底部按钮看不到；移动端卡片左右溢出。',
    primaryContextLabel: '截图现象 / 设计稿差异描述',
    primaryContextKey: 'screenshotNotes',
    contextPlaceholder: '描述截图里哪里不对，或粘贴设计稿与实际页面的差异点。',
  },
];

const FRAMEWORK_OPTIONS = [
  'Vue3 + UniApp 小程序',
  'Vue 3 + TypeScript',
  'React + TypeScript',
  '纯 HTML/CSS/JS',
  '按输入材料判断',
];
const DEFAULT_TARGET_FRAMEWORK = FRAMEWORK_OPTIONS[0];

type Phase = 'idle' | 'streaming' | 'done' | 'error';

function safeJson(raw: string | undefined): Record<string, unknown> | null {
  if (!raw) return null;
  try {
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === 'object' ? parsed as Record<string, unknown> : null;
  } catch {
    return null;
  }
}

function getTaskDefinition(key: FrontEndAgentTaskType): TaskDefinition {
  return TASK_DEFINITIONS.find((t) => t.key === key) ?? TASK_DEFINITIONS[0];
}

export function FrontEndAgentPage() {
  const [taskType, setTaskType] = useState<FrontEndAgentTaskType>('api-adapter');
  const [requirement, setRequirement] = useState('');
  const [targetFramework, setTargetFramework] = useState(DEFAULT_TARGET_FRAMEWORK);
  const [styleGuidance, setStyleGuidance] = useState('遵循当前项目风格，优先使用 TypeScript、清晰状态和基础错误处理。');
  const [apiSpec, setApiSpec] = useState('');
  const [existingCode, setExistingCode] = useState('');
  const [errorLog, setErrorLog] = useState('');
  const [screenshotNotes, setScreenshotNotes] = useState('');
  const [screenshotImages, setScreenshotImages] = useState<ScreenshotAttachment[]>([]);
  const [phase, setPhase] = useState<Phase>('idle');
  const [phaseMsg, setPhaseMsg] = useState('');
  const [model, setModel] = useState<{ name?: string; platform?: string }>({});
  const [thinking, setThinking] = useState('');
  const [output, setOutput] = useState('');
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const [projectModalOpen, setProjectModalOpen] = useState(false);
  const [pdaModalOpen, setPdaModalOpen] = useState(false);
  const abortRef = useRef<AbortController | null>(null);
  const fileInputRef = useRef<HTMLInputElement | null>(null);

  const activeTask = getTaskDefinition(taskType);
  const isStreaming = phase === 'streaming';

  const primaryContextValue = useMemo(() => {
    if (activeTask.primaryContextKey === 'apiSpec') return apiSpec;
    if (activeTask.primaryContextKey === 'existingCode') return existingCode;
    if (activeTask.primaryContextKey === 'errorLog') return errorLog;
    return screenshotNotes;
  }, [activeTask.primaryContextKey, apiSpec, existingCode, errorLog, screenshotNotes]);

  const setPrimaryContextValue = useCallback((value: string) => {
    if (activeTask.primaryContextKey === 'apiSpec') setApiSpec(value);
    else if (activeTask.primaryContextKey === 'existingCode') setExistingCode(value);
    else if (activeTask.primaryContextKey === 'errorLog') setErrorLog(value);
    else setScreenshotNotes(value);
  }, [activeTask.primaryContextKey]);

  const handleUploadTextFile = useCallback(async (e: ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    if (!file) return;
    e.target.value = '';
    const lower = file.name.toLowerCase();
    const supported = ['.txt', '.md', '.json', '.ts', '.tsx', '.js', '.jsx', '.css', '.html', '.log'].some((ext) => lower.endsWith(ext));
    if (!supported) {
      toast.error('仅支持文本类文件：txt、md、json、ts、tsx、js、css、html、log');
      return;
    }
    if (file.size > 2 * 1024 * 1024) {
      toast.error('文件超过 2MB，请截取关键片段后再上传');
      return;
    }
    try {
      const text = await file.text();
      setPrimaryContextValue(primaryContextValue.trim() ? `${primaryContextValue}\n\n--- ${file.name} ---\n${text}` : text);
      toast.success(`已读入 ${file.name}`);
    } catch (err) {
      toast.error('文件读取失败：' + (err instanceof Error ? err.message : String(err)));
    }
  }, [primaryContextValue, setPrimaryContextValue]);

  const readingScreenshots = screenshotImages.some(item => !item.dataUrl);
  const handleGenerate = useCallback(async () => {
    if (readingScreenshots) return;
    const hasScreenshots = screenshotImages.length > 0;
    if (!requirement.trim() && !(taskType === 'visual-diagnosis' && (hasScreenshots || screenshotNotes.trim()))) {
      toast.error(taskType === 'visual-diagnosis'
        ? '请填写问题描述，或至少粘贴一张截图并补充现象说明'
        : '请先填写需求或问题描述');
      return;
    }

    const controller = new AbortController();
    abortRef.current?.abort();
    abortRef.current = controller;
    setPhase('streaming');
    setPhaseMsg('连接中...');
    setOutput('');
    setThinking('');
    setErrorMsg(null);
    setModel({});

    const body: FrontEndAgentRequest = {
      taskType,
      requirement: requirement.trim(),
      targetFramework,
      styleGuidance: styleGuidance.trim() || undefined,
      apiSpec: apiSpec.trim() || undefined,
      existingCode: existingCode.trim() || undefined,
      errorLog: errorLog.trim() || undefined,
      screenshotNotes: screenshotNotes.trim() || undefined,
      screenshotImages: screenshotImages.length > 0
        ? screenshotImages.map((item) => item.dataUrl)
        : undefined,
    };

    const result = await connectSse({
      url: FRONT_END_AGENT_STREAM_URL,
      method: 'POST',
      body,
      signal: controller.signal,
      onEvent: (evt) => {
        const data = safeJson(evt.data);
        if (!data) return;
        if (evt.event === 'phase') {
          setPhaseMsg(typeof data.message === 'string' ? data.message : '');
        } else if (evt.event === 'model') {
          setModel({
            name: typeof data.model === 'string' ? data.model : undefined,
            platform: typeof data.platform === 'string' ? data.platform : undefined,
          });
        } else if (evt.event === 'thinking') {
          if (typeof data.text === 'string') setThinking((prev) => prev + data.text);
        } else if (evt.event === 'typing') {
          if (typeof data.text === 'string') setOutput((prev) => prev + data.text);
        } else if (evt.event === 'done') {
          setPhase('done');
          setPhaseMsg('完成');
        } else if (evt.event === 'error') {
          setPhase('error');
          setErrorMsg(typeof data.message === 'string' ? data.message : '生成失败');
        }
      },
    });

    if (!result.success && !controller.signal.aborted) {
      setPhase('error');
      setErrorMsg(result.errorMessage || '连接失败');
    }
  }, [apiSpec, errorLog, existingCode, requirement, readingScreenshots, screenshotImages, screenshotNotes, styleGuidance, targetFramework, taskType]);

  const handleAbort = useCallback(() => {
    abortRef.current?.abort();
    setPhase('idle');
    setPhaseMsg('已中止');
  }, []);

  const handleReset = useCallback(() => {
    abortRef.current?.abort();
    setRequirement('');
    setApiSpec('');
    setExistingCode('');
    setErrorLog('');
    setScreenshotNotes('');
    setScreenshotImages([]);
    setOutput('');
    setThinking('');
    setModel({});
    setPhase('idle');
    setPhaseMsg('');
    setErrorMsg(null);
  }, []);

  const handleCopy = useCallback(async () => {
    if (!output.trim()) return;
    await navigator.clipboard.writeText(output);
    toast.success('已复制结果');
  }, [output]);

  const status = phaseMsg || (phase === 'done' ? '完成' : '');

  return (
    <div className="flex h-full min-h-0 flex-col gap-4">
      <PageHeader
        title="前端搭档"
        tabs={TASK_DEFINITIONS.map((task) => {
          const Icon = task.icon;
          return { key: task.key, label: task.shortTitle, icon: <Icon size={14} /> };
        })}
        activeTab={taskType}
        onTabChange={(key) => {
          if (readingScreenshots) {
            toast.warning('正在读取截图，请稍候或移除正在读取的图片');
            return;
          }
          setTaskType(key as FrontEndAgentTaskType);
        }}
        actions={(
          <>
            <Button size="sm" onClick={() => setPdaModalOpen(true)}><Smartphone size={14} />PDA 手册</Button>
            <Button size="sm" onClick={() => setProjectModalOpen(true)}><FolderSearch size={14} />项目地址</Button>
          </>
        )}
      />

      <div className="grid min-h-0 flex-1 grid-cols-1 auto-rows-max content-start gap-8 overflow-y-auto xl:auto-rows-auto xl:content-stretch xl:grid-cols-[minmax(0,440px)_minmax(0,1fr)] xl:overflow-hidden">
        <section className="flex flex-col gap-4 xl:min-h-0">
          <div className="space-y-4 xl:min-h-0 xl:flex-1 xl:overflow-y-auto xl:pr-1" style={{ overscrollBehavior: 'contain' }}>
            <p className="text-[13px] leading-6 text-token-muted">{activeTask.description}</p>
            <label className="block">
              <span className="text-[13px] font-medium text-token-secondary">需求或问题</span>
              <textarea
                value={requirement}
                onChange={(e) => setRequirement(e.target.value)}
                placeholder={activeTask.placeholder}
                className="toolbar-fill mt-2 min-h-[120px] w-full px-3 py-2.5 text-[14px] leading-6 text-token-primary"
              />
            </label>

            {activeTask.primaryContextKey === 'screenshotNotes' ? (
              <FrontEndScreenshotInput
                notes={screenshotNotes}
                onNotesChange={setScreenshotNotes}
                screenshots={screenshotImages}
                onScreenshotsChange={setScreenshotImages}
                placeholder={activeTask.contextPlaceholder}
              />
            ) : (
              <label className="block">
                <span className="text-[13px] font-medium text-token-secondary">{activeTask.primaryContextLabel}</span>
                <textarea
                  value={primaryContextValue}
                  onChange={(e) => setPrimaryContextValue(e.target.value)}
                  placeholder={activeTask.contextPlaceholder}
                  className="toolbar-fill mt-2 min-h-[140px] w-full px-3 py-2.5 font-mono text-[12px] leading-5 text-token-primary"
                />
              </label>
            )}

            <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
              <label className="block">
                <span className="text-[13px] font-medium text-token-secondary">目标技术栈</span>
                <select
                  value={targetFramework}
                  onChange={(e) => setTargetFramework(e.target.value)}
                  className="toolbar-fill mt-2 h-[34px] w-full px-3 text-[13px] text-token-primary"
                >
                  {FRAMEWORK_OPTIONS.map((option) => (
                    <option key={option} value={option}>{option}</option>
                  ))}
                </select>
              </label>
              <label className="block">
                <span className="text-[13px] font-medium text-token-secondary">项目约束</span>
                <input
                  value={styleGuidance}
                  onChange={(e) => setStyleGuidance(e.target.value)}
                  className="toolbar-fill mt-2 h-[34px] w-full px-3 text-[13px] text-token-primary"
                  placeholder="例如：使用 Tailwind、不能新增依赖"
                />
              </label>
            </div>

            <input
              ref={fileInputRef}
              type="file"
              className="hidden"
              accept=".txt,.md,.json,.ts,.tsx,.js,.jsx,.css,.html,.log"
              onChange={handleUploadTextFile}
            />
          </div>

          <div className="toolbar-actions flex shrink-0 flex-wrap items-center gap-2">
            {isStreaming ? (
              <Button size="sm" variant="danger" onClick={handleAbort}><StopCircle size={14} />中止</Button>
            ) : (
              <Button size="sm" variant="primary" disabled={readingScreenshots} onClick={handleGenerate}><Sparkles size={14} />{readingScreenshots ? '正在读取截图…' : '生成前端方案'}</Button>
            )}
            <Button size="sm" onClick={() => fileInputRef.current?.click()}><FileText size={14} />上传文本</Button>
            <Button size="sm" variant="ghost" onClick={handleReset}><RefreshCw size={14} />清空</Button>
          </div>
        </section>

        <section className="flex min-h-[320px] flex-col xl:min-h-0">
          {(output.trim() || isStreaming || model.name) && (
            <div className="toolbar-actions flex shrink-0 items-center justify-between gap-3 pb-3">
              <p className="flex min-w-0 items-center gap-3 truncate text-[12px] text-token-muted">
                {model.name && <span className="truncate">{model.name}{model.platform ? ` · ${model.platform}` : ''}</span>}
                {status && <span className="shrink-0">{status}</span>}
              </p>
              <Button size="sm" onClick={handleCopy} disabled={!output.trim()}><Clipboard size={14} />复制</Button>
            </div>
          )}

          <div className="flex min-h-0 flex-1 flex-col xl:overflow-y-auto" style={{ overscrollBehavior: 'contain' }}>
            {errorMsg ? (
              <p role="alert" className="flex gap-2 text-[14px] leading-6 text-[color:var(--accent-fg-danger)]">
                <AlertCircle size={16} className="mt-1 shrink-0" />
                <span>{errorMsg}</span>
              </p>
            ) : output.trim() ? (
              <div className="space-y-4">
                {thinking.trim() && isStreaming && (
                  <details className="text-[12px] text-token-muted">
                    <summary className="cursor-pointer">模型思考过程</summary>
                    <pre className="mt-2 whitespace-pre-wrap font-mono leading-5">{thinking}</pre>
                  </details>
                )}
                <StreamingText
                  text={output}
                  streaming={isStreaming}
                  mode="blur"
                  className="whitespace-pre-wrap break-words font-mono text-[14px] leading-7 text-token-primary"
                />
              </div>
            ) : isStreaming ? (
              <MapSectionLoader text={phaseMsg || 'AI 正在处理…'} />
            ) : (
              <EmptyState
                icon={<Code2 size={28} />}
                title="结果会出现在这里"
                description="左边写下需求，贴上接口 JSON、代码片段、报错日志或截图，材料越具体，方案越能直接用。"
              />
            )}
          </div>
        </section>
      </div>

      <FrontEndProjectTableModal open={projectModalOpen} onClose={() => setProjectModalOpen(false)} />
      <FrontEndPdaGuideModal open={pdaModalOpen} onClose={() => setPdaModalOpen(false)} />
    </div>
  );
}
