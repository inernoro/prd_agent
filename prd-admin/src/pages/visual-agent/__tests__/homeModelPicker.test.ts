import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';

/**
 * 首页工具行的模型/尺寸接线。
 *
 * 这三条都属于「删掉之后页面照常渲染、测试照常绿」的那种半截接线（形状 2），
 * 所以必须有源码守卫盯着，而不是指望下次通读能看出来。
 */
const ROOT = resolve(__dirname, '../../../..');
const strip = (src: string) =>
  src
    .replace(/\{\/\*[\s\S]*?\*\/\}/g, '')
    .replace(/^[ \t]*\/\*[\s\S]*?\*\//gm, '')
    .replace(/^[ \t]*\/\/[^\n]*/gm, '');

const PAGE = strip(readFileSync(resolve(ROOT, 'src/pages/visual-agent/VisualAgentWorkspaceListPage.tsx'), 'utf8'));
const PANEL = strip(readFileSync(resolve(ROOT, 'src/components/visual-agent/SizePickerPanel.tsx'), 'utf8'));

/** 提交函数体。判「先后顺序」必须在这个范围内判，全文件搜会搜到别处的同名调用。 */
const SUBMIT = (() => {
  const at = PAGE.indexOf('const onQuickSubmit');
  return at < 0 ? '' : PAGE.slice(at, PAGE.indexOf('\n  };', at));
})();

describe('首页能看见并选择绘图模型', () => {
  it('剥完注释还剩真代码（companion：防止下面几条对着空字符串判绿）', () => {
    expect(PAGE).toContain('function QuickInputBox');
    expect(PANEL).toContain('export function SizePickerPanel');
  });

  it('【关键】模型 chip 真的挂进了工具行，不是只定义没使用', () => {
    expect(PAGE).toContain('function ModelPickerButton');
    expect(PAGE).toMatch(/<ModelPickerButton\s/);
    expect(PAGE).toMatch(/modelOptions=\{modelOptions\}/);
    expect(PAGE).toMatch(/onModelChange=\{onModelChange\}/);
  });

  it('【关键】默认模型来自账号偏好，不是每次回到自动', () => {
    // 三段优先级：上次用的 → 服务端默认池 → 第一个可用。
    // 少了第一段，用户每次回首页都要重选——那正是这次要修的问题。
    expect(PAGE).toContain('visualAgentPreferences?.modelId');
    expect(PAGE).toMatch(/options\.find\(\(o\) => o\.id === preferred && o\.enabled\)/);
    expect(PAGE).toMatch(/options\.find\(\(o\) => o\.enabled && o\.isDefault\)/);
  });

  it('【关键】提交时把模型写回偏好，但**不等它**——跳转只等建工作区', () => {
    // 这条判据换过两次，两次都是被自己钉死的实现拦住的：
    //
    // v1 要求 await 紧贴着调用（前 60 字符内）→ 把它并进 Promise.all 就红了，
    //    而行为没变。形状 4a：断言实现的字面排布。
    // v2 改成「必须在跳转前被 await 掉」，理由是「编辑器会读同一份偏好，
    //    先跳后写就是竞态」。那个理由在交接包带上 modelId 之后**就不成立了**——
    //    本次用哪个模型完全由交接包决定，编辑器优先用它、不读偏好。
    //    而这句 await 的代价还在：偏好接口慢或不返回时，工作区早就建好了，
    //    用户还盯着不动的「生成中…」（Codex PR #1476 P2）。
    //
    // 所以现在钉的是新的不变量：写回照发，但跳转不等它。
    // 判据必须在**提交函数体内**判序——整份文件里 navigate(getEditorPath(ws.id))
    // 出现不止一次（列表卡片的 onOpen 也有一处），全文件搜会搜到那一处（形状 6）。
    const at = SUBMIT.indexOf('updateVisualAgentPreferences({ modelAuto: false, modelId })');
    expect(at, '提交路径应写回偏好').toBeGreaterThan(0);
    const navAt = SUBMIT.indexOf('navigate(getEditorPath(ws.id))');
    expect(navAt, '提交函数里应有跳转').toBeGreaterThan(0);
    // 发出去就不管：不许 await 它，也不许把它并进任何被 await 的聚合。
    expect(SUBMIT).toMatch(/void updateVisualAgentPreferences\(/);
    expect(SUBMIT, '不许 await 偏好写回').not.toMatch(/await\s+updateVisualAgentPreferences\(/);
    expect(SUBMIT, '也不许并进被 await 的 Promise.all').not.toMatch(/await Promise\.all\(/);
    // 跳转前必须等的只有建工作区那一个往返。
    expect(SUBMIT.slice(0, navAt)).toMatch(/await createVisualAgentWorkspace\(/);
  });

  it('【关键】模型随交接包一起交给编辑器，不只靠偏好接口', () => {
    // updateVisualAgentPreferences 失败时**返回 { success:false } 而不是 reject**
    // （apiRequest 统一约定，AGENTS.md 规则 #7），所以 .catch() 接不住普通失败。
    // 只靠那次写，写失败时编辑器会读到上一次的模型，用户在首页选了 A 却用 B
    // 跑了一次要花钱的生成（Codex PR #1476 P1）。交接包直接带上就不依赖它。
    expect(SUBMIT).toMatch(/createVisualAgentHandoffPayload\(\{[\s\S]*?modelId/);
    const TAB = strip(readFileSync(resolve(ROOT, 'src/pages/ai-chat/AdvancedVisualAgentTab.tsx'), 'utf8'));
    expect(TAB).toMatch(/handedModelIdRef\.current = handedModelId/);
    // 且服务端偏好不得把它覆盖回去。
    expect(TAB).toMatch(/if \(!handedModelIdRef\.current\) \{/);
  });

  it('【关键】尺寸跟着模型走：拉 adapter-info，并把清单传给尺寸表', () => {
    expect(PAGE).toContain('getVisualAgentAdapterInfo(modelCode)');
    // 查询必须用池内实际上游模型 ID，用池 ID 查不到适配器、尺寸会被错误清空。
    expect(PAGE).toMatch(/currentModel\?\.actualModelId \|\| currentModel\?\.modelName/);
    expect(PAGE).toMatch(/availableSizes=\{availableSizes\}/);
    expect(PANEL).toMatch(/availableSizes\?: SizesByResolution \| null/);
  });

  it('【关键】换模型先丢掉上一个模型的尺寸清单，再去拉新的', () => {
    // 不清空的话，新请求回来之前面板端的还是上一个模型的档位。这段窗口里点发送，
    // 交出去的尺寸属于另一个模型，后端归一化会把输出悄悄改掉（Codex PR #1476 P2）。
    // 判据盯顺序：清空必须发生在发起请求之前，写在 .then 里救不了那段窗口。
    const at = PAGE.indexOf('const modelCode = currentModel?.actualModelId');
    expect(at, '应有按模型拉尺寸的 effect').toBeGreaterThan(0);
    const effect = PAGE.slice(at, PAGE.indexOf('}, [currentModel]);', at));
    const clearAt = effect.indexOf('setAvailableSizes(null);\n    void getVisualAgentAdapterInfo');
    expect(clearAt, '发起请求之前必须先清空上一个模型的清单').toBeGreaterThan(0);
  });

  it('【关键】拿不到尺寸清单时退回静态表，不假装知道', () => {
    // no-rootless-tree：适配器没命中 / 该模型尺寸语义不适用 → 明确置 null。
    expect(PAGE).toMatch(/res\.data\.sizesNotApplicable !== true/);
    expect(PAGE).toContain('setAvailableSizes(null)');
    expect(PANEL).toMatch(/flattenSizes\(availableSizes\)\.length > 0 \? availableSizes : null/);
  });

  it('【关键】「暂不可用」的模型点不动，不只是压暗', () => {
    // 压暗 ≠ 点不了。上一版只调透明度，那一行照样能点中：选中之后交接包里带的
    // 就是一个没有健康成员的池，手机端把它过滤掉、静默退回「第一个可用池」——
    // 用户明明选了 A，花钱跑的是 B（Codex PR #1476 P1）。
    // 两件事都要断言：按钮真的 disabled，且点击回调自己也拦一道。
    const at = PAGE.indexOf('function ModelPickerButton');
    const body = PAGE.slice(at, PAGE.indexOf('\nfunction ', at + 10));
    expect(body).toMatch(/disabled=\{!opt\.enabled\}/);
    expect(body).toMatch(/onClick=\{\(\) => \{ if \(!opt\.enabled\) return;/);
  });

  it('【关键】文件夹按钮不假装能创建（后端还没有它）', () => {
    // 上一版点下去会弹取名框、让用户认真起个名、点「创建」，然后回一句
    // 「功能正在开发中」——一整套看着像真的流程，什么都没发生。而这条工具栏
    // 原来被 !isMobile 挡着，搬进标题行之后手机上也露出来了（Codex PR #1476 P2）。
    const at = PAGE.indexOf('新建文件夹');
    expect(at, '列表标题行应有文件夹入口').toBeGreaterThan(0);
    const btn = PAGE.slice(PAGE.lastIndexOf('<button', at), at + 200);
    expect(btn, '后端没有它之前必须是禁用的').toMatch(/\n\s*disabled\n/);
    // 那个空转的取名流程必须消失，不能只是把按钮禁掉、handler 还留着给别处调。
    expect(PAGE, '不许再有假装创建的占位流程').not.toContain('文件夹功能正在开发中');
  });

  it('【关键】交接包存不下时把刚建的空工作区收掉，不要越攒越多', () => {
    // 工作区先建、交接包后存，中间失败就会留下一个没标题没内容的空画板；
    // 而这条路径的设计正是「保住输入让他重试」，于是重试一次多一个
    //（Codex PR #1476 P2）。判据盯：那条 return 之前必须先删掉它。
    const at = SUBMIT.indexOf('if (!handoffStored) {');
    expect(at, '应有交接包存不下的分支').toBeGreaterThan(0);
    const branch = SUBMIT.slice(at, SUBMIT.indexOf('return;', at));
    expect(branch, '走人之前先把刚建的空工作区删掉').toMatch(/deleteVisualAgentWorkspace\(\{ id: ws\.id/);
    // 删失败不该再弹一次错——真正要紧的是不发送、不丢输入。
    expect(branch, '收尾是尽力而为，不许 await 它挡住提示').not.toMatch(/await\s+deleteVisualAgentWorkspace/);
  });

  it('【关键】晚到的偏好只能填空白，不能改用户已经做过的选择', () => {
    // 目录与偏好拆开之后多了一段窗口：目录先回来、选择器已经能点，偏好还在路上。
    // 用户在这段窗口里选了 A，偏好晚到时若无条件套用，界面自己跳回 B——
    // 而这是一次要花钱的生成（Codex PR #1476 P1）。
    // 判据盯两头：选中回调要留痕，套用默认值的那个函数要先看这个痕。
    const at = PAGE.indexOf('const applyPreferred =');
    expect(at, '应有套用默认模型的函数').toBeGreaterThan(0);
    const body = PAGE.slice(at, PAGE.indexOf('setModelId(pick?.id', at));
    expect(body, '套用前必须先让用户的选择优先').toMatch(/if \(userPickedModelRef\.current\) return;/);
    const cb = PAGE.indexOf('const onModelChange = (id: string)');
    expect(cb, '应有模型选中回调').toBeGreaterThan(0);
    expect(PAGE.slice(cb, cb + 300), '用户选中必须留痕').toMatch(/userPickedModelRef\.current = true/);
  });

  it('【关键】375px 上工具行放不下时横滚，不是把「反馈」裁掉', () => {
    // 这条行现在是四个控件 + 主按钮，375px 放不下；外层面板 overflow-hidden，
    // 放不下不会换行、只会裁掉，最右边的「反馈」直接没了、也够不到
    //（Codex PR #1476 P1）。mobile-first-density 二.5 的做法是单行横滚。
    const at = PAGE.indexOf('data-tour-id="visual-image-btn"');
    expect(at, '工具行应有参考图按钮').toBeGreaterThan(0);
    const groupAt = PAGE.lastIndexOf('<div className="flex items-center', at);
    const openTag = PAGE.slice(groupAt, PAGE.indexOf('\n', groupAt));
    expect(openTag, '控件组必须能横滚').toMatch(/overflow-x-auto/);
    expect(openTag, '要能滚，容器自己得允许被压到内容宽度以下').toMatch(/min-w-0/);
    // 发送在共用组件的固定操作位，工具条横滚不能把它带走。
    expect(PAGE).toContain("submitProps={{ 'data-tour-id': 'visual-submit-btn' }}");
    expect(PAGE.indexOf("submitProps={{ 'data-tour-id': 'visual-submit-btn' }}")).toBeLessThan(groupAt);
    // 横滚的前提是子项自己不被压扁——少一个 shrink-0，它就被挤成一坨而不是滚出去。
    for (const anchor of ['visual-image-btn', 'visual-model-btn', 'visual-size-btn', 'visual-defect-btn']) {
      const a = PAGE.indexOf(`data-tour-id="${anchor}"`);
      const el = PAGE.slice(PAGE.lastIndexOf('<', a), a + 700);
      const cls = /className="([^"]*)"/.exec(el)?.[1] ?? '';
      expect(cls, `${anchor} 不能被压扁`).toContain('shrink-0');
    }
  });

  it('尺寸 chip 不再是那枚靛蓝药丸，与同行控件同一档', () => {
    // 用户指着它说「这个地方是旧的」：整条行只有它带色块，也是整页唯一
    // 和品牌色无关的颜色。判据盯「按钮上不再有靛蓝底」，不锁具体样式写法。
    const btnAt = PANEL.indexOf('export function SizePickerButton');
    const btn = PANEL.slice(btnAt, btnAt + 1400);
    expect(btn).not.toContain('rgba(99, 102, 241');
  });
});
