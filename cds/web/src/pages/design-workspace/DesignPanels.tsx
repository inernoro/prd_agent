import { useEffect, useSyncExternalStore, type ComponentType } from 'react';
import { ContentLoading } from '@/components/skeletons/ContentLoading';
import { PanelUnavailable } from '@/components/DeferredPanel';

// The page and its children observe one module load. This lets a deep link
// overlap code and data while keeping the ready mark behind *both*. Keep the
// same component type after a preload so editor state survives updates.
function panels<T extends object>(load: () => Promise<T>, label: string) {
  let current: { module?: T; error?: Error } = {};
  let pending: Promise<T> | undefined;
  const subscribers = new Set<() => void>();
  const subscribe = (notify: () => void) => {
    subscribers.add(notify);
    return () => { subscribers.delete(notify); };
  };
  const snapshot = () => current;
  const preload = () => pending ??= load().then(module => {
    current = { module };
    subscribers.forEach(notify => notify());
    return module;
  }, cause => {
    current = { error: cause instanceof Error ? cause : new Error(label) };
    subscribers.forEach(notify => notify());
    throw current.error;
  });
  function useModule(active: boolean) {
    const state = useSyncExternalStore(subscribe, snapshot, snapshot);
    useEffect(() => {
      if (active) void preload().catch(() => { /* shared state renders the local failure */ });
    }, [active]);
    return state;
  }
  function panel<Props extends object>(select: (module: T) => ComponentType<Props>) {
    return function DesignPanel(props: Props) {
      const { module, error } = useModule(true);
      if (error) return <PanelUnavailable label={label} />;
      if (!module) return <ContentLoading variant="panel" label={label} />;
      const View = select(module);
      return <View {...props} />;
    };
  }
  return { preload, panel, useModule };
}

const frameworks = panels(() => import('./DesignFramework'), '读取框架');
const boards = panels(() => import('./DesignBoardCanvas'), '读取草稿');
const drafts = panels(() => import('./DesignDraftPanels'), '读取稿件');

export function useDesignPanelStatus(params: URLSearchParams, libraryFilter = false) {
  const draft = !!params.get('design');
  const framework = draft
    ? ['spec', 'notes', 'rationale'].includes(params.get('tab') ?? '') || params.get('full') === 'notes'
    : (!libraryFilter && !!params.get('framework')) || params.get('view') === 'frameworks' || params.get('mode') === 'canvas';
  const board = !!(params.get('board') || params.get('draft')) || params.get('panel') === 'new-board';
  const frameworkModule = frameworks.useModule(framework);
  const boardModule = boards.useModule(board);
  const draftModule = drafts.useModule(draft);
  return {
    ready: (!framework || !!frameworkModule.module) && (!board || !!boardModule.module) && (!draft || !!draftModule.module),
    failed: (framework && !!frameworkModule.error) || (board && !!boardModule.error) || (draft && !!draftModule.error),
  };
}

export const preloadDesignPanels = () => Promise.all([frameworks.preload(), boards.preload(), drafts.preload()]);
export const DesignFrameworkView = frameworks.panel(module => module.DesignFrameworkView);
export const DesignFrameworkHub = frameworks.panel(module => module.DesignFrameworkHub);
export const FrameworkFullscreenCanvas = frameworks.panel(module => module.FrameworkFullscreenCanvas);
export const DesignMaterialView = frameworks.panel(module => module.DesignMaterialView);
export const DesignBoardCanvas = boards.panel(module => module.DesignBoardCanvas);
export const DesignBoardCreateDialog = boards.panel(module => module.DesignBoardCreateDialog);
export const DesignCanvas = drafts.panel(module => module.DesignCanvas);
export const DesignReviewDialog = drafts.panel(module => module.DesignReviewDialog);
export const DesignAcceptancePanel = drafts.panel(module => module.DesignAcceptancePanel);
export const DesignDeliveryPanel = drafts.panel(module => module.DesignDeliveryPanel);
export const RecordTimeline = drafts.panel(module => module.RecordTimeline);
export const DesignRecord = drafts.panel(module => module.DesignRecord);
