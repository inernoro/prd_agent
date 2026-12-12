/**
 * 产品管理智能体 — P1 关系连边弹层。
 *
 * - RequirementRelationModal：需求 ↔ 客户、需求 ↔ 版本（多选）、需求 ← 缺陷追溯（关联/解除）
 * - DefectLinkerModal：缺陷追溯关联
 * （旧 VersionRelationModal / KnowledgeStoreModal / ProductKnowledgePanel 已下线：
 *   版本知识走 knowledge/VersionKnowledgeCard 调取，产品知识库走 knowledge/KnowledgeModule。）
 *
 * 浮层遵循 .claude/rules/frontend-modal.md：createPortal 到 body + inline 高度 + min-h-0 滚动。
 */
import { useCallback, useEffect, useState } from 'react';
import { createPortal } from 'react-dom';
import { X, Plus, Link2, Unlink, Search } from 'lucide-react';
import { MapSectionLoader, MapSpinner } from '@/components/ui/VideoLoader';
import {
  listVersions,
  listCustomers,
  updateRequirement,
  listTracedDefects,
  listLinkableDefects,
  traceDefect,
  untraceDefect,
  type TracedDefect,
} from '@/services/real/productAgent';
import type { ProductVersion, Requirement, Customer } from './types';

// ── 通用弹层壳 ──
function ModalShell({ title, onClose, children, width = 560 }: { title: string; onClose: () => void; children: React.ReactNode; width?: number }) {
  return createPortal(
    <div className="fixed inset-0 z-[100] flex items-center justify-center bg-[var(--modal-overlay)]" onClick={onClose}>
      <div
        className="surface-tone-dark rounded-3xl border border-token-subtle bg-[#16181d] flex flex-col"
        style={{ width, maxWidth: '92vw', height: '78vh', maxHeight: '78vh' }}
        onClick={(e) => e.stopPropagation()}
      >
        <div className="flex items-center justify-between px-4 py-3 border-b border-token-subtle shrink-0">
          <h2 className="text-sm font-semibold text-token-primary">{title}</h2>
          <button onClick={onClose} className="text-token-muted hover-text-primary">
            <X size={16} />
          </button>
        </div>
        <div className="flex-1 px-4 py-3" style={{ minHeight: 0, overflowY: 'auto', overscrollBehavior: 'contain' }}>
          {children}
        </div>
      </div>
    </div>,
    document.body,
  );
}

// ── 复用：多选勾选列表 ──
function CheckboxList<T extends { id: string }>({
  items,
  selected,
  toggle,
  label,
  sub,
  empty,
}: {
  items: T[];
  selected: Set<string>;
  toggle: (id: string) => void;
  label: (t: T) => string;
  sub?: (t: T) => string;
  empty: string;
}) {
  if (items.length === 0) return <div className="text-xs text-token-muted py-4 text-center">{empty}</div>;
  return (
    <div className="flex flex-col gap-1">
      {items.map((t) => (
        <label
          key={t.id}
          className="flex items-center gap-2 px-2 py-1.5 rounded-lg hover-bg-soft cursor-pointer"
        >
          <input type="checkbox" checked={selected.has(t.id)} onChange={() => toggle(t.id)} className="accent-cyan-500" />
          <span className="text-sm text-token-primary truncate flex-1">{label(t)}</span>
          {sub && <span className="text-[10px] text-token-muted shrink-0">{sub(t)}</span>}
        </label>
      ))}
    </div>
  );
}

function Section({ title, children }: { title: string; children: React.ReactNode }) {
  return (
    <div className="mb-4">
      <div className="text-xs font-medium text-token-secondary mb-1.5">{title}</div>
      {children}
    </div>
  );
}

// ════════════════════════ 需求关系 ════════════════════════

export function RequirementRelationModal({
  productId,
  requirement,
  onClose,
  onSaved,
}: {
  productId: string;
  requirement: Requirement;
  onClose: () => void;
  onSaved: () => void;
}) {
  const [customers, setCustomers] = useState<Customer[]>([]);
  const [versions, setVersions] = useState<ProductVersion[]>([]);
  const [traced, setTraced] = useState<TracedDefect[]>([]);
  const [selectedCustomers, setSelectedCustomers] = useState<Set<string>>(new Set(requirement.customerIds));
  const [selectedVersions, setSelectedVersions] = useState<Set<string>>(new Set(requirement.versionIds));
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [showLinker, setShowLinker] = useState(false);
  const [versionLoadFailed, setVersionLoadFailed] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const validVersionIds = new Set(versions.map((version) => version.id));
  const versionChoices = [
    ...versions.map((version) => ({ ...version, unavailable: false })),
    ...requirement.versionIds.filter((id) => !validVersionIds.has(id)).map((id, index) => ({
      id, versionName: `失效的版本关联 ${index + 1}`, unavailable: true,
    })),
  ];

  const reloadTraced = useCallback(async () => {
    const t = await listTracedDefects(productId, { requirementId: requirement.id });
    if (t.success) setTraced(t.data.items);
  }, [productId, requirement.id]);

  const reload = useCallback(async () => {
    setLoading(true);
    setError(null);
    const [c, v] = await Promise.all([listCustomers(), listVersions(productId)]);
    if (c.success) setCustomers(c.data.items);
    if (v.success) setVersions(v.data.items);
    setVersionLoadFailed(!v.success);
    if (!v.success) setError('版本列表未能加载，请重新加载后再保存。');
    await reloadTraced();
    setLoading(false);
  }, [productId, reloadTraced]);

  useEffect(() => {
    void reload();
  }, [reload]);

  const toggle = (set: Set<string>, setter: (s: Set<string>) => void, id: string) => {
    const next = new Set(set);
    if (next.has(id)) next.delete(id);
    else next.add(id);
    setter(next);
  };

  const save = async () => {
    if (loading || versionLoadFailed) return;
    if (Array.from(selectedVersions).some((id) => !validVersionIds.has(id))) {
      setError('请取消勾选失效的版本关联，再选择本产品版本或留空保存。');
      return;
    }
    setSaving(true);
    setError(null);
    try {
      const result = await updateRequirement(requirement.id, {
        customerIds: Array.from(selectedCustomers),
        versionIds: Array.from(selectedVersions),
      });
      if (!result.success) {
        setError(result.error?.message ?? '保存未完成，请检查关联后重试。');
        return;
      }
      onSaved();
      onClose();
    } catch {
      setError('保存未完成，请稍后重试。');
    } finally {
      setSaving(false);
    }
  };

  return (
    <ModalShell title={`需求关系 · ${requirement.title}`} onClose={onClose}>
      {loading ? (
        <MapSectionLoader text="正在加载…" />
      ) : (
        <>
          <Section title="关联客户（这个需求是哪些客户提的 / 影响谁）">
            <CheckboxList
              items={customers}
              selected={selectedCustomers}
              toggle={(id) => toggle(selectedCustomers, setSelectedCustomers, id)}
              label={(c) => c.name}
              sub={(c) => c.company || ''}
              empty="该产品还没有客户，先去「客户」tab 录入。"
            />
          </Section>
          <Section title="归属版本（这个需求在哪些版本交付）">
            {versionLoadFailed ? (
              <button onClick={() => void reload()} className="text-xs text-[color:var(--accent-fg-blue)]">重新加载版本</button>
            ) : (
              <CheckboxList
                items={versionChoices}
                selected={selectedVersions}
                toggle={(id) => { toggle(selectedVersions, setSelectedVersions, id); setError(null); }}
                label={(v) => v.versionName}
                sub={(v) => v.unavailable ? '请取消勾选' : ''}
                empty="该产品还没有版本，先去「版本」tab 新建。"
              />
            )}
          </Section>
          <Section title="追溯缺陷（追溯到本需求的缺陷）">
            <div className="flex justify-end mb-1.5">
              <button
                onClick={() => setShowLinker(true)}
                className="flex items-center gap-1 px-2 py-1 rounded-md text-xs text-[color:var(--accent-fg-blue)] border border-cyan-500/30 hover:bg-cyan-500/10"
              >
                <Plus size={12} /> 关联缺陷
              </button>
            </div>
            {traced.length === 0 ? (
              <div className="text-xs text-token-muted py-2 text-center">还没有缺陷追溯到本需求。</div>
            ) : (
              <div className="flex flex-col gap-1">
                {traced.map((d) => (
                  <div key={d.id} className="flex items-center justify-between gap-2 px-2 py-1.5 rounded-lg border border-token-subtle bg-token-nested">
                    <span className="text-sm text-token-primary truncate">
                      <span className="text-[10px] text-token-muted mr-1">{d.defectNo}</span>
                      {d.title || '(无标题)'}
                    </span>
                    <button
                      onClick={async () => {
                        await untraceDefect(d.id);
                        await reloadTraced();
                      }}
                      className="text-token-muted hover:text-red-300 shrink-0"
                      title="解除追溯"
                    >
                      <Unlink size={13} />
                    </button>
                  </div>
                ))}
              </div>
            )}
          </Section>
          {error && <div role="alert" className="text-xs text-red-300/85 mb-3">{error}</div>}
          <div className="flex justify-end gap-2 pt-2 border-t border-token-subtle">
            <button onClick={onClose} className="px-3 py-1.5 rounded-lg text-sm text-token-secondary hover-bg-soft">
              取消
            </button>
            <button
              onClick={save}
              disabled={saving || versionLoadFailed}
              className="flex items-center gap-1.5 px-3 py-1.5 rounded-lg bg-cyan-500/20 text-[color:var(--accent-fg-blue)] border border-cyan-500/40 text-sm disabled:opacity-50"
            >
              {saving ? <MapSpinner size={14} /> : <Link2 size={14} />} 保存关联
            </button>
          </div>

          {showLinker && (
            <DefectLinkerModal
              productId={productId}
              requirementId={requirement.id}
              versionId={requirement.versionIds[0]}
              onClose={() => setShowLinker(false)}
              onLinked={async () => {
                await reloadTraced();
              }}
            />
          )}
        </>
      )}
    </ModalShell>
  );
}

// ── 缺陷关联选择器 ──
export function DefectLinkerModal({
  productId,
  requirementId,
  versionId,
  featureId,
  onClose,
  onLinked,
}: {
  productId: string;
  requirementId?: string;
  versionId?: string;
  featureId?: string;
  onClose: () => void;
  onLinked: () => void;
}) {
  const [keyword, setKeyword] = useState('');
  const [items, setItems] = useState<TracedDefect[]>([]);
  const [loading, setLoading] = useState(true);

  const reload = useCallback(async () => {
    setLoading(true);
    const res = await listLinkableDefects(productId, { keyword: keyword.trim() || undefined });
    if (res.success) setItems(res.data.items);
    setLoading(false);
  }, [productId, keyword]);

  useEffect(() => {
    void reload();
  }, [reload]);

  return (
    <ModalShell title="关联缺陷（追溯到本需求）" onClose={onClose} width={480}>
      <div className="flex items-center gap-2 mb-3">
        <div className="flex items-center gap-1.5 flex-1 px-2.5 py-1.5 rounded-lg bg-token-nested border border-token-subtle">
          <Search size={14} className="text-token-muted" />
          <input
            value={keyword}
            onChange={(e) => setKeyword(e.target.value)}
            placeholder="按标题 / 编号搜索我可见的缺陷"
            className="bg-transparent text-sm text-token-primary outline-none flex-1"
          />
        </div>
      </div>
      {loading ? (
        <MapSectionLoader text="正在加载…" />
      ) : items.length === 0 ? (
        <div className="text-xs text-token-muted py-6 text-center">
          没有可关联的缺陷（仅显示你可见、且尚未追溯到任何产品的缺陷）。
        </div>
      ) : (
        <div className="flex flex-col gap-1">
          {items.map((d) => (
            <div key={d.id} className="flex items-center justify-between gap-2 px-2 py-1.5 rounded-lg border border-token-subtle bg-token-nested">
              <span className="text-sm text-token-primary truncate">
                <span className="text-[10px] text-token-muted mr-1">{d.defectNo}</span>
                {d.title || '(无标题)'}
              </span>
              <button
                onClick={async () => {
                  await traceDefect({ defectId: d.id, productId, requirementId, versionId, featureId });
                  setItems((prev) => prev.filter((x) => x.id !== d.id));
                  onLinked();
                }}
                className="flex items-center gap-1 px-2 py-0.5 rounded-md text-xs text-[color:var(--accent-fg-blue)] border border-cyan-500/30 hover:bg-cyan-500/10 shrink-0"
              >
                <Link2 size={12} /> 追溯
              </button>
            </div>
          ))}
        </div>
      )}
    </ModalShell>
  );
}
