import { Component, lazy, Suspense, useContext, useEffect, useRef, useState, type ReactNode } from 'react';
import { Activity, ChartNoAxesCombined, Cpu, Gauge, RefreshCw, ScrollText, Server, X } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { Tabs, TabsContent, TabsList, TabsTrigger } from '@/components/ui/tabs';
import { observeBrowserFailure } from '@/lib/healing-observations';
import { consoleAccountIdentity } from '@/lib/consoleIdentity';
import { ConsoleAuthContext } from '@/lib/consoleAuthContext';
import type { OpsEvents, OpsPeriod, OpsTrend } from '../../../../src/shared/ops-history';
import { historyBase, useOpsRead, type PerfHealth } from './useMonitoringData';
import { OpsLiveStatus } from './OpsLiveStatus';
import { Snapshot } from './OpsSnapshot';
import type { Metric } from './metrics';
import './operations.css';

const Overview = lazy(() => import('./OpsOverview'));
const Evidence = lazy(() => import('./OpsEvidence'));
const Hotspots = lazy(() => import('./OperationHotspots'));
const Nodes = lazy(() => import('./NodeActivity'));
const Logs = lazy(() => import('./LogCenter'));
export interface OpsTab {
  value: string;
  label: string;
  icon?: ReactNode;
  content: ReactNode;
}

export interface MonitoringDialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  projectId?: string;
  projectName?: string;
  takeHealth?: (signal:AbortSignal) => Promise<PerfHealth> | undefined;
  /**
   * 项目级运维操作页签（清理 / 请求观测 / 访问痕迹 等）。由项目页拆成多个页签传入，
   * 与内置的 性能/执行器/活动 并列，统一在一个「运维」侧抽屉里（2026-06-22 用户：
   * 运维面板用抽屉、运维操作拆多个页签）。
   */
  opsTabs?: OpsTab[];
}

const builtIns = [
  ['performance','性能',Gauge], ['hotspots','资源热点',Cpu], ['evidence','优化验证',ChartNoAxesCombined],
  ['executors','执行器',Server], ['activity','活动',Activity], ['logs','日志中心',ScrollText],
] as const;

class PanelGuard extends Component<{children:ReactNode; fallback?:ReactNode},{failed:boolean}> {
  state = {failed:false};
  static getDerivedStateFromError() { return {failed:true}; }
  componentDidCatch(error: unknown) {
    // Local boundaries also need to reach the opt-in, deduplicated failure collector.
    observeBrowserFailure('render', error);
  }
  render() {
    if (!this.state.failed) return this.props.children;
    return this.props.fallback ?? <p role="alert">此页未能加载。可查看其他页签，或刷新浏览器获取最新版本。</p>;
  }
}

export function MonitoringDialog(props: MonitoringDialogProps): JSX.Element {
  const { status } = useContext(ConsoleAuthContext);
  if (!props.open) return <></>;
  const user = status?.user;
  const owner = user?.isSystemOwner === true && user.authProvider !== 'sso';
  return <Workspace key={JSON.stringify([props.projectId,consoleAccountIdentity(status),user?.authProvider,owner,!!props.takeHealth])} {...props} owner={owner}/>;
}

function Workspace({onOpenChange,projectId,projectName,owner,takeHealth,opsTabs = []}: MonitoringDialogProps & {owner:boolean}) {
  const { status } = useContext(ConsoleAuthContext);
  const [tab,setTab] = useState('performance');
  const [refresh,setRefresh] = useState(0);
  const [period,setPeriod] = useState<OpsPeriod>('1h');
  const [update,setUpdate] = useState<string>();
  const area = useRef<HTMLDivElement>(null);
  const close = useRef<HTMLButtonElement>(null);
  const show = (key:string) => { setTab(key); area.current?.scrollTo(0,0); };
  const verify = (id?:string) => { setUpdate(id); show('evidence'); };
  const visible = builtIns.filter(([key]) => key !== 'evidence' || owner);
  const slots = [...visible.map(([value,label,Icon]) => ({value,label,icon:<Icon size={16}/>})),...opsTabs];
  const action = opsTabs.find(t => t.value === tab);
  const onClose = useRef(onOpenChange);
  onClose.current = onOpenChange;
  useEffect(() => {
    const previous = document.activeElement;
    close.current?.focus({preventScroll:true});
    const key = (e:KeyboardEvent) => { if (e.key === 'Escape' && !e.defaultPrevented) onClose.current(false); };
    window.addEventListener('keydown',key);
    return () => {
      window.removeEventListener('keydown',key);
      if (previous instanceof HTMLElement && previous.isConnected) previous.focus({preventScroll:true});
    };
  },[]);
  return <div className="fixed inset-0 z-[100] flex ops-root" role="dialog" aria-modal="true" aria-label="运维面板">
    <div className="cds-drawer-anim flex min-h-0 w-full flex-col">
      <header className="ops-top">
        <div className="ops-title"><span><Activity size={19}/></span><strong>运维</strong>
          <span className="truncate">{projectName || '全部项目'}</span>
        </div>
        <div className="flex shrink-0 items-center gap-2">
          {status?.improvementAccess && <Button asChild variant="outline" size="sm">
            <a href="/perf" aria-label="持续优化" title="持续优化"><ChartNoAxesCombined/><span className="hidden sm:inline">持续优化</span></a>
          </Button>}
          {!action && tab !== 'logs' && <Button variant="outline" size="sm" onClick={() => setRefresh(n => n+1)}>
            <RefreshCw/>刷新</Button>}
          <Button ref={close} variant="ghost" size="icon" onClick={() => onOpenChange(false)} aria-label="关闭"><X/></Button>
        </div>
      </header>
      <Tabs value={tab} onValueChange={show} activationMode="manual" className="flex min-h-0 flex-1 flex-col">
        <TabsList aria-label="运维导航" className="ops-menu">
          {slots.map(t => <TabsTrigger key={t.value} value={t.value}
            onFocus={e=>e.currentTarget.scrollIntoView({block:'nearest',inline:'nearest'})}>
            {t.icon}{t.label}</TabsTrigger>)}
        </TabsList>
        <div ref={area} className="min-h-0 flex-1 overflow-y-auto" style={{overscrollBehavior:'contain'}}>
          <div className="ops-body">
            <TabsContent value={tab} key={tab}>
              <PanelGuard><Suspense fallback={<div className="ops-pending" role="status">正在读取{slots.find(t=>t.value===tab)?.label}…</div>}>
                {tab === 'performance' && <Performance {...{takeHealth,refresh,period,setPeriod,owner,projectId,show,verify}}/>}
                {tab === 'hotspots' && <Hotspots {...{projectId,refresh}}/>}
                {tab === 'evidence' && owner && <Evidence {...{refresh,projectId,update}} initialPeriod={period}/>}
                {(tab === 'executors' || tab === 'activity') && <Nodes {...{tab,projectId,refresh}}/>}
                {tab === 'logs' && <Logs {...{projectId,refresh}}/>}
                {action && <section className="ops-secondary"><h2>{action.label}</h2>{action.content}</section>}
              </Suspense></PanelGuard>
            </TabsContent>
          </div>
        </div>
      </Tabs>
    </div>
  </div>;
}

// Keep the live read and its renderer independent of every secondary chunk.
// Start the two history reads in parallel, only while the owner has this tab open.
function Performance({takeHealth,refresh,period,setPeriod,owner,projectId,show,verify}:{
  takeHealth?: MonitoringDialogProps['takeHealth'];
  refresh:number; period:OpsPeriod; owner:boolean; projectId?:string;
  setPeriod:(period:OpsPeriod)=>void; show:(tab:string)=>void; verify:(id?:string)=>void;
}) {
  const live=useOpsRead<PerfHealth>('/api/cds-system/perf-health',refresh,15_000,takeHealth);
  const trend=useOpsRead<OpsTrend>(owner?historyBase+'trend?period='+period:undefined,refresh,30000);
  const list=useOpsRead<OpsEvents>(owner?historyBase+'events?period='+period:undefined,refresh,30000);
  const [metric,select]=useState<Metric>('load');
  const data=live?.value;
  const liveStatus = <OpsLiveStatus data={data} show={show}/>;
  return <div className="ops-overview">
    <div className="ops-heading"><h2>运行概览</h2><span className="ops-mute">全站主机
      {data && ' · '+new Date(data.generatedAt).toLocaleTimeString('zh-CN',{hour12:false})+' 更新'}</span>
    </div>
    {live?.issue && <p role="alert">{live.issue}{data?'，以下为上次采样':''}</p>}
    {data?<Snapshot live={data} trend={trend?.value} metric={metric} select={select}/>:
      !live?.issue && <div className="ops-pending" role="status">正在读取实时负载…</div>}
    <PanelGuard fallback={<>{liveStatus}<p role="alert">历史与操作未能加载，请刷新浏览器重试。</p></>}>
      <Suspense fallback={<>{liveStatus}<div className="ops-pending" role="status">正在读取历史与操作…</div></>}>
        <Overview {...{liveStatus,live,trend,list,metric,period,setPeriod,owner,projectId,show,verify}}/>
      </Suspense>
    </PanelGuard>
  </div>;
}
