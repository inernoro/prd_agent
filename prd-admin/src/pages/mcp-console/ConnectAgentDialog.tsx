import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  Check,
  ChevronDown,
  ChevronRight,
  Copy,
  RotateCcw,
  Settings2,
  ShieldAlert,
} from 'lucide-react';
import { Dialog } from '@/components/ui/Dialog';
import { createAgentApiKey, getMcpVisibleTools } from '@/services';
import type { McpCapabilityDto, McpVisibleToolsDto } from '@/services/contracts/mcpConsole';
import { toast } from '@/lib/toast';
import { copyToClipboard } from './clipboard';
import { accessLabel, hasManagementTier } from './editAuthorization';
import { capabilityVisual } from './capabilityRegistry';
import { autoPicks, picksToScopes, samePicks, type CapabilityPicks } from './scopePlan';
import { buildConnectionPrompt, CLIENT_KINDS, CLIENT_REGISTRY, DEFAULT_CLIENT, pairingCodeNotice, type ClientKind } from './clientRegistry';

/** 只有两屏：填名字 / 拿配置。中间那道「选能力」被收进高级设置了。 */
type Step = 'form' | 'connect';


/**
 * 授权自检的等待上限。
 *
 * 它是可选的加分项，不该有能力扣住那把已经生效的钥匙。超时后只是「没跑完」，
 * 钥匙照旧可见可复制 —— 判据是「用户手里有没有那串明文」，不是「自检有没有结论」。
 */
const SelfCheckTimeoutMs = 15_000;

/** 给一个不带超时的请求套上上限。超时返回 null，底下那条请求随它跑完，结果不再采用。 */
function withTimeout<T>(task: Promise<T>, ms: number): Promise<T | null> {
  return Promise.race([
    task,
    new Promise<null>((resolve) => {
      setTimeout(() => resolve(null), ms);
    }),
  ]);
}

/**
 * 接入弹窗 —— 起个名字，一键复制配置，完事。
 *
 * 上一版是三步向导：先让用户逐块勾能力，再出钥匙，再给配置。用户的原话是「步骤有点多，
 * 其实选择什么，客户是没有选择能力的」—— 让一个人对着五张卡片决定要不要把「网页托管的写入档」
 * 交出去，是把系统本来就该知道的事推给他判断（minimal-user-input）。
 *
 * 所以主路径上不放选择，只放**告知**：默认就是「你自己有的全部能力」，
 * 想改的人点开「高级设置」。这两档在服务端是两种语义，不只是界面折叠：
 *   - 没动过高级设置 → 自动档，钥匙不存清单，平台以后新上一块能力它自动就有；
 *   - 动过 → 手动档，按当时那份清单钉死，平台新增的不会自动进来（面板会告诉用户「你还能给它什么」）。
 *
 * 网页托管权限包含站点的上传、更新、删除和分享。
 * 连接配置与技能包在同一屏交付，避免只接了工具却没有操作指引。
 */
export function ConnectAgentDialog({
  open,
  onOpenChange,
  capabilities,
  endpointUrl,
  pairingCodeLifetimeMinutes,
  onCreated,
  shareUrl,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  capabilities: McpCapabilityDto[];
  endpointUrl: string;
  pairingCodeLifetimeMinutes?: number;
  onCreated: () => void;
  shareUrl?: string;
}) {
  const [step, setStep] = useState<Step>('form');
  const [clientName, setClientName] = useState('我的 Codex');
  const [advancedOpen, setAdvancedOpen] = useState(false);
  const [creating, setCreating] = useState(false);
  const [pairingCode, setPairingCode] = useState('');
  const [ttlDays, setTtlDays] = useState(90);
  const [plaintext, setPlaintext] = useState('');
  const [visible, setVisible] = useState<McpVisibleToolsDto | null>(null);
  const [checking, setChecking] = useState(false);
  const [checkTimedOut, setCheckTimedOut] = useState(false);
  const [checkError, setCheckError] = useState<string | null>(null);
  // 留着密钥 id 才能重试自检。明文不能重来，自检可以。
  const [issuedKeyId, setIssuedKeyId] = useState<string | null>(null);
  const [configTab, setConfigTab] = useState<ClientKind>(DEFAULT_CLIENT);
  const selectClient = useCallback((next: ClientKind) => {
    setClientName((name) => name === `我的 ${CLIENT_REGISTRY[configTab].label}` ? `我的 ${CLIENT_REGISTRY[next].label}` : name);
    setConfigTab(next);
  }, [configTab]);

  const defaults = useMemo(() => autoPicks(capabilities), [capabilities]);
  const [picks, setPicks] = useState<CapabilityPicks>(defaults);
  // 「用户碰过高级设置没有」是一个独立的事实，不能从 picks 与 defaults 的差异反推：
  // 能力目录是异步拉回来的，弹窗先挂载时 defaults 还是空的，之后一变，
  // 「没碰过但两者不相等」这个中间态就会被读成「碰过」，跟着 picks 就再也不更新了 ——
  // 高级设置一打开显示「一块都没开」，而实际提交的是自动档（全给）。
  const [dirty, setDirty] = useState(false);
  useEffect(() => {
    if (!dirty) setPicks(defaults);
  }, [defaults, dirty]);

  const changePicks = useCallback((next: CapabilityPicks) => {
    setDirty(true);
    setPicks(next);
  }, []);

  /**
   * 用户动过高级设置就钉死；没动过（或改回默认了）就跟着他的权限走。
   * 判据是「这份清单跟默认档一不一样」，不是「他有没有点开过面板」——
   * 点开看一眼又原样关掉的人，不该因此失去「平台新增能力自动进来」。
   */
  const scopeMode: 'auto' | 'manual' = samePicks(picks, defaults) ? 'auto' : 'manual';
  const scopes = useMemo(() => picksToScopes(capabilities, picks), [capabilities, picks]);

  const reset = useCallback(() => {
    setStep('form');
    setClientName('我的 Codex');
    setConfigTab(DEFAULT_CLIENT);
    setAdvancedOpen(false);
    setPicks(defaults);
    setDirty(false);
    setPlaintext('');
    setPairingCode('');
    setTtlDays(90);
    setVisible(null);
    setChecking(false);
    setCheckTimedOut(false);
    setCheckError(null);
    setIssuedKeyId(null);
    // 关闭/重置即作废在途自检：它的回应回来时号已经对不上，不会再往界面上写
    checkGenRef.current += 1;
  }, [defaults]);

  // 自检是后台跑的，而弹窗随时可能被关掉、重开、再签一把新钥匙。没有代次的话，
  // 上一把钥匙的回应可以在关闭后落地（显示成新钥匙的工具清单），或者晚到一步把新自检的
  // 结果盖掉 —— 用户看到的是**别的钥匙**能调什么。所以每次自检领一个号，回来先验号。
  const checkGenRef = useRef(0);

  const runSelfCheck = useCallback(async (keyId: string) => {
    const gen = ++checkGenRef.current;
    setChecking(true);
    setCheckTimedOut(false);
    setCheckError(null);
    const check = await withTimeout(getMcpVisibleTools(keyId), SelfCheckTimeoutMs);
    if (gen !== checkGenRef.current) return;   // 号过期：期间关过弹窗或又发了一把钥匙
    if (check === null) setCheckTimedOut(true);
    else if (check.success && check.data) setVisible(check.data);
    // 超时之外的失败（401 / 500 / 网络断）原来什么都不设：转圈直接消失，
    // 既没有结果也没有说法，更没有重试 —— 而这把钥匙的明文只出现这一次。
    else setCheckError(check.error?.message || '自检没能完成，钥匙已经发出来了，可以先复制保存。');
    setChecking(false);
  }, []);

  const handleClose = useCallback(
    (next: boolean) => {
      // 签发在途时不许关。密钥明文只在这一次响应里出现，关掉就 reset 掉了 ——
      // 而后台那把钥匙已经建出来了，用户手里多一把自己看不到、也找不回来的钥匙。
      if (!next && creating) return;
      onOpenChange(next);
      if (!next) reset();
    },
    [onOpenChange, reset, creating],
  );

  const createKey = useCallback(async () => {
    // 自动档不提交清单（服务端不存），所以「一个都没勾」只可能出现在手动档。
    if (!shareUrl && scopeMode === 'manual' && scopes.length === 0) {
      toast.error('至少留一块能力', '一块都不留的话，它连上来什么也做不了');
      return;
    }
    setCreating(true);
    const res = await createAgentApiKey({
      name: (clientName.trim() || '未命名客户端') + (shareUrl ? ' · 缺陷分享' : ''),
      scopes: shareUrl ? ['defect-agent:share'] : scopeMode === 'auto' ? [] : scopes,
      ttlDays: shareUrl ? 1 : ttlDays,
      scopeMode: shareUrl ? 'manual' : scopeMode,
      includePairingCode: true,
    });
    if (!res.success || !res.data) {
      setCreating(false);
      toast.error('密钥创建失败', res.error?.message);
      return;
    }
    // 钥匙已经在服务端生效，而明文只在这一次响应里出现 —— 先把它交到用户手上，再做别的。
    // 上一版把自检 await 在这中间（为的是不让用户连点两次签出两把钥匙），代价是：
    // 自检那条请求没有超时，一旦挂住，用户既看不到已经生效的钥匙、也关不掉弹窗
    // （关闭在签发期间被锁着），刷新一次那串明文就永久没了。
    // 连点的洞用另一种方式堵：跟着切到「接上」那一步，签发按钮随上一步一起卸载，
    // 压根不存在第二次可点 —— 两个性质同时成立，不用二选一。
    setPlaintext(res.data.apiKey);
    setPairingCode(res.data.pairingCode ?? '');
    setStep('connect');
    setCreating(false);
    onCreated();

    const keyId = res.data.item?.id;
    if (!keyId) return;
    setIssuedKeyId(keyId);
    await runSelfCheck(keyId);
  }, [clientName, scopes, scopeMode, onCreated, runSelfCheck, shareUrl, ttlDays]);

  const configSnippet = useMemo(
    () => CLIENT_REGISTRY[configTab].config(endpointUrl, plaintext || 'sk-ak-你的密钥'),
    [configTab, endpointUrl, plaintext],
  );
  const connectionPrompt = useMemo(() => {
    if (!pairingCode) return '';
    try { return buildConnectionPrompt(configTab, endpointUrl, pairingCode, shareUrl); }
    catch { return ''; }
  }, [configTab, endpointUrl, pairingCode, shareUrl]);

  return (
    <Dialog
      contentClassName="mcp-mobile-dialog"
      open={open}
      onOpenChange={handleClose}
      title="接入你的智能体"
      description={shareUrl ? '仅限分享的缺陷，有效期 1 天。' : '复制一条口令，接入 MAP 并自检。'}
      maxWidth={560}
      content={
        <div className="flex flex-col gap-4">
          {step === 'form' && (
            <>
              <ClientTabs value={configTab} onChange={selectClient} />
              <label className="flex flex-col gap-1.5">
                <span className="text-[12px] font-medium" style={{ color: 'var(--text-secondary)' }}>
                  给它起个名字
                </span>
                <input
                  value={clientName}
                  onChange={(e) => setClientName(e.target.value)}
                  className="h-[38px] rounded-lg px-3 text-[13.5px]"
                  style={{
                    background: 'var(--bg-secondary)',
                    border: '1px solid transparent',
                    color: 'var(--text-primary)',
                  }}
                />
                <span className="text-[11px]" style={{ color: 'var(--text-muted)' }}>
                  随便起 —— 以后想断开它，按这个名字找。
                </span>
              </label>

              {!shareUrl && <>
              <ScopeDisclosure
                capabilities={capabilities}
                picks={picks}
                scopeMode={scopeMode}
                open={advancedOpen}
                onToggleOpen={() => setAdvancedOpen((v) => !v)}
                onChange={changePicks}
                onRestoreDefaults={() => {
                  setDirty(false);
                  setPicks(defaults);
                }}
              />
              {advancedOpen && <label className="flex items-center justify-between gap-2 text-xs text-token-secondary">
                授权有效期
                <select className="toolbar-fill h-9 rounded-lg px-2" value={ttlDays} onChange={e => setTtlDays(Number(e.target.value))}>
                  {[1, 90, 180, 365, 1095].map(days => <option key={days} value={days}>{days} 天</option>)}
                </select>
              </label>}
              </>}
            </>
          )}

          {step === 'connect' && (
            <div className="flex flex-col gap-3">
              <ClientTabs value={configTab} onChange={selectClient} />
              {connectionPrompt ? (
                <>
                  <p className="text-sm text-token-primary">把短口令发给受信任的 {CLIENT_REGISTRY[configTab].label}，无需另发密钥。</p>
                  <pre className="whitespace-pre-wrap break-all rounded-lg bg-token-nested p-3 text-xs text-token-primary">{connectionPrompt}</pre>
                  <p className="text-xs text-token-secondary">{pairingCodeNotice(pairingCodeLifetimeMinutes)}调用记录会归到你的账号和这个客户端，请勿公开。</p>
                  <CopyPrimaryButton key={configTab} text={connectionPrompt} />
                </>
              ) : (
                <p role="alert" className="text-xs text-token-secondary">短口令暂时不可用。客户端已创建，请保存下方配置并手动接入。</p>
              )}
              <details open={!connectionPrompt} className="text-xs text-token-secondary">
                <summary className="cursor-pointer">手动配置与密钥（仅本次可见）</summary>
                <p className="my-2">{CLIENT_REGISTRY[configTab].configLocation}</p>
                <pre className="mb-2 whitespace-pre-wrap break-all rounded-lg bg-token-nested p-3">{configSnippet}</pre>
                <div className="flex flex-wrap gap-2">
                  <CopyButton text={configSnippet} label="仅复制配置" />
                  <CopyButton text={plaintext} label="仅复制密钥" />
                </div>
              </details>

              {checking && (
                <div
                  className="flex items-center gap-2 rounded-lg px-3.5 py-3"
                  style={{ background: 'var(--bg-sunken)', border: '1px solid var(--border-faint)' }}
                >
                  <span
                    className="block h-1.5 w-1.5 animate-pulse rounded-full"
                    style={{ background: 'var(--accent-primary)' }}
                  />
                  <span className="text-[12px]" style={{ color: 'var(--text-muted)' }}>
                    正在核对这把钥匙能看到哪些工具…（钥匙已经生效，可以先复制口令）
                  </span>
                </div>
              )}

              {(checkTimedOut || checkError) && (
                <div
                  className="rounded-lg px-3.5 py-3 text-[12px] leading-relaxed"
                  style={{
                    background: 'var(--semantic-warning-soft)',
                    border: '1px solid var(--semantic-warning-border)',
                    color: 'var(--semantic-warning-text)',
                  }}
                >
                  <div>
                    {checkTimedOut
                      ? '授权自检这次没跑完（超过 15 秒没有回应）。'
                      : `授权自检没能完成：${checkError}`}
                    这不影响上面那把钥匙 —— 它已经生效，复制走就能用。自检只是替你先核一遍授权对不对。
                  </div>
                  {issuedKeyId && (
                    <button
                      type="button"
                      onClick={() => void runSelfCheck(issuedKeyId)}
                      className="mt-2 rounded-md px-2.5 py-1 text-[12px] font-medium"
                      style={{ background: 'var(--bg-card)', border: '1px solid var(--border-subtle)' }}
                    >
                      重试自检
                    </button>
                  )}
                </div>
              )}

              {visible && (
                <div
                  className="flex flex-col gap-2 rounded-lg px-3.5 py-3"
                  style={{ background: 'var(--bg-sunken)', border: '1px solid var(--border-faint)' }}
                >
                  {/* 钥匙用不了的时候不能报「自检通过」：/api/mcp 那边会直接拒，
                      一个工具都调不动，报通过等于把用户送去撞墙。宽限期也照实说，
                      不然某天突然全部调不动、找不着原因。 */}
                  <div className="flex items-center gap-2">
                    {visible.isActive ? (
                      <Check size={15} style={{ color: 'var(--semantic-success-text)' }} aria-hidden />
                    ) : (
                      <ShieldAlert size={15} style={{ color: 'var(--semantic-danger-text)' }} aria-hidden />
                    )}
                    <span className="text-[12.5px] font-semibold" style={{ color: 'var(--text-primary)' }}>
                      {visible.isActive
                        ? `授权自检通过：这把钥匙能看到 ${visible.toolCount} 个工具`
                        : '这把钥匙现在用不了，接上去一个工具也调不动'}
                    </span>
                  </div>
                  {visible.unusableReason && (
                    <div
                      className="text-[11.5px] leading-relaxed"
                      style={{ color: visible.isActive ? 'var(--semantic-warning-text)' : 'var(--semantic-danger-text)' }}
                    >
                      {visible.unusableReason}
                      {visible.isActive ? '。可在接入配置中续期。' : '。请另建一把新钥匙。'}
                    </div>
                  )}
                  <span className="text-[11px] leading-relaxed" style={{ color: 'var(--text-muted)' }}>
                    已核对服务端授权。请让智能体实际调用一次只读工具，确认连接成功。
                  </span>
                </div>
              )}
            </div>
          )}

          {/* 底部动作 */}
          <div className="flex flex-wrap items-center gap-2.5 pt-0.5">
            {step === 'form' && (
              <button
                type="button"
                disabled={creating}
                onClick={() => void createKey()}
                className="flex h-10 flex-1 items-center justify-center gap-2 rounded-lg text-[13.5px] font-semibold disabled:opacity-60"
                style={{ background: 'var(--accent-primary-solid)', color: 'var(--accent-on-primary)' }}
              >
                {creating ? '正在生成…' : '生成接入配置'}
              </button>
            )}
            {step === 'connect' && (
              <>
                <button
                  type="button"
                  onClick={() => handleClose(false)}
                  className="h-10 rounded-lg px-4 text-[13px] font-medium"
                  style={{
                    background: 'var(--bg-card)',
                    border: '1px solid var(--border-subtle)',
                    color: 'var(--text-secondary)',
                  }}
                >
                  完成
                </button>
              </>
            )}
          </div>

          <p className="text-center text-[11px] leading-relaxed" style={{ color: 'var(--text-muted)' }}>
            {step === 'form'
              ? `有效期 ${shareUrl ? 1 : ttlDays} 天，可在接入台管理授权和额度。`
              : '关闭后将无法再次查看配对码和完整密钥。'}
          </p>
        </div>
      }
    />
  );
}

function ClientTabs({ value, onChange }: { value: ClientKind; onChange: (kind: ClientKind) => void }) {
  return (
    <div className="grid grid-cols-2 gap-1 rounded-lg p-1 md:flex md:flex-wrap" style={{ background: 'var(--tab-container-bg)' }} aria-label="接入客户端">
      {CLIENT_KINDS.map((kind) => (
        <button
          key={kind}
          type="button"
          aria-pressed={value === kind}
          onClick={() => onChange(kind)}
          className="flex-1 whitespace-nowrap rounded-md px-1.5 py-1.5 text-[12px] font-medium max-md:min-h-11"
          style={value === kind
            ? { background: 'var(--bg-card)', color: 'var(--text-primary)' }
            : { background: 'transparent', color: 'var(--text-muted)' }}
        >{CLIENT_REGISTRY[kind].label}</button>
      ))}
    </div>
  );
}

/**
 * 「默认给什么」那一块：先告知，再给一个可以改的入口。
 *
 * 折叠态是**说明**（无边框标签），展开态才是**选择**（有开关）。上一版把两者画成
 * 一排大小不一的按钮，读者分不清哪个能点 —— 说明和动作要在视觉上分开。
 */
function ScopeDisclosure({
  capabilities,
  picks,
  scopeMode,
  open,
  onToggleOpen,
  onChange,
  onRestoreDefaults,
}: {
  capabilities: McpCapabilityDto[];
  picks: CapabilityPicks;
  scopeMode: 'auto' | 'manual';
  open: boolean;
  onToggleOpen: () => void;
  onChange: (next: CapabilityPicks) => void;
  onRestoreDefaults: () => void;
}) {
  const granted = capabilities.filter((cap) => picks[cap.key]?.read || picks[cap.key]?.write);
  const blocked = capabilities.filter((cap) => !cap.availableToMe);

  return (
    <div
      className="flex flex-col gap-2.5 rounded-lg px-3.5 py-3"
      style={{ background: 'var(--bg-nested)', border: '1px solid transparent' }}
    >
      <div className="flex items-center gap-2">
        <span className="flex-1 text-[12px] font-semibold" style={{ color: 'var(--text-primary)' }}>
          {scopeMode === 'auto' ? '默认授权账号可用的全部操作' : '仅授权已选操作'}
        </span>
        <button
          type="button"
          onClick={onToggleOpen}
          aria-expanded={open}
          className="flex h-7 items-center gap-1.5 rounded-md pl-2.5 pr-2 text-[12px] font-medium"
          style={{
            background: 'var(--bg-secondary)',
            border: '1px solid transparent',
            color: 'var(--text-secondary)',
          }}
        >
          <Settings2 size={13} aria-hidden />
          高级设置
          {open ? <ChevronDown size={13} aria-hidden /> : <ChevronRight size={13} aria-hidden />}
        </button>
      </div>

      {/* 折叠态：告知可用能力 */}
      {!open && (
        <div className="flex flex-wrap gap-1.5">
          {granted.map((cap) => {
            const v = capabilityVisual(cap.key);
            const pick = picks[cap.key];
            const Icon = v.icon;
            return (
              <span
                key={cap.key}
                className="flex h-[23px] items-center gap-1.5 rounded-full px-2.5 text-[11px]"
                style={{ background: v.soft, border: `1px solid ${v.border}`, color: v.text }}
              >
                <Icon size={11} aria-hidden />
                {cap.title}
                {hasManagementTier(cap.key)
                  ? ` · ${accessLabel(cap, pick?.write ? 'write' : 'read')}`
                  : pick?.write && cap.readScope ? ' · 读写' : ''}
              </span>
            );
          })}
        </div>
      )}

      {/* 展开态：这才是选择 */}
      {open && (
        <div className="flex flex-col gap-2">
          {capabilities.map((cap) => {
            const v = capabilityVisual(cap.key);
            const Icon = v.icon;
            const pick = picks[cap.key] ?? { read: false, write: false };
            const on = pick.read || pick.write;
            const disabled = !cap.availableToMe;
            // 只有写入档、没有只读档的能力：开了就是把写入交出去，卡片上必须写明白
            const writeOnly = !cap.readScope && !!cap.writeScope;
            if (disabled) return null;
            return (
              <div
                key={cap.key}
                className="flex flex-col gap-2 rounded-lg px-3 py-2.5"
                style={{
                  background: 'var(--bg-sunken)',
                  border: on ? `1px solid ${v.border}` : '1px solid var(--border-faint)',
                }}
              >
                <label className="flex cursor-pointer items-start gap-2.5">
                  <span
                    className="mt-0.5 flex h-[26px] w-[26px] shrink-0 items-center justify-center rounded-md"
                    style={{ background: v.soft, border: `1px solid ${v.border}`, color: v.text }}
                  >
                    <Icon size={13} aria-hidden />
                  </span>
                  <span className="flex flex-1 flex-col gap-0.5">
                    <span className="text-[13px] font-semibold" style={{ color: 'var(--text-primary)' }}>
                      {cap.title}
                    </span>
                    <span className="text-[11.5px] leading-relaxed" style={{ color: 'var(--text-muted)' }}>
                      {cap.summary}
                    </span>
                    {writeOnly && on && (
                      <span className="text-[11px] leading-relaxed" style={{ color: 'var(--semantic-warning-text)' }}>
                        这块没有「只看」的档位：开着就是允许它生成内容、写进你的空间。
                      </span>
                    )}
                  </span>
                  <input
                    type="checkbox"
                    className="mt-1 shrink-0"
                    checked={on}
                    onChange={(e) => {
                      const next = e.target.checked;
                      onChange({
                        ...picks,
                        [cap.key]: next
                          ? {
                              read: !!cap.readScope,
                              write: !!cap.writeScope && cap.writeAvailableToMe,
                            }
                          : { read: false, write: false },
                      });
                    }}
                  />
                </label>

                {/* 读写两档的能力才谈得上「能看 / 能写」；只有写入档的能力开着就是写 */}
                {on && cap.readScope && cap.writeScope && (
                  <div className="flex gap-1.5 pl-[36px]">
                    <span
                      className="flex h-[22px] items-center gap-1.5 rounded-md px-2 text-[11px]"
                      style={{ background: v.soft, border: `1px solid ${v.border}`, color: v.text }}
                    >
                      <Check size={11} aria-hidden />
                      {hasManagementTier(cap.key) ? accessLabel(cap, 'read') : '能看'}
                    </span>
                    <label
                      className={`flex h-[22px] items-center gap-1.5 rounded-md px-2 text-[11px] ${cap.writeAvailableToMe ? 'cursor-pointer' : 'cursor-not-allowed'}`}
                      style={
                        pick.write
                          ? { background: v.soft, border: `1px solid ${v.border}`, color: v.text }
                          : {
                              background: 'var(--semantic-neutral-soft)',
                              border: '1px solid var(--semantic-neutral-border)',
                              color: 'var(--text-muted)',
                            }
                      }
                    >
                      <input
                        type="checkbox"
                        className="h-[11px] w-[11px]"
                        disabled={!cap.writeAvailableToMe}
                        checked={pick.write}
                        onChange={(e) =>
                          onChange({ ...picks, [cap.key]: { read: true, write: e.target.checked } })
                        }
                      />
                      {hasManagementTier(cap.key) ? accessLabel(cap, 'write') : '能写'}
                      {!cap.writeAvailableToMe && '（未授权）'}
                    </label>
                  </div>
                )}
              </div>
            );
          })}

          {blocked.map((cap) => (
            <div
              key={cap.key}
              className="flex items-center gap-2.5 rounded-lg px-3 py-2.5"
              style={{ background: 'var(--bg-sunken)', border: '1px solid var(--border-faint)', opacity: 0.6 }}
            >
              <ShieldAlert size={14} style={{ color: 'var(--semantic-warning-text)' }} aria-hidden />
              <span className="flex flex-1 flex-col gap-0.5">
                <span className="text-[12.5px] font-semibold" style={{ color: 'var(--text-secondary)' }}>
                  {cap.title}
                </span>
                <span className="text-[11px]" style={{ color: 'var(--text-muted)' }}>
                  你自己还没有这块权限，得先找管理员开通
                </span>
              </span>
            </div>
          ))}

          <div className="flex items-center gap-2">
            <span className="flex-1 text-[11px] leading-relaxed" style={{ color: 'var(--text-muted)' }}>
              {scopeMode === 'auto'
                ? '跟随账号权限，自动获得新开放的能力。'
                : '改过之后就按这份清单钉死：以后平台新上的能力不会自动进来，会在客户端那行提醒你。'}
            </span>
            {scopeMode === 'manual' && (
              <button
                type="button"
                onClick={onRestoreDefaults}
                className="flex h-7 shrink-0 items-center gap-1.5 rounded-md px-2.5 text-[11.5px] font-medium"
                style={{
                  background: 'var(--bg-card)',
                  border: '1px solid var(--border-subtle)',
                  color: 'var(--text-secondary)',
                }}
              >
                <RotateCcw size={12} aria-hidden />
                还原默认
              </button>
            )}
          </div>
        </div>
      )}

      <p className="text-[11px] leading-relaxed" style={{ color: 'var(--text-muted)' }}>
        网页托管权限包含上传、更新、公开、分享和删除。生图每天有额度上限。
      </p>
    </div>
  );
}

function CopyPrimaryButton({ text }: { text: string }) {
  const [copied, setCopied] = useState(false);
  const [failed, setFailed] = useState(false);
  return (
    <button
      type="button"
      onClick={async () => {
        setFailed(false);
        if (await copyToClipboard(text)) {
          setCopied(true);
          window.setTimeout(() => setCopied(false), 1600);
        } else {
          setFailed(true);
          window.setTimeout(() => setFailed(false), 3200);
        }
      }}
      className="flex h-10 min-w-[180px] flex-1 items-center justify-center gap-2 whitespace-nowrap rounded-lg text-[13.5px] font-semibold"
      style={{ background: 'var(--accent-primary-solid)', color: 'var(--accent-on-primary)' }}
    >
      {copied ? <Check size={15} aria-hidden /> : <Copy size={15} aria-hidden />}
      {copied ? '已复制' : failed ? '复制失败，请手动选中' : '复制接入短口令'}
    </button>
  );
}

function CopyButton({ text, label }: { text: string; label: string }) {
  const [copied, setCopied] = useState(false);
  const [failed, setFailed] = useState(false);
  return (
    <button
      type="button"
      onClick={async () => {
        // 必须等它真的写进去再报「已复制」。剪贴板 API 在非安全来源、无权限或被浏览器
        // 拒绝时会直接不存在或 reject —— 而这里复制的是**只显示一次**的密钥明文，
        // 报一句假的「已复制」，用户就会安心关掉弹窗，然后手里什么都没有。
        setFailed(false);
        if (await copyToClipboard(text)) {
          setCopied(true);
          window.setTimeout(() => setCopied(false), 1600);
        } else {
          setFailed(true);
          window.setTimeout(() => setFailed(false), 3200);
        }
      }}
      className="flex h-8 shrink-0 items-center gap-1.5 rounded-md px-2.5 text-[11.5px] font-medium"
      style={{
        background: 'var(--bg-card)',
        border: '1px solid var(--border-subtle)',
        color: 'var(--text-secondary)',
      }}
    >
      {copied ? <Check size={13} aria-hidden /> : <Copy size={13} aria-hidden />}
      {copied ? '已复制' : failed ? '复制失败，请手动选中' : label}
    </button>
  );
}
