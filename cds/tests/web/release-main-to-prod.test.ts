/** 发布中心第一屏：main → 正式环境。只测「现在该做什么」这些判断，画面由真实走查覆盖。 */
import { describe, expect, it } from 'vitest';
import { nextStep, productionEnv, type HubData } from '../../web/src/pages/release-hub/hubModel.js';
import { connectChecks, plainReason } from '../../web/src/pages/release-hub/ConnectProd.js';
import { methodOptions } from '../../web/src/pages/release-hub/ReleaseMethod.js';
import { rowAction, type OverviewProject } from '../../web/src/pages/release-hub/HubAllProjects.js';

const sha = (c: string) => c.repeat(40);
const version = (c: string, releasable = true) => ({ sha: sha(c), short: c.repeat(7), subject: c, author: '', at: '', envIds: [], rolling: [], failed: [], releasable, onMain: true });
const prod = (extra: object = {}) => ({ id: 'prod', name: '云杉生产', kind: 'production', primary: true, health: { status: 'healthy' }, commit: sha('a'), trail: [], ...extra });
const hub = (environments: object[], extra: object = {}) => ({ project: { id: 'p', name: 'p', repo: '', mainBranch: 'main' }, main: { branchId: 'b', status: 'running', commit: sha('c') },
  versions: [version('c'), version('b'), version('a')], branches: [], orders: [], environments, ...extra }) as unknown as HubData;

describe('main → 正式环境：现在该做什么', () => {
  it('没接上就先接；只有客户环境或预发也算没接上', () => {
    expect(nextStep(hub([])).kind).toBe('connect');
    const others = hub([prod({ kind: 'customer', primary: false }), prod({ id: 's', kind: 'staging', primary: false })]);
    expect(productionEnv(others)).toBeUndefined();
    expect(nextStep(others).kind).toBe('connect');
  });
  it('有新提交就发 main 正跑着的那一版，并说清差几个；同一版就不给按钮', () => {
    expect(nextStep(hub([prod()]))).toMatchObject({ kind: 'release', commit: sha('c'), ahead: 2, button: '发布到正式环境' });
    expect(nextStep(hub([prod({ commit: undefined })]))).toMatchObject({ kind: 'release', commit: sha('c') });
    expect(nextStep(hub([prod({ commit: sha('c') })]))).toMatchObject({ kind: 'none', button: '' });
  });
  it('main 正在重新部署时退到最近能发的一版；一版都没有就先去部署', () => {
    expect(nextStep(hub([prod()], { main: { branchId: 'b', status: 'building', commit: sha('c') }, versions: [version('c', false), version('b'), version('a')] }))).toMatchObject({ kind: 'release', commit: sha('b'), ahead: 1 });
    expect(nextStep(hub([prod()], { main: undefined, versions: [version('c', false)] })).kind).toBe('deploy-main');
  });
  it('main 没跑起来时不说「和 main 是同一版」', () => {
    const idle = nextStep(hub([prod({ commit: sha('c') })], { main: undefined }));
    expect(idle).toMatchObject({ kind: 'none', text: expect.stringContaining('还没在 CDS 上跑起来') });
    expect(idle.text).not.toContain('同一版');
    const broken = nextStep(hub([prod({ commit: sha('b') })], { main: { branchId: 'b', status: 'error', commit: sha('c') }, versions: [version('c', false), version('b')] }));
    expect(broken.text).toContain('现在跑的那版还发不了');
  });
  it('在发、等批准、上次失败，各有各的动作；计划中的不挡着现在发', () => {
    const activity = (state: string) => ({ activity: { state, orderId: 'o', by: 'user:1:lin', commit: sha('c'), wave: 1, waveCount: 1 } });
    expect(nextStep(hub([prod(activity('running'))])).kind).toBe('watch');
    expect(nextStep(hub([prod(activity('awaiting-approval'))]))).toMatchObject({ kind: 'approve', text: expect.stringContaining('另一位成员') });
    expect(nextStep(hub([prod(activity('scheduled'))])).kind).toBe('release');
    expect(nextStep(hub([prod({ lastFailure: { commit: sha('c'), reason: '磁盘满了', blocks: [] } })]))).toMatchObject({ kind: 'retry', text: expect.stringContaining('磁盘满了') });
    expect(nextStep(hub([prod({ lastFailure: { commit: sha('b'), reason: 'x', blocks: [] } })])).kind).toBe('release');
  });
});

describe('接上正式环境', () => {
  const ctx = { branch: 'main', repo: 'example/shop', dir: '/opt/shop' };
  const item = (id: string, status: 'pass' | 'fail' | 'warn', message = '', blocking = status === 'fail') => ({ id, label: id, status, message, blocking });
  it('目录不在：说人话、给命令，脚本找不到不算成另一个问题', () => {
    const rows = connectChecks([item('ssh', 'pass'), item('remote-repository', 'fail', 'ssh exec exit=1 bash: cd: /opt/shop: No such file or directory'), item('scripts', 'fail', 'ssh exec exit=1 (no output captured)'), item('branch', 'pass')], ctx);
    expect(rows.map((r) => [r.id, r.state])).toEqual([['ssh', 'ok'], ['repo', 'bad'], ['method', 'skip'], ['version', 'ok']]);
    expect(rows[1]).toMatchObject({ text: '服务器上还没有 /opt/shop 这个目录', command: 'git clone https://github.com/example/shop.git /opt/shop' });
  });
  it('没归进四项但会拦住发布的，照样列出来；提醒不列', () => {
    const rows = connectChecks([item('ssh', 'pass'), item('disk', 'fail', '还差 2GB'), item('staging', 'warn', '预发没跑过')], ctx);
    expect(rows.find((r) => r.id === 'disk')).toMatchObject({ state: 'bad', text: '还差 2GB' });
    expect(rows.some((r) => r.id === 'staging')).toBe(false);
  });
  it('服务器的原话翻成能照做的一句；认不得的保留原意', () => {
    expect(plainReason('ssh', 'All configured authentication methods failed', '/x')).toContain('公钥');
    expect(plainReason('ssh', 'connect ECONNREFUSED 10.0.0.1:22', '/x')).toContain('端口');
    expect(plainReason('ssh', '服务器凭据不存在: k1', '/x')).toBe('服务器凭据不存在: k1');
  });
  it('怎么发布只列仓库里真有的；Compose 和静态站要人点，不自动选', () => {
    const found = { candidates: [
      { mode: 'project-script', confidence: 'manual', strategy: { mode: 'project-script', scriptFile: 'cds-release.sh' } }, { mode: 'managed-script', confidence: 'manual', strategy: { mode: 'managed-script', script: '' } },
      { mode: 'generated-compose', confidence: 'high', strategy: { mode: 'generated-compose', composeFile: 'compose.yml', composeProject: 'x' } }] } as never;
    expect(methodOptions(found).map((o) => [o.strategy.mode, o.auto])).toEqual([['generated-compose', false]]);
  });
});

describe('全部项目的一行', () => {
  const row = (state: OverviewProject['state'], extra: object = {}) => ({ id: 'p', name: 'p', mainBranch: 'main', state, others: 0, production: { id: 'prod', name: '', health: 'healthy', behind: 3, orderId: 'o', ...extra } }) as OverviewProject;
  it('发得了的才给主按钮；没接上的直接进到接上；自己发起的不叫自己去批准', () => {
    expect(rowAction(row('behind'))).toMatchObject({ primary: true, text: '差 3 个提交', go: { release: 'main' } });
    expect(rowAction(row('unconnected'))).toMatchObject({ primary: false, go: { connect: '1' } });
    expect(rowAction(row('approval')).button).toBe('去批准');
    expect(rowAction(row('approval', { mine: true })).button).toBe('查看');
    expect(rowAction({ ...row('no-main'), main: { status: 'building', releasable: false } }).text).toBe('main 正在部署');
  });
});
