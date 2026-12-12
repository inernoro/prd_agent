import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';

/**
 * 任务调度页里几处「删掉之后页面照样渲染、所有用例照样绿」的接线。
 * 这类退化只有真人操作才会发现（predicate-and-wiring 形状 2），所以用源码扫描钉住。
 */
const SRC = fs.readFileSync(
  path.resolve(process.cwd(), '../cds/web/src/pages/TaskSchedulePage.tsx'),
  'utf8',
);
const strip = (s: string): string => s.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '');

describe('任务调度页的接线', () => {
  const src = strip(SRC);

  /*
   * Codex #1471 P2。保存 / 删除 / 立即执行失败时只 setError，而页面级 ErrorBlock
   * 渲染在弹窗之后、被遮罩盖住；失败时弹窗又不会关（只有成功才 setEditorOpen(false)），
   * 于是用户看到的只是忙碌态停下，没有原因也没有下一步。
   * 红绿闭环：删掉弹窗里那个 data-editor-error 块，本用例立刻红。
   */
  it('编辑弹窗内部要能显示错误，不能只依赖被遮罩盖住的页面级 ErrorBlock', () => {
    const dialogStart = src.indexOf('<Dialog open={editorOpen}');
    expect(dialogStart, '找不到编辑弹窗（结构变了？）').toBeGreaterThan(-1);
    const dialogEnd = src.indexOf('</Dialog>', dialogStart);
    const dialog = src.slice(dialogStart, dialogEnd);

    expect(dialog, '编辑弹窗里没有错误出口').toContain('data-editor-error');
    // 必须真的绑在 error 上，不是一个写死的占位
    expect(dialog).toMatch(/\{error \?[\s\S]{0,400}data-editor-error/);
    // 无障碍：错误要能被读屏播报
    expect(dialog).toContain('role="alert"');
  });

  /*
   * Codex #1471 P2。上一轮把失败复制进弹窗却漏了成功：保存/删除成功会关弹窗、
   * 页面级 toast 看得见，只有「立即执行」留在弹窗里——它的成功提示同样被遮罩盖住。
   * 失败有出口而成功没有，这种不对称本身就是缺陷。
   * 红绿闭环：删掉弹窗里的 data-editor-toast 块，本用例立刻红。
   */
  it('编辑弹窗内部也要能显示成功，不只是失败', () => {
    const dialogStart = src.indexOf('<Dialog open={editorOpen}');
    const dialog = src.slice(dialogStart, src.indexOf('</Dialog>', dialogStart));
    expect(dialog, '弹窗里只有失败出口、没有成功出口').toContain('data-editor-toast');
    expect(dialog).toMatch(/toast \?[\s\S]{0,600}data-editor-toast/);
    expect(dialog).toContain('role="status"');
  });

  /*
   * 打开编辑器时不清 error，上一次操作的报错会顶在新弹窗里。
   * 红绿闭环：把 openEditor 里的 setError('') 删掉，本用例红。
   */
  it('打开编辑器会清掉上一次的错误', () => {
    const at = src.indexOf('const openEditor');
    expect(at, '找不到 openEditor').toBeGreaterThan(-1);
    const body = src.slice(at, src.indexOf('};', at));
    expect(body).toContain("setError('')");
    expect(body).toContain('setEditorOpen(true)');
    // 所有打开编辑器的入口都要走它，不许再有裸的 setEditorOpen(true)
    const bare = src.match(/setEditorOpen\(true\)/g) || [];
    expect(bare.length, '有入口绕过 openEditor 直接 setEditorOpen(true)').toBe(1);
  });

  /*
   * Codex #1471 P2。服务端为每个任务保留 120 条，但页面读的是**全局最近 400 条**：
   * 高频任务把名额占满后，低频任务的健康条、P50、细带、运行流全被抽空——
   * 服务端那个修复到不了用户面前。选中任务时必须按 jobId 单独取它的完整史。
   * 红绿闭环：删掉那个 jobId 拉取的 effect，本用例报找不到 selectedRuns 的来源。
   */
  it('选中任务时按 jobId 取它的完整运行史，不只吃全局切片', () => {
    expect(src, '没有按 jobId 取运行史').toMatch(/scheduled-jobs\/runs\?jobId=/);
    expect(src, '拉回来的结果没有落到状态里').toContain('setSelectedRuns');
    // 合并后的池子要真的被「这个任务自己」的视图消费
    const merged = src.slice(src.indexOf('const mergedRuns'), src.indexOf('const healthOf'));
    expect(merged).toContain('selectedRuns');
    // 完整史必须带着它属于哪个任务：切到 B 时 A 的记录还在，若无条件合并，
    // 合并会先滤掉 B 的全局记录再贴上 A 的——B 在请求回来前是一片空白，
    // 那是在报假状态（Codex #1471 P2）。红绿闭环：删掉这个判据，本用例红。
    expect(merged, '完整史没有跟选中项对上号就直接合并了').toContain('selectedRuns.jobId !== selectedId');
    // 拉失败要说出来：高频任务把这条任务挤出全局切片时，用户看到的是「没有历史」，
    // 而真相是「没拉到」，两者的下一步完全不同（Codex #1471 P2 第十八轮）。
    // 红绿闭环：把 failed 分支或那块提示删掉，本用例红。
    expect(src, '完整史拉失败被静默吞掉了').toMatch(/\.catch\([\s\S]{0,200}failed: true/);
    expect(src, '降级没有在界面上说出来').toContain('data-history-degraded');
    // 两边按 id 取并集，不是拿完整史整段替换：手动执行刚跑完、全局切片已带回新记录、
    // 完整史还没重拉回来的那几百毫秒里，替换会把新记录先滤掉再被旧缓存盖上——
    // 刚刚那次失败在健康条 / 细带 / 运行流里全看不到（Codex #1471 P2 第十九轮）。
    // 红绿闭环：改回 `runs.filter((run) => run.jobId !== selectedId)` 拼接，本用例红。
    expect(merged, '完整史是整段替换而不是按 id 取并集').not.toMatch(/runs\.filter\(\(run\) => run\.jobId !== selectedId\)/);
    expect(merged, '合并没有按 id 去重').toMatch(/new Map<string, ScheduledJobRun>\(\)[\s\S]{0,300}byId\.has\(run\.id\)/);
    expect(src, '降级提示没有给重试').toContain('setHistoryRetry');
    expect(src).toMatch(/\}, \[mergedRuns\]\);/);

    // 今日统计仍然只看全局那份：否则同一屏的数字会随着选中谁而变。
    const today = src.slice(src.indexOf('const today = useMemo'), src.indexOf('const actionText'));
    expect(today).toContain('runs.filter(');
    expect(today).not.toContain('mergedRuns');
  });

  it('四个分区都接上了各自的内容，分区和任务都进地址栏', () => {
    for (const part of ['<TaskTable', '<RunHistory', '<TaskAgenda', '<PlatformTasks', '<UpcomingTasks', '<TaskTrend', '<TaskFacts']) {
      expect(src, part).toContain(part);
    }
    expect(src).toContain('taskSection(selectionParams)');
    expect(src).toContain("params.set('section', next)");
  });

  it('复制出来的任务先停用，动作编号重新生成', () => {
    const fn = src.slice(src.indexOf('const duplicateJob'), src.indexOf('const toggleJob'));
    expect(fn).toContain('enabled: false');
    expect(fn).toContain('id: emptyAction().id');
  });

  // 这里只能启停推送规则。它没有对应的编辑控件，保存时丢掉原条件就会悄悄变成「每天 02:00」。
  it('编辑推送触发的任务，保存时带回原来的分支条件', () => {
    expect(src).toContain("job.schedule.type === 'push' ? { pushSchedule: job.schedule }");
    expect(src).toMatch(/form\.scheduleType === 'push' && form\.pushSchedule\s*\? form\.pushSchedule/);
  });

  /*
   * 编辑弹窗改成双栏（左「什么时候跑」、右动作画布）后要钉住三件事，否则它会悄悄
   * 退回「一栏塞四层套盒」：
   *   1. 双栏只在 lg 起生效，窄屏必须是单栏自然流（mobile-layout-fallback）；
   *   2. 动作区在右栏撑满高度，而不是排在第三块（content-fills-canvas）；
   *   3. 保存在底栏，且旁边那句话说清还差什么——灰按钮自己不会解释自己。
   * 红绿闭环：把 lg:grid-cols 那行删掉、或把 editorBlocker 从底栏文案里拿掉，本用例红。
   */
  it('编辑弹窗是双栏，动作占右栏并撑满，保存与「还差什么」在底栏', () => {
    const dialog = src.slice(src.indexOf('<Dialog open={editorOpen}'), src.indexOf('<Dialog open={actionDialogOpen}'));
    expect(dialog, '弹窗不再是双栏').toContain('lg:grid-cols-[18.75rem_minmax(0,1fr)]');
    expect(dialog, '窄屏没有单栏回退').toMatch(/flex min-h-0 flex-col lg:grid/);
    expect(dialog, '动作区没有撑满右栏').toMatch(/flex min-h-0 flex-col p-4/);
    expect(dialog, '保存旁边没有说清还差什么').toContain('{editorBlocker ||');
    expect(dialog, '保存的可用性没有跟「还差什么」同源').toContain('disabled={saving || Boolean(editorBlocker)}');
    for (const reason of ['还要选一个所属项目', '还要给任务起个名字', '还差 1 个动作才能保存']) {
      expect(src, `少了「${reason}」这一档`).toContain(reason);
    }
  });

  /*
   * 空态直接给两个类型入口，省掉「先点添加、再在里面选类型」。preset 必须真的落到
   * actionDraft 上，否则点「命令脚本」打开的还是 HTTP 表单——接了一半的线
   * （predicate-and-wiring-discipline 形状 2）。
   * 红绿闭环：把 openActionDialog 里的 preset 分支删掉，本用例红。
   */
  it('动作空态的两个入口真的会预置动作类型', () => {
    expect(src).toContain("openActionDialog(null, 'http')");
    expect(src).toContain("openActionDialog(null, 'command')");
    const fn = src.slice(src.indexOf('const openActionDialog'), src.indexOf('const applyActionDraft'));
    expect(fn, 'preset 没有落到 actionDraft 上').toMatch(/preset === 'command'[\s\S]{0,200}targetType: 'command'/);
  });

  /*
   * 三个写操作在进入时都要先清 error，否则上一次的报错会伪装成这一次的结果。
   * 红绿闭环：删掉 deleteJob 里的 setError('')，本用例红。
   */
  it('保存 / 删除 / 立即执行进入时都先清错误', () => {
    for (const fn of ['const saveJob', 'const deleteJob', 'const runNow']) {
      const at = src.indexOf(fn);
      expect(at, `找不到 ${fn}`).toBeGreaterThan(-1);
      const body = src.slice(at, src.indexOf('  };', at));
      expect(body, `${fn} 没有在开头清掉上一次的错误`).toContain("setError('')");
    }
  });
});
