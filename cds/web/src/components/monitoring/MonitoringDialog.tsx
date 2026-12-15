import { Component, lazy, Suspense, useContext, useEffect, useRef, useState, type ReactNode } from 'react';
import { Activity, ChartNoAxesCombined, Cpu, Gauge, RefreshCw, ScrollText, Server, X } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { Tabs, TabsContent, TabsList, TabsTrigger } from '@/components/ui/tabs';
import { ConsoleAuthContext } from '@/lib/consoleAuthContext';
import type { OpsPeriod } from '../../../../src/shared/ops-history';
import { useOpsRead, type PerfHealth } from './useMonitoringData';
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

class PanelGuard extends Component<{children:ReactNode},{failed:boolean}> {
  state = {failed:false};
  static getDerivedStateFromError() { return {failed:true}; }
  render() {
    return this.state.failed ? <p role="alert">此页未能加载。可查看其他页签，或刷新浏览器获取最新版本。</p> : this.props.children;
  }
}

export function MonitoringDialog(props: MonitoringDialogProps): JSX.Element {
  const { status } = useContext(ConsoleAuthContext);
  if (!props.open) return <></>;
  const user = status?.user;
  const owner = user?.isSystemOwner === true && user.authProvider !== 'sso';
  return <Workspace key={JSON.stringify([props.projectId,user?.id,owner])} {...props} owner={owner}/>;
}

function Workspace({onOpenChange,projectId,projectName,owner,opsTabs = []}: MonitoringDialogProps & {owner:boolean}) {
  const [tab,setTab] = useState('performance');
  const [refresh,setRefresh] = useState(0);
  const [period,setPeriod] = useState<OpsPeriod>('1h');
  const [update,setUpdate] = useState<string>();
  const area = useRef<HTMLDivElement>(null);
  const close = useRef<HTMLButtonElement>(null);
  const live = useOpsRead<PerfHealth>(tab === 'performance' ? '/api/cds-system/perf-health' : undefined,refresh);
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
                {tab === 'performance' && <Overview {...{live,refresh,period,setPeriod,owner,projectId,show,verify}}/>}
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
