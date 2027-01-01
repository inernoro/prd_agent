// @vitest-environment jsdom
import fs from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';
import ts from 'typescript';
import { describe, expect, it, vi } from 'vitest';
import * as persistence from '../../../lib/visualAgentCanvasPersist';
import * as scheduling from '../../../lib/canvasSaveSchedule';
import * as placement from '../../../lib/canvasPlacement';
import * as canvasLabels from '../../../lib/canvasElementLabels';

// 执行 TSX 内真正的 boot、放置、提交和自动保存回调；只替换 React/DOM/API 边界。
// 这不是复制一份简化业务实现，也不代替公网真实鼠标、保存和刷新验收。
const testDirectory = dirname(fileURLToPath(import.meta.url));
const sourcePath = resolve(testDirectory, '../AdvancedVisualAgentTab.tsx');
const source = fs.readFileSync(sourcePath, 'utf8');
const ast = ts.createSourceFile(sourcePath, source, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
const declarations = new Map<string, ts.VariableDeclaration>();
const effects: ts.Expression[] = [];
const elements: ts.JsxElement[] = [];
function visit(node: ts.Node) {
  if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name)) declarations.set(node.name.text, node);
  if (ts.isCallExpression(node) && node.expression.getText(ast) === 'useEffect') effects.push(node.arguments[0]);
  if (ts.isJsxElement(node)) elements.push(node);
  ts.forEachChild(node, visit);
}
visit(ast);

function callback(name: string) {
  const initializer = declarations.get(name)?.initializer;
  if (!initializer) throw new Error(`未找到真实回调：${name}`);
  return ts.isCallExpression(initializer) ? initializer.arguments[0] : initializer;
}
function effect(...markers: string[]) {
  const found = effects.filter(node => markers.every(marker => node.getText(ast).includes(marker)));
  expect(found).toHaveLength(1);
  return found[0];
}
function button(name: string, requireCallback = true) {
  const found = elements.filter(node => node.openingElement.attributes.properties.some(attribute =>
    ts.isJsxAttribute(attribute) && attribute.name.getText(ast) === 'aria-label'
      && attribute.initializer && ts.isStringLiteral(attribute.initializer) && attribute.initializer.text === name));
  expect(found).toHaveLength(1);
  const attributes = found[0].openingElement.attributes.properties;
  const click = attributes.find(attribute => ts.isJsxAttribute(attribute) && attribute.name.getText(ast) === 'onClick');
  if (!click || !ts.isJsxAttribute(click) || !click.initializer || !ts.isJsxExpression(click.initializer) || !click.initializer.expression) {
    if (requireCallback) throw new Error(`按钮没有真实回调：${name}`);
    return { node: found[0], callback: undefined };
  }
  return { node: found[0], callback: click.initializer.expression };
}
function run(node: ts.Node, context: vm.Context, ...args: unknown[]) {
  const code = ts.transpileModule(`module.exports = (${node.getText()});`, {
    compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS },
  }).outputText;
  vm.runInContext(code, context);
  return context.module.exports(...args);
}
const boot = effect('getVisualAgentWorkspaceDetail', 'initWorkspaceRef.current.started', 'applyCanvasFocus');
const save = effect('const runSave = ()', 'canvasSaveCooldownRemaining');
const ready = declarations.get('workspaceReady')?.initializer;
if (!ready) throw new Error('缺少真实 workspaceReady 谓词');

function setup() {
  const changes = vi.fn();
  const saves: { elements: unknown[] }[] = [];
  const timers = new Map<number, () => void>();
  let timerId = 0;
  let resolveDetail!: (value: unknown) => void;
  const detail = new Promise(resolve => { resolveDetail = resolve; });
  const context = vm.createContext({
    ...canvasLabels, ...placement,
    module: { exports: null }, ...persistence, ...scheduling,
    workspaceId: 'stsmk-local-readiness', workspaceIdRef: { current: 'stsmk-local-readiness' },
    workspace: null, booting: true, workspaceReady: false, workspaceReadyRef: { current: false },
    canvas: [], canvasRef: { current: [] }, canvasBootedRef: { current: null },
    canvasDirtyRef: { current: false }, canvasSaveTimerRef: { current: null }, lastSavedJsonRef: { current: '' },
    lastSaveAtRef: { current: 0 }, pendingLocalOnlyWarnRef: { current: 0 },
    initWorkspaceRef: { current: { workspaceId: '', started: false } },
    viewportHydratedRef: { current: false }, lastViewportSavedRef: { current: null },
    cameraRef: { current: { x: 0, y: 0 } }, zoomRef: { current: 0.5 },
    isMobileRef: { current: true }, INITIAL_MSG_LIMIT: 80,
    stageRef: { current: { focus: vi.fn() } }, focusKeyRef: { current: null },
    placing: { kind: 'shape', shapeType: 'rect' },
    selectedKeys: [], selectedKeysRef: { current: [] },
    getVisualAgentWorkspaceDetail: () => detail,
    setCanvas: (next: unknown[] | ((prev: unknown[]) => unknown[])) => {
      changes();
      context.canvas = typeof next === 'function' ? next(context.canvas) : next;
      context.canvasRef.current = context.canvas;
    },
    setWorkspace: (next: unknown) => { context.workspace = next; refreshReady(); },
    setBooting: (next: boolean) => { context.booting = next; refreshReady(); },
    setHasMoreMessages: vi.fn(), setStylePrompt: vi.fn(), setStylePromptDraft: vi.fn(), setMessages: vi.fn(),
    setNextRefId: vi.fn(), clearSelectionWithChips: vi.fn(), setSelectionWithoutChip: vi.fn(),
    focusStage: vi.fn(), focusComposer: vi.fn(), pushMsg: vi.fn(), setError: vi.fn(),
    setViewport: vi.fn(), clampZoom: (value: number) => value,
    safeJsonParse: (text: string) => JSON.parse(text),
    reconcileVisualAgentWorkspaceCanvas: vi.fn(),
    saveVisualAgentWorkspaceCanvas: async (input: { payloadJson: string }) => {
      saves.push(JSON.parse(input.payloadJson)); return { success: true };
    },
    setPlacing: (value: unknown) => { context.placing = value; }, setTextEdit: vi.fn(),
    setActiveTool: vi.fn(), setShapeMenuOpen: vi.fn(), setInput: vi.fn(), setQuickInput: vi.fn(),
    setDrawingBoardOpen: vi.fn(),
    quickInput: '保留快捷草稿', richComposerRef: { current: {
      getStructuredContent: () => ({ text: '保留富文本草稿', imageRefs: [] }), clear: vi.fn(),
    } },
    composerSizeAutoRef: { current: true }, selectedSingleImageForComposer: null,
    extractSizeToken: (text: string) => ({ cleanText: text }), sendText: vi.fn(),
    pendingJobsRef: { current: [] }, drainGenQueue: vi.fn(),
    sendGuardRef: { current: null }, composerSize: null, autoSizeForSelectedImage: null,
    mergeSendCanvas: (items: unknown[]) => items,
    resolveImageRefs: ({ rawText }: { rawText: string }) => ({ cleanText: rawText, refs: [] }),
    buildRequestText: (text: string) => ({ requestText: text }), setPendingCount: vi.fn(),
    titleGenTriggeredRef: { current: true }, focusQuickComposer: vi.fn(),
    toast: { info: vi.fn(), error: vi.fn(), warning: vi.fn() }, showUploadToast: vi.fn(),
    requestAnimationFrame: vi.fn(), document: { activeElement: null },
    window: { setTimeout: (fn: () => void) => { timers.set(++timerId, fn); return timerId; }, clearTimeout: (id: number) => timers.delete(id) },
    stageCenterWorld: () => ({ x: 0, y: 0 }),
    findNearestFreeTopLeft: () => ({ x: 0, y: 0 }),
    systemDialog: { confirm: vi.fn(async () => true), prompt: vi.fn() },
  });
  function refreshReady() {
    vm.runInContext(`module.exports = () => (${ready!.getText(ast)});`, context);
    context.workspaceReady = context.module.exports();
    context.workspaceReadyRef.current = context.workspaceReady;
  }
  // 新守卫也是执行真实回调，不在测试里另造一套权限逻辑。
  if (declarations.has('canEditCanvas')) context.canEditCanvas = () => run(callback('canEditCanvas'), context);
  const restore = async (mode: 'stored' | 'fallback' = 'stored') => {
    resolveDetail({ success: true, data: { workspace: { id: context.workspaceId }, messages: [], assets: [],
      canvas: mode === 'stored' ? { payloadJson: JSON.stringify({ schemaVersion: 1, elements: [] }) } : null } });
    await new Promise(resolve => setImmediate(resolve));
    refreshReady();
  };
  const place = (kind: 'shape' | 'text') => {
    context.placing = kind === 'shape' ? { kind, shapeType: 'rect' } : { kind };
    return run(callback('placeAtPointer'), context, { clientX: 350, clientY: 320,
      currentTarget: { getBoundingClientRect: () => ({ left: 0, top: 0 }) } });
  };
  return { context, changes, saves, timers, resolveDetail, refreshReady, restore, place };
}

describe('上传图片的最近空位', () => {
  function nearest(existing: placement.PlacementRect[], w: number, h: number) {
    const context = vm.createContext({
      ...placement, module: { exports: null }, existing, w, h,
      stageSizeRef: { current: { w: 1440, h: 900 } },
    });
    const code = ts.transpileModule(`module.exports = (${callback('findNearestFreeTopLeft').getText()});`, {
      compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS },
    }).outputText;
    vm.runInContext(code, context);
    // 隔离运行时间，避免旧版在 3 万像素的样本上耗尽测试进程内存。
    return vm.runInContext('module.exports(existing, w, h, { x: w / 2, y: h / 2 })', context, { timeout: 1000 });
  }

  it('长截图在空画板居中，有遮挡时沿用 48 像素网格和等距时的顺序', () => {
    expect(nearest([], 1000, 30000)).toEqual({ x: 0, y: 0 });
    expect(nearest([{ x: 0, y: 0, w: 1000, h: 30000 }], 1000, 30000)).toEqual({ x: -1056, y: 0 });
  });

  it('跨过两个障碍物的交角，恰好满足安全间距时不移动', () => {
    expect(nearest([
      { x: 0, y: -1000, w: 60, h: 2000 },
      { x: -1000, y: 0, w: 2000, h: 60 },
    ], 60, 60)).toEqual({ x: -96, y: -96 });
    expect(nearest([{ x: 78, y: 0, w: 100, h: 100 }], 60, 60)).toEqual({ x: 0, y: 0 });
  });
});

describe('当前工作区快照成功应用之后才接受持久化编辑', () => {
  for (const kind of ['shape', 'text'] as const) for (const mode of ['stored', 'fallback'] as const) {
    it(`${kind}/${mode}：延迟恢复前拒绝放置，恢复后立即编辑、保存并可回放`, async () => {
      const h = setup();
      const cleanup = run(boot, h.context);
      expect(h.place(kind)).toBe(false);
      expect(h.context.canvas).toHaveLength(0);
      run(save, h.context);
      expect(h.timers.size).toBe(0);
      await h.restore(mode);
      expect(h.context.workspaceReady).toBe(true);
      expect(h.place(kind)).toBe(true);
      run(save, h.context);
      for (const timer of h.timers.values()) timer();
      await new Promise(resolve => setImmediate(resolve));
      expect(h.saves.some(snapshot => snapshot.elements.length === 1)).toBe(true);
      const latest = h.saves[h.saves.length - 1];
      const restored = persistence.persistedV1ToCanvas(latest as Parameters<typeof persistence.persistedV1ToCanvas>[0], []);
      expect(restored.canvas).toHaveLength(1);
      expect(restored.canvas[0].kind).toBe(kind);
      cleanup();
    });
  }
  it('已有资产的空画板不发送启动快照，首次编辑保存包含资产和新元素', async () => {
    const h = setup();
    run(boot, h.context);
    h.resolveDetail({ success: true, data: { workspace: { id: h.context.workspaceId },
      assets: [{ id: 'home', url: '/home.png', width: 720, height: 540 }], canvas: null } });
    await new Promise(resolve => setImmediate(resolve));
    expect(h.context.canvas).toMatchObject([{ assetId: 'home', x: 0, y: 0 }]);
    expect(h.saves).toHaveLength(0);
    expect(h.place('shape')).toBe(true);
    run(save, h.context);
    for (const fn of h.timers.values()) fn();
    expect(h.saves).toHaveLength(1);
    expect(h.saves[0].elements).toHaveLength(2);
  });
  it('上传中切走，回到原画板只补回已确认的上传，保存后不重复恢复', async () => {
    const first = setup();
    const cleanup = run(boot, first.context);
    await first.restore();
    const asset = { id: 'interrupted', url: '/one.png', width: 420, height: 320 };
    const upload = vi.fn(async () => { cleanup(); return asset; });
    Object.assign(first.context, {
      pendingUploads: { current: 0 }, canvasOpLockRef: { current: Promise.resolve() },
      setBatchProgress: vi.fn(), prepareVisualUpload: async (file: File) => ({ file }),
      requireVisualAsset: (value: unknown) => value, uploadVisualAgentWorkspaceAsset: upload,
    });
    const file = new File(['img'], 'one.png', { type: 'image/png' });
    await run(callback('onUploadImages'), first.context, [file, file]);
    expect(upload).toHaveBeenCalledTimes(1);
    expect(first.context.canvas).toHaveLength(0);
    expect(persistence.pendingCanvasUploadIds('other')).toEqual([]);
    const h = setup();
    run(boot, h.context);
    const id = h.context.workspaceId;
    expect(persistence.pendingCanvasUploadIds(id)).toEqual([asset.id]);
    const elements = [{ id: 'old', kind: 'shape', x: 0, y: 0, w: 100, h: 100 }];
    h.resolveDetail({ success: true, data: { workspace: { id }, assets: [asset, { id: 'historic', url: '/other.png' }],
      canvas: { payloadJson: JSON.stringify({ schemaVersion: 1, elements }) } } });
    await new Promise(resolve => setImmediate(resolve));
    expect(h.context.canvas).toMatchObject([{ key: 'old' }, { assetId: asset.id }]);
    expect(h.context.canvas[1].x).toBeGreaterThan(100);
    run(save, h.context);
    for (const fn of h.timers.values()) fn();
    await new Promise(resolve => setImmediate(resolve));
    expect(h.saves[0].elements).toHaveLength(2);
    expect(persistence.pendingCanvasUploadIds(id)).toEqual([]);
  });
  it('预览图失效先回退原图，两个渲染入口共用处理，原图也失效才报错', () => {
    const h = setup();
    const item = { key: 'a', src: '/original.png', canvasPreviewUrl: '/bad.webp', status: 'done' };
    h.context.setCanvas([item]);
    expect(source.match(/onError=\{\(\) => onCanvasImageError\(it\)\}/g)).toHaveLength(2);
    run(callback('onCanvasImageError'), h.context, item);
    expect(h.context.canvas[0]).toEqual({ ...item, canvasPreviewUrl: undefined });
    run(callback('onCanvasImageError'), h.context, h.context.canvas[0]);
    expect(h.context.canvas[0].status).toBe('error');
  });
  it('boot 开始即撤销旧工作区的应用资格，错误详情不能变可写', async () => {
    const h = setup();
    h.context.canvasBootedRef.current = 'stsmk-old-workspace';
    run(boot, h.context);
    expect(h.context.canvasBootedRef.current).toBeNull();
    h.resolveDetail({ success: false, error: { message: '详情暂不可用' } });
    await new Promise(resolve => setImmediate(resolve));
    expect(h.context.booting).toBe(false);
    expect(h.context.workspaceReady).toBe(false);
    expect(h.place('shape')).toBe(false);
    expect(h.saves).toHaveLength(0);
  });
  it('快照应用前抛错，finally 不能因已拿到 workspace 而错误开放', async () => {
    const h = setup();
    h.context.safeJsonParse = () => { throw new Error('损坏快照'); };
    run(boot, h.context);
    await h.restore();
    expect(h.context.booting).toBe(false);
    expect(h.context.workspaceReady).toBe(false);
    expect(h.place('text')).toBe(false);
  });
  it('切换工作区后的旧详情响应不应用、不开放、不保存', async () => {
    const h = setup();
    const cleanup = run(boot, h.context);
    cleanup();
    h.context.workspaceIdRef.current = 'stsmk-new-workspace';
    await h.restore();
    expect(h.changes).not.toHaveBeenCalled();
    expect(h.context.workspaceReady).toBe(false);
    expect(h.saves).toHaveLength(0);
  });
  it('当前 owner 已切换，即使捕获旧 ready=true 也拒绝回调', () => {
    const h = setup();
    h.context.workspaceReady = true;
    h.context.workspaceReadyRef.current = true;
    h.context.workspaceIdRef.current = 'stsmk-new-workspace';
    expect(h.place('shape')).toBe(false);
    expect(h.changes).not.toHaveBeenCalled();
  });
});

describe('草图控件与宿主 readiness 接线', () => {
  const childPath = resolve(testDirectory, '../../../components/visual-agent/DrawingBoardDialog.tsx');
  const childSource = fs.readFileSync(childPath, 'utf8');
  const childAst = ts.createSourceFile(childPath, childSource, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
  function find(node: ts.Node, predicate: (candidate: ts.Node) => boolean): ts.Node[] {
    const found: ts.Node[] = [];
    const walk = (candidate: ts.Node) => {
      if (predicate(candidate)) found.push(candidate);
      ts.forEachChild(candidate, walk);
    };
    walk(node);
    return found;
  }
  const host = find(ast, node => ts.isJsxSelfClosingElement(node) && node.tagName.getText() === 'DrawingBoardDialog')[0] as ts.JsxSelfClosingElement;
  function attribute(node: ts.JsxOpeningElement | ts.JsxSelfClosingElement, name: string) {
    const found = node.attributes.properties.find(candidate => ts.isJsxAttribute(candidate) && candidate.name.getText() === name);
    if (!found || !ts.isJsxAttribute(found) || !found.initializer || !ts.isJsxExpression(found.initializer) || !found.initializer.expression) {
      throw new Error(`缺少实际属性接线：${name}`);
    }
    return found.initializer.expression;
  }
  const hostConfirm = attribute(host, 'onConfirm');
  const handler = find(childAst, node => ts.isVariableDeclaration(node) && node.name.getText() === 'handleConfirm')[0] as ts.VariableDeclaration;
  const childConfirm = (handler.initializer as ts.CallExpression).arguments[0];
  const confirmButton = find(childAst, node => ts.isJsxOpeningElement(node) && node.tagName.getText() === 'button'
    && node.attributes.properties.some(candidate => ts.isJsxAttribute(candidate) && candidate.name.getText() === 'onClick'
      && candidate.initializer?.getText() === '{handleConfirm}'))[0] as ts.JsxOpeningElement;
  it('宿主恢复前拒绝确认，不关闭草图、不弹描述、不入画布', async () => {
    const h = setup();
    await run(hostConfirm, h.context, 'data:image/png;base64,local', [], '640x480');
    expect(h.context.setDrawingBoardOpen).not.toHaveBeenCalled();
    expect(h.context.systemDialog.prompt).not.toHaveBeenCalled();
    expect(h.changes).not.toHaveBeenCalled();
  });
  it('等待草图描述期间切换工作区，二次检查拒绝且保留草图', async () => {
    const h = setup();
    h.context.workspaceReadyRef.current = true;
    let resolvePrompt!: (value: string) => void;
    h.context.systemDialog.prompt = () => new Promise(resolve => { resolvePrompt = resolve; });
    const pending = run(hostConfirm, h.context, 'data:image/png;base64,local', [], '640x480');
    h.context.workspaceIdRef.current = 'stsmk-new-workspace';
    resolvePrompt('保留草图描述');
    await pending;
    expect(h.context.setDrawingBoardOpen).not.toHaveBeenCalled();
    expect(h.changes).not.toHaveBeenCalled();
  });
  it.each([false, true])('宿主传参、按钮 disabled 和真实 handler 保持一致：ready=%s', (value) => {
    const h = setup();
    h.context.workspaceReady = value;
    const evaluate = (node: ts.Node) => vm.runInContext(`(${node.getText()})`, h.context);
    h.context.canSubmit = evaluate(attribute(host, 'canSubmit'));
    expect(h.context.canSubmit).toBe(value);
    expect(evaluate(attribute(confirmButton, 'disabled'))).toBe(!value);
    const exportImage = vi.fn(() => 'data:image/png;base64,local');
    h.context.canvasRef.current = { toDataURL: exportImage };
    h.context.messages = [];
    h.context.canvasDims = { w: 640, h: 480 };
    h.context.onConfirm = vi.fn();
    run(childConfirm, h.context);
    if (value) {
      expect(exportImage).toHaveBeenCalledOnce();
      expect(h.context.onConfirm).toHaveBeenCalledWith('data:image/png;base64,local', [], '640x480');
    } else {
      expect(exportImage).not.toHaveBeenCalled();
      expect(h.context.onConfirm).not.toHaveBeenCalled();
    }
  });
});

describe('真实 Enter 捕获先于两阶段引用确认与 Lexical 提交', () => {
  function parse(relative: string) {
    const file = resolve(testDirectory, relative);
    return ts.createSourceFile(file, fs.readFileSync(file, 'utf8'), ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
  }
  function find(root: ts.Node, predicate: (node: ts.Node) => boolean): ts.Node[] {
    const nodes: ts.Node[] = [];
    const walk = (node: ts.Node) => { if (predicate(node)) nodes.push(node); ts.forEachChild(node, walk); };
    walk(root);
    return nodes;
  }
  function attr(node: ts.JsxOpeningElement | ts.JsxSelfClosingElement, name: string) {
    const found = node.attributes.properties.find(property => ts.isJsxAttribute(property) && property.name.getText() === name);
    return found && ts.isJsxAttribute(found) && found.initializer && ts.isJsxExpression(found.initializer) ? found.initializer.expression : undefined;
  }
  const panel = find(ast, node => ts.isJsxOpeningElement(node) && attr(node, 'ref')?.getText() === 'inputPanelRef')[0] as ts.JsxOpeningElement;
  const host = find(ast, node => ts.isJsxSelfClosingElement(node) && node.tagName.getText() === 'TwoPhaseRichComposer')[0] as ts.JsxSelfClosingElement;
  const twoPhaseAst = parse('../../../components/RichComposer/TwoPhaseRichComposer.tsx');
  const twoPhaseDeclaration = find(twoPhaseAst, node => ts.isVariableDeclaration(node) && node.name.getText() === 'handleSubmit')[0] as ts.VariableDeclaration;
  const twoPhase = (twoPhaseDeclaration.initializer as ts.CallExpression).arguments[0];
  const lexicalAst = parse('../../../components/RichComposer/index.tsx');
  const register = find(lexicalAst, node => ts.isCallExpression(node) && node.expression.getText() === 'editor.registerCommand'
    && node.arguments[0]?.getText() === 'KEY_ENTER_COMMAND')[0] as ts.CallExpression;
  const lexical = register.arguments[1];
  for (const [ready, shift] of [[false, false], [true, false], [false, true]]) {
    it(`原生捕获/实际两阶段/实际 Lexical：ready=${ready}, Shift=${shift}`, () => {
      const h = setup();
      h.context.workspaceReadyRef.current = ready;
      h.context.composingRef = { current: false };
      h.context.onSendRich = vi.fn();
      const confirmPending = vi.fn();
      const twoContext = vm.createContext({ module: { exports: null }, confirmPending, onSubmit: () => run(attr(host, 'onSubmit')!, h.context) });
      const lexicalContext = vm.createContext({ module: { exports: null }, onSubmit: () => run(twoPhase, twoContext) });
      const parent = document.createElement('div');
      parent.innerHTML = '<div contenteditable="true"><span>保留草稿</span></div>';
      document.body.appendChild(parent);
      const editor = parent.firstElementChild!;
      const capture = attr(panel, 'onKeyDownCapture');
      if (capture) parent.addEventListener('keydown', event => {
        const keyboard = event as globalThis.KeyboardEvent;
        run(capture, h.context, { key: keyboard.key, shiftKey: keyboard.shiftKey, nativeEvent: keyboard, target: keyboard.target,
          preventDefault: () => keyboard.preventDefault(), stopPropagation: () => keyboard.stopPropagation() });
      }, true);
      editor.addEventListener('keydown', event => { run(lexical, lexicalContext, event); });
      const enter = new KeyboardEvent('keydown', { key: 'Enter', shiftKey: shift, bubbles: true, cancelable: true });
      editor.querySelector('span')!.dispatchEvent(enter);
      if (!ready && !shift) {
        expect(confirmPending).not.toHaveBeenCalled();
        expect(enter.defaultPrevented).toBe(true);
        expect(h.context.onSendRich).not.toHaveBeenCalled();
      } else if (ready) {
        expect(enter.defaultPrevented).toBe(true);
        expect(confirmPending).toHaveBeenCalledOnce();
        expect(h.context.onSendRich).toHaveBeenCalledOnce();
      } else {
        expect(enter.defaultPrevented).toBe(false);
        expect(confirmPending).not.toHaveBeenCalled();
      }
      parent.remove();
    });
  }
});

describe('提交、草稿与既有上传保护', () => {
  for (const name of ['onSendRich', 'onSendQuick'] as const) {
    it(`${name}：恢复前拒绝，不清空草稿，不发送或入队`, async () => {
      const h = setup();
      await run(callback(name), h.context);
      expect(h.context.richComposerRef.current.clear).not.toHaveBeenCalled();
      expect(h.context.setInput).not.toHaveBeenCalled();
      expect(h.context.setQuickInput).not.toHaveBeenCalled();
      expect(h.context.sendText).not.toHaveBeenCalled();
      expect(h.context.pendingJobsRef.current).toHaveLength(0);
    });
  }
  it('统一发送入口恢复前不解析参考图、不入队、不消费模型', async () => {
    const h = setup();
    await run(callback('sendText'), h.context, '正常生成请求');
    expect(h.context.pendingJobsRef.current).toHaveLength(0);
    expect(h.context.drainGenQueue).not.toHaveBeenCalled();
  });
  it('生成器区域恢复前不创建，恢复后可创建并经真实序列化回放', async () => {
    const h = setup();
    const generate = button('图像生成器').callback!;
    run(generate, h.context);
    expect(h.changes).not.toHaveBeenCalled();
    run(boot, h.context);
    await h.restore();
    run(generate, h.context);
    expect(h.context.canvas).toHaveLength(1);
    const snapshot = persistence.canvasToPersistedV1(h.context.canvas).state;
    expect(persistence.persistedV1ToCanvas(snapshot, []).canvas[0].kind).toBe('generator');
    expect(h.context.pendingJobsRef.current).toHaveLength(0);
  });
  it('上传、拖放和图片粘贴共同入口仍在恢复前拒绝，且未消费文件', async () => {
    const h = setup();
    await run(callback('onUploadImages'), h.context, [{ type: 'image/png' }]);
    expect(h.context.showUploadToast).toHaveBeenCalled();
    expect(h.changes).not.toHaveBeenCalled();
  });
  it('首页带图后紧接着拖入另一张，等上传结束只提交一次，并在入队后消费交接', async () => {
    const h = setup();
    run(boot, h.context);
    await h.restore();
    const frames: (() => void)[] = [];
    const consume = vi.fn();
    const inlineImage = { src: '/home.png', name: '参考图' };
    const sendText = vi.fn(async () => {
      expect(consume).not.toHaveBeenCalled();
      return true;
    });
    Object.assign(h.context, {
      initialPrompt: { text: '按原图编辑', inlineImage }, initialPromptHandledRef: { current: false },
      transfer: { consume }, modelsLoading: false, uploadingReference: true, pendingUploads: { current: 1 },
      initialAssetIdRef: { current: 'home' }, setSelectedKeys: vi.fn(),
      richComposerRef: { current: { clearPending: vi.fn(), insertImageChip: vi.fn() } },
      requestAnimationFrame: (frame: () => void) => frames.push(frame), sendText,
    });
    h.context.canvasRef.current = [{ key: 'card', assetId: 'home', src: inlineImage.src, refId: 1 }];
    const handoff = effect('sendText(initialPrompt.text');
    run(handoff, h.context);
    expect(frames).toHaveLength(0);
    // 进度刚清空又拖入一张，此时 React 还未渲染新的进度。
    h.context.uploadingReference = false;
    run(handoff, h.context);
    frames.shift()!();
    expect(consume).not.toHaveBeenCalled();
    expect(sendText).not.toHaveBeenCalled();
    expect(h.context.initialPromptHandledRef.current).toBe(false);
    h.context.pendingUploads.current = 0;
    frames.shift()!();
    await new Promise(resolve => setImmediate(resolve));
    run(handoff, h.context);
    expect(frames).toHaveLength(0);
    expect(sendText).toHaveBeenCalledTimes(1);
    expect(sendText).toHaveBeenCalledWith('按原图编辑', expect.objectContaining({ inlineImage, selectedKeysOverride: ['card'] }));
    expect(consume).toHaveBeenCalledTimes(1);
  });
  it('首页提示词引用失效时只回填草稿，切换视图不能再自动发起生成', async () => {
    const h = setup();
    run(boot, h.context);
    await h.restore();
    const focus = vi.fn();
    const insertText = vi.fn();
    const consume = vi.fn();
    Object.assign(h.context, {
      initialPrompt: { text: '请参考 @img999' }, initialPromptHandledRef: { current: false },
      transfer: { consume }, modelsLoading: false, uploadingReference: false, pendingUploads: { current: 0 },
      richComposerRef: { current: { focus, insertText } }, setInitialPrompt: vi.fn(),
      requestAnimationFrame: (frame: () => void) => frame(),
      resolveImageRefs: () => ({ ok: false, errors: ['参考图已移除'] }),
      sendText: (text: string) => run(callback('sendText'), h.context, text),
    });
    run(effect('sendText(initialPrompt.text'), h.context);
    await new Promise(resolve => setImmediate(resolve));
    expect(h.context.pendingJobsRef.current).toHaveLength(0);
    expect(insertText).toHaveBeenCalledWith('请参考 @img999');
    expect(focus.mock.invocationCallOrder[0]).toBeLessThan(insertText.mock.invocationCallOrder[0]);
    expect(consume).toHaveBeenCalledTimes(1);
    expect(insertText.mock.invocationCallOrder[0]).toBeLessThan(consume.mock.invocationCallOrder[0]);
  });
  it('发送暂时受阻时不回填草稿，不消费首页交接', async () => {
    const h = setup();
    run(boot, h.context);
    await h.restore();
    const insertText = vi.fn();
    const consume = vi.fn();
    Object.assign(h.context, {
      initialPrompt: { text: '画一条河' }, initialPromptHandledRef: { current: false },
      transfer: { consume }, modelsLoading: false, uploadingReference: false, pendingUploads: { current: 0 },
      richComposerRef: { current: { focus: vi.fn(), insertText } }, setInitialPrompt: vi.fn(),
      requestAnimationFrame: (frame: () => void) => frame(),
      sendText: vi.fn().mockResolvedValueOnce(undefined).mockResolvedValueOnce(true),
    });
    const handoff = effect('sendText(initialPrompt.text');
    run(handoff, h.context);
    await new Promise(resolve => setImmediate(resolve));
    expect(insertText).not.toHaveBeenCalled();
    expect(consume).not.toHaveBeenCalled();
    run(handoff, h.context);
    await new Promise(resolve => setImmediate(resolve));
    expect(consume).toHaveBeenCalledTimes(1);
  });
  it('已入队的同一提示词在防重期间不重复生成，不作为无效引用回填', async () => {
    const h = setup();
    run(boot, h.context);
    await h.restore();
    const insertText = vi.fn();
    const consume = vi.fn();
    Object.assign(h.context, {
      initialPrompt: { text: '画一条河' }, initialPromptHandledRef: { current: false },
      transfer: { consume }, modelsLoading: false, uploadingReference: false, pendingUploads: { current: 0 },
      richComposerRef: { current: { focus: vi.fn(), insertText } }, setInitialPrompt: vi.fn(),
      requestAnimationFrame: (frame: () => void) => frame(),
      sendGuardRef: { current: { text: '画一条河', at: Date.now() } },
      sendText: (text: string) => run(callback('sendText'), h.context, text),
    });
    run(effect('sendText(initialPrompt.text'), h.context);
    await new Promise(resolve => setImmediate(resolve));
    expect(insertText).not.toHaveBeenCalled();
    expect(h.context.pendingJobsRef.current).toHaveLength(0);
    expect(consume).toHaveBeenCalledTimes(1);
  });
  it.each(['delete', 'save', 'empty'])('删除后重载保留未保存的原件，失败点为 %s', async (failure) => {
    const h = setup();
    run(boot, h.context);
    await h.restore();
    const id = h.context.workspaceId;
    const keep = { id: 'pending-' + failure, url: '/one.png', canvasPreviewUrl: '/small.png', width: 200, height: 320 };
    const old = { id: 'remove', url: '/two.png' };
    const snapshot = { payloadJson: JSON.stringify({ schemaVersion: 1, elements: [] }) };
    const removed = { id: 'also-remove', url: '/three.png' };
    h.context.setCanvas([keep, old, removed].map(asset => ({ key: asset.id, assetId: asset.id, src: asset.url })));
    persistence.recordCanvasUpload(id, keep.id);
    persistence.recordCanvasUpload(id, removed.id);
    Object.assign(h.context, {
      canvasOpLockRef: { current: Promise.resolve() },
      deleteVisualAgentWorkspaceAsset: async ({ assetId }: { assetId: string }) => ({
        success: failure !== 'delete' || assetId === removed.id,
      }),
      saveVisualAgentWorkspaceCanvas: async () => ({ success: false }),
      getVisualAgentWorkspaceDetail: async () => ({ success: true, data: {
        workspace: { id }, canvas: failure === 'empty' ? null : snapshot,
        assets: failure === 'delete' ? [keep, old] : [keep],
      } }),
      reloadWorkspace: () => run(callback('reloadWorkspace'), h.context),
    });
    try {
      await run(callback('confirmAndDeleteSelectedKeys'), h.context, [old.id, removed.id]);
      expect(h.context.canvas).toMatchObject([{ assetId: keep.id, canvasPreviewUrl: keep.canvasPreviewUrl, refId: 1 }]);
      expect(persistence.pendingCanvasUploadIds(id)).toEqual([keep.id]);
      await h.context.reloadWorkspace();
      expect(h.context.canvas).toHaveLength(1);
    } finally {
      persistence.confirmCanvasUploads(id, [{ assetId: keep.id }, { assetId: removed.id }]);
    }
  });
  it('首次自动保存前主动删除已上传图片，仅清除被删原件的恢复记录', async () => {
    const h = setup();
    run(boot, h.context);
    await h.restore();
    const id = h.context.workspaceId;
    const image = { key: 'just-added', assetId: 'delete-me', src: '/one.png' };
    h.context.setCanvas([image]);
    persistence.recordCanvasUpload(id, image.assetId);
    persistence.recordCanvasUpload(id, 'still-uploading');
    h.context.deleteVisualAgentWorkspaceAsset = vi.fn(async () => ({ success: true }));
    await run(callback('confirmAndDeleteSelectedKeys'), h.context, [image.key]);
    expect(h.context.deleteVisualAgentWorkspaceAsset).toHaveBeenCalledWith({ id, assetId: image.assetId });
    expect(h.saves[0].elements).toEqual([]);
    expect(persistence.pendingCanvasUploadIds(id)).toEqual(['still-uploading']);
    persistence.confirmCanvasUploads(id, [{ assetId: 'still-uploading' }]);
  });
  it('两次连续选图只同时上传一个原件，失败不打乱顺序，相同文件仍可重复添加', async () => {
    const h = setup();
    run(boot, h.context);
    await h.restore();
    const calls: string[] = [];
    let active = 0;
    let peak = 0;
    Object.assign(h.context, {
      pendingUploads: { current: 0 }, canvasOpLockRef: { current: Promise.resolve() },
      setBatchProgress: vi.fn(), setSelectedKeys: vi.fn(), nextRefId: 1, visualUploadNotice: vi.fn(),
      findAlignedFreeTopLeft: () => null,
      richComposerRef: { current: { clearPending: vi.fn(), insertImageChip: vi.fn() } },
      prepareVisualUpload: async (file: File) => ({ file, prompt: file.name, width: 800, height: 600 }),
      requireVisualAsset: (upload: unknown) => upload,
      uploadVisualAgentWorkspaceAsset: async ({ file }: { file: File }) => {
        peak = Math.max(peak, ++active);
        calls.push(file.name);
        await new Promise(resolve => setImmediate(resolve));
        active--;
        if (file.name === 'bad.png') throw new Error('上传失败');
        return { id: String(calls.length), url: '/' + file.name, canvasPreviewUrl: '/small-' + file.name };
      },
    });
    const files = ['A.png', 'bad.png', 'B.png'].map(name => new File(['img'], name, { type: 'image/png' }));
    const first = run(callback('onUploadImages'), h.context, files);
    const second = run(callback('onUploadImages'), h.context, [files[0]]);
    await Promise.all([first, second]);
    expect(peak).toBe(1);
    expect(calls).toEqual(['A.png', 'bad.png', 'B.png', 'A.png']);
    expect(h.context.canvas.map((item: { src: string }) => item.src)).toEqual(['/A.png', '/B.png', '/A.png']);
    expect(h.context.canvas[0].canvasPreviewUrl).toBe('/small-A.png');
    expect(h.context.toast.error).toHaveBeenCalledTimes(1);
    expect(h.context.pendingUploads.current).toBe(0);
  });

  it('删除确认期间切换 owner，不删除新画板或清空选区', async () => {
    const h = setup();
    h.context.workspaceReadyRef.current = true;
    h.context.workspaceReady = true;
    let confirm!: (value: boolean) => void;
    h.context.systemDialog.confirm = () => new Promise(resolve => { confirm = resolve; });
    const pending = run(callback('confirmAndDeleteSelectedKeys'), h.context, ['old-shape']);
    h.context.workspaceIdRef.current = 'stsmk-new-workspace';
    confirm(true);
    await pending;
    expect(h.changes).not.toHaveBeenCalled();
    expect(h.context.clearSelectionWithChips).not.toHaveBeenCalled();
  });
  it.each(['形状', '文字', '图像生成器', '发送'])('%s 的 UI 禁用条件绑定同一 workspaceReady', (name) => {
    const attributes = name === '发送'
      ? elements.find(el => el.openingElement.tagName.getText(ast) === 'AiComposerFrame')!.openingElement.attributes.properties
      : button(name, false).node.openingElement.attributes.properties;
    if (name === '发送') expect(attributes.some(a => a.getText(ast).includes('onSendRich()'))).toBe(true);
    const disabled = attributes.find(attribute => ts.isJsxAttribute(attribute) && attribute.name.getText(ast) === 'disabled');
    expect(disabled?.getText(ast)).toContain('!workspaceReady');
  });
});
