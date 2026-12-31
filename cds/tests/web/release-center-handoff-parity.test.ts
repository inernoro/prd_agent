import fs from 'node:fs';
import path from 'node:path';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';

import { TopBarProjectSwitcher } from '../../web/src/components/layout/TopBarProjectSwitcher';
import { RELEASE_CENTER_SECTIONS, releaseCenterSection } from '../../web/src/lib/releaseCenter';

/**
 * 发布中心 vs 设计稿 design_handoff_release_center 的**元素齐全度核对**。
 *
 * 用户 2026-08-14：「按照稿子做，你不要自由发挥……我需要一比一复刻，至少元素一致，
 * 而且你得校验看看」。前一版我用现成的四个 tab 顶替了稿子的四个分区，元素对不上。
 * 这条守卫把稿子里点名的元素逐条列出来——**少一个就红**，省得下次又靠印象说「做了」。
 *
 * 只核对「元素在不在」，不核对像素：像素靠截图看，元素靠这里兜。
 */

const WEB = path.resolve(process.cwd(), '../cds/web/src');
const read = (rel: string): string => fs.readFileSync(path.join(WEB, rel), 'utf8');

const page = read('pages/ReleaseCenterPage.tsx');
const navigation = read('components/skeletons/ReleaseCenterSkeleton.tsx');
const matrix = read('pages/release-center/FleetMatrix.tsx');
const config = read('pages/release-center/EnvConfigSection.tsx');
const health = read('pages/release-center/HealthSection.tsx');
const evidence = read('pages/release-center/EvidenceSection.tsx');

describe('稿子 §0 全局外壳', () => {
  it('顶栏：发布中心（回主页面）/ 规则与配置 + 项目胶囊 + 新建环境 + 发布工作台', () => {
    const topbar = page.match(/<TopBar\b[\s\S]*?(?=<Workspace\b)/)?.[0] ?? '';
    const crumbs = topbar.match(/<Crumb\b[\s\S]*?\]\}/)?.[0] ?? '';
    expect(crumbs).toContain("{ label: 'CDS', href: '/project-list' }");
    expect(crumbs).toMatch(/\{ label: '发布中心', href: [^\n]+\},\s*\{ label: '规则与配置' \},\s*\{\s*label: '',\s*dropdown:\s*\(\s*<TopBarProjectSwitcher\b/);
    expect(page).not.toContain('环境生命周期');
    expect(topbar).toMatch(/新建环境\s*<\/Button>/);
    expect(topbar).toMatch(/发布工作台\s*<\/Link>/);

    // 项目选择器位于标题后。用页面传入的名称核对原生控件，避免只检查组件名。
    const switcher = crumbs.match(/<TopBarProjectSwitcher\b[\s\S]*?\/>/)?.[0] ?? '';
    const ariaLabel = switcher.match(/\bariaLabel="([^"]+)"/)?.[1];
    expect(ariaLabel).toBe('项目');
    expect(switcher).toContain('projects={projects}');
    expect(switcher).toContain('onChange=');
    const html = renderToStaticMarkup(createElement(TopBarProjectSwitcher, {
      ariaLabel, value: 'map', projects: [{ id: 'map', name: 'MAP' }], onChange() {},
    }));
    expect(html).toMatch(/<select\b[^>]*\baria-label="项目"/);
    expect(html).toContain('全部项目');
    expect(html).toContain('MAP');
  });

  it('分区导航齐全，且带计数角标', () => {
    expect(page).toContain('<ReleaseCenterNavigation section={section} badgeFor={sectionBadge} onSelect={setSection}');
    for (const label of ['全部环境', '发布记录', '定时与自动发布', '环境与配置', '健康监测', '审批与追溯']) {
      expect(navigation, `缺分区 ${label}`).toContain(`label: '${label}'`);
    }
    expect(page).toContain('sectionBadge');
    expect(page).toContain('未监测');
  });

  /** 稿子 Interactions：分区映射成 `?section=…`，一条链接就能把这一屏发给别人。 */
  it('分区可分享：?section= 双向绑定，非法值退回 fleet', () => {
    expect(RELEASE_CENTER_SECTIONS).toEqual(['fleet', 'evidence', 'rules', 'config', 'health', 'trace']);
    for (const id of RELEASE_CENTER_SECTIONS) {
      expect(releaseCenterSection(new URLSearchParams(`section=${id}`))).toBe(id);
    }
    expect(releaseCenterSection(new URLSearchParams())).toBe('fleet');
    expect(releaseCenterSection(new URLSearchParams('section=nope'))).toBe('fleet');
    // 页面两头都接上了：初值读 URL，切换写回 URL（replace，不堆历史）
    expect(page).toContain('useState<CenterSection>(() => releaseCenterSection(searchParams))');
    expect(page).toContain('setSearchParams(');
    expect(page).toContain('{ replace: true }');
  });
});

/**
 * 分区必须真的挂上对应组件——这条守卫是补上一次的漏。
 *
 * 上一轮我把三个分区组件都写好了、也都 import 了，parity 守卫逐条读文件内容全绿，
 * 部署后打开「证据归档」看到的却还是旧的 ReleaseTimeline：EvidenceSection 被渲染在
 * 它下面，第一屏根本看不见。**只读组件文件的守卫证明不了页面在用它**
 * （predicate-and-wiring-discipline 形状 2）。所以这里断言的是「哪个分区渲染哪个组件」，
 * 并且明确禁止旧组件回到这几个分区里。
 */
describe('分区 → 组件的接线', () => {
  const branchOf = (id: string): string => {
    const start = page.indexOf(`section === '${id}' ? (`);
    expect(start, `页面里找不到 section === '${id}' 的分支`).toBeGreaterThanOrEqual(0);
    return page.slice(start, start + 1400);
  };

  it('每个分区渲染稿子指定的那个组件', () => {
    expect(branchOf('fleet')).toContain('<FleetMatrix');
    expect(branchOf('config')).toContain('<EnvConfigSection');
    expect(branchOf('health')).toContain('<HealthSection');
    expect(branchOf('evidence')).toContain('<EvidenceSection');
  });

  it('证据归档只有一张表：旧的 ReleaseTimeline 不许再出现在本页', () => {
    // 同一批 run 渲染两遍（时间线 + 六列表）比任意一张都糟。时间线独有的能力
    // 已折进 EvidenceSection，所以本页连 import 都不该再有值引用。
    expect(page).not.toContain('<ReleaseTimeline');
    expect(page).toContain("import type { TimelineFilter }");
  });

  it('筛选口径只有一份：页面不再自己过滤一遍 failed', () => {
    // 页面先过滤、再把过滤结果交给同样会过滤的分区，会让「全部 N」显示成过滤后的条数。
    expect(page).not.toContain('historyRuns');
    expect(evidence).toContain('isReleaseFailed(run.status)');
  });
});

/** 用户 2026-12-05：「面板就是面板，就是功能和状态和操作」，不要左上角一大段文字。 */
describe('面板只放功能、状态和操作', () => {
  it('第一屏没有整句判断和数据说明', () => {
    for (const gone of ['buildFleetVerdict', 'buildFleetMetrics', 'cds-verdict-pulse', '数据截至', '去处理 ']) {
      expect(page, gone).not.toContain(gone);
    }
  });

  it('状态数可以点，点了就筛', () => {
    expect(matrix).toContain('data-fleet-status={item.key}');
    expect(matrix).toContain('fleetHasStatus(env, status)');
  });
});

describe('全部环境', () => {
  it('七列表头齐全，原来十列的内容都还在', () => {
    for (const col of ['环境', '健康', '线上版本', '最近发布', '下次自动发布', '近 30 天', '操作']) {
      expect(matrix, `缺列 ${col}`).toContain(`>${col}</span>`);
    }
    for (const value of ['fleetTypeText(env.type)', 'fleetAvailabilityText(env)', 'env.liveSha.slice(0, 7)', 'fleetBehindText(env)', 'env.dora.deploys', 'env.lastRelease.by', 'env.promotableSha']) {
      expect(matrix, `丢了 ${value}`).toContain(value);
    }
  });

  it('五种排序 chip 与默认严重度', () => {
    for (const label of ['严重度', '名称', '类型', '落后提交', '最近发布']) {
      expect(read('lib/releaseFleet.ts'), `缺排序 ${label}`).toContain(`label: '${label}'`);
    }
    expect(page).toContain("useState<FleetSortKey>('severity')");
  });

  it('单元格文案分级：类型 / 健康 / 缺数据都按稿子的词', () => {
    const fleet = read('lib/releaseFleet.ts');
    for (const word of ['生产', '预发', '其它', '健康', '异常', '未监测', '已是最新', '无法计算']) {
      expect(fleet, `缺文案 ${word}`).toContain(`'${word}'`);
    }
    expect(matrix).toContain('未发布过');
    expect(matrix).toContain('从未发布');
    expect(matrix).toContain('样本不足');
  });

  it('徽标：主目标 / 未启用 / 可提升', () => {
    for (const word of ['主目标', '未启用', '可提升 ']) expect(matrix, `缺徽标 ${word}`).toContain(word);
  });

  it('操作列三个控件，停用与不可回滚各自置灰并说明原因', () => {
    expect(matrix).toContain("'提升版本' : '发布'");
    expect(matrix).toContain('回滚');
    expect(matrix).toContain('该环境已停用，启用后才能发布');
    expect(matrix).toContain('这个环境没有可回滚的历史版本');
    expect(matrix).toContain('opacity-45');
    expect(matrix).toContain('opacity-40');
  });

  it('行状态：失败行整行底色、未启用行降透明、整行可点且行内按钮 stopPropagation', () => {
    // 底色改走语义 token（bad-soft）——它自己会翻主题，不再需要 dark: 对。
    expect(matrix).toContain("env.health === 'failed' ? 'bg-bad-soft'");
    expect(matrix).toContain("env.enabled ? '' : 'opacity-55'");
    expect(matrix).toContain('event.stopPropagation()');
  });

  it('窄屏塌成单列卡片，按钮 2.75rem 命中区，不横向滚动', () => {
    expect(matrix).toContain("tall ? '[&_button]:h-11'");
    expect(matrix).toContain('grid-cols-[5.75rem_minmax(0,1fr)]');
    expect(matrix).not.toContain('overflow-x-auto');
  });
});

describe('稿子 §3 环境与配置（唯一写入口）', () => {
  it('头部：标题 + 唯一写入口徽标 + 未保存提示 + 保存策略', () => {
    expect(config).toContain('唯一写入口');
    expect(config).toContain('有未保存更改');
    expect(config).toContain('保存策略');
  });

  it('五个字段齐全，命令类走代码底色', () => {
    for (const label of ['发布模式', '站点目录', '部署命令', '健康检查地址', '回滚命令']) {
      expect(config, `缺字段 ${label}`).toContain(`label="${label}"`);
    }
    expect(config).toContain('CODE_CONTROL');
    expect(config).toContain('未配置');
    // 没填回滚命令时后端会重新发布历史成功版本，不能写成不支持
    expect(config).not.toContain('该环境不支持回滚');
    expect(config).toContain('留空则重新发布历史成功版本');
  });

  /**
   * 真实数据里部署命令是整段 shell 脚本。`<input>` 设值时会吃掉换行，
   * 用户改一个字母保存下去就把生产脚本压成了一行——编译、类型、测试全都发现不了。
   */
  it('命令类字段必须是 textarea，不能用 input（换行会被吃掉）', () => {
    for (const label of ['部署命令', '回滚命令']) {
      const at = config.indexOf(`<Field label="${label}"`);
      expect(at, `找不到 ${label} 的控件`).toBeGreaterThanOrEqual(0);
      const control = config.slice(at, config.indexOf('</Field>', at));
      expect(control, `${label} 用了 input，多行脚本会被压平`).toContain('<textarea');
      expect(control).not.toContain('<input');
    }
    // 生效序列预览要限高，否则整段脚本会把下面的内容挤没
    expect(config).toContain('max-h-[16.25rem]');
  });

  it('两个开关卡片，轨道与滑块尺寸照稿子', () => {
    expect(config).toContain('设为主目标');
    expect(config).toContain('启用该环境');
    expect(config).toContain('h-[1.1875rem] w-[2.125rem]');
    expect(config).toContain('h-[0.9375rem] w-[0.9375rem]');
    expect(config).toContain('left: on ? 17 : 2');
  });

  it('底部生效序列预览，缺命令时明说发不了', () => {
    expect(config).toContain('生效序列预览');
    expect(config).toContain('curl -sf');
    expect(config).toContain('未配置部署命令，保存前无法发布');
  });

  /** 草稿按环境隔离：不隔离的话在 A 改一半切到 B，会把 A 的值保存到 B 上。 */
  it('换环境重置草稿', () => {
    expect(config).toContain('setDraft(draftOf(row))');
    expect(config).toContain('[row.target.id]');
  });
});

describe('稿子 §4 自动发布规则', () => {
  const rules = read('pages/release-center/AutoRulesSection.tsx');

  it('分区头：标题 + 新建规则', () => {
    expect(rules).toContain('自动发布规则');
    expect(rules).toContain('新建规则');
  });

  it('每行照标注：分支胶囊 → 箭头 → 环境名 + 类型；触发 170 / 最近触发 150 / 状态 96 / 编辑 30', () => {
    expect(rules).toContain('job.schedule.branchPattern');
    expect(rules).toContain('<ArrowRight');
    expect(rules).toContain("rounded-[0.4375rem]");
    expect(rules).toContain('w-[10.625rem]');
    expect(rules).toContain('w-[9.375rem]');
    expect(rules).toContain('w-[6rem]');
    expect(rules).toContain('[&_button]:h-[1.875rem]');
    expect(rules).toContain('尚未触发');
    expect(rules).toContain("job.enabled ? '启用' : '暂停'");
    // 行内第一组：宽屏 min-width 280，窄屏 0 且换行
    expect(rules).toContain('flex-wrap');
    expect(rules).toContain('xl:min-w-[17.5rem]');
  });

  /**
   * 这一屏此前是旧的定时任务编辑器顶替的——事件驱动规则在后端压根不存在。
   * 判据钉住整条链路，任何一环缺席都会让规则「建得出、存得下、永远不触发」。
   */
  it('事件驱动是真做了后端，不是拿定时任务改个标签', () => {
    const service = fs.readFileSync(path.resolve(process.cwd(), '../cds/src/services/release-push-rules.ts'), 'utf8');
    expect(service).toContain('export function evaluatePushRule');
    expect(service).toContain('export function selectPushRuleJobs');
    const types = fs.readFileSync(path.resolve(process.cwd(), '../cds/src/types.ts'), 'utf8');
    expect(types).toContain("type: 'push';");
    expect(types).toContain('branchPattern: string;');
    // 页面确实挂了新组件
    const at = page.indexOf("section === 'rules' ? (");
    expect(page.slice(at, at + 700)).toContain('<AutoRulesSection');
  });

  /** 定时发布是既有且有人在用的功能，稿子没画它不等于可以删掉。 */
  it('定时规则没被这一屏顶掉：编辑器仍在，且两块不重复列同一条规则', () => {
    const at = page.indexOf("section === 'rules' ? (");
    expect(page.slice(at, at + 700)).toContain('<AutoReleaseTab');
    const timer = read('pages/release-center/AutoReleaseTab.tsx');
    expect(timer).toContain("job.schedule.type !== 'push'");
    expect(rules).toContain("job.schedule.type === 'push'");
    // 两块同屏，标题与主按钮不许重名——否则屏幕上是两个「自动发布规则」
    // 和两个「新建规则」，用户分不清点哪个。
    expect(timer).toContain('>定时发布规则</h3>');
    expect(timer).not.toContain('>自动发布规则</h3>');
    expect(timer).toContain('新建定时规则');
  });
});

describe('稿子 §5 健康监测', () => {
  it('左卡片 26.25rem 探测配置四项齐全', () => {
    expect(health).toContain('xl:grid-cols-[26.25rem_minmax(0,1fr)]');
    for (const label of ['检查地址', '探测间隔', '超时', '连续失败阈值']) {
      expect(health, `缺 ${label}`).toContain(`>${label}</dt>`);
    }
  });

  it('未监测的环境点名', () => {
    expect(health).toContain('未监测 {unmonitored.length} 个');
  });

  it('右卡片 24 根柱子，尺寸与配色照稿子；未监测不画柱子', () => {
    expect(health).toContain('segments=24');
    expect(health).toContain("gap-[3px]");
    expect(health).toContain('h-[2.125rem]');
    expect(health).toContain('rounded-t-[2px]');
    // 三档阈值配色改走语义 token；判据仍是「有三档且各不相同」。
    expect(health).toContain('bg-bad');
    expect(health).toContain('bg-warn');
    expect(health).toContain('bg-ok');
    expect(health).toContain('未配置健康检查地址');
  });
});

describe('发布记录', () => {
  const table = read('pages/release-center/ReleaseActivity.tsx');

  it('和「最近发布」是同一张表，列顺序一致', () => {
    const at = table.indexOf('export function ReleaseRunTable');
    const heads = [...table.slice(at).matchAll(/<span>([^<{]+)<\/span>/g)].map((m) => m[1]).slice(0, 6);
    expect(heads).toEqual(['结果', '内容', '环境', '发布人', '时间', '用时']);
    expect(evidence).toContain('<ReleaseRunTable');
  });

  it('横跨全部环境：环境名按 run.targetId 归属，不夹一列环境选择', () => {
    expect(table).toContain('owners.get(run.targetId)');
    expect(table).toContain("name || '已归档的环境'");
    const at = page.indexOf('<EvidenceSection');
    expect(page.slice(at, at + 400)).toContain('runs={runs}');
    expect(page).toContain("section !== 'evidence' && rows.length > 0");
  });

  it('日志展开在被点的那一行下面；没有点不了的按钮，也不写没有依据的保留期', () => {
    expect(evidence).toContain('data-release-log={run.releaseId}');
    expect(evidence).not.toContain('验收报告');
    expect(evidence).not.toContain('保留 90 天');
  });

  it('超过一页给「再显示」，不悄悄截断', () => {
    expect(evidence).toContain('visible.length > limit');
  });

  /**
   * 重构掉 EvidenceTab 时这两块曾被静默删掉：后端还在记录、接口还在返回，
   * 前端却没人渲染了（形状 2 的反面——链路留了个没有消费方的头）。
   */
  it('稿子之外仍保留：步骤条 + 配置变更历史（后端仍在供数，不许悄悄丢）', () => {
    expect(evidence).toContain('resolveReleaseSteps(run)');
    expect(evidence).toContain('/changes?limit=20');
    expect(evidence).toContain('配置变更历史');
    expect(evidence).toContain('RELEASE_CHANGE_KIND_LABELS');
    // 逐条 before → after，不许退化成一句「配置更新」
    expect(evidence).toContain('field.before');
    expect(evidence).toContain('field.after');
  });
});

describe('稿子「硬性约束」', () => {
  it('禁止暗色字面量：新分区一律走 token', () => {
    for (const [name, source] of [['matrix', matrix], ['config', config], ['health', health], ['evidence', evidence]] as const) {
      expect(source, `${name} 出现了暗色字面量`).not.toMatch(/#(0[a-f0-9]{5}|1[a-f0-9]{5})\b/i);
      expect(source, `${name} 出现了裸 var(--…) 兜底色`).not.toMatch(/var\(--[a-z-]+,\s*#/i);
    }
  });

  it('发布中心不执行发布：新分区里没有发起发布的调用', () => {
    expect(matrix).not.toContain('apiRequest');
    // 证据分区读变更历史（GET）是允许的，发起发布不允许。
    expect(evidence).not.toContain('/runs');
    expect(evidence).not.toMatch(/method:\s*'(POST|PUT|DELETE)'/);
    // 配置分区只写策略，不发布
    expect(config).toContain("method: 'PATCH'");
    expect(config).not.toContain('/runs');
  });
});
