/**
 * 发布前先看这次会上线什么：相对线上那一版，会带上哪些提交、改到哪些地方、新增哪些数据库脚本、哪些配置文件变了。
 * 数据来自 GET /api/releases/targets/:id/preview?commit=，只读本地 Git，不连目标机器，所以选版本时就能算，不用等检查。
 */
import { useEffect, useState } from 'react';
import { Database, FileDiff, GitCommit, Settings2 } from 'lucide-react';
import { apiRequest } from '@/lib/api';
import { Chip } from './shared';

export interface ReleasePreview {
  fromCommit: string;
  toCommit: string;
  same?: boolean;
  /** 所选版本比线上旧：这是回到旧版，commits 是会被撤回的那些 */
  backwards?: boolean;
  /** 两版分属不同的分支：线上那版有些提交不在所选版本里 */
  diverged?: boolean;
  comparedAt?: string;
  commits: Array<{ sha: string; subject: string; author: string; at: string }>;
  files: Array<{ path: string; kind: 'added' | 'modified' | 'deleted'; area: string }>;
  migrations: Array<{ name: string; effect: string; blocking: boolean }>;
  config: Array<{ key: string; change: 'added' | 'modified' | 'removed'; note: string }>;
  truncated?: boolean;
  /** 算不出来时的原因（例如线上那一版不在本地仓库里） */
  unavailableReason?: string;
}

const KIND_LABEL = { added: '新增', modified: '修改', deleted: '删除', removed: '删除' } as const;

function Group({ icon, title, count, empty, children }: { icon: JSX.Element; title: string; count: number; empty: string; children: React.ReactNode }): JSX.Element {
  return (
    <section aria-label={title} className="min-w-0">
      <h3 className="mb-1.5 flex items-center gap-1.5 text-xs font-semibold">{icon}{title}<span className="font-normal text-muted-foreground">{count}</span></h3>
      {count === 0 ? <p className="text-xs text-muted-foreground">{empty}</p> : children}
    </section>
  );
}

export function ReleasePreviewCard({ targetId, targetName, onlineCommit, commit }: {
  targetId: string;
  targetName: string;
  /** 要发的那一版（完整提交号） */
  commit: string;
  onlineCommit?: string;
}): JSX.Element | null {
  const [state, setState] = useState<{ key: string; data?: ReleasePreview; error?: string } | null>(null);
  const [attempt, setAttempt] = useState(0);
  const key = `${targetId}:${commit}:${attempt}`;

  useEffect(() => {
    if (!targetId || !commit) return undefined;
    let alive = true;
    setState({ key });
    apiRequest<ReleasePreview>(`/api/releases/targets/${encodeURIComponent(targetId)}/preview?${new URLSearchParams({ commit })}`)
      .then((data) => { if (alive) setState({ key, data }); })
      .catch((err) => { if (alive) setState({ key, error: err instanceof Error ? err.message : String(err) }); });
    return () => { alive = false; };
  }, [key, targetId, commit]);

  if (!targetId || !commit) return null;
  const answer = state?.key === key ? state.data : undefined;
  const data = answer?.unavailableReason ? undefined : answer;
  const error = state?.key === key ? state.error ?? answer?.unavailableReason : undefined;
  const byArea = new Map<string, ReleasePreview['files']>();
  for (const file of data?.files ?? []) byArea.set(file.area, [...(byArea.get(file.area) ?? []), file]);

  return (
    <section aria-label="这次会上线什么" data-release-preview={data ? 'ready' : error ? 'error' : 'loading'}
      data-preview-to={(data?.toCommit || commit).slice(0, 7) || undefined}
      className="cds-surface-raised cds-hairline flex min-h-0 flex-col overflow-hidden rounded-[0.875rem] border">
      <div className="flex shrink-0 flex-wrap items-center justify-between gap-2 border-b border-[hsl(var(--hairline)/0.6)] px-3.5 py-2.5">
        <span className="flex min-w-0 items-baseline gap-2">
          <span className="text-sm font-semibold">这次会上线什么</span>
          <span className="truncate cds-ident text-[0.6875rem] text-muted-foreground">
            {targetName}：{(data?.fromCommit || onlineCommit || '').slice(0, 7) || '未发布过'} → {(data?.toCommit || commit).slice(0, 7)}
          </span>
        </span>
        {data && !data.same ? (
          <span className="flex flex-wrap gap-1.5">
            <Chip tone={data.backwards ? 'warn' : 'muted'}>{data.backwards ? `撤回 ${data.commits.length} 个提交` : `${data.commits.length} 个提交`}</Chip>
            {data.migrations.length ? <Chip tone={data.migrations.some((m) => m.blocking) ? 'bad' : 'warn'}>{data.migrations.length} 个数据库变更</Chip> : null}
            {data.config.length ? <Chip tone="warn">{data.config.length} 项配置</Chip> : null}
          </span>
        ) : null}
      </div>
      <div className="min-h-0 flex-1 overflow-y-auto px-3.5 py-3">
        {error ? <p role="alert" className="flex flex-wrap items-center gap-2 text-xs text-warn">暂时算不出这次的变化：{error}。仍可以做发布前检查和发布，它们不依赖这一块。<button type="button" data-action="retry-preview" onClick={() => setAttempt((n) => n + 1)} className="min-h-7 rounded-md border border-[hsl(var(--hairline))] px-2.5 text-foreground hover:bg-[hsl(var(--surface-sunken))]">重试</button></p>
          : !data ? <p className="text-xs text-muted-foreground">正在比较线上版本和所选版本…</p>
          : data.same ? <p className="text-xs text-ok">所选版本就是线上那一版，发布不会带来代码变化。</p>
          : (<>
            {data.backwards ? <p className="mb-3 rounded-md border border-warn/30 bg-warn-soft px-3 py-2 text-xs text-warn">所选版本比线上旧，这是回到旧版：下面这些提交会从这个环境撤下。</p> : null}
            {data.diverged ? <p className="mb-3 rounded-md border border-warn/30 bg-warn-soft px-3 py-2 text-xs text-warn">线上那一版和所选版本不在一条线上：线上有的提交，所选版本里不一定有。</p> : null}
            <div className="grid gap-x-6 gap-y-4 lg:grid-cols-2">
              <Group icon={<GitCommit className="h-3.5 w-3.5 text-muted-foreground" />} title="提交" count={data.commits.length} empty="没有新提交">
                <ol className="flex flex-col gap-1">
                  {data.commits.map((c) => (
                    <li key={c.sha} className="flex min-w-0 gap-2 text-xs">
                      <span className="shrink-0 cds-ident text-muted-foreground">{c.sha.slice(0, 7)}</span>
                      <span className="min-w-0 break-words">{c.subject}<span className="text-muted-foreground"> · {c.author}</span></span>
                    </li>
                  ))}
                </ol>
              </Group>
              <Group icon={<FileDiff className="h-3.5 w-3.5 text-muted-foreground" />} title="改动的文件" count={data.files.length} empty="没有文件变化">
                <div className="flex flex-col gap-1.5">
                  {[...byArea].map(([area, files]) => (
                    <div key={area} className="min-w-0">
                      <p className="text-[0.6875rem] text-muted-foreground">{area} · {files.length}</p>
                      <ul className="flex flex-col">
                        {files.map((f) => (
                          <li key={f.path} className="flex min-w-0 gap-2 cds-ident text-[0.6875rem]">
                            <span className={`shrink-0 ${f.kind === 'added' ? 'text-ok' : f.kind === 'deleted' ? 'text-bad' : 'text-warn'}`}>{KIND_LABEL[f.kind]}</span>
                            <span className="min-w-0 truncate" title={f.path}>{f.path}</span>
                          </li>
                        ))}
                      </ul>
                    </div>
                  ))}
                  {data.truncated ? <p className="text-[0.6875rem] text-muted-foreground">内容太多，这里只列出一部分。</p> : null}
                </div>
              </Group>
              <Group icon={<Database className="h-3.5 w-3.5 text-muted-foreground" />} title="数据库变更" count={data.migrations.length} empty="没有数据库脚本变化">
                <ul className="flex flex-col gap-1">
                  {data.migrations.map((m) => (
                    <li key={m.name} className="min-w-0 text-xs">
                      <span className={`block break-all cds-ident ${m.blocking ? 'text-bad' : ''}`}>{m.name}</span>
                      <span className="block text-muted-foreground">{m.effect}{m.blocking ? ' · 会拦住发布' : ''}</span>
                    </li>
                  ))}
                </ul>
              </Group>
              <Group icon={<Settings2 className="h-3.5 w-3.5 text-muted-foreground" />} title="配置" count={data.config.length} empty="配置没有变化">
                <ul className="flex flex-col gap-1">
                  {data.config.map((c) => (
                    <li key={c.key} className="min-w-0 text-xs">
                      <span className="block break-all cds-ident">{c.key}</span><span className="block text-muted-foreground">{KIND_LABEL[c.change]} · {c.note}</span>
                    </li>
                  ))}
                </ul>
              </Group>
            </div>
          </>
          )}
      </div>
    </section>
  );
}
