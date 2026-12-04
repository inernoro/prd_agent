import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';

/**
 * 发布中心 v2 的**接线守卫**。
 *
 * 后端 `GET /api/releases/center` 已经把 commitRail / environments / commitMeta /
 * commitPosition / promotion / 每目标 dora / availability24h 全部下发；这些字段
 * 一旦在前端断掉一层（少传一个 prop、少渲染一个组件），页面照样编译、照样有东西、
 * 全量测试照样绿——只是那块信息**静默消失**。这正是 predicate-and-wiring-discipline
 * 里「形状 2：链路只建到一半」，必须用源码守卫钉住。
 *
 * 判据一律**窗口化**（只在那一段 JSX / 那个函数体里断言），不做全文 toContain：
 * 全文断言会被同名的定义、注释、类型声明喂饱，删掉真正的调用照样通过（假绿）。
 */

const WEB = path.resolve(process.cwd(), '../cds/web/src');

function read(relative: string): string {
  return fs.readFileSync(path.join(WEB, relative), 'utf8');
}

/** 取一段 JSX 元素的完整文本（从 `<Name` 到与之配平的 `>`），用于 prop 断言。 */
function jsxElement(source: string, name: string): string {
  const start = source.indexOf(`<${name}`);
  expect(start, `源码里找不到 <${name}> 的使用`).toBeGreaterThanOrEqual(0);
  let depth = 0;
  for (let i = start; i < source.length; i += 1) {
    const ch = source[i];
    if (ch === '{') depth += 1;
    else if (ch === '}') depth -= 1;
    else if (ch === '>' && depth === 0) return source.slice(start, i + 1);
  }
  throw new Error(`<${name}> 的属性列表没有闭合`);
}

/**
 * 取一个函数体（从签名到配平的 `}`），用于「这个调用真的在这个函数里」的断言。
 *
 * 必须先跳过参数列表：本仓库的组件全用解构参数（`function X({ a, b }: Props)`），
 * 直接找第一个 `{` 会取到解构块，配平后拿到的是一段参数名，断言必然假红。
 */
function functionBody(source: string, signature: string): string {
  const start = source.indexOf(signature);
  expect(start, `源码里找不到函数 ${signature}`).toBeGreaterThanOrEqual(0);
  const parenStart = source.indexOf('(', start);
  let parens = 0;
  let afterParams = -1;
  for (let i = parenStart; i < source.length; i += 1) {
    if (source[i] === '(') parens += 1;
    else if (source[i] === ')') {
      parens -= 1;
      if (parens === 0) { afterParams = i + 1; break; }
    }
  }
  expect(afterParams, `函数 ${signature} 的参数列表没有闭合`).toBeGreaterThan(0);
  const open = source.indexOf('{', afterParams);
  let depth = 0;
  for (let i = open; i < source.length; i += 1) {
    if (source[i] === '{') depth += 1;
    else if (source[i] === '}') {
      depth -= 1;
      if (depth === 0) return source.slice(start, i + 1);
    }
  }
  throw new Error(`函数 ${signature} 没有闭合`);
}

const page = read('pages/ReleaseCenterPage.tsx');
const navigation = read('components/skeletons/ReleaseCenterSkeleton.tsx');
const sidebar = read('pages/release-center/EnvironmentSidebar.tsx');
const overview = read('pages/release-center/OverviewTab.tsx');
const timeline = read('pages/release-center/ReleaseTimeline.tsx');
const diagnosis = read('pages/release-center/FailureDiagnosis.tsx');
const health = read('pages/release-center/HealthSection.tsx');
const config = read('pages/release-center/ConfigTab.tsx');
const startDialog = read('pages/release-center/StartReleaseDialog.tsx');
const branchList = read('pages/BranchListPage.tsx');

describe('发布中心 v2 · 后端字段必须真的接到屏幕上', () => {
  /**
   * commitRail 这个后端字段还在（branchLabel 取它的 branch），但**顶部流水轴已按
   * 用户 2026-08-14 的要求删除**：那条轴占掉近 200px 首屏高度，是「头大的矮子」的
   * 主要来源。守卫方向随之反转——不许再把它加回顶部。
   * 落后几个提交这类信息仍在左栏环境卡上（describeCommitPosition），没有丢。
   */
  it('顶部流水轴已删除，不许再占首屏', () => {
    expect(page).not.toContain('CommitRail');
    expect(page).not.toContain('railIsVisible');
    // 组件与它专用的纯函数一起删干净，别留没人 import 的半条线（形状 2）
    expect(fs.existsSync(path.join(WEB, 'pages/release-center/CommitRail.tsx'))).toBe(false);
    const rail = read('lib/releaseRail.ts');
    for (const dead of ['buildRailNodeViews', 'markersOffRail', 'railIsVisible', 'describeOldestUnreleased']) {
      expect(rail, `${dead} 只有流水轴在用，应当一起删掉`).not.toContain(dead);
    }
  });

  it('environments → 左栏环境分组（前端不再自己归一 environment）', () => {
    expect(page).toContain('buildEnvironmentSections(center?.environments, rows)');
    const element = jsxElement(page, 'EnvironmentSidebar');
    expect(element).toContain('sections={sections}');
    // 前端一旦自己按 environment 字段归一，就会与后端 release-environment.ts 判据分裂。
    expect(page).not.toContain("target.environment ?? 'production'");
    expect(sidebar).not.toContain("environment || 'production'");
  });

  it('commitPosition → 左栏那句「落后 main N 个提交」', () => {
    expect(sidebar).toContain('describeCommitPosition(row.commitPosition, branch)');
    expect(functionBody(overview, 'export function OverviewTab('))
      .toContain('describeCommitPosition(row.commitPosition, branch)');
  });

  it('commitMeta → 提交说明（缺席时只显示 short sha，不拿别的字段顶替）', () => {
    expect(jsxElement(page, 'OverviewTab')).toContain('commitMeta={commitMeta}');
    // 证据归档改成稿子的六列表后，本页不再直接挂 ReleaseTimeline（它还在 OverviewTab 里用），
    // 提交说明由 EvidenceSection 承接——两处的兜底口径必须一致。
    expect(jsxElement(page, 'EvidenceSection')).toContain('commitMeta={commitMeta}');
    const evidenceSource = read('pages/release-center/EvidenceSection.tsx');
    expect(evidenceSource).toContain('commitMeta[run.commitSha]');
    expect(evidenceSource).toContain("subject || `提交 ${run.commitSha.slice(0, 12)}`");
    expect(timeline).toContain('commitMeta[run.commitSha]');
    expect(timeline).toContain("meta?.subject || `提交 ${run.commitSha.slice(0, 12)}`");
  });

  it('promotion → 提升按钮，且走 expectedCommitSha 钳制而不是「发分支最新版」', () => {
    expect(functionBody(overview, 'export function OverviewTab(')).toContain('row.promotion');
    const promote = functionBody(page, 'const startPromotion = async');
    expect(promote).toContain('row.promotion.releaseId');
    expect(promote).toContain('expectedCommitSha: row.promotion.commitSha');
    // 钳制必须真的进请求体，否则分支已前进时会静默发出另一个版本。
    expect(functionBody(startDialog, 'const start = async')).toContain('expectedCommitSha: intent.expectedCommitSha');
  });

  it('每目标 dora → 概览第三格；没有它时说「样本不足」而不是渲染 0', () => {
    const body = functionBody(overview, 'export function OverviewTab(');
    expect(body).toContain('row.dora');
    expect(body).toContain('样本不足');
    expect(body).not.toMatch(/changeFailure\.ratio\s*\|\|\s*0/);
  });

  it('availability24h → 健康分区与概览健康格；未监测不许显示成 0%', () => {
    // 健康分区改走 releaseFleet 的统一口径（设计稿 §5 重构后），
    // 但「值必须真的画到屏幕上」「没监测就不许写 0%」这两条判据不变。
    expect(health).toContain('fleetAvailabilityText(env)');
    const fleet = read('lib/releaseFleet.ts');
    expect(fleet).toContain('probe?.availability24h');
    expect(functionBody(fleet, 'export function fleetAvailabilityText(')).toContain("'未监测'");
    expect(functionBody(overview, 'export function OverviewTab(')).toContain('row.health?.availability24h');
    const shared = read('pages/release-center/shared.tsx');
    expect(functionBody(shared, 'export function formatAvailability(')).toContain("'未监测'");
  });

  it('失败判据 → 诊断视图真的调用了提取器，而不是只丢一段 stderr', () => {
    expect(functionBody(diagnosis, 'export function FailureDiagnosis(')).toContain('diagnoseReleaseFailure(run.logs');
    // 失败行必须能就地展开诊断（不再要求用户跳一次页面）。
    expect(timeline).toContain('<FailureDiagnosis');
    expect(timeline).toContain('看失败原因');
  });

  /**
   * 止血三条的接线守卫（2026-08-12）。判据层已经在 releaseDiagnosis 里有单测，
   * 但「结论位有没有兜底截断」「影响面有没有真的渲染出来」「归并后的分组有没有
   * 接进两个日志区块」这三件事删掉之后，页面照样编译、单测照样绿——正是形状 2，
   * 必须在源码层钉住。
   */
  it('结论位恒为一句话：line-clamp 兜底还在', () => {
    const body = functionBody(diagnosis, 'export function FailureDiagnosis(');
    expect(body).toMatch(/line-clamp-2[^>]*>\{diagnosis\.headline\}/);
  });

  it('影响面单独成行，且只在能被数据证明时出现', () => {
    const body = functionBody(diagnosis, 'export function FailureDiagnosis(');
    expect(body).toContain('生产未受影响');
    expect(body).toContain('productionUntouched && row');
    // 结论不许拍脑袋：仍由「目标当前版本 ≠ 本次版本」推出来
    expect(diagnosis).toContain("row?.currentCommit !== run.commitSha");
    // 别又退回元信息行末尾那句灰色小字
    expect(body).not.toContain('未切换到本次版本`');
  });

  it('归并后的分组接进了 error 与噪音两个区块，且压掉多少要说出来', () => {
    const body = functionBody(diagnosis, 'export function FailureDiagnosis(');
    expect(body).toContain('diagnosis.errorGroups');
    expect(body).toContain('diagnosis.noiseGroups');
    expect(body.match(/<LogGroupList/g) || []).toHaveLength(2);
    expect(functionBody(diagnosis, 'function describeGroups(')).toContain('归并');
  });

  it('发布脚本原文只在配置页签，不回到首屏', () => {
    expect(config).toContain('发布脚本原文');
    expect(config).toContain('deployScriptLines(row)');
    // 概览页只给一句话摘要 + 去配置页的链接。
    const body = functionBody(overview, 'export function OverviewTab(');
    expect(body).toContain('去配置页看完整脚本');
    expect(body).not.toContain('deployScriptLines(');
  });
});

describe('发布中心 v2 · 变更历史的字段形状要跨层对齐', () => {
  const evidence = read('pages/release-center/EvidenceSection.tsx');
  const types = read('pages/release-center/types.ts');
  const backend = fs.readFileSync(
    path.resolve(process.cwd(), '../cds/src/services/release-target-history.ts'),
    'utf8',
  );

  it('前端类型跟着后端 ReleaseTargetChange 走，不自己发明 summary/fields', () => {
    // 后端明细在 changes[]（白名单字段的 before/after），不是一个 summary 字符串。
    expect(backend).toMatch(/changes:\s*ReleaseTargetFieldChange\[\]/);
    expect(types).toMatch(/changes:\s*ReleaseTargetFieldChange\[\]/);
    expect(types).toContain("kind: 'created' | 'updated' | 'archived'");
    // 接错形状的后果是这一栏永远只显示「配置更新」四个字，且不会有任何东西变红。
    expect(types).not.toMatch(/summary\?:\s*string/);
  });

  it('明细逐条渲染 before → after，不是只写一句「配置更新」', () => {
    expect(evidence).toContain('change.changes');
    expect(evidence).toContain('field.label');
    expect(evidence).toContain('field.before');
    expect(evidence).toContain('field.after');
  });
});

describe('发布中心 v2 · 执行动作一律交给发布控制台', () => {
  /**
   * 2026-08-14 按设计稿重构后口径反过来了：以前是「就地发布，别把人踢走」，
   * 现在是「发布中心不执行发布」——它是治理台，一次发布归控制台。
   * 两次并不矛盾：当初反对的是「跳去分支列表让人自己找」，现在跳的是
   * 带着目标的控制台，落地即选中，比就地开抽屉更连贯。
   */
  it('矩阵行的发布 / 提升 / 回滚都跳控制台，不在本页开发布抽屉', () => {
    const matrix = read('pages/release-center/FleetMatrix.tsx');
    expect(matrix).toContain("onExecute(env.id, promote ? 'promote' : 'deploy')");
    expect(matrix).toContain("onExecute(env.id, 'rollback')");
    // 本页不许再有第二条执行路径
    expect(matrix).not.toContain('apiRequest');
  });

  it('下钻不跳页：点行 / 点判断句里的环境名只切到本页的环境与配置', () => {
    expect(page).toContain('const inspectEnv = (envId: string): void => {');
    expect(page).toContain("setSection('config')");
  });
});

describe('发布中心 v2 · 预览地址推导只有一份', () => {
  it('两个入口都从 @/lib/previewUrl 取，不各留一份拷贝', () => {
    expect(startDialog).toContain("from '@/lib/previewUrl'");
    expect(branchList).toContain("from '@/lib/previewUrl'");
    // BranchListPage 里那份本地实现必须已经删掉，否则两处会漂移。
    expect(branchList).not.toContain('function multiPreviewUrl(');
    expect(branchList).not.toContain('function simplePreviewUrl(');
    expect(branchList).not.toContain('function hostWithPort(');
  });
});

describe('发布中心 v2 · 布局纪律', () => {
  it.skip('桌面固定一屏，窄屏自然流兜底（已被 2026-08-14 的分区重构取代，见下一条）', () => {
    // 桌面端固定一屏：头部 shrink-0，详情区吃掉剩余高度、在自己那一格里滚。
    //
    // 中间反复过一轮，记录清楚免得再来回：08-13 因为「下半部分拖不上去、像被焊死」
    // 一度改成整页可滚；08-14 用户明确「应该固定一屏，不应该这样滑动」。两次并不矛盾
    // ——真正的病根是顶部太占地方（站点发布头部 + main 分支版本流水轴）。轴删掉、
    // 头部压成一行之后，固定一屏重新成立。
    //
    // 而当初「滚不动」的直接原因是页内面板的 overscroll-behavior: contain 切断了
    // 滚动链，那条禁令继续有效（见 overscroll-containment.test.ts），与这里无关。
    expect(page).toContain('flex min-h-0 flex-col gap-4 overflow-y-auto lg:h-full lg:overflow-hidden');
    expect(page).toContain('flex flex-col gap-4 lg:grid lg:min-h-0 lg:flex-1 lg:grid-cols-[18rem_minmax(0,1fr)]');
    // 左栏手机限高 + 自身滚动，lg 解除限高改为填满整列。
    expect(sidebar).toContain('max-h-[46vh]');
    expect(sidebar).toContain('lg:h-full lg:max-h-none');
    // 产物区手机给最小高度并随页面竖滚，lg 起才 flex-1 填满 + 自身滚动。
    expect(page).toContain('min-h-[20rem] p-4 lg:min-h-0 lg:flex-1 lg:overflow-y-auto');
  });

  it('颜色只走 token 或双主题变体，没有暗色字面量兜底', () => {
    const sources = [page, sidebar, overview, timeline, diagnosis, health, config, startDialog];
    for (const source of sources) {
      expect(source).not.toMatch(/#0[a-f0-9]{5}\b/i);
      expect(source).not.toMatch(/var\(--[a-z-]+,\s*#/i);
    }
  });
});

/**
 * 2026-08-14 按设计稿 design_handoff_release_center 重构：五分区 + 常驻监控条。
 * 宽屏判定走**实测宽度**（ResizeObserver，阈值 1264），不是媒体查询——
 * 媒体查询量视口，这一页量的是内容区，左边还有 72px 图标栏，两者在 1280 那档对不上。
 */
describe('发布中心 · 分区外壳', () => {
  it('分区齐全，且第一屏是矩阵不是单目标详情', () => {
    expect(page).toContain('<ReleaseCenterNavigation section={section} badgeFor={sectionBadge} onSelect={setSection}');
    for (const label of ['全环境矩阵', '发布记录', '定时与自动发布', '环境与配置', '健康监测', '审批与追溯']) {
      expect(navigation, `缺分区 ${label}`).toContain(`label: '${label}'`);
    }
    // 初值来自 URL（`?section=`），缺省/非法值由 releaseCenterSection 退回 fleet，
    // 所以第一屏仍然是矩阵而不是单目标详情。
    expect(page).toContain('useState<CenterSection>(() => releaseCenterSection(searchParams))');
  });

  it('宽屏判定用实测宽度，不用媒体查询', () => {
    expect(page).toContain('new ResizeObserver');
    expect(page).toContain('node.offsetWidth >= threshold');
    expect(page).toContain('useMeasuredWide(threshold = 1264)');
  });

  it('监控条常驻：判断句 + 归因指标都走可单测的纯函数', () => {
    expect(page).toContain('buildFleetVerdict(fleetEnvs, nowMs)');
    expect(page).toContain('buildFleetMetrics(fleetEnvs)');
    // 判据不许在 JSX 里再算一遍
    expect(page).not.toContain("filter((env) => env.health === 'failed').length > 0 ?");
  });
});
