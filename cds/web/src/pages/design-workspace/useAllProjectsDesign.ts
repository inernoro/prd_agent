import { useEffect, useState } from 'react';
import { apiRequest } from '@/lib/api';
import {
  adoptedFrameworkVersion,
  type DesignEntry,
  type DesignFramework,
  type DesignRequirement,
  type DesignSystem,
  type DesignViewerState,
  type DesignWorkspace,
} from '../../../../src/shared/design-workspace';
import type { DesignBoardEntry } from '../../../../src/shared/design-board';
import type { PlanningProject } from '../engineering-planning/planning-ui';
import { designPath } from './design-ui';

export interface FailedDesignProject {
  id: string;
  name: string;
  error: string;
}

export interface AllProjectsDesignState {
  loading: boolean;
  error?: string;
  failedProjects: FailedDesignProject[];
  workspace?: DesignWorkspace;
  /** 以 DesignEntry 对象引用为键，彻底避免跨项目同名 ID 碰撞 */
  entryProjectByRef: WeakMap<DesignEntry, { id: string; name: string }>;
  /** 以 DesignRequirement 对象引用为键，确保全项目聚合需求直达真实所属项目 */
  briefProjectByRef: WeakMap<DesignRequirement, { id: string; name: string }>;
  loadedProjectIds: string[];
  entryProjectMap: Record<string, { id: string; name: string }>;
  frameworkProjectMap: Record<string, string>;
  projectNamesById: Record<string, string>;
}

export function useAllProjectsDesign(
  enabled: boolean,
  options: readonly PlanningProject[],
  reload: number,
): AllProjectsDesignState {
  const [state, setState] = useState<AllProjectsDesignState>(() => ({
    loading: enabled && options.length > 0,
    failedProjects: [],
    entryProjectByRef: new WeakMap(),
    briefProjectByRef: new WeakMap(),
    loadedProjectIds: [],
    entryProjectMap: {},
    frameworkProjectMap: {},
    projectNamesById: {},
  }));
  const optionKey = options.map(o => `${o.id}:${o.aliasName || o.name}`).join('|');

  useEffect(() => {
    if (!enabled || options.length === 0) {
      setState({
        loading: false,
        failedProjects: [],
        entryProjectByRef: new WeakMap(),
        briefProjectByRef: new WeakMap(),
        loadedProjectIds: [],
        entryProjectMap: {},
        frameworkProjectMap: {},
        projectNamesById: {},
      });
      return undefined;
    }

    let cancelled = false;
    setState(prev => ({
      ...prev,
      loading: true,
      error: undefined,
    }));

    const projectNamesById: Record<string, string> = {};
    for (const opt of options) {
      projectNamesById[opt.id] = opt.aliasName || opt.name || opt.id;
    }

    void Promise.allSettled(
      options.map(async opt => {
        const ws = await apiRequest<DesignWorkspace>(
          `${designPath(opt.id)}?view=summary&projection=library&acceptance=detail`,
        );
        return { project: opt, workspace: ws };
      }),
    ).then(results => {
      if (cancelled) return;
      const loaded: Array<{ project: PlanningProject; workspace: DesignWorkspace }> = [];
      const failedProjects: FailedDesignProject[] = [];
      let firstError: string | undefined;

      for (let i = 0; i < results.length; i += 1) {
        const res = results[i]!;
        const opt = options[i]!;
        if (res.status === 'fulfilled' && res.value.workspace) {
          loaded.push(res.value);
        } else {
          const msg = res.status === 'rejected' && res.reason instanceof Error
            ? res.reason.message
            : '暂时无法读取设计项目';
          if (!firstError) firstError = msg;
          failedProjects.push({ id: opt.id, name: opt.aliasName || opt.name || opt.id, error: msg });
        }
      }

      if (loaded.length === 0) {
        setState({
          loading: false,
          error: firstError ?? '暂时无法读取设计工作区，请稍后重试',
          failedProjects,
          entryProjectByRef: new WeakMap(),
          briefProjectByRef: new WeakMap(),
          loadedProjectIds: [],
          entryProjectMap: {},
          frameworkProjectMap: {},
          projectNamesById,
        });
        return;
      }

      const primary =
        loaded.find(item => item.workspace.permissions?.write)?.workspace ??
        loaded[0]!.workspace;

      const entryProjectByRef = new WeakMap<DesignEntry, { id: string; name: string }>();
      const briefProjectByRef = new WeakMap<DesignRequirement, { id: string; name: string }>();
      const entryProjectMap: Record<string, { id: string; name: string }> = {};
      const frameworkProjectMap: Record<string, string> = {};
      const designs: DesignEntry[] = [];
      const seenDesignKeys = new Set<string>();
      const boards: DesignBoardEntry[] = [];
      const seenBoardKeys = new Set<string>();
      const frameworkById = new Map<string, DesignFramework>();
      const systemById = new Map<string, DesignSystem>();
      const requirements: NonNullable<DesignWorkspace['requirements']> = [];
      const ways: NonNullable<DesignWorkspace['ways']> = [];
      const seenWayIds = new Set<string>();
      const mergedViewer: DesignViewerState = {
        designs: {},
        briefs: {},
      };

      for (const { project, workspace } of loaded) {
        const label = project.aliasName || project.name || project.id;
        for (const entry of workspace.designs ?? []) {
          const dedupeKey = `${project.id}:${entry.id}`;
          if (seenDesignKeys.has(dedupeKey)) continue;
          seenDesignKeys.add(dedupeKey);
          designs.push(entry);
          const ownerInfo = { id: project.id, name: label };
          entryProjectByRef.set(entry, ownerInfo);
          if (!entryProjectMap[entry.id]) {
            entryProjectMap[entry.id] = ownerInfo;
          }
        }
        for (const board of workspace.boards ?? []) {
          const ownerId = board.projectId || project.id;
          const dedupeKey = `${ownerId}:${board.id}`;
          if (seenBoardKeys.has(dedupeKey)) continue;
          seenBoardKeys.add(dedupeKey);
          boards.push(board.projectId ? board : { ...board, projectId: ownerId });
        }
        for (const fw of workspace.frameworks ?? []) {
          const existing = frameworkById.get(fw.id);
          const fwMaxVer = fw.versions.at(-1)?.version ?? 0;
          const existingMaxVer = existing?.versions.at(-1)?.version ?? -1;
          if (
            !existing ||
            (adoptedFrameworkVersion(fw) !== undefined && adoptedFrameworkVersion(existing) === undefined) ||
            fwMaxVer > existingMaxVer
          ) {
            frameworkById.set(fw.id, fw);
            frameworkProjectMap[fw.id] = project.id;
          }
        }
        for (const sys of workspace.systems ?? []) {
          const existing = systemById.get(sys.id);
          if (!existing) {
            systemById.set(sys.id, { ...sys, modules: [...sys.modules] });
          } else {
            const seenMod = new Set(existing.modules.map(m => m.id));
            for (const mod of sys.modules) {
              if (!seenMod.has(mod.id)) {
                existing.modules.push(mod);
                seenMod.add(mod.id);
              }
            }
          }
        }
        for (const req of workspace.requirements ?? []) {
          briefProjectByRef.set(req, { id: project.id, name: label });
          requirements.push(req);
        }
        for (const way of workspace.ways ?? []) {
          if (!seenWayIds.has(way.id)) {
            seenWayIds.add(way.id);
            ways.push(way);
          }
        }
        if (workspace.viewer) {
          for (const [designId, viewed] of Object.entries(workspace.viewer.designs ?? {})) {
            const prev = mergedViewer.designs[designId];
            if (!prev) {
              mergedViewer.designs[designId] = { ...viewed };
            } else {
              const fbAt = [prev.feedbackAt ?? '', viewed.feedbackAt ?? ''].sort().at(-1);
              const recAt = [prev.recordAt ?? '', viewed.recordAt ?? ''].sort().at(-1);
              mergedViewer.designs[designId] = {
                version: Math.max(prev.version, viewed.version),
                ...(fbAt ? { feedbackAt: fbAt } : {}),
                ...(recAt ? { recordAt: recAt } : {}),
              };
            }
          }
          for (const [briefKey, seenAt] of Object.entries(workspace.viewer.briefs ?? {})) {
            const prev = mergedViewer.briefs[briefKey];
            if (!prev || seenAt > prev) {
              mergedViewer.briefs[briefKey] = seenAt;
            }
          }
          if (
            workspace.viewer.firstVisitAt &&
            (!mergedViewer.firstVisitAt || workspace.viewer.firstVisitAt < mergedViewer.firstVisitAt)
          ) {
            mergedViewer.firstVisitAt = workspace.viewer.firstVisitAt;
          }
          if (
            workspace.viewer.lastVisitAt &&
            (!mergedViewer.lastVisitAt || workspace.viewer.lastVisitAt > mergedViewer.lastVisitAt)
          ) {
            mergedViewer.lastVisitAt = workspace.viewer.lastVisitAt;
          }
        }
      }

      const mergedWorkspace: DesignWorkspace = {
        ...primary,
        designs,
        boards,
        frameworks: [...frameworkById.values()],
        systems: [...systemById.values()],
        requirements,
        ways,
        viewer: mergedViewer,
        coverPending: loaded.some(item => item.workspace.coverPending),
      };

      setState({
        loading: false,
        failedProjects,
        workspace: mergedWorkspace,
        entryProjectByRef,
        briefProjectByRef,
        loadedProjectIds: loaded.map(item => item.project.id),
        entryProjectMap,
        frameworkProjectMap,
        projectNamesById,
      });
    });

    return () => {
      cancelled = true;
    };
  }, [enabled, optionKey, reload]);

  return state;
}
