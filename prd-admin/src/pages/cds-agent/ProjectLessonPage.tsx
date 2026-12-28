import { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { useLocation, useNavigate, useParams } from 'react-router-dom';
import { Button } from '@/components/design/Button';
import { PageHeader } from '@/components/design/PageHeader';
import { EmptyState } from '@/components/design/ListPage';
import { MapSpinner } from '@/components/ui/VideoLoader';
import { useAuthStore } from '@/stores/authStore';
import type { ProjectLesson } from '@/services/real/projectLessons';
import { lessonSource, listenForLesson } from './lessonChannel';
import { useProjectLessons } from './ProjectLessonLinks';

function LessonFrame({ lesson, epoch }: { lesson: ProjectLesson; epoch: number }) {
  const frame = useRef<HTMLIFrameElement>(null);
  const url = useMemo(() => lessonSource(lesson.entryUrl, window.location.origin), [lesson.entryUrl]);
  const [state, setState] = useState<'starting' | 'waiting' | 'ready' | 'timeout'>('starting');
  const [attempt, setAttempt] = useState(0);
  const waiting = state !== 'ready';

  useLayoutEffect(() => {
    frame.current?.toggleAttribute('inert', waiting);
  }, [waiting, attempt]);

  useLayoutEffect(() => {
    const source = frame.current;
    if (!url || !source) return;
    // 保留原窗口及布局，让课件继续启动。超时只提供重试，不替换窗口或主动请求进度。
    const showWait = window.setTimeout(() => setState('waiting'), 2000);
    const offerRetry = window.setTimeout(() => setState('timeout'), 16000);
    const clearTimers = () => {
      window.clearTimeout(showWait);
      window.clearTimeout(offerRetry);
    };
    const disconnect = listenForLesson({
      lesson, source, origin: url.origin,
      current: () => useAuthStore.getState().authSessionEpoch === epoch,
      ready: () => {
        clearTimers();
        setState('ready');
      },
    });
    return () => {
      clearTimers();
      disconnect();
    };
  }, [url, lesson, epoch, attempt]);

  if (!url) return <EmptyState title="课程地址暂不可用" description="请返回项目选择其他课程，或联系课程作者。" />;
  return <div className="relative flex min-h-0 flex-1 flex-col">
    <iframe key={attempt} ref={frame} title={lesson.title} src={url.href}
      aria-hidden={waiting || undefined} tabIndex={waiting ? -1 : undefined}
      sandbox="allow-scripts allow-same-origin" referrerPolicy="origin"
      className="block min-h-0 w-full flex-1 border-0" />
    {waiting && <div role="status" className="absolute inset-0 z-10 flex flex-col overflow-auto bg-[var(--bg-base)]">
      <EmptyState icon={state !== 'timeout' && <MapSpinner size={18} />}
        title={state === 'starting' ? '正在打开互动课' : state === 'waiting' ? '正在等待课程响应' : '还没收到课程回应'}
        description={state === 'timeout' ? '请重新打开课程。如果仍无响应，请联系课程作者确认课件已发布。'
          : state === 'waiting' ? '连接后会自动读取你的学习进度。' : undefined}
        action={state === 'timeout' && <Button className="min-h-11" onClick={() => { setState('starting'); setAttempt(n => n + 1); }}>重新打开课程</Button>} />
    </div>}
  </div>;
}

export default function ProjectLessonPage() {
  const { lessonId } = useParams();
  const location = useLocation();
  const navigate = useNavigate();
  const { items, failed, retry } = useProjectLessons();
  const user = useAuthStore(s => s.user);
  const epoch = useAuthStore(s => s.authSessionEpoch);
  const lesson = items?.find(item => item.id === lessonId);
  const back = () => location.state?.fromProject ? navigate(-1) : navigate('/cds-agent?choose=1', { replace: true });

  // 在同一设备的另一个标签退出或换号后，不把旧账号的画面留在这个标签里。
  useEffect(() => {
    const changed = (event: StorageEvent) => {
      if (event.key !== null && event.key !== useAuthStore.persist.getOptions().name) return;
      let nextUser: unknown;
      try { nextUser = event.newValue && JSON.parse(event.newValue)?.state?.user?.userId; }
      catch { /* 丢失登录态时重新经过路由校验 */ }
      if (nextUser !== user?.userId) window.location.reload();
    };
    window.addEventListener('storage', changed);
    return () => window.removeEventListener('storage', changed);
  }, [user?.userId]);

  const account = user?.displayName || user?.username;
  return <main className="flex h-dvh min-h-0 flex-col bg-[var(--bg-base)] pb-[env(safe-area-inset-bottom)] pt-[env(safe-area-inset-top)] text-token-primary">
    <div className="shrink-0 border-b border-token-subtle px-3 py-1 sm:px-5">
      <PageHeader title="互动课" onBack={back} backLabel="返回项目创作"
        meta={<span className="max-w-[35vw] truncate text-sm text-token-secondary" title={account}>{account}</span>} />
    </div>
    {failed ? <EmptyState title="课程列表暂时无法读取" action={<Button onClick={retry}>重新读取</Button>} />
      : !items || !user ? <EmptyState title="正在打开课程" icon={<MapSpinner size={22} />} />
      : !lesson ? <EmptyState title="课程未开放或已下线" action={<Button onClick={back}>返回项目创作</Button>} />
      : <LessonFrame key={lesson.id + '/' + lesson.version + '/' + lesson.entryUrl + '/' + epoch} lesson={lesson} epoch={epoch} />}
  </main>;
}
