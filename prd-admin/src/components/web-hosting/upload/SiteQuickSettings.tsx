import { useEffect, useId, useState, type ReactNode } from 'react';
import { Switch } from '@/components/design/Switch';
import { getSiteAskConfig, setSiteCommentsEnabled, updateSite, updateSiteAskConfig, type HostedSite, type SiteAskConfig } from '@/services/real/webPages';
import { isAskSupported } from '../askAvailability';

type SitePatch = Parameters<typeof updateSite>[1];
const splitTags = (value: string) => [...new Set(value.split(/[,，]/).map((tag) => tag.trim()).filter(Boolean))];

/** 标题就地改：失焦或回车保存，空标题和没改过都不提交。 */
export function SiteTitleField({ site, onChange }: { site: HostedSite; onChange: (site: HostedSite) => void }) {
  const [value, setValue] = useState(site.title);
  const [error, setError] = useState('');
  useEffect(() => { setValue(site.title); }, [site.title]);
  const save = async () => {
    const title = value.trim();
    if (!title) { setValue(site.title); return; }
    if (title === site.title) return;
    const res = await updateSite(site.id, { title });
    if (!res.success) { setError(res.error?.message || '标题没有保存，请再试一次'); return; }
    setError('');
    onChange(res.data);
  };
  return (
    <div>
      <input
        aria-label="标题"
        value={value}
        maxLength={200}
        onChange={(event) => setValue(event.target.value)}
        onBlur={() => { void save(); }}
        onKeyDown={(event) => { if (event.key === 'Enter' && !event.nativeEvent.isComposing) event.currentTarget.blur(); }}
        className="-mx-2 h-9 w-[calc(100%+16px)] rounded-[8px] border-0 bg-transparent px-2 text-[18px] font-semibold text-token-primary outline-none hover-bg-soft focus:bg-token-nested"
      />
      {error && <p role="alert" className="text-[12px]" style={{ color: 'var(--semantic-danger-text)' }}>{error}</p>}
    </div>
  );
}

/** 每一项改了就存，不用再找「保存」；存不上就退回原值并说明。 */
export function SiteQuickSettings({ site, folders, inTeam, onChange }: {
  site: HostedSite;
  folders: string[];
  /** 团队空间的分组在列表里调，这里不显示 */
  inTeam: boolean;
  onChange: (site: HostedSite) => void;
}) {
  const askSupported = isAskSupported(site);
  const [ask, setAsk] = useState<SiteAskConfig | null>(null);
  const [busy, setBusy] = useState('');
  const [error, setError] = useState('');
  const [description, setDescription] = useState(site.description ?? '');
  const [tags, setTags] = useState(site.tags.join('，'));
  const commentsOn = site.commentsEnabled !== false;

  useEffect(() => {
    if (!askSupported) return;
    let alive = true;
    void getSiteAskConfig(site.id).then((res) => {
      if (!alive) return;
      if (res.success) setAsk(res.data);
      else setError(res.error?.message || '暂时读不到提问设置');
    });
    return () => { alive = false; };
  }, [askSupported, site.id]);

  const run = async (key: string, task: () => Promise<{ success: boolean; error?: { message?: string } | null }>) => {
    setBusy(key);
    setError('');
    try {
      const res = await task();
      if (!res.success) setError(res.error?.message || '没有保存，请再试一次');
      return res.success;
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : '没有保存，请再试一次');
      return false;
    } finally {
      setBusy('');
    }
  };
  const patchSite = (key: string, patch: SitePatch) => run(key, async () => {
    const res = await updateSite(site.id, patch);
    if (res.success) onChange(res.data);
    return res;
  });
  const patchAsk = (key: string, patch: { enabled?: boolean; aiReplyEnabled?: boolean }) => ask && run(key, async () => {
    const res = await updateSiteAskConfig(site.id, { ...patch, welcome: ask.welcome ?? null, allowAnonymous: ask.allowAnonymous, dailyLimit: ask.dailyLimit });
    if (res.success) setAsk(res.data);
    return res;
  });
  const toggle = (key: string, label: string, hint: string, checked: boolean, change: (next: boolean) => void, disabled = false) => (
    <Row label={label} hint={hint}>
      <Switch checked={checked} disabled={disabled || busy === key} ariaLabel={label} onCheckedChange={change} />
    </Row>
  );

  return (
    <div className="flex flex-col">
      {askSupported && toggle('ask', '访客可以提问', 'AI 按这个网页的内容回答', ask?.enabled ?? false, (enabled) => { void patchAsk('ask', { enabled }); }, !ask)}
      {toggle('comments', '访客可以留言', '', commentsOn, (enabled) => {
        void run('comments', async () => {
          const res = await setSiteCommentsEnabled(site.id, enabled);
          if (res.success) onChange({ ...site, commentsEnabled: res.data.commentsEnabled });
          return res;
        });
      })}
      {askSupported && commentsOn && toggle('reply', 'AI 先帮我回留言', '和提问共用每天的额度', ask?.aiReplyEnabled ?? false, (aiReplyEnabled) => { void patchAsk('reply', { aiReplyEnabled }); }, !ask)}
      {!site.wrappedAssetType && toggle('version', '访客能看旧版本', '每次更新都会留着上一版', site.showVersionHistory === true, (showVersionHistory) => { void patchSite('version', { showVersionHistory }); })}
      {!inTeam && !site.sharedTeamIds?.length && (
        <Row label="分组">
          <FolderField value={site.folder ?? ''} folders={folders} disabled={busy === 'folder'} onSave={(folder) => { void patchSite('folder', { folder }); }} />
        </Row>
      )}
      <Row label="标签">
        <input aria-label="标签" value={tags} placeholder="用逗号分开" onChange={(event) => setTags(event.target.value)}
          onBlur={() => { const next = splitTags(tags); if (next.join('，') !== site.tags.join('，')) void patchSite('tags', { tags: next }); }}
          className="toolbar-fill h-[34px] w-[200px] max-w-[60%] px-3 text-[13px] text-token-primary" />
      </Row>
      <Row label="描述">
        <input aria-label="描述" value={description} placeholder="一句话介绍" maxLength={500} onChange={(event) => setDescription(event.target.value)}
          onBlur={() => { if (description.trim() !== (site.description ?? '')) void patchSite('description', { description: description.trim() }); }}
          className="toolbar-fill h-[34px] w-[200px] max-w-[60%] px-3 text-[13px] text-token-primary" />
      </Row>
      {error && <p role="alert" className="mt-1 text-[12px]" style={{ color: 'var(--semantic-danger-text)' }}>{error}</p>}
    </div>
  );
}

function Row({ label, hint, children }: { label: string; hint?: string; children: ReactNode }) {
  return (
    <div className="flex min-h-[46px] items-center justify-between gap-3">
      <div className="min-w-0">
        <div className="text-[14px] text-token-primary">{label}</div>
        {hint && <div className="text-[12px] text-token-muted">{hint}</div>}
      </div>
      {children}
    </div>
  );
}

/** 从已有分组里选，也能直接写一个新名字；不用系统弹窗来要名字。 */
function FolderField({ value, folders, disabled, onSave }: { value: string; folders: string[]; disabled: boolean; onSave: (folder: string) => void }) {
  const id = useId();
  const [draft, setDraft] = useState(value);
  useEffect(() => { setDraft(value); }, [value]);
  return (
    <>
      <input aria-label="分组" list={id} value={draft} placeholder="未分组" disabled={disabled} maxLength={80}
        onChange={(event) => setDraft(event.target.value)}
        onBlur={() => { if (draft.trim() !== value) onSave(draft.trim()); }}
        className="toolbar-fill h-[34px] w-[200px] max-w-[60%] px-3 text-[13px] text-token-primary" />
      <datalist id={id}>{folders.map((folder) => <option key={folder} value={folder} />)}</datalist>
    </>
  );
}
