import { useShallow } from 'zustand/react/shallow';
import { useState, useRef, useCallback, useEffect } from 'react';
import { createPortal } from 'react-dom';
import { GlassCard } from '@/components/design/GlassCard';
import { Button } from '@/components/design/Button';
import { UserSearchSelect } from '@/components/UserSearchSelect';
import { cn } from '@/lib/cn';
import { extractDefectTitle } from '@/lib/defectTitle';
import type { AdminUser } from '@/types/admin';
import { useDefectStore } from '@/stores/defectStore';
import {
  analyzeDefectImage,
} from '@/services';
import { toast } from '@/lib/toast';
import { resolveApiUrl } from '@/services/real/apiClient';
import { DefectSeverity } from '@/services/contracts/defectAgent';
import { MapSpinner } from '@/components/ui/VideoLoader';
import { AiPreviewModal } from '@/components/streaming/AiPreviewModal';
import { useAiPreviewStream } from '@/lib/useAiPreviewStream';
import { useIsMobile } from '@/hooks/useBreakpoint';
import { useDefectSubmission } from '@/hooks/useDefectSubmission';
import { claimSharedDefectPayload } from '@/lib/sharedDefectFiles';
import { mergeAiScreenshotDescription } from '@/lib/defectAiFill';
import {
  X,
  Send,
  Paperclip,
  FileText,
  Sparkles,
  Check,
  Eye,
  EyeOff,
  AlertTriangle,
} from 'lucide-react';

const STORAGE_KEY_TEMPLATE = 'defect-agent-last-template';
const STORAGE_KEY_ASSIGNEE = 'defect-agent-last-assignee';

type DefectSeverityValue = (typeof DefectSeverity)[keyof typeof DefectSeverity];

/** 带分析状态的附件 */
interface AnalyzedAttachment {
  file: File;
  previewUrl?: string;
  status: 'idle' | 'analyzing' | 'done' | 'error';
  description?: string;
}

function revokeAttachmentPreview(item: AnalyzedAttachment | undefined) {
  if (item?.previewUrl) {
    URL.revokeObjectURL(item.previewUrl);
  }
}

/** 将 File 转为 base64 字符串（不含 data: 前缀） */
function fileToBase64(file: File): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => {
      const result = reader.result as string;
      const base64 = result.split(',')[1] || '';
      resolve(base64);
    };
    reader.onerror = reject;
    reader.readAsDataURL(file);
  });
}

export function DefectSubmitPanel() {
  const {
    templates,
    users,
    projects,
    setShowSubmitPanel,
    addDefectToList,
    updateDefectInList,
    loadStats,
  } = useDefectStore(useShallow((s) => ({ templates: s.templates, users: s.users, projects: s.projects, setShowSubmitPanel: s.setShowSubmitPanel, addDefectToList: s.addDefectToList, updateDefectInList: s.updateDefectInList, loadStats: s.loadStats })));

  // 从 sessionStorage 读取上次选择
  const [selectedTemplateId, setSelectedTemplateId] = useState<string>(() => {
    return sessionStorage.getItem(STORAGE_KEY_TEMPLATE) || '';
  });
  const [assigneeUserId, setAssigneeUserId] = useState<string>(() => {
    return sessionStorage.getItem(STORAGE_KEY_ASSIGNEE) || '';
  });
  const [projectId, setProjectId] = useState<string>('');
  const [content, setContent] = useState('');
  const [focused, setFocused] = useState(false);
  const [severity, setSeverity] = useState<DefectSeverityValue>(DefectSeverity.Trivial);
  const [attachments, setAttachments] = useState<AnalyzedAttachment[]>([]);
  const submission = useDefectSubmission({
    onCreated: (defect) => addDefectToList(defect),
    onSubmitted: (defect) => {
      updateDefectInList(defect);
      setShowSubmitPanel(false);
      void loadStats();
    },
    onRecovered: (defect) => {
      updateDefectInList(defect);
      void loadStats();
    },
  });
  const { submitting } = submission;
  const closeIfIdle = () => {
    if (submission.reset()) setShowSubmitPanel(false);
  };
  // polishStream.open 跟随通用 modal 的 open 状态: 弹窗打开期间禁用按钮防止重复触发
  const [previewIndex, setPreviewIndex] = useState<number | null>(null);
  const [showExample, setShowExample] = useState(false);
  // 「提交给」字段闪烁提示的触发计数：每次自增都会重挂载覆盖层，重启 CSS 动画。
  const [assigneeFlashTick, setAssigneeFlashTick] = useState(0);
  const isMobile = useIsMobile();

  // 当用户/模板选择变化时保存到 sessionStorage
  useEffect(() => {
    if (assigneeUserId) {
      sessionStorage.setItem(STORAGE_KEY_ASSIGNEE, assigneeUserId);
    }
  }, [assigneeUserId]);

  useEffect(() => {
    if (selectedTemplateId) {
      sessionStorage.setItem(STORAGE_KEY_TEMPLATE, selectedTemplateId);
    }
  }, [selectedTemplateId]);

  const fileInputRef = useRef<HTMLInputElement>(null);
  const textareaRef = useRef<HTMLTextAreaElement>(null);
  const attachmentsRef = useRef<AnalyzedAttachment[]>([]);

  useEffect(() => {
    attachmentsRef.current = attachments;
  }, [attachments]);

  useEffect(() => {
    return () => {
      attachmentsRef.current.forEach(revokeAttachmentPreview);
      attachmentsRef.current = [];
    };
  }, []);

  /**
   * 添加文件并对图片自动触发 VLM 分析
   */
  const addFiles = useCallback((files: File[]) => {
    const newItems: AnalyzedAttachment[] = files.map((file) => ({
      file,
      previewUrl: file.type.startsWith('image/') ? URL.createObjectURL(file) : undefined,
      status: file.type.startsWith('image/') ? 'analyzing' as const : 'idle' as const,
    }));

    setAttachments((prev) => [...prev, ...newItems]);

    for (const item of newItems) {
      if (item.status !== 'analyzing') continue;

      (async () => {
        try {
          const base64 = await fileToBase64(item.file);
          const res = await analyzeDefectImage({
            base64,
            mimeType: item.file.type || 'image/png',
          });

          if (res.success && res.data?.description) {
            const description = res.data.description;
            // 竞态守卫：用户可能在分析期间已删除该截图，此时不得再追加其识别结果污染正文
            if (!attachmentsRef.current.some((a) => a.file === item.file)) return;
            setAttachments((prev) =>
              prev.map((a) =>
                a.file === item.file
                  ? { ...a, status: 'done', description }
                  : a
              )
            );
            // 非阻塞自动填充：识别结果追加到描述末尾（带【AI 截图识别】标签），
            // 用户已输入 / 正在输入的内容逐字保留，光标不受影响
            setContent((prev) => mergeAiScreenshotDescription(prev, description));
          } else {
            const errCode = res.error?.code || '';
            const errMsg = res.error?.message || '图片分析失败';
            const isNotConfigured = errCode === 'MODEL_NOT_CONFIGURED';
            console.warn('[defect-image-analyze] failed:', errCode, errMsg);
            setAttachments((prev) =>
              prev.map((a) =>
                a.file === item.file
                  ? {
                      ...a,
                      status: isNotConfigured ? 'idle' as const : 'error',
                      description: isNotConfigured ? undefined : errMsg,
                    }
                  : a
              )
            );
            if (isNotConfigured) {
              console.info('[defect-image-analyze] VLM 模型池未配置，跳过图片分析');
            }
          }
        } catch (e) {
          console.warn('[defect-image-analyze] error:', e);
          setAttachments((prev) =>
            prev.map((a) =>
              a.file === item.file
                ? { ...a, status: 'error', description: String(e) }
                : a
            )
          );
        }
      })();
    }
  }, []);

  // 手机截图分享（share_target）注入：面板打开时领取暂存的截图/文字。
  // claim 领取即清空，StrictMode 二次执行安全返回 null。
  useEffect(() => {
    const payload = claimSharedDefectPayload();
    if (!payload) return;
    if (payload.text) {
      const sharedText = payload.text;
      setContent((prev) =>
        prev.trim() ? `${prev.replace(/\s+$/, '')}\n\n${sharedText}` : sharedText
      );
    }
    if (payload.files.length > 0) {
      addFiles(payload.files);
      toast.success(`已接收 ${payload.files.length} 张分享截图，AI 正在识别内容...`);
    }
  }, [addFiles]);

  // Handle paste for images
  const handlePaste = useCallback((e: React.ClipboardEvent) => {
    const pastedFiles: File[] = [];
    const items = e.clipboardData.items;
    for (const item of items) {
      if (item.type.startsWith('image/')) {
        const file = item.getAsFile();
        if (file) pastedFiles.push(file);
      }
    }
    if (pastedFiles.length > 0) {
      e.preventDefault();
      addFiles(pastedFiles);
    }
  }, [addFiles]);

  // Handle drag and drop
  const handleDrop = useCallback((e: React.DragEvent) => {
    e.preventDefault();
    const files = Array.from(e.dataTransfer.files);
    if (files.length > 0) addFiles(files);
  }, [addFiles]);

  const handleDragOver = useCallback((e: React.DragEvent) => {
    e.preventDefault();
  }, []);

  // Handle file input
  const handleFileSelect = useCallback(
    (e: React.ChangeEvent<HTMLInputElement>) => {
      const files = Array.from(e.target.files || []);
      if (files.length > 0) addFiles(files);
      e.target.value = '';
    },
    [addFiles]
  );

  // Remove attachment
  const removeAttachment = useCallback((index: number) => {
    setAttachments((prev) => {
      revokeAttachmentPreview(prev[index]);
      return prev.filter((_, i) => i !== index);
    });
    setPreviewIndex(null);
  }, []);

  // AI Polish — 流式版 (使用通用 useAiPreviewStream + AiPreviewModal, 替代旧的 polishDefect 一次性 API)
  const polishStream = useAiPreviewStream({
    url: resolveApiUrl('/api/defect-agent/defects/polish/stream'),
    onApply: (final) => {
      setContent(final);
      toast.success('AI 润色已应用');
    },
  });

  const handlePolish = () => {
    if (!content.trim()) {
      toast.warning('请先输入问题描述');
      return;
    }
    const imageDescriptions = attachments
      .filter((a) => a.status === 'done' && a.description)
      .map((a) => a.description!);
    polishStream.start({
      content: content.trim(),
      templateId: selectedTemplateId || undefined,
      imageDescriptions: imageDescriptions.length > 0 ? imageDescriptions : undefined,
    });
  };

  // Submit defect
  const handleSubmit = async () => {
    if (!content.trim() && !submission.confirmationPending) {
      toast.warning('请输入问题描述');
      return;
    }
    if (!assigneeUserId && !submission.confirmationPending) {
      // 用字段级闪烁代替右上角 toast：视觉聚焦到真正需要填写的那个控件
      setAssigneeFlashTick((t) => t + 1);
      toast.warning('请选择提交用户');
      return;
    }

    const title = extractDefectTitle(content);
    await submission.submit({
      templateId: selectedTemplateId || undefined,
      title: title || undefined,
      content: content.trim(),
      assigneeUserId,
      severity,
      projectId: projectId || undefined,
    }, attachments);

  };

  const defaultTemplate = templates.find((t) => t.isDefault);
  const selectedTemplate = templates.find((t) => t.id === selectedTemplateId);
  const severityOptions: Array<{ value: DefectSeverityValue; label: string }> = [
    { value: DefectSeverity.Critical, label: '致命' },
    { value: DefectSeverity.Major, label: '严重' },
    { value: DefectSeverity.Minor, label: '一般' },
    { value: DefectSeverity.Trivial, label: '轻微' },
  ];

  const previewItem = previewIndex !== null ? attachments[previewIndex] : null;

  return createPortal((
    <div
      role="dialog"
      aria-modal="true"
      aria-label="提交缺陷"
      className={cn(
        // z-[200] 与 GlobalDefectSubmitDialog 一致：必须盖过移动端底部 TabBar(z-100)，
        // 否则手机全屏面板的底部操作行会被导航栏遮挡（E2E 实测踩中）
        'surface-backdrop fixed inset-0 z-[200] flex justify-center',
        isMobile ? 'items-stretch p-0' : 'items-center p-4'
      )}
      onClick={closeIfIdle}
    >
      <GlassCard
        floating
        variant="default"
        className={cn(
          'w-full flex flex-col',
          isMobile ? 'h-full max-w-none rounded-none' : 'max-w-[760px]'
        )}
        style={
          isMobile
            ? { maxHeight: '100%', paddingBottom: 'env(safe-area-inset-bottom)' }
            : { maxHeight: '90vh' }
        }
        overflow="hidden"
        padding="none"
        onClick={(e: React.MouseEvent) => e.stopPropagation()}
      >
        {/* Header */}
        <div className={cn('flex items-center justify-between border-b border-token-subtle', isMobile ? 'px-3 py-3' : 'px-5 py-4')}>
          <div className="flex items-center gap-3">
            <div className="surface-inset w-8 h-8 rounded-lg flex items-center justify-center">
              <Send size={16} className="text-token-accent" />
            </div>
            <span className="text-token-primary text-[15px] font-medium">
              提交缺陷
            </span>
          </div>
          <button
            aria-label="关闭提交缺陷"
            disabled={submitting || submission.confirmationPending}
            onClick={closeIfIdle}
            className="p-2 rounded-lg hover-bg-soft transition-colors text-token-muted"
          >
            <X size={18} />
          </button>
        </div>

        <fieldset disabled={submitting} className="flex flex-1 flex-col min-w-0 border-0 p-0 m-0" style={{ minHeight: 0, pointerEvents: submitting ? 'none' : undefined }}>
        {submission.error && (
          <div role="alert" className="shrink-0 px-3 py-2 text-[12px] text-token-error">
            {submission.error}
            {submission.savedDefect && !submission.unappliedChanges && <div>{submission.confirmationPending
              ? `缺陷 ${submission.savedDefect.defectNo} 已保存，提交结果待确认；请重试确认，确认后即可关闭。`
              : `草稿 ${submission.savedDefect.defectNo} 已保存，尚未提交；重试会继续此草稿。`}</div>}
            {submission.unappliedChanges && <Button variant="ghost" size="sm" onClick={submission.reset}>保留当前内容并开始新提交</Button>}
          </div>
        )}
        {/* Selectors - 桌面一排显示，手机端纵向堆叠 */}
        <div className={cn('space-y-3', isMobile ? 'px-3 py-3' : 'px-5 py-4')}>
          <div className={cn('flex', isMobile ? 'flex-col items-stretch gap-2.5' : 'items-center gap-4')}>
            {/* Assignee —— 统一使用 UserSearchSelect（与「发起数据分享」一致），
                用户列表后端已按「已解决缺陷数」倒序返回。 */}
            <div className="flex items-center gap-2 flex-1">
              <label className="text-token-muted text-[12px] flex-shrink-0">
                提交给
              </label>
              <div data-tour-id="defect-assignee-picker" className="flex-1 relative">
                <UserSearchSelect
                  value={assigneeUserId}
                  onChange={setAssigneeUserId}
                  users={users as unknown as AdminUser[]}
                  placeholder="选择提交给谁（按解决缺陷数排序）"
                  uiSize="sm"
                />
                {assigneeFlashTick > 0 && (
                  <div
                    key={assigneeFlashTick}
                    aria-hidden
                    className="defect-field-flash absolute inset-0"
                  />
                )}
                {assigneeFlashTick > 0 && !assigneeUserId && (
                  <div className="mt-1 text-[11px] text-red-300">
                    请选择提交用户
                  </div>
                )}
              </div>
            </div>

            {/* Template */}
            <div className="flex items-center gap-2 flex-1">
              <label className="text-token-muted text-[12px] flex-shrink-0">
                模板
              </label>
              <select
                value={selectedTemplateId}
                onChange={(e) => setSelectedTemplateId(e.target.value)}
                className="prd-field flex-1 px-3 py-2 rounded-lg text-[13px] outline-none"
              >
                <option value="">
                  {defaultTemplate ? `${defaultTemplate.name} (默认)` : '无模板'}
                </option>
                {templates
                  .filter((t) => !t.isDefault)
                  .map((t) => (
                    <option key={t.id} value={t.id}>
                      {t.name}
                    </option>
                  ))}
              </select>
            </div>

            {/* Project */}
            {projects.length > 0 && (
              <div className="flex items-center gap-2 flex-1">
                <label className="text-token-muted text-[12px] flex-shrink-0">
                  项目
                </label>
                <select
                  value={projectId}
                  onChange={(e) => setProjectId(e.target.value)}
                  className="prd-field flex-1 px-3 py-2 rounded-lg text-[13px] outline-none"
                >
                  <option value="">不关联项目</option>
                  {projects.filter(p => !p.isArchived).map((p) => (
                    <option key={p.id} value={p.id}>
                      [{p.key}] {p.name}
                    </option>
                  ))}
                </select>
              </div>
            )}
          </div>

          {/* Template Hint + Example */}
          {selectedTemplate && (selectedTemplate.description || selectedTemplate.exampleContent) && (
            <div className="space-y-2">
              {selectedTemplate.description && (
                <div className="surface-inset text-token-secondary px-3 py-2 rounded-lg text-[11px]">
                  <span className="text-token-accent">模板提示：</span>
                  {selectedTemplate.description}
                </div>
              )}
              {selectedTemplate.exampleContent && (
                <div>
                  <button
                    type="button"
                    onClick={() => setShowExample(!showExample)}
                    className="text-token-warning flex items-center gap-1.5 text-[11px] transition-colors hover:opacity-80"
                  >
                    {showExample ? <EyeOff size={12} /> : <Eye size={12} />}
                    {showExample ? '收起示范' : '查看示范 — 看看理想的缺陷报告长什么样'}
                  </button>
                  {showExample && (
                    <div className="surface-state-warning mt-1.5 max-h-[200px] overflow-y-auto px-3 py-2.5 rounded-lg text-[12px] whitespace-pre-wrap leading-relaxed">
                      {selectedTemplate.exampleContent}
                    </div>
                  )}
                </div>
              )}
            </div>
          )}
        </div>

        {/* Content Area */}
        <div
          className={cn('flex-1 min-h-0 flex flex-col', isMobile ? 'px-3 pb-3' : 'px-5 pb-4')}
          onDrop={handleDrop}
          onDragOver={handleDragOver}
        >
          <div
            className={cn(
              'surface-inset flex-1 flex flex-col rounded-xl overflow-hidden transition-all duration-200',
              focused && 'border-[var(--accent-primary)]/50 ring-2 ring-[var(--accent-primary)]/15'
            )}
            style={{ minHeight: 0 }}
          >
            <div className="flex-1 min-h-0 flex flex-col overflow-y-auto overscroll-contain">
            {/* Textarea - 无内部边框，第一行即为标题 */}
            <textarea
              ref={textareaRef}
              data-tour-id="defect-description"
              aria-label="问题描述"
              value={content}
              onChange={(e) => setContent(e.target.value)}
              onPaste={handlePaste}
              onFocus={() => setFocused(true)}
              onBlur={() => setFocused(false)}
              placeholder={isMobile ? '写清楚哪里不对，第一行当标题' : '描述您发现的问题...\n\n第一行建议写清问题标题\n\n支持粘贴截图或拖拽文件\n\n提示：点击右下角 AI 按钮可自动润色内容'}
              className={cn(
                'text-token-primary flex-1 shrink-0 text-[16px] sm:text-[13px] resize-none outline-none no-focus-ring bg-transparent',
                isMobile ? 'p-3' : 'p-4'
              )}
              style={{ minHeight: isMobile ? '120px' : '200px' }}
            />

            {/* Attachments Preview */}
            {attachments.length > 0 && (
              <div className="px-4 py-3 border-t border-token-subtle">
                <div className="flex flex-wrap gap-2">
                  {attachments.map((item, index) => (
                    <div
                      key={index}
                      className="group relative"
                    >
                      {item.file.type.startsWith('image/') ? (
                        <div
                          className="w-16 h-16 rounded-lg overflow-hidden relative cursor-pointer"
                          style={{
                            background: 'var(--bg-input-hover)',
                            border: item.status === 'done'
                              ? '1px solid rgba(100, 255, 150, 0.3)'
                              : item.status === 'error'
                                ? '1px solid rgba(255, 120, 120, 0.3)'
                                : '1px solid var(--border-default)',
                          }}
                          onClick={() => setPreviewIndex(previewIndex === index ? null : index)}
                        >
                          <img
                            src={item.previewUrl}
                            alt={item.file.name}
                            className="w-full h-full object-cover"
                          />
                          {/* 分析状态角标 */}
                          {item.status === 'analyzing' && (
                            <div
                              className="absolute bottom-0 left-0 right-0 flex items-center justify-center gap-1 py-0.5"
                              style={{ background: 'rgba(0,0,0,0.7)' }}
                            >
                              <MapSpinner size={8} color="rgba(100, 200, 255, 0.9)" />
                              <span className="text-[8px]" style={{ color: 'rgba(100, 200, 255, 0.9)' }}>解析中</span>
                            </div>
                          )}
                          {item.status === 'done' && (
                            <div
                              className="absolute top-0.5 left-0.5 w-4 h-4 rounded-full flex items-center justify-center"
                              style={{ background: 'rgba(34, 197, 94, 0.9)' }}
                            >
                              <Check size={8} style={{ color: '#fff' }} />
                            </div>
                          )}
                          {item.status === 'error' && (
                            <div
                              className="absolute top-0.5 left-0.5 w-4 h-4 rounded-full flex items-center justify-center"
                              style={{ background: 'rgba(255, 120, 120, 0.9)' }}
                            >
                              <AlertTriangle size={8} style={{ color: '#fff' }} />
                            </div>
                          )}
                          {item.status === 'done' && (
                            <div
                              className="absolute inset-0 flex items-center justify-center opacity-0 group-hover:opacity-100 transition-opacity"
                              style={{ background: 'rgba(0,0,0,0.4)' }}
                            >
                              <Eye size={14} style={{ color: '#fff' }} />
                            </div>
                          )}
                        </div>
                      ) : (
                        <div className="surface-row text-token-secondary flex items-center gap-1.5 px-2 py-1 rounded-lg text-[11px]">
                          <FileText size={12} />
                          <span className="max-w-[80px] truncate">{item.file.name}</span>
                        </div>
                      )}
                      <button
                        onClick={() => removeAttachment(index)}
                        className="absolute -top-1 -right-1 w-5 h-5 rounded-full flex items-center justify-center opacity-0 group-hover:opacity-100 transition-opacity"
                        style={{
                          background: 'rgba(255,80,80,0.9)',
                        }}
                      >
                        <X size={10} style={{ color: '#fff' }} />
                      </button>
                    </div>
                  ))}
                </div>

                {/* 图片分析预览面板 */}
                {previewItem && previewItem.status === 'done' && previewItem.description && (
                  <div className="surface-state-success mt-2 px-3 py-2 rounded-lg text-[11px] leading-relaxed">
                    <div className="flex items-center gap-1.5 mb-1">
                      <Eye size={10} />
                      <span className="font-medium">AI 识别结果</span>
                    </div>
                    {previewItem.description}
                  </div>
                )}
                {previewItem && previewItem.status === 'analyzing' && (
                  <div className="surface-inset text-token-muted mt-2 px-3 py-2 rounded-lg text-[11px] flex items-center gap-1.5">
                    <MapSpinner size={10} color="rgba(100, 200, 255, 0.8)" />
                    正在分析截图内容...
                  </div>
                )}
                {previewItem && previewItem.status === 'error' && (
                  <div className="surface-state-danger mt-2 px-3 py-2 rounded-lg text-[11px]">
                    <div className="flex items-center gap-1.5">
                      <AlertTriangle size={10} className="flex-shrink-0" />
                      图片分析失败，不影响缺陷提交
                    </div>
                    {previewItem.description && (
                      <div className="mt-1 pl-4 text-[10px] opacity-80">
                        {previewItem.description}
                      </div>
                    )}
                  </div>
                )}
              </div>
            )}

            </div>
            {/* Input Actions */}
            <div className="shrink-0 px-4 py-2.5 border-t border-token-subtle flex items-center gap-2 flex-wrap">
              <input
                ref={fileInputRef}
                type="file"
                multiple
                className="hidden"
                onChange={handleFileSelect}
              />
              <Button
                variant="ghost"
                size="xs"
                onClick={() => fileInputRef.current?.click()}
                title="添加附件"
              >
                <Paperclip size={14} />
              </Button>

              <div className="flex items-center gap-1.5">
                <span className="text-token-muted text-[11px]">
                  严重性
                </span>
                <div className="flex items-center gap-1">
                  {severityOptions.map((opt) => {
                    const active = severity === opt.value;
                    return (
                      <button
                        key={opt.value}
                        type="button"
                        onClick={() => setSeverity(opt.value)}
                        className={cn(
                          'px-2 py-1 rounded-[7px] text-[11px] font-medium transition-colors border',
                          active
                            ? 'bg-token-nested border-[var(--accent-primary)]/35 text-token-primary'
                            : 'bg-token-nested border-token-subtle text-token-muted hover:text-token-secondary'
                        )}
                      >
                        {opt.label}
                      </button>
                    );
                  })}
                </div>
              </div>

              <div className="flex-1" />

              <Button
                variant="secondary"
                size="sm"
                onClick={handlePolish}
                disabled={polishStream.open || !content.trim()}
                title="AI 润色：优化描述内容，根据模板补充信息"
              >
                {polishStream.open ? (
                  <MapSpinner size={14} />
                ) : (
                  <Sparkles size={14} />
                )}
                {polishStream.open ? 'AI 润色中...' : 'AI 润色'}
              </Button>

              <Button
                variant="primary"
                size="sm"
                data-tour-id="defect-submit"
                onClick={handleSubmit}
                disabled={submitting || (!content.trim() && !submission.confirmationPending)}
              >
                {submitting ? (
                  <MapSpinner size={14} />
                ) : (
                  <Send size={14} />
                )}
                {submitting ? submission.progress || '提交中...' : '提交缺陷'}
              </Button>
            </div>
          </div>
        </div>
        </fieldset>
      </GlassCard>

      {/* 流式 AI 润色预览弹窗 (通用基础设施) */}
      <AiPreviewModal
        open={polishStream.open}
        text={polishStream.text}
        thinking={polishStream.thinking}
        streaming={polishStream.streaming}
        phaseMessage={polishStream.phaseMessage}
        error={polishStream.error}
        model={polishStream.model}
        title="AI 润色预览"
        subtitle="确认满意后点击应用, 将替换原文"
        onApply={polishStream.apply}
        onRegenerate={() => polishStream.regenerate()}
        onCancel={polishStream.cancel}
        applyLabel="应用为原文"
      />
    </div>
  ), document.body);
}
