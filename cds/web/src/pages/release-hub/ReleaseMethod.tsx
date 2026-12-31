/**
 * 「怎么发布」：从仓库里认出能用的办法，让人点一个。
 *
 * 以前加环境固定用仓库里的 cds-release.sh，仓库没有这个文件就永远过不了检查，也不告诉人还有别的办法。
 * 现在先看 main 上真有什么：有项目自己的脚本就先选好；只有 Compose 或静态站时列出来，由人点了才用（CDS 不替人决定部署方式）。
 */
import { useEffect, useState } from 'react';
import { apiRequest } from '@/lib/api';
import type { ReleaseStrategy, ReleaseStrategyDiscovery } from '@/pages/release-center/types';
import { DEFAULT_RELEASE_SCRIPT_FILE } from '../../../../src/domain/release-script-contract';
import { TXT } from './dialogKit';

export interface MethodOption { strategy: ReleaseStrategy; title: string; detail: string; auto: boolean }

/** 认出来的才列；「仓库里没有、要自己补」的不混进来充数 */
export function methodOptions(found: ReleaseStrategyDiscovery): MethodOption[] {
  return found.candidates.filter((c) => c.confidence !== 'manual').map(({ mode, strategy: s }) => ({
    strategy: s, auto: mode === 'project-script' || mode === 'existing-script',
    title: mode === 'project-script' ? '跑仓库里的发布脚本' : mode === 'existing-script' ? '跑仓库里已有的脚本' : mode === 'generated-compose' ? '用 Docker Compose 更新' : '构建后当静态网站发布',
    detail: mode === 'project-script' ? s.scriptFile || DEFAULT_RELEASE_SCRIPT_FILE : mode === 'existing-script' ? s.command || '' : mode === 'generated-compose' ? s.composeFile || '' : `${s.buildCommand} → ${s.artifactDirectory}`,
  }));
}

export function ReleaseMethod({ projectId, branch, value, onChange }: { projectId: string; branch: string; value?: ReleaseStrategy; onChange: (strategy: ReleaseStrategy | undefined) => void }): JSX.Element {
  const [found, setFound] = useState<ReleaseStrategyDiscovery | null>(null);
  const [error, setError] = useState('');
  const [file, setFile] = useState('');
  useEffect(() => {
    let alive = true;
    apiRequest<ReleaseStrategyDiscovery>(`/api/releases/projects/${encodeURIComponent(projectId)}/discover`, { method: 'POST', body: {} })
      .then((r) => { if (!alive) return; setFound(r); const first = methodOptions(r)[0]; if (!value && first?.auto) onChange(first.strategy); })
      .catch((err) => { if (alive) setError(err instanceof Error ? err.message : String(err)); });
    return () => { alive = false; };
  }, [projectId]); // eslint-disable-line react-hooks/exhaustive-deps
  const options = found ? methodOptions(found) : [];
  const picked = options.findIndex((o) => JSON.stringify(o.strategy) === JSON.stringify(value));
  /* 脚本不在认得的几个名字里：自己写路径 */
  const own = value?.mode === 'project-script' && picked < 0;
  const row = 'flex min-w-0 cursor-pointer items-start gap-3 px-3.5 py-2.5 max-sm:min-h-[3.25rem] max-sm:py-3';
  return (
    <fieldset className="flex min-w-0 flex-col gap-1.5" data-release-method={value?.mode ?? 'none'}>
      <legend className={`mb-1.5 ${TXT.label}`}>怎么发布</legend>
      {!found && !error ? <p className={`${TXT.meta} text-muted-foreground`}>正在看 {branch} 的仓库里有什么…</p> : (
        <div className="flex min-w-0 flex-col divide-y divide-[hsl(var(--hairline))] rounded-xl border border-[hsl(var(--hairline))]">
          {options.map((o, i) => (
            <label key={o.title} className={row}>
              <input type="radio" name="release-method" className="mt-1 accent-[hsl(var(--primary))]" checked={picked === i} onChange={() => onChange(o.strategy)} data-method={o.strategy.mode} />
              <span className="flex min-w-0 flex-col"><span className={TXT.body}>{o.title}</span><span className={`break-all font-mono text-muted-foreground ${TXT.meta}`}>{o.detail}</span></span>
            </label>
          ))}
          <label className={row}>
            <input type="radio" name="release-method" className="mt-1 accent-[hsl(var(--primary))]" checked={own} onChange={() => onChange({ mode: 'project-script', scriptFile: file.trim() || DEFAULT_RELEASE_SCRIPT_FILE })} data-method="own" />
            <span className="flex min-w-0 flex-1 flex-col gap-1.5"><span className={TXT.body}>{options.length ? '别的脚本' : '自己写一个发布脚本'}</span>
              {own ? <>
                <input className="h-9 w-full rounded-md border border-input bg-background px-3 text-sm cds-ident max-sm:h-[3.25rem] max-sm:text-[1.1765rem]" aria-label="脚本在仓库里的路径" value={file || value.scriptFile || ''} autoCapitalize="none" spellCheck={false}
                  onChange={(e) => { setFile(e.target.value); onChange({ mode: 'project-script', scriptFile: e.target.value }); }} />
                <span className={`${TXT.meta} text-muted-foreground`}>脚本要先提交到仓库。发布时 CDS 会带上版本号，在服务器上执行它。</span>
              </> : null}
            </span>
          </label>
        </div>
      )}
      {error ? <p className={`${TXT.meta} text-warn`}>没认出来（{error}），可以自己写脚本路径。</p> : null}
    </fieldset>
  );
}
