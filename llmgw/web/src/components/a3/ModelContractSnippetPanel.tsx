import { useState } from 'react';
import { Check, Copy } from 'lucide-react';
import type { LogicalModelItem } from '@/lib/types';
import { Button, Chip } from '@/components/ui';
import { GAP, INSET_BLOCK } from '@/lib/surface';
import { HINT_TEXT, MONO_META } from '@/lib/typography';

function formatTierLabel(tier?: string): string {
  return tier === 'builtin_service' ? '系统内置标准服务' : '对外原始型号';
}

function formatLifecycleLabel(lifecycle?: string): string {
  switch (lifecycle) {
    case 'recommended': return '推荐';
    case 'active': return '可用';
    case 'deprecated': return '旧版';
    case 'unavailable': return '不可用';
    default: return '可用';
  }
}

export function ModelContractSnippetPanel({ item }: { item: LogicalModelItem }) {
  const [copiedKey, setCopiedKey] = useState<string | null>(null);
  const contract = item.requestContract;
  const recommendationsUrl = `/v1/models/recommendations?modelType=${encodeURIComponent(item.modelType)}`;
  const fallbackHeader = contract?.fallbackHeader || 'X-Gateway-Model-Fallback: auto';
  const curlSnippet = [
    `curl -H "X-Gateway-Key: <YOUR_KEY>"`,
    `  "<GATEWAY_BASE>${recommendationsUrl}"`,
  ].join(' \\\n');

  async function copyText(key: string, text: string) {
    try {
      await navigator.clipboard.writeText(text);
      setCopiedKey(key);
      window.setTimeout(() => setCopiedKey((current) => (current === key ? null : current)), 1600);
    } catch {
      /* 剪贴板不可用时静默忽略 */
    }
  }

  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: GAP.section }} data-testid="model-contract-panel">
      <div style={{ ...INSET_BLOCK, display: 'flex', flexDirection: 'column', gap: GAP.tight }}>
        <div style={{ display: 'flex', alignItems: 'center', gap: GAP.tight, flexWrap: 'wrap' }}>
          <strong style={{ fontSize: 'var(--fs-secondary)' }}>目录分层与版本</strong>
          <Chip
            label={formatTierLabel(item.catalogTier)}
            color={item.catalogTier === 'builtin_service' ? 'var(--accent)' : 'var(--text-secondary)'}
            bg={item.catalogTier === 'builtin_service' ? 'var(--accent-soft)' : 'var(--bg-elevated)'}
          />
          <Chip
            label={formatLifecycleLabel(item.lifecycle)}
            color={item.lifecycle === 'deprecated' ? 'var(--warn)' : item.lifecycle === 'unavailable' ? 'var(--err)' : 'var(--ok)'}
            bg={item.lifecycle === 'deprecated' ? 'var(--warn-bg)' : item.lifecycle === 'unavailable' ? 'var(--err-bg)' : 'var(--ok-bg)'}
          />
        </div>
        <dl className="lg-collection-facts" style={{ marginTop: 4 }}>
          <div>
            <dt>当前对照上游型号</dt>
            <dd style={MONO_META}>{item.primaryUpstreamModel || '尚未绑定线路'}{item.primaryProviderName ? ` · ${item.primaryProviderName}` : ''}</dd>
          </div>
          <div>
            <dt>版本标识</dt>
            <dd style={MONO_META}>{item.versionTag || 'latest'}</dd>
          </div>
          <div>
            <dt>同用途版本回退目标</dt>
            <dd style={MONO_META}>{item.fallbackTargetPublicId || '未指定（需请求头开启自动回退）'}</dd>
          </div>
        </dl>
      </div>

      <div style={{ ...INSET_BLOCK, display: 'flex', flexDirection: 'column', gap: GAP.tight }}>
        <strong style={{ fontSize: 'var(--fs-secondary)' }}>强类型调用契约</strong>
        {contract ? (
          <dl className="lg-collection-facts">
            <div>
              <dt>推荐入口</dt>
              <dd style={MONO_META}>{contract.preferredEndpoint}</dd>
            </div>
            <div>
              <dt>允许入口</dt>
              <dd style={MONO_META}>{contract.allowedEndpoints.join(' · ')}</dd>
            </div>
            <div>
              <dt>协议与响应形态</dt>
              <dd style={MONO_META}>{contract.protocol} · {contract.contentType} · {contract.responseMode}</dd>
            </div>
            <div>
              <dt>必填参数</dt>
              <dd style={{ display: 'flex', gap: 6, flexWrap: 'wrap', marginTop: 4 }}>
                {contract.requiredParameters.map((param) => (
                  <Chip key={param} label={param} color="var(--accent)" bg="var(--accent-soft)" />
                ))}
              </dd>
            </div>
            {contract.supportedParameters.length > 0 ? (
              <div>
                <dt>常用可选参数</dt>
                <dd style={{ display: 'flex', gap: 6, flexWrap: 'wrap', marginTop: 4 }}>
                  {contract.supportedParameters.map((param) => (
                    <Chip key={param} label={param} color="var(--text-secondary)" bg="var(--bg-elevated)" />
                  ))}
                </dd>
              </div>
            ) : null}
            <div>
              <dt>禁止误传参数</dt>
              <dd style={{ display: 'flex', gap: 6, flexWrap: 'wrap', marginTop: 4 }}>
                {contract.forbiddenParameters.map((param) => (
                  <Chip key={param} label={param} color="var(--err)" bg="var(--err-bg)" />
                ))}
              </dd>
            </div>
          </dl>
        ) : (
          <span style={HINT_TEXT}>刷新列表后读取最新契约详情。</span>
        )}
      </div>

      <div style={{ ...INSET_BLOCK, display: 'flex', flexDirection: 'column', gap: GAP.tight }}>
        <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: GAP.tight }}>
          <strong style={{ fontSize: 'var(--fs-secondary)' }}>最新模型推荐查询与自动回退</strong>
          <Button size="sm" variant="ghost" onClick={() => void copyText('curl', curlSnippet)}>
            {copiedKey === 'curl' ? <Check size={13} aria-hidden /> : <Copy size={13} aria-hidden />}
            <span>{copiedKey === 'curl' ? '已复制' : '复制查询命令'}</span>
          </Button>
        </div>
        <code style={{ ...MONO_META, display: 'block', padding: '8px 10px', borderRadius: 'var(--radius-sm)', background: 'var(--bg-surface)', border: '1px solid var(--border-subtle)', whiteSpace: 'pre-wrap', overflowWrap: 'anywhere' }}>
          {curlSnippet}
        </code>
        <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: GAP.tight, flexWrap: 'wrap' }}>
          <span style={HINT_TEXT}>
            旧版自动回退头：<code style={MONO_META}>{fallbackHeader}</code>
          </span>
          <Button size="sm" variant="ghost" onClick={() => void copyText('hdr', fallbackHeader)}>
            {copiedKey === 'hdr' ? <Check size={13} aria-hidden /> : <Copy size={13} aria-hidden />}
            <span>{copiedKey === 'hdr' ? '已复制' : '复制回退头'}</span>
          </Button>
        </div>
        <span style={HINT_TEXT}>
          触发同用途回退时，响应头会返回 X-Gateway-Fallback、X-Gateway-Requested-Model 与 X-Gateway-Actual-Model。
        </span>
      </div>
    </div>
  );
}
