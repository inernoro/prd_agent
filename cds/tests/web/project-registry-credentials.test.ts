import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';
import { ConsoleAuthContext } from '../../web/src/lib/consoleAuthContext.js';
import { PROJECT_SETTINGS_INDEX, resolveProjectSettingsTab } from '../../web/src/lib/settingsSearchIndex.js';
import {
  RegistryCredentialsSection, isVersionedCnbImage, registryIssue, registryMetadata, registryScope, removalImpact, requestRegistry,
} from '../../web/src/pages/project-settings/RegistryCredentialsSection.js';

const app = 'docker.cnb.cool/org/app';
const api = 'docker.cnb.cool/org/nested/api';
const defaults = { repository: '', repositories: [app], updatedAt: '2026-12-14T00:00:00Z', version: 'a'.repeat(32) };

describe('项目设置中的 CNB 拉取凭据', () => {
  it('命令面板指向交付模式，未认证的所有者标记不能打开凭据管理', () => {
    const entry = PROJECT_SETTINGS_INDEX.find(item => item.label.includes('CNB'));
    expect(entry?.tab).toBe('delivery');
    expect(resolveProjectSettingsTab('', `#${entry?.tab}`)).toBe('delivery');
    function render(operator: boolean) {
      return renderToStaticMarkup(createElement(ConsoleAuthContext.Provider, {
        value: { status: { user: { isSystemOwner: true }, approvalCapabilities: { operator, accessRequests: true } }, pending: false, retry() {} },
      }, createElement(RegistryCredentialsSection, { projectId: 'sample' })));
    }
    expect(render(false)).toContain('仅已登录的系统所有者');
    expect(render(false)).not.toContain('正在读取镜像拉取凭据');
    expect(render(true)).toContain('正在读取镜像拉取凭据');
  });

  it('项目默认必须显式列出仓库，仓库专用只允许一个完整路径', () => {
    expect(registryScope('default', ` ${app} \r\n\n${api}\n${app}`)).toEqual({ repository: '', repositories: [app, api] });
    expect(registryScope('repository', app)).toEqual({ repository: app });
    expect(registryScope('repository', `${app}\n${api}`)).toBeNull();
    for (const bad of ['', 'docker.cnb.cool', 'docker.cnb.cool/org/*', 'other.example/org/app', `${app}:v1`, `${api}@sha256:${'a'.repeat(64)}`]) {
      expect(registryScope('default', bad)).toBeNull();
      expect(registryScope('repository', bad)).toBeNull();
    }
    expect(registryScope('default', `${app}\n${api}:v2`)).toBeNull();
  });

  it('读取测试要求明确的镜像版本', () => {
    expect(isVersionedCnbImage(`${app}:v1`)).toBe(true);
    expect(isVersionedCnbImage(`${api}@sha256:${'b'.repeat(64)}`)).toBe(true);
    for (const bad of [app, `${app}@sha256:123`, 'other.example/org/app:v1', `https://${app}:v1`]) {
      expect(isVersionedCnbImage(bad)).toBe(false);
    }
  });

  it('删除专用凭据时区分清单命中、相似仓库和未配置默认项', () => {
    expect(removalImpact(app, defaults)).toContain('改用项目默认凭据');
    expect(removalImpact(app + '-new', defaults)).toContain('没有可用');
    expect(removalImpact(app)).toContain('没有可用');
    expect(removalImpact('', defaults)).toContain('仓库专用凭据不受影响');
  });

  it('仅保留元数据，未知错误不能回显原始诊断', () => {
    const raw = { ...defaults, username: 'test-login', token: 'test-secret' };
    expect(registryMetadata(raw)).toEqual(defaults);
    expect(() => registryMetadata({ ...defaults, repositories: ['invalid'] })).toThrow();
    expect(registryIssue('registry_denied')).toContain('核对');
    expect(registryIssue('registry_scope_denied')).toContain('授权范围');
    expect(registryIssue('registry_owner_required')).toContain('系统所有者');
    expect(registryIssue(JSON.stringify(raw))).not.toMatch(/test-login|test-secret/);
  });

  it('敏感请求使用同源 JSON，不重试、不转发，错误只携带分类', async () => {
    const endpoint = '/api/projects/demo/registry-credentials';
    const body = { repository: api, username: 'fixture-user', token: 'fixture-secret' };
    const fetch = vi.fn().mockResolvedValue(Response.json({ code: 'registry_invalid_input', ...body }, { status: 400 }));
    vi.stubGlobal('fetch', fetch);
    try {
      const error = await requestRegistry(endpoint, new AbortController().signal, 'PUT', body).catch(e => e);
      expect(error.code).toBe('registry_invalid_input');
      expect(JSON.stringify(error)).not.toMatch(/fixture-user|fixture-secret/);
      expect(fetch).toHaveBeenCalledTimes(1);
      expect(fetch).toHaveBeenCalledWith(endpoint, expect.objectContaining({
        method: 'PUT', mode: 'same-origin', redirect: 'error', cache: 'no-store', body: JSON.stringify(body),
        headers: expect.objectContaining({ 'Content-Type': 'application/json', 'X-CDS-Human-Action': 'manage-registry-credentials' }),
      }));
    } finally { vi.unstubAllGlobals(); }
  });
});
