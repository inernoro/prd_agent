import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, describe, it, expect, vi } from 'vitest';
import { AppRail, canManageSystemSettings, canShowProjectActions, canUseConsolePreview, ConsoleAuthContext, OwnerConsoleRoute, PaletteHint, useCanManageConsole, useCanShowProjectActions } from '../../web/src/components/layout/AppShell';
import { projectDestination, projectDestinations } from '../../web/src/lib/projectNavigation';
import { readProjectActionsContour, rememberProjectActionsContour } from '../../web/src/lib/projectActionsContour';
import { settingsTabForViewer } from '../../web/src/pages/CdsSettingsPage';
import { ExtraServicesPanel } from '../../web/src/components/branch/ExtraServicesPanel';
import { VariablesPanel, SettingsPanel, availableDrawerLogModes } from '../../web/src/components/BranchDetailDrawer';

const { MemoryRouter, Routes, Route } = createRequire(path.resolve('web/package.json'))('react-router-dom');

const read = (file: string) => fs.readFileSync(path.resolve('web/src', file), 'utf8');

describe('human project access UI wiring', () => {
  const list = read('pages/ProjectListPage.tsx');
  it('treats a scoped empty list as authoritative, not a reason to revive revoked cards', () => {
    expect(list).toMatch(/const canManageProjects = projectsRes\.canManageProjects !== false/);
    expect(list).toMatch(/if \(nextProjects\.length > 0 \|\| !canManageProjects\)/);
    expect(list).toMatch(/const suspiciousEmpty =\s*canManageProjects && nextProjects\.length === 0/);
  });
  it('hides owner actions and explains how an unassigned member gets access', () => {
    expect(list).toContain('{canManageProjects && repositoryImportOpen ? (');
    expect(read('components/project/ProjectInventoryHeader.tsx')).toContain('{canManageProjects ? <div className="cds-project-inventory-actions">');
    expect(list).toContain('disabled={!canManageProjects}');
    expect(list).toContain('disabled={!canManageProjects || quickCreating || !quickRepoUrl.trim()}');
    expect(list).toContain('if (!canManageProjects) return;');
    expect(list).toContain('{canManageProjects ? <DropdownMenu');
    expect(list).toContain('canManageProjects={canManageProjects}');
    expect(list).toContain('还没有获授权的项目');
    expect(list).toContain('账号与登录 → 成员 → 项目授权');
  });
  it('binds the user selection to the persisted user ID and server-authoritative saved set', () => {
    const dialog = read('pages/cds-settings/components/UserProjectAccessDialog.tsx');
    expect(dialog).toContain('encodeURIComponent(user.id)');
    expect(dialog).toContain('method: \'PUT\', body: {');
    expect(dialog).toContain('projectIds: selection.projectIds');
    expect(dialog).toContain('includeFutureProjects: selection.includeFutureProjects');
    expect(dialog).toContain('setData(result)');
    expect(dialog).not.toMatch(/localStorage|sessionStorage/);
  });
  it('loads project capability before polling owner-only maintenance and import APIs', () => {
    const refresh = list.slice(list.indexOf('const refresh = useCallback'), list.indexOf('// 暂停 / 恢复一个项目。'));
    expect(refresh).toContain('const projectsRes = await apiRequest<ProjectsResponse>');
    const ready = refresh.indexOf("status: 'ok'");
    const ownerGuard = refresh.indexOf('if (!canManageProjects) return;');
    expect(ready).toBeGreaterThan(-1);
    expect(ownerGuard).toBeGreaterThan(ready);
    expect(refresh.indexOf("await apiRequest<LegacyCleanupStatus>('/api/legacy-cleanup/status')")).toBeGreaterThan(ownerGuard);
    expect(refresh.indexOf('void loadPendingImports();')).toBeGreaterThan(ownerGuard);
    expect(list).toContain('open={canManageProjects && pendingImportOpen}');
    expect(list).toContain('{canManageProjects ? <CreateProjectDialog');
  });
  it('keeps owner navigation hidden from project members', () => {
    const render = (canManageSettings: boolean) => renderToStaticMarkup(createElement(MemoryRouter, null,
      createElement(AppRail, { active: 'projects', canManageSettings, canLogout: false, logoutState: 'idle',
        onLogout() {}, onAgentAccess() {}, onBugReport() {} })));
    const member = render(false);
    expect(member).toContain('href="/project-list"');
    expect(member).toContain('href="/cds-settings#activity"');
    expect(member).toContain('个人操作痕迹');
    for (const ownerRoute of ['/overview', '/release-center', '/release-console', '/task-schedule', '/reports', '/status']) {
      expect(member).not.toContain(`href="${ownerRoute}"`);
    }
    expect(member).not.toContain('CDS 系统设置');
    const owner = render(true);
    expect(owner).toContain('CDS 系统设置');
    expect(owner).toContain('href="/release-center"');
    expect(owner).not.toContain('href="/overview"');
  });
  it('keeps each card destination on the same authorized project in the member rail', () => {
    const id = 'project-a';
    const member = renderToStaticMarkup(createElement(MemoryRouter, { initialEntries: ['/status/' + id] },
      createElement(ConsoleAuthContext.Provider, { value: { status: { enabled: true, user: { id: 'viewer' } }, pending: false, retry() {} } },
        createElement(AppRail, { active: 'status', canManageSettings: false, canLogout: true, logoutState: 'idle',
          onLogout() {}, onAgentAccess() {}, onBugReport() {} }))));
    expect(projectDestinations.map(item => item.area)).toEqual([
      'release-center', 'task-schedule', 'reports', 'status', 'perf', 'code-reviews', 'engineering-planning', 'design',
    ]);
    for (const item of projectDestinations) {
      const href = projectDestination(item.area, id);
      expect(href).toContain(id);
      expect(member).toContain(`href="${href}"`);
    }
    expect(member).not.toContain('CDS 系统设置');
    expect(list).toContain('projectDestination(area, project.id)');
    expect(list).toContain('只看此项目');
    expect(list).toMatch(/canManageProjects && <>[\s\S]*onSelect=\{onTogglePause\}[\s\S]*onSelect=\{onDelete\}/);
  });
  it('fails closed before auth resolves and keeps legacy owner/disabled mode compatibility', () => {
    expect(canManageSystemSettings(null)).toBe(false);
    expect(canManageSystemSettings({ enabled: true, user: { isSystemOwner: false } })).toBe(false);
    expect(canManageSystemSettings({ enabled: true, user: { isSystemOwner: true } })).toBe(true);
    expect(canManageSystemSettings({ enabled: false, mode: 'disabled', user: null })).toBe(true);
    for (const requested of ['maintenance', 'users', 'auth', 'activity'] as const) {
      expect(settingsTabForViewer(requested, false)).toBe('activity');
      expect(settingsTabForViewer(requested, true)).toBe(requested);
    }
    const page = read('pages/CdsSettingsPage.tsx');
    expect(page).toContain('canManageSystemSettings(viewerStatus)');
  });
  it('uses the same verified site capability for existing administrators and bootstrap accounts', () => {
    for (const role of ['owner', 'admin'] as const) {
      const status = { enabled: true, user: { isSystemOwner: true, role } };
      expect(canManageSystemSettings(status)).toBe(true);
      for (const tab of ['auth', 'users', 'maintenance'] as const) {
        expect(settingsTabForViewer(tab, canManageSystemSettings(status))).toBe(tab);
      }
    }
    expect(settingsTabForViewer('my-account', false)).toBe('my-account');
    expect(canManageSystemSettings({
      enabled: true,
      user: { isSystemOwner: false, role: 'admin' },
    })).toBe(false);
  });
  it('uses one owner capability for route mounting, search hints, shortcuts and version reads', () => {
    const shell = read('components/layout/AppShell.tsx');
    const routes = read('App.tsx');
    const branches = read('pages/BranchListPage.tsx');
    const drawer = read('components/BranchDetailDrawer.tsx');
    expect(shell).toContain('export function useCanManageConsole');
    expect(shell).toContain('export function OwnerConsoleRoute');
    expect(shell).toContain('if (!canManageSettings) return;');
    expect(shell).toContain('if (!useCanManageConsole()) return null;');
    expect(routes).toContain('<Route element={<OwnerConsoleRoute />}>');
    expect(branches).toContain('const canManageConsole = useCanManageConsole();');
    expect(branches).toContain('if (canManageConsole) void apiRequest<{ services: InfraServiceSummary[] }>(infraUrl,');
    expect(drawer).toContain('showingDeployments && canManageConsole ? `/api/deployment-versions?');
    expect(drawer).toContain('不可变部署版本仅系统管理员可用');
  });
  it('opens the global activity stream only after the owner capability is confirmed', () => {
    const branches = read('pages/BranchListPage.tsx');
    const activity = branches.indexOf("observeExperienceStream(apiUrl('/api/activity-stream'), reason)");
    expect(activity).toBeGreaterThan(-1);
    const effect = branches.slice(branches.lastIndexOf('useEffect(() => {', activity), branches.indexOf('const branches =', activity));
    expect(effect).toMatch(/if \(!canManageConsole\) return;\s*return subscribeActivityStream\(/);
    expect(effect).toContain('if (pauseStream || (combineActivity && !separateActivity)) return;');
    expect(read('lib/activityStream.ts')).toContain('source = new EventSource(diagnostics.url);');
    expect(effect).toContain('}, [canManageConsole, combineActivity, separateActivity, pauseStream, acceptActivity]);');
    expect(branches).toContain('const combineActivity = http1 && canManageConsole && Boolean(projectId)');
    expect(branches).toContain("const query = combineActivity ? '&activity=1&consoleEvents=1' : ''");
    expect(branches).toContain('activityConfirmed = combineActivity && data.activity === true');
  });
  it('passes the owner capability through stable card handlers to the cooling editor entry and mount', () => {
    const branches = read('pages/BranchListPage.tsx');
    expect(branches).toMatch(/const cardHandlers = useMemo\(\(\) => \(\{\s*canManageConsole,/);
    expect(branches).toContain("handlers.canManageConsole && !isError && branch.lastStopSource === 'scheduler'");
    expect(branches).toContain('{handlers.canManageConsole && coolEditOpen ? <CoolPolicyEditorModal');
  });
  it('mounts the global report shortcut only inside the owner-capable persistent shell', () => {
    expect(read('App.tsx')).not.toContain('<BugReportDialog />');
    const shell = read('components/layout/AppShell.tsx');
    expect(shell).toContain('{canManageSettings ? <BugReportDialog /> : null}');
    expect(shell.indexOf('<ConsoleAuthContext.Provider')).toBeLessThan(shell.indexOf('<BugReportDialog />'));
  });
  it('gates replica management and the remaining drawer settings with the existing owner capability', () => {
    const drawer = read('components/BranchDetailDrawer.tsx');
    expect(drawer.match(/<ReplicaSetPanel\b/g)).toHaveLength(1);
    expect(drawer).toMatch(/\{canManageConsole \? \(\s*<Suspense fallback=\{<ContentLoading [^>]+\/>\}>\s*<ReplicaSetPanel\b/);
    expect(drawer).toMatch(/<\/Suspense>\s*\) : <section [^>]+>\s*副本管理仅系统管理员可用/);
    expect(drawer).toContain('onQuickReplica={canManageConsole ? quickAddReplicas : undefined}');
    expect(drawer).toContain('onDbGuard={canManageConsole ? startDbGuard : undefined}');
    const settings = drawer.slice(drawer.indexOf('function SettingsPanel('));
    expect(settings).toContain('canManageConsole: boolean;');
    expect(settings).toContain('disabled={!canManageConsole || entries.length === 0');
    expect(settings).toContain('disabled={!canManageConsole || modeSavingProfileId');
    expect(settings).toContain('{canManageConsole && profileState.profiles.length > 0 ?');
    expect(settings).toContain('{canManageConsole ? <div');
  });
  it('gates the system Webhook log tab, lazy reads, pagination and refresh with the owner capability', () => {
    const drawer = read('components/BranchDetailDrawer.tsx');
    expect(drawer).toContain('availableDrawerLogModes(canManageConsole).map');
    expect(drawer).toContain("canManageConsole && logsMode === 'webhook'");
    for (const name of ['loadTriggerLogs', 'loadMoreTriggerLogs']) {
      const handler = drawer.slice(drawer.indexOf(`const ${name} =`));
      expect(handler.indexOf('if (!canManageConsole || !branchId) return;')).toBeLessThan(handler.indexOf('await apiRequest'));
      expect(handler.indexOf('if (!canManageConsole || !branchId) return;')).toBeGreaterThanOrEqual(0);
    }
  });
  it('keeps project-scoped log options for members while advertising Webhook only to the owner', () => {
    expect(availableDrawerLogModes(false).map(([mode]) => mode)).toEqual(['container', 'system', 'http']);
    expect(availableDrawerLogModes(true).map(([mode]) => mode)).toEqual(['container', 'system', 'webhook', 'http']);
  });
  it('renders member settings read-only without dropping authorized branch actions, while owner selectors stay enabled', () => {
    const props: Omit<Parameters<typeof SettingsPanel>[0], 'canManageConsole'> = {
      branch: { id: 'fixture', projectId: 'project', branch: 'feature', status: 'running', services: {}, createdAt: '2026-10-09' },
      projectId: 'project', busy: null, modeSavingProfileId: null, confirmDelete: false,
      profileState: { status: 'ok', profiles: [{ profileId: 'web', profileName: '验收 Web',
        baseline: { id: 'web', name: '验收 Web', deployModes: { release: { label: '验收发布模式' } } },
        override: { dbScope: 'per-branch' } }] },
      onConfirmDelete() {}, onRunAction() {}, onSetProfileDeployMode() {}, onSetProfileDbScope() {},
    };
    const render = (owner: boolean) => renderToStaticMarkup(createElement(MemoryRouter, null,
      createElement(ConsoleAuthContext.Provider, { value: { status: { enabled: true, user: { isSystemOwner: owner } }, pending: false, retry() {} } },
        createElement(SettingsPanel, { ...props, canManageConsole: owner }))));
    const member = render(false);
    expect(member.match(/<select[^>]*disabled=""/g)).toHaveLength(2);
    expect(member).not.toContain('恢复继承');
    expect(member).not.toContain('href="/settings/');
    for (const label of ['重新部署', '拉取最新', '停止运行', '删除分支']) expect(member).toContain(label);
    const owner = render(true);
    expect(owner.match(/<select[^>]*disabled=""/g)).toBeNull();
    expect(owner).toContain('恢复继承');
    expect(owner).toContain('href="/settings/project');
    props.branch!.deployRuntime={kind:'inactive', label:'未运行', title:'已锁定', githubExpressLocked:true};
    for (const canManage of [true,false]) {
      const locked = render(canManage);
      expect(locked).toContain('GitHub 极速版 · 已锁定');
      expect(locked).toContain('未运行');
      expect(locked).not.toContain('热加载 / 源码');
      expect(locked).not.toContain('验收发布模式');
      expect(locked.match(/<select\b/g)).toHaveLength(1);
      expect(locked).toContain('value="per-branch"');
      expect(!!locked.match(/<select[^>]*disabled=""/)).toBe(!canManage);
    }
  });
  it.each(['multi', 'simple', 'port'] as const)('keeps owner previews and limits member controls to supported %s mode', mode => {
    expect(canUseConsolePreview(mode, true)).toBe(true);
    expect(canUseConsolePreview(mode, false)).toBe(mode === 'multi');
    expect(canUseConsolePreview(undefined, false)).toBe(false);
  });
  it('wires the same preview-mode gate to list actions, detail and drawer entry links', () => {
    for (const file of ['pages/BranchListPage.tsx', 'pages/BranchDetailPage.tsx', 'components/BranchDetailDrawer.tsx']) {
      const source = read(file);
      expect(source, file).toContain('canUseConsolePreview');
      expect(source, file).toContain('MEMBER_PREVIEW_MODE_NOTICE');
    }
    const branches = read('pages/BranchListPage.tsx');
    expect(branches).toContain('canPreview: canOpenPreview');
    expect(branches).toContain('if (!canOpenPreview) {');
    expect(read('components/BranchDetailDrawer.tsx')).toContain('previewUrl && canOpenPreview');
  });
  it('keeps member groups readable while gating every editing surface and save on owner capability', () => {
    const branches = read('pages/BranchListPage.tsx');
    expect(branches).toContain('const groupsReadOnly = !canManageConsole || Boolean(branchGroups?.readOnly);');
    expect(branches).toContain('const groupsEditable = groupedView && !groupsReadOnly;');
    expect(branches).toContain('open={Boolean(groupEditor) && !groupsReadOnly}');
    const save = branches.slice(branches.indexOf('const saveBranchGroups ='), branches.indexOf('const openExistingGroupEditor ='));
    expect(save).toContain('if (!canManageConsole)');
    expect(save.indexOf('if (!canManageConsole)')).toBeLessThan(save.indexOf('pendingGroupUpdatesRef.current = [...'));
    expect(branches).toContain('分组只读（仅系统管理员可编辑）');
  });
  it('preserves member read-only SQL execution but guards write, initialization and migration affordances', () => {
    const drawer = read('components/BranchDetailDrawer.tsx');
    const sqlPanel = drawer.slice(drawer.indexOf('function SqlResourceDataPanel('), drawer.indexOf('function DbResultTable('));
    expect(sqlPanel).toContain('const canManageConsole = useCanManageConsole();');
    expect(sqlPanel).toContain('const sqlReadOnly = sqlCommandIsReadOnly(sql, resource.runtime);');
    expect(sqlPanel).toContain('!canManageConsole && !sqlReadOnly');
    expect(sqlPanel).toContain('if (!canManageConsole || !basePath || !initSql.trim()) return;');
    expect(sqlPanel).toContain('if (!canManageConsole || !resource.branchId || !migrationCommand.trim()) return;');
    expect(sqlPanel).toContain('普通账号仅支持只读查询；写入、初始化和迁移请联系系统管理员。');
  });
  it('keeps masked variables readable without member editing, reveal, secret copy or cached plaintext', () => {
    const props = {
      state: { status: 'ok' as const, data: { branchId: 'fixture', projectId: 'project', projectSlug: 'project', total: 2,
        bySource: { branch: 0, project: 2, global: 0, mirror: 0, 'cds-derived': 0, 'cds-builtin': 0 },
        variables: [{ key: 'PUBLIC_LABEL', value: 'safe-label', source: 'project' as const, isSecret: false },
          { key: 'API_TOKEN', value: '••••', source: 'project' as const, isSecret: true, valueLength: 30 }] } },
      revealedValues: new Map([['API_TOKEN', 'fake-cached-secret']]), query: '', branchId: 'fixture', projectId: 'project', editorOpen: true,
      onToggleReveal() {}, onCopySecret() {}, onQuery() {}, onRefresh() {}, onToggleEditor() {}, onEnvChanged() {}, onToast() {},
    };
    const render = (owner: boolean) => renderToStaticMarkup(createElement(VariablesPanel, { ...props, canManageConsole: owner }));
    const member = render(false);
    expect(member).toContain('PUBLIC_LABEL');
    expect(member).toContain('safe-label');
    expect(member).toContain('API_TOKEN');
    expect(member).not.toContain('编辑本分支');
    expect(member).not.toContain('fake-cached-secret');
    expect(member).not.toContain('aria-label="显示值"');
    expect(member).not.toContain('aria-label="隐藏值"');
    expect(member.match(/aria-label="复制"/g)).toHaveLength(1);
    expect(member).not.toContain('href="/settings/');
    const owner = render(true);
    expect(owner).toContain('编辑本分支');
    expect(owner).toContain('fake-cached-secret');
    expect(owner.match(/aria-label="复制"/g)).toHaveLength(2);
    expect(owner).toContain('aria-label="隐藏值"');
    const drawer = read('components/BranchDetailDrawer.tsx');
    expect(drawer).toContain('canManageConsole={canManageConsole}');
    expect(drawer).toContain('if (!canManageConsole) return;');
  });
  it('does not mount owner route contents or advertise search for members and unresolved auth', () => {
    const render = (status: Parameters<typeof canManageSystemSettings>[0], pending = false) =>
      renderToStaticMarkup(createElement(MemoryRouter, null,
        createElement(ConsoleAuthContext.Provider, { value: { status, pending, retry() {} } },
          createElement(PaletteHint),
          createElement(Routes, null,
            createElement(Route, { element: createElement(OwnerConsoleRoute) },
              createElement(Route, { path: '/', element: createElement('div', null, 'owner-content-mounted') }))))));
    const member = render({ enabled: true, user: { isSystemOwner: false } });
    expect(member).toContain('此页面仅系统管理员可用');
    expect(member).toContain('data-access-boundary="system-admin"');
    expect(member).not.toContain('owner-content-mounted');
    expect(member).not.toContain('打开命令面板');
    const pending = render(null, true);
    expect(pending).toContain('页面加载中');
    expect(pending).not.toContain('owner-content-mounted');
    const failed = render(null);
    expect(failed).toContain('登录状态暂时无法确认');
    expect(failed).toContain('重新检查登录状态');
    expect(failed).not.toContain('owner-content-mounted');
    for (const owner of [{ enabled: true, user: { isSystemOwner: true } }, { enabled: false }]) {
      const html = render(owner);
      expect(html).toContain('owner-content-mounted');
      expect(html).toContain('打开命令面板');
    }
  });
  it('wires branch detail and shared configuration editors to the same owner capability', () => {
    const detail = read('pages/BranchDetailPage.tsx');
    expect(detail).toContain('const canManageConsole = useCanManageConsole();');
    expect(detail).toContain('配置仅供查看，修改请联系系统管理员。');
    expect(detail).toContain('canManageConsole ? apiRequest<ProxyLogResponse>');
    expect(detail).toContain("if (state.status !== 'ok' || !canManageConsole) return;");
    for (const component of ['ExtraServicesPanel', 'EffectiveConfigPanel', 'ReferencesPanel']) {
      expect(read(`components/branch/${component}.tsx`)).toContain('const canManageConsole = useCanManageConsole();');
    }
  });
  it('keeps temporary services readable while exposing additions only to owners or disabled local auth', () => {
    const render = (status: Parameters<typeof canManageSystemSettings>[0]) =>
      renderToStaticMarkup(createElement(ConsoleAuthContext.Provider, { value: { status, pending: false, retry() {} } },
        createElement(ExtraServicesPanel, { branchId: 'fixture' })));
    for (const status of [null, { enabled: true, user: { isSystemOwner: false } }]) {
      const html = render(status);
      expect(html).toContain('临时额外服务');
      expect(html).not.toContain('添加服务');
    }
    for (const status of [{ enabled: true, user: { isSystemOwner: true } }, { enabled: false }]) {
      expect(render(status)).toContain('添加服务');
    }
  });
});


describe('项目管理等待轮廓不等同于系统管理员', () => {
  it('未知身份和普通成员不画管理操作，既有SSO管理项目但不获得系统设置权限', () => {
    expect(canShowProjectActions(null)).toBe(false);
    expect(canShowProjectActions({ enabled: true, user: { isSystemOwner: false } })).toBe(false);
    expect(canShowProjectActions({ enabled: true, user: { isSystemOwner: true } })).toBe(true);
    expect(canShowProjectActions({ enabled: false })).toBe(true);
    const sso = { enabled: true, mode: 'sso', user: { isSystemOwner: false } };
    expect(canShowProjectActions(sso)).toBe(true);
    expect(canManageSystemSettings(sso)).toBe(false);
  });

  describe('身份返回前沿用本浏览器上次确认的轮廓', () => {
    afterEach(() => vi.unstubAllGlobals());
    const stubStorage = () => {
      const store = new Map<string, string>();
      vi.stubGlobal('window', { localStorage: { getItem: (key: string) => store.get(key) ?? null, setItem: (key: string, value: string) => { store.set(key, value); } } });
    };
    const Probe = () => createElement('i', null, `${useCanShowProjectActions()}/${useCanManageConsole()}`);
    const render = (status: Parameters<typeof canManageSystemSettings>[0], pending: boolean) => renderToStaticMarkup(
      createElement(ConsoleAuthContext.Provider, { value: { status, pending, retry() {} } }, createElement(Probe)));

    it('只影响等待中的占位，不授予管理能力，身份到达或失败后立即以结果为准', () => {
      stubStorage();
      expect(render(null, true)).toBe('<i>false/false</i>');
      rememberProjectActionsContour(true);
      expect(render(null, true)).toBe('<i>true/false</i>');
      expect(render(null, false)).toBe('<i>false/false</i>');
      expect(render({ enabled: true, user: { isSystemOwner: false } }, false)).toBe('<i>false/false</i>');
      rememberProjectActionsContour(false);
      expect(render(null, true)).toBe('<i>false/false</i>');
    });

    it('浏览器禁用存储时按未知身份处理', () => {
      vi.stubGlobal('window', { get localStorage() { throw new Error('denied'); } });
      expect(() => rememberProjectActionsContour(true)).not.toThrow();
      expect(readProjectActionsContour()).toBe(false);
    });
  });
});
