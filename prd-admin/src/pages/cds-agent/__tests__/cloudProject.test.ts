import { describe, expect, it } from 'vitest';
import { CLOUD_APP, idleProjectLabel, projectLinks, projectProfile, projectSource } from '../cloudProject';

const connection = { id: 'c', partner: 'cds', projectId: 'app', partnerBaseUrl: 'https://cds.example.com', status: 'active' };
const session = { connectionId: 'c', cdsProjectId: 'app', gitRef: 'feature/signup' };

describe('轻应用连接', () => {
  it('空闲项目区分首次输入与续改，运行中、超时和共享会话沿用原状态', () => {
    const project = { clientApp: CLOUD_APP, cdsSessionId: 'conversation' };
    expect(idleProjectLabel({ clientApp: CLOUD_APP }, 'idle')).toBe('等待需求');
    expect(idleProjectLabel(project, 'idle')).toBe('可继续修改');
    expect(idleProjectLabel(project, 'running')).toBeNull();
    expect(idleProjectLabel(project, 'timed_out')).toBeNull();
    expect(idleProjectLabel({ cdsSessionId: 'shared' }, 'idle')).toBeNull();
  });

  it('只用绑定的项目模型，不借用共享池或其他项目的凭据', () => {
    const shared = { id: 'shared', runtime: 'claude-sdk', protocol: 'anthropic', hasApiKey: true, baseUrl: 'https://gateway.test' };
    const own = { ...shared, id: 'own' };
    expect(projectProfile('own', [shared, own])).toBe(own);
    expect(projectProfile('own', [shared])).toBeNull();
    expect(projectProfile('own', [shared, { ...own, hasApiKey: false }])).toBeNull();
    expect(projectProfile('own', [{ ...own, protocol: 'openai-compatible' }])).toBeNull();
  });

  it('专用运行池只执行任务，设计和预览打开原应用项目', () => {
    const pool = { ...connection, projectId: 'pool', codeProjectId: 'app' };
    const job = { ...session, cdsProjectId: 'pool' };
    expect(projectLinks([pool], job)).toEqual(projectLinks([connection], session));
    expect(projectLinks([pool], session)).toBeNull();
    expect(projectLinks([{ ...pool, codeProjectId: '../bad' }], job)).toBeNull();
  });
  it('只定位原分支，不调用会自动建分支的 preview 参数', () => {
    const links = projectLinks([connection], session)!;
    expect(links.design).toBe('https://cds.example.com/design?project=app&panel=skills');
    expect(links.preview).toBe('https://cds.example.com/branches/app?focusRef=feature%2Fsignup');
    expect(new URL(links.preview).searchParams.has('preview')).toBe(false);
  });
  it('仅工作区授权可以跳到 CDS 由其校验权限，不向链接传递凭据', () => {
    expect(projectLinks([{ ...connection, workspaceOnly: true }], session)?.design).toBe('https://cds.example.com/design?project=app&panel=skills');
  });
  it('不在失效连接和其他项目上打开项目管理', () => {
    for (const change of [{ id: 'unrelated' }, { partner: 'other' }, { projectId: 'other' },
      { status: 'revoked' }, { partnerBaseUrl: 'javascript:bad' }, { partnerBaseUrl: 'https://user:pwd@example.org' }]) {
      expect(projectLinks([{ ...connection, ...change }], session)).toBeNull();
    }
  });
  it('只接受现有工作区支持的代码来源，拒绝凭据与路径穿越', () => {
    expect(projectSource('https://github.com/org/app.git', 'feature/signup')).toEqual({ gitRepository: 'org/app', gitRef: 'feature/signup' });
    expect(projectSource('https://token@github.com/org/app', 'main')).toBeNull();
    for (const bad of ['../main', 'foo/.git', '-b', 'foo?preview=main', 'x.lock', '']) expect(projectSource('org/app', bad)).toBeNull();
  });
});
