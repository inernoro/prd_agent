import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  Bot,
  Check,
  Clock3,
  Copy,
  Eye,
  KeyRound,
  Link2,
  Plug,
  ShieldAlert,
  ShieldCheck,
  SlidersHorizontal,
} from 'lucide-react';
import { Dialog } from '@/components/ui/Dialog';
import { useIsMobile } from '@/hooks/useBreakpoint';
import { createAgentApiKey } from '@/services';
import { deleteMcpClients } from '@/services/real/mcpConsole';
import type { McpCapabilityDto } from '@/services/contracts/mcpConsole';
import { toast } from '@/lib/toast';
import { copyToClipboard } from './clipboard';
import { capabilityVisual } from './capabilityRegistry';
import { buildUnifiedConnectionPrompt } from './clientRegistry';

type PermissionPreset = 'no-delete' | 'readonly' | 'custom' | 'full';

const PRESETS: Array<{
  key: PermissionPreset;
  label: string;
  hint: string;
  icon: typeof ShieldCheck;
}> = [
  {
    key: 'no-delete',
    label: '禁删除',
    hint: '跟随你的账号权限，但硬拦截一切删除、撤销分享与公开覆盖动作（推荐）。',
    icon: ShieldCheck,
  },
  {
    key: 'readonly',
    label: '仅只读',
    hint: '只能查询和读取内容，不能新建、修改、生图或删除任何数据。',
    icon: Eye,
  },
  {
    key: 'custom',
    label: '自选模块',
    hint: '仅放行选中的业务模块，可同时叠加防破坏保护。',
    icon: SlidersHorizontal,
  },
  {
    key: 'full',
    label: '全部权限',
    hint: '完全跟随你的账号权限，包含删除与公开操作，仅用于完全信任的智能体。',
    icon: ShieldAlert,
  },
];

interface IssuedCredential {
  keyId: string;
  signature: string;
  apiKey: string;
  pairingCode: string;
}

interface ManualCopyState {
  label: string;
  text: string;
}

/**
 * 统一零代码接入弹窗：
 * - 去掉客户端类型切换与原始 JSON/TOML 代码块，一条参数化指令通用所有智能体；
 * - 48 小时配对有效期，超时未接入自动销毁条目；
 * - 内置 4 档防破坏权限选择（默认「禁删除」），防止误操作或不受信任智能体删库。
 */
export function ConnectAgentDialog({
  open,
  onOpenChange,
  capabilities,
  endpointUrl,
  onCreated,
  shareUrl,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  capabilities: McpCapabilityDto[];
  endpointUrl: string;
  onCreated: () => void;
  shareUrl?: string;
}) {
  const [clientName, setClientName] = useState('我的办公智能体');
  const mobile = useIsMobile();
  const [preset, setPreset] = useState<PermissionPreset>('no-delete');
  const [selectedModules, setSelectedModules] = useState<string[]>([]);
  const [customBlockDestructive, setCustomBlockDestructive] = useState(true);
  const [creating, setCreating] = useState(false);
  const [, setIssued] = useState<IssuedCredential | null>(null);
  const [copiedWhat, setCopiedWhat] = useState<'prompt' | 'endpoint' | 'key' | null>(null);
  const [manualCopy, setManualCopy] = useState<ManualCopyState | null>(null);
  const [pairingUnavailable, setPairingUnavailable] = useState(false);

  const availableCapabilities = useMemo(
    () => capabilities.filter((cap) => cap.availableToMe),
    [capabilities],
  );

  const modulesInitializedRef = useRef(false);
  const issuedRef = useRef<IssuedCredential | null>(null);
  const inFlightRef = useRef<{ signature: string; promise: Promise<IssuedCredential | null> } | null>(null);
  const sessionGenRef = useRef(0);

  useEffect(() => {
    if (!open) {
      sessionGenRef.current += 1;
      inFlightRef.current = null;
      issuedRef.current = null;
      modulesInitializedRef.current = false;
      return;
    }
    if (!modulesInitializedRef.current && availableCapabilities.length > 0) {
      modulesInitializedRef.current = true;
      setSelectedModules(availableCapabilities.map((cap) => cap.key));
    }
  }, [open, availableCapabilities]);

  useEffect(() => () => {
    sessionGenRef.current += 1;
    inFlightRef.current = null;
  }, []);

  const reset = useCallback(() => {
    sessionGenRef.current += 1;
    inFlightRef.current = null;
    issuedRef.current = null;
    modulesInitializedRef.current = false;
    setClientName('我的办公智能体');
    setPreset('no-delete');
    setSelectedModules(availableCapabilities.map((cap) => cap.key));
    setCustomBlockDestructive(true);
    setCreating(false);
    setIssued(null);
    setCopiedWhat(null);
    setManualCopy(null);
    setPairingUnavailable(false);
  }, [availableCapabilities]);

  const handleClose = useCallback((next: boolean) => {
    if (!next && (creating || inFlightRef.current !== null)) return;
    onOpenChange(next);
    if (!next) reset();
  }, [creating, onOpenChange, reset]);

  const resolvedConfig = useMemo(() => {
    if (shareUrl) {
      return {
        scopeMode: 'manual' as const,
        scopes: ['defect-agent:share'],
        blockDestructive: true,
        readOnly: false,
        ttlDays: 1,
      };
    }
    if (preset === 'no-delete') {
      return {
        scopeMode: 'auto' as const,
        scopes: [] as string[],
        blockDestructive: true,
        readOnly: false,
        ttlDays: 365,
      };
    }
    if (preset === 'full') {
      return {
        scopeMode: 'auto' as const,
        scopes: [] as string[],
        blockDestructive: false,
        readOnly: false,
        ttlDays: 365,
      };
    }
    if (preset === 'readonly') {
      return {
        scopeMode: 'auto' as const,
        scopes: [] as string[],
        blockDestructive: true,
        readOnly: true,
        ttlDays: 365,
      };
    }
    const scopes: string[] = [];
    for (const cap of availableCapabilities) {
      if (!selectedModules.includes(cap.key)) continue;
      if (cap.readScope) scopes.push(cap.readScope);
      if (cap.writeScope && cap.writeAvailableToMe) scopes.push(cap.writeScope);
    }
    return {
      scopeMode: 'manual' as const,
      scopes,
      blockDestructive: customBlockDestructive,
      readOnly: false,
      ttlDays: 365,
    };
  }, [availableCapabilities, customBlockDestructive, preset, selectedModules, shareUrl]);

  const configSignature = useMemo(
    () => JSON.stringify({
      name: clientName.trim() || '我的办公智能体',
      ...resolvedConfig,
      shareUrl: shareUrl ?? null,
    }),
    [clientName, resolvedConfig, shareUrl],
  );

  useEffect(() => {
    setManualCopy(null);
    setCopiedWhat(null);
    setPairingUnavailable(false);
  }, [configSignature]);

  const ensureCredential = useCallback(async (): Promise<IssuedCredential | null> => {
    const targetSig = configSignature;
    if (issuedRef.current && issuedRef.current.signature === targetSig) {
      return issuedRef.current;
    }
    const activeFlight = inFlightRef.current;
    if (activeFlight) {
      if (activeFlight.signature === targetSig) {
        return await activeFlight.promise;
      }
      const genBeforeWait = sessionGenRef.current;
      await activeFlight.promise;
      if (genBeforeWait !== sessionGenRef.current) return null;
      if (issuedRef.current && issuedRef.current.signature === targetSig) {
        return issuedRef.current;
      }
    }
    if (!shareUrl && resolvedConfig.scopeMode === 'manual' && resolvedConfig.scopes.length === 0) {
      toast.error('至少选择一个模块', '未勾选任何模块时，智能体接入后无法调用任何工具');
      return null;
    }

    const gen = sessionGenRef.current;
    const prevCred = issuedRef.current;
    setCreating(true);
    setPairingUnavailable(false);

    const flight: { signature: string; promise: Promise<IssuedCredential | null> } = {
      signature: targetSig,
      promise: Promise.resolve(null),
    };

    const run = async (): Promise<IssuedCredential | null> => {
      try {
        const name = (clientName.trim() || '我的办公智能体') + (shareUrl ? ' · 缺陷分享' : '');
        const res = await createAgentApiKey({
          name,
          scopes: resolvedConfig.scopes,
          scopeMode: resolvedConfig.scopeMode,
          blockDestructive: resolvedConfig.blockDestructive,
          readOnly: resolvedConfig.readOnly,
          ttlDays: resolvedConfig.ttlDays,
          includePairingCode: true,
        });
        if (!res.success || !res.data) {
          if (gen === sessionGenRef.current) {
            toast.error('创建接入指令失败', res.error?.message);
          }
          return null;
        }
        const createdId = res.data.item?.id ?? '';
        if (gen !== sessionGenRef.current) {
          if (createdId) {
            void deleteMcpClients({ keyIds: [createdId], unusedOnly: true }).catch(() => {});
          }
          return null;
        }
        const next: IssuedCredential = {
          keyId: createdId,
          signature: targetSig,
          apiKey: res.data.apiKey,
          pairingCode: res.data.pairingCode ?? '',
        };
        issuedRef.current = next;
        setIssued(next);
        // 仅当旧凭证尚未配对且从未使用时自动清理；若智能体已用旧指令连上或已有调用，服务端原子跳过，绝不误删在线客户端。
        if (prevCred && prevCred.keyId && prevCred.keyId !== createdId) {
          try {
            const delRes = await deleteMcpClients({
              keyIds: [prevCred.keyId],
              unusedOnly: true,
              pendingOnly: Boolean(prevCred.pairingCode),
            });
            if (!delRes.success && gen === sessionGenRef.current) {
              toast.error('旧凭证未能自动清理', '请在客户端列表中手动删除上一次生成的未使用条目');
            }
          } catch {
            if (gen === sessionGenRef.current) {
              toast.error('旧凭证未能自动清理', '请在客户端列表中手动删除上一次生成的未使用条目');
            }
          }
        }
        if (gen === sessionGenRef.current) {
          onCreated();
        }
        return next;
      } catch {
        if (gen === sessionGenRef.current) {
          toast.error('网络异常，未能创建接入指令，请重试');
        }
        return null;
      } finally {
        if (inFlightRef.current === flight) {
          inFlightRef.current = null;
        }
        if (gen === sessionGenRef.current) {
          setCreating(false);
        }
      }
    };

    flight.promise = run();
    inFlightRef.current = flight;
    return await flight.promise;
  }, [clientName, configSignature, onCreated, resolvedConfig, shareUrl]);

  const markCopied = (target: 'prompt' | 'endpoint' | 'key') => {
    setCopiedWhat(target);
    window.setTimeout(() => setCopiedWhat((cur) => (cur === target ? null : cur)), 2400);
  };

  const copyUnifiedPrompt = async () => {
    const cred = await ensureCredential();
    if (!cred) return;
    if (!cred.pairingCode) {
      setPairingUnavailable(true);
      toast.error('配对服务暂时不可用', '请点击下方按钮分别复制服务地址与密钥手动配置');
      return;
    }
    let prompt: string;
    try {
      prompt = buildUnifiedConnectionPrompt(endpointUrl, cred.pairingCode, shareUrl);
    } catch {
      setPairingUnavailable(true);
      toast.error('配对码格式异常', '请使用下方按钮手动复制服务地址与密钥');
      return;
    }
    if (await copyToClipboard(prompt)) {
      setManualCopy(null);
      markCopied('prompt');
      toast.success('接入指令已复制，直接发送给任意智能体即可');
    } else {
      setManualCopy({
        label: '浏览器限制了自动复制，请选中下方完整指令（保留两行）手动复制：',
        text: prompt,
      });
      toast.error('剪贴板受限，请在下方文本框直接复制完整指令');
    }
  };

  const copyEndpoint = async () => {
    if (await copyToClipboard(endpointUrl)) {
      setManualCopy(null);
      markCopied('endpoint');
      toast.success('服务地址已复制');
    } else {
      setManualCopy({
        label: '浏览器限制了自动复制，请选中下方服务地址手动复制：',
        text: endpointUrl,
      });
      toast.error('剪贴板受限，请在下方文本框手动复制服务地址');
    }
  };

  const copyApiKey = async () => {
    const cred = await ensureCredential();
    if (!cred) return;
    if (await copyToClipboard(cred.apiKey)) {
      setManualCopy(null);
      markCopied('key');
      toast.success('密钥已复制（仅本次可见）');
    } else {
      setManualCopy({
        label: '浏览器限制了自动复制，请选中下方密钥手动复制（仅本次可见）：',
        text: cred.apiKey,
      });
      toast.error('剪贴板受限，请在下方文本框手动复制密钥');
    }
  };

  const toggleModule = (key: string) => {
    setSelectedModules((prev) => (
      prev.includes(key) ? prev.filter((item) => item !== key) : [...prev, key]
    ));
  };

  const activePresetMeta = PRESETS.find((item) => item.key === preset) ?? PRESETS[0];

  return (
    <Dialog
      contentClassName="mcp-mobile-dialog"
      open={open}
      onOpenChange={handleClose}
      title={
        <span className="inline-flex items-center gap-2.5">
          <span
            className="inline-grid size-7 place-items-center rounded-lg"
            style={{ background: 'var(--accent-primary-soft)', color: 'var(--accent-primary)' }}
          >
            <Plug size={15} aria-hidden />
          </span>
          <span>{shareUrl ? '临时分享接入' : '接入智能体'}</span>
        </span>
      }
      titleAction={mobile ? undefined :
        <span
          className="inline-flex items-center gap-1 rounded-full px-2.5 py-1 text-[11px] font-medium"
          style={{ background: 'var(--bg-secondary)', color: 'var(--text-secondary)' }}
        >
          <Clock3 size={11} aria-hidden />
          {shareUrl ? '1 天内有效' : '2 天内有效 · 未连自动清理'}
        </span>
      }
      maxWidth={520}
      content={
        <div className="flex flex-col gap-4">
          {mobile && <p className="flex items-center gap-2 text-[13px] font-medium text-token-secondary">
            <Clock3 size={14} aria-hidden />
            {shareUrl ? '1 天内有效' : '2 天内有效 · 未连自动清理'}
          </p>}
          <label className="flex flex-col gap-1.5">
            <span className="text-[12px] font-medium" style={{ color: 'var(--text-secondary)' }}>
              备注名称
            </span>
            <div
              className="flex h-[40px] items-center gap-2 rounded-lg px-3 max-md:h-11"
              style={{ background: 'var(--bg-secondary)' }}
            >
              <Bot size={15} aria-hidden style={{ color: 'var(--text-muted)', flexShrink: 0 }} />
              <input
                value={clientName}
                disabled={creating}
                onChange={(e) => setClientName(e.target.value)}
                placeholder="例如：我的办公智能体"
                className="min-w-0 flex-1 bg-transparent text-[13.5px] outline-none disabled:opacity-60 max-md:h-11 max-md:text-base"
                style={{ color: 'var(--text-primary)' }}
              />
            </div>
          </label>

          {!shareUrl && (
            <div className="flex flex-col gap-2">
              <div className="flex items-center justify-between gap-2 text-[12px] max-md:flex-col max-md:items-start max-md:gap-1 max-md:[&>span]:text-[13px]">
                <span className="font-medium" style={{ color: 'var(--text-secondary)' }}>
                  权限范围（防破坏保护）
                </span>
                <span className="text-[11px]" style={{ color: 'var(--text-muted)' }}>
                  点「自选模块」可逐项开关
                </span>
              </div>
              <div
                className="grid grid-cols-2 gap-1 rounded-xl p-1 sm:grid-cols-4"
                role="radiogroup"
                aria-label="权限档位"
                style={{ background: 'var(--bg-secondary)' }}
              >
                {PRESETS.map((item) => {
                  const Icon = item.icon;
                  const active = preset === item.key;
                  const isDanger = item.key === 'full';
                  return (
                    <button
                      key={item.key}
                      type="button"
                      role="radio"
                      aria-checked={active}
                      disabled={creating}
                      onClick={() => setPreset(item.key)}
                      className="flex min-h-[34px] items-center justify-center gap-1.5 rounded-lg px-2 py-1.5 text-[12.5px] font-medium transition-colors max-md:min-h-11 max-md:text-sm"
                      style={active
                        ? {
                            background: isDanger ? 'var(--semantic-warning-soft)' : 'var(--bg-card)',
                            color: isDanger ? 'var(--semantic-warning-text)' : 'var(--text-primary)',
                            boxShadow: isDanger
                              ? 'inset 0 0 0 1px var(--semantic-warning-border)'
                              : 'var(--paper-lift-1)',
                          }
                        : {
                            background: 'transparent',
                            color: 'var(--text-secondary)',
                          }}
                    >
                      <Icon size={13} aria-hidden style={active && !isDanger ? { color: 'var(--accent-primary)' } : undefined} />
                      <span>{item.label}</span>
                    </button>
                  );
                })}
              </div>

              <p
                className="flex items-center gap-1.5 text-[11.5px] leading-relaxed"
                style={{
                  color: preset === 'no-delete'
                    ? 'var(--semantic-success-text)'
                    : preset === 'full'
                      ? 'var(--semantic-warning-text)'
                      : 'var(--text-muted)',
                }}
              >
                <activePresetMeta.icon size={13} aria-hidden style={{ flexShrink: 0 }} />
                <span>{activePresetMeta.hint}</span>
              </p>

              {preset === 'custom' && (
                <div className="flex flex-col gap-2.5 rounded-lg p-3" style={{ background: 'var(--bg-secondary)' }}>
                  <div className="flex flex-wrap gap-1.5">
                    {availableCapabilities.map((cap) => {
                      const visual = capabilityVisual(cap.key);
                      const Icon = visual.icon;
                      const picked = selectedModules.includes(cap.key);
                      return (
                        <button
                          key={cap.key}
                          type="button"
                          aria-pressed={picked}
                          disabled={creating}
                          onClick={() => toggleModule(cap.key)}
                          className="inline-flex min-h-[32px] items-center gap-1.5 rounded-full px-3 text-[12px] font-medium"
                          style={picked
                            ? { background: visual.soft, color: visual.text, boxShadow: `inset 0 0 0 1px ${visual.border}` }
                            : { background: 'var(--bg-card)', color: 'var(--text-muted)' }}
                        >
                          <Icon size={12} aria-hidden />
                          <span>{cap.title}</span>
                        </button>
                      );
                    })}
                    {availableCapabilities.length === 0 && (
                      <span className="text-[12px]" style={{ color: 'var(--text-muted)' }}>当前账号暂无可勾选的开放模块</span>
                    )}
                  </div>
                  <label className="flex cursor-pointer items-center gap-2 text-[12px]" style={{ color: 'var(--text-secondary)' }}>
                    <input
                      type="checkbox"
                      disabled={creating}
                      checked={customBlockDestructive}
                      onChange={(e) => setCustomBlockDestructive(e.target.checked)}
                    />
                    <span>同时禁止一切删除与公开覆盖动作</span>
                  </label>
                </div>
              )}
            </div>
          )}

          <button
            type="button"
            disabled={creating}
            onClick={() => void copyUnifiedPrompt()}
            className="flex h-11 w-full items-center justify-center gap-2 rounded-xl text-[14px] font-semibold disabled:opacity-60"
            style={{ background: 'var(--accent-primary-solid)', color: 'var(--accent-on-primary)' }}
          >
            {copiedWhat === 'prompt' ? <Check size={16} aria-hidden /> : <Copy size={16} aria-hidden />}
            {creating ? '正在生成接入指令…' : copiedWhat === 'prompt' ? '已复制接入指令，发给智能体即可' : '复制接入指令'}
          </button>

          {manualCopy && (
            <label className="flex flex-col gap-1 text-[11.5px]" style={{ color: 'var(--text-secondary)' }}>
              <span>{manualCopy.label}</span>
              <textarea
                readOnly
                rows={manualCopy.text.includes('\n') ? 3 : 2}
                value={manualCopy.text}
                onFocus={(e) => e.currentTarget.select()}
                className="w-full resize-none rounded-lg px-2.5 py-2 font-mono text-[12px] leading-relaxed"
                style={{ background: 'var(--bg-secondary)', color: 'var(--text-primary)' }}
              />
            </label>
          )}

          {pairingUnavailable && (
            <p role="alert" className="rounded-lg px-3 py-2 text-[12px]" style={{ background: 'var(--semantic-warning-soft)', color: 'var(--semantic-warning-text)' }}>
              配对服务暂时不可用，客户端已创建，请直接点击下方按钮复制服务地址与密钥手动填入。
            </p>
          )}

          <div
            className="flex flex-wrap items-center justify-between gap-2 border-t pt-3 text-[12px]"
            style={{ borderColor: 'var(--border-subtle)', color: 'var(--text-muted)' }}
          >
            <span>需要手动填表？</span>
            <div className="flex flex-wrap items-center gap-2">
              <button
                type="button"
                onClick={() => void copyEndpoint()}
                className="inline-flex h-8 items-center gap-1.5 rounded-lg px-2.5 text-[12px] font-medium"
                style={{ background: 'var(--bg-secondary)', color: 'var(--text-secondary)' }}
              >
                {copiedWhat === 'endpoint' ? <Check size={13} aria-hidden /> : <Link2 size={13} aria-hidden />}
                {copiedWhat === 'endpoint' ? '已复制地址' : '复制服务地址'}
              </button>
              <button
                type="button"
                disabled={creating}
                onClick={() => void copyApiKey()}
                className="inline-flex h-8 items-center gap-1.5 rounded-lg px-2.5 text-[12px] font-medium disabled:opacity-60"
                style={{ background: 'var(--bg-secondary)', color: 'var(--text-secondary)' }}
              >
                {copiedWhat === 'key' ? <Check size={13} aria-hidden /> : <KeyRound size={13} aria-hidden />}
                {copiedWhat === 'key' ? '已复制密钥' : '复制密钥'}
              </button>
            </div>
          </div>
        </div>
      }
    />
  );
}
