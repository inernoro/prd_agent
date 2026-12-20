import { TipsEntryButton } from '@/components/daily-tips/TipsEntryButton';
/**
 * 视觉创作 · 移动端线性生成器
 *
 * 手机上的视觉创作不是"缩小的画布"，而是一条对话式的生成流：
 *   输入 prompt → 生成中占位卡（产物形状骨架 + 计时）→ 图片卡片（放大/重生成/以图改图/下载 常驻按钮）
 *
 * 与桌面画布共享同一个 workspace：
 * - 生成前把占位元素写进 canvas payload（后端按 targetKey 回填），手机生成的图回到 PC 就在画布里；
 * - userMessageContent 走后端消息存档，桌面聊天历史可见；
 * - 时间线数据源 = workspace assets（生成图 + 参考图上传），无需解析桌面聊天标记。
 *
 * 设计规则对齐：artifact-is-experience（等待期主视觉是产物骨架）、chief-designer-usability
 * （单模型不显示选择器）、ai-model-visibility（顶部展示当前模型）、frontend-modal（预览走 createPortal）。
 */
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { useSmartBack } from '@/hooks/useSmartBack';
import { ArrowLeft, Download, Expand, ImagePlus, LayoutGrid, RefreshCw, Send, Wand2, X } from 'lucide-react';
import { toast } from '@/lib/toast';
import { MapSpinner } from '@/components/ui/VideoLoader';
import { ImageGenerationCancelActions } from '@/components/visual-agent/ImageGenerationCancelActions';
import { normalizeVisualModelOptionId } from '@/pages/ai-chat/visualAgentModelOptions';
import {
  createWorkspaceImageGenRun,
  getImageGenRun,
  getVisualAgentImageGenModels,
  getVisualAgentAdapterInfo,
  getVisualAgentWorkspaceCanvas,
  getVisualAgentWorkspaceDetail,
  saveVisualAgentWorkspaceCanvas,
  streamImageGenRunWithRetry,
  uploadVisualAgentWorkspaceAsset,
} from '@/services';
import type { ImageAsset } from '@/services/contracts/visualAgent';
import type { ModelGroupForApp } from '@/types/modelGroup';
import type { ModelAdapterInfo } from '@/services/contracts/models';
import { buildVisualAgentModelOptions, selectVisualModel, visualImageSizeChoices } from '../ai-chat/visualAgentModelOptions';
import { VisualModelIcon, VisualModelOptionContent, VisualModelMenuHeading, VisualModelMenuHint } from '@/components/visual-agent/VisualModelOptionContent';
import { buildInlineImageToken, tryParseWxH } from '@/lib/visualAgentPromptUtils';
import { PosterHandoff, portraitSize } from '@/components/emergence/PosterHandoff';
import { prepareVisualUpload, requireVisualAsset } from '@/lib/visualUpload';
import type { VisualAgentTransfer } from '@/hooks/useVisualAgentHandoff';

// 与 AdvancedVisualAgentTab 的持久化契约一致（schemaVersion=1）
const PERSIST_SCHEMA_VERSION = 1;

type PersistedElement = {
  id: string;
  kind?: string;
  x?: number;
  y?: number;
  w?: number;
  h?: number;
  z?: number;
  name?: string;
  status?: string;
  runId?: string;
  [k: string]: unknown;
};

type PersistedState = {
  schemaVersion: number;
  meta?: Record<string, unknown>;
  elements: PersistedElement[];
};

type RefImage = { assetId: string; sha256: string; url: string; label: string };

type GenCard = {
  key: string;
  runId?: string;
  prompt: string;
  status: 'running' | 'done' | 'error';
  url?: string;
  sha256?: string;
  assetId?: string;
  errorMessage?: string;
  refUrl?: string;
  ref?: RefImage;
  startedAt: number;
  size: string;
};

type SsePayload = {
  type?: string;
  url?: string;
  originalUrl?: string;
  originalSha256?: string;
  errorMessage?: string;
  effectiveSize?: string;
  asset?: { id?: string; sha256?: string; url?: string; originalUrl?: string; originalSha256?: string } | null;
};

const EXAMPLE_PROMPTS = ['一只戴宇航员头盔的柴犬，胶片质感', '深夜便利店门口的霓虹灯雨景插画'];

function newKey() {
  return `m_${Date.now()}_${Math.random().toString(16).slice(2, 8)}`;
}

/** 在既有画布元素右侧找一个不重叠的落点 */
function placeNewElement(elements: PersistedElement[]): { x: number; y: number } {
  if (!elements.length) return { x: 0, y: 0 };
  let maxX = -Infinity;
  let minY = Infinity;
  for (const el of elements) {
    const ex = typeof el.x === 'number' ? el.x : 0;
    const ey = typeof el.y === 'number' ? el.y : 0;
    const ew = typeof el.w === 'number' ? el.w : 1024;
    maxX = Math.max(maxX, ex + ew);
    minY = Math.min(minY, ey);
  }
  if (!Number.isFinite(maxX)) maxX = 0;
  if (!Number.isFinite(minY)) minY = 0;
  return { x: Math.round(maxX + 96), y: Math.round(minY) };
}

function cardRatio(size: string): number {
  const parsed = tryParseWxH(size);
  if (!parsed) return 1;
  return Math.min(2, Math.max(0.5, parsed.h / parsed.w));
}

export default function MobileVisualAgentEditor(props: { workspaceId: string; transfer?: VisualAgentTransfer | null; onOpenCanvas: () => void }) {
  const { workspaceId, onOpenCanvas } = props;
  // 智能返回：弹栈回真正的上一页；深链直达无历史时兜底回列表
  const goBack = useSmartBack('/visual-agent');

  const [loading, setLoading] = useState(true);
  const [title, setTitle] = useState('');
  /** 从涌现的一条方向带来的海报 */
  const [emergenceWorkId, setEmergenceWorkId] = useState<string | null>(null);
  const [wantsPortrait, setWantsPortrait] = useState(false);
  const [assets, setAssets] = useState<ImageAsset[]>([]);
  const [cards, setCards] = useState<GenCard[]>([]);
  const [input, setInput] = useState('');
  const [size, setSize] = useState<string>('1024x1024');
  const [refImage, setRefImage] = useState<RefImage | null>(null);
  const [uploadingRef, setUploadingRef] = useState(false);
  const [viewer, setViewer] = useState<{ url: string; prompt?: string } | null>(null);
  const [pools, setPools] = useState<ModelGroupForApp[]>([]);
  const [pickedPoolId, setPickedPoolId] = useState<string>('');
  const [poolSheetOpen, setPoolSheetOpen] = useState(false);
  const [capabilities, setCapabilities] = useState<{ model: string; info: ModelAdapterInfo } | null>(null);
  const [capabilityError, setCapabilityError] = useState('');
  // 每秒 tick 一次驱动"已等待 Ns"（仅有生成中卡片时才计时）
  const [, setTick] = useState(0);

  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const listRef = useRef<HTMLDivElement | null>(null);
  const assetsRef = useRef<ImageAsset[]>([]);
  assetsRef.current = assets;
  // 看门狗轮询需要在 async 循环里同步读卡片状态；React 18 的 setState updater 不同步执行，
  // 不能用 setCards(prev => ...) 的副作用当读取手段，必须走 ref。
  const cardsRef = useRef<GenCard[]>([]);
  cardsRef.current = cards;
  const abortersRef = useRef<AbortController[]>([]);
  const pendingInitRef = useRef<{
    text: string;
    size: string | null;
    assetId?: string | null;
    /** 首页没有预先上传时带过来的原图（dataURL）。生成前必须先落盘，否则这次生成没有参考图。 */
    inlineImage?: { src: string; name?: string } | null;
  } | null>(null);
  const initFiredRef = useRef(false);

  const modelOptions = useMemo(() => buildVisualAgentModelOptions(pools), [pools]);
  const pickedPool = useMemo(
    () => selectVisualModel(modelOptions, !pickedPoolId, pickedPoolId),
    [modelOptions, pickedPoolId]
  );
  const pickedCode = pickedPool?.modelName;
  const currentCapabilities = capabilities && capabilities.model === pickedCode ? capabilities.info : null;
  const sizeChoices = useMemo(() => visualImageSizeChoices(currentCapabilities), [currentCapabilities]);
  const capabilitiesReady = currentCapabilities?.matched === true;
  useEffect(() => {
    let alive = true;
    setCapabilities(null); setCapabilityError('');
    if (!pickedCode) return;
    void getVisualAgentAdapterInfo(pickedCode).then(result => {
      if (!alive) return;
      if (result.success && result.data?.matched) setCapabilities({ model: pickedCode, info: result.data });
      else setCapabilityError('模型能力暂时无法读取，请重新选择模型或稍后重试。');
    }).catch(() => { if (alive) setCapabilityError('模型能力暂时无法读取，请重新选择模型或稍后重试。'); });
    return () => { alive = false; };
  }, [pickedCode]);
  useEffect(() => {
    if (sizeChoices.length) setSize(previous => sizeChoices.some(x => x.size === previous) ? previous : sizeChoices[0].size);
  }, [sizeChoices]);

  useEffect(() => {
    if (!wantsPortrait || !sizeChoices.length) return;
    setWantsPortrait(false);
    const portrait = portraitSize(sizeChoices);
    if (portrait) setSize(portrait);
  }, [wantsPortrait, sizeChoices]);

  const hasRunning = cards.some((c) => c.status === 'running');
  const observedRunIds = cards.filter(c => c.status === 'running' && c.runId).map(c => c.runId).join(',');
  useEffect(() => {
    if (!observedRunIds) return;
    let alive = true;
    let polling = false;
    const poll = async () => {
      if (!alive || polling) return;
      polling = true;
      try {
        for (const runId of observedRunIds.split(',')) {
          try {
            const result = await getImageGenRun({ runId, includeItems: true, includeImages: true });
            if (!alive || !result.success) continue;
            const status = result.data.run.status;
            if (status === 'Completed') {
              const url = result.data.items?.find(item => item.url)?.url;
              const detail = await getVisualAgentWorkspaceDetail({ id: workspaceId, messageLimit: 1, assetLimit: 200 });
              if (!alive) return;
              const asset = detail.success ? detail.data.assets.find(item => item.url === url) : undefined;
              if (detail.success) setAssets(detail.data.assets);
              setCards(prev => prev.map(card => card.runId === runId && card.status === 'running'
                ? { ...card, status: url ? 'done' : 'error', url: url || undefined, assetId: asset?.id,
                  sha256: asset?.sha256, errorMessage: url ? undefined : '生成完成但图片尚不可读取，请刷新后查看资产。' } : card));
            } else if (status === 'Failed' || status === 'Cancelled') {
              setCards(prev => prev.map(card => card.runId === runId && card.status === 'running'
                ? { ...card, status: 'error', errorMessage: status === 'Cancelled' ? '已取消' : '生成未完成，请查看任务结果或联系管理员后重试。' } : card));
            }
          } catch { /* 进度暂时不可达时保留原任务，继续计时，不重复发起生成。 */ }
        }
      } finally { polling = false; }
    };
    void poll();
    const timer = window.setInterval(() => void poll(), 5000);
    return () => { alive = false; window.clearInterval(timer); };
  }, [observedRunIds, workspaceId]);
  useEffect(() => {
    if (!hasRunning) return;
    const t = window.setInterval(() => setTick((v) => v + 1), 1000);
    return () => window.clearInterval(t);
  }, [hasRunning]);

  // 卸载时中止 SSE 订阅（服务器权威：后端继续生成并回填画布，不受影响）
  useEffect(() => {
    const list = abortersRef.current;
    return () => list.forEach((ac) => ac.abort());
  }, []);

  const { transfer } = props;
  const uploadingReference = uploadingRef || transfer?.status === 'uploading';
  useEffect(() => {
    if (!transfer || initFiredRef.current) return;
    const { handoff, asset } = transfer;
    const handedModelId = normalizeVisualModelOptionId(handoff.modelId);
    if (handedModelId) setPickedPoolId(handedModelId);
    if (loading || transfer.status === 'uploading') return;
    const parsed = handoff.prompt;
    if (transfer.status === 'failed') {
      initFiredRef.current = true;
      transfer.consume();
      toast.error('参考图没能带进来，这次没有发送', '请重新选择参考图后再试。');
      setInput(parsed.text);
      if (parsed.size) setSize(parsed.size);
      return;
    }
    if (asset) {
      setAssets(prev => prev.some(a => a.id === asset.id) ? prev : [...prev, asset]);
      setRefImage({ assetId: asset.id, sha256: asset.sha256, url: asset.url, label: asset.prompt || '参考图' });
    }
    pendingInitRef.current = {
      text: parsed.text,
      size: parsed.size,
      assetId: handoff.assetId,
      inlineImage: parsed.inlineImage ?? null,
    };
  }, [transfer, loading]);

  useEffect(() => {
    let alive = true;
    void (async () => {
      setLoading(true);
      setCards([]);
      const [detailRes, modelsRes] = await Promise.all([
        getVisualAgentWorkspaceDetail({ id: workspaceId, messageLimit: 1, assetLimit: 200 }),
        getVisualAgentImageGenModels(),
      ]);
      if (!alive) return;
      if (detailRes.success && detailRes.data) {
        setTitle(detailRes.data.workspace?.title || '未命名');
        setEmergenceWorkId(detailRes.data.workspace?.emergenceWorkId ?? null);
        setWantsPortrait(Boolean(detailRes.data.workspace?.emergenceWorkId));
        const sorted = [...(detailRes.data.assets ?? [])].sort(
          (a, b) => new Date(a.createdAt).getTime() - new Date(b.createdAt).getTime()
        );
        setAssets(sorted);
        try {
          const state = JSON.parse(detailRes.data.canvas?.payloadJson || '{}') as PersistedState;
          setCards((state.elements || []).filter(el => el.status === 'running' && el.runId).map(el => ({
            key: el.id, runId: el.runId, prompt: el.name || '图片生成', status: 'running',
            startedAt: Date.now(), size: `${el.w || 1024}x${el.h || 1024}`,
          })));
        } catch { /* 不解析未知画布格式，既有资产列表继续可用。 */ }
      } else if (!detailRes.success) {
        toast.error(detailRes.error?.message || '加载项目失败');
      }
      if (modelsRes.success) setPools(modelsRes.data ?? []);
      setLoading(false);
    })();
    return () => {
      alive = false;
    };
  }, [workspaceId]);

  const scrollToBottom = useCallback(() => {
    window.requestAnimationFrame(() => {
      const el = listRef.current;
      if (el) el.scrollTop = el.scrollHeight;
    });
  }, []);

  const handleGenerate = useCallback(
    async (rawPrompt: string, opts?: { ref?: RefImage | null; sizeOverride?: string }) => {
      const prompt = rawPrompt.trim();
      if (!prompt) return;
      const pool = pickedPool;
      if (!pool?.enabled) {
        toast.error('当前模型未开放或不可用', '请重新选择；管理员可在视觉创作首页的模型设置中配置默认模型。');
        return;
      }
      const ref = opts?.ref === undefined ? refImage : opts.ref;
      const genSize = opts?.sizeOverride || size;
      if (!capabilitiesReady || (!currentCapabilities?.sizesNotApplicable && !sizeChoices.some(x => x.size === genSize))) {
        toast.error('请先选择当前模型支持的图片尺寸');
        return;
      }
      if (ref && !currentCapabilities?.supportsImageToImage) {
        toast.error('当前模型不支持参考图，请重新选择模型或移除参考图');
        return;
      }
      const key = newKey();
      const wh = tryParseWxH(genSize) ?? { w: 1024, h: 1024 };

      setCards((prev) => [
        ...prev,
        { key, prompt, status: 'running', refUrl: ref?.url, ref: ref ?? undefined, startedAt: Date.now(), size: genSize },
      ]);
      setInput('');
      setRefImage(null);
      scrollToBottom();

      const failCard = (msg: string) => {
        setCards((prev) => prev.map((c) => (c.key === key ? { ...c, status: 'error', errorMessage: msg } : c)));
      };

      // run 创建失败时移除已预写进画布的占位元素——没有 run 后端无从对账，
      // 留着会让桌面画布出现永久 running 占位（Codex review P2）。
      let placeholderSaved = false;
      const removeCanvasPlaceholder = async () => {
        if (!placeholderSaved) return;
        try {
          const canvasRes = await getVisualAgentWorkspaceCanvas({ id: workspaceId });
          if (!canvasRes.success) return;
          const payload = canvasRes.data?.canvas?.payloadJson ?? '';
          if (!payload) return;
          const state = JSON.parse(payload) as PersistedState;
          if (!state || !Array.isArray(state.elements)) return;
          const next = state.elements.filter((el) => el.id !== key);
          if (next.length === state.elements.length) return;
          state.elements = next;
          await saveVisualAgentWorkspaceCanvas({
            id: workspaceId,
            schemaVersion: PERSIST_SCHEMA_VERSION,
            payloadJson: JSON.stringify(state),
            idempotencyKey: `mGenFail_${key}`,
          });
        } catch {
          // 清理失败不影响主流程：桌面端仍可通过画布对账修复
        }
      };

      // 看门狗回填只有 URL 时，回捞 workspace 资产补 assetId/sha256——
      // 否则该卡的「以图改图」在刷新前不可用（Codex review P2）。
      const hydrateCardAsset = async (url: string) => {
        try {
          const detail = await getVisualAgentWorkspaceDetail({ id: workspaceId, messageLimit: 1, assetLimit: 200 });
          if (!detail.success || !detail.data) return;
          const match = (detail.data.assets ?? []).find((a) => a.url === url);
          if (!match) return;
          setCards((prev) =>
            prev.map((c) => (c.key === key ? { ...c, assetId: c.assetId || match.id, sha256: c.sha256 || match.sha256 } : c))
          );
        } catch {
          // 回捞失败不阻塞：用户刷新后资产列表仍可用
        }
      };

      try {
        // 1) 把占位元素写进画布（后端按 targetKey 回填；手机生成的图在 PC 画布可见）。
        //    canvas 读不到/解析失败时跳过画布写入，绝不用空画布覆盖既有内容。
        let placement = { x: 0, y: 0 };
        try {
          const canvasRes = await getVisualAgentWorkspaceCanvas({ id: workspaceId });
          if (canvasRes.success) {
            let state: PersistedState | null = null;
            const payload = canvasRes.data?.canvas?.payloadJson ?? '';
            if (payload) {
              try {
                const parsed = JSON.parse(payload) as PersistedState;
                if (parsed && Array.isArray(parsed.elements)) state = parsed;
              } catch {
                state = null;
              }
            } else {
              state = { schemaVersion: PERSIST_SCHEMA_VERSION, meta: {}, elements: [] };
            }
            if (state) {
              // 首页带入的参考图和生成占位一起保存，切到桌面画布时也能找回。
              const source = transfer?.asset;
              if (source && source.id === ref?.assetId && !state.elements.some(el => el.assetId === source.id)) {
                state.elements.push({
                  id: source.id, kind: 'image', assetId: source.id, sha256: source.sha256,
                  ...placeNewElement(state.elements), w: source.width, h: source.height,
                  z: state.elements.length, name: ref.label, status: 'done',
                });
              }
              placement = placeNewElement(state.elements);
              state.elements = [
                ...state.elements,
                {
                  id: key,
                  kind: 'image',
                  x: placement.x,
                  y: placement.y,
                  w: wh.w,
                  h: wh.h,
                  z: state.elements.length,
                  name: prompt.slice(0, 60),
                  status: 'running',
                  ext: {},
                },
              ];
              await saveVisualAgentWorkspaceCanvas({
                id: workspaceId,
                schemaVersion: PERSIST_SCHEMA_VERSION,
                payloadJson: JSON.stringify(state),
                idempotencyKey: `mPreGen_${key}`,
              });
              placeholderSaved = true;
            }
          }
        } catch {
          // 画布写入失败不阻塞生成：图片仍会存入 workspace 资产
        }

        // 2) 创建生图 run（与桌面同一条任务化链路）
        const imageToken = ref ? buildInlineImageToken(ref.url, ref.label) : '';
        const runRes = await createWorkspaceImageGenRun({
          id: workspaceId,
          input: {
            prompt,
            targetKey: key,
            x: placement.x,
            y: placement.y,
            w: wh.w,
            h: wh.h,
            platformId: 'logical-model',
            modelId: pool.modelName,
            size: genSize,
            responseFormat: 'url',
            imageRefs: ref
              ? [{ refId: 1, assetSha256: ref.sha256, url: ref.url, label: '第1张图' }]
              : undefined,
            expectedImageRefCount: ref ? 1 : 0,
            userMessageContent: `${imageToken}(@size:${genSize}) ${prompt}`,
          },
          idempotencyKey: `imRun_${workspaceId}_${key}`,
        });
        if (!runRes.success || !runRes.data?.runId) {
          failCard(runRes.success ? '未返回 runId' : runRes.error?.message || '生成失败');
          void removeCanvasPlaceholder();
          return;
        }
        const runId = runRes.data.runId;
        setCards(prev => prev.map(card => card.key === key ? { ...card, runId } : card));

        // 3) 订阅进度（断流后查后端真实状态兜底，不盲判失败）
        const ac = new AbortController();
        abortersRef.current.push(ac);
        const applyDone = (url: string, asset?: SsePayload['asset']) => {
          setCards((prev) =>
            prev.map((c) =>
              c.key === key
                ? {
                    ...c,
                    status: 'done',
                    url,
                    assetId: asset?.id || c.assetId,
                    sha256: asset?.sha256 || c.sha256,
                  }
                : c
            )
          );
          scrollToBottom();
          // SSE 断流场景只有 URL 没有资产元数据：异步回捞补 assetId/sha256，保住「以图改图」可用
          if (!asset?.sha256) void hydrateCardAsset(url);
        };
        const isCardRunning = () => cardsRef.current.some((c) => c.key === key && c.status === 'running');

        // 看门狗轮询：与 SSE 并行跑（弱网下 SSE 可能长时间连不上，串行等重试耗尽会白等两分钟）。
        // 谁先拿到终态谁回填；卡片一旦离开 running 双方都自然停。
        // 服务器权威：后端 run 仍在 Queued/Running 时绝不本地判失败（否则用户重试会创建重复 run），
        // 前 5 分钟 5s 一查，之后降频到 15s 持续查询，直到终态或组件卸载。
        void (async () => {
          for (let attempt = 1; !ac.signal.aborted && isCardRunning(); attempt++) {
            await new Promise((r) => setTimeout(r, attempt <= 60 ? 5000 : 15000));
            if (ac.signal.aborted || !isCardRunning()) return;
            try {
              const res = await getImageGenRun({ runId, includeItems: true, includeImages: true });
              if (res.success && res.data?.run) {
                const run = res.data.run;
                if (run.status === 'Completed') {
                  const it = res.data.items?.find((i) => i.url);
                  if (it?.url) applyDone(it.url);
                  else failCard('生成完成但无图片数据，请重试');
                  return;
                }
                if (run.status === 'Failed' || run.status === 'Cancelled') {
                  const errItem = res.data.items?.find((i) => i.errorMessage);
                  failCard(run.status === 'Cancelled' ? '已取消' : errItem?.errorMessage || '生成失败');
                  return;
                }
                // Queued / Running：继续轮询
              }
            } catch {
              // 单次查询失败不终止轮询
            }
          }
        })();

        void streamImageGenRunWithRetry({
          runId,
          maxAttempts: 20,
          signal: ac.signal,
          onEvent: (evt) => {
            const data = String(evt.data ?? '').trim();
            if (!data) return;
            let o: SsePayload;
            try {
              o = JSON.parse(data) as SsePayload;
            } catch {
              return;
            }
            const t = String(o.type ?? '');
            if (t === 'imageDone') {
              const url = String(o.asset?.url || o.url || '');
              if (!url) {
                failCard('生成完成但图片数据为空，请重试');
                return;
              }
              applyDone(url, o.asset);
            } else if (t === 'imageError' || t === 'error') {
              failCard(String(o.errorMessage || '生成失败'));
            }
          },
        });
        // SSE 结束 ≠ 生成失败（服务器权威：后端继续跑），终态回填由上面的并行看门狗负责。
      } catch (e) {
        failCard(e instanceof Error ? e.message : '生成失败');
        void removeCanvasPlaceholder();
      }
    },
    [pickedPool, refImage, size, scrollToBottom, workspaceId, capabilitiesReady, currentCapabilities, sizeChoices, transfer]
  );

  // 列表页快捷创建的初始 prompt：模型与资产就绪后自动发送一次
  useEffect(() => {
    if (loading || initFiredRef.current) return;
    const pending = pendingInitRef.current;
    if (!pending || !pickedPool?.enabled || !capabilitiesReady) return;
    initFiredRef.current = true;
    pendingInitRef.current = null;
    transfer?.consume();
    void (async () => {
      let ref: RefImage | null = null;
      if (pending.assetId) {
        const a = transfer?.asset ?? assetsRef.current.find((x) => x.id === pending.assetId);
        if (a) ref = { assetId: a.id, sha256: a.sha256, url: a.url, label: a.prompt || '参考图' };
      }
      // 没有 assetId 但带了原图：先落盘再生成。落盘失败就明说，不静默丢图去跑一次纯文字。
      if (!ref && pending.inlineImage?.src) {
        const up = await uploadVisualAgentWorkspaceAsset({
          id: workspaceId,
          data: pending.inlineImage.src,
          prompt: pending.inlineImage.name || '参考图',
          idempotencyKey: `mInit_${workspaceId}_${Date.now()}`,
        });
        if (up.success) {
          const a = up.data.asset;
          setAssets((prev) => [...prev, a]);
          ref = { assetId: a.id, sha256: a.sha256, url: a.url, label: pending.inlineImage.name || '参考图' };
        } else {
          // 落盘失败就**不要替他生成**。
          //
          // 上一版只弹一句「这次将只按文字生成」然后照跑：用户在首页选了一张图、
          // 要的是「按这张图改」，结果拿到一次纯文字的付费生成，而他既没同意也没机会取消
          //（Codex PR #1476 P1）。提示只是把语义变更**通告**了一遍，不是征得同意。
          // 把提示词放回输入框、把图挂回参考位，他想重试就再点一次发送。
          toast.error(
            '参考图没能带进来，这次没有发送',
            `${up.error?.message || '未知错误'}。提示词已经放回输入框，重新选一张参考图再发，或者直接发纯文字。`,
          );
          setInput(pending.text);
          if (pending.size) setSize(pending.size);
          return;
        }
      }
      if (pending.assetId && !ref) {
        toast.error('未找到参考图，这次没有发送');
        setInput(pending.text);
        return;
      }
      await handleGenerate(pending.text, { ref, sizeOverride: pending.size || undefined });
    })();
  }, [loading, pickedPool, capabilitiesReady, handleGenerate, transfer, workspaceId]);

  const fileSelection = useRef<string | null>(null);
  useEffect(() => {
    setUploadingRef(false);
    return () => { fileSelection.current = null; };
  }, [workspaceId]);
  const onPickFile = useCallback(
    async (file: File | null) => {
      if (!file) return;
      const selection = newKey();
      fileSelection.current = selection;
      // 新文件通过校验且保存成功后才替换当前参考图。
      setUploadingRef(true);
      try {
        const prepared = await prepareVisualUpload(file);
        if (selection !== fileSelection.current) return;
        const asset = requireVisualAsset(await uploadVisualAgentWorkspaceAsset({
          id: workspaceId, ...prepared, idempotencyKey: `mRef_${workspaceId}_${selection}`,
        }));
        if (selection !== fileSelection.current) return;
        setAssets(prev => prev.some(a => a.id === asset.id) ? prev : [...prev, asset]);
        setRefImage({ assetId: asset.id, sha256: asset.sha256, url: asset.url, label: prepared.prompt });
      } catch (e) {
        if (selection === fileSelection.current) toast.error('参考图未添加', e instanceof Error ? e.message : '请重新上传');
      } finally {
        if (selection === fileSelection.current) setUploadingRef(false);
      }
    },
    [workspaceId]
  );

  const setAsReference = useCallback((a: { assetId?: string; sha256?: string; url?: string; prompt?: string }) => {
    if (!a.url || !a.sha256) {
      toast.info('该图片缺少资产信息，暂不能作为参考图');
      return;
    }
    fileSelection.current = null;
    setUploadingRef(false);
    setRefImage({ assetId: a.assetId || '', sha256: a.sha256, url: a.url, label: a.prompt || '参考图' });
    toast.success('已设为参考图', '在下方输入修改指令，例如：背景换成白色');
  }, []);

  const elapsedOf = (c: GenCard) => Math.max(0, Math.round((Date.now() - c.startedAt) / 1000));

  // 时间线 = 历史资产 + 本次会话卡片（历史资产里已包含本次已完成的图时按 sha 去重）
  const doneShas = useMemo(() => new Set(cards.filter((c) => c.sha256).map((c) => c.sha256)), [cards]);
  const timelineAssets = useMemo(
    () => assets.filter((a) => !doneShas.has(a.sha256)),
    [assets, doneShas]
  );
  const empty = !loading && timelineAssets.length === 0 && cards.length === 0;

  const actionBtnCls =
    'h-8 px-2.5 inline-flex items-center gap-1 rounded-lg text-[12px] active:opacity-70';
  const actionBtnStyle: React.CSSProperties = {
    background: 'rgba(255,255,255,0.08)',
    color: 'rgba(255,255,255,0.85)',
    border: '1px solid rgba(255,255,255,0.1)',
  };

  const renderImageCard = (args: {
    key: string;
    url: string;
    previewUrl?: string | null;
    prompt?: string;
    sha256?: string;
    assetId?: string;
    refUrl?: string;
  }) => (
    // shrink-0 必须有：滚动容器是 flex-col，卡片默认可收缩，会被压到容器高度内、
    // footer 被 overflow-hidden 裁掉且无法滚动（2026-07-10 真机反馈"无法操作"的根因）
    <div key={args.key} className="shrink-0 rounded-2xl overflow-hidden" style={{ background: 'var(--bg-card, rgba(255,255,255,0.04))', border: '1px solid rgba(255,255,255,0.08)' }}>
      <button
        type="button"
        className="block w-full"
        onClick={() => setViewer({ url: args.url, prompt: args.prompt })}
        aria-label="放大预览"
      >
        <img src={args.previewUrl || args.url} onError={e => {
          if (e.currentTarget.getAttribute('src') !== args.url) e.currentTarget.src = args.url;
        }} alt={args.prompt || '生成图片'} className="w-full h-auto block" loading="lazy" />
      </button>
      <div className="px-3 py-2.5 flex flex-col gap-2">
        {args.prompt ? (
          <div className="text-[12px] leading-snug line-clamp-2" style={{ color: 'rgba(255,255,255,0.6)' }}>
            {args.prompt}
          </div>
        ) : null}
        <div className="flex items-center gap-1.5 flex-wrap">
          <button type="button" className={actionBtnCls} style={actionBtnStyle} onClick={() => setViewer({ url: args.url, prompt: args.prompt })}>
            <Expand size={13} /> 放大
          </button>
          {args.prompt ? (
            <button type="button" className={actionBtnCls} style={actionBtnStyle} onClick={() => void handleGenerate(args.prompt!)}>
              <RefreshCw size={13} /> 重新生成
            </button>
          ) : null}
          <button
            type="button"
            className={actionBtnCls}
            style={actionBtnStyle}
            onClick={() => setAsReference({ assetId: args.assetId, sha256: args.sha256, url: args.url, prompt: args.prompt })}
          >
            <Wand2 size={13} /> 以图改图
          </button>
          <button type="button" className={actionBtnCls} style={actionBtnStyle} onClick={() => window.open(args.url, '_blank', 'noopener')}>
            <Download size={13} /> 下载
          </button>
        </div>
      </div>
    </div>
  );

  return (
    <div className="surface-tone-dark h-full min-h-0 flex flex-col" data-tour-id="visual-editor-root" style={{ background: '#101014' }}>
      {/* 顶部栏 */}
      <div className="shrink-0 h-12 px-2 flex items-center gap-1" style={{ borderBottom: '1px solid rgba(255,255,255,0.08)' }}>
        <button
          type="button"
          className="h-9 w-9 inline-flex items-center justify-center rounded-lg active:opacity-70"
          style={{ color: 'rgba(255,255,255,0.8)' }}
          onClick={goBack}
          aria-label="返回项目列表"
        >
          <ArrowLeft size={18} />
        </button>
        <div className="flex-1 min-w-0 text-[14px] font-medium truncate" style={{ color: 'rgba(255,255,255,0.9)' }}>
          {title || '视觉创作'}
        </div>
        {/* 模型可见性：展示当前逻辑模型；多个模型可切换，单模型纯展示 */}
        {pickedPool ? (
          modelOptions.length > 1 ? (
            <button
              type="button"
              className="h-8 px-2.5 rounded-lg text-[11px] inline-flex items-center gap-1.5 max-w-[min(28vw,150px)] active:opacity-70"
              aria-label={`选择模型，当前为${pickedPool.name}`}
              style={{ color: 'rgba(255,255,255,0.6)', background: 'rgba(255,255,255,0.06)' }}
              onClick={() => setPoolSheetOpen(true)}
            >
              <VisualModelIcon model={pickedPool} size={14} /><span className="truncate max-[359px]:hidden">{pickedPool.name}</span>
            </button>
          ) : (
            <span className="text-[11px] font-mono truncate max-w-[120px]" style={{ color: 'rgba(255,255,255,0.55)' }}>
              {pickedPool.name}
            </span>
          )
        ) : <button type="button" className="h-8 px-2 text-[11px]" onClick={() => setPoolSheetOpen(true)}>选择模型</button>}
        <button
          type="button"
          className="h-8 px-2.5 inline-flex items-center gap-1 rounded-lg text-[12px] active:opacity-70"
          style={actionBtnStyle}
          data-tour-id="visual-mobile-canvas"
          onClick={onOpenCanvas}
        >
          <LayoutGrid size={13} /> 画布
        </button>
        <TipsEntryButton compact className="shrink-0" />
      </div>

      {/* 时间线 */}
      <div
        ref={listRef}
        className="flex-1 px-3 py-3 flex flex-col gap-3"
        style={{ minHeight: 0, overflowY: 'auto', overscrollBehavior: 'contain' }}
      >
        {loading ? (
          <div className="flex-1 flex items-center justify-center">
            <MapSpinner size={24} />
          </div>
        ) : null}

        {!loading && emergenceWorkId ? (
          <PosterHandoff key={`handoff-${emergenceWorkId}`} workId={emergenceWorkId} asked={!empty} onDraft={(request) => setInput((previous) => previous.trim() ? previous : request)} />
        ) : null}

        {empty && !emergenceWorkId ? (
          <div className="flex-1 flex flex-col items-center justify-center gap-3 px-6 text-center">
            <div className="text-[15px] font-medium" style={{ color: 'rgba(255,255,255,0.85)' }}>
              说一句话，生成第一张图
            </div>
            <div className="text-[12px] leading-relaxed" style={{ color: 'rgba(255,255,255,0.45)' }}>
              生成的图片会同步到这个项目的画布，电脑上打开可继续精细排版
            </div>
            <div className="flex flex-col gap-2 w-full mt-2">
              {EXAMPLE_PROMPTS.map((p) => (
                <button
                  key={p}
                  type="button"
                  className="w-full px-3 py-2.5 rounded-xl text-[13px] text-left active:opacity-70"
                  style={{ background: 'rgba(255,255,255,0.06)', color: 'rgba(255,255,255,0.7)', border: '1px solid rgba(255,255,255,0.08)' }}
                  onClick={() => setInput(p)}
                >
                  {p}
                </button>
              ))}
            </div>
          </div>
        ) : null}

        {timelineAssets.map((a) =>
          renderImageCard({ key: `asset_${a.id}`, url: a.url, previewUrl: a.canvasPreviewUrl, prompt: a.prompt || undefined, sha256: a.sha256, assetId: a.id })
        )}

        {cards.map((c) => {
          if (c.status === 'done' && c.url) {
            return renderImageCard({ key: c.key, url: c.url, prompt: c.prompt, sha256: c.sha256, assetId: c.assetId, refUrl: c.refUrl });
          }
          if (c.status === 'error') {
            return (
              <div key={c.key} className="shrink-0 rounded-2xl px-3 py-3 flex flex-col gap-2" style={{ background: 'rgba(180,40,40,0.12)', border: '1px solid rgba(220,80,80,0.35)' }}>
                <div className="text-[12px] leading-snug" style={{ color: 'rgba(255,255,255,0.6)' }}>{c.prompt}</div>
                <div className="text-[13px]" style={{ color: 'var(--accent-fg-danger)' }}>{c.errorMessage || '生成失败'}</div>
                <div>
                  <button type="button" className={actionBtnCls} style={actionBtnStyle} onClick={() => void handleGenerate(c.prompt, { ref: c.ref ?? null, sizeOverride: c.size })}>
                    <RefreshCw size={13} /> 重试
                  </button>
                </div>
              </div>
            );
          }
          // 生成中：产物形状的骨架卡（按请求比例撑开）+ 计时
          return (
            <div key={c.key} className="shrink-0 rounded-2xl overflow-hidden" style={{ background: 'var(--bg-card, rgba(255,255,255,0.04))', border: '1px solid rgba(255,255,255,0.08)' }}>
              <div className="relative w-full" style={{ paddingBottom: `${cardRatio(c.size) * 100}%` }}>
                <div
                  className="absolute inset-0 animate-pulse"
                  style={{ background: 'linear-gradient(135deg, rgba(255,255,255,0.06) 0%, rgba(255,255,255,0.12) 50%, rgba(255,255,255,0.06) 100%)' }}
                />
                <div className="absolute inset-0 flex flex-col items-center justify-center gap-2">
                  <MapSpinner size={20} />
                  <div className="text-[12px]" style={{ color: 'rgba(255,255,255,0.55)' }}>
                    正在生成 · 已等待 {elapsedOf(c)}s
                  </div>
                </div>
              </div>
              <div className="px-3 py-2.5 text-[12px] leading-snug line-clamp-2" style={{ color: 'rgba(255,255,255,0.6)' }}>
                {c.prompt}
              </div>
            </div>
          );
        })}
      </div>

      {/* 底部输入区 */}
      <div className="shrink-0 px-3 pt-2 flex flex-col gap-2" style={{ borderTop: '1px solid rgba(255,255,255,0.08)', paddingBottom: 'calc(env(safe-area-inset-bottom, 0px) + 10px)' }}>
        <ImageGenerationCancelActions key={workspaceId} items={cards} />
        {refImage ? (
          <div className="flex items-center gap-2 px-2 py-1.5 rounded-xl" style={{ background: 'rgba(255,255,255,0.06)' }}>
            <img src={assets.find(a => a.id === refImage.assetId)?.canvasPreviewUrl || refImage.url} onError={e => {
              if (e.currentTarget.getAttribute('src') !== refImage.url) e.currentTarget.src = refImage.url;
            }} alt="参考图" className="h-9 w-9 rounded-lg object-cover" />
            <div className="flex-1 min-w-0 text-[12px] truncate" style={{ color: 'rgba(255,255,255,0.65)' }}>
              参考图 · {refImage.label}
            </div>
            <button
              type="button"
              className="h-7 w-7 inline-flex items-center justify-center rounded-lg active:opacity-70"
              style={{ color: 'rgba(255,255,255,0.6)' }}
              onClick={() => {
                fileSelection.current = null;
                setUploadingRef(false);
                setRefImage(null);
              }}
              aria-label="移除参考图"
            >
              <X size={14} />
            </button>
          </div>
        ) : null}
        <div className="flex items-center gap-1.5 overflow-x-auto" style={{ scrollbarWidth: 'none' }}>
          {sizeChoices.map((s) => (
            <button
              key={s.size}
              type="button"
              className="h-7 px-2.5 rounded-full text-[11px] shrink-0 whitespace-nowrap active:opacity-70"
              style={
                size === s.size
                  ? { background: 'rgba(120,120,255,0.25)', color: 'var(--accent-fg-blue)', border: '1px solid rgba(140,140,255,0.5)' }
                  : { background: 'rgba(255,255,255,0.06)', color: 'rgba(255,255,255,0.55)', border: '1px solid rgba(255,255,255,0.08)' }
              }
              onClick={() => setSize(s.size)}
            >
              {s.aspectRatio} · {s.size}
            </button>
          ))}
        </div>
        {(!pickedPool?.enabled || !capabilitiesReady) && <p role="status" className="text-xs" style={{ color: 'var(--text-secondary)' }}>
          {!pickedPool?.enabled ? '请先选择已开放模型；管理员可在视觉创作首页配置默认模型。' : capabilityError || '正在读取模型能力…'}
        </p>}
        {/* 分支预览的 CDS 浮标停靠在左下角，给参考图按钮留出点击空间。 */}
        <div className="flex items-end gap-2 [body:has(#cds-v13-widget)_&]:pl-11">
          <button
            type="button"
            className="h-10 w-10 shrink-0 inline-flex items-center justify-center rounded-xl active:opacity-70"
            style={actionBtnStyle}
            onClick={() => fileInputRef.current?.click()}
            disabled={loading || uploadingReference || !currentCapabilities?.supportsImageToImage}
            aria-label="上传参考图"
            title="保存原图及其元数据，每张最多 15 MB"
          >
            {uploadingReference ? <MapSpinner size={16} /> : <ImagePlus size={17} />}
          </button>
          <input
            ref={fileInputRef}
            type="file"
            accept="image/*"
            className="hidden"
            onChange={(e) => {
              void onPickFile(e.target.files?.[0] ?? null);
              e.target.value = '';
            }}
          />
          <textarea
            value={input}
            onChange={(e) => setInput(e.target.value)}
            rows={1}
            placeholder={refImage ? '描述要怎么改这张图…' : '描述你想生成的画面…'}
            className="min-w-0 flex-1 resize-none rounded-xl px-3 py-2.5 text-[14px] outline-none"
            style={{
              background: 'rgba(255,255,255,0.06)',
              color: 'rgba(255,255,255,0.9)',
              border: '1px solid rgba(255,255,255,0.1)',
              minHeight: 40,
              maxHeight: 96,
            }}
          />
          <button
            type="button"
            className="h-10 w-10 shrink-0 inline-flex items-center justify-center rounded-xl active:opacity-70 disabled:opacity-40"
            style={{ background: 'rgba(120,120,255,0.85)', color: '#fff' }}
            onClick={() => void handleGenerate(input)}
            disabled={!input.trim() || uploadingReference || loading || !pickedPool?.enabled || !capabilitiesReady}
            aria-label="生成"
          >
            <Send size={16} />
          </button>
        </div>
      </div>

      {/* 全屏预览（frontend-modal：createPortal + inline 尺寸） */}
      {viewer
        ? createPortal(
            <div
              className="fixed inset-0 z-[120] flex flex-col"
              style={{ background: 'rgba(0,0,0,0.92)' }}
              onClick={() => setViewer(null)}
            >
              <div className="shrink-0 flex justify-end p-3">
                <button
                  type="button"
                  className="h-9 w-9 inline-flex items-center justify-center rounded-full"
                  style={{ background: 'rgba(255,255,255,0.12)', color: '#fff' }}
                  aria-label="关闭预览"
                >
                  <X size={18} />
                </button>
              </div>
              <div className="flex-1 flex items-center justify-center px-2" style={{ minHeight: 0 }}>
                <img src={viewer.url} alt={viewer.prompt || '预览'} className="max-w-full max-h-full object-contain" onClick={(e) => e.stopPropagation()} />
              </div>
              {viewer.prompt ? (
                <div className="shrink-0 px-4 py-3 text-[12px] leading-snug" style={{ color: 'rgba(255,255,255,0.6)' }}>
                  {viewer.prompt}
                </div>
              ) : null}
            </div>,
            document.body
          )
        : null}

      {/* 模型选择（仅多个逻辑模型时可达） */}
      {poolSheetOpen
        ? createPortal(
            <div className="fixed inset-0 z-[120] flex flex-col justify-end" style={{ background: 'var(--modal-overlay)' }} onClick={() => setPoolSheetOpen(false)}>
              <div
                className="surface-tone-dark rounded-t-2xl flex flex-col"
                style={{
                  background: 'var(--panel-solid)',
                  maxHeight: '85dvh',
                  paddingBottom: 'calc(env(safe-area-inset-bottom, 0px) + 12px)',
                }}
                onClick={(e) => e.stopPropagation()}
              >
                <VisualModelMenuHeading onClose={() => setPoolSheetOpen(false)} />
                <div className="min-h-0 p-1.5" style={{ overflowY: 'auto', overscrollBehavior: 'contain' }}>
                {modelOptions.length === 0 && <p className="p-3 text-sm">尚未开放业务模型，请管理员在视觉创作首页的模型设置中配置。</p>}
                {modelOptions.map((g) => (
                  <button
                    key={g.id}
                    type="button"
                    disabled={!g.enabled}
                    className="w-full text-left px-3 py-3 rounded-xl active:opacity-70"
                    aria-pressed={g.id === pickedPool?.id}
                    style={{
                      background: g.id === pickedPool?.id ? 'var(--report-accent-soft)' : 'transparent',
                      border: g.id === pickedPool?.id ? '1px solid var(--report-accent-border)' : '1px solid transparent',
                      opacity: g.enabled ? 1 : 0.7,
                    }}
                    onClick={() => {
                      setPickedPoolId(g.id);
                      setPoolSheetOpen(false);
                    }}
                  >
                    <VisualModelOptionContent model={g} selected={g.id === pickedPool?.id} />
                  </button>
                ))}
                </div>
                <VisualModelMenuHint />
              </div>
            </div>,
            document.body
          )
        : null}
    </div>
  );
}
