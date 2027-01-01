/**
 * 发布中心的第一屏：main 环境 → 正式环境，一个按钮。
 *
 * 打开这一页的人多半只想做一件事：把 main 现在跑着的那一版发到正式环境。所以左边放来源（main 现在哪一版、跑没跑），
 * 右边放去处（正式环境现在哪一版、好不好），中间写差几个提交，底下一句话加一个按钮。
 * 没接上正式环境时右边就是「接上」的入口，不让人先去弄懂环境、矩阵、发布单这些词。
 */
import { useState, type ReactNode } from 'react';
import { Link } from 'react-router-dom';
import { ArrowDown, ArrowRight, ExternalLink, GitBranch, Globe, Plug, Rocket } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { Led } from '@/pages/release-center/shared';
import { Pill } from './dialogKit';
import { PANEL } from './HubParts';
import { actorName, failing, findVersion, HEALTH_LABEL, healthTone, mainCandidate, newerBy, nextStep, productionEnv, relTime, shortSha, type ComposerIntent, type HubData, type HubEnvironment } from './hubModel';

const FIRST = 5;
const MAIN_STATE: Record<string, [('ok' | 'warn' | 'bad' | 'muted'), string]> = {
  running: ['ok', '运行中'], building: ['warn', '正在部署'], starting: ['warn', '正在启动'], restarting: ['warn', '正在重启'], stopping: ['muted', '正在停止'], error: ['bad', '没跑起来'],
};
export const mainState = (status?: string): [('ok' | 'warn' | 'bad' | 'muted'), string] => MAIN_STATE[status ?? ''] ?? ['muted', status ? '没在运行' : '没部署过'];
/** 站点首页：健康检查地址去掉路径 */
export function siteOf(url?: string): string | undefined { try { return url ? new URL(url).origin : undefined; } catch { return undefined; } }

export function MainToProd({ data, bare = false, onRelease, onConnect, onOpenEnv, onOpenOrder }: {
  data: HubData;
  /** 手机首页底部已经固定着主按钮，这里就不再放一个 */
  bare?: boolean;
  onRelease: (intent: ComposerIntent) => void; onConnect: () => void; onOpenEnv: (id: string) => void; onOpenOrder: (id: string) => void;
}): JSX.Element {
  const [all, setAll] = useState(false);
  const now = Date.parse(data.now); const branch = data.project.mainBranch;
  const prod = productionEnv(data); const next = nextStep(data);
  const mainVersion = findVersion(data, data.main?.commit);
  const [mainTone, mainText] = mainState(data.main?.status);
  /* 这次会带上去的提交：只有两头都在主干最近这段里才列得出来 */
  const coming = (() => {
    if (!prod?.commit || !next.commit || !['release', 'retry', 'approve', 'watch'].includes(next.kind)) return [];
    const n = newerBy(data, next.commit, prod.commit) ?? 0;
    const at = data.versions.findIndex((v) => v.sha === next.commit);
    return n > 0 ? data.versions.slice(at, at + n) : [];
  })();
  const health = prod ? healthTone(prod.health.status) : 'muted';
  const site = siteOf(prod?.url);

  return (
    <section aria-label={`${branch} 到正式环境`} className={`${PANEL} flex flex-col p-2`} data-main-to-prod={next.kind}>
      <div className="grid min-w-0 flex-1 md:grid-cols-[minmax(0,1fr)_auto_minmax(0,1fr)] md:items-start">
        <Side icon={<GitBranch />} title={`${branch} 环境`} pill={<Pill tone={mainTone}>{mainText}</Pill>}
          version={mainVersion?.tag ?? (shortSha(data.main?.commit) || '还没有版本')} mono={Boolean(data.main?.commit)}
          line={mainVersion?.subject || (data.main ? '' : `${branch} 部署一次后，这里显示它跑着哪一版`)}
          meta={data.main?.deployedAt ? `${relTime(data.main.deployedAt, now)} 部署` : mainVersion?.at ? `${relTime(mainVersion.at, now)} 提交` : ''}
          link={data.main?.previewUrl && data.main.status === 'running' ? { href: data.main.previewUrl, text: '打开看看' } : undefined} data-side="main" />
        <div className="flex items-center gap-2 px-4 text-xs text-muted-foreground max-md:px-3 md:flex-col md:self-center" aria-hidden>
          <ArrowRight className="h-4 w-4 max-md:hidden" /><ArrowDown className="h-4 w-4 md:hidden" />
          {next.ahead ? <span className="whitespace-nowrap">{next.ahead > 0 ? `差 ${next.ahead} 个提交` : `退回 ${-next.ahead} 个`}</span> : null}
        </div>
        {prod ? (
          <Side icon={<Globe />} title={prod.name === '正式环境' ? '正式环境' : `正式环境 · ${prod.name}`} pill={<Pill tone={health === 'live' ? 'ok' : health}>{HEALTH_LABEL[prod.health.status]}</Pill>}
            version={prod.commit ? findVersion(data, prod.commit)?.tag ?? shortSha(prod.commit) : '还没发过'} mono={Boolean(prod.commit)}
            line={findVersion(data, prod.commit)?.subject || ''}
            meta={prod.commit ? `${relTime(prod.releasedAt, now)} ${actorName(prod.releasedBy)} 发的` : ''}
            link={site ? { href: site, text: '打开网站' } : undefined} more={() => onOpenEnv(prod.id)} data-side="prod" />
        ) : (
          <div className="flex min-w-0 flex-col gap-1 px-3 py-3" data-side="none">
            <span className="flex items-center gap-2 text-xs text-muted-foreground"><Globe className="h-4 w-4" aria-hidden />正式环境</span>
            <h2 className="text-[1.375rem] font-semibold leading-8 tracking-tight max-sm:text-[1.1765rem] max-sm:leading-7">还没接上</h2>
            <span className="text-sm text-muted-foreground">要准备：网站地址，和一台 CDS 能连上的服务器。</span>
          </div>
        )}
      </div>
      {/* 手机上这句话紧挨着底部的主按钮说过一遍，卡片里就不再占一条 */}
      {bare && next.kind === 'release' ? null : <div className="flex min-w-0 flex-wrap items-center justify-between gap-x-4 gap-y-2 rounded-xl bg-[hsl(var(--surface-sunken)/0.7)] py-2 pl-3 pr-2">
        <p className={`min-h-6 min-w-0 flex-1 text-sm ${next.tone === 'bad' ? 'text-bad' : ''}`} data-next-text>{next.text}</p>
        {bare ? null : <NextButton data={data} onRelease={onRelease} onConnect={onConnect} onOpenOrder={onOpenOrder} onOpenEnv={onOpenEnv} />}
      </div>}
      {coming.length ? (
        <div className="flex min-w-0 flex-col px-3 pb-2 pt-3" data-coming={coming.length}>
          <h3 className="pb-1 text-xs font-medium text-muted-foreground">这次会带上去的</h3>
          <ul className="flex min-w-0 flex-col">
            {(all ? coming : coming.slice(0, bare ? 3 : FIRST)).map((v) => (
              <li key={v.sha} className="flex min-w-0 items-baseline gap-3 py-1 text-sm">
                <span className="shrink-0 font-mono text-xs text-muted-foreground">{v.tag ?? v.short}</span>
                <span className="min-w-0 flex-1 truncate">{v.subject}</span>
                <span className="shrink-0 text-xs text-muted-foreground max-sm:hidden">{v.author}</span>
              </li>
            ))}
          </ul>
          {coming.length > (bare ? 3 : FIRST) && !all ? <button type="button" onClick={() => setAll(true)} className="rh-link self-start pt-1 text-xs text-muted-foreground underline-offset-2 hover:underline">还有 {coming.length - (bare ? 3 : FIRST)} 个</button> : null}
        </div>
      ) : null}
    </section>
  );
}

/** 这一步要点的按钮。没有要做的事就不放按钮 */
export function NextButton({ data, wide = false, onRelease, onConnect, onOpenOrder, onOpenEnv }: {
  data: HubData; wide?: boolean; onRelease: (intent: ComposerIntent) => void; onConnect: () => void; onOpenOrder: (id: string) => void; onOpenEnv: (id: string) => void;
}): JSX.Element | null {
  const next = nextStep(data); const prod = productionEnv(data);
  const cls = wide ? 'h-[3.25rem] w-full rounded-xl' : 'h-9 px-4'; const side = wide ? 'h-[3.25rem] rounded-xl' : 'h-9';
  if (next.kind === 'none' || (!prod && next.kind !== 'connect')) return null;
  if (next.kind === 'connect') return <Button className={cls} onClick={onConnect} data-action="connect-prod"><Plug />{next.button}</Button>;
  if (next.kind === 'deploy-main') return <Button className={cls} variant="soft" asChild><Link to={`/branches/${encodeURIComponent(data.project.id)}`} data-action="deploy-main"><GitBranch />{next.button}</Link></Button>;
  if (next.kind === 'watch' || next.kind === 'approve') return <Button className={cls} variant="soft" onClick={() => onOpenOrder(prod!.activity!.orderId)} data-action="watch-release">{next.button}</Button>;
  return (
    <span className={`flex gap-2 ${wide ? '' : 'max-sm:w-full'}`}>
      {next.kind === 'retry' ? <Button variant="soft" className={side} onClick={() => onOpenEnv(prod!.id)} data-action="why-failed">看原因</Button> : null}
      <Button className={cls} onClick={() => onRelease({ commit: next.commit, envIds: [prod!.id] })} data-action="release-main"><Rocket />{next.button}</Button>
    </span>
  );
}

function Side({ icon, title, pill, version, mono, line, meta, link, more, ...rest }: {
  icon: ReactNode; title: string; pill: ReactNode; version: string; mono: boolean; line: string; meta: string; link?: { href: string; text: string }; more?: () => void; 'data-side': string;
}): JSX.Element {
  return (
    <div className="flex min-w-0 flex-col gap-1 px-3 py-3 max-sm:gap-0.5 max-sm:py-2" {...rest}>
      <div className="flex min-w-0 items-center gap-2 text-xs text-muted-foreground [&>svg]:h-4 [&>svg]:w-4 [&>svg]:shrink-0">{icon}<span className="min-w-0 truncate">{title}</span>{pill}</div>
      <h2 className={`truncate text-[1.375rem] font-semibold leading-8 tracking-tight max-sm:text-[1.1765rem] max-sm:leading-7 ${mono ? 'font-mono' : ''}`}>{version}</h2>
      {line ? <span className="line-clamp-2 text-sm max-sm:line-clamp-1">{line}</span> : null}
      <span className="flex min-w-0 flex-wrap items-center gap-x-3 gap-y-1 text-xs text-muted-foreground">
        {meta ? <span>{meta}</span> : null}
        {link ? <a href={link.href} target="_blank" rel="noreferrer" className="rh-link inline-flex items-center gap-1 text-foreground underline-offset-2 hover:underline">{link.text}<ExternalLink className="h-3 w-3" aria-hidden /></a> : null}
        {more ? <button type="button" onClick={more} className="rh-link text-foreground underline-offset-2 hover:underline" data-action="prod-detail">{mono ? '详情与回滚' : '详情'}</button> : null}
      </span>
    </div>
  );
}

const ROWS = 6;
/** 正式环境以外的环境（预发、客户）：一行一个，也能直接发。宽屏在主卡片右边，窄了在下面 */
export function OtherEnvironments({ data, onOpenEnv, onRelease, onAdd, onAll }: {
  data: HubData; onOpenEnv: (id: string) => void; onRelease: (intent: ComposerIntent) => void; onAdd: () => void; onAll: () => void;
}): JSX.Element | null {
  const prod = productionEnv(data); const now = Date.parse(data.now);
  const others = data.environments.filter((e) => e.id !== prod?.id);
  const latest = mainCandidate(data)?.sha;
  const state = (e: HubEnvironment): string => !e.commit ? '还没发过' : e.commit === latest ? `和 ${data.project.mainBranch} 一样` : e.behind ? `差 ${e.behind} 个提交` : '';
  if (!others.length) return null;
  return (
    <section aria-label="其他环境" className={`${PANEL} flex flex-col p-2`} data-other-envs={others.length}>
      <div className="flex min-h-8 items-center justify-between gap-2 pl-3">
        <h2 className="text-sm font-semibold">其他环境</h2>
        <Button variant="ghost" size="sm" onClick={onAdd} data-action="add-env">加环境</Button>
      </div>
      <ul className="grid gap-0.5 md:max-xl:grid-cols-2">
          {others.slice(0, ROWS).map((e) => {
            const busy = e.activity && e.activity.state !== 'scheduled'; const same = Boolean(e.commit) && e.commit === latest;
            return (
              <li key={e.id} className="rh-row flex min-h-[3.125rem] min-w-0 items-center gap-3 py-1.5 pl-3 pr-2" data-other-env={e.id}>
                <span title={HEALTH_LABEL[e.health.status]}><Led tone={healthTone(e.health.status)} /></span>
                <span className="flex min-w-0 flex-1 flex-col">
                  <button type="button" onClick={() => onOpenEnv(e.id)} className="rh-hit min-w-0 truncate text-sm font-medium">{e.name}</button>
                  <span className="truncate text-xs text-muted-foreground">{failing(e) ? <span className="text-bad">上次没发成 · </span> : null}{e.commit ? <><span className="font-mono">{findVersion(data, e.commit)?.tag ?? shortSha(e.commit)}</span> · </> : null}{[state(e), e.releasedAt ? relTime(e.releasedAt, now) : ''].filter(Boolean).join(' · ')}</span>
                </span>
                {same ? null : <Button variant="soft" size="sm" disabled={Boolean(busy) || !latest} onClick={() => onRelease({ commit: latest, envIds: [e.id] })} data-action="release-other">{busy ? '发布中' : '发布'}</Button>}
              </li>
            );
          })}
        </ul>
      {others.length > ROWS ? <button type="button" onClick={onAll} className="rh-link self-start px-3 py-2 text-xs text-muted-foreground hover:text-foreground">看全部 {data.environments.length} 个环境</button> : null}
    </section>
  );
}
