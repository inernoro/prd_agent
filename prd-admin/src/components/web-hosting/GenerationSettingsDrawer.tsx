import { useCallback, useEffect, useMemo, useState } from 'react';
import * as DialogPrimitive from '@radix-ui/react-dialog';
import { ChevronRight, Copy, Plus, RotateCcw, Trash2, X } from 'lucide-react';
import { Button } from '@/components/design/Button';
import { SegmentPills } from '@/components/design/SegmentPills';
import { MapSectionLoader, MapSpinner } from '@/components/ui/VideoLoader';
import './GenerationSettingsDrawer.css';
import { toast } from '@/lib/toast';
import {
  getDesignGenerationSettings,
  updateDesignGenerationSettings,
  type DesignGenerationSettings,
  type DesignGenerationSettingsUpdate,
  type DesignGenerationStyle,
  type DesignPromptKind,
  type DesignReviewMode,
} from '@/services/real/webPages';
import {
  PROMPT_SECTION_REGISTRY,
  REVIEW_MODE_REGISTRY,
  buildGenerationSettingsPatch,
  composePromptBundle,
  type GenerationSettingsDraft,
} from './generationSettingsModel';

interface Props {
  open: boolean;
  onClose: () => void;
}

function toDraft(settings: DesignGenerationSettings): GenerationSettingsDraft {
  return {
    reviewMode: settings.reviewMode,
    styles: settings.styles.map((style) => ({ ...style, swatches: [...style.swatches] })),
    prompts: {
      generate: settings.prompts.generate.value,
      edit: settings.prompts.edit.value,
      review: settings.prompts.review.value,
    },
  };
}

async function copyText(text: string, label: string) {
  try {
    await navigator.clipboard.writeText(text);
    toast.success(`已复制${label}`);
  } catch {
    toast.error('复制失败', '浏览器没有给剪贴板权限，可以手动全选复制');
  }
}

/**
 * 网页生成设置（从网页托管顶栏「新建」菜单的「生成设置」进入）。
 *
 * 管理员在这里改自查强度、风格预设与三段提示词；改完下一次运行生效，
 * 已经在跑的任务不受影响（运行时冻结进任务书）。canEdit=false 时整页只读，但复制照样可用——
 * 提示词区的一个重要用途就是整段复制拿去搭自己的智能体。
 */
export default function GenerationSettingsDrawer({ open, onClose }: Props) {
  const [settings, setSettings] = useState<DesignGenerationSettings | null>(null);
  const [draft, setDraft] = useState<GenerationSettingsDraft | null>(null);
  const [loading, setLoading] = useState(false);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);

  const load = useCallback(async () => {
    setLoading(true);
    setLoadError(null);
    const result = await getDesignGenerationSettings();
    if (result.success) {
      setSettings(result.data);
      setDraft(toDraft(result.data));
    } else {
      setLoadError(result.error?.message || '网页生成设置暂时读不到');
    }
    setLoading(false);
  }, []);

  useEffect(() => {
    if (open) void load();
  }, [load, open]);

  const readOnly = !settings?.canEdit;
  const patch = useMemo(
    () => (settings && draft ? buildGenerationSettingsPatch(settings, draft) : {}),
    [draft, settings],
  );
  const dirty = Object.keys(patch).length > 0;
  const invalidStyle = draft?.styles.find((style) => !style.name.trim());

  const updateDraft = (next: (current: GenerationSettingsDraft) => GenerationSettingsDraft) => {
    setDraft((current) => (current ? next(current) : current));
  };

  const updateStyle = (id: string, change: Partial<DesignGenerationStyle>) => {
    updateDraft((current) => ({
      ...current,
      styles: current.styles.map((style) => (style.id === id ? { ...style, ...change } : style)),
    }));
  };

  const setDefaultStyle = (id: string) => {
    updateDraft((current) => ({
      ...current,
      styles: current.styles.map((style) => ({ ...style, isDefault: style.id === id, enabled: style.id === id ? true : style.enabled })),
    }));
  };

  const addStyle = () => {
    updateDraft((current) => {
      const template = current.styles.find((style) => style.isDefault) ?? current.styles[0];
      return {
        ...current,
        styles: [...current.styles, {
          id: `custom-${Date.now().toString(36)}`,
          name: '新风格',
          description: '',
          designSystemId: template?.designSystemId ?? '',
          swatches: [],
          enabled: true,
          isDefault: false,
          builtIn: false,
        }],
      };
    });
  };

  const removeStyle = (id: string) => {
    updateDraft((current) => {
      const next = current.styles.filter((style) => style.id !== id);
      // 删掉的若是默认风格，默认落到剩下的第一项，保证始终恰好一个默认。
      if (next.length > 0 && !next.some((style) => style.isDefault)) next[0] = { ...next[0], isDefault: true };
      return { ...current, styles: next };
    });
  };

  const save = async () => {
    if (!dirty || readOnly || saving) return;
    if (invalidStyle) {
      toast.error('风格还没填完整', `「${invalidStyle.name || '未命名风格'}」需要名称和三个 #RRGGBB 色块`);
      return;
    }
    setSaving(true);
    const result = await updateDesignGenerationSettings(patch as DesignGenerationSettingsUpdate);
    setSaving(false);
    if (!result.success) {
      toast.error('保存失败', result.error?.message || '请稍后重试');
      return;
    }
    setSettings(result.data);
    setDraft(toDraft(result.data));
    toast.success('已保存，下一次生成起生效');
  };

  const requestClose = () => {
    if (dirty && !window.confirm('有改动还没保存，确定关闭吗？')) return;
    onClose();
  };

  // 只给管理员看他能拿主意的东西：提示词版本号、修改人、设计系统编号、只读的平台契约都不展示（2026-12-07 用户要求）。
  // 平台契约仍会进「复制全部」，搭自己的智能体时用得上。
  const body = () => {
    if (loading && !settings) return <MapSectionLoader text="正在读取生成设置" />;
    if (loadError || !settings || !draft) {
      return (
        <div className="flex flex-col items-center gap-3 p-8 text-center">
          <p className="text-[13px]" style={{ color: 'var(--semantic-danger-text)' }}>{loadError || '生成设置暂时读不到'}</p>
          <Button size="sm" onClick={() => void load()}>重新读取</Button>
        </div>
      );
    }
    return (
      <div className="gen-settings">
        <section className="gen-settings__section" aria-labelledby="gen-settings-review">
          <h3 id="gen-settings-review" className="gen-settings__title">自查强度</h3>
          <SegmentPills
            ariaLabel="自查强度"
            options={(Object.keys(REVIEW_MODE_REGISTRY) as DesignReviewMode[]).map((mode) => ({ value: mode, label: REVIEW_MODE_REGISTRY[mode].label }))}
            value={draft.reviewMode}
            onChange={(mode) => { if (!readOnly) updateDraft((current) => ({ ...current, reviewMode: mode })); }}
          />
          <p className="gen-settings__hint">{REVIEW_MODE_REGISTRY[draft.reviewMode].description}</p>
        </section>

        <section className="gen-settings__section" aria-labelledby="gen-settings-styles">
          <div className="gen-settings__head">
            <h3 id="gen-settings-styles" className="gen-settings__title">风格</h3>
            {!readOnly && <Button size="xs" variant="ghost" onClick={addStyle}><Plus size={13} />新增风格</Button>}
          </div>
          <div className="gen-settings__styles">
            {draft.styles.map((style) => (
              <div key={style.id} className="gen-style-row" data-disabled={!style.enabled || undefined}>
                <span className="gen-style-row__swatch" aria-hidden>
                  {(style.swatches.length ? style.swatches.slice(0, 3) : ['var(--bg-tertiary)']).map((swatch, index) => (
                    <span key={index} style={{ background: swatch }} />
                  ))}
                </span>
                <div className="gen-style-row__text">
                  <input aria-label="风格名称" value={style.name} disabled={readOnly} maxLength={40}
                    onChange={(event) => updateStyle(style.id, { name: event.target.value })}
                    className="gen-style-row__name" />
                  <input aria-label="风格描述" value={style.description} disabled={readOnly} maxLength={200}
                    placeholder="一句话描述，显示在生成时的风格卡片上"
                    onChange={(event) => updateStyle(style.id, { description: event.target.value })}
                    className="gen-style-row__desc" />
                </div>
                <div className="gen-style-row__actions">
                  {style.isDefault
                    ? <span className="gen-style-row__default">默认</span>
                    : !readOnly && style.enabled && <Button size="xs" variant="ghost" onClick={() => setDefaultStyle(style.id)}>设为默认</Button>}
                  <label className="gen-style-row__toggle" title={style.isDefault ? '默认风格不能停用' : undefined}>
                    <input type="checkbox" checked={style.enabled} disabled={readOnly || style.isDefault}
                      onChange={(event) => updateStyle(style.id, { enabled: event.target.checked })} />
                    启用
                  </label>
                  {!readOnly && !style.builtIn && (
                    <button type="button" aria-label={`删除风格 ${style.name}`} onClick={() => removeStyle(style.id)} className="gen-style-row__delete">
                      <Trash2 size={14} />
                    </button>
                  )}
                </div>
              </div>
            ))}
          </div>
        </section>

        <details className="gen-settings__section gen-settings__advanced">
          <summary className="gen-settings__head">
            <span className="gen-settings__title"><ChevronRight size={14} aria-hidden className="gen-settings__chevron" />提示词</span>
            <Button size="xs" variant="ghost" onClick={(event) => { event.preventDefault(); void copyText(composePromptBundle(settings.platformContract, draft.prompts), '全部提示词'); }}>
              <Copy size={13} />复制全部
            </Button>
          </summary>
          {(Object.keys(PROMPT_SECTION_REGISTRY) as DesignPromptKind[]).map((kind) => {
            const meta = PROMPT_SECTION_REGISTRY[kind];
            const prompt = settings.prompts[kind];
            const value = draft.prompts[kind];
            const isDefault = value === prompt.defaultValue;
            return (
              <div key={kind} className="gen-prompt">
                <div className="gen-prompt__head">
                  <label htmlFor={`design-prompt-${kind}`} className="gen-prompt__label">{meta.label}</label>
                  {!isDefault && <span className="gen-prompt__custom">已改</span>}
                  <span className="gen-prompt__actions">
                    <Button size="xs" variant="ghost" onClick={() => void copyText(value, meta.label)}><Copy size={13} />复制</Button>
                    {!readOnly && !isDefault && (
                      <Button size="xs" variant="ghost" onClick={() => updateDraft((current) => ({ ...current, prompts: { ...current.prompts, [kind]: prompt.defaultValue } }))}>
                        <RotateCcw size={13} />恢复默认
                      </Button>
                    )}
                  </span>
                </div>
                <textarea
                  id={`design-prompt-${kind}`}
                  value={value}
                  readOnly={readOnly}
                  onChange={(event) => updateDraft((current) => ({ ...current, prompts: { ...current.prompts, [kind]: event.target.value } }))}
                  rows={7}
                  spellCheck={false}
                  className="gen-prompt__text"
                />
              </div>
            );
          })}
        </details>
      </div>
    );
  };

  return (
    <DialogPrimitive.Root open={open} onOpenChange={(next) => { if (!next) requestClose(); }}>
      <DialogPrimitive.Portal>
        <DialogPrimitive.Overlay className="fixed inset-0" style={{ background: 'var(--modal-overlay)', zIndex: 110 }} />
        <DialogPrimitive.Content
          aria-describedby={undefined}
          className="surface-popover fixed right-0 top-0 flex flex-col outline-none"
          style={{ zIndex: 111, width: 'min(640px, 100vw)', height: '100vh', maxHeight: '100vh', color: 'var(--text-primary)' }}
        >
          <div className="flex shrink-0 items-center gap-2 px-6 pb-2 pt-5">
            <DialogPrimitive.Title className="min-w-0 flex-1 text-[16px] font-semibold">生成设置</DialogPrimitive.Title>
            {settings && !settings.canEdit && <span className="text-[12px] text-token-muted" title="需要网页托管管理权限才能修改">只读</span>}
            <DialogPrimitive.Close aria-label="关闭" className="flex h-8 w-8 items-center justify-center rounded-md text-token-muted hover-bg-soft">
              <X size={16} />
            </DialogPrimitive.Close>
          </div>
          <div className="flex-1 px-6 pb-6 pt-2" style={{ minHeight: 0, overflowY: 'auto', overscrollBehavior: 'contain' }}>
            {body()}
          </div>
          {settings?.canEdit && (
            <div className="flex shrink-0 items-center gap-2 px-6 py-4">
              <span className="min-w-0 flex-1 text-[12px] text-token-muted">{dirty ? '保存后从下一次生成起生效' : ''}</span>
              {dirty && <Button size="sm" variant="ghost" disabled={saving} onClick={() => settings && setDraft(toDraft(settings))}>放弃改动</Button>}
              <Button size="sm" variant="primary" disabled={!dirty || saving} onClick={() => void save()}>
                {saving && <MapSpinner size={13} />}保存
              </Button>
            </div>
          )}
        </DialogPrimitive.Content>
      </DialogPrimitive.Portal>
    </DialogPrimitive.Root>
  );
}
