import { useCallback, useContext, useEffect, useRef, useState, type FormEvent } from 'react';
import { KeyRound, Loader2, Plus, Save, Trash2 } from 'lucide-react';

import { useProjectSettingsRefresh, useSettingsReadRequest } from '@/components/project/ProjectSettingsRefresh';
import { Button } from '@/components/ui/button';
import { ConfirmAction } from '@/components/ui/confirm-action';
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog';
import { ConsoleAuthContext } from '@/lib/consoleAuthContext';
import { LoadingBlock, Section } from '@/pages/cds-settings/components';
import { CNB_TOKEN, CNB_USERNAME, isCnbRepository, normalizeCnbRepository } from '../../../../src/shared/registry-credentials';

type Credential = { repository: string; repositories: string[]; updatedAt: string; version: string };
type Update = { username: string; token: string; repositories?: string[] };
type Editor = { scope: 'default' | 'repository'; current?: Credential };
type Feedback = { ok: boolean; text: string };
const title = 'CNB 镜像拉取凭据';
const inputClass = 'min-w-0 w-full rounded-md border border-input bg-background px-3 py-2 text-base outline-none focus-visible:ring-2 focus-visible:ring-ring lg:text-sm';
const example = 'docker.cnb.cool/team/app';

export function registryMetadata({ repository, repositories, updatedAt, version }: Credential): Credential {
  if (!Array.isArray(repositories) || !repositories.every(isCnbRepository)
    || (repository === '' ? !repositories.length : !isCnbRepository(repository) || repositories.length > 0)
    || !version || !Number.isFinite(Date.parse(updatedAt))) throw new Error();
  return { repository, repositories, updatedAt, version };
}

export function isVersionedCnbImage(value: string): boolean {
  const repository = normalizeCnbRepository(value);
  return Boolean(repository && repository !== value);
}

export function registryScope(scope: Editor['scope'], value: string) {
  const list = value.split(/\r?\n/).map(line => line.trim()).filter(Boolean);
  if (!list.length || !list.every(isCnbRepository)) return null;
  if (scope === 'repository') return list.length === 1 ? { repository: list[0] } : null;
  return { repository: '', repositories: [...new Set(list)] };
}

export function removalImpact(repository: string, defaults?: Credential): string {
  if (!repository) return '清单中没有专用凭据的仓库将失去默认凭据，后续拉取私有镜像可能失败。仓库专用凭据不受影响。';
  return defaults?.repositories.includes(repository)
    ? '该仓库在默认清单中，下次拉取将改用项目默认凭据。'
    : '该仓库没有可用的项目默认凭据，下次拉取私有镜像可能失败。';
}

// 只展示固定文案。即使代理返回上游响应，也不把账号或令牌带到页面。
export function registryIssue(code: unknown): string {
  switch (code) {
    case 'registry_denied': return '仓库拒绝访问，请核对用户名、令牌和镜像读取权限。';
    case 'registry_missing': return '未找到镜像，请核对仓库路径和镜像版本。';
    case 'registry_invalid_input': return '输入格式有误，请检查仓库路径和填写的内容。';
    case 'registry_unbound': return '此仓库尚未关联凭据，请将它加入默认清单或添加专用凭据。';
    case 'registry_scope_denied': return '此镜像不在项目授权范围内，请核对仓库路径和默认清单。';
    case 'registry_owner_required': return '当前身份无法管理此项目的凭据，请使用系统所有者账号重新登录。';
    case 'registry_read_only': return '预览实例或只读项目无法管理凭据，请回到原项目操作。';
    case 'project_not_found': return '未找到项目，请刷新项目列表后重试。';
    case 'registry_unavailable': return '暂时无法访问镜像服务，请检查服务状态后重试。';
    default: return '未能确认镜像的读取权限，请稍后重新测试。';
  }
}

// 仅直连当前控制台，禁止 /_cds/ 预览转发、重定向与重试，不让响应进入通用诊断日志。
export async function requestRegistry<T>(path: string, signal: AbortSignal, method: 'GET' | 'PUT' | 'DELETE' | 'POST' = 'GET', body?: unknown): Promise<T> {
  const response = await fetch(path, {
    method, mode: 'same-origin', cache: 'no-store', redirect: 'error',
    signal: AbortSignal.any ? AbortSignal.any([signal, AbortSignal.timeout(20_000)]) : signal,
    headers: method === 'GET' ? {} : { 'Content-Type': 'application/json', 'X-CDS-Human-Action': 'manage-registry-credentials' },
    body: JSON.stringify(body),
  });
  const data = await response.json();
  if (!response.ok) {
    const code = data?.code ?? ([401, 403].includes(response.status) ? 'registry_owner_required' : undefined);
    throw new RegistryError(code);
  }
  return data;
}

class RegistryError extends Error {
  constructor(readonly code: unknown) { super(); }
}

function accessIssue(code: unknown): string {
  return code === 'registry_owner_required' || code === 'registry_read_only' || code === 'project_not_found'
    ? registryIssue(code) : '';
}

export function RegistryCredentialsSection({ projectId }: { projectId: string }): JSX.Element | null {
  const { status, pending } = useContext(ConsoleAuthContext);
  if (pending) return null;
  if (status?.approvalCapabilities?.operator !== true) {
    return <p className="mt-5 border-t border-border pt-5 text-sm text-muted-foreground">仅已登录的系统所有者可管理本项目的{title}。</p>;
  }
  return <RegistryManager key={JSON.stringify([projectId, status.user?.id])} projectId={projectId} />;
}

function RegistryManager({ projectId }: { projectId: string }): JSX.Element {
  const endpoint = `/api/projects/${encodeURIComponent(projectId)}/registry-credentials`;
  const [entries, setEntries] = useState<Credential[] | null>(null);
  const [readError, setReadError] = useState('');
  const [editor, setEditor] = useState<Editor | null>(null);
  const [issue, setIssue] = useState('');
  const [busy, setBusy] = useState<'save' | 'delete' | 'check' | null>(null);
  const [notice, setNotice] = useState('');
  const [image, setImage] = useState('');
  const [result, setResult] = useState<Feedback | null>(null);
  const beginRead = useSettingsReadRequest();
  const beginAction = useSettingsReadRequest();
  const defaults = entries?.find(row => !row.repository);

  const load = useCallback(async () => {
    const signal = beginRead();
    setReadError('');
    setNotice('');
    setResult(null);
    try {
      const data = await requestRegistry<{ credentials: Credential[] }>(endpoint, signal);
      if (!signal.aborted) setEntries(data.credentials.map(registryMetadata));
    } catch (err) {
      if (signal.aborted) return;
      setEntries(null);
      setReadError((err instanceof RegistryError && accessIssue(err.code)) || '无法读取本项目的凭据，请检查凭据存储是否可用后重试。');
    }
  }, [beginRead, endpoint]);
  useEffect(() => { void load(); }, [load]);
  useProjectSettingsRefresh(async () => { if (!busy && !editor) await load(); });

  function edit(next: Editor | null) {
    beginRead.cancel();
    setNotice('');
    setIssue('');
    setEditor(next);
  }

  async function change(repository: string, input?: Update) {
    if (busy || !entries) return;
    beginRead.cancel();
    const signal = beginAction();
    setBusy(input ? 'save' : 'delete');
    setIssue('');
    setNotice('');
    setResult(null);
    try {
      const rest = entries.filter(row => row.repository !== repository);
      if (input) {
        const { credential } = await requestRegistry<{ credential: Credential }>(endpoint, signal, 'PUT', { repository, ...input });
        if (signal.aborted) return;
        if (credential?.repository !== repository) throw new Error();
        setEntries([registryMetadata(credential), ...rest]);
        setEditor(null);
        setNotice('凭据已保存。可在下方测试镜像读取权限。');
      } else {
        const data = await requestRegistry<{ removed: boolean }>(endpoint, signal, 'DELETE', { repository });
        if (signal.aborted) return;
        if (typeof data.removed !== 'boolean') throw new Error();
        setEntries(rest);
        setNotice(data.removed ? `凭据已删除。${removalImpact(repository, defaults)}` : '此凭据已不存在，请重新读取项目设置核对。');
      }
    } catch (err) {
      if (signal.aborted) return;
      const code = err instanceof RegistryError ? err.code : undefined;
      if (input && code === 'registry_invalid_input') {
        setIssue('未保存。请核对仓库路径并重新填写用户名和令牌。');
      } else {
        setEditor(null);
        setEntries(null);
        setReadError(accessIssue(code) || `${input ? '保存' : '删除'}结果尚未确认，请先重新读取凭据，核对更新时间后再操作。`);
      }
    } finally {
      if (!signal.aborted) setBusy(null);
    }
  }

  async function check(event: FormEvent) {
    event.preventDefault();
    if (busy) return;
    if (!isVersionedCnbImage(image.trim())) {
      setResult({ ok: false, text: '请填写完整的 CNB 镜像地址，包含标签或 sha256 摘要。' });
      return;
    }
    beginRead.cancel();
    const signal = beginAction();
    setBusy('check');
    setNotice('');
    setResult(null);
    try {
      const data = await requestRegistry<{ ok: boolean; code: string }>(`${endpoint}/check`, signal, 'POST', { image: image.trim() });
      const ok = data.ok === true && data.code === 'registry_ok';
      if (!signal.aborted) setResult({ ok, text: ok ? '本地执行器已成功读取镜像清单。' : registryIssue(data.code) });
    } catch (err) {
      if (signal.aborted) return;
      const code = err instanceof RegistryError ? err.code : undefined;
      if (accessIssue(code)) {
        setEntries(null);
        setReadError(registryIssue(code));
      } else setResult({ ok: false, text: registryIssue(code) });
    } finally {
      if (!signal.aborted) setBusy(null);
    }
  }

  return <div className="mt-5 border-t border-border pt-5">
    <Section title={title} description="本项目从 docker.cnb.cool 拉取镜像时，优先使用仓库专用凭据。项目默认凭据只用于清单内的仓库。"
      actions={entries && <div className="flex flex-wrap gap-2">
        {!defaults && <Button disabled={!!busy} onClick={() => edit({ scope: 'default' })}><KeyRound />添加默认凭据</Button>}
        <Button variant="outline" disabled={!!busy} onClick={() => edit({ scope: 'repository' })}><Plus />添加仓库专用凭据</Button>
      </div>}>
      {readError ? <div className="flex flex-wrap items-center gap-2">
        <p className="text-sm text-destructive" role="alert">{readError}</p>
        <Button variant="outline" onClick={() => void load()}>重新读取凭据</Button>
      </div> : !entries ? <LoadingBlock label="正在读取镜像拉取凭据" /> : <>
        {!entries.length ? <p className="rounded-md border border-dashed border-border p-4 text-sm text-muted-foreground">尚未配置凭据。多个仓库共用同一令牌时，请添加默认凭据。</p>
          : <ul className="divide-y divide-border rounded-md border border-border">
            {[...entries].sort((a, b) => a.repository.localeCompare(b.repository)).map(row => (
              <li key={row.repository} className="flex min-w-0 flex-col gap-2 px-4 py-3 lg:flex-row lg:items-center lg:justify-between">
                <div className="min-w-0 space-y-1">
                  <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-sm">
                    <strong>{row.repository ? '仓库专用' : '项目默认'}</strong>
                    <time className="text-xs text-muted-foreground" dateTime={row.updatedAt}>更新于 {new Date(row.updatedAt).toLocaleString()}</time>
                  </div>
                  {(row.repository ? [row.repository] : row.repositories).map(repo => <div key={repo} className="break-all text-sm">
                    <code>{repo}</code>
                    {!row.repository && entries.some(other => other.repository === repo) && <span className="ml-2 text-xs text-muted-foreground">使用专用凭据</span>}
                  </div>)}
                </div>
                <div className="flex shrink-0 gap-2">
                  <Button variant="outline" disabled={!!busy} onClick={() => edit({ scope: row.repository ? 'repository' : 'default', current: row })}>更新凭据</Button>
                  <ConfirmAction disabled={!!busy} scopeKey={JSON.stringify([projectId, row.repository, row.version, defaults?.version])}
                    title={row.repository ? '删除仓库专用凭据？' : '删除项目默认凭据？'}
                    description={<span className="break-all">{row.repository && <code className="block">{row.repository}</code>}{removalImpact(row.repository, defaults)}</span>}
                    trigger={<Button variant="ghost" className="text-destructive"><Trash2 />删除</Button>}
                    confirmLabel="确认删除" onConfirm={() => change(row.repository)} />
                </div>
              </li>
            ))}
          </ul>}
        {busy === 'delete' && <p role="status" className="mt-2 flex items-center gap-2 text-sm"><Loader2 className="size-4 animate-spin" />正在删除凭据</p>}
        {notice && <p role="status" className="mt-2 text-sm">{notice}</p>}
        {!!entries.length && <form className="mt-4 space-y-2" onSubmit={check}>
          <label className="block text-sm font-semibold" htmlFor="cnb-check-image">测试镜像读取权限</label>
          <p className="text-sm text-muted-foreground">本地执行器使用已保存的凭据读取镜像清单，最多尝试 15 秒。不会启动部署。</p>
          <div className="flex flex-col gap-2 sm:flex-row">
            <input id="cnb-check-image" className={`${inputClass} font-mono`} autoComplete="off" spellCheck={false} required
              placeholder={`${example}:v1`} disabled={!!busy} value={image} onChange={e => { setImage(e.target.value); setResult(null); }} />
            <Button type="submit" variant="outline" disabled={!!busy}>{busy === 'check' ? <><Loader2 className="animate-spin" />正在读取</> : '测试读取'}</Button>
          </div>
          {result && <p className={result.ok ? 'text-sm text-ok' : 'text-sm text-destructive'} role={result.ok ? 'status' : 'alert'}>{result.text}</p>}
        </form>}
        {editor && <CredentialDialog editor={editor} entries={entries} saving={busy === 'save'} issue={issue} setIssue={setIssue} onSave={change} onClose={() => edit(null)} />}
      </>}
    </Section>
  </div>;
}

function CredentialDialog({ editor, entries, saving, issue, setIssue, onClose, onSave }: {
  editor: Editor;
  entries: Credential[];
  saving: boolean;
  issue: string;
  setIssue: (message: string) => void;
  onClose: () => void;
  onSave: (repository: string, input: Update) => Promise<void>;
}): JSX.Element {
  const username = useRef<HTMLInputElement>(null);
  const token = useRef<HTMLInputElement>(null);
  const { scope, current } = editor;
  const isDefault = scope === 'default';
  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (saving || !username.current || !token.current) return;
    const target = registryScope(scope, String(new FormData(event.currentTarget).get('paths') ?? ''));
    if (!target) return setIssue('请输入完整的 CNB 仓库路径。请去掉协议、标签、摘要和通配符。');
    if (!current && entries.some(row => row.repository === target.repository)) return setIssue('该仓库已有专用凭据。请关闭弹窗，在对应行选择“更新凭据”。');
    if (!CNB_USERNAME.test(username.current.value)) return setIssue('用户名须为 1 至 256 个半角可见字符，不可含空格或冒号。');
    if (!CNB_TOKEN.test(token.current.value)) return setIssue('请填写完整的 CNB 访问令牌，不可含空格或换行。');
    // 凭据不进入 React 状态或具名表单字段。提交后立即清空，关闭时卸载。
    const { repository, repositories } = target;
    void onSave(repository, { repositories, username: username.current.value, token: token.current.value });
    username.current.value = token.current.value = '';
  }

  return <Dialog open onOpenChange={open => { if (!open && !saving) onClose(); }}>
    <DialogContent>
      <DialogHeader>
        <DialogTitle>{current ? '更新' : '添加'}{isDefault ? '项目默认凭据' : '仓库专用凭据'}</DialogTitle>
        <DialogDescription>{isDefault ? '仅清单中的仓库可使用默认凭据。每行填写一个完整路径，不含标签或摘要。'
          : '仅对指定仓库生效，优先于项目默认凭据。请填写完整路径，不含标签或摘要。'}</DialogDescription>
      </DialogHeader>
      <form className="space-y-4 text-sm" autoComplete="off" method="post" onSubmit={submit}>
        <label className="grid min-w-0 gap-1.5">
          {isDefault ? '允许使用的仓库' : '镜像仓库'}
          {isDefault ? <textarea name="paths" className={`${inputClass} resize-y font-mono`} rows={3} required spellCheck={false}
            defaultValue={current?.repositories.join('\n')} placeholder={`${example}\ndocker.cnb.cool/team/api`} disabled={saving} />
            : <input name="paths" className={`${inputClass} font-mono`} required spellCheck={false} readOnly={!!current}
              defaultValue={current?.repository} placeholder={example} disabled={saving} />}
        </label>
        <label className="grid min-w-0 gap-1.5">CNB 用户名
          <input ref={username} className={inputClass} autoComplete="off" required spellCheck={false} autoCapitalize="none" disabled={saving} />
        </label>
        <label className="grid min-w-0 gap-1.5">CNB 访问令牌
          <input ref={token} type="password" className={inputClass} required autoComplete="new-password" disabled={saving} />
        </label>
        <p className="text-sm text-muted-foreground">建议使用仅有镜像读取权限的令牌。保存后不显示用户名或令牌，更新时需重新输入。</p>
        {issue && <p role="alert" className="text-destructive">{issue}</p>}
        <DialogFooter className="gap-y-2">
          <Button type="button" variant="ghost" onClick={onClose} disabled={saving}>取消</Button>
          <Button type="submit" disabled={saving}>{saving ? <><Loader2 className="animate-spin" />正在保存</>
            : <><Save />{current ? '替换凭据' : '保存凭据'}</>}</Button>
        </DialogFooter>
      </form>
    </DialogContent>
  </Dialog>;
}
