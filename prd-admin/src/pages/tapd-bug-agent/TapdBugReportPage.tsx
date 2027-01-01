import { useEffect, useMemo, useRef, useState, type CSSProperties, type ReactNode } from 'react';
import {
  AlertCircle,
  CheckCircle2,
  ExternalLink,
  Loader2,
  Send,
} from 'lucide-react';
import { AiComposer } from '@/components/design/AiComposer';
import { StreamingText } from '@/components/streaming';
import { Badge } from '@/components/design/Badge';
import { Button } from '@/components/design/Button';
import { PageHeader } from '@/components/design/PageHeader';
import { toast } from '@/lib/toast';
import { streamTapdBugPreviewReal, submitTapdBugReal } from '@/services/real/tapdBugAgent';
import type { TapdBugDraft, TapdBugSubmitResult } from '@/services/contracts/tapdBugAgent';

const DEFAULT_DRAFT: TapdBugDraft = {
  title: '',
  module: '附近门店组件精准筛选',
  severity: 'serious',
  priority: 'high',
  bugType: '逻辑错误',
  currentOwner: '黄卫杰;',
  versionReport: '附近门店组件精准筛选',
  preconditions: [],
  steps: [],
  actualResult: [],
  expectedResult: [],
  missingFields: ['标题', '前置条件', '复现步骤', '实际结果', '预期结果'],
};

const SEVERITY_LABEL: Record<TapdBugDraft['severity'], string> = {
  fatal: '致命',
  serious: '主要',
  normal: '普通',
  minor: '提示',
};

const PRIORITY_LABEL: Record<TapdBugDraft['priority'], string> = {
  urgent: 'P0 紧急',
  high: 'P1 高',
  medium: 'P2 中',
  low: 'P3 低',
};

const inputStyle: CSSProperties = {
  background: 'var(--bg-secondary)',
  border: '1px solid transparent',
  color: 'var(--text-primary)',
};

function linesToText(lines: string[]) {
  return lines.join('\n');
}

function textToLines(text: string) {
  return text
    .split('\n')
    .map((line) => line.trim())
    .filter(Boolean);
}

function computeMissing(draft: TapdBugDraft) {
  const missing: string[] = [];
  if (!draft.title.trim()) missing.push('标题');
  if (draft.preconditions.length === 0) missing.push('前置条件');
  if (draft.steps.length === 0) missing.push('复现步骤');
  if (draft.actualResult.length === 0) missing.push('实际结果');
  if (draft.expectedResult.length === 0) missing.push('预期结果');
  return missing;
}

function normalizeDraft(draft: TapdBugDraft): TapdBugDraft {
  const next = {
    ...draft,
    title: draft.title.trim(),
    module: draft.module.trim() || DEFAULT_DRAFT.module,
    currentOwner: draft.currentOwner.trim() || DEFAULT_DRAFT.currentOwner,
    versionReport: draft.versionReport.trim() || DEFAULT_DRAFT.versionReport,
  };
  return { ...next, missingFields: computeMissing(next) };
}

function FieldLabel({ children, required }: { children: ReactNode; required?: boolean }) {
  return (
    <label className="text-[12px] font-semibold flex items-center gap-1" style={{ color: 'var(--text-secondary)' }}>
      {children}
      {required && <span style={{ color: 'var(--accent-fg-danger)' }}>必填</span>}
    </label>
  );
}

function TextLinesEditor({
  label,
  value,
  onChange,
  placeholder,
  required,
}: {
  label: string;
  value: string[];
  onChange: (value: string[]) => void;
  placeholder: string;
  required?: boolean;
}) {
  return (
    <div className="flex flex-col gap-2">
      <FieldLabel required={required}>{label}</FieldLabel>
      <textarea
        value={linesToText(value)}
        onChange={(e) => onChange(textToLines(e.target.value))}
        placeholder={placeholder}
        className="min-h-[88px] rounded-xl px-3 py-2 text-sm outline-none resize-y"
        style={inputStyle}
      />
      <p className="text-[11px]" style={{ color: 'var(--text-muted)' }}>
        一行写一步，提交到 TAPD 时会自动转成编号列表。
      </p>
    </div>
  );
}

export function TapdBugReportPage() {
  const [tapdCookie, setTapdCookie] = useState('');
  const [workspaceId, setWorkspaceId] = useState('');
  const [naturalText, setNaturalText] = useState('');
  const [draft, setDraft] = useState<TapdBugDraft>(DEFAULT_DRAFT);
  const [stageMessage, setStageMessage] = useState('等待输入缺陷描述');
  const [thinkingText, setThinkingText] = useState('');
  const [typingText, setTypingText] = useState('');
  const [modelLabel, setModelLabel] = useState('');
  const [previewLoading, setPreviewLoading] = useState(false);
  const preview = useRef<AbortController | null>(null);
  useEffect(() => () => preview.current?.abort(), []);
  const stopPreview = () => {
    preview.current?.abort();
    preview.current = null;
    setPreviewLoading(false);
    setModelLabel('');
    setStageMessage('已停止整理，原有草稿已保留');
  };
  const [submitLoading, setSubmitLoading] = useState(false);
  const [submitResult, setSubmitResult] = useState<TapdBugSubmitResult | null>(null);
  const [error, setError] = useState<string | null>(null);

  const normalizedDraft = useMemo(() => normalizeDraft(draft), [draft]);
  const readyToSubmit =
    normalizedDraft.missingFields.length === 0 &&
    tapdCookie.trim().length > 0 &&
    workspaceId.trim().length > 0;

  const patchDraft = (patch: Partial<TapdBugDraft>) => {
    setDraft((prev) => normalizeDraft({ ...prev, ...patch }));
  };

  const handlePreview = async () => {
    if (preview.current || submitLoading) return;
    if (!naturalText.trim() && normalizedDraft.missingFields.length > 0) {
      toast.error('请先输入缺陷现象', '至少写清楚发生了什么，系统才能整理草稿');
      return;
    }
    const request = new AbortController();
    const { signal } = request;
    preview.current = request;
    setPreviewLoading(true);
    setError(null);
    setSubmitResult(null);
    setTypingText('');
    setThinkingText('');
    setModelLabel('');
    setStageMessage('正在整理缺陷草稿');
    try {
      const nextDraft = await streamTapdBugPreviewReal(
        { naturalText, overrides: normalizedDraft },
        {
          onStage: (stage, message) => {
            if (signal.aborted) return;
            if (stage === 'fallback') setModelLabel('');
            if (message) setStageMessage(message);
          },
          onModel: (model, platform) => !signal.aborted && setModelLabel(model ? `${model}${platform ? ` · ${platform}` : ''}` : ''),
          onThinking: (text) => !signal.aborted && setThinkingText((prev) => (prev + text).slice(-1600)),
          onTyping: (text) => !signal.aborted && setTypingText((prev) => (prev + text).slice(-3000)),
        },
        signal
      );
      if (signal.aborted) return;
      setDraft(normalizeDraft(nextDraft));
      toast.success('草稿已生成', '请核对后再提交到 TAPD');
    } catch (e) {
      if (signal.aborted) return;
      const message = e instanceof Error ? e.message : '生成草稿失败';
      setModelLabel('');
      setError(message);
      toast.error('生成草稿失败', message);
    } finally {
      if (preview.current === request && !signal.aborted) {
        preview.current = null;
        setPreviewLoading(false);
      }
    }
  };

  const handleSubmit = async () => {
    const finalDraft = normalizeDraft(draft);
    if (finalDraft.missingFields.length > 0) {
      toast.error('缺陷信息不完整', `请补齐：${finalDraft.missingFields.join('、')}`);
      return;
    }
    if (!tapdCookie || !workspaceId) {
      toast.error('TAPD 提交配置不完整', '请填写 Cookie 和工作空间 ID');
      return;
    }

    setSubmitLoading(true);
    setError(null);
    setSubmitResult(null);
    try {
      const res = await submitTapdBugReal({
        cookie: tapdCookie,
        workspaceId,
        confirmed: true,
        draft: finalDraft,
      });
      if (!res.success || !res.data?.result) {
        const message = res.error?.message || 'TAPD 提交失败';
        setError(message);
        toast.error('提交失败', message);
        return;
      }
      setSubmitResult(res.data.result);
      toast.success('TAPD 缺陷已提交', res.data.result.bugId ? `缺陷 ID：${res.data.result.bugId}` : '已收到 TAPD 返回');
    } catch (e) {
      const message = e instanceof Error ? e.message : 'TAPD 提交异常';
      setError(message);
      toast.error('提交异常', message);
    } finally {
      setSubmitLoading(false);
    }
  };

  return (
    <div className="flex h-full min-h-0 flex-col gap-4">
      <PageHeader
        title="TAPD 缺陷提报"
        description="用自己的话描述问题，核对草稿后提交到 TAPD"
      />

      <div className="grid min-h-0 flex-1 grid-cols-1 content-start gap-8 overflow-y-auto xl:grid-cols-[360px_minmax(0,1fr)]" style={{ overscrollBehavior: 'contain' }}>
        <div className="flex flex-col gap-8">
          <section>
            <div className="flex items-center justify-between gap-3 mb-4">
              <div>
                <h2 className="text-[15px] font-semibold" style={{ color: 'var(--text-primary)' }}>
                  问题描述
                </h2>
              </div>
            </div>
            <AiComposer value={naturalText} onChange={setNaturalText} label="缺陷现象"
              placeholder="选了一个地区，列表仍显示全国门店。应只显示所选地区的门店。"
              manuscript multilineOnly showLabel sendLabel="生成缺陷草稿" stopLabel="停止整理"
              onSubmit={() => void handlePreview()} busy={previewLoading} onStop={stopPreview}
              disabled={!naturalText.trim() && normalizedDraft.missingFields.length > 0}
              blocked={submitLoading || previewLoading} />
          </section>

          <section>
            <div className="flex items-center gap-2 mb-4">
              <h2 className="text-[15px] font-semibold" style={{ color: 'var(--text-primary)' }}>
                提交到哪里
              </h2>
            </div>
            <div className="flex flex-col gap-3">
              <div className="flex flex-col gap-2">
                <FieldLabel required>TAPD Cookie</FieldLabel>
                <textarea
                  value={tapdCookie}
                  onChange={(e) => setTapdCookie(e.target.value)}
                  placeholder="从浏览器 Network 请求头复制完整 Cookie，例如：tapdsession=...; dsc-token=...; ..."
                  className="min-h-[110px] rounded-xl px-3 py-2 text-sm outline-none resize-y font-mono"
                  style={inputStyle}
                />
                <p className="text-[11px]" style={{ color: 'var(--text-muted)' }}>
                  只用于这一次提交，不会保存。
                </p>
              </div>
              <div className="grid grid-cols-1 gap-3">
                <div className="flex flex-col gap-2">
                  <FieldLabel required>工作空间 ID</FieldLabel>
                  <input
                    value={workspaceId}
                    onChange={(e) => setWorkspaceId(e.target.value)}
                    placeholder="例如：68401106"
                    className="h-10 rounded-xl px-3 text-sm outline-none"
                    style={inputStyle}
                  />
                </div>
              </div>
            </div>
          </section>
        </div>

        <div className="flex flex-col gap-8">
          <section>
            <div className="flex flex-wrap items-center justify-between gap-3 mb-4">
              <div>
                <h2 className="text-[15px] font-semibold" style={{ color: 'var(--text-primary)' }}>
                  缺陷草稿
                </h2>
              </div>
              <div className="flex items-center gap-2 flex-wrap">
                <Badge variant={normalizedDraft.missingFields.length ? 'warning' : 'success'}>
                  {normalizedDraft.missingFields.length ? '待补充' : '可提交'}
                </Badge>
                <Badge variant="subtle">{SEVERITY_LABEL[normalizedDraft.severity]}</Badge>
                <Badge variant="subtle">{PRIORITY_LABEL[normalizedDraft.priority]}</Badge>
              </div>
            </div>

            {modelLabel && (
              <div className="mb-3 text-[11px] font-mono" style={{ color: 'var(--text-muted)' }}>
                模型：{modelLabel}
              </div>
            )}
            <div className="mb-3 text-[12px]" style={{ color: 'var(--text-secondary)' }}>
              当前阶段：{stageMessage}
            </div>

            {normalizedDraft.missingFields.length > 0 && (
              <div className="mb-4 flex items-start gap-2">
                <AlertCircle size={16} style={{ color: 'var(--accent-fg-amber)' }} />
                <div className="text-xs" style={{ color: 'var(--text-secondary)' }}>
                  还缺：{normalizedDraft.missingFields.join('、')}。请在下方补齐后再提交。
                </div>
              </div>
            )}

            <div className="grid grid-cols-1 lg:grid-cols-2 gap-4">
              <div className="flex flex-col gap-2 lg:col-span-2">
                <FieldLabel required>标题</FieldLabel>
                <input
                  value={draft.title}
                  onChange={(e) => patchDraft({ title: e.target.value })}
                  className="h-10 rounded-xl px-3 text-sm outline-none"
                  style={inputStyle}
                  placeholder="场景 + 问题现象，不超过 30 字"
                />
              </div>
              <div className="flex flex-col gap-2">
                <FieldLabel>所属模块</FieldLabel>
                <input
                  value={draft.module}
                  onChange={(e) => patchDraft({ module: e.target.value })}
                  className="h-10 rounded-xl px-3 text-sm outline-none"
                  style={inputStyle}
                />
              </div>
              <div className="flex flex-col gap-2">
                <FieldLabel>所属版本</FieldLabel>
                <input
                  value={draft.versionReport}
                  onChange={(e) => patchDraft({ versionReport: e.target.value })}
                  className="h-10 rounded-xl px-3 text-sm outline-none"
                  style={inputStyle}
                />
              </div>
              <div className="flex flex-col gap-2">
                <FieldLabel>严重程度</FieldLabel>
                <select
                  value={draft.severity}
                  onChange={(e) => patchDraft({ severity: e.target.value as TapdBugDraft['severity'] })}
                  className="h-10 rounded-xl px-3 text-sm outline-none"
                  style={inputStyle}
                >
                  <option value="fatal">致命</option>
                  <option value="serious">主要</option>
                  <option value="normal">普通</option>
                  <option value="minor">提示</option>
                </select>
              </div>
              <div className="flex flex-col gap-2">
                <FieldLabel>优先级</FieldLabel>
                <select
                  value={draft.priority}
                  onChange={(e) => patchDraft({ priority: e.target.value as TapdBugDraft['priority'] })}
                  className="h-10 rounded-xl px-3 text-sm outline-none"
                  style={inputStyle}
                >
                  <option value="urgent">P0 紧急</option>
                  <option value="high">P1 高</option>
                  <option value="medium">P2 中</option>
                  <option value="low">P3 低</option>
                </select>
              </div>
              <div className="flex flex-col gap-2">
                <FieldLabel>缺陷类型</FieldLabel>
                <select
                  value={draft.bugType}
                  onChange={(e) => patchDraft({ bugType: e.target.value as TapdBugDraft['bugType'] })}
                  className="h-10 rounded-xl px-3 text-sm outline-none"
                  style={inputStyle}
                >
                  <option value="逻辑错误">逻辑错误</option>
                  <option value="不符方案">不符方案</option>
                  <option value="功能遗漏">功能遗漏</option>
                  <option value="历史缺陷">历史缺陷</option>
                  <option value="产品缺陷">产品缺陷</option>
                </select>
              </div>
              <div className="flex flex-col gap-2">
                <FieldLabel>处理人</FieldLabel>
                <input
                  value={draft.currentOwner}
                  onChange={(e) => patchDraft({ currentOwner: e.target.value })}
                  className="h-10 rounded-xl px-3 text-sm outline-none"
                  style={inputStyle}
                />
              </div>
              <TextLinesEditor
                label="前置条件"
                value={draft.preconditions}
                onChange={(value) => patchDraft({ preconditions: value })}
                placeholder="例如：品牌已开通防窜物流"
                required
              />
              <TextLinesEditor
                label="复现步骤"
                value={draft.steps}
                onChange={(value) => patchDraft({ steps: value })}
                placeholder="例如：进入 H5 附近门店页面"
                required
              />
              <TextLinesEditor
                label="实际结果"
                value={draft.actualResult}
                onChange={(value) => patchDraft({ actualResult: value })}
                placeholder="例如：选择地区后列表无变化"
                required
              />
              <TextLinesEditor
                label="预期结果"
                value={draft.expectedResult}
                onChange={(value) => patchDraft({ expectedResult: value })}
                placeholder="例如：仅展示所选地区门店"
                required
              />
            </div>

            <div className="flex flex-wrap items-center justify-between gap-3 mt-5">
              <p className="text-xs" style={{ color: 'var(--text-muted)' }}>
                提交只会新建一条缺陷，不会改动已有的缺陷。
              </p>
              <Button variant="primary" onClick={handleSubmit} disabled={!readyToSubmit || submitLoading || previewLoading}>
                {submitLoading ? <Loader2 size={14} className="animate-spin" /> : <Send size={16} />}
                {submitLoading ? '提交中' : '确认提交到 TAPD'}
              </Button>
            </div>
          </section>

          {(thinkingText || typingText) && (
            <section>
              <h3 className="text-sm font-semibold mb-3" style={{ color: 'var(--text-primary)' }}>
                模型整理过程
              </h3>
              {thinkingText && (
                <div className="mb-3">
                  <div className="text-[11px] mb-1" style={{ color: 'var(--text-muted)' }}>思考过程</div>
                  <pre className="whitespace-pre-wrap text-xs rounded-xl p-3 max-h-[160px] overflow-auto" style={inputStyle}>
                    <StreamingText text={thinkingText} streaming={previewLoading} cursor={false} />
                  </pre>
                </div>
              )}
              {typingText && (
                <div>
                  <div className="text-[11px] mb-1" style={{ color: 'var(--text-muted)' }}>原始输出</div>
                  <pre className="whitespace-pre-wrap text-xs rounded-xl p-3 max-h-[180px] overflow-auto" style={inputStyle}>
                    <StreamingText text={typingText} streaming={previewLoading} cursor={false} />
                  </pre>
                </div>
              )}
            </section>
          )}

          {error && (
            <section>
              <div className="flex items-start gap-2">
                <AlertCircle size={18} style={{ color: 'var(--accent-fg-danger)' }} />
                <div>
                  <div className="text-sm font-semibold" style={{ color: 'var(--accent-fg-danger)' }}>操作失败</div>
                  <div className="text-xs mt-1" style={{ color: 'var(--text-secondary)' }}>{error}</div>
                </div>
              </div>
            </section>
          )}

          {submitResult && (
            <section>
              <div className="flex items-start gap-3">
                <CheckCircle2 size={20} style={{ color: '#22c55e' }} />
                <div className="flex-1">
                  <div className="text-sm font-semibold" style={{ color: 'var(--text-primary)' }}>
                    缺陷提交成功
                  </div>
                  <div className="grid grid-cols-1 sm:grid-cols-2 gap-2 mt-3 text-sm">
                    <div>
                      <span style={{ color: 'var(--text-muted)' }}>缺陷 ID：</span>
                      <span style={{ color: 'var(--text-primary)' }}>{submitResult.bugId || 'TAPD 未返回'}</span>
                    </div>
                    <div className="sm:col-span-2">
                      <span style={{ color: 'var(--text-muted)' }}>标题：</span>
                      <span style={{ color: 'var(--text-primary)' }}>{submitResult.title}</span>
                    </div>
                  </div>
                  {submitResult.bugUrl && (
                    <Button className="mt-4" onClick={() => window.open(submitResult.bugUrl!, '_blank', 'noopener')}>
                      <ExternalLink size={14} />
                      打开 TAPD 缺陷
                    </Button>
                  )}
                </div>
              </div>
            </section>
          )}
        </div>
      </div>
    </div>
  );
}
